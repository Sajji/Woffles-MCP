import { ok, okPretty, okWithNext } from '../utils/tool-result.js';
import type { ToolResult } from '../types.js';
import type { CollibraClient } from '../utils/collibra-client.js';
import { fetchApplicableAssignment, type AssetTypeAssignments } from '../utils/operating-model-cache.js';
import { resolveAssetType, resolveAttributeType, resolveDomain, resolveStatus, type Resolved } from '../utils/name-resolution.js';
import { coerceAttributeValues, getAttributeTypeInfo, type AttributeTypeInfo } from '../utils/attributes.js';
import { findEventWorkflows, trackInstancesAction, triggeredField } from '../utils/workflows.js';
import { clientFor } from './_context.js';

export const bulkCreateAssetsTool = {
  name: 'bulk_create_assets',
  description:
    'Create one or more Collibra assets in a single POST /rest/2.0/assets/bulk call, ' +
    'optionally followed by a single POST /rest/2.0/attributes/bulk call for all attribute values across the batch. ' +
    'Use this tool for ALL asset creation — single or batch — for consistent preview/confirm safety. ' +
    'Mixed asset types and mixed target domains in one batch are supported. ' +
    'Asset type, domain, status and attributes can each be given by name or by UUID; a name that is unknown or shared by ' +
    'several items is reported with the candidates and nothing is created. ' +
    'Two-step safety: ' +
    '1) Call with confirm=false (default) to PREVIEW the batch and detect existing assets by (domain, name). ' +
    '2) Call again with confirm=true to APPLY. ' +
    'prepare_create_asset is optional: use it to see which attributes an asset type requires in a domain.',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: {
        type: 'string',
        description: 'The name of the Collibra instance (as defined in config.json)',
      },
      assets: {
        type: 'array',
        description: 'Array of assets to create (one or many).',
        minItems: 1,
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Full name of the asset (must be unique within domain).' },
            asset_type_id: { type: 'string', description: 'UUID of the asset type (or give asset_type).' },
            asset_type: { type: 'string', description: 'Asset type by name or public ID (e.g. "Business Term"), instead of asset_type_id.' },
            domain_id: { type: 'string', description: 'UUID of the target domain (or give domain).' },
            domain: { type: 'string', description: 'Target domain by exact name, instead of domain_id.' },
            display_name: { type: 'string', description: 'Optional display name.' },
            status_id: { type: 'string', description: 'Optional UUID of the status (or give status).' },
            status: { type: 'string', description: 'Optional status by name (e.g. "Candidate"), instead of status_id.' },
            attributes: {
              type: 'object',
              description: 'Optional map of attribute name or attribute type UUID → string value (e.g. {"Definition": "..."}). Fanned out via /attributes/bulk after asset creation.',
              additionalProperties: { type: 'string' },
            },
          },
          required: ['name'],
        },
      },
      confirm: {
        type: 'boolean',
        description: 'Set to true to actually create the assets. When false (default), returns a preview including any name collisions detected per (domain_id, name).',
        default: false,
      },
      skip_existing: {
        type: 'boolean',
        description: 'When true (default), assets whose (domain_id, name) already exists are skipped in confirm mode. When false, the bulk POST will be attempted as-is and Collibra will reject duplicates.',
        default: true,
      },
    },
    required: ['instance_name', 'assets'],
  },
  outputSchema: {
    type: 'object',
    description: 'Structured result payload. Fields vary by tool; see inline JSON for details.',
    additionalProperties: true,
  },
};

/**
 * Resolve each asset's type, domain and status to UUIDs. Returns the assets
 * with ids filled in, plus what could not be resolved; each distinct name is
 * looked up once.
 */
async function resolveAssetNames(
  client: CollibraClient,
  assets: any[],
): Promise<{ assets: any[]; unresolved: { name: string; problems: string[] }[] }> {
  const memo = new Map<string, Promise<Resolved<{ id: string }>>>();
  const once = (kind: string, ref: string, lookup: () => Promise<Resolved<{ id: string }>>) => {
    const key = `${kind}|${ref.trim().toLowerCase()}`;
    if (!memo.has(key)) memo.set(key, lookup());
    return memo.get(key)!;
  };
  const unresolved: { name: string; problems: string[] }[] = [];
  const resolvedAssets = await Promise.all(
    assets.map(async (input: any) => {
      const asset = { ...input };
      const problems: string[] = [];
      const fill = async (idField: string, nameField: string, required: boolean, lookup: (ref: string) => Promise<Resolved<{ id: string }>>) => {
        if (asset[idField]) return;
        if (!asset[nameField]) {
          if (required) problems.push(`${idField} or ${nameField} is required.`);
          return;
        }
        const found = await once(nameField, asset[nameField], () => lookup(asset[nameField]));
        if (found.ok) asset[idField] = found.value.id;
        else problems.push(found.error);
      };
      await Promise.all([
        fill('asset_type_id', 'asset_type', true, (ref) => resolveAssetType(client, ref)),
        fill('domain_id', 'domain', true, (ref) => resolveDomain(client, ref)),
        fill('status_id', 'status', false, (ref) => resolveStatus(client, ref)),
      ]);
      if (problems.length) unresolved.push({ name: input.name, problems });
      return asset;
    }),
  );
  return { assets: resolvedAssets, unresolved };
}

export async function executeBulkCreateAssets(args: any): Promise<ToolResult> {
  const { instance_name, confirm = false, skip_existing = true } = args;

  if (!Array.isArray(args.assets) || args.assets.length === 0) {
    return ok({ error: 'assets must be a non-empty array of asset descriptors.' });
  }

  const { client } = clientFor(instance_name);

  // Names become UUIDs first; every later step works on ids.
  const { assets, unresolved } = await resolveAssetNames(client, args.assets);
  if (unresolved.length) {
    return ok({
      error: true,
      instance: instance_name,
      message: `${unresolved.length} asset(s) name an asset type, domain or status that could not be resolved. Nothing was created.`,
      unresolved,
    });
  }

  // Detect existing assets per (domain_id, name) in parallel
  const existenceChecks = await Promise.all(
    assets.map(async (a: any) => {
      const params = new URLSearchParams({
        name: a.name,
        domainId: a.domain_id,
        nameMatchMode: 'EXACT',
        limit: '5',
        offset: '0',
      });
      try {
        const resp = await client.restCall<any>(`/rest/2.0/assets?${params.toString()}`);
        const match = (resp.results || []).find((r: any) => r.name === a.name && (r.domain?.id ?? r.domainId) === a.domain_id);
        return { input: a, existing: match || null };
      } catch (err) {
        return { input: a, existing: null, lookupError: (err as Error).message };
      }
    }),
  );

  // Same (domain, name) twice in one request: Collibra would reject the whole bulk POST.
  const seen = new Set<string>();
  const duplicateInRequest = existenceChecks.map((c) => {
    const key = `${c.input.domain_id}|${c.input.name}`;
    const dup = seen.has(key);
    seen.add(key);
    return dup;
  });

  // Required attributes per (asset type, target domain), from the assignment
  // that actually applies there (same gate as create_asset). If it cannot be
  // determined, skip enforcement rather than block.
  const reqKey = (a: any) => `${a.asset_type_id}|${a.domain_id}`;
  const assignmentByKey = new Map<string, AssetTypeAssignments | null>();
  const requiredByType = new Map<string, { id: string; name: string }[]>();
  await Promise.all(
    [...new Map<string, any>(assets.map((a: any) => [reqKey(a), a])).values()].map(async (a: any) => {
      try {
        const assignment = await fetchApplicableAssignment(instance_name, a.asset_type_id, a.domain_id);
        assignmentByKey.set(reqKey(a), assignment);
        requiredByType.set(
          reqKey(a),
          (assignment?.attributeTypes ?? []).filter((t) => (t.minimumOccurrences ?? 0) >= 1).map((t) => ({ id: t.id, name: t.name })),
        );
      } catch {
        requiredByType.set(reqKey(a), []);
      }
    }),
  );

  // Coerce attribute values by kind (DATE→epoch ms, MULTI_VALUE_LIST→split, RICH_TEXT→HTML…).
  const typeInfoCache = new Map<string, Promise<AttributeTypeInfo>>();
  const typeInfo = (id: string) => {
    if (!typeInfoCache.has(id)) typeInfoCache.set(id, getAttributeTypeInfo(client, id));
    return typeInfoCache.get(id)!;
  };
  const prepared = await Promise.all(
    existenceChecks.map(async (c, i) => {
      const provided = (c.input.attributes as Record<string, unknown>) || {};
      const attributeValues: { typeId: string; value: string | number | boolean }[] = [];
      const attributeErrors: string[] = [];
      const providedTypeIds = new Set<string>();
      // Keys are attribute names or UUIDs; names resolve against the assignment for this type and domain.
      for (const [key, raw] of Object.entries(provided)) {
        try {
          const attribute = await resolveAttributeType(client, key, assignmentByKey.get(reqKey(c.input)));
          if (!attribute.ok) throw new Error(attribute.error);
          const typeId = attribute.value.id;
          providedTypeIds.add(typeId);
          for (const value of coerceAttributeValues(await typeInfo(typeId), raw)) attributeValues.push({ typeId, value });
        } catch (err) {
          attributeErrors.push((err as Error).message);
        }
      }
      const missingRequired = (requiredByType.get(reqKey(c.input)) || []).filter((r) => !providedTypeIds.has(r.id));
      const blocked = missingRequired.length > 0 || attributeErrors.length > 0;
      return { ...c, duplicateInRequest: duplicateInRequest[i], missingRequired, attributeValues, attributeErrors, blocked };
    }),
  );

  const existingCount = prepared.filter((c) => c.existing).length;
  const isSkipped = (c: (typeof prepared)[number]) => c.duplicateInRequest || (skip_existing && !!c.existing);
  const blockedEntries = prepared.filter((c) => c.blocked && !isSkipped(c));
  const actionFor = (c: (typeof prepared)[number]) =>
    c.duplicateInRequest ? 'SKIP (duplicate in request)' :
    c.existing ? (skip_existing ? 'SKIP (already exists)' : 'ATTEMPT (server will likely reject)') :
    c.blocked ? 'BLOCKED (fix the errors below)' : 'CREATE';

  // ASSET_ADDED workflows that may start (scoped by asset type: the assets don't exist yet).
  const creatable = prepared.filter((c) => !isSkipped(c) && !c.blocked);
  const triggered = creatable.length
    ? await findEventWorkflows(client, instance_name, ['ASSET_ADDED'], {
        assetTypeIds: [...new Set(creatable.map((c) => c.input.asset_type_id as string))],
      })
    : [];

  if (!confirm) {
    return okPretty({
      mode: 'PREVIEW — no changes made',
      ...triggeredField(triggered),
      totalRequested: assets.length,
      toCreate: prepared.filter((c) => !isSkipped(c) && !c.blocked).length,
      alreadyExist: existingCount,
      blocked: blockedEntries.length,
      details: prepared.map((c) => ({
        name: c.input.name,
        asset_type_id: c.input.asset_type_id,
        domain_id: c.input.domain_id,
        attributeCount: c.attributeValues.length,
        action: actionFor(c),
        existingAssetId: c.existing?.id ?? null,
        existingAssetUrl: c.existing ? client.assetUrl(c.existing.id) : null,
        ...(c.missingRequired.length ? { missingRequiredAttributes: c.missingRequired } : {}),
        ...(c.attributeErrors.length ? { attributeErrors: c.attributeErrors } : {}),
        ...(c.lookupError ? { lookupWarning: c.lookupError } : {}),
      })),
      instructions: blockedEntries.length
        ? 'Some entries are BLOCKED (missing required attributes or invalid values). Fix them, then call again with confirm=true.'
        : 'To apply, call again with confirm=true.',
    });
  }

  // Never create a partially valid batch: refuse if any entry is blocked.
  if (blockedEntries.length) {
    return ok({
      error: true,
      instance: instance_name,
      message:
        `${blockedEntries.length} asset(s) cannot be created: missing required attributes or invalid attribute values. ` +
        'Nothing was created. Fix the entries below and retry.',
      blocked: blockedEntries.map((c) => ({
        name: c.input.name,
        asset_type_id: c.input.asset_type_id,
        ...(c.missingRequired.length ? { missingRequiredAttributes: c.missingRequired } : {}),
        ...(c.attributeErrors.length ? { attributeErrors: c.attributeErrors } : {}),
      })),
    });
  }

  // Confirm — issue bulk POST
  const toCreate = prepared.filter((c) => !isSkipped(c));

  if (toCreate.length === 0) {
    return okPretty({
      mode: 'APPLIED',
      totalRequested: assets.length,
      created: 0,
      skipped: existingCount,
      message: 'All requested assets already exist — nothing to do.',
      details: prepared.map((c) => ({
        name: c.input.name,
        action: c.duplicateInRequest ? 'SKIPPED (duplicate in request)' : 'SKIPPED',
        existingAssetId: c.existing?.id ?? null,
      })),
    });
  }

  const bulkAssetBody = toCreate.map((c) => {
    const a = c.input;
    const body: any = { name: a.name, typeId: a.asset_type_id, domainId: a.domain_id };
    if (a.display_name) body.displayName = a.display_name;
    if (a.status_id) body.statusId = a.status_id;
    return body;
  });

  const createdAssets = await client.restCallWithBody<any[]>('/rest/2.0/assets/bulk', 'POST', bulkAssetBody);

  // Map server response back to inputs by index (Collibra returns results in request order)
  const createdById = createdAssets.map((created, idx) => ({
    entry: toCreate[idx],
    values: toCreate[idx].attributeValues,
    created,
  }));

  // Fan all (already coerced) attributes across the batch into a single /attributes/bulk POST
  const attrBody = createdById.flatMap(({ values, created }) =>
    values.map((v) => ({ assetId: created.id, typeId: v.typeId, value: v.value })),
  );

  let attrResults: any[] = [];
  let attrError: string | null = null;
  if (attrBody.length > 0) {
    try {
      attrResults = await client.restCallWithBody<any[]>('/rest/2.0/attributes/bulk', 'POST', attrBody);
    } catch (err) {
      attrError = (err as Error).message;
    }
  }

  const output: any = {
    mode: 'APPLIED',
    totalRequested: assets.length,
    created: createdById.length,
    skipped: prepared.filter(isSkipped).length,
    attributesAttempted: attrBody.length,
    attributesCreated: attrError ? 0 : attrResults.length,
    details: prepared.map((c) => {
      const createdEntry = createdById.find((e) => e.entry === c);
      if (createdEntry) {
        return {
          name: c.input.name,
          action: 'CREATED',
          assetId: createdEntry.created.id,
          assetUrl: client.assetUrl(createdEntry.created.id),
        };
      }
      return {
        name: c.input.name,
        action: c.duplicateInRequest ? 'SKIPPED (duplicate in request)' : 'SKIPPED (existing)',
        existingAssetId: c.existing?.id ?? null,
      };
    }),
  };
  if (attrError) {
    output.status = 'partial';
    output.attributeError = attrError;
    output.warning = 'Assets were created but the bulk attribute POST failed. Re-issue attributes via bulk_update_asset_attributes.';
  }

  if (triggered.length) output.workflowsTriggered = triggered;

  return okWithNext(output, [
    { tool: 'query_assets', args: { instance_name, asset_type_name: '<type>' }, why: 'Verify the new assets appear in queries.' },
    { tool: 'bulk_update_asset_attributes', args: { instance_name, attribute_type_id: '<typeId>', updates: [{ asset_id: '<newAssetId>', new_value: '<value>' }] }, why: 'Add or fix attribute values after creation.' },
    ...(triggered.length
      ? [trackInstancesAction(instance_name, createdById.length === 1 ? createdById[0].created?.id : undefined)]
      : []),
  ], true);
}
