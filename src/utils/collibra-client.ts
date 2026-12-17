import { setTimeout as sleep } from 'node:timers/promises';
import type { CollibraInstance } from '../types.js';
import {
  authFetch,
  describeFetchError,
  getAuthProvider,
  networkErrorCode,
  resolveAuthType,
  type AuthProvider,
  type RequestInit,
  type Response,
} from './auth.js';
import { toRichTextValue } from './markdown.js';
import { currentContext } from './request-context.js';

/**
 * Maximum page size accepted by Collibra Core REST 2.0 list endpoints.
 * Requests with `limit` above this return HTTP 400. Verified on prod v17.259.
 */
export const MAX_REST_PAGE_SIZE = 1000;

/**
 * Ceiling on what restPaginate will collect. Far above any operating-model or
 * per-asset listing; a query that exceeds it fails instead of exhausting
 * memory or silently returning part of the result.
 */
export const MAX_PAGINATED_ITEMS = 100_000;

function assertWithinPaginationCap(count: number, path: string): void {
  if (count > MAX_PAGINATED_ITEMS) {
    throw new Error(`${path} returned more than ${MAX_PAGINATED_ITEMS} items. Narrow the request with filters.`);
  }
}

/** Collibra is throttling or briefly unavailable: worth repeating a read. */
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
/** The connection dropped before a response arrived. */
const RETRYABLE_NETWORK_CODES = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_SOCKET']);
const DEFAULT_MAX_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 10_000;

/** Wait before the next attempt: Collibra's Retry-After when given, else exponential backoff. */
function retryDelayMs(response: Response | undefined, attempt: number): number {
  const header = response?.headers.get('retry-after');
  if (header) {
    const seconds = Number(header);
    const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
    if (Number.isFinite(ms)) return Math.min(Math.max(ms, 0), MAX_RETRY_DELAY_MS);
  }
  return Math.min(RETRY_BASE_DELAY_MS * 2 ** attempt, MAX_RETRY_DELAY_MS) + Math.floor(Math.random() * 100);
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
  /** Authenticate differently from the instance default (session-only APIs). */
  provider?: AuthProvider;
  /** Safe to repeat: retried when Collibra throttles or the connection drops. */
  idempotent?: boolean;
  /** Treat an empty 2xx body as `{}` (write endpoints that answer with no content). */
  emptyAsObject?: boolean;
  /** What failed, for a non-2xx answer (e.g. "REST API call failed"). */
  failure: string;
  /** Prefix naming the call and its URL, added to every error. */
  describe: (url: string) => string;
}

/**
 * Map a Collibra attribute-type discriminator (e.g. "StringAttributeType",
 * found in `resourceType` / `attributeTypeDiscriminator` / `resourceDiscriminator`)
 * to the `kind` enum used by write endpoints (POST /attributeTypes). The REST
 * read responses do NOT carry a `kind` field — only the discriminator — so
 * callers that need the kind must derive it via this helper.
 */
export function attrKindFromDiscriminator(discriminator?: string | null): string | null {
  switch (discriminator) {
    case 'StringAttributeType':         return 'STRING';
    case 'SingleValueListAttributeType': return 'SINGLE_VALUE_LIST';
    case 'MultiValueListAttributeType':  return 'MULTI_VALUE_LIST';
    case 'NumericAttributeType':        return 'NUMERIC';
    case 'DateAttributeType':           return 'DATE';
    case 'BooleanAttributeType':        return 'BOOLEAN';
    case 'ScriptAttributeType':         return 'SCRIPT';
    default:                            return null;
  }
}

/**
 * Core REST list endpoints that support cursor pagination. Collibra deprecated
 * `offset` on these; everything else still requires offset paging.
 */
const CURSOR_CAPABLE_PATHS = new Set([
  '/rest/2.0/assets',
  '/rest/2.0/attributes',
  '/rest/2.0/communities',
  '/rest/2.0/domains',
  '/rest/2.0/complexRelations',
]);

/**
 * Error thrown for a non-2xx Collibra response. Carries the HTTP status so
 * callers can distinguish "not found" (404) from permission/server failures
 * instead of parsing the message text.
 */
export class CollibraHttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'CollibraHttpError';
  }
}

/** True when the error is a Collibra 404 Not Found. */
export function isNotFound(error: unknown): boolean {
  return error instanceof CollibraHttpError && error.status === 404;
}

/** Re-wrap an error with a prefix, preserving the HTTP status when present. */
function wrapError(prefix: string, error: unknown): Error {
  const message = `${prefix}: ${(error as Error).message}`;
  return error instanceof CollibraHttpError ? new CollibraHttpError(message, error.status) : new Error(message);
}

/**
 * The lineage gateway answers 401 "Unauthorized User Token" when it accepts
 * the request but cannot map the user to a lineage-service token. Verified on
 * a 2026.10 tenant: Basic and session auth both fail, and Collibra's hosted
 * MCP fails identically, so the cause is instance provisioning, not the client.
 */
export const LINEAGE_UNAVAILABLE_MESSAGE =
  'Technical lineage is not available for this user on this instance (lineage service returned 401 "Unauthorized User Token"). ' +
  'Credentials are valid; the lineage service rejected the user mapping. Ask a Collibra admin to confirm that technical lineage is ' +
  'provisioned for this environment (lineage harvester / Edge lineage capability has run and synced) and that this user has access ' +
  'to the lineage data sources. Collibra\'s own MCP server fails the same way in this situation. Business lineage via relations ' +
  '(get_asset_relations, find_traversal_path) still works.';

/** How long operating-model lookups (relation/attribute types) are reused. */
const MODEL_CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * Operating-model caches shared by every client of the same instance. Tools
 * construct a new CollibraClient per call, so per-object caches were always
 * empty; keeping them per instance (with a TTL) makes them effective.
 */
interface InstanceCaches {
  relationTypes: { at: number; map: Promise<Map<string, any>> } | null;
  attributeTypes: Map<string, { at: number; type: any | null }>;
  assetTypes: { at: number; list: Promise<any[]> } | null;
  statuses: { at: number; list: Promise<any[]> } | null;
}
const instanceCaches = new Map<string, InstanceCaches>();

function cachesFor(instance: CollibraInstance): InstanceCaches {
  const key = `${instance.name}|${instance.baseUrl}`;
  let c = instanceCaches.get(key);
  if (!c) {
    c = { relationTypes: null, attributeTypes: new Map(), assetTypes: null, statuses: null };
    instanceCaches.set(key, c);
  }
  return c;
}

/** Drop cached operating-model lookups (all instances, or one). Used after model writes and by tests. */
export function clearModelCaches(instance?: CollibraInstance): void {
  if (instance) instanceCaches.delete(`${instance.name}|${instance.baseUrl}`);
  else instanceCaches.clear();
}

/**
 * Build a descriptive error from a failed response. Uses Collibra's
 * `userMessage` when the body is JSON, and explains HTML bodies (typically a
 * login page or a feature that isn't available on this instance/version).
 */
function errorFromResponse(response: Response, body: string, context: string): CollibraHttpError {
  const contentType = response.headers.get('content-type') ?? '';
  let detail = '';
  if (/json/i.test(contentType) || body.trimStart().startsWith('{')) {
    try {
      const parsed = JSON.parse(body);
      detail = parsed.userMessage ?? parsed.message ?? parsed.titleMessage ?? '';
    } catch {
      detail = body.slice(0, 300);
    }
  } else if (/html/i.test(contentType) || /^\s*</.test(body)) {
    detail = 'the server returned an HTML page instead of JSON — the endpoint may not exist on this Collibra version, or the session is not authorized';
  } else {
    detail = body.slice(0, 300);
  }
  const status = `${response.status} ${response.statusText}`.trim();
  if (response.status === 403) {
    return new CollibraHttpError(
      `${context}: 403 Forbidden — the authenticated user is likely missing a required Collibra permission or DGC scope for this operation.${detail ? ` ${detail}` : ''}`,
      403,
    );
  }
  return new CollibraHttpError(`${context}: ${status}${detail ? ` - ${detail}` : ''}`, response.status);
}

/**
 * Parse a successful response body as JSON. A 200 with an HTML body (e.g. an
 * SSO or login page, or an app route that doesn't exist on this version) gets
 * a clear message instead of "Unexpected token '<'".
 */
function parseJson<T>(text: string, status: number): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    if (/^\s*</.test(text)) {
      throw new CollibraHttpError(
        'The server returned an HTML page instead of JSON — the endpoint may not exist on this Collibra version, or the session is not authorized.',
        status,
      );
    }
    throw new CollibraHttpError(`Invalid JSON in response: ${text.slice(0, 200)}`, status);
  }
}

export class CollibraClient {
  private instance: CollibraInstance;
  private auth: AuthProvider;
  /** Set of endpoint prefixes already warned about, to avoid log spam. */
  private static clampWarned = new Set<string>();
  constructor(instance: CollibraInstance) {
    this.instance = instance;
    this.auth = getAuthProvider(instance, resolveAuthType(instance));
  }

  /**
   * Clamp any `limit=<n>` query parameter in an endpoint to MAX_REST_PAGE_SIZE.
   * Collibra rejects larger page sizes with HTTP 400, so this prevents a whole
   * class of avoidable failures. Warns once per endpoint path when it clamps.
   */
  private clampLimit(endpoint: string): string {
    return endpoint.replace(/([?&]limit=)(\d+)/gi, (_m, prefix: string, n: string) => {
      const requested = Number(n);
      if (requested <= MAX_REST_PAGE_SIZE) return `${prefix}${n}`;
      const pathKey = endpoint.split('?')[0];
      if (!CollibraClient.clampWarned.has(pathKey)) {
        CollibraClient.clampWarned.add(pathKey);
        console.warn(
          `[CollibraClient] limit=${requested} exceeds max ${MAX_REST_PAGE_SIZE}; clamped for ${pathKey}. Use restPaginate() to fetch all pages.`,
        );
      }
      return `${prefix}${MAX_REST_PAGE_SIZE}`;
    });
  }

  /** GET a Core REST endpoint. Repeated automatically on a throttled or briefly unavailable Collibra. */
  async restCall<T>(endpoint: string): Promise<T> {
    return this.request<T>(this.clampLimit(endpoint), {
      headers: { 'Content-Type': 'application/json' },
      idempotent: true,
      failure: 'REST API call failed',
      describe: (url) => `Failed to call Collibra REST API at ${url}`,
    });
  }

  /**
   * GET using a browser-style session (cookie + X-CSRF-TOKEN) instead of Basic
   * auth. Required by internal app APIs such as Usage Analytics
   * (`/rest/usageAnalytics*`), which reject Basic auth with 403. Logs in
   * lazily, reuses the session, and re-authenticates once when it has expired.
   */
  async sessionRestCall<T>(endpoint: string): Promise<T> {
    return this.request<T>(endpoint, {
      headers: { Accept: 'application/json' },
      provider: getAuthProvider(this.instance, 'session'),
      idempotent: true,
      failure: 'Session API call failed',
      describe: (url) => `Failed to call Collibra session API at ${url}`,
    });
  }

  /**
   * Make a REST API call with a request body (POST, PATCH, PUT, DELETE).
   * DELETE with a body is required by Collibra's `/.../bulk` endpoints which
   * accept an array of UUIDs to remove in a single round trip. Never retried:
   * a write that may have been applied must not be sent twice.
   */
  async restCallWithBody<T>(endpoint: string, method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', body: any): Promise<T> {
    return this.request<T>(this.clampLimit(endpoint), {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      emptyAsObject: true,
      failure: 'REST API call failed',
      describe: (url) => `Failed to call Collibra REST API (${method}) at ${url}`,
    });
  }

  /**
   * A call whose request or response is not JSON: multipart uploads and file
   * downloads. Returns the raw response bytes with their content headers.
   * Only GETs are retried: an upload that may have been applied is not resent.
   */
  async restCallBinary(
    endpoint: string,
    init: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: Buffer } = {},
  ): Promise<{ data: Buffer; contentType: string | null; contentDisposition: string | null }> {
    const method = init.method ?? 'GET';
    const url = `${this.instance.baseUrl}${endpoint}`;
    try {
      const response = await this.sendWithRetry(url, { method, headers: init.headers, body: init.body }, this.auth, method === 'GET');
      const data = Buffer.from(await response.arrayBuffer());
      if (!response.ok) throw errorFromResponse(response, data.toString('utf8'), 'REST API call failed');
      return { data, contentType: response.headers.get('content-type'), contentDisposition: response.headers.get('content-disposition') };
    } catch (error) {
      throw wrapError(`Failed to call Collibra REST API (${method}) at ${url}`, describeFetchError(error, this.instance));
    }
  }

  /**
   * Make a GraphQL query to Collibra
   */
  async graphqlQuery<T>(query: string, variables?: Record<string, any>): Promise<T> {
    const describe = (url: string) => `Failed to execute GraphQL query at ${url}`;
    const endpoint = '/graphql/knowledgeGraph/v1';
    const result = await this.request<any>(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables: variables || {} }),
      idempotent: true,
      failure: 'GraphQL query failed',
      describe,
    });
    if (result.errors) {
      throw new Error(`${describe(`${this.instance.baseUrl}${endpoint}`)}: GraphQL errors: ${JSON.stringify(result.errors)}`);
    }
    return result as T;
  }

  /**
   * The single path every Collibra call takes: auth, TLS, proxy, timeout and
   * cancellation come from authFetch; this adds retries for repeatable
   * requests and turns failures into descriptive errors.
   */
  private async request<T>(endpoint: string, options: RequestOptions): Promise<T> {
    const url = `${this.instance.baseUrl}${endpoint}`;
    try {
      const response = await this.sendWithRetry(
        url,
        { method: options.method ?? 'GET', headers: options.headers, body: options.body },
        options.provider ?? this.auth,
        options.idempotent === true,
      );
      const body = await response.text();
      if (!response.ok) {
        if (response.status === 401 && endpoint.startsWith('/technical_lineage_resource') && body.includes('Unauthorized User Token')) {
          throw new CollibraHttpError(LINEAGE_UNAVAILABLE_MESSAGE, 401);
        }
        throw errorFromResponse(response, body, options.failure);
      }
      if (!body && options.emptyAsObject) return {} as T;
      return parseJson<T>(body, response.status);
    } catch (error) {
      throw wrapError(options.describe(url), describeFetchError(error, this.instance));
    }
  }

  private async sendWithRetry(url: string, init: RequestInit, provider: AuthProvider, idempotent: boolean): Promise<Response> {
    const maxRetries = idempotent ? (this.instance.maxRetries ?? DEFAULT_MAX_RETRIES) : 0;
    for (let attempt = 0; ; attempt++) {
      let response: Response | undefined;
      try {
        response = await authFetch(this.instance, url, init, provider);
        if (attempt >= maxRetries || !RETRYABLE_STATUSES.has(response.status)) return response;
      } catch (error) {
        if (attempt >= maxRetries || !RETRYABLE_NETWORK_CODES.has(networkErrorCode(error) ?? '')) throw error;
      }
      const delay = retryDelayMs(response, attempt);
      await response?.body?.cancel().catch(() => undefined);
      await sleep(delay, undefined, { signal: currentContext().signal });
    }
  }

  /**
   * Fetch every page of a Core REST list endpoint and return the concatenated
   * `results`. Page size is clamped to MAX_REST_PAGE_SIZE. Pass query params as
   * an object (do NOT include limit/offset — they are managed here). Fails
   * rather than truncates when the result exceeds MAX_PAGINATED_ITEMS.
   *
   * @example
   *   const domains = await client.restPaginate('/rest/2.0/domains', { communityId });
   */
  async restPaginate<T = any>(
    path: string,
    params: Record<string, string> = {},
    pageSize: number = MAX_REST_PAGE_SIZE,
  ): Promise<T[]> {
    const size = Math.min(pageSize, MAX_REST_PAGE_SIZE);
    return CURSOR_CAPABLE_PATHS.has(path)
      ? this.restPaginateCursor<T>(path, params, size)
      : this.restPaginateOffset<T>(path, params, size);
  }

  /**
   * Cursor-based paging for endpoints where Collibra deprecated `offset`
   * (assets, attributes, communities, domains, complexRelations). Falls back to
   * offset paging only when the first request is rejected as a bad request or
   * unknown endpoint (older Collibra versions); any other failure is reported.
   */
  private async restPaginateCursor<T>(path: string, params: Record<string, string>, size: number): Promise<T[]> {
    const out: T[] = [];
    let cursor = '';
    for (;;) {
      const qp = new URLSearchParams({ ...params, limit: String(size), cursor });
      let resp: { results?: T[]; nextCursor?: string };
      try {
        resp = await this.restCall<{ results?: T[]; nextCursor?: string }>(`${path}?${qp.toString()}`);
      } catch (err) {
        const cursorUnsupported = err instanceof CollibraHttpError && (err.status === 400 || err.status === 404);
        if (out.length === 0 && cursorUnsupported) return this.restPaginateOffset<T>(path, params, size);
        throw err;
      }
      const page = resp.results ?? [];
      out.push(...page);
      assertWithinPaginationCap(out.length, path);
      if (!resp.nextCursor || page.length === 0) break;
      cursor = resp.nextCursor;
    }
    return out;
  }

  private async restPaginateOffset<T>(path: string, params: Record<string, string>, size: number): Promise<T[]> {
    const out: T[] = [];
    let offset = 0;
    for (;;) {
      const qp = new URLSearchParams({ ...params, limit: String(size), offset: String(offset) });
      const resp = await this.restCall<{ results?: T[] }>(`${path}?${qp.toString()}`);
      const page = resp.results ?? [];
      out.push(...page);
      assertWithinPaginationCap(out.length, path);
      if (page.length < size) break;
      offset += size;
    }
    return out;
  }

  /**
   * Read all attribute values for an asset via Core REST and return them in a
   * normalized shape.
   *
   * IMPORTANT: the Core REST endpoint `/rest/2.0/attributes` returns each value
   * in a single, already-typed `value` field (string | number | boolean |
   * epoch-ms). Multi-value list attributes come back as SEPARATE records, each
   * with one `value`. This differs from the GraphQL API, which exposes
   * stringValue / numericValue / booleanValue / dateValue / stringValues.
   * Reading the GraphQL field names off a REST record yields silent nulls.
   */
  async getAssetAttributes(
    assetId: string,
  ): Promise<Array<{ id: string; typeId: string; typeName: string | null; kind: string | null; value: any }>> {
    const records = await this.restPaginate<any>('/rest/2.0/attributes', { assetId });
    return records.map((a) => ({
      id: a.id,
      typeId: a.type?.id,
      typeName: a.type?.name ?? null,
      kind: attrKindFromDiscriminator(a.type?.resourceDiscriminator ?? a.type?.resourceType),
      value: a.value ?? null,
    }));
  }

  /**
   * Read all OUTGOING relations for an asset via Core REST, enriched with the
   * relation type's role / co-role / source-type / target-type names.
   *
   * IMPORTANT: `/rest/2.0/relations` embeds only `{ id }` on the `type` object —
   * it does NOT carry role/coRole/sourceType/targetType. This helper joins each
   * relation against the instance's cached relation-type map so callers get the
   * full context without a second lookup.
   */
  async getAssetRelations(
    assetId: string,
  ): Promise<Array<{
    id: string;
    relTypeId: string;
    role: string | null;
    corole: string | null;
    srcTypeName: string | null;
    tgtTypeName: string | null;
    sourceId: string;
    targetId: string;
  }>> {
    const relTypes = await this.getRelationTypeMap();
    const rels = await this.restPaginate<any>('/rest/2.0/relations', { sourceId: assetId });
    return rels.map((r) => {
      const rt = relTypes.get(r.type?.id);
      return {
        id: r.id,
        relTypeId: r.type?.id,
        role: rt?.role ?? null,
        corole: rt?.coRole ?? rt?.corole ?? null,
        srcTypeName: rt?.sourceType?.name ?? null,
        tgtTypeName: rt?.targetType?.name ?? null,
        sourceId: r.source?.id,
        targetId: r.target?.id,
      };
    });
  }

  /**
   * Fetch a single attribute type by UUID, cached per instance for
   * MODEL_CACHE_TTL_MS. Returns null on 404/permission errors so callers can
   * degrade gracefully.
   */
  async getAttributeType(typeId: string): Promise<any | null> {
    const cache = cachesFor(this.instance).attributeTypes;
    const hit = cache.get(typeId);
    if (hit && Date.now() - hit.at < MODEL_CACHE_TTL_MS) return hit.type;
    try {
      const type = await this.restCall<any>(`/rest/2.0/attributeTypes/${encodeURIComponent(typeId)}`);
      cache.set(typeId, { at: Date.now(), type });
      return type;
    } catch (err) {
      // Cache a definitive "does not exist"; never cache transient/permission failures.
      if (isNotFound(err)) cache.set(typeId, { at: Date.now(), type: null });
      return null;
    }
  }

  /** True when the attribute type is a RICH_TEXT string attribute. */
  async isRichTextAttributeType(typeId: string): Promise<boolean> {
    const type = await this.getAttributeType(typeId);
    return type?.stringType === 'RICH_TEXT';
  }

  /**
   * Convert Markdown values targeting RICH_TEXT attribute types into HTML.
   * Non-rich-text targets, already-HTML values, and plain prose pass through
   * unchanged. Returns the (possibly rewritten) entries plus which typeIds
   * were converted, so tools can surface the conversion in their output.
   */
  async convertRichTextEntries<T extends { typeId: string; value: string }>(
    entries: T[],
  ): Promise<{ entries: T[]; convertedTypeIds: string[] }> {
    const convertedTypeIds: string[] = [];
    const out: T[] = [];
    for (const entry of entries) {
      const isRich = await this.isRichTextAttributeType(entry.typeId);
      const { value, converted } = toRichTextValue(entry.value, isRich);
      if (converted) convertedTypeIds.push(entry.typeId);
      out.push(converted ? { ...entry, value } : entry);
    }
    return { entries: out, convertedTypeIds };
  }

  /**
   * Fetch all relation types keyed by id, cached per instance for
   * MODEL_CACHE_TTL_MS since the operating model rarely changes mid-run.
   */
  async getRelationTypeMap(): Promise<Map<string, any>> {
    const caches = cachesFor(this.instance);
    if (caches.relationTypes && Date.now() - caches.relationTypes.at < MODEL_CACHE_TTL_MS) {
      return caches.relationTypes.map;
    }
    // Store the promise so concurrent callers share one fetch; drop it on failure.
    const map = this.restPaginate<any>('/rest/2.0/relationTypes', { sortField: 'ROLE', sortOrder: 'ASC' }).then(
      (types) => new Map(types.map((t) => [t.id, t])),
    );
    const entry = { at: Date.now(), map };
    caches.relationTypes = entry;
    map.catch(() => {
      if (caches.relationTypes === entry) caches.relationTypes = null;
    });
    return map;
  }

  /** Every asset type (id, name, publicId, parent), cached per instance for MODEL_CACHE_TTL_MS. */
  getAssetTypeList(): Promise<any[]> {
    return this.cachedList('assetTypes', () =>
      this.restPaginate<any>('/rest/2.0/assetTypes', { sortField: 'NAME', sortOrder: 'ASC' }),
    );
  }

  /** Every status (id, name), cached per instance for MODEL_CACHE_TTL_MS. */
  getStatusList(): Promise<any[]> {
    return this.cachedList('statuses', () => this.restPaginate<any>('/rest/2.0/statuses', { sortField: 'NAME', sortOrder: 'ASC' }));
  }

  /** A model listing shared by every client of the instance; the promise is cached so concurrent callers share one fetch. */
  private cachedList(slot: 'assetTypes' | 'statuses', fetchList: () => Promise<any[]>): Promise<any[]> {
    const caches = cachesFor(this.instance);
    const hit = caches[slot];
    if (hit && Date.now() - hit.at < MODEL_CACHE_TTL_MS) return hit.list;
    const list = fetchList();
    const entry = { at: Date.now(), list };
    caches[slot] = entry;
    list.catch(() => {
      if (caches[slot] === entry) caches[slot] = null;
    });
    return list;
  }

  /** Generate the Collibra UI URL for an asset */
  assetUrl(id: string): string {
    return `${this.instance.baseUrl}/asset/${id}`;
  }

  /** Generate the Collibra UI URL for a community */
  communityUrl(id: string): string {
    return `${this.instance.baseUrl}/community/${id}`;
  }

  /** Generate the Collibra UI URL for a domain */
  domainUrl(id: string): string {
    return `${this.instance.baseUrl}/domain/${id}`;
  }
}

/**
 * Recursively enrich REST API response objects with Collibra URLs.
 * Adds a `url` field to any object that has both `id` and a `resourceType`
 * matching Asset, Community, or Domain.
 */
export function enrichResponseUrls(baseUrl: string, obj: any): any {
  if (!obj || typeof obj !== 'object') return obj;

  const urlPaths: Record<string, string> = {
    Asset: 'asset',
    Community: 'community',
    Domain: 'domain',
  };

  if (Array.isArray(obj)) {
    return obj.map(item => enrichResponseUrls(baseUrl, item));
  }

  const result = { ...obj };

  if (result.id && result.resourceType && urlPaths[result.resourceType]) {
    result.url = `${baseUrl}/${urlPaths[result.resourceType]}/${result.id}`;
  }

  for (const key of Object.keys(result)) {
    const val = result[key];
    if (val && typeof val === 'object') {
      result[key] = enrichResponseUrls(baseUrl, val);
    }
  }

  return result;
}
