import { ok, okPretty, okWithNext } from '../utils/tool-result.js';
import type { ToolResult } from '../types.js';
import { findRelation, relationTypeLabels } from '../utils/relations.js';
import { resolveRelationBetween } from '../utils/name-resolution.js';
import { clientFor } from './_context.js';

export const createRelationTool = {
  name: 'create_relation',
  description:
    'Create a typed relationship between two assets in a Collibra instance. ' +
    'This tool is idempotent: if a relation of the same type already exists between the two assets, ' +
    'the existing relation is returned without creating a duplicate. ' +
    'Give the relation type as relation_type_id, or as relation_role: its label read from source to target ' +
    '(e.g. "is synonym of"); the asset types of the two assets pick the matching relation type. ' +
    'Use get_asset_relations on the source asset to verify what relations already exist before calling this tool. ' +
    'Returns the relation id regardless of whether it was newly created or already existed. ' +
    'For creating 2 or more relations at once, prefer bulk_create_relations — it uses /relations/bulk for one round trip.',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: {
        type: 'string',
        description: 'The name of the Collibra instance (as defined in config.json)',
      },
      source_asset_id: {
        type: 'string',
        description: 'UUID of the source asset (the asset in the "role" position of the relation type)',
      },
      target_asset_id: {
        type: 'string',
        description: 'UUID of the target asset (the asset in the "co-role" position of the relation type)',
      },
      relation_type_id: {
        type: 'string',
        description: 'UUID of the relation type (or give relation_role).',
      },
      relation_role: {
        type: 'string',
        description: 'The relation\'s role as read from the source asset to the target (e.g. "is synonym of"), instead of relation_type_id.',
      },
    },
    required: ['instance_name', 'source_asset_id', 'target_asset_id'],
  },
  outputSchema: {
    type: 'object',
    description: 'Structured result payload. Fields vary by tool; see inline JSON for details.',
    additionalProperties: true,
  },
};

export async function executeCreateRelation(args: any): Promise<ToolResult> {
  const { instance_name, source_asset_id, target_asset_id } = args;

  const { client } = clientFor(instance_name);

  let relation_type_id: string = args.relation_type_id;
  if (!relation_type_id) {
    if (!args.relation_role) {
      return ok({ error: true, instance: instance_name, message: 'relation_type_id or relation_role is required.' });
    }
    const relation = await resolveRelationBetween(client, args.relation_role, source_asset_id, target_asset_id);
    if (!relation.ok) return ok({ error: true, instance: instance_name, message: relation.error });
    relation_type_id = relation.value.id;
  }

  // ── Idempotency check ─────────────────────────────────────────────
  // Exact (source, target, type) triple — a relation of a different type
  // between the same assets must NOT count as a duplicate.
  const match = await findRelation(client, {
    sourceId: source_asset_id,
    targetId: target_asset_id,
    relationTypeId: relation_type_id,
  });

  if (match) {
    return okPretty({
      action: 'existing',
      relation: {
        id: match.id,
        type: await relationTypeLabels(client, match.type?.id),
        source: { id: match.source?.id, name: match.source?.fullName ?? match.source?.name },
        target: { id: match.target?.id, name: match.target?.fullName ?? match.target?.name },
      },
      message: 'Relation already exists — no changes made.',
    });
  }

  // ── Create ────────────────────────────────────────────────────────
  const body = {
    sourceId: source_asset_id,
    targetId: target_asset_id,
    typeId: relation_type_id,
  };

  const created = await client.restCallWithBody<any>('/rest/2.0/relations', 'POST', body);

  return okWithNext({
    action: 'created',
    relation: {
      id: created.id,
      type: await relationTypeLabels(client, created.type?.id ?? relation_type_id),
      source: { id: created.source?.id, name: created.source?.fullName ?? created.source?.name },
      target: { id: created.target?.id, name: created.target?.fullName ?? created.target?.name },
    },
  }, [
    { tool: 'get_asset_relations', args: { instance_name, asset_id: source_asset_id }, why: 'Verify the new relation appears on the source asset.' },
    { tool: 'get_asset_by_id', args: { instance_name, asset_id: target_asset_id }, why: 'Inspect the target asset.' },
  ], true);
}
