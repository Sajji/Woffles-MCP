/**
 * Pluggable, OAuth-free authentication + transport for Collibra instances.
 *
 * FedRAMP and Collibra Platform Self-Hosted (CPSH) customers cannot use OAuth,
 * so the supported modes are:
 *   - `basic`   (default) — HTTP Basic on every request.
 *   - `session` — REST session login (`POST /rest/2.0/auth/sessions`), reusing
 *                 the session cookie + X-CSRF-TOKEN and re-logging in when the
 *                 session has expired.
 *
 * Transport options are independent of the auth mode: `caFile` (custom CA
 * bundle, e.g. an agency PKI root), `clientCertFile`/`clientKeyFile` (mutual
 * TLS), `insecure` (development only), `proxy` (or the HTTP_PROXY /
 * HTTPS_PROXY / NO_PROXY environment variables) and `timeoutMs`. TLS 1.2 is
 * the minimum version.
 *
 * Every outbound Collibra call should go through `authFetch` so auth, TLS,
 * proxy, timeout and cancellation are applied consistently.
 */
import { Agent, EnvHttpProxyAgent, ProxyAgent, fetch, type Dispatcher, type RequestInit, type Response } from 'undici';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import type { CollibraInstance } from '../types.js';
import { currentContext } from './request-context.js';

export type { RequestInit, Response };

export type AuthType = 'basic' | 'session';
export const AUTH_TYPES: readonly AuthType[] = ['basic', 'session'];

/** Applied when an instance sets no `timeoutMs`. */
export const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * A 403 on a session older than this may mean the session expired (some
 * internal APIs answer 403 rather than 401), so it triggers one re-login. A
 * 403 on a fresh session is a real permission denial and is returned as is.
 */
const SESSION_403_REFRESH_AGE_MS = 5 * 60 * 1000;

export interface AuthProvider {
  readonly type: AuthType;
  /** True when a response with this status may be fixed by re-authenticating (the request is retried once). */
  shouldRefresh(status: number): boolean;
  /** Headers that authenticate one request. `forceRefresh` discards cached credentials first. */
  headers(forceRefresh?: boolean): Promise<Record<string, string>>;
}

export interface Credentials {
  username: string;
  password: string;
}

export function resolveAuthType(instance: CollibraInstance): AuthType {
  const type = instance.auth?.type ?? 'basic';
  if (!AUTH_TYPES.includes(type)) {
    throw new Error(
      `Instance "${instance.name}": unsupported auth.type "${type}". Use one of: ${AUTH_TYPES.join(', ')}.`,
    );
  }
  return type;
}

/**
 * The account a request runs as: the caller's own credentials when the MCP
 * request supplied them (HTTP passthrough), otherwise the instance's
 * configured account.
 */
export function credentialsFor(instance: CollibraInstance): Credentials {
  const caller = currentContext().credentials;
  if (caller) return caller;
  if (!instance.username || !instance.password) {
    throw new Error(
      `Instance "${instance.name}" has no stored credentials and the request supplied none. ` +
        'Send an "Authorization: Basic" header with your Collibra username and password.',
    );
  }
  return { username: instance.username, password: instance.password };
}

class BasicAuthProvider implements AuthProvider {
  readonly type = 'basic' as const;
  private readonly header: string;

  constructor(credentials: Credentials) {
    this.header = 'Basic ' + Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64');
  }

  shouldRefresh(): boolean {
    return false;
  }

  async headers(): Promise<Record<string, string>> {
    return { Authorization: this.header };
  }
}

interface Session {
  cookie: string;
  csrfToken: string;
  at: number;
}

class SessionAuthProvider implements AuthProvider {
  readonly type = 'session' as const;
  /** Stored as a promise so concurrent callers share one login. */
  private session: Promise<Session> | null = null;
  private loggedInAt = 0;

  constructor(
    private readonly instance: CollibraInstance,
    private readonly credentials: Credentials,
  ) {}

  shouldRefresh(status: number): boolean {
    if (status === 401) return true;
    return status === 403 && Date.now() - this.loggedInAt > SESSION_403_REFRESH_AGE_MS;
  }

  private async login(): Promise<Session> {
    const response = await transportFetch(this.instance, `${this.instance.baseUrl}/rest/2.0/auth/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ username: this.credentials.username, password: this.credentials.password }),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Session login failed: ${response.status} ${response.statusText}`);
    }
    const cookie = response.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    const body = (await response.json().catch(() => ({}))) as { csrfToken?: string };
    if (!cookie) throw new Error('Session login succeeded but no session cookie was returned.');
    return { cookie, csrfToken: body.csrfToken ?? '', at: Date.now() };
  }

  async headers(forceRefresh = false): Promise<Record<string, string>> {
    if (forceRefresh || !this.session) {
      const pending = this.login();
      this.session = pending;
      pending.catch(() => {
        if (this.session === pending) this.session = null;
      });
    }
    const { cookie, csrfToken, at } = await this.session;
    this.loggedInAt = at;
    return { Cookie: cookie, 'X-CSRF-TOKEN': csrfToken };
  }
}

/** Providers are cached per instance + account; bounded because passthrough mode adds one per caller. */
const MAX_CACHED_PROVIDERS = 500;
const providerCache = new Map<string, AuthProvider>();
const dispatcherCache = new Map<string, Dispatcher | undefined>();

function providerKey(instance: CollibraInstance, type: string, credentials: Credentials): string {
  const fingerprint = createHash('sha256').update(credentials.password).digest('hex').slice(0, 16);
  return `${type}|${instance.baseUrl}|${credentials.username}|${fingerprint}`;
}

/** The auth provider for the account this request runs as (cached per instance + account). */
export function getAuthProvider(instance: CollibraInstance, type: AuthType = resolveAuthType(instance)): AuthProvider {
  const credentials = credentialsFor(instance);
  const key = providerKey(instance, type, credentials);
  let provider = providerCache.get(key);
  if (!provider) {
    provider = type === 'session' ? new SessionAuthProvider(instance, credentials) : new BasicAuthProvider(credentials);
    if (providerCache.size >= MAX_CACHED_PROVIDERS) providerCache.delete(providerCache.keys().next().value as string);
    providerCache.set(key, provider);
  }
  return provider;
}

function readTlsFile(instance: CollibraInstance, field: string, path: string): Buffer {
  try {
    return readFileSync(path);
  } catch (error) {
    throw new Error(`Instance "${instance.name}": cannot read ${field} "${path}": ${(error as Error).message}`);
  }
}

export interface TlsOptions {
  minVersion: 'TLSv1.2';
  rejectUnauthorized: boolean;
  ca?: Buffer;
  cert?: Buffer;
  key?: Buffer;
  passphrase?: string;
}

/** The instance's TLS settings, or undefined when it uses plain defaults (or is not https). */
export function tlsOptions(instance: CollibraInstance): TlsOptions | undefined {
  if (!instance.baseUrl.toLowerCase().startsWith('https:')) return undefined;
  const tls = instance.tls ?? {};
  if (!(instance.insecure || tls.caFile || tls.clientCertFile || tls.clientKeyFile)) return undefined;
  if (!!tls.clientCertFile !== !!tls.clientKeyFile) {
    throw new Error(`Instance "${instance.name}": tls.clientCertFile and tls.clientKeyFile must be set together.`);
  }
  return {
    minVersion: 'TLSv1.2',
    rejectUnauthorized: !instance.insecure,
    ca: tls.caFile ? readTlsFile(instance, 'tls.caFile', tls.caFile) : undefined,
    cert: tls.clientCertFile ? readTlsFile(instance, 'tls.clientCertFile', tls.clientCertFile) : undefined,
    key: tls.clientKeyFile ? readTlsFile(instance, 'tls.clientKeyFile', tls.clientKeyFile) : undefined,
    passphrase: tls.clientKeyPassphrase,
  };
}

/** How requests to this instance are routed: an explicit proxy, the proxy environment variables, or directly. */
export function proxyMode(instance: CollibraInstance): 'instance' | 'environment' | 'none' {
  if (instance.proxy) return 'instance';
  const env = process.env;
  return env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy ? 'environment' : 'none';
}

/**
 * Dispatcher applying the instance's TLS and proxy settings, or undefined for
 * plain defaults. Cached per instance so connections are reused.
 */
export function getDispatcher(instance: CollibraInstance): Dispatcher | undefined {
  const key = `${instance.name}|${instance.baseUrl}`;
  if (dispatcherCache.has(key)) return dispatcherCache.get(key);

  const tls = tlsOptions(instance);
  const mode = proxyMode(instance);
  let dispatcher: Dispatcher | undefined;
  if (mode === 'instance') {
    dispatcher = new ProxyAgent({ uri: instance.proxy!, requestTls: tls });
  } else if (mode === 'environment') {
    // NO_PROXY is honoured; `connect` covers hosts that bypass the proxy.
    dispatcher = new EnvHttpProxyAgent({ requestTls: tls, connect: tls });
  } else if (tls) {
    dispatcher = new Agent({ connect: tls });
  }
  dispatcherCache.set(key, dispatcher);
  return dispatcher;
}

/**
 * Credentials may only ever be sent to the instance's own origin. Guards
 * against URLs built from user input (e.g. `baseUrl + "@other.host/..."`)
 * redirecting an authenticated request, and keeps egress to configured hosts.
 */
export function assertSameOrigin(instance: CollibraInstance, url: string): void {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw new Error(`Refusing request to an invalid URL for instance "${instance.name}".`);
  }
  const expected = new URL(instance.baseUrl);
  if (target.origin !== expected.origin || target.username || target.password) {
    throw new Error(
      `Refusing to send credentials for instance "${instance.name}" to ${target.origin}: only ${expected.origin} is allowed.`,
    );
  }
}

/** Raised when a Collibra request exceeds the instance's timeout. */
export class CollibraTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(
      `Collibra did not respond within ${timeoutMs} ms. Narrow the request, or raise "timeoutMs" for this instance in the configuration.`,
    );
    this.name = 'CollibraTimeoutError';
  }
}

/** Raised when the MCP client cancelled the tool call. */
export class RequestCancelledError extends Error {
  constructor() {
    super('The request was cancelled by the client.');
    this.name = 'RequestCancelledError';
  }
}

/**
 * Turn a failed fetch (or a failed read of its body) into an error worth
 * showing: a cancellation or timeout gets its own type, and a network failure
 * keeps its underlying cause (undici's own message is just "fetch failed").
 */
export function describeFetchError(error: unknown, instance: CollibraInstance): Error {
  if (error instanceof CollibraTimeoutError || error instanceof RequestCancelledError) return error;
  // Checked on the signal, not the error: a client may cancel with any reason value.
  if (currentContext().signal?.aborted) return new RequestCancelledError();
  if ((error as { name?: string } | null)?.name === 'TimeoutError') {
    return new CollibraTimeoutError(instance.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  }
  const cause = (error as { cause?: { code?: string; message?: string } } | null)?.cause;
  if (cause && (cause.code || cause.message)) {
    return new Error(`${(error as Error).message}: ${[cause.code, cause.message].filter(Boolean).join(' ')}`, { cause });
  }
  return error instanceof Error ? error : new Error(String(error));
}

/** The network error code behind a failed fetch (e.g. ECONNRESET), if any. */
export function networkErrorCode(error: unknown): string | undefined {
  return (error as { cause?: { code?: string } } | null)?.cause?.code;
}

/**
 * fetch() with the instance's dispatcher (TLS, proxy), its timeout and the
 * calling tool's abort signal. No authentication is added.
 */
async function transportFetch(instance: CollibraInstance, url: string, init: RequestInit = {}): Promise<Response> {
  const timeout = AbortSignal.timeout(instance.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const caller = currentContext().signal;
  const signal = caller ? AbortSignal.any([timeout, caller]) : timeout;
  try {
    return await fetch(url, { ...init, signal, dispatcher: getDispatcher(instance) });
  } catch (error) {
    throw describeFetchError(error, instance);
  }
}

/**
 * fetch() against a Collibra instance with auth headers, TLS, proxy, timeout
 * and cancellation applied. Retries once with fresh credentials when the
 * provider says the status may mean an expired session. Caller-supplied
 * headers win over defaults but never over auth headers.
 */
export async function authFetch(
  instance: CollibraInstance,
  url: string,
  init: RequestInit = {},
  provider: AuthProvider = getAuthProvider(instance),
): Promise<Response> {
  assertSameOrigin(instance, url);
  const send = async (forceRefresh: boolean) =>
    transportFetch(instance, url, {
      ...init,
      headers: { ...(init.headers as Record<string, string> | undefined), ...(await provider.headers(forceRefresh)) },
    });

  let response = await send(false);
  const replayableBody = init.body == null || typeof init.body === 'string' || Buffer.isBuffer(init.body);
  if (replayableBody && provider.shouldRefresh(response.status)) {
    await response.body?.cancel().catch(() => undefined);
    response = await send(true);
  }
  return response;
}

/** Test hook: drop cached providers and dispatchers. */
export function resetAuthCaches(): void {
  providerCache.clear();
  dispatcherCache.clear();
}
