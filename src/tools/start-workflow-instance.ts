import { okPretty, okWithNext, ok, type NextAction } from '../utils/tool-result.js';
import type { ToolResult } from '../types.js';
import { clientFor } from './_context.js';
import {
  applicableDefinitionIds,
  eventNextActions,
  eventSourcesFor,
  missingRequiredFields,
  scopeOf,
  triggerOf,
  type BusinessItemType,
} from '../utils/workflows.js';
import { summarizeInstance } from './find-workflow-instances.js';

/**
 * `start_workflow_instance` — WRITE tool. Starting a workflow can create tasks
 * and send notifications to real users, so the two-step preview shows the
 * definition, target business items, and its start-form fields first, and
 * blocks starts that can't or shouldn't happen (disabled definition, items the
 * definition isn't assigned to, missing required fields, event-triggered
 * definitions unless explicitly allowed).
 */
export const startWorkflowInstanceTool = {
  name: 'start_workflow_instance',
  description:
    'Start a user-initiated Collibra workflow (e.g. an approval or review process) against one or more business items ' +
    '(assets, domains, communities, users) or globally. Resolve the definition with find_workflow_definitions first, or pass ' +
    'workflow_definition_name to resolve by exact name. ' +
    'Event-triggered definitions (trigger "event") are started by Collibra when their event happens; the preview names ' +
    'the write tool that causes the event, and a manual start is refused unless allow_event_triggered=true. ' +
    'CAUTION: starting a workflow can create tasks for and send notifications to real users. ' +
    'Two-step safety: confirm=false (default) previews the definition, targets, required start-form fields and any ' +
    'blockers; confirm=true starts the workflow.',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: {
        type: 'string',
        description: 'The name of the Collibra instance (as defined in config.json)',
      },
      workflow_definition_id: {
        type: 'string',
        description: 'UUID of the workflow definition to start (from find_workflow_definitions).',
      },
      workflow_definition_name: {
        type: 'string',
        description: 'Exact name of the workflow definition (used when the UUID is not known).',
      },
      business_item_ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'UUIDs of the assets/domains/communities/users to run the workflow against. Omit for global workflows.',
      },
      business_item_type: {
        type: 'string',
        enum: ['ASSET', 'DOMAIN', 'COMMUNITY', 'USER', 'GLOBAL'],
        description: 'Resource type of the business items (default: ASSET).',
        default: 'ASSET',
      },
      form_properties: {
        type: 'object',
        description: 'Start-form field values keyed by form property ID (see the preview for required fields).',
        additionalProperties: true,
      },
      send_notification: {
        type: 'boolean',
        description: 'Whether Collibra sends its usual start notifications (default: true).',
        default: true,
      },
      allow_event_triggered: {
        type: 'boolean',
        description: 'Allow a manual start of an event-triggered definition (default: false). Only when the user explicitly wants it.',
        default: false,
      },
      confirm: {
        type: 'boolean',
        description: 'When false (default), returns a preview. Set true to start the workflow.',
        default: false,
      },
    },
    required: ['instance_name'],
  },
};

const APPLICABILITY_TYPES = new Set<string>(['ASSET', 'DOMAIN', 'COMMUNITY']);

export async function executeStartWorkflowInstance(args: any): Promise<ToolResult> {
  const {
    instance_name,
    workflow_definition_id,
    workflow_definition_name,
    business_item_ids,
    business_item_type = 'ASSET',
    form_properties,
    send_notification = true,
    allow_event_triggered = false,
    confirm = false,
  } = args;

  const { client } = clientFor(instance_name);

  // Resolve the definition by UUID or exact name
  let definition: any | null = null;
  if (workflow_definition_id) {
    definition = await client.restCall<any>(
      `/rest/2.0/workflowDefinitions/${encodeURIComponent(workflow_definition_id)}`,
    );
  } else if (workflow_definition_name) {
    const resp = await client.restCall<any>(
      `/rest/2.0/workflowDefinitions?name=${encodeURIComponent(workflow_definition_name)}&limit=50`,
    );
    const matches: any[] = (resp.results || []).filter(
      (d: any) => (d.name || '').toLowerCase() === workflow_definition_name.toLowerCase(),
    );
    if (matches.length === 1) {
      definition = matches[0];
    } else {
      return okPretty({
        status: 'needs_input',
        message:
          matches.length === 0
            ? `No workflow definition found with the exact name "${workflow_definition_name}".`
            : `Multiple workflow definitions named "${workflow_definition_name}" — re-call with workflow_definition_id.`,
        candidates: (resp.results || []).slice(0, 10).map((d: any) => ({ id: d.id, name: d.name })),
      });
    }
  } else {
    return ok({
      error: true,
      message: 'Provide workflow_definition_id or workflow_definition_name.',
      instance: instance_name,
    });
  }

  const itemIds: string[] = Array.isArray(business_item_ids) ? business_item_ids : [];
  const trigger = triggerOf(definition);
  const startEvents: string[] = definition.startEvents ?? [];
  const blockers: string[] = [];
  const warnings: string[] = [];

  if (definition.enabled === false) {
    blockers.push('The workflow definition is disabled; it cannot be started until an admin enables it.');
  }

  // Applicability: Collibra lists the definitions that apply to an item via ?assetId= / domainId= / communityId=.
  let notApplicable: string[] = [];
  if (itemIds.length > 0 && APPLICABILITY_TYPES.has(business_item_type)) {
    try {
      const checks = await Promise.all(
        itemIds.map(async (id) => ({
          id,
          ok: (await applicableDefinitionIds(client, id, business_item_type as BusinessItemType)).has(definition.id),
        })),
      );
      notApplicable = checks.filter((c) => !c.ok).map((c) => c.id);
      if (notApplicable.length) {
        blockers.push(
          `The definition is not assigned to ${notApplicable.length} of the business item(s): ${notApplicable.join(', ')}. ` +
            'Use find_workflow_definitions with business_item_id to see which workflows apply to an item.',
        );
      }
    } catch (err) {
      warnings.push(`Could not check which items the definition applies to: ${(err as Error).message}`);
    }
  }

  // Start form: required fields must be supplied before starting.
  let startFormData: any = null;
  let missingFields: { id: string; name: string | null }[] = [];
  try {
    // startFormData only accepts formPropertyType; business items are supplied at start time.
    startFormData = await client.restCall<any>(
      `/rest/2.0/workflowDefinitions/workflowDefinition/${encodeURIComponent(definition.id)}/startFormData`,
    );
    missingFields = missingRequiredFields(startFormData, form_properties);
    if (missingFields.length) {
      blockers.push(`Missing required start-form field(s): ${missingFields.map((f) => f.name ?? f.id).join(', ')}. Supply them in form_properties.`);
    }
  } catch {
    startFormData = { note: 'Start-form data unavailable — the workflow may not define a start form.' };
  }

  const eventBlocked = trigger === 'event' && !allow_event_triggered;
  const eventInfo =
    trigger === 'event'
      ? {
          startEvents,
          howToTrigger: eventSourcesFor(startEvents),
          note:
            'This workflow is event-triggered: Collibra starts it when one of its startEvents happens. ' +
            'To trigger it the normal way, perform the change with the tool listed under howToTrigger. ' +
            'Start it manually only if the user explicitly asks, by passing allow_event_triggered=true.',
        }
      : null;
  const eventActions: NextAction[] = trigger === 'event' ? eventNextActions(instance_name, definition.name, startEvents) : [];
  const definitionInfo = {
    id: definition.id,
    name: definition.name,
    description: definition.description ?? null,
    trigger,
    scope: scopeOf(definition),
  };

  if (!confirm) {
    // A disabled definition or an unassigned item stops the event route too; missing
    // start-form fields only matter for a manual start, so they don't hide event_triggered.
    const hardBlocked = definition.enabled === false || notApplicable.length > 0;
    const status = hardBlocked ? 'blocked' : eventBlocked ? 'event_triggered' : blockers.length ? 'blocked' : 'ready';
    return okWithNext(
      {
        mode: 'PREVIEW — workflow NOT started',
        status,
        definition: definitionInfo,
        ...(eventInfo ? { eventTrigger: eventInfo } : {}),
        businessItems: itemIds,
        businessItemType: business_item_type,
        formProperties: form_properties ?? {},
        ...(missingFields.length ? { missingRequiredFields: missingFields } : {}),
        startFormData,
        ...(blockers.length ? { blockers } : {}),
        ...(warnings.length ? { warnings } : {}),
        warning: 'Starting this workflow may create tasks and send notifications to real users.',
        instructions:
          status === 'blocked'
            ? 'Resolve the blockers above before starting.'
            : status === 'event_triggered'
              ? 'Prefer triggering the event with the tool in eventTrigger.howToTrigger. Only if the user explicitly wants a manual start, call again with allow_event_triggered=true and confirm=true.'
              : 'Review the start-form fields; supply any required values in form_properties, then call again with confirm=true.',
      },
      eventActions,
      true,
    );
  }

  if (blockers.length || eventBlocked) {
    return ok({
      error: true,
      instance: instance_name,
      message: eventBlocked && !blockers.length
        ? `"${definition.name}" is event-triggered (${startEvents.join(', ')}); it was not started. ` +
          'Trigger the event with the tool in eventTrigger.howToTrigger, or pass allow_event_triggered=true if the user explicitly wants a manual start.'
        : `The workflow was not started: ${blockers.join(' ')}`,
      definition: definitionInfo,
      ...(eventInfo ? { eventTrigger: eventInfo } : {}),
      ...(blockers.length ? { blockers } : {}),
    });
  }

  const body: any = {
    workflowDefinitionId: definition.id,
    sendNotification: send_notification,
  };
  if (itemIds.length) {
    body.businessItemIds = itemIds;
    body.businessItemType = business_item_type;
  } else if (business_item_type === 'GLOBAL' || scopeOf(definition) === 'GLOBAL') {
    body.businessItemType = 'GLOBAL';
  }
  if (form_properties && Object.keys(form_properties).length > 0) {
    body.formProperties = form_properties;
  }

  const started = await client.restCallWithBody<any>('/rest/2.0/workflowInstances', 'POST', body);
  const instances: any[] = Array.isArray(started) ? started : started?.results ?? [started];

  return okWithNext(
    {
      mode: 'APPLIED',
      definition: { id: definition.id, name: definition.name },
      started: instances.map(summarizeInstance),
    },
    [
      {
        tool: 'find_workflow_instances',
        args: {
          instance_name,
          workflow_definition_id: definition.id,
          ...(itemIds.length === 1 ? { business_item_id: itemIds[0] } : {}),
        },
        why: 'Track the started workflow (ended, in error, open tasks).',
      },
      { tool: 'find_workflow_tasks', args: { instance_name }, why: 'See the tasks created by the started workflow.' },
    ],
    true,
  );
}
