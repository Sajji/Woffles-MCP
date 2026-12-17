/**
 * Which optional Collibra features an instance has.
 *
 * Several tool families depend on services that are not present on every
 * instance (technical lineage, Semantic Blueprint, assessments, data
 * contracts, classification, the GraphQL API). Each family is probed with the
 * same cheap list request its own tools make, and the answer is cached, so a
 * tool that cannot work is refused with one clear message instead of a raw
 * 401 or 404 from deep inside a call.
 *
 * Only "the API is not there" counts as unavailable. A permission error is
 * reported but never blocks a tool: another call in the family may be allowed.
 */
import { getInstance, loadConfig } from '../config.js';
import type { CollibraInstance } from '../types.js';
import { CollibraClient, CollibraHttpError } from './collibra-client.js';
import { currentContext } from './request-context.js';

export type CapabilityState = 'available' | 'unavailable' | 'forbidden' | 'unknown';

export interface CapabilityStatus {
  state: CapabilityState;
  /** Why the feature is unavailable or forbidden, in plain words. */
  reason?: string;
}

interface CapabilityDefinition {
  /** What the feature is called, for messages. */
  label: string;
  /** The cheapest request that proves the feature's API answers. */
  probe: (client: CollibraClient) => Promise<unknown>;
  /** Tools that cannot work without the feature. */
  tools: string[];
  /** A 401 means the feature is not provisioned, not that the credentials are wrong. */
  unauthorizedMeansUnavailable?: boolean;
  /** What to do instead, added to the refusal message. */
  advice?: string;
}

export const CAPABILITIES = {
  lineage: {
    label: 'technical lineage',
    probe: (c) => c.restCall('/technical_lineage_resource/rest/lineageGraphRead/v1/entities?limit=1'),
    tools: [
      'get_lineage', 'get_lineage_upstream', 'get_lineage_downstream', 'get_lineage_entity',
      'get_lineage_transformation', 'search_lineage_entities', 'search_lineage_transformations',
    ],
    unauthorizedMeansUnavailable: true,
    advice:
      'Ask a Collibra admin to confirm that technical lineage is provisioned for this environment and that this user can ' +
      'access the lineage data sources. Business lineage through relations (get_asset_relations, find_traversal_path) still works.',
  },
  contextSpecifications: {
    label: 'Semantic Blueprint (context specifications)',
    probe: (c) => c.restCall('/rest/semanticBlueprint/v1/contextSpecifications?limit=1&offset=0'),
    tools: ['list_context_specifications', 'get_context_specification'],
  },
  assessments: {
    label: 'Assessments',
    probe: (c) => c.restCall('/rest/assessments/v2/assessments?limit=1'),
    tools: [
      'list_assessments', 'get_assessment', 'get_assessment_by_review', 'list_assessment_templates', 'get_assessment_template',
      'list_assessment_attachments', 'create_assessment', 'update_assessment', 'edit_assessment', 'retake_assessment',
      'get_assessment_questionnaire', 'upload_assessment_attachment', 'download_assessment_attachment',
    ],
  },
  dataContracts: {
    label: 'data contracts',
    probe: (c) => c.restCall('/rest/dataProduct/v1/dataContracts?includeTotal=true&limit=1'),
    tools: ['list_data_contract', 'pull_data_contract_manifest', 'push_data_contract_manifest', 'init_data_contract'],
  },
  dataClasses: {
    label: 'data classes (Classification service)',
    probe: (c) => c.restCall('/rest/classification/v1/dataClasses?limit=1&offset=0'),
    tools: ['search_data_class'],
  },
  classificationMatches: {
    label: 'data classification matches',
    probe: (c) => c.restCall('/rest/catalog/1.0/dataClassification/classificationMatches?limit=1&offset=0'),
    tools: ['search_data_classification_match', 'add_data_classification_match', 'remove_data_classification_match'],
  },
  graphql: {
    label: 'the Knowledge Graph GraphQL API',
    probe: (c) => c.graphqlQuery('query { assets(limit: 1) { id } }'),
    tools: ['query_assets', 'get_asset_by_id', 'get_asset_relations', 'get_api_catalog', 'search_catalog_columns'],
  },
} satisfies Record<string, CapabilityDefinition>;

export type CapabilityName = keyof typeof CAPABILITIES;
export const CAPABILITY_NAMES = Object.keys(CAPABILITIES) as CapabilityName[];

const capabilityByTool = new Map<string, CapabilityName>(
  CAPABILITY_NAMES.flatMap((name) => (CAPABILITIES[name] as CapabilityDefinition).tools.map((tool) => [tool, name] as const)),
);

/** The feature a tool depends on, if any. */
export function capabilityOf(toolName: string): CapabilityName | undefined {
  return capabilityByTool.get(toolName);
}

/** Tools are refused on instances known to lack their feature unless `capabilityChecks` is false. */
export function capabilityChecksEnabled(): boolean {
  return loadConfig().capabilityChecks !== false;
}

const AVAILABLE_TTL_MS = 60 * 60 * 1000;
/** Short, so a feature that gets enabled (or a permission that gets granted) is noticed soon. */
const NEGATIVE_TTL_MS = 10 * 60 * 1000;

/** `expiresAt` is set once the probe settles; an inconclusive probe (timeout, server error) expires at once. */
const cache = new Map<string, { status: Promise<CapabilityStatus>; expiresAt: number | null }>();

function classify(definition: CapabilityDefinition, error: unknown): CapabilityStatus {
  if (!(error instanceof CollibraHttpError)) return { state: 'unknown' };
  if (error.status === 404 || (error.status === 401 && definition.unauthorizedMeansUnavailable)) {
    return {
      state: 'unavailable',
      reason:
        error.status === 404
          ? 'its API is not present (the feature is not enabled, or this Collibra version does not include it)'
          : 'the service rejected the user mapping (the feature is not provisioned for this environment or this user)',
    };
  }
  if (error.status === 403) return { state: 'forbidden', reason: 'the account in use lacks the permission for it' };
  // A bad-request answer still proves the API is there.
  if (error.status === 400) return { state: 'available' };
  return { state: 'unknown' };
}

/** The (cached) status of one feature on one instance, for the account this request runs as. */
export function checkCapability(instance: CollibraInstance, capability: CapabilityName, refresh = false): Promise<CapabilityStatus> {
  const definition: CapabilityDefinition = CAPABILITIES[capability];
  // Per caller: in passthrough mode a permission answer belongs to one user.
  const key = [instance.name, instance.baseUrl, currentContext().credentials?.username ?? '', capability].join('|');
  const hit = cache.get(key);
  if (hit && !refresh && (hit.expiresAt === null || Date.now() < hit.expiresAt)) return hit.status;

  const status = definition
    .probe(new CollibraClient(instance))
    .then((): CapabilityStatus => ({ state: 'available' }))
    .catch((error) => classify(definition, error));
  const entry: { status: Promise<CapabilityStatus>; expiresAt: number | null } = { status, expiresAt: null };
  cache.set(key, entry);
  void status.then((result) => {
    const ttl = result.state === 'available' ? AVAILABLE_TTL_MS : result.state === 'unknown' ? 0 : NEGATIVE_TTL_MS;
    entry.expiresAt = Date.now() + ttl;
  });
  return status;
}

/** Every feature's status on an instance. */
export async function probeCapabilities(instance: CollibraInstance, refresh = false): Promise<Record<CapabilityName, CapabilityStatus>> {
  const statuses = await Promise.all(CAPABILITY_NAMES.map((name) => checkCapability(instance, name, refresh)));
  return Object.fromEntries(CAPABILITY_NAMES.map((name, i) => [name, statuses[i]])) as Record<CapabilityName, CapabilityStatus>;
}

/**
 * Throw when the tool's feature is known to be missing on the instance.
 * Anything short of that (forbidden, unknown, checks switched off) lets the
 * tool run and report its own result.
 */
export async function assertCapability(toolName: string, instanceName: unknown): Promise<void> {
  const capability = capabilityOf(toolName);
  if (!capability || typeof instanceName !== 'string' || !capabilityChecksEnabled()) return;
  const status = await checkCapability(getInstance(instanceName), capability);
  if (status.state !== 'unavailable') return;
  const definition: CapabilityDefinition = CAPABILITIES[capability];
  throw new Error(
    `${toolName} needs ${definition.label}, which is not available on instance "${instanceName}": ${status.reason}. ` +
      (definition.advice ? `${definition.advice} ` : '') +
      'Call get_instances with include_capabilities=true to see what each instance supports.',
  );
}

/** Tools whose feature is missing on the instance (used to hide them from tools/list). */
export async function unavailableTools(instance: CollibraInstance): Promise<Set<string>> {
  const statuses = await probeCapabilities(instance);
  return new Set(
    CAPABILITY_NAMES.filter((name) => statuses[name].state === 'unavailable').flatMap((name) => (CAPABILITIES[name] as CapabilityDefinition).tools),
  );
}

/** Collibra version and build of an instance, or null when it cannot be read. */
export async function instanceVersion(instance: CollibraInstance): Promise<{ version: string | null; buildNumber: string | null } | null> {
  try {
    const info = await new CollibraClient(instance).restCall<any>('/rest/2.0/application/info');
    const v = info?.version ?? {};
    const version = v.fullVersion ?? ([v.major, v.minor].filter((n) => n !== undefined).join('.') || null);
    return { version, buildNumber: info?.buildNumber ?? null };
  } catch {
    return null;
  }
}

/** Test hook: forget every probe result. */
export function resetCapabilityCache(): void {
  cache.clear();
}
