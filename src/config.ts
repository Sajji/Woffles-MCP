import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { resolve, dirname, join } from 'path';
import type { CollibraConfig } from './types.js';
import { AUTH_TYPES } from './utils/auth.js';
import { isSecretRef, resolveSecretRefs } from './utils/secrets.js';
import { AuditLog, type AuditSettings } from './utils/audit.js';
import { checkCompliance, fipsEnabled, type CompliancePosture } from './utils/compliance.js';
import { checkConfigShape } from './utils/config-schema.js';

let config: CollibraConfig | null = null;
let configFilePath: string | null = null;
let plaintextPasswordInstances: string[] = [];
let auditLog: AuditLog | null | undefined;
let complianceWarnings: string[] = [];
let unknownConfigKeys: string[] = [];

/** Non-fatal compliance findings from the last config load. */
export function getComplianceWarnings(): string[] {
  loadConfig();
  return complianceWarnings;
}

export function getCompliancePosture(): CompliancePosture {
  const cfg = loadConfig();
  const audit = getAuditSettings();
  return {
    mode: cfg.complianceMode ?? null,
    fips: fipsEnabled(),
    audit: { enabled: audit.enabled, logReads: audit.logReads },
    externalSources: cfg.externalSources?.starWars?.enabled === true,
    tls: cfg.instances.map((i) => ({
      name: i.name,
      verifyCertificates: !i.insecure,
      customCa: !!i.tls?.caFile,
      mutualTls: !!i.tls?.clientCertFile,
    })),
  };
}

export function getAuditSettings(): AuditSettings {
  const cfg = loadConfig();
  const a = cfg.audit ?? {};
  const compliance = cfg.complianceMode !== undefined;
  return {
    enabled: compliance || a.enabled === true,
    path: resolve(a.path || join(dirname(configFilePath ?? resolve('config.json')), 'logs', 'audit.jsonl')),
    logReads: a.logReads ?? compliance,
    maxBytes: a.maxBytes ?? 50 * 1024 * 1024,
  };
}

/** The process-wide audit log, or null when auditing is disabled. */
export function getAuditLog(): AuditLog | null {
  if (auditLog === undefined) {
    const settings = getAuditSettings();
    auditLog = settings.enabled ? new AuditLog(settings) : null;
  }
  return auditLog;
}

/** Names of instances whose password is stored literally in config.json (not via a secret reference). */
export function getPlaintextPasswordInstances(): string[] {
  loadConfig();
  return plaintextPasswordInstances;
}

/** Every resolved instance secret (passwords, client-key passphrases, proxy passwords), for redacting output. */
export function getConfiguredSecrets(): string[] {
  const cfg = loadConfig();
  return [
    ...cfg.instances.flatMap((i) => [i.password, i.tls?.clientKeyPassphrase, proxyPassword(i.proxy)]),
    cfg.http?.token,
    cfg.previewToken?.secret,
  ].filter((s): s is string => !!s);
}

function proxyPassword(proxy?: string): string | undefined {
  try {
    return proxy ? decodeURIComponent(new URL(proxy).password) || undefined : undefined;
  } catch {
    return undefined;
  }
}

export function loadConfig(configPath?: string): CollibraConfig {
  if (config) {
    return config;
  }

  // An explicitly named file must exist. Otherwise the usual file locations, then environment variables:
  // a configuration file always wins, so exporting COLLIBRA_MCP_* for another tool changes nothing here.
  const explicit = configPath || process.env.COLLIBRA_CONFIG_PATH;
  const candidates = explicit ? [resolve(explicit)] : configSearchPaths();
  const found = candidates.find((path) => existsSync(path));
  if (found) return setConfig(JSON.parse(readFileSync(found, 'utf-8')) as CollibraConfig, found);
  const fromEnvironment = explicit ? null : configFromEnvironment();
  if (fromEnvironment) return setConfig(fromEnvironment);
  throw new Error(
    `Configuration file not found at ${candidates.join(' or ')}. ` +
      'Please create a config.json file or set COLLIBRA_CONFIG_PATH environment variable' +
      (explicit ? '.' : ', or set COLLIBRA_MCP_API_URL (with COLLIBRA_MCP_API_USR and COLLIBRA_MCP_API_PWD) to configure one instance from the environment.'),
  );
}

/** Where a configuration file is looked for when none is named: the working directory, then the user's config directory. */
export function configSearchPaths(): string[] {
  const userDir =
    process.platform === 'win32' && process.env.APPDATA
      ? join(process.env.APPDATA, 'woffles-mcp')
      : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'woffles-mcp');
  return [resolve('config.json'), join(userDir, 'config.json')];
}

/** A value from the environment, or undefined when it is blank or an unfilled placeholder such as "${user_config.x}". */
function envValue(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value && !/^\$\{[^}]*\}$/.test(value) ? value : undefined;
}

/**
 * A one-instance configuration from COLLIBRA_MCP_* environment variables (the
 * names Collibra's own server uses), or null when COLLIBRA_MCP_API_URL is not
 * set. Read-only unless COLLIBRA_MCP_READ_ONLY is "false". Without a username
 * and password, callers supply their own over HTTP (passthrough).
 */
export function configFromEnvironment(): CollibraConfig | null {
  const url = envValue('COLLIBRA_MCP_API_URL');
  if (!url) return null;
  const hasAccount = !!envValue('COLLIBRA_MCP_API_USR') && !!envValue('COLLIBRA_MCP_API_PWD');
  const caFile = envValue('COLLIBRA_MCP_API_CA_FILE');
  const proxy = envValue('COLLIBRA_MCP_API_PROXY');
  return {
    readOnly: envValue('COLLIBRA_MCP_READ_ONLY')?.toLowerCase() !== 'false',
    instances: [
      {
        name: envValue('COLLIBRA_MCP_INSTANCE_NAME') ?? 'Collibra',
        baseUrl: url.replace(/\/+$/, ''),
        // Secret references, so the values are read where every other secret is and never count as plaintext.
        ...(hasAccount ? { username: '${env:COLLIBRA_MCP_API_USR}', password: '${env:COLLIBRA_MCP_API_PWD}' } : {}),
        ...(envValue('COLLIBRA_MCP_API_SKIP_TLS_VERIFY')?.toLowerCase() === 'true' ? { insecure: true } : {}),
        ...(caFile ? { tls: { caFile } } : {}),
        ...(proxy ? { proxy } : {}),
      },
    ],
    ...(hasAccount ? {} : { http: { auth: 'passthrough' as const } }),
  };
}

/**
 * Validate and install a configuration object: the same checks a config file
 * gets, without reading one. Use it to construct the server from code (tests,
 * embedding) instead of pointing COLLIBRA_CONFIG_PATH at a file. `sourcePath`
 * is where it came from, when it came from a file; relative defaults such as
 * the audit log location are resolved against it.
 */
export function setConfig(input: CollibraConfig, sourcePath?: string): CollibraConfig {
  const plaintext = (input.instances ?? [])
    .filter((i) => typeof i?.password === 'string' && !isSecretRef(i.password))
    .map((i) => i.name);
  const cfg = resolveSecretRefs(structuredClone(input));

  if (!cfg.instances || !Array.isArray(cfg.instances)) {
    throw new Error('Config must contain an "instances" array');
  }
  const http = cfg.http ?? {};
  const passthrough = http.auth === 'passthrough';

  for (const instance of cfg.instances) {
    // With passthrough each caller brings their own account, so a stored one is optional (but never half-given).
    const hasAccount = !!instance.username && !!instance.password;
    const accountOk = hasAccount || (passthrough && !instance.username && !instance.password);
    if (!instance.name || !instance.baseUrl || !accountOk) {
      throw new Error(`Invalid instance configuration: ${JSON.stringify({ ...instance, password: instance.password ? '***' : undefined, tls: instance.tls ? { ...instance.tls, clientKeyPassphrase: instance.tls.clientKeyPassphrase ? '***' : undefined } : undefined })}`);
    }
    const authType = instance.auth?.type ?? 'basic';
    if (!AUTH_TYPES.includes(authType)) {
      throw new Error(
        `Instance "${instance.name}": unsupported auth.type "${authType}". Use one of: ${AUTH_TYPES.join(', ')}. (OAuth is not supported.)`,
      );
    }
    if (!!instance.tls?.clientCertFile !== !!instance.tls?.clientKeyFile) {
      throw new Error(`Instance "${instance.name}": tls.clientCertFile and tls.clientKeyFile must be set together.`);
    }
    if (instance.timeoutMs !== undefined && !(Number.isFinite(instance.timeoutMs) && instance.timeoutMs > 0)) {
      throw new Error(`Instance "${instance.name}": timeoutMs must be a positive number of milliseconds.`);
    }
    if (instance.maxRetries !== undefined && !(Number.isInteger(instance.maxRetries) && instance.maxRetries >= 0)) {
      throw new Error(`Instance "${instance.name}": maxRetries must be a whole number, 0 or more.`);
    }
    if (instance.proxy !== undefined && !/^https?:\/\//i.test(instance.proxy)) {
      throw new Error(`Instance "${instance.name}": proxy must be an http:// or https:// URL.`);
    }
  }
  const ttl = cfg.previewToken?.ttlSeconds;
  if (ttl !== undefined && !(Number.isFinite(ttl) && ttl > 0)) {
    throw new Error('previewToken.ttlSeconds must be a positive number of seconds.');
  }
  validateHttp(http);

  // Remaining settings: wrong types are errors; unrecognised keys are reported at startup.
  const shape = checkConfigShape(cfg);
  if (shape.errors.length) {
    throw new Error(`Invalid configuration:\n  - ${shape.errors.join('\n  - ')}`);
  }

  const compliance = checkCompliance(cfg, plaintext);
  if (compliance.errors.length) {
    throw new Error(
      `Compliance check failed (${cfg.complianceMode ?? 'requireFips'}):\n  - ${compliance.errors.join('\n  - ')}`,
    );
  }

  config = cfg;
  configFilePath = sourcePath ? resolve(sourcePath) : null;
  plaintextPasswordInstances = plaintext;
  complianceWarnings = compliance.warnings;
  unknownConfigKeys = shape.unknownKeys;
  auditLog = undefined;
  return config;
}

/** Keys in the configuration that the server does not recognise (ignored; usually a typo). */
export function getUnknownConfigKeys(): string[] {
  loadConfig();
  return unknownConfigKeys;
}

/** True for an address only this machine can reach. */
export function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || host === '[::1]' || /^127\./.test(host);
}

/**
 * The HTTP listener must never accept credentials it cannot protect: beyond
 * localhost it needs both authentication and TLS, and the two ways of
 * authenticating cannot share the Authorization header.
 */
function validateHttp(http: NonNullable<CollibraConfig['http']>): void {
  if (http.auth !== undefined && http.auth !== 'server' && http.auth !== 'passthrough') {
    throw new Error(`http.auth must be "server" or "passthrough" (got "${http.auth}").`);
  }
  if (http.auth === 'passthrough' && http.token) {
    throw new Error('http.token cannot be combined with http.auth "passthrough": both use the Authorization header. Remove the token.');
  }
  if (!!http.tls?.certFile !== !!http.tls?.keyFile) {
    throw new Error('http.tls.certFile and http.tls.keyFile must be set together.');
  }
  if (http.maxBodyBytes !== undefined && !(Number.isInteger(http.maxBodyBytes) && http.maxBodyBytes > 0)) {
    throw new Error('http.maxBodyBytes must be a positive whole number of bytes.');
  }
  const host = http.host ?? '127.0.0.1';
  if (isLoopbackHost(host)) return;
  if (http.auth !== 'passthrough' && !http.token) {
    throw new Error(`http.host "${host}" is reachable from other machines, so it needs authentication: set http.auth "passthrough" or http.token.`);
  }
  if (!http.tls && http.tlsTerminatedByProxy !== true) {
    throw new Error(
      `http.host "${host}" is reachable from other machines, so credentials must be encrypted in transit: ` +
        'set http.tls (certFile and keyFile), or http.tlsTerminatedByProxy: true when a reverse proxy terminates TLS.',
    );
  }
}

export function getInstances(): CollibraConfig['instances'] {
  return loadConfig().instances;
}

export function getInstance(name: string) {
  const instances = getInstances();
  const instance = instances.find(i => i.name === name);
  
  if (!instance) {
    throw new Error(
      `Instance "${name}" not found. Available instances: ${instances.map(i => i.name).join(', ')}`
    );
  }
  
  return instance;
}

/** True when nothing can be written: the global flag is set, or every instance is read-only. */
export function isReadOnly(): boolean {
  const cfg = loadConfig();
  return cfg.readOnly === true || (cfg.instances.length > 0 && cfg.instances.every((i) => i.readOnly === true));
}

/** True when write tools must refuse this instance (global flag, or the instance's own). */
export function isInstanceReadOnly(name: string): boolean {
  const cfg = loadConfig();
  return cfg.readOnly === true || cfg.instances.find((i) => i.name === name)?.readOnly === true;
}

/**
 * Read the optional per-tool enable/disable configuration. `enabledTools`
 * (allowlist) is honoured via config.json or the COLLIBRA_ENABLED_TOOLS env
 * var; `disabledTools` (denylist) via config.json or COLLIBRA_DISABLED_TOOLS.
 * Env vars are comma-separated lists and override the config file when set.
 * The allowlist takes precedence: when it is non-empty the denylist is ignored.
 */
export function getToolToggles(): { enabled: string[]; disabled: string[] } {
  const cfg = loadConfig();
  const parseEnv = (v?: string): string[] =>
    (v || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

  const envEnabled = parseEnv(process.env.COLLIBRA_ENABLED_TOOLS);
  const envDisabled = parseEnv(process.env.COLLIBRA_DISABLED_TOOLS);

  const enabled = envEnabled.length > 0 ? envEnabled : cfg.enabledTools || [];
  const disabled = envDisabled.length > 0 ? envDisabled : cfg.disabledTools || [];

  return { enabled, disabled };
}

/**
 * Decide whether a tool name is permitted by the enable/disable toggles.
 * Read-only filtering is handled separately.
 */
export function isToolEnabledByConfig(toolName: string): boolean {
  const { enabled, disabled } = getToolToggles();
  if (enabled.length > 0) return enabled.includes(toolName);
  if (disabled.length > 0) return !disabled.includes(toolName);
  return true;
}

/**
 * Resolve the Star Wars external source configuration. Opt-in: disabled unless
 * `externalSources.starWars.enabled` is explicitly `true`, so a default
 * deployment never calls a public internet API (a FedRAMP boundary concern).
 */
export function getStarWarsSource(): { enabled: boolean; baseUrl: string } {
  const starWars = loadConfig().externalSources?.starWars;
  return {
    enabled: starWars?.enabled === true,
    baseUrl: (starWars?.baseUrl || 'https://www.swapi.tech/api').replace(/\/+$/, ''),
  };
}


