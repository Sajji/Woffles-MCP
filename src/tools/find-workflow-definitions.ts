import { withEnvelope, type NextAction } from '../utils/tool-result.js';
import type { ToolResult } from '../types.js';
import { clientFor } from './_context.js';
import { ITEM_FILTER_PARAM, eventNextActions, summarizeDefinition, triggerOf, type BusinessItemType } from '../utils/workflows.js';

export const findWorkflowDefinitionsTool = {
  name: 'find_workflow_definitions',
  description:
    'List workflow definitions deployed in a Collibra instance (e.g. approval, review, onboarding processes). ' +
    'Each has a trigger: "user" (started on request with start_workflow_instance) or "event" (Collibra starts it ' +
    'automatically on its startEvents, e.g. ASSET_STATUS_CHANGED — cause the event with the matching write tool instead). ' +
    'Pass business_item_id to see which workflows apply to a specific asset, domain or community.',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: {
        type: 'string',
        description: 'The name of the Collibra instance (as defined in config.json)',
      },
      name: {
        type: 'string',
        description: 'Filter by workflow definition name (partial match, case-insensitive).',
      },
      trigger: {
        type: 'string',
        enum: ['user', 'event', 'any'],
        description: 'Keep only user-initiated ("user") or event-triggered ("event") definitions (default: any).',
        default: 'any',
      },
      start_event: {
        type: 'string',
        description: 'Keep only definitions that start on this event, e.g. ASSET_STATUS_CHANGED.',
      },
      enabled: {
        type: 'boolean',
        description: 'Filter by enabled state. Only enabled definitions can be started.',
      },
      business_item_id: {
        type: 'string',
        description: 'UUID of an asset/domain/community: return only definitions applicable to it.',
      },
      business_item_type: {
        type: 'string',
        enum: ['ASSET', 'DOMAIN', 'COMMUNITY'],
        description: 'Kind of business_item_id (default: ASSET).',
        default: 'ASSET',
      },
      limit: {
        type: 'number',
        description: 'Max results (default: 100, max: 1000).',
        default: 100,
      },
      offset: {
        type: 'number',
        description: 'Pagination offset (default: 0).',
        default: 0,
      },
    },
    required: ['instance_name'],
  },
};

export async function executeFindWorkflowDefinitions(args: any): Promise<ToolResult> {
  const {
    instance_name,
    name,
    trigger = 'any',
    start_event,
    enabled,
    business_item_id,
    business_item_type = 'ASSET',
    limit = 100,
    offset = 0,
  } = args;

  const { client } = clientFor(instance_name);

  const pageSize = Math.min(limit, 1000);
  const qp = new URLSearchParams({ limit: String(pageSize), offset: String(offset) });
  if (name) qp.set('name', name);
  if (typeof enabled === 'boolean') qp.set('enabled', String(enabled));
  if (business_item_id) qp.set(ITEM_FILTER_PARAM[business_item_type as BusinessItemType], business_item_id);
  const resp = await client.restCall<any>(`/rest/2.0/workflowDefinitions?${qp.toString()}`);
  const results: any[] = resp.results || [];

  // trigger / start_event are filtered client-side: the API has no such filters.
  const event = start_event ? String(start_event).toUpperCase() : null;
  const kept = results.filter(
    (d) => (trigger === 'any' || triggerOf(d) === trigger) && (!event || (d.startEvents ?? []).includes(event)),
  );
  const definitions = kept.map(summarizeDefinition);

  const nextActions: NextAction[] = [];
  const firstUser = kept.find((d) => triggerOf(d) === 'user' && d.enabled !== false);
  if (firstUser) {
    nextActions.push({
      tool: 'start_workflow_instance',
      args: {
        instance_name,
        workflow_definition_id: firstUser.id,
        ...(business_item_id ? { business_item_ids: [business_item_id], business_item_type } : {}),
      },
      why: `Start "${firstUser.name}" (preview first).`,
    });
  }
  const firstEvent = kept.find((d) => triggerOf(d) === 'event');
  if (firstEvent) nextActions.push(...eventNextActions(instance_name, firstEvent.name, firstEvent.startEvents).slice(0, 2));

  return withEnvelope({
    instance: instance_name,
    operation: 'find_workflow_definitions',
    data: {
      count: definitions.length,
      total: resp.total ?? null,
      ...(kept.length !== results.length ? { filteredOut: results.length - kept.length } : {}),
      definitions,
    },
    // Paging follows the raw API page, so client-side filtering never hides a next page.
    pagination: { offset, limit: pageSize, ...(results.length === pageSize ? { nextOffset: offset + pageSize } : {}) },
    nextActions,
  });
}
