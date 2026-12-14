/**
 * Users, user groups, roles and responsibilities: exact-name resolution and the
 * shared reads behind the user-administration tools (and edit_asset's
 * responsibility operations).
 *
 * Like name-resolution.ts, nothing here guesses: a name must match exactly
 * (case-insensitive) or the result is an error listing the candidates.
 */
import { isNotFound, type CollibraClient } from './collibra-client.js';
import { mapLimit } from './concurrency.js';
import { resolveUser } from './name-resolution.js';
import { pickExact } from './resolve.js';
import { isUuid } from './validation.js';

export type Resolved<T> = { ok: true; value: T } | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

/** Global permissions that let an account administer users, groups and roles. */
export const ADMIN_PERMISSIONS = ['SYSTEM_ADMINISTRATION', 'USER_ADMINISTRATION'] as const;

// ---------------------------------------------------------------- users

export const fullNameOf = (u: any): string | null => [u?.firstName, u?.lastName].filter(Boolean).join(' ') || null;

/** The fields of a Collibra user worth showing; empty ones are dropped. */
export function compactUser(u: any) {
  const out: Record<string, unknown> = {
    id: u.id,
    userName: u.userName ?? null,
    fullName: fullNameOf(u),
    email: u.emailAddress ?? null,
    enabled: u.enabled ?? null,
  };
  for (const k of ['activated', 'userSource', 'title', 'department', 'language', 'guestUser'] as const) {
    if (u[k] !== undefined && u[k] !== null && u[k] !== '') out[k] = u[k];
  }
  return out;
}

/**
 * The full user record for a reference (UUID, username, email or full name).
 * Disabled accounts are found too when `includeDisabled` is set (enable, offboard).
 */
export async function resolveUserRecord(
  client: CollibraClient,
  ref: string,
  opts: { includeDisabled?: boolean } = {},
): Promise<Resolved<any>> {
  const match = await resolveUser(client, ref, opts);
  if (!match.ok) return fail(match.error);
  try {
    return { ok: true, value: await client.restCall<any>(`/rest/2.0/users/${encodeURIComponent(match.value.id)}`) };
  } catch (error) {
    if (isNotFound(error)) return fail(`No user with UUID "${ref}".`);
    throw error;
  }
}

/**
 * The license type Collibra currently counts for a user (CONSUMER, AUTHOR, CREATOR, ... by pricebook), or
 * null when it cannot be read. The endpoint answers with a bare enum value,
 * which some versions send unquoted (not valid JSON).
 */
export async function effectiveLicense(client: CollibraClient, userId: string): Promise<string | null> {
  try {
    const v = await client.restCall<unknown>(`/rest/2.0/users/${encodeURIComponent(userId)}/effectiveLicenseType`);
    return typeof v === 'string' && v ? v : null;
  } catch (error) {
    const bare = /Invalid JSON in response: \s*"?([A-Z_]+)"?\s*$/.exec((error as Error).message ?? '');
    return bare ? bare[1] : null;
  }
}

// ---------------------------------------------------------------- groups

export interface GroupInfo {
  id: string;
  name: string;
  system: boolean;
}

const groupInfo = (g: any): GroupInfo => ({ id: g.id, name: g.name, system: g.system === true });

/** User group by UUID or exact (case-insensitive) name. */
export async function resolveGroup(client: CollibraClient, ref: string): Promise<Resolved<GroupInfo>> {
  const text = ref.trim();
  if (isUuid(text)) {
    try {
      return { ok: true, value: groupInfo(await client.restCall<any>(`/rest/2.0/userGroups/${encodeURIComponent(text)}`)) };
    } catch (error) {
      if (isNotFound(error)) return fail(`No user group with UUID "${ref}".`);
      throw error;
    }
  }
  const params = new URLSearchParams({ name: text, limit: '100', includeEveryone: 'true' });
  const resp = await client.restCall<{ results?: any[] }>(`/rest/2.0/userGroups?${params.toString()}`);
  const pick = pickExact<any>(resp.results ?? [], text, (g) => [g.name], (g) => g.name, 'user group');
  return pick.ok ? { ok: true, value: groupInfo(pick.match) } : fail(`${pick.message} Use find_user_groups to search.`);
}

/** Every group a user belongs to (the implicit Everyone group excluded). */
export async function groupsOfUser(client: CollibraClient, userId: string): Promise<GroupInfo[]> {
  const groups = await client.restPaginate<any>('/rest/2.0/userGroups', { userId });
  return groups.map(groupInfo);
}

/** Every member of a group, disabled accounts included. */
export async function membersOfGroup(client: CollibraClient, groupId: string): Promise<any[]> {
  return client.restPaginate<any>('/rest/2.0/users', { groupId, includeDisabled: 'true' });
}

// ---------------------------------------------------------------- roles

export interface RoleInfo {
  id: string;
  name: string;
  description: string | null;
  global: boolean;
  disabled: boolean;
  system: boolean;
  permissions: string[];
}

/** A role's permissions: permissionList is current; `permissions` misses those added since 2023.02. */
export function roleInfo(r: any): RoleInfo {
  return {
    id: r.id,
    name: r.name,
    description: r.description ?? null,
    global: r.global === true,
    disabled: r.disabled === true,
    system: r.system === true,
    permissions: [...new Set<string>(r.permissionList ?? r.permissions ?? [])].sort(),
  };
}

export const grantsAdmin = (role: RoleInfo): boolean => role.permissions.some((p) => (ADMIN_PERMISSIONS as readonly string[]).includes(p));

/** Role by UUID or exact (case-insensitive) name. Never guesses on partial matches. */
export async function resolveRole(
  client: CollibraClient,
  ref: string,
  opts: { includeDisabled?: boolean } = {},
): Promise<Resolved<RoleInfo>> {
  const text = ref.trim();
  if (isUuid(text)) {
    try {
      return { ok: true, value: roleInfo(await client.restCall<any>(`/rest/2.0/roles/${encodeURIComponent(text)}`)) };
    } catch (error) {
      if (isNotFound(error)) return fail(`Role with UUID "${ref}" not found.`);
      throw error;
    }
  }
  const params = new URLSearchParams({ name: ref, limit: '100' });
  if (opts.includeDisabled) params.set('includeDisabled', 'true');
  const resp = await client.restCall<any>(`/rest/2.0/roles?${params.toString()}`);
  const pick = pickExact<any>(resp.results || [], ref, (x) => [x.name], (x) => x.name, 'role');
  return pick.ok ? { ok: true, value: roleInfo(pick.match) } : fail(pick.message);
}

// ---------------------------------------------------------------- owners

export type OwnerType = 'User' | 'UserGroup';

/**
 * Resolve an owner (user or group) by UUID, or by exact username / email /
 * full name / group name. Users are tried before groups unless `type` says
 * which one it is. Never guesses on partial matches.
 */
export async function resolveOwner(
  client: CollibraClient,
  owner: string,
  type?: OwnerType,
): Promise<Resolved<{ id: string; type: OwnerType; label: string }>> {
  const text = owner.trim();
  if (isUuid(text)) {
    const id = encodeURIComponent(text);
    if (type !== 'UserGroup') {
      try {
        const u = await client.restCall<any>(`/rest/2.0/users/${id}`);
        return { ok: true, value: { id: u.id, type: 'User', label: u.userName } };
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
    }
    if (type !== 'User') {
      try {
        const g = await client.restCall<any>(`/rest/2.0/userGroups/${id}`);
        return { ok: true, value: { id: g.id, type: 'UserGroup', label: g.name } };
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
    }
    return fail(`No ${type === 'User' ? 'user' : type === 'UserGroup' ? 'user group' : 'user or user group'} with UUID "${owner}".`);
  }

  if (type === 'UserGroup') {
    const g = await resolveGroup(client, text);
    return g.ok ? { ok: true, value: { id: g.value.id, type: 'UserGroup', label: g.value.name } } : g;
  }

  const userResp = await resolveUser(client, owner);
  if (userResp.ok) return { ok: true, value: { id: userResp.value.id, type: 'User', label: userResp.value.userName } };
  // "Several users share this name" must be reported, not hidden by a group lookup.
  if (userResp.ambiguous || type === 'User') return fail(userResp.error);

  const groupResp = await client.restCall<any>(
    `/rest/2.0/userGroups?${new URLSearchParams({ name: owner, limit: '25' }).toString()}`,
  );
  const groups = pickExact<any>(groupResp.results || [], owner, (x) => [x.name], (x) => x.name, 'user group');
  if (groups.ok) return { ok: true, value: { id: groups.match.id, type: 'UserGroup', label: groups.match.name } };
  if (groups.reason === 'ambiguous') return fail(groups.message);

  return fail(
    `No user (username, email address or full name) or user group named exactly "${owner}".` +
      (groups.candidates.length ? ` Similar groups: ${groups.candidates.join(', ')}.` : '') +
      ' Use find_users to search, or give the UUID.',
  );
}

// ---------------------------------------------------------------- resources

export type ResourceScope = 'GLOBAL' | 'COMMUNITY' | 'DOMAIN' | 'ASSET';
export const RESOURCE_SCOPES: ResourceScope[] = ['GLOBAL', 'COMMUNITY', 'DOMAIN', 'ASSET'];
const DISCRIMINATOR: Record<Exclude<ResourceScope, 'GLOBAL'>, 'Community' | 'Domain' | 'Asset'> = {
  COMMUNITY: 'Community',
  DOMAIN: 'Domain',
  ASSET: 'Asset',
};

export interface ResourceRef {
  id: string | null;
  type: 'Community' | 'Domain' | 'Asset' | null;
  name: string | null;
}

/**
 * What a responsibility applies to: nothing (GLOBAL), or a community / domain
 * by UUID or exact name, or an asset by UUID (asset names are not unique).
 */
export async function resolveResource(client: CollibraClient, scope: ResourceScope, ref?: string): Promise<Resolved<ResourceRef>> {
  if (scope === 'GLOBAL') return { ok: true, value: { id: null, type: null, name: null } };
  const type = DISCRIMINATOR[scope];
  if (!type) return fail(`resource_type must be one of ${RESOURCE_SCOPES.join(', ')}.`);
  const text = (ref ?? '').trim();
  if (!text) return fail(`A ${scope} responsibility needs "resource": the ${type.toLowerCase()} UUID${scope === 'ASSET' ? '' : ' or exact name'}.`);
  const path = `/rest/2.0/${type.toLowerCase()}s`;
  if (isUuid(text)) {
    try {
      const r = await client.restCall<any>(`${path}/${encodeURIComponent(text)}`);
      return { ok: true, value: { id: r.id, type, name: r.name ?? null } };
    } catch (error) {
      if (isNotFound(error)) return fail(`No ${type.toLowerCase()} with UUID "${text}".`);
      throw error;
    }
  }
  if (scope === 'ASSET') return fail(`Give the asset UUID for "${text}" (asset names are not unique); find it with search_assets_by_name.`);
  const params = new URLSearchParams({ name: text, nameMatchMode: 'EXACT', limit: '25' });
  const resp = await client.restCall<{ results?: any[] }>(`${path}?${params.toString()}`);
  const label = (x: any) => (x.community?.name ? `${x.name} in ${x.community.name} (${x.id})` : `${x.name} (${x.id})`);
  const pick = pickExact<any>(resp.results ?? [], text, (x) => [x.name], label, type.toLowerCase());
  return pick.ok ? { ok: true, value: { id: pick.match.id, type, name: pick.match.name } } : fail(pick.message);
}

// ---------------------------------------------------------------- responsibilities

/** Where a responsibility applies: null for a global one. */
export function resourceOf(r: any): ResourceRef | null {
  const base = r.baseResource ?? r.resource;
  if (!base?.id) return null;
  return { id: base.id, type: base.resourceDiscriminator ?? base.resourceType ?? null, name: base.name ?? null };
}

export interface Assignment {
  id: string;
  role: { id: string; name: string | null };
  owner: { id: string; type: OwnerType | null };
  resource: ResourceRef | null;
}

export function compactAssignment(r: any): Assignment {
  return {
    id: r.id,
    role: { id: r.role?.id, name: r.role?.name ?? null },
    owner: { id: r.owner?.id, type: (r.owner?.resourceType as OwnerType) ?? null },
    resource: resourceOf(r),
  };
}

/**
 * Responsibilities of the given owners, set directly on their resource (not
 * inherited down the community/domain hierarchy). `type` narrows to GLOBAL or
 * RESOURCE ones.
 *
 * Collibra expands a user in `ownerIds` to the user's groups, Everyone
 * included, so the raw answer also holds group-owned responsibilities. By
 * default only those owned by one of `ownerIds` are kept; `throughGroups`
 * keeps the rest (everything that reaches the owners).
 */
export async function responsibilitiesOf(
  client: CollibraClient,
  ownerIds: string[],
  type: 'ALL' | 'GLOBAL' | 'RESOURCE' = 'ALL',
  opts: { throughGroups?: boolean } = {},
): Promise<Assignment[]> {
  if (!ownerIds.length) return [];
  const qs = new URLSearchParams({ type, includeInherited: 'false' });
  for (const id of ownerIds) qs.append('ownerIds', id);
  const rows = (await paginate<any>(client, '/rest/2.0/responsibilities', qs)).map(compactAssignment);
  const unique = [...new Map(rows.map((a) => [a.id, a])).values()];
  if (opts.throughGroups) return unique;
  const owners = new Set(ownerIds);
  return unique.filter((a) => owners.has(a.owner.id));
}

/** Offset paging for list endpoints whose filters repeat a parameter (restPaginate takes a flat record). */
export async function paginate<T>(client: CollibraClient, path: string, query: URLSearchParams, max = 20_000): Promise<T[]> {
  const out: T[] = [];
  for (let offset = 0; ; offset += 1000) {
    const qs = new URLSearchParams(query);
    qs.set('limit', '1000');
    qs.set('offset', String(offset));
    const page = (await client.restCall<{ results?: T[] }>(`${path}?${qs.toString()}`)).results ?? [];
    out.push(...page);
    if (out.length > max) throw new Error(`${path} returned more than ${max} items. Narrow the request.`);
    if (page.length < 1000) return out;
  }
}

/** Fill in community/domain/asset names (the API only returns ids), at most `max` distinct resources. */
export async function nameResources(client: CollibraClient, items: { resource: ResourceRef | null }[], max = 200): Promise<number> {
  const pending = new Map<string, ResourceRef[]>();
  for (const { resource } of items) {
    if (!resource?.id || resource.name || !resource.type) continue;
    pending.set(resource.id, [...(pending.get(resource.id) ?? []), resource]);
  }
  const ids = [...pending.keys()];
  await mapLimit(ids.slice(0, max), 5, async (id) => {
    const refs = pending.get(id)!;
    try {
      const r = await client.restCall<any>(`/rest/2.0/${refs[0].type!.toLowerCase()}s/${encodeURIComponent(id)}`);
      for (const ref of refs) ref.name = r.name ?? null;
    } catch {
      /* names are a convenience; the id stays */
    }
  });
  return Math.max(0, ids.length - max);
}

/** Fill in owner names (usernames / group names) for assignments. */
export async function nameOwners(client: CollibraClient, items: Assignment[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const byType = (t: OwnerType) => [...new Set(items.filter((a) => a.owner.type === t).map((a) => a.owner.id))];
  await Promise.all([
    usersById(client, byType('User'))
      .then((users) => users.forEach((u, id) => names.set(id, u.userName)))
      .catch(() => undefined),
    mapLimit(byType('UserGroup'), 5, async (id) => {
      try {
        names.set(id, (await client.restCall<any>(`/rest/2.0/userGroups/${encodeURIComponent(id)}`)).name);
      } catch {
        /* names are a convenience; the id stays */
      }
    }),
  ]);
  return names;
}

// ---------------------------------------------------------------- the calling account

/** One global responsibility that gives the calling account administration rights. */
export interface AdminGrant {
  responsibilityId: string;
  roleId: string;
  roleName: string;
  /** The account itself, or a group it belongs to (Everyone included). */
  ownerId: string;
}

export interface AdminContext {
  userId: string | null;
  userName: string | null;
  /** null when the permissions could not be read. */
  globalPermissions: string[] | null;
  /** Every global responsibility through which the account holds an administration role. */
  adminGrants: AdminGrant[];
}

/** Who this server is acting as, and what it may do. Every part degrades to "unknown" on failure. */
export async function adminContext(client: CollibraClient): Promise<AdminContext> {
  const ctx: AdminContext = { userId: null, userName: null, globalPermissions: null, adminGrants: [] };
  try {
    const me = await client.restCall<any>('/rest/2.0/users/current');
    ctx.userId = me?.id ?? null;
    ctx.userName = me?.userName ?? null;
  } catch {
    /* unknown */
  }
  try {
    const p = await client.restCall<any>('/rest/2.0/users/current/globalPermissions');
    ctx.globalPermissions = Array.isArray(p?.globalPermissions) ? p.globalPermissions : null;
  } catch {
    /* unknown */
  }
  if (ctx.userId) {
    try {
      const [roles, groups] = await Promise.all([
        client.restPaginate<any>('/rest/2.0/roles', { ownerId: ctx.userId, type: 'GLOBAL', roleInheritanceMode: 'DIRECTLY_AND_VIA_GROUPS' }),
        groupsOfUser(client, ctx.userId),
      ]);
      const adminRoles = new Map(roles.map(roleInfo).filter((r) => !r.disabled && grantsAdmin(r)).map((r) => [r.id, r]));
      if (adminRoles.size) {
        const grants = await responsibilitiesOf(client, [ctx.userId, ...groups.map((g) => g.id)], 'GLOBAL', { throughGroups: true });
        ctx.adminGrants = grants
          .filter((a) => adminRoles.has(a.role.id))
          .map((a) => ({ responsibilityId: a.id, roleId: a.role.id, roleName: adminRoles.get(a.role.id)!.name, ownerId: a.owner.id }));
      }
    } catch {
      /* unknown: no lockout guard can be computed, so none blocks */
    }
  }
  return ctx;
}

/**
 * Whether a change would leave the calling account without any of the
 * administration grants it has now. `removed` describes the change: specific
 * responsibilities removed, groups the account leaves, or roles that stop
 * granting administration (disabled or stripped of the permission).
 */
export function wouldLoseAdmin(
  ctx: AdminContext,
  removed: { responsibilityIds?: Iterable<string>; ownerIds?: Iterable<string>; roleIds?: Iterable<string> },
): boolean {
  if (!ctx.adminGrants.length) return false;
  const resp = new Set(removed.responsibilityIds ?? []);
  const owners = new Set(removed.ownerIds ?? []);
  const roles = new Set(removed.roleIds ?? []);
  return ctx.adminGrants.every((g) => resp.has(g.responsibilityId) || owners.has(g.ownerId) || roles.has(g.roleId));
}

/** A warning when the account visibly lacks user-administration rights (Collibra would answer 403). */
export function permissionWarning(ctx: AdminContext): string | null {
  if (!ctx.globalPermissions) return null;
  if (ctx.globalPermissions.some((p) => (ADMIN_PERMISSIONS as readonly string[]).includes(p))) return null;
  return (
    `The account this server uses (${ctx.userName ?? 'unknown'}) has neither the USER_ADMINISTRATION nor the SYSTEM_ADMINISTRATION ` +
    'global permission, so Collibra will most likely refuse this change (403).'
  );
}

/** A guard result: why the change is refused, or null. */
export type Guard = string | null;

export function guardSystemGroup(group: GroupInfo, action: string): Guard {
  return group.system || group.name.toLowerCase() === 'everyone'
    ? `"${group.name}" is a system group; this server does not ${action} system groups.`
    : null;
}

export function guardSystemRole(role: RoleInfo, action: string): Guard {
  return role.system ? `"${role.name}" is a system role; this server does not ${action} system roles.` : null;
}

/** Read many users by id (disabled ones included), keyed by id. */
export async function usersById(client: CollibraClient, ids: string[]): Promise<Map<string, any>> {
  const out = new Map<string, any>();
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += 100) {
    const qs = unique.slice(i, i + 100).map((id) => `userId=${encodeURIComponent(id)}`).join('&');
    const resp = await client.restCall<any>(`/rest/2.0/users?${qs}&includeDisabled=true&limit=1000`);
    for (const u of resp.results ?? []) out.set(u.id, u);
  }
  return out;
}
