/**
 * Capability detection: a tool whose feature the instance lacks is refused up
 * front, a permission problem is reported without blocking, and the results
 * are visible through get_instances and (optionally) tools/list.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer as createHttpServer, type Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { setConfig } from '../src/config.js';
import { createServer } from '../src/server.js';
import { resetCapabilityCache } from '../src/utils/capabilities.js';
import type { CollibraConfig } from '../src/types.js';

let collibra: HttpServer;
let baseUrl: string;
let registry: typeof import('../src/tools/index.js');
const hits: string[] = [];

beforeAll(async () => {
  collibra = createHttpServer((req, res) => {
    const path = new URL(req.url!, 'http://x').pathname;
    hits.push(path);
    const send = (status: number, body: unknown = {}) =>
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(typeof body === 'string' ? body : JSON.stringify(body));
    req.resume();
    req.on('end', () => {
      if (path.startsWith('/technical_lineage_resource')) return send(401, 'Unauthorized User Token');
      if (path.startsWith('/rest/semanticBlueprint')) return send(404, { userMessage: 'Not found' });
      if (path.startsWith('/rest/dataProduct')) return send(403, { userMessage: 'No permission' });
      if (path.startsWith('/rest/classification')) return send(500, { userMessage: 'Boom' });
      if (path === '/rest/2.0/application/info') return send(200, { buildNumber: 'b42', version: { fullVersion: '2026.10.1' } });
      if (path === '/graphql/knowledgeGraph/v1') return send(200, { data: { assets: [] } });
      send(200, { total: 0, results: [] });
    });
  });
  await new Promise<void>((r) => collibra.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(collibra.address() as AddressInfo).port}`;
  configure();
  registry = await import('../src/tools/index.js');
});

afterAll(() => new Promise<void>((r) => collibra.close(() => r())));

const config = (extra: Partial<CollibraConfig> = {}): CollibraConfig => ({
  readOnly: true,
  instances: [{ name: 'Mock', baseUrl, username: 'svc', password: 'pw', maxRetries: 0 }],
  ...extra,
});
const configure = (extra: Partial<CollibraConfig> = {}) => setConfig(config(extra));

beforeEach(() => {
  configure();
  resetCapabilityCache();
  hits.length = 0;
});

const call = async (name: string, args: object = {}) => (await registry.executeTool(name, { instance_name: 'Mock', ...args })).structured as any;
const lineageHits = () => hits.filter((h) => h.startsWith('/technical_lineage_resource'));

describe('fail fast', () => {
  it('refuses a tool whose feature is not provisioned, after one probe', async () => {
    const res = await call('get_lineage', { entity_id: 'e1', direction: 'upstream' });
    expect(res.error).toBe(true);
    expect(res.message).toMatch(/get_lineage needs technical lineage, which is not available on instance "Mock"/);
    expect(res.message).toMatch(/get_asset_relations/);
    expect(lineageHits()).toEqual(['/technical_lineage_resource/rest/lineageGraphRead/v1/entities']);
  });

  it('remembers the answer instead of probing on every call', async () => {
    await call('get_lineage', { entity_id: 'e1', direction: 'upstream' });
    await call('search_lineage_entities');
    expect(lineageHits()).toHaveLength(1);
  });

  it('refuses a tool whose API does not exist on the instance', async () => {
    const res = await call('list_context_specifications');
    expect(JSON.stringify(res)).toMatch(/needs Semantic Blueprint.*its API is not present/);
  });

  it('does not block on a permission error: the tool runs and reports it', async () => {
    const res = await call('list_data_contract');
    expect(res.message).toMatch(/403 Forbidden/);
    expect(hits.filter((h) => h.startsWith('/rest/dataProduct'))).toHaveLength(2);
  });

  it('does not block when the probe was inconclusive', async () => {
    const res = await call('search_data_class');
    expect(res.message).toMatch(/500/);
    expect(res.message).not.toMatch(/needs data classes/);
  });

  it('lets every call through when capabilityChecks is off', async () => {
    configure({ capabilityChecks: false });
    const res = await call('search_lineage_entities');
    expect(res.message).toMatch(/Technical lineage is not available for this user/);
    expect(res.message).not.toMatch(/needs technical lineage/);
  });
});

describe('get_instances', () => {
  it('makes no Collibra request by default', async () => {
    const res = await call('get_instances');
    expect(res.instances[0].capabilities).toBeUndefined();
    expect(hits).toEqual([]);
  });

  it('reports version and feature availability on request', async () => {
    const [instance] = (await call('get_instances', { include_capabilities: true })).instances;
    expect(instance.version).toBe('2026.10.1');
    expect(instance.capabilities).toEqual({
      lineage: 'unavailable',
      contextSpecifications: 'unavailable',
      assessments: 'available',
      dataContracts: 'forbidden',
      dataClasses: 'unknown',
      classificationMatches: 'available',
      graphql: 'available',
    });
    expect(Object.keys(instance.capabilityNotes).sort()).toEqual(['contextSpecifications', 'dataContracts', 'lineage']);
  });
});

describe('hideUnavailableTools', () => {
  const listed = async (extra: Partial<CollibraConfig>) => {
    const server = await createServer(config(extra));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientSide);
    return (await client.listTools()).tools.map((t) => t.name);
  };

  it('lists everything by default', async () => {
    expect(await listed({})).toContain('get_lineage');
  });

  it('leaves out only the tools the single instance cannot serve', async () => {
    const names = await listed({ hideUnavailableTools: true });
    expect(names).not.toContain('get_lineage');
    expect(names).not.toContain('list_context_specifications');
    expect(names).toContain('list_assessments');
    expect(names).toContain('list_data_contract');
    expect(names).toContain('search_data_class');
  });

  it('does not apply when several instances are configured', async () => {
    const two = config().instances.concat({ name: 'Other', baseUrl, username: 'svc', password: 'pw' });
    expect(await listed({ hideUnavailableTools: true, instances: two })).toContain('get_lineage');
  });
});
