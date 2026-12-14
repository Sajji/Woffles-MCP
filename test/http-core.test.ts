/**
 * The single request path in CollibraClient: retries for repeatable requests,
 * no retries for writes, pagination fallback, and body handling.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { CollibraClient, CollibraHttpError } from '../src/utils/collibra-client.js';
import { resetAuthCaches } from '../src/utils/auth.js';
import type { CollibraInstance } from '../src/types.js';

let server: Server;
let baseUrl: string;
const hits: string[] = [];
/** Statuses to answer, in order, before answering 200. */
let failures: number[] = [];
/** Status the cursor request on /rest/2.0/assets answers. */
let cursorStatus = 200;

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    hits.push(`${req.method} ${url.pathname}${url.search}`);
    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(body));

    if (url.pathname === '/rest/2.0/flaky') {
      const status = failures.shift();
      return status ? json({ userMessage: 'busy' }, status, { 'Retry-After': '0' }) : json({ ok: true });
    }
    if (url.pathname === '/rest/2.0/assets') {
      if (url.searchParams.has('cursor')) {
        return cursorStatus === 200 ? json({ results: [{ id: 'c1' }] }) : json({ userMessage: 'nope' }, cursorStatus);
      }
      return json({ results: [{ id: 'o1' }, { id: 'o2' }] });
    }
    if (url.pathname === '/rest/2.0/empty') return res.writeHead(204).end();
    if (url.pathname === '/rest/2.0/html') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html></html>');
    json({ userMessage: 'Not here' }, 404);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

beforeEach(() => {
  resetAuthCaches();
  hits.length = 0;
  failures = [];
  cursorStatus = 200;
});

const client = (extra: Partial<CollibraInstance> = {}) =>
  new CollibraClient({ name: 'Mock', baseUrl, username: 'svc', password: 'pw', ...extra });

describe('retries', () => {
  it('repeats a read that Collibra throttled or briefly could not serve', async () => {
    failures = [503, 429];
    await expect(client().restCall('/rest/2.0/flaky')).resolves.toEqual({ ok: true });
    expect(hits).toHaveLength(3);
  });

  it('gives up after maxRetries and reports the last status', async () => {
    failures = [503, 503, 503];
    await expect(client({ maxRetries: 1 }).restCall('/rest/2.0/flaky')).rejects.toMatchObject({ status: 503 });
    expect(hits).toHaveLength(2);
  });

  it('never repeats a write', async () => {
    failures = [503];
    await expect(client().restCallWithBody('/rest/2.0/flaky', 'POST', {})).rejects.toBeInstanceOf(CollibraHttpError);
    expect(hits).toHaveLength(1);
  });

  it('does not retry a client error', async () => {
    await expect(client().restCall('/rest/2.0/missing')).rejects.toMatchObject({ status: 404 });
    expect(hits).toHaveLength(1);
  });
});

describe('pagination', () => {
  it('uses cursor paging where Collibra supports it', async () => {
    await expect(client().restPaginate('/rest/2.0/assets')).resolves.toEqual([{ id: 'c1' }]);
    expect(hits).toHaveLength(1);
  });

  it('falls back to offset paging when the cursor parameter is rejected', async () => {
    cursorStatus = 400;
    await expect(client().restPaginate('/rest/2.0/assets')).resolves.toEqual([{ id: 'o1' }, { id: 'o2' }]);
    expect(hits.some((h) => h.includes('offset=0'))).toBe(true);
  });

  it('reports a permission failure instead of retrying it as offset paging', async () => {
    cursorStatus = 403;
    await expect(client().restPaginate('/rest/2.0/assets')).rejects.toMatchObject({ status: 403 });
    expect(hits.some((h) => h.includes('offset='))).toBe(false);
  });
});

describe('response bodies', () => {
  it('treats an empty answer to a write as an empty object', async () => {
    await expect(client().restCallWithBody('/rest/2.0/empty', 'DELETE', [])).resolves.toEqual({});
  });

  it('explains an HTML page returned to a write', async () => {
    await expect(client().restCallWithBody('/rest/2.0/html', 'POST', {})).rejects.toThrow(/HTML page instead of JSON/);
  });
});
