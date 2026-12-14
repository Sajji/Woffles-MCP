/**
 * Assigning and removing responsibilities (role + owner + resource), shared by
 * manage_responsibilities and user_lifecycle: resolution with guards, duplicate
 * detection, bulk writes with their inverse calls, and license tracking.
 */
import type { InverseOp } from './audit.js';
import type { CollibraClient } from './collibra-client.js';
import { chunk, mapLimit } from './concurrency.js';
import {
  effectiveLicense,
  grantsAdmin,
  resolveOwner,
  resolveResource,
  resolveRole,
  wouldLoseAdmin,
  type AdminContext,
  type OwnerType,
  type ResourceRef,
  type ResourceScope,
  type RoleInfo,
} from './principals.js';

export interface AssignmentSpec {
  role: string;
  /** Omitted when the caller supplies the owner (user_lifecycle). */
  owner?: string;
  owner_type?: OwnerType;
  resource_type: ResourceScope;
  resource?: string;
}

export interface ResolvedAssignment {
  role: RoleInfo;
  owner: { id: string; type: OwnerType; label: string };
  resource: ResourceRef;
  /** Set when the assignment already exists. */
  existingId?: string;
}

interface PlanLike {
  blockers: string[];
  warnings: string[];
}

const BULK = 500;

/** How a planned assignment is shown in previews and results. */
export function describeAssignment(a: ResolvedAssignment) {
  return {
    role: a.role.name,
    owner: `${a.owner.type === 'User' ? 'user' : 'group'} ${a.owner.label}`,
    resource: a.resource.id ? `${a.resource.type} ${a.resource.name ?? a.resource.id}` : 'GLOBAL',
  };
}

/**
 * Resolve specs (with lookups shared across the batch); problems become
 * blockers or warnings. `owner` fills in specs that name no owner.
 */
export async function resolveAssignments(
  client: CollibraClient,
  specs: AssignmentSpec[],
  plan: PlanLike,
  owner?: ResolvedAssignment['owner'],
): Promise<ResolvedAssignment[]> {
  const roles = new Map<string, Promise<any>>();
  const owners = new Map<string, Promise<any>>();
  const resources = new Map<string, Promise<any>>();
  const memo = (m: Map<string, Promise<any>>, key: string, fn: () => Promise<any>) => {
    if (!m.has(key)) m.set(key, fn());
    return m.get(key)!;
  };
  const out: ResolvedAssignment[] = [];
  const seen = new Set<string>();
  for (const [i, s] of specs.entries()) {
    const ownerRef = s.owner;
    const [role, ownerLookup, resource] = await Promise.all([
      memo(roles, s.role.trim().toLowerCase(), () => resolveRole(client, s.role, { includeDisabled: true })),
      ownerRef
        ? memo(owners, `${s.owner_type ?? ''}|${ownerRef.trim().toLowerCase()}`, () => resolveOwner(client, ownerRef, s.owner_type))
        : Promise.resolve(owner ? { ok: true, value: owner } : { ok: false, error: 'owner is required.' }),
      memo(resources, `${s.resource_type}|${(s.resource ?? '').trim().toLowerCase()}`, () => resolveResource(client, s.resource_type, s.resource)),
    ]);
    const problems = [role, ownerLookup, resource].filter((r) => !r.ok).map((r) => r.error);
    if (problems.length) {
      plan.blockers.push(...problems.map((p) => `assignments[${i}]: ${p}`));
      continue;
    }
    const r: RoleInfo = role.value;
    const isGlobal = s.resource_type === 'GLOBAL';
    if (r.disabled) plan.blockers.push(`assignments[${i}]: role "${r.name}" is disabled.`);
    if (isGlobal && !r.global) plan.blockers.push(`assignments[${i}]: "${r.name}" is a resource role; give resource_type COMMUNITY, DOMAIN or ASSET and a resource.`);
    if (!isGlobal && r.global) plan.blockers.push(`assignments[${i}]: "${r.name}" is a global role; use resource_type GLOBAL.`);
    if (isGlobal && grantsAdmin(r)) plan.warnings.push(`"${r.name}" grants administration (${r.permissions.filter((p) => p.endsWith('_ADMINISTRATION')).join(', ')}).`);
    const key = `${r.id}|${ownerLookup.value.id}|${resource.value.id ?? 'GLOBAL'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ role: r, owner: { ...ownerLookup.value }, resource: resource.value });
  }
  plan.warnings.splice(0, plan.warnings.length, ...new Set(plan.warnings));
  return out;
}

/** Mark assignments that already exist (directly on the resource, not inherited). */
export async function markExisting(client: CollibraClient, items: ResolvedAssignment[]): Promise<void> {
  await mapLimit(items, 5, async (a) => {
    const qs = new URLSearchParams({
      ownerIds: a.owner.id,
      roleIds: a.role.id,
      includeInherited: 'false',
      type: a.resource.id ? 'RESOURCE' : 'GLOBAL',
      limit: '100',
    });
    if (a.resource.id) qs.set('resourceIds', a.resource.id);
    const resp = await client.restCall<any>(`/rest/2.0/responsibilities?${qs.toString()}`);
    const hit = (resp.results ?? []).find(
      (r: any) => r.role?.id === a.role.id && r.owner?.id === a.owner.id && ((r.baseResource ?? r.resource)?.id ?? null) === a.resource.id,
    );
    if (hit) a.existingId = hit.id;
  });
}

/** The AddResponsibilityRequest for an assignment. */
export function addRequest(a: { role: { id: string }; owner: { id: string }; resource: ResourceRef }) {
  return {
    roleId: a.role.id,
    ownerId: a.owner.id,
    ...(a.resource.id ? { resourceId: a.resource.id, resourceDiscriminator: a.resource.type } : {}),
  };
}

/** Refuse removals that would take away every administration grant of the server's own account. */
export function guardOwnAdminRemoval(ctx: AdminContext, items: ResolvedAssignment[], plan: PlanLike): void {
  const ids = items.map((a) => a.existingId).filter((id): id is string => !!id);
  if (wouldLoseAdmin(ctx, { responsibilityIds: ids })) {
    const roles = [...new Set(ctx.adminGrants.map((g) => g.roleName))].join(', ');
    plan.blockers.push(`This would remove the last administration rights (${roles}) of the account this server signs in with.`);
  }
}

/** Create responsibilities in bulk. Returns created ids and the inverse (delete) calls. */
export async function createAssignments(
  client: CollibraClient,
  items: ResolvedAssignment[],
  errors: string[],
): Promise<{ created: { id: string; assignment: ResolvedAssignment }[]; undo: InverseOp[] }> {
  const created: { id: string; assignment: ResolvedAssignment }[] = [];
  for (const batch of chunk(items, BULK)) {
    try {
      const resp = await client.restCallWithBody<any[]>('/rest/2.0/responsibilities/bulk', 'POST', batch.map(addRequest));
      (Array.isArray(resp) ? resp : []).forEach((r, i) => {
        const match = batch.find((a) => a.role.id === r.role?.id && a.owner.id === r.owner?.id && (a.resource.id ?? null) === ((r.baseResource ?? r.resource)?.id ?? null)) ?? batch[i];
        if (r?.id) created.push({ id: r.id, assignment: match });
      });
    } catch (error) {
      errors.push(`assign ${batch.length} responsibilit${batch.length === 1 ? 'y' : 'ies'}: ${(error as Error).message}`);
    }
  }
  const undo: InverseOp[] = chunk(created.map((c) => c.id), BULK).map((ids) => ({
    method: 'DELETE',
    path: '/rest/2.0/responsibilities/bulk',
    body: ids,
    description: `remove ${ids.length} responsibilit${ids.length === 1 ? 'y' : 'ies'} that were assigned`,
  }));
  return { created, undo };
}

/** Remove responsibilities in bulk. Returns removed ones and the inverse (re-create) calls. */
export async function removeAssignments(
  client: CollibraClient,
  items: ResolvedAssignment[],
  errors: string[],
): Promise<{ removed: ResolvedAssignment[]; undo: InverseOp[] }> {
  const removed: ResolvedAssignment[] = [];
  for (const batch of chunk(items.filter((a) => a.existingId), BULK)) {
    try {
      await client.restCallWithBody<void>('/rest/2.0/responsibilities/bulk', 'DELETE', batch.map((a) => a.existingId));
      removed.push(...batch);
    } catch (error) {
      errors.push(`remove ${batch.length} responsibilit${batch.length === 1 ? 'y' : 'ies'}: ${(error as Error).message}`);
    }
  }
  const undo: InverseOp[] = chunk(removed, BULK).map((batch) => ({
    method: 'POST',
    path: '/rest/2.0/responsibilities/bulk',
    body: batch.map(addRequest),
    description: `re-assign ${batch.length} removed responsibilit${batch.length === 1 ? 'y' : 'ies'}`,
  }));
  return { removed, undo };
}

/** Current license of each user owner (at most `max` users). */
export async function licenses(client: CollibraClient, userIds: string[], max = 25): Promise<Map<string, string | null>> {
  const ids = [...new Set(userIds)].slice(0, max);
  const values = await mapLimit(ids, 5, (id) => effectiveLicense(client, id));
  return new Map(ids.map((id, i) => [id, values[i]]));
}

/** Users whose license differs between two snapshots. */
export function licenseChanges(before: Map<string, string | null>, after: Map<string, string | null>, label: (id: string) => string) {
  return [...after.entries()]
    .filter(([id, v]) => before.has(id) && before.get(id) !== v && v !== null && before.get(id) !== null)
    .map(([id, v]) => ({ user: label(id), from: before.get(id), to: v }));
}
