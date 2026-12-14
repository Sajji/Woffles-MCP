/**
 * HTTP transport: health check, request limits, Host validation, bearer
 * token, and passthrough mode where each caller's own Collibra credentials
 * are used for (and attributed to) their tool calls.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { setConfig } from '../src/config.js';
import { parseBasicCredentials, startHttpServer, type HttpServerHandle } from '../src/http.js';
import { createServerFactory } from '../src/server.js';
import type { CollibraConfig } from '../src/types.js';

let collibra: HttpServer;
let collibraUrl: string;
let dir: string;
const seenAuth: (string | undefined)[] = [];
let handle: HttpServerHandle | undefined;

beforeAll(async () => {
  collibra = createHttpServer((req, res) => {
    seenAuth.push(req.headers.authorization);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ total: 1, results: [{ id: 't1', name: 'Table' }] }));
  });
  await new Promise<void>((r) => collibra.listen(0, '127.0.0.1', r));
  collibraUrl = `http://127.0.0.1:${(collibra.address() as AddressInfo).port}`;
  dir = mkdtempSync(join(tmpdir(), 'woffles-http-'));
});

afterAll(async () => {
  await new Promise<void>((r) => collibra.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

afterEach(async () => {
  await handle?.close();
  handle = undefined;
  seenAuth.length = 0;
});

const basic = (user: string, password: string) => 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64');

async function start(config: CollibraConfig) {
  const factory = await createServerFactory(config);
  handle = await startHttpServer(factory, config.http ?? {}, 0);
  return handle.url;
}

const passthroughConfig = (extra: Partial<CollibraConfig> = {}): CollibraConfig => ({
  readOnly: true,
  instances: [{ name: 'Mock', baseUrl: collibraUrl }],
  http: { auth: 'passthrough' },
  ...extra,
});

async function mcpClient(url: string, authorization?: string) {
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), authorization ? { requestInit: { headers: { Authorization: authorization } } } : undefined),
  );
  return client;
}

const post = (url: string, headers: Record<string, string> = {}, body = '{}') =>
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body });

describe('passthrough authentication', () => {
  it('runs each tool call as the caller and never as a stored account', async () => {
    const url = await start(passthroughConfig());
    const client = await mcpClient(url, basic('alice', 'alice-pw'));
    const result: any = await client.callTool({ name: 'get_asset_types', arguments: { instance_name: 'Mock' } });
    expect(result.isError).toBeFalsy();
    expect(seenAuth).toEqual([basic('alice', 'alice-pw')]);
  });

  it('rejects a request without Basic credentials and says what to send', async () => {
    const url = await start(passthroughConfig());
    const res = await post(url);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toMatch(/^Basic/);
    expect(((await res.json()) as any).error.message).toMatch(/Collibra username and password/);
  });

  it('records the caller, not the service, in the audit log', async () => {
    const auditPath = join(dir, 'audit.jsonl');
    const url = await start(passthroughConfig({ audit: { enabled: true, logReads: true, path: auditPath } }));
    const client = await mcpClient(url, basic('bob', 'bob-pw'));
    await client.callTool({ name: 'get_asset_types', arguments: { instance_name: 'Mock' } });
    const entries = readFileSync(auditPath, 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
    expect(entries.at(-1)).toMatchObject({ tool: 'get_asset_types', user: 'bob', instance: 'Mock' });
    expect(readFileSync(auditPath, 'utf-8')).not.toContain('bob-pw');
  });

  it('parses Basic credentials strictly', () => {
    expect(parseBasicCredentials(basic('a', 'b:c'))).toEqual({ username: 'a', password: 'b:c' });
    expect(parseBasicCredentials('Bearer abc')).toBeNull();
    expect(parseBasicCredentials(basic('', 'pw'))).toBeNull();
    expect(parseBasicCredentials(basic('user', ''))).toBeNull();
    expect(parseBasicCredentials(undefined)).toBeNull();
  });
});

describe('server-account mode', () => {
  const config = (http: CollibraConfig['http'] = {}): CollibraConfig => ({
    readOnly: true,
    instances: [{ name: 'Mock', baseUrl: collibraUrl, username: 'svc', password: 'service-pw' }],
    http,
  });

  it('requires the bearer token when one is configured', async () => {
    const url = await start(config({ token: 'correct-horse' }));
    expect((await post(url, { Authorization: 'Bearer wrong' })).status).toBe(401);
    const client = await mcpClient(url, 'Bearer correct-horse');
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
  });

  it('answers the health check without authentication', async () => {
    const url = await start(config({ token: 'correct-horse' }));
    const res = await fetch(`${url}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok' });
  });

  it('refuses a body over the limit', async () => {
    const url = await start(config({ maxBodyBytes: 100 }));
    const res = await post(url, {}, JSON.stringify({ padding: 'x'.repeat(500) }));
    expect(res.status).toBe(413);
  });

  it('refuses an unexpected Host header', async () => {
    const url = new URL(await start(config()));
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        { host: url.hostname, port: url.port, method: 'POST', path: '/', headers: { Host: 'evil.example', 'Content-Type': 'application/json' } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end('{}');
    });
    expect(status).toBe(403);
  });

  it('accepts only POST for MCP requests', async () => {
    const url = await start(config());
    expect((await fetch(url)).status).toBe(405);
  });
});

describe('configuration rules for the HTTP listener', () => {
  const instance = { name: 'Mock', baseUrl: 'https://collibra.example', username: 'svc', password: 'pw' };
  const load = (http: CollibraConfig['http'], instances: CollibraConfig['instances'] = [instance]) => () => setConfig({ instances, http });

  it('allows an instance without stored credentials only in passthrough mode', () => {
    const bare = [{ name: 'Mock', baseUrl: 'https://collibra.example' }];
    expect(load({}, bare)).toThrow(/Invalid instance configuration/);
    expect(load({ auth: 'passthrough' }, bare)).not.toThrow();
    expect(load({ auth: 'passthrough' }, [{ ...bare[0], username: 'half' }])).toThrow(/Invalid instance configuration/);
  });

  it('refuses the bearer token together with passthrough', () => {
    expect(load({ auth: 'passthrough', token: 't' })).toThrow(/both use the Authorization header/);
  });

  it('refuses to listen beyond localhost without authentication', () => {
    expect(load({ host: '0.0.0.0' })).toThrow(/needs authentication/);
  });

  it('refuses to listen beyond localhost without TLS', () => {
    expect(load({ host: '0.0.0.0', auth: 'passthrough' })).toThrow(/encrypted in transit/);
    expect(load({ host: '0.0.0.0', auth: 'passthrough', tlsTerminatedByProxy: true })).not.toThrow();
    expect(load({ host: '0.0.0.0', token: 't', tls: { certFile: 'c.pem', keyFile: 'k.pem' } })).not.toThrow();
  });
});
