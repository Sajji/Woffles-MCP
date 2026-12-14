/**
 * Resolve what a person or model naturally says — an asset type, domain,
 * status, attribute, relation role or user by name — to the UUID Collibra
 * needs. A UUID is always accepted as is.
 *
 * Nothing here guesses: a name must match exactly (case-insensitive). When it
 * does not, or when several things share it, the result is an error that
 * lists the candidates so the caller can choose.
 */
import type { CollibraClient } from './collibra-client.js';
import type { AssetTypeAssignments } from './operating-model-cache.js';
import { isUuid } from './validation.js';

export type Resolved<T> = { ok: true; value: T } | { ok: false; error: string };

const fail = (error: string): Resolved<never> => ({ ok: false, error });
const norm = (s: unknown): string => (typeof s === 'string' ? s.trim().replace(/\s+/g, ' ').toLowerCase() : '');
/** At most `max` names, for an error message. */
const listed = (names: string[], max = 20): string =>
  names.slice(0, max).join(', ') + (names.length > max ? `, … (${names.length - max} more)` : '');

/** Asset type by UUID, name or public ID (e.g. "Business Term" or "BusinessTerm"). */
export async function resolveAssetType(client: CollibraClient, ref: string): Promise<Resolved<{ id: string; name: string }>> {
  const types = await client.getAssetTypeList();
  if (isUuid(ref)) {
    const hit = types.find((t) => t.id === ref);
    return hit ? { ok: true, value: { id: hit.id, name: hit.name } } : fail(`No asset type with UUID "${ref}".`);
  }
  const q = norm(ref);
  const matches = types.filter((t) => norm(t.name) === q || norm(t.publicId) === q);
  if (matches.length === 1) return { ok: true, value: { id: matches[0].id, name: matches[0].name } };
  if (matches.length > 1) {
    return fail(`Asset type "${ref}" is ambiguous: ${matches.map((t) => `${t.name} (${t.id})`).join(', ')}. Use the UUID.`);
  }
  const similar = types.filter((t) => norm(t.name).includes(q) || q.includes(norm(t.name))).map((t) => t.name);
  return fail(`No asset type named "${ref}".${similar.length ? ` Similar: ${listed(similar)}.` : ''} Use get_asset_types with a name filter to find it.`);
}

/** The type itself followed by its ancestors, nearest first. */
export async function assetTypeLineage(client: CollibraClient, typeId: string): Promise<string[]> {
  const byId = new Map((await client.getAssetTypeList()).map((t) => [t.id, t]));
  const lineage: string[] = [];
  for (let id: string | undefined = typeId; id && !lineage.includes(id); id = byId.get(id)?.parent?.id) lineage.push(id);
  return lineage;
}

/** Domain by UUID or exact name. Several domains can share a name across communities; that is reported, not guessed. */
export async function resolveDomain(client: CollibraClient, ref: string): Promise<Resolved<{ id: string; name: string }>> {
  if (isUuid(ref)) return { ok: true, value: { id: ref, name: ref } };
  const params = new URLSearchParams({ name: ref, nameMatchMode: 'EXACT', limit: '25' });
  const resp = await client.restCall<{ results?: any[] }>(`/rest/2.0/domains?${params.toString()}`);
  const matches = (resp.results ?? []).filter((d) => norm(d.name) === norm(ref));
  if (matches.length === 1) return { ok: true, value: { id: matches[0].id, name: matches[0].name } };
  if (matches.length > 1) {
    const candidates = matches.map((d) => `${d.name} in ${d.community?.name ?? 'unknown community'} (${d.id})`);
    return fail(`Domain "${ref}" is ambiguous: ${candidates.join('; ')}. Use the UUID.`);
  }
  return fail(`No domain named "${ref}". Use get_domains to find it.`);
}

/** Status by UUID or exact name; `eligible` (the statuses allowed for the asset) is checked first. */
export async function resolveStatus(
  client: CollibraClient,
  ref: string,
  eligible: { id: string; name: string }[] = [],
): Promise<Resolved<{ id: string; name: string }>> {
  if (isUuid(ref)) return { ok: true, value: { id: ref, name: ref } };
  const q = norm(ref);
  const allowed = eligible.find((s) => norm(s.name) === q);
  if (allowed) return { ok: true, value: allowed };
  const any = (await client.getStatusList()).find((s) => norm(s.name) === q);
  if (any) return { ok: true, value: { id: any.id, name: any.name } };
  return fail(
    `No status named "${ref}".` + (eligible.length ? ` Statuses allowed here: ${listed(eligible.map((s) => s.name))}.` : ' Use get_asset_statuses to list them.'),
  );
}

/**
 * Attribute type by UUID or name. With the asset's assignment, only attributes
 * that can be set on that asset resolve; without one (it could not be
 * determined) the name is looked up across all attribute types.
 */
export async function resolveAttributeType(
  client: CollibraClient,
  ref: string,
  assignment?: AssetTypeAssignments | null,
): Promise<Resolved<{ id: string; name: string }>> {
  if (isUuid(ref)) return { ok: true, value: { id: ref, name: ref } };
  const q = norm(ref);
  if (assignment) {
    const hit = assignment.attributeTypes.find((a) => norm(a.name) === q);
    if (hit) return { ok: true, value: { id: hit.id, name: hit.name } };
    return fail(
      `Attribute "${ref}" cannot be set on this asset. Assignable attributes: ${listed(assignment.attributeTypes.map((a) => a.name), 30)}.`,
    );
  }
  const params = new URLSearchParams({ name: ref, nameMatchMode: 'EXACT', limit: '10' });
  const resp = await client.restCall<{ results?: any[] }>(`/rest/2.0/attributeTypes?${params.toString()}`);
  const matches = (resp.results ?? []).filter((a) => norm(a.name) === q);
  if (matches.length === 1) return { ok: true, value: { id: matches[0].id, name: matches[0].name } };
  if (matches.length > 1) return fail(`Attribute type "${ref}" is ambiguous (${matches.length} share the name). Use the UUID.`);
  return fail(`No attribute type named "${ref}". Use get_attribute_types to find it.`);
}

/**
 * Relation type by UUID or by its role (the source-to-target label, e.g.
 * "is synonym of"). Many relation types share a role, so the asset types at
 * each end narrow the choice; relation types defined on a supertype apply.
 */
export async function resolveRelationType(
  client: CollibraClient,
  ref: string,
  ends: { sourceTypeId?: string; targetTypeId?: string } = {},
): Promise<Resolved<{ id: string; role: string }>> {
  const types = [...(await client.getRelationTypeMap()).values()];
  if (isUuid(ref)) {
    const hit = types.find((t) => t.id === ref);
    return hit ? { ok: true, value: { id: hit.id, role: hit.role } } : fail(`No relation type with UUID "${ref}".`);
  }
  const q = norm(ref);
  const label = (t: any) => `${t.sourceType?.name ?? '?'} ${t.role} ${t.targetType?.name ?? '?'} (${t.id})`;
  let matches = types.filter((t) => norm(t.role) === q);
  if (!matches.length) {
    const reversed = types.filter((t) => norm(t.coRole ?? t.corole) === q);
    if (reversed.length) {
      return fail(
        `"${ref}" is the reverse label of: ${listed(reversed.map(label), 5)}. A relation is created from its source asset: ` +
          `swap source and target and use the role "${reversed[0].role}".`,
      );
    }
    return fail(`No relation type with the role "${ref}". Use get_relation_types to find it.`);
  }
  for (const [end, typeId] of [['sourceType', ends.sourceTypeId], ['targetType', ends.targetTypeId]] as const) {
    if (!typeId) continue;
    const lineage = await assetTypeLineage(client, typeId);
    const narrowed = matches.filter((t) => lineage.includes(t[end]?.id));
    if (!narrowed.length) {
      return fail(`No relation type with the role "${ref}" applies to these assets. It exists as: ${listed(matches.map(label), 5)}.`);
    }
    // Several still apply through the type hierarchy: prefer the most specific end type.
    const nearest = Math.min(...narrowed.map((t) => lineage.indexOf(t[end].id)));
    matches = narrowed.filter((t) => lineage.indexOf(t[end].id) === nearest);
  }
  if (matches.length === 1) return { ok: true, value: { id: matches[0].id, role: matches[0].role } };
  return fail(`Relation role "${ref}" is ambiguous: ${listed(matches.map(label), 8)}. Use the relation type UUID.`);
}

/**
 * Relation type for a role between two existing assets, whose asset types
 * narrow the choice. `typeOfAsset` memoizes asset lookups across a batch.
 */
export async function resolveRelationBetween(
  client: CollibraClient,
  ref: string,
  sourceAssetId: string,
  targetAssetId: string,
  typeOfAsset: Map<string, Promise<string | undefined>> = new Map(),
): Promise<Resolved<{ id: string; role: string }>> {
  if (isUuid(ref)) return resolveRelationType(client, ref);
  const typeOf = (assetId: string) => {
    if (!typeOfAsset.has(assetId)) {
      typeOfAsset.set(
        assetId,
        client.restCall<any>(`/rest/2.0/assets/${encodeURIComponent(assetId)}`).then((a) => a.type?.id as string | undefined),
      );
    }
    return typeOfAsset.get(assetId)!;
  };
  try {
    const [sourceTypeId, targetTypeId] = await Promise.all([typeOf(sourceAssetId), typeOf(targetAssetId)]);
    return await resolveRelationType(client, ref, { sourceTypeId, targetTypeId });
  } catch (error) {
    return fail(`Could not look up the assets for relation role "${ref}": ${(error as Error).message}`);
  }
}

export interface UserMatch {
  id: string;
  userName: string;
  fullName: string;
}

const fullNameOf = (u: any): string => [u.firstName, u.lastName].filter(Boolean).join(' ');
const asUser = (u: any): UserMatch => ({ id: u.id, userName: u.userName, fullName: fullNameOf(u) });
/** How a candidate is shown in an error: enough to choose between them, without email addresses. */
const userLabel = (u: any): string => `${fullNameOf(u) || u.userName} (${u.userName}, ${u.id})`;

async function findUsers(client: CollibraClient, name: string, fields: string[], includeDisabled = false): Promise<any[]> {
  const params = new URLSearchParams({ name, limit: '50' });
  for (const f of fields) params.append('nameSearchFields', f);
  if (includeDisabled) params.set('includeDisabled', 'true');
  const resp = await client.restCall<{ results?: any[] }>(`/rest/2.0/users?${params.toString()}`);
  return resp.results ?? [];
}

/**
 * User by UUID, username, email address or full name ("Jane Smith"). Only
 * enabled accounts are found by name unless `includeDisabled` is set. A name
 * several users share is an error listing each of them (`ambiguous`), never a
 * silent pick.
 */
export async function resolveUser(
  client: CollibraClient,
  ref: string,
  opts: { includeDisabled?: boolean } = {},
): Promise<{ ok: true; value: UserMatch } | { ok: false; error: string; ambiguous: boolean }> {
  const text = ref.trim();
  if (isUuid(text)) return { ok: true, value: { id: text, userName: text, fullName: '' } };
  const q = norm(text);
  const ambiguous = (error: string) => ({ ok: false as const, error, ambiguous: true });
  const includeDisabled = opts.includeDisabled === true;

  // Collibra's default search fields leave out EMAIL, so both login fields are named explicitly.
  const byLogin = (await findUsers(client, text, ['USERNAME', 'EMAIL'], includeDisabled)).filter(
    (u) => norm(u.userName) === q || norm(u.emailAddress) === q,
  );
  if (byLogin.length === 1) return { ok: true, value: asUser(byLogin[0]) };
  if (byLogin.length > 1) return ambiguous(`User "${ref}" is ambiguous: ${byLogin.map(userLabel).join('; ')}. Use the UUID.`);

  // Collibra matches the search text within one field at a time, so a full
  // name is found by its last word (the family name) and compared whole.
  const words = text.split(/\s+/);
  const byName =
    words.length > 1
      ? (await findUsers(client, words[words.length - 1], ['LASTNAME'], includeDisabled)).filter((u) => norm(fullNameOf(u)) === q)
      : [];
  if (byName.length === 1) return { ok: true, value: asUser(byName[0]) };
  if (byName.length > 1) return ambiguous(`Several users are named "${ref}": ${byName.map(userLabel).join('; ')}. Use the username or UUID.`);

  return {
    ok: false,
    error: `No ${includeDisabled ? '' : 'enabled '}user with the username, email address or full name "${ref}". Use find_users to search.`,
    ambiguous: false,
  };
}

/** The UUID for a user reference, for tools that fail as a whole when it cannot be resolved. */
export async function userIdFor(client: CollibraClient, ref: string): Promise<string> {
  const user = await resolveUser(client, ref);
  if (!user.ok) throw new Error(user.error);
  return user.value.id;
}
