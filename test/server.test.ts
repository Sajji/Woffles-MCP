/**
 * createServer(config): the MCP server built from a configuration object and
 * driven over the real protocol, with no config file or environment variable.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer as createHttpServer, type Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';

let collibra: HttpServer;
let baseUrl: string;
let abandoned = 0;
const authHeaders: (string | undefined)[] = [];

beforeAll(async () => {
  collibra = createHttpServer((req, res) => {
    authHeaders.push(req.headers.authorization);
    if (req.url?.startsWith('/rest/2.0/domainTypes')) {
      // Never answers; counts the request as abandoned when the client gives up.
      res.on('close', () => {
        if (!res.writableEnded) abandoned++;
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ total: 1, results: [{ id: 't1', name: 'Table' }] }));
  });
  await new Promise<void>((r) => collibra.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(collibra.address() as AddressInfo).port}`;
});

afterAll(() => {
  collibra.closeAllConnections();
  return new Promise<void>((r) => collibra.close(() => r()));
});

async function connect(session?: Parameters<typeof createServer>[1]) {
  const server = await createServer(
    { readOnly: true, instances: [{ name: 'Mock', baseUrl, username: 'svc', password: 'service-pw' }] },
    session,
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientSide);
  return client;
}

describe('createServer(config)', () => {
  it('serves tools from the configuration it was given', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.some((t) => t.name === 'get_instances')).toBe(true);
    expect(tools.every((t) => t.annotations?.readOnlyHint)).toBe(true);

    const result: any = await client.callTool({ name: 'get_instances', arguments: {} });
    expect(result.structuredContent.instances.map((i: any) => i.name)).toEqual(['Mock']);
  });

  it('runs a tool as the session caller when credentials were supplied', async () => {
    const client = await connect({ credentials: { username: 'alice', password: 'alice-pw' } });
    authHeaders.length = 0;
    const result: any = await client.callTool({ name: 'get_asset_types', arguments: { instance_name: 'Mock' } });
    expect(result.isError).toBeFalsy();
    expect(authHeaders).toEqual(['Basic ' + Buffer.from('alice:alice-pw').toString('base64')]);
  });

  it('abandons the Collibra request when the client cancels the tool call', async () => {
    const client = await connect();
    const controller = new AbortController();
    const call = client.callTool({ name: 'get_domain_types', arguments: { instance_name: 'Mock' } }, undefined, {
      signal: controller.signal,
    });
    await new Promise((r) => setTimeout(r, 100));
    controller.abort();
    await expect(call).rejects.toThrow();
    await expect.poll(() => abandoned, { timeout: 2000 }).toBe(1);
  });
});
