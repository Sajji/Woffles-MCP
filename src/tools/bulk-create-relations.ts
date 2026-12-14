import { ok, okPretty, okWithNext } from '../utils/tool-result.js';
import type { ToolResult } from '../types.js';
import { findEventWorkflows, trackInstancesAction, triggeredField } from '../utils/workflows.js';
import { resolveRelationBetween } from '../utils/name-resolution.js';
import { clientFor } from './_context.js';

export const bulkCreateRelationsTool = {
  name: 'bulk_create_relations',
  description:
    'Create multiple typed relations between assets in a single POST /rest/2.0/relations/bulk call. ' +
    'Far more efficient than calling create_relation N times. ' +
    'Idempotent: existing (source, target, type) triples are detected during preview and skipped during apply. ' +
    'Each relation names its type by relation_type_id, or by relation_role: its label read from source to target ' +
    '(e.g. "is synonym of"); the asset types of the two assets pick the matching relation type. ' +
    'Two-step safety: ' +
    '1) Call with confirm=false (default) to PREVIEW which relations are new vs. already present. ' +
    '2) Call again with confirm=true to APPLY. ' +
    'For a SINGLE relation prefer create_relation (no preview round trip).',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: {
        type: 'string',
        description: 'The name of the Collibra instance (as defined in config.json)',
      },
      relations: {
        type: 'array',
        minItems: 1,
        description: 'Array of relations to create. Each entry mirrors the input of create_relation.',
        items: {
          type: 'object',
          properties: {
            source_asset_id: { type: 'string', description: 'UUID of the source asset.' },
            target_asset_id: { type: 'string', description: 'UUID of the target asset.' },
            relation_type_id: { type: 'string', description: 'UUID of the relation type (or give relation_role).' },
            relation_role: { type: 'string', description: 'The relation\'s role as read from source to target, instead of relation_type_id.' },
          },
          required: ['source_asset_id', 'target_asset_id'],
        },
      },
      confirm: {
        type: 'boolean',
        description: 'Set to true to actually create the relations. When false (default), returns a preview classifying each input as NEW or EXISTING.',
        default: false,
      },
    },
    required: ['instance_name', 'relations'],
  },
  outputSchema: {
    type: 'object',
    description: 'Structured result payload. Fields vary by tool; see inline JSON for details.',
    additionalProperties: true,
  },
};

export async function executeBulkCreateRelations(args: any): Promise<ToolResult> {
  const { instance_name, confirm = false } = args;

  if (!Array.isArray(args.relations) || args.relations.length === 0) {
    return ok({ error: 'relations must be a non-empty array of relation descriptors.' });
  }

  const { client } = clientFor(instance_name);

  // Relation roles become relation type UUIDs first; every later step works on ids.
  const typeOfAsset = new Map<string, Promise<string | undefined>>();
  const unresolved: { index: number; problem: string }[] = [];
  const relations: any[] = await Promise.all(
    args.relations.map(async (input: any, index: number) => {
      if (input.relation_type_id) return input;
      if (!input.relation_role) {
        unresolved.push({ index, problem: 'relation_type_id or relation_role is required.' });
        return input;
      }
      const relation = await resolveRelationBetween(client, input.relation_role, input.source_asset_id, input.target_asset_id, typeOfAsset);
      if (!relation.ok) unresolved.push({ index, problem: relation.error });
      return relation.ok ? { ...input, relation_type_id: relation.value.id } : input;
    }),
  );
  if (unresolved.length) {
    return ok({
      error: true,
      instance: instance_name,
      message: `${unresolved.length} relation(s) name a relation type that could not be resolved. Nothing was created.`,
      unresolved,
    });
  }

  // Group by (sourceId, typeId) so we issue at most one GET per unique pair
  const groupKey = (r: any) => `${r.source_asset_id}|${r.relation_type_id}`;
  const groups = new Map<string, { source_asset_id: string; relation_type_id: string }>();
  for (const r of relations) {
    groups.set(groupKey(r), { source_asset_id: r.source_asset_id, relation_type_id: r.relation_type_id });
  }

  // For each unique pair, fetch existing target IDs. `relationTypeId` is the
  // API's type filter (`typeId` is silently ignored and returns every type).
  // Lookup failures propagate: guessing "nothing exists" would create duplicates.
  const existingByKey = new Map<string, Set<string>>();
  await Promise.all(
    Array.from(groups.values()).map(async (g) => {
      const rels = await client.restPaginate<any>('/rest/2.0/relations', {
        sourceId: g.source_asset_id,
        relationTypeId: g.relation_type_id,
      });
      const targets = new Set<string>(
        rels.filter((r) => r.type?.id === g.relation_type_id).map((r) => r.target?.id).filter(Boolean),
      );
      existingByKey.set(groupKey(g), targets);
    }),
  );

  // Classify; a triple repeated within the same request is created only once.
  const seen = new Set<string>();
  const classified = relations.map((r: any) => {
    const targets = existingByKey.get(groupKey(r)) || new Set<string>();
    const triple = `${groupKey(r)}|${r.target_asset_id}`;
    const duplicateInRequest = seen.has(triple);
    seen.add(triple);
    return { input: r, existing: targets.has(r.target_asset_id) || duplicateInRequest, duplicateInRequest };
  });

  const newOnes = classified.filter((c) => !c.existing);
  const existingOnes = classified.filter((c) => c.existing);

  // RELATION_ADDED_* workflows that may start on the source or target assets.
  const triggered = newOnes.length
    ? await findEventWorkflows(
        client,
        instance_name,
        ['RELATION_ADDED_AND_ASSET_IS_SOURCE', 'RELATION_ADDED_AND_ASSET_IS_TARGET'],
        { assetIds: newOnes.flatMap((c) => [c.input.source_asset_id, c.input.target_asset_id]) },
      )
    : [];

  if (!confirm) {
    return okPretty({
      mode: 'PREVIEW — no changes made',
      totalRequested: relations.length,
      toCreate: newOnes.length,
      alreadyExist: existingOnes.length,
      details: classified.map((c) => ({
        source_asset_id: c.input.source_asset_id,
        target_asset_id: c.input.target_asset_id,
        relation_type_id: c.input.relation_type_id,
        action: c.duplicateInRequest ? 'SKIP (duplicate in request)' : c.existing ? 'SKIP (already exists)' : 'CREATE',
      })),
      ...triggeredField(triggered),
      instructions: 'To apply, call again with confirm=true.',
    });
  }

  if (newOnes.length === 0) {
    return okPretty({
      mode: 'APPLIED',
      totalRequested: relations.length,
      created: 0,
      skipped: existingOnes.length,
      message: 'All requested relations already exist — nothing to do.',
    });
  }

  const bulkBody = newOnes.map((c) => ({
    sourceId: c.input.source_asset_id,
    targetId: c.input.target_asset_id,
    typeId: c.input.relation_type_id,
  }));

  const created = await client.restCallWithBody<any[]>('/rest/2.0/relations/bulk', 'POST', bulkBody);

  return okWithNext({
    mode: 'APPLIED',
    totalRequested: relations.length,
    created: created.length,
    skipped: existingOnes.length,
    details: classified.map((c, idx) => {
      if (c.existing) {
        return {
          source_asset_id: c.input.source_asset_id,
          target_asset_id: c.input.target_asset_id,
          relation_type_id: c.input.relation_type_id,
          action: 'SKIPPED (existing)',
        };
      }
      const createdIndex = newOnes.findIndex((n) => n === c);
      const r = created[createdIndex];
      return {
        source_asset_id: c.input.source_asset_id,
        target_asset_id: c.input.target_asset_id,
        relation_type_id: c.input.relation_type_id,
        action: 'CREATED',
        relationId: r?.id,
      };
    }),
    ...(triggered.length ? { workflowsTriggered: triggered } : {}),
  }, [
    { tool: 'get_asset_relations', args: { instance_name, asset_id: '<any source_asset_id>' }, why: 'Verify the new relations appear on the source asset.' },
    ...(triggered.length ? [trackInstancesAction(instance_name)] : []),
  ], true);
}
