import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server } from 'http';
import type { AddressInfo } from 'net';
import { Agent, EnvHttpProxyAgent, ProxyAgent } from 'undici';
import {
  authFetch,
  CollibraTimeoutError,
  getAuthProvider,
  getDispatcher,
  RequestCancelledError,
  resetAuthCaches,
  resolveAuthType,
  tlsOptions,
} from '../src/utils/auth.js';
import { runWithContext } from '../src/utils/request-context.js';
import type { CollibraInstance } from '../src/types.js';

// Minimal mock of the Collibra endpoints the auth layer touches.
let server: Server;
let baseUrl: string;
let logins = 0;
let validSession = '';
/** Status the mock answers on /session when the session is NOT valid. */
let rejectStatus = 401;
const seen: IncomingMessage['headers'][] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(req.headers);
    if (req.url === '/rest/2.0/auth/sessions' && req.method === 'POST') {
      logins++;
      validSession = `JSESSIONID=s${logins}`;
      res.setHeader('Set-Cookie', `${validSession}; Path=/; HttpOnly`);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ csrfToken: `csrf${logins}` }));
      return;
    }
    if (req.url === '/basic') {
      res.end(req.headers.authorization ?? 'none');
      return;
    }
    if (req.url === '/session') {
      const ok = req.headers.cookie === validSession && req.headers['x-csrf-token'] === `csrf${logins}`;
      res.statusCode = ok ? 200 : rejectStatus;
      res.end(ok ? 'ok' : 'expired');
      return;
    }
    if (req.url === '/denied') {
      res.statusCode = 403;
      res.end('forbidden');
      return;
    }
    if (req.url === '/slow') return; // never answers
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.closeAllConnections();
  return new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => {
  resetAuthCaches();
  logins = 0;
  validSession = '';
  rejectStatus = 401;
  seen.length = 0;
});

const inst = (extra: Partial<CollibraInstance> = {}): CollibraInstance => ({
  name: 'Mock',
  baseUrl,
  username: 'alice',
  password: 's3cret',
  ...extra,
});

describe('resolveAuthType', () => {
  it('defaults to basic', () => {
    expect(resolveAuthType(inst())).toBe('basic');
  });

  it('rejects unsupported types such as oauth', () => {
    expect(() => resolveAuthType(inst({ auth: { type: 'oauth' as any } }))).toThrow(/unsupported auth.type "oauth"/);
  });
});

describe('basic auth', () => {
  it('sends an Authorization: Basic header', async () => {
    const res = await authFetch(inst(), `${baseUrl}/basic`);
    expect(await res.text()).toBe('Basic ' + Buffer.from('alice:s3cret').toString('base64'));
  });

  it('does not let caller headers override auth', async () => {
    const res = await authFetch(inst(), `${baseUrl}/basic`, { headers: { Authorization: 'Bearer x' } });
    expect(await res.text()).toMatch(/^Basic /);
  });
});

describe('session auth', () => {
  it('logs in once and reuses the session cookie + CSRF token', async () => {
    const i = inst({ auth: { type: 'session' } });
    expect((await authFetch(i, `${baseUrl}/session`)).status).toBe(200);
    expect((await authFetch(i, `${baseUrl}/session`)).status).toBe(200);
    expect(logins).toBe(1);
    expect(seen.some((h) => h.authorization)).toBe(false);
  });

  it('shares one login across concurrent requests', async () => {
    const i = inst({ auth: { type: 'session' } });
    const results = await Promise.all([1, 2, 3].map(() => authFetch(i, `${baseUrl}/session`)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(logins).toBe(1);
  });

  it('re-logs in once when the session has expired', async () => {
    const i = inst({ auth: { type: 'session' } });
    await authFetch(i, `${baseUrl}/session`);
    validSession = 'JSESSIONID=server-side-expired';
    const res = await authFetch(i, `${baseUrl}/session`);
    expect(res.status).toBe(200);
    expect(logins).toBe(2);
  });

  it('can be forced for session-only APIs on a basic-auth instance', async () => {
    const res = await authFetch(inst(), `${baseUrl}/session`, {}, getAuthProvider(inst(), 'session'));
    expect(res.status).toBe(200);
  });

  it('does not log in again for a 403 on a fresh session (a real permission denial)', async () => {
    const i = inst({ auth: { type: 'session' } });
    const res = await authFetch(i, `${baseUrl}/denied`);
    expect(res.status).toBe(403);
    expect(logins).toBe(1);
    expect(seen.filter((h) => h.cookie).length).toBe(1);
  });
});

describe('caller-supplied credentials', () => {
  it('override the configured account for the duration of the request', async () => {
    const res = await runWithContext({ credentials: { username: 'bob', password: 'hunter2' } }, () =>
      authFetch(inst(), `${baseUrl}/basic`),
    );
    expect(await res.text()).toBe('Basic ' + Buffer.from('bob:hunter2').toString('base64'));
  });

  it('keep separate sessions per caller', async () => {
    const i = inst({ auth: { type: 'session' } });
    await runWithContext({ credentials: { username: 'bob', password: 'pw-b' } }, () => authFetch(i, `${baseUrl}/basic`));
    await runWithContext({ credentials: { username: 'carol', password: 'pw-c' } }, () => authFetch(i, `${baseUrl}/basic`));
    expect(logins).toBe(2);
  });
});

describe('timeout and cancellation', () => {
  it('fails with a timeout error when Collibra does not answer in time', async () => {
    await expect(authFetch(inst({ timeoutMs: 50 }), `${baseUrl}/slow`)).rejects.toBeInstanceOf(CollibraTimeoutError);
  });

  it('stops the request when the calling tool is cancelled', async () => {
    const controller = new AbortController();
    const pending = runWithContext({ signal: controller.signal }, () => authFetch(inst(), `${baseUrl}/slow`));
    controller.abort('client went away');
    await expect(pending).rejects.toBeInstanceOf(RequestCancelledError);
  });
});

describe('origin guard', () => {
  it('refuses to send credentials to another host', async () => {
    await expect(authFetch(inst(), 'https://evil.example/rest/2.0/assets')).rejects.toThrow(/Refusing to send credentials/);
  });

  it('refuses userinfo tricks appended to the base URL', async () => {
    await expect(authFetch(inst({ baseUrl: 'https://collibra.example' }), 'https://collibra.example@evil.example/x')).rejects.toThrow(
      /Refusing to send credentials/,
    );
  });

  it('allows the instance origin', async () => {
    expect((await authFetch(inst(), `${baseUrl}/basic`)).status).toBe(200);
  });
});

describe('TLS and proxy', () => {
  const PROXY_VARS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'];
  const saved = Object.fromEntries(PROXY_VARS.map((k) => [k, process.env[k]]));
  beforeEach(() => PROXY_VARS.forEach((k) => delete process.env[k]));
  afterEach(() => PROXY_VARS.forEach((k) => (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]))));

  it('uses the default dispatcher for plain settings', () => {
    expect(tlsOptions(inst({ baseUrl: 'https://collibra.invalid' }))).toBeUndefined();
    expect(getDispatcher(inst({ baseUrl: 'https://collibra.invalid' }))).toBeUndefined();
  });

  it('requires TLS 1.2+ and skips verification only when insecure', () => {
    const tls = tlsOptions(inst({ baseUrl: 'https://collibra.invalid', insecure: true }))!;
    expect(tls.rejectUnauthorized).toBe(false);
    expect(tls.minVersion).toBe('TLSv1.2');
    expect(getDispatcher(inst({ baseUrl: 'https://collibra.invalid', insecure: true }))).toBeInstanceOf(Agent);
  });

  it('reports a missing CA file clearly', () => {
    expect(() => getDispatcher(inst({ baseUrl: 'https://collibra.invalid', tls: { caFile: 'no/such/ca.pem' } }))).toThrow(
      /cannot read tls.caFile/,
    );
  });

  it('requires client cert and key together', () => {
    expect(() =>
      getDispatcher(inst({ baseUrl: 'https://collibra.invalid', tls: { clientCertFile: 'cert.pem' } })),
    ).toThrow(/must be set together/);
  });

  it('routes through the instance proxy when one is configured', () => {
    expect(getDispatcher(inst({ baseUrl: 'https://collibra.invalid', proxy: 'http://proxy.invalid:8080' }))).toBeInstanceOf(ProxyAgent);
  });

  it('honours the proxy environment variables when the instance sets none', () => {
    process.env.HTTPS_PROXY = 'http://proxy.invalid:8080';
    expect(getDispatcher(inst({ baseUrl: 'https://collibra.invalid' }))).toBeInstanceOf(EnvHttpProxyAgent);
  });
});
