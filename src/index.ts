#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  loadConfig,
  getInstances,
  isInstanceReadOnly,
  isLoopbackHost,
  getPlaintextPasswordInstances,
  getCompliancePosture,
  getComplianceWarnings,
  getUnknownConfigKeys,
  getAuditSettings,
} from './config.js';
import { DEFAULT_HTTP_PORT, startHttpServer } from './http.js';
import { createServerFactory } from './server.js';

// Configuration loads before the server is built, so a bad config fails startup with a clear message.
try {
  loadConfig();
} catch (error) {
  console.error('✗ Failed to load configuration:', (error as Error).message);
  process.exit(1);
}

const buildServer = await createServerFactory();

try {
  const instances = getInstances();
  console.error(`✓ Loaded configuration with ${instances.length} Collibra instance(s):`);
  instances.forEach(instance => {
    console.error(`  - ${instance.name}: ${instance.baseUrl}${isInstanceReadOnly(instance.name) ? ' (read-only)' : ''}`);
    if (instance.insecure) {
      console.error(`  ⚠ WARNING: TLS certificate verification is DISABLED for "${instance.name}" (insecure: true) — do not use in production. Prefer tls.caFile.`);
    }
  });
  const plaintext = getPlaintextPasswordInstances();
  if (plaintext.length) {
    console.error(
      `  ⚠ WARNING: plaintext password in config.json for: ${plaintext.join(', ')}. ` +
        'Use a secret reference instead: "${env:NAME}", "${file:/path}" or "${keychain:target}".',
    );
  }
  const posture = getCompliancePosture();
  if (posture.mode) {
    console.error(`✓ Compliance mode: ${posture.mode} (audit: on${posture.audit.logReads ? ', including reads' : ''}; FIPS: ${posture.fips ? 'on' : 'off'})`);
  }
  for (const w of getComplianceWarnings()) console.error(`  ⚠ COMPLIANCE: ${w}`);
  const unknown = getUnknownConfigKeys();
  if (unknown.length) console.error(`  ⚠ WARNING: unrecognised configuration keys are ignored: ${unknown.join(', ')}.`);
  const audit = getAuditSettings();
  if (audit.enabled) console.error(`✓ Audit log: ${audit.path}`);
} catch (error) {
  console.error('✗ Failed to enumerate instances:', (error as Error).message);
  process.exit(1);
}

/** Resolve HTTP mode from --http[=port] CLI flag, env var, or config. */
function resolveHttpMode(): { enabled: boolean; port: number } {
  const cfg = loadConfig().http || {};
  let enabled = cfg.enabled === true;
  let port = cfg.port ?? DEFAULT_HTTP_PORT;
  const arg = process.argv.find((a) => a === '--http' || a.startsWith('--http='));
  if (arg) {
    enabled = true;
    const eq = arg.split('=')[1];
    if (eq) port = Number(eq);
  }
  if (process.env.COLLIBRA_MCP_HTTP_PORT) {
    enabled = true;
    port = Number(process.env.COLLIBRA_MCP_HTTP_PORT);
  }
  return { enabled, port };
}

/** Run `stop` once on SIGTERM / SIGINT, then exit. */
function onShutdown(stop: () => Promise<void>): void {
  let stopping = false;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      console.error(`Received ${signal}; shutting down.`);
      stop().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    });
  }
}

async function runStdio(): Promise<void> {
  const withoutAccount = getInstances().filter((i) => !i.username).map((i) => i.name);
  if (withoutAccount.length) {
    throw new Error(
      `No stored credentials for: ${withoutAccount.join(', ')}. Over stdio every call runs as the configured account; ` +
        'add username and password, or run over HTTP (--http) where http.auth "passthrough" takes them from each request.',
    );
  }
  const server = buildServer();
  await server.connect(new StdioServerTransport());
  onShutdown(() => server.close());
  console.error('Collibra MCP Server running on stdio');
}

async function runHttp(port: number): Promise<void> {
  const settings = loadConfig().http ?? {};
  const handle = await startHttpServer(buildServer, settings, port);
  onShutdown(() => handle.close());
  const reach = isLoopbackHost(settings.host ?? '127.0.0.1') ? 'localhost only' : 'reachable from other machines';
  const auth =
    settings.auth === 'passthrough' ? "each caller's Collibra credentials (Basic)" : settings.token ? 'bearer token' : 'none';
  console.error(`Collibra MCP Server running on ${handle.url} (streamable HTTP, stateless, ${reach}; authentication: ${auth})`);
}

async function main() {
  const { enabled, port } = resolveHttpMode();
  if (!enabled) return runStdio();
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid HTTP port: ${port}`);
  }
  await runHttp(port);
}

main().catch((error) => {
  console.error('Fatal error:', (error as Error).message ?? error);
  process.exit(1);
});
