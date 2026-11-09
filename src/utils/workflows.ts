import type { CollibraClient } from './collibra-client.js';
import type { NextAction } from './tool-result.js';

/**
 * Workflow helpers shared by the workflow tools and the write tools that warn
 * about event-triggered workflows.
 *
 * Collibra has two kinds of workflow definition:
 *   - event-triggered: `startEvents` is non-empty (ASSET_ADDED,
 *     ASSET_STATUS_CHANGED, …); the platform starts them when the event occurs.
 *   - user-initiated: no start events; a user starts them on an item covered by
 *     the definition's assignment rules, or globally.
 */

export type WorkflowTrigger = 'user' | 'event';
export type BusinessItemType = 'ASSET' | 'DOMAIN' | 'COMMUNITY';

/** API query parameter that filters definitions applicable to a business item. */
export const ITEM_FILTER_PARAM: Record<BusinessItemType, string> = {
  ASSET: 'assetId',
  DOMAIN: 'domainId',
  COMMUNITY: 'communityId',
};

export function triggerOf(d: any): WorkflowTrigger {
  return Array.isArray(d?.startEvents) && d.startEvents.length > 0 ? 'event' : 'user';
}

/** What a definition can run against: ASSET, DOMAIN, COMMUNITY, USER or GLOBAL. */
export function scopeOf(d: any): string | null {
  return d?.businessItemDiscriminator ?? d?.businessItemResourceType ?? (d?.global ? 'GLOBAL' : null);
}

const compact = (o: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0)));

/** Compact definition summary with its trigger kind; empty fields are dropped. */
export function summarizeDefinition(d: any): Record<string, unknown> {
  return compact({
    id: d.id,
    name: d.name,
    description: d.description || null,
    enabled: d.enabled ?? null,
    trigger: triggerOf(d),
    startEvents: d.startEvents ?? [],
    scope: scopeOf(d),
    startLabel: d.startLabel || null,
    formRequired: d.formRequired || null,
    exclusivity: d.exclusivity ?? null,
  });
}

/**
 * The tool (and op) on this server that causes each start event, or null when
 * the event can't be caused from here. Used to tell the AI how to fire an
 * event-triggered workflow deliberately.
 */
export const EVENT_SOURCES: Record<string, { tool: string; how: string } | null> = {
  ASSET_ADDED: { tool: 'bulk_create_assets', how: 'create an asset' },
  ASSET_REMOVED: { tool: 'bulk_delete_assets', how: 'delete an asset' },
  ASSET_STATUS_CHANGED: { tool: 'edit_asset', how: 'op update_property, property statusId' },
  ASSET_NAME_CHANGED: { tool: 'edit_asset', how: 'op update_property, property name' },
  ASSET_DISPLAY_NAME_CHANGED: { tool: 'edit_asset', how: 'op update_property, property displayName' },
  ASSET_ATTRIBUTE_CHANGED: { tool: 'edit_asset', how: 'op update_attribute (or bulk_update_asset_attributes)' },
  ASSET_ATTRIBUTE_ADDED: { tool: 'edit_asset', how: 'op add_attribute (or bulk_update_asset_attributes)' },
  ASSET_ATTRIBUTE_REMOVED: { tool: 'edit_asset', how: 'op remove_attribute' },
  RELATION_ADDED_AND_ASSET_IS_SOURCE: { tool: 'edit_asset', how: 'op add_relation on the source asset (or bulk_create_relations)' },
  RELATION_ADDED_AND_ASSET_IS_TARGET: { tool: 'bulk_create_relations', how: 'create a relation targeting the asset' },
  RELATION_REMOVED_AND_ASSET_WAS_SOURCE: { tool: 'edit_asset', how: 'op remove_relation on the source asset (or bulk_delete_relations)' },
  RELATION_REMOVED_AND_ASSET_WAS_TARGET: { tool: 'bulk_delete_relations', how: 'delete a relation targeting the asset' },
  TAG_ASSIGN_CHANGED: { tool: 'edit_asset', how: 'op add_tag' },
  ROLE_GRANTED: { tool: 'edit_asset', how: 'op set_responsibility' },
  ROLE_REVOKED: { tool: 'edit_asset', how: 'op remove_responsibility' },
  COMMENT_ADDED: { tool: 'add_comment', how: 'add a comment' },
  DOMAIN_ADDED: { tool: 'create_domain', how: 'create a domain' },
  CLASSIFICATION_MATCH_ADDED: { tool: 'add_data_classification_match', how: 'add a classification match' },
  CLASSIFICATION_MATCH_REMOVED: { tool: 'remove_data_classification_match', how: 'remove a classification match' },
  WORKFLOW_STARTED: { tool: 'start_workflow_instance', how: 'start another workflow' },
  WORKFLOW_TASK_COMPLETED: { tool: 'complete_workflow_task', how: 'complete a workflow task' },
};

/** How to cause each event from this server; events without a source say so. */
export function eventSourcesFor(events: string[]): { event: string; tool: string | null; how: string }[] {
  return events.map((event) => {
    const src = EVENT_SOURCES[event];
    return src
      ? { event, tool: src.tool, how: src.how }
      : { event, tool: null, how: 'Not triggerable from this server (platform-only event).' };
  });
}

/** nextActions pointing at the tools that cause a definition's start events. */
export function eventNextActions(instanceName: string, definitionName: string, events: string[]): NextAction[] {
  const seen = new Set<string>();
  const actions: NextAction[] = [];
  for (const s of eventSourcesFor(events)) {
    if (!s.tool || seen.has(s.tool)) continue;
    seen.add(s.tool);
    actions.push({
      tool: s.tool,
      args: { instance_name: instanceName },
      why: `"${definitionName}" starts on ${s.event}: ${s.how}. The preview lists it under workflowsTriggered.`,
    });
  }
  return actions;
}

/** Required, writable start-form fields that form_properties doesn't supply. */
export function missingRequiredFields(
  formData: any,
  formProperties: Record<string, unknown> | undefined,
): { id: string; name: string | null }[] {
  const props: any[] = Array.isArray(formData?.formProperties) ? formData.formProperties : [];
  const given = formProperties ?? {};
  return props
    .filter((p) => p?.required && p.writable !== false && p.id)
    .filter((p) => {
      const v = given[p.id];
      return v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
    })
    .map((p) => ({ id: p.id, name: p.name ?? null }));
}

// ── Event-workflow lookup (best-effort, cached) ──────────────────────────────

const CACHE_TTL_MS = 5 * 60 * 1000;
const definitionCache = new Map<string, { at: number; definitions: any[] }>();

/** Drop cached definition lists (tests, or after deploying definitions). */
export function clearWorkflowDefinitionCache(): void {
  definitionCache.clear();
}

async function enabledDefinitions(client: CollibraClient, instanceName: string): Promise<any[]> {
  const hit = definitionCache.get(instanceName);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.definitions;
  const resp = await client.restCall<any>('/rest/2.0/workflowDefinitions?enabled=true&limit=1000');
  const definitions: any[] = resp?.results ?? [];
  definitionCache.set(instanceName, { at: Date.now(), definitions });
  return definitions;
}

/** IDs of the definitions Collibra reports as applicable to a business item. */
export async function applicableDefinitionIds(
  client: CollibraClient,
  itemId: string,
  itemType: BusinessItemType = 'ASSET',
): Promise<Set<string>> {
  const qp = new URLSearchParams({ [ITEM_FILTER_PARAM[itemType]]: itemId, limit: '1000' });
  const resp = await client.restCall<any>(`/rest/2.0/workflowDefinitions?${qp.toString()}`);
  return new Set((resp?.results ?? []).map((d: any) => d.id));
}

/** Max distinct assets checked one by one for applicability. */
const MAX_ASSET_CHECKS = 10;

export interface TriggeredWorkflow {
  id: string;
  name: string;
  events: string[];
}

/**
 * Enabled event-triggered definitions that a change causing `events` may start.
 *
 * Scoping, most precise first:
 *   - `assetIds` (≤ 10 distinct): only definitions Collibra reports as
 *     applicable to at least one of those assets.
 *   - `assetTypeIds` (e.g. assets not created yet): definitions whose asset
 *     assignment rules could cover those types. Rules that also cover subtypes
 *     are kept, so this may over-report.
 *   - neither: every enabled definition listening for the events.
 *
 * Never throws: a lookup failure returns [] so a write preview is never broken
 * by the warning.
 */
export async function findEventWorkflows(
  client: CollibraClient,
  instanceName: string,
  events: string[],
  scope: { assetIds?: string[]; assetTypeIds?: string[] } = {},
): Promise<TriggeredWorkflow[]> {
  if (events.length === 0) return [];
  try {
    const wanted = new Set(events);
    let candidates = (await enabledDefinitions(client, instanceName))
      .map((d) => ({ d, events: (d.startEvents ?? []).filter((e: string) => wanted.has(e)) as string[] }))
      .filter((c) => c.events.length > 0);
    if (candidates.length === 0) return [];

    const assetIds = [...new Set(scope.assetIds ?? [])];
    if (assetIds.length > 0 && assetIds.length <= MAX_ASSET_CHECKS) {
      const applicable = new Set<string>();
      for (const ids of await Promise.all(assetIds.map((id) => applicableDefinitionIds(client, id)))) {
        ids.forEach((id) => applicable.add(id));
      }
      candidates = candidates.filter((c) => applicable.has(c.d.id));
    } else if (scope.assetTypeIds?.length) {
      const types = new Set(scope.assetTypeIds);
      candidates = candidates.filter(({ d }) => {
        const rules: any[] = d.assetAssignmentRules ?? [];
        if (rules.length === 0) return true;
        return rules.some((r) => !r.assetType?.id || types.has(r.assetType.id) || r.exactResourceTypeMatch !== true);
      });
    }

    return candidates.map((c) => ({ id: c.d.id, name: c.d.name, events: c.events }));
  } catch {
    return [];
  }
}

/** `{ workflowsTriggered }` when any matched, else `{}` — spread into a preview. */
export function triggeredField(found: TriggeredWorkflow[]): Record<string, unknown> {
  return found.length
    ? {
        workflowsTriggered: found,
        workflowWarning:
          'Applying this change may start the workflows above, which can create tasks for and notify real users.',
      }
    : {};
}

/** nextAction to check workflow instances after a write that may have started some. */
export function trackInstancesAction(instanceName: string, businessItemId?: string): NextAction {
  return {
    tool: 'find_workflow_instances',
    args: { instance_name: instanceName, ...(businessItemId ? { business_item_id: businessItemId } : {}) },
    why: 'Check whether the event-triggered workflows started.',
  };
}
