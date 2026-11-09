import { withEnvelope, type NextAction } from '../utils/tool-result.js';
import type { ToolResult } from '../types.js';
import { clientFor } from './_context.js';

export const findWorkflowInstancesTool = {
  name: 'find_workflow_instances',
  description:
    'Find running or finished Collibra workflow instances, e.g. to check what happened after start_workflow_instance ' +
    'or after a change that fires an event-triggered workflow. Filter by business item, workflow definition, or instance ID. ' +
    'Each row shows whether the instance ended or is in error, plus its open tasks (finish them with complete_workflow_task).',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: {
        type: 'string',
        description: 'The name of the Collibra instance (as defined in config.json)',
      },
      workflow_instance_id: {
        type: 'string',
        description: 'ID (or part of it) of a workflow instance.',
      },
      workflow_definition_id: {
        type: 'string',
        description: 'UUID of the workflow definition.',
      },
      workflow_definition_name: {
        type: 'string',
        description: 'Workflow definition name (partial match).',
      },
      business_item_id: {
        type: 'string',
        description: 'UUID of the asset/domain/community/user the workflow runs on.',
      },
      business_item_name: {
        type: 'string',
        description: 'Display name of the business item.',
      },
      parent_workflow_instance_id: {
        type: 'string',
        description: 'UUID of a parent instance: returns its sub-process instances.',
      },
      limit: {
        type: 'number',
        description: 'Max results (default: 50, max: 1000).',
        default: 50,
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

const userRef = (u: any) =>
  u == null ? null : typeof u === 'string' ? u : { id: u.id, name: u.userName ?? u.name ?? u.fullName ?? null };

/** Compact workflow-instance row; also used for start_workflow_instance results. */
export function summarizeInstance(i: any): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: i?.id ?? null,
    definition: i?.workflowDefinition ? { id: i.workflowDefinition.id, name: i.workflowDefinition.name } : null,
    businessItem: i?.businessItem ?? null,
    startDate: i?.startDate ?? null,
    ended: i?.ended ?? null,
  };
  if (i?.inError) {
    out.inError = true;
    out.errorMessage = i.errorMessage ?? null;
  }
  if (i?.createdAssetId) out.createdAssetId = i.createdAssetId;
  if (i?.subProcessInstancesCount) out.subProcessInstancesCount = i.subProcessInstancesCount;
  if (i?.parentWorkflowInstanceId) out.parentWorkflowInstanceId = i.parentWorkflowInstanceId;
  const tasks: any[] = Array.isArray(i?.tasks) ? i.tasks : [];
  if (tasks.length) {
    out.openTasks = tasks.map((t) => ({
      id: t.id,
      title: t.title ?? null,
      owner: userRef(t.owner),
      ...(t.candidateUsers?.length ? { candidateUsers: t.candidateUsers.map(userRef) } : {}),
      ...(t.dueDate ? { dueDate: t.dueDate } : {}),
      ...(t.inError ? { inError: true, errorMessage: t.errorMessage ?? null } : {}),
    }));
  }
  return out;
}

export async function executeFindWorkflowInstances(args: any): Promise<ToolResult> {
  const {
    instance_name,
    workflow_instance_id,
    workflow_definition_id,
    workflow_definition_name,
    business_item_id,
    business_item_name,
    parent_workflow_instance_id,
    limit = 50,
    offset = 0,
  } = args;

  const { client } = clientFor(instance_name);

  const pageSize = Math.min(limit, 1000);
  const qp = new URLSearchParams({ limit: String(pageSize), offset: String(offset) });
  if (workflow_instance_id) qp.set('workflowInstanceIdPhrase', workflow_instance_id);
  if (workflow_definition_id) qp.set('workflowDefinitionId', workflow_definition_id);
  if (workflow_definition_name) qp.set('workflowDefinitionName', workflow_definition_name);
  if (business_item_id) qp.set('businessItemId', business_item_id);
  if (business_item_name) qp.set('businessItemName', business_item_name);
  if (parent_workflow_instance_id) qp.set('parentWorkflowInstanceId', parent_workflow_instance_id);
  const resp = await client.restCall<any>(`/rest/2.0/workflowInstances?${qp.toString()}`);
  const results: any[] = resp.results || [];
  const instances = results.map(summarizeInstance);

  const nextActions: NextAction[] = [];
  const firstTask = instances.flatMap((i: any) => i.openTasks ?? [])[0] as any;
  if (firstTask) {
    nextActions.push({
      tool: 'complete_workflow_task',
      args: { instance_name, task_id: firstTask.id },
      why: `Preview and complete the open task "${firstTask.title ?? firstTask.id}".`,
    });
  }

  return withEnvelope({
    instance: instance_name,
    operation: 'find_workflow_instances',
    data: { count: instances.length, total: resp.total ?? null, instances },
    pagination: { offset, limit: pageSize, ...(results.length === pageSize ? { nextOffset: offset + pageSize } : {}) },
    nextActions,
  });
}
