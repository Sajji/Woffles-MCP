/**
 * Streamable-HTTP transport for the MCP server, stateless: one MCP server and
 * transport pair per request.
 *
 * By default it listens on localhost and tool calls run as the Collibra
 * account configured on each instance. Two settings turn it into a shared
 * service inside a network boundary:
 *   - `auth: "passthrough"` — each request carries the caller's own Collibra
 *     username and password as HTTP Basic credentials, which are used for that
 *     request's Collibra calls and never stored.
 *   - `host` — an interface other machines can reach. Configuration loading
 *     refuses this without authentication and TLS.
 */
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'http';
import { createServer as createHttpsServer } from 'https';
import { timingSafeEqual } from 'crypto';
import { readFileSync } from 'fs';
import type { AddressInfo } from 'net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isLoopbackHost } from './config.js';
import { PKG, type ServerFactory, type SessionContext } from './server.js';
import type { CollibraConfig } from './types.js';

export const DEFAULT_HTTP_PORT = 3399;
const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;
/** How long in-flight requests get to finish once shutdown starts. */
const SHUTDOWN_GRACE_MS = 10_000;

export type HttpSettings = NonNullable<CollibraConfig['http']>;

export interface HttpServerHandle {
  server: HttpServer;
  /** Base URL the server answers on. */
  url: string;
  /** Stop accepting requests, let in-flight ones finish (bounded), then close. */
  close(): Promise<void>;
}

class HttpProblem extends Error {
  constructor(readonly status: number, readonly code: number, message: string) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(body));
}

const rpcError = (res: ServerResponse, status: number, code: number, message: string, headers?: Record<string, string>) =>
  send(res, status, { jsonrpc: '2.0', error: { code, message }, id: null }, headers);

/** Constant-time comparison of an `Authorization: Bearer <token>` header. */
function bearerMatches(header: string | undefined, token: string): boolean {
  const presented = Buffer.from(header?.startsWith('Bearer ') ? header.slice(7) : '', 'utf-8');
  const expected = Buffer.from(token, 'utf-8');
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/** Username and password from an `Authorization: Basic` header, or null when it is absent or malformed. */
export function parseBasicCredentials(header: string | undefined): { username: string; password: string } | null {
  const match = /^Basic\s+([A-Za-z0-9+/=_-]+)\s*$/i.exec(header ?? '');
  if (!match) return null;
  const decoded = Buffer.from(match[1], 'base64').toString('utf-8');
  const colon = decoded.indexOf(':');
  if (colon <= 0 || colon === decoded.length - 1) return null;
  return { username: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
}

/** Read the request body, refusing anything larger than `maxBytes` before buffering it. */
async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const tooLarge = () => new HttpProblem(413, -32000, `Request body exceeds the ${maxBytes}-byte limit.`);
  if (Number(req.headers['content-length'] ?? 0) > maxBytes) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw tooLarge();
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

export async function startHttpServer(buildServer: ServerFactory, settings: HttpSettings, port: number): Promise<HttpServerHandle> {
  const host = settings.host ?? '127.0.0.1';
  const loopback = isLoopbackHost(host);
  const maxBodyBytes = settings.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const passthrough = settings.auth === 'passthrough';
  // Filled in once the port is known (it may have been 0).
  let allowedHosts: string[] = [];
  let allowedOrigins: string[] = [];

  /** Who the request acts as; throws when it may not proceed. */
  function authenticate(req: IncomingMessage): SessionContext {
    if (passthrough) {
      const credentials = parseBasicCredentials(req.headers.authorization);
      if (!credentials) {
        throw Object.assign(
          new HttpProblem(401, -32001, 'Unauthorized: send your Collibra username and password as HTTP Basic credentials.'),
          { challenge: 'Basic realm="Collibra", charset="UTF-8"' },
        );
      }
      return { credentials };
    }
    if (settings.token && !bearerMatches(req.headers.authorization, settings.token)) {
      throw Object.assign(new HttpProblem(401, -32001, 'Unauthorized: a valid bearer token is required.'), { challenge: 'Bearer' });
    }
    return {};
  }

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const path = new URL(req.url ?? '/', 'http://local').pathname;
      // Liveness only: answers without authentication and reveals nothing about Collibra.
      if (req.method === 'GET' && path === '/healthz') return send(res, 200, { status: 'ok', name: PKG.name, version: PKG.version });

      // DNS-rebinding protection: a web page can resolve its own hostname to this
      // server and drive it from a browser. Accept only the expected Host and Origin.
      if (allowedHosts.length && !allowedHosts.includes(req.headers.host ?? '')) {
        throw new HttpProblem(403, -32000, 'Forbidden: invalid Host header.');
      }
      const origin = req.headers.origin;
      if (origin && !allowedOrigins.includes(origin)) throw new HttpProblem(403, -32000, 'Forbidden: invalid Origin header.');

      const session = authenticate(req);
      if (req.method !== 'POST') {
        return rpcError(res, 405, -32000, 'Method not allowed — stateless mode supports POST only.', { Allow: 'POST' });
      }
      const raw = await readBody(req, maxBodyBytes);
      let parsedBody: unknown;
      try {
        parsedBody = raw ? JSON.parse(raw) : undefined;
      } catch {
        throw new HttpProblem(400, -32700, 'Parse error: request body is not valid JSON.');
      }

      const server = buildServer(session);
      // Host and Origin were checked above, against the same lists.
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (error) {
      if (res.headersSent) return;
      if (error instanceof HttpProblem) {
        const challenge = (error as HttpProblem & { challenge?: string }).challenge;
        // Unread request data would otherwise hold the connection open.
        if (error.status === 413) res.once('finish', () => req.destroy());
        return rpcError(res, error.status, error.code, error.message, challenge ? { 'WWW-Authenticate': challenge } : undefined);
      }
      console.error('HTTP request handling failed:', (error as Error).message);
      rpcError(res, 500, -32603, 'Internal server error');
    }
  };

  const httpServer: HttpServer = settings.tls
    ? createHttpsServer(
        {
          cert: readFileSync(settings.tls.certFile),
          key: readFileSync(settings.tls.keyFile),
          passphrase: settings.tls.keyPassphrase,
          minVersion: 'TLSv1.2',
        },
        handle,
      )
    : createHttpServer(handle);

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, resolve);
  });
  const actualPort = (httpServer.address() as AddressInfo).port;
  const loopbackHosts = loopback ? [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`, `[::1]:${actualPort}`] : [];
  // Beyond localhost the expected names are deployment-specific: only what is configured is enforced.
  allowedHosts = [...loopbackHosts, ...(settings.allowedHosts ?? [])];
  allowedOrigins = [...loopbackHosts.map((h) => `http://${h}`), ...(settings.allowedOrigins ?? [])];

  return {
    server: httpServer,
    url: `${settings.tls ? 'https' : 'http'}://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${actualPort}`,
    close: () =>
      new Promise<void>((resolve) => {
        const force = setTimeout(() => httpServer.closeAllConnections(), SHUTDOWN_GRACE_MS);
        httpServer.close(() => {
          clearTimeout(force);
          resolve();
        });
        httpServer.closeIdleConnections();
      }),
  };
}
