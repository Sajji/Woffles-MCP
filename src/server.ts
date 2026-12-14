/**
 * Builds the MCP server. Separate from the process entry point (index.ts) so
 * a server can be constructed from a configuration object — in tests or when
 * embedding — without a config file or environment variables.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import Ajv from 'ajv';
import { readFileSync } from 'fs';
import { getConfiguredSecrets, getInstances, isInstanceReadOnly, isReadOnly, loadConfig, setConfig } from './config.js';
import type { CollibraConfig } from './types.js';
import { runWithContext, type RequestContext } from './utils/request-context.js';
import { redactSecrets } from './utils/secrets.js';
import { failureMessage } from './utils/tool-result.js';
import { unavailableTools } from './utils/capabilities.js';
import { setTimeout as sleep } from 'node:timers/promises';

/** How long tools/list waits for capability probes before listing everything. */
const HIDE_PROBE_WAIT_MS = 5000;

export const PKG: { name: string; version: string } = (() => {
  try {
    const p = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8'));
    return { name: p.name, version: p.version };
  } catch {
    return { name: 'collibra-mcp-server', version: '0.0.0' };
  }
})();

/** What stays fixed for one MCP session (in stateless HTTP mode, one request). */
export interface SessionContext {
  /** The caller's own Collibra credentials (HTTP passthrough). */
  credentials?: RequestContext['credentials'];
}

/** Sentence for the server instructions describing which instances cannot be written to. */
function readOnlyNote(): string {
  if (isReadOnly()) return ' This server is running in read-only mode: write tools are disabled.';
  const readOnly = getInstances().filter((i) => isInstanceReadOnly(i.name)).map((i) => i.name);
  return readOnly.length ? ` Read-only instances (write tools refuse them): ${readOnly.join(', ')}.` : '';
}

export type ServerFactory = (session?: SessionContext) => Server;

/**
 * Install the configuration (the given object, or the config file) and return
 * a factory for MCP servers. A factory rather than one server because the
 * stateless HTTP transport needs a server per request.
 */
export async function createServerFactory(config?: CollibraConfig): Promise<ServerFactory> {
  if (config) setConfig(config);
  else loadConfig();
  // Imported only once configuration is in place: the registry reads it when first loaded.
  const registry = await import('./tools/index.js');

  // Warn-only output validation (config `validateOutput: true`). Deliberately not the
  // input validator's Ajv instance: that one coerces types, which would rewrite results.
  const validateOutput = loadConfig().validateOutput === true;
  const ajv = new (Ajv as any)({ strict: false, allowUnionTypes: true });
  const validators = new Map<string, any>();

  function validateStructured(toolName: string, structured: unknown): void {
    if (!validateOutput || structured === undefined) return;
    try {
      let validate = validators.get(toolName);
      if (validate === undefined) {
        const schema = registry.outputSchemaOf(toolName);
        validate = schema ? ajv.compile(schema) : null;
        validators.set(toolName, validate);
      }
      if (validate && !validate(structured)) {
        console.error(
          `⚠ [validateOutput] ${toolName} output does not match its outputSchema: ${ajv.errorsText(validate.errors)}`,
        );
      }
    } catch (err) {
      console.error(`⚠ [validateOutput] schema check failed for ${toolName}: ${(err as Error).message}`);
    }
  }

  return (session: SessionContext = {}) => {
    const server = new Server(
      {
        name: PKG.name,
        title: 'Woffles MCP Server for Collibra',
        version: PKG.version,
      },
      {
        capabilities: {
          tools: {},
          logging: {},
        },
        instructions:
          'Most tools take an "instance_name" argument identifying a configured Collibra instance. ' +
          'Call get_instances first (no arguments) to discover the valid instance names. ' +
          'A result with isError=true means the call failed; read its message before retrying. ' +
          'Call list_collibra_skills to discover workflow guides for multi-step tasks.' +
          readOnlyNote(),
      },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const tools = registry.listTools();
      const instances = getInstances();
      if (loadConfig().hideUnavailableTools !== true || instances.length !== 1) return { tools };
      // Tools the single configured instance cannot serve are left out. Listing never
      // waits long for the probes: if they are slow, everything is listed this time.
      const hidden = await Promise.race([
        runWithContext({ credentials: session.credentials }, () => unavailableTools(instances[0])).catch(() => new Set<string>()),
        sleep(HIDE_PROBE_WAIT_MS, new Set<string>(), { ref: false }),
      ]);
      return { tools: tools.filter((t) => !hidden.has(registry.canonicalOf(t.name))) };
    });

    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const { name, arguments: args } = request.params;
      const secrets = [...getConfiguredSecrets(), ...(session.credentials ? [session.credentials.password] : [])];

      try {
        // The context carries the abort signal and caller credentials to every Collibra request this call makes.
        const result = await runWithContext({ signal: extra.signal, credentials: session.credentials }, () =>
          registry.executeTool(name, args || {}),
        );
        const response: any = { content: [{ type: 'text', text: redactSecrets(result.text, secrets) }] };
        // Tools report most failures as a structured payload rather than throwing;
        // flag them so clients and agents can tell a failed call from a successful one.
        if (failureMessage(result) !== undefined) response.isError = true;

        if (result.structured !== undefined) {
          const json = JSON.stringify(result.structured);
          const redacted = redactSecrets(json, secrets);
          response.structuredContent = redacted === json ? result.structured : JSON.parse(redacted);
          validateStructured(name, response.structuredContent);
        }

        return response;
      } catch (error) {
        const text = JSON.stringify({ error: true, message: (error as Error).message, tool: name });
        return { content: [{ type: 'text', text: redactSecrets(text, secrets) }], isError: true };
      }
    });

    return server;
  };
}

/** Build one MCP server from a configuration object (or the config file when omitted). */
export async function createServer(config?: CollibraConfig, session?: SessionContext): Promise<Server> {
  return (await createServerFactory(config))(session);
}
