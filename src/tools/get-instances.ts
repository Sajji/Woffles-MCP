import { getInstances, isReadOnly, isInstanceReadOnly, getCompliancePosture } from '../config.js';
import { ok } from '../utils/tool-result.js';
import type { ToolResult } from '../types.js';
import { CAPABILITY_NAMES, instanceVersion, probeCapabilities } from '../utils/capabilities.js';

export const getInstancesTool = {
  name: 'get_instances',
  description: 'List the Collibra instances configured in this server\'s config.json. Every other tool requires an ' +
    '"instance_name" argument — call this tool first (no arguments needed) to discover the valid values before ' +
    'calling any other tool. Each instance reports whether it is read-only (write tools refuse it). Also reports ' +
    'the server\'s security posture (compliance mode, FIPS, audit, TLS per instance). ' +
    'Set include_capabilities=true to also check each instance live: its Collibra version and which optional ' +
    'features it has (technical lineage, Semantic Blueprint, assessments, data contracts, classification, GraphQL). ' +
    'Tools that need a missing feature are refused on that instance.',
  inputSchema: {
    type: 'object',
    properties: {
      include_capabilities: {
        type: 'boolean',
        description: 'Probe each instance for its version and optional features (a few quick requests per instance). Default false.',
        default: false,
      },
    },
  },
  outputSchema: {
    type: 'object',
    description: 'Structured result payload. Fields vary by tool; see inline JSON for details.',
    additionalProperties: true,
  },
};

export async function executeGetInstances(args: any = {}): Promise<ToolResult> {
  const instances = await Promise.all(
    getInstances().map(async (instance) => ({
      name: instance.name,
      baseUrl: instance.baseUrl,
      readOnly: isInstanceReadOnly(instance.name),
      insecure: !!instance.insecure,
      authType: instance.auth?.type ?? 'basic',
      ...(args.include_capabilities === true ? await liveDetails(instance) : {}),
    })),
  );

  return ok({ instances, readOnly: isReadOnly(), security: getCompliancePosture() });
}

/** Version and feature availability, probed now (not from cache) so a fixed instance shows as fixed. */
async function liveDetails(instance: ReturnType<typeof getInstances>[number]) {
  const [version, statuses] = await Promise.all([instanceVersion(instance), probeCapabilities(instance, true)]);
  const notes = Object.fromEntries(CAPABILITY_NAMES.filter((name) => statuses[name].reason).map((name) => [name, statuses[name].reason]));
  return {
    version: version?.version ?? null,
    buildNumber: version?.buildNumber ?? null,
    capabilities: Object.fromEntries(CAPABILITY_NAMES.map((name) => [name, statuses[name].state])),
    ...(Object.keys(notes).length ? { capabilityNotes: notes } : {}),
  };
}
