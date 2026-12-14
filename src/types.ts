// Configuration types
export interface CollibraInstance {
  name: string;
  baseUrl: string;
  /**
   * The account requests run as. Optional only with `http.auth: "passthrough"`,
   * where each caller supplies their own credentials; when both are set they
   * are the fallback for calls that arrive without any.
   */
  username?: string;
  password?: string;
  /** Development only: skip TLS certificate verification. Prefer `tls.caFile`. */
  insecure?: boolean;
  /** How requests authenticate. Default: `{ type: 'basic' }`. OAuth is intentionally not supported. */
  auth?: { type?: 'basic' | 'session' };
  /** Transport security: custom CA bundle and/or mutual-TLS client certificate (PEM files). */
  tls?: {
    caFile?: string;
    clientCertFile?: string;
    clientKeyFile?: string;
    clientKeyPassphrase?: string;
  };
  /**
   * HTTP(S) proxy for this instance, e.g. `http://proxy.agency.example:8080`.
   * When unset, the HTTP_PROXY / HTTPS_PROXY / NO_PROXY environment variables apply.
   */
  proxy?: string;
  /** How long to wait for a Collibra response, in milliseconds. Default: 60000. */
  timeoutMs?: number;
  /** Retries for read requests answered 429/502/503/504 or dropped mid-connection. Default: 2. */
  maxRetries?: number;
  /** When true, write tools refuse this instance even if the server as a whole is writable. */
  readOnly?: boolean;
}

/**
 * Standard return shape for tool executors that opt in to structured output.
 * Tools may still return a plain string for backward compatibility — the
 * dispatcher will treat that as `{ text: <string> }`.
 */
export interface ToolResult {
  /** Human-readable text content (typically JSON.stringify of `structured`). */
  text: string;
  /** Parseable object emitted via MCP `structuredContent`. */
  structured?: unknown;
}

/**
 * Configuration for a single external (non-Collibra) source.
 */
export interface StarWarsSourceConfig {
  /** Opt-in: the Star Wars source is only used when this is explicitly true. Default: false. */
  enabled?: boolean;
  /** Base URL of the Star Wars API. Default: https://www.swapi.tech/api */
  baseUrl?: string;
}

/**
 * Optional catalog of external (non-Collibra) sources the server can federate
 * queries across. Designed to be extended with additional public/internal APIs.
 */
export interface ExternalSourcesConfig {
  starWars?: StarWarsSourceConfig;
}

export interface CollibraConfig {
  instances: CollibraInstance[];
  /** When true, no instance can be written to. Individual instances can also set `readOnly`. */
  readOnly?: boolean;
  /**
   * Preview tokens: applying a previewed write (confirm=true) must present the
   * token its preview returned. `secret` (use a secret reference) lets several
   * server processes accept each other's tokens; without it tokens are valid
   * for the issuing process only. `ttlSeconds` defaults to 900.
   */
  previewToken?: { secret?: string; ttlSeconds?: number };
  /**
   * Optional allowlist of tool names to expose. When set and non-empty, ONLY
   * these tools are enabled (all others hidden). Takes precedence over
   * `disabledTools`. Mutually exclusive with it in practice.
   */
  enabledTools?: string[];
  /**
   * Optional denylist of tool names to hide. Ignored when `enabledTools` is
   * set and non-empty.
   */
  disabledTools?: string[];
  /** Optional non-Collibra sources (e.g. the public Star Wars API). */
  externalSources?: ExternalSourcesConfig;
  /** Optional external skills directory (layout: <dir>/<namespace>/<name>/SKILL.md). */
  skillsDir?: string;
  /**
   * Optional HTTP transport settings. When enabled the server speaks
   * streamable HTTP instead of stdio. It listens on localhost unless `host`
   * says otherwise.
   */
  http?: {
    enabled?: boolean;
    port?: number;
    /** Optional bearer token clients must send (`Authorization: Bearer …`). Use a secret reference. Not used with passthrough. */
    token?: string;
    /** Interface to listen on. Default 127.0.0.1. Anything else requires authentication and TLS (`tls` or `tlsTerminatedByProxy`). */
    host?: string;
    /**
     * Whose Collibra account tool calls run as. "server" (default): the
     * account configured on the instance. "passthrough": the caller's own,
     * taken from the `Authorization: Basic` header of each request.
     */
    auth?: 'server' | 'passthrough';
    /** Host header values to accept besides the loopback names (e.g. the public name behind a reverse proxy). */
    allowedHosts?: string[];
    /** Browser origins to accept besides loopback origins. */
    allowedOrigins?: string[];
    /** Serve HTTPS directly with this certificate (PEM files). */
    tls?: { certFile: string; keyFile: string; keyPassphrase?: string };
    /** Declares that a reverse proxy in front of this server terminates TLS. */
    tlsTerminatedByProxy?: boolean;
    /** Largest request body accepted, in bytes. Default 4194304 (4 MiB). */
    maxBodyBytes?: number;
  };
  /** When true, tool outputs are validated against their outputSchema (warn-only). */
  validateOutput?: boolean;
  /**
   * Refuse a tool up front when its instance is known to lack the feature it
   * needs (technical lineage, Semantic Blueprint, assessments, …). Default
   * true; set false to let every call through to Collibra.
   */
  capabilityChecks?: boolean;
  /**
   * Leave tools out of tools/list when the configured instance lacks their
   * feature. Applies only when exactly one instance is configured. Default false.
   */
  hideUnavailableTools?: boolean;
  /**
   * Also advertise legacy (superseded) tools in tools/list. They are always
   * callable; by default they are hidden to keep the advertised surface small.
   */
  listLegacyTools?: boolean;
  /**
   * Tamper-evident audit trail (hash-chained JSONL). Off by default; forced on
   * by `complianceMode`. `path` defaults to `<config dir>/logs/audit.jsonl`.
   */
  audit?: { enabled?: boolean; path?: string; logReads?: boolean; maxBytes?: number };
  /**
   * Hardened deployment posture enforced at startup (see src/utils/compliance.ts).
   * "fedramp": https + verified TLS, secret references only, no external
   * sources, mandatory audit, FIPS check.
   */
  complianceMode?: 'fedramp';
  /** Fail startup unless Node's crypto is in FIPS mode. */
  requireFips?: boolean;
}

// Asset Type types
export interface AssetTypeParent {
  id: string;
  resourceType: string;
  resourceDiscriminator: string;
  name: string;
}

export interface AssetTypeSymbolData {
  color: string;
  symbolType: string;
  acronymCode?: string;
}

export interface AssetType {
  id: string;
  createdBy: string;
  createdOn: number;
  lastModifiedBy: string;
  lastModifiedOn: number;
  system: boolean;
  resourceType: string;
  name: string;
  description?: string;
  publicId: string;
  parent?: AssetTypeParent;
  symbolData?: AssetTypeSymbolData;
  displayNameEnabled: boolean;
  ratingEnabled: boolean;
  finalType: boolean;
  lockStatuses: boolean;
  product: string;
  appliedTraits: any[];
}

export interface AssetTypesResponse {
  total: number;
  offset: number;
  limit: number;
  results: AssetType[];
}
