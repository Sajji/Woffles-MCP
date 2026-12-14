import { withEnvelope, type NextAction } from '../utils/tool-result.js';
import type { ToolResult } from '../types.js';
import { chunk, mapLimit } from '../utils/concurrency.js';
import { compactAssignment, effectiveLicense, fullNameOf, grantsAdmin, membersOfGroup, paginate, roleInfo } from '../utils/principals.js';
import { clientFor } from './_context.js';

const OPERATION = 'access_review';
const CHECKS = ['administrators', 'disabled_with_responsibilities', 'pending_activation', 'empty_groups', 'unused_roles', 'license_summary'] as const;
type Check = (typeof CHECKS)[number];

export const accessReviewTool = {
  name: OPERATION,
  description:
    'Periodic access review of a Collibra instance (read-only). Checks: ' +
    '"administrators" = every user with SYSTEM_ADMINISTRATION or USER_ADMINISTRATION through a global role, directly or via a group; ' +
    '"disabled_with_responsibilities" = disabled accounts that still own responsibilities (orphaned ownership); ' +
    '"pending_activation" = enabled accounts that were never activated; ' +
    '"empty_groups" = groups without members (and whether they still hold responsibilities); ' +
    '"unused_roles" = roles nobody holds; ' +
    '"license_summary" = counts per license type (CONSUMER, AUTHOR, CREATOR, ...) over enabled users, listing everyone above CONSUMER (one call per user, capped by max_users). ' +
    'Default: all checks. Per-user last-login dates are not available through Core REST; use get_user_usage for active/inactive counts. ' +
    'Fix findings with user_lifecycle (offboard), manage_responsibilities, manage_user_groups or manage_roles.',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: { type: 'string', description: 'The name of the Collibra instance (as defined in config.json)' },
      checks: { type: 'array', items: { type: 'string', enum: [...CHECKS] }, description: 'Which checks to run (default: all).' },
      max_users: { type: 'number', description: 'license_summary: max enabled users whose license is read (default: 300).', default: 300, minimum: 1, maximum: 5000 },
      limit: { type: 'number', description: 'Max items listed per check (default: 100). Counts are always complete.', default: 100 },
    },
    required: ['instance_name'],
  },
  outputSchema: {
    type: 'object',
    description: 'Envelope with data.summary (count per check) and data.findings (items per check).',
    additionalProperties: true,
  },
};

const label = (u: any) => ({ id: u.id, userName: u.userName, fullName: fullNameOf(u), ...(u.enabled === false ? { enabled: false } : {}) });

export async function executeAccessReview(args: any): Promise<ToolResult> {
  const { instance_name, max_users = 300, limit = 100 } = args;
  const checks = new Set<Check>(args.checks?.length ? args.checks : CHECKS);
  const { client } = clientFor(instance_name);
  const summary: Record<string, unknown> = {};
  const findings: Record<string, unknown> = {};
  const warnings: string[] = [];
  const cap = <T>(items: T[]) => items.slice(0, limit);

  const needUsers = checks.has('disabled_with_responsibilities') || checks.has('pending_activation') || checks.has('license_summary');
  const users = needUsers ? await client.restPaginate<any>('/rest/2.0/users', { includeDisabled: 'true' }) : [];
  const needRoles = checks.has('administrators') || checks.has('unused_roles');
  const roles = needRoles ? (await client.restPaginate<any>('/rest/2.0/roles', { type: 'ALL', includeDisabled: 'true' })).map(roleInfo) : [];

  if (checks.has('administrators')) {
    const adminRoles = roles.filter((r) => r.global && !r.disabled && grantsAdmin(r));
    const qs = new URLSearchParams({ type: 'GLOBAL', includeInherited: 'false' });
    for (const r of adminRoles) qs.append('roleIds', r.id);
    const held = adminRoles.length ? (await paginate<any>(client, '/rest/2.0/responsibilities', qs)).map(compactAssignment) : [];
    const roleName = new Map(adminRoles.map((r) => [r.id, r.name]));
    const admins = new Map<string, { user: any; via: Set<string> }>();
    const add = (u: any, via: string) => {
      const e = admins.get(u.id) ?? { user: u, via: new Set<string>() };
      e.via.add(via);
      admins.set(u.id, e);
    };
    const directIds = held.filter((a) => a.owner.type === 'User').map((a) => a.owner.id);
    const byId = new Map<string, any>();
    for (const ids of chunk([...new Set(directIds)], 100)) {
      const resp = await client.restCall<any>(`/rest/2.0/users?${ids.map((id) => `userId=${id}`).join('&')}&includeDisabled=true&limit=1000`);
      for (const u of resp.results ?? []) byId.set(u.id, u);
    }
    for (const a of held.filter((x) => x.owner.type === 'User')) add(byId.get(a.owner.id) ?? { id: a.owner.id }, `${roleName.get(a.role.id)} (direct)`);
    await mapLimit(held.filter((a) => a.owner.type === 'UserGroup'), 3, async (a) => {
      const g = await client.restCall<any>(`/rest/2.0/userGroups/${a.owner.id}`).catch(() => ({ name: a.owner.id }));
      for (const m of await membersOfGroup(client, a.owner.id)) add(m, `${roleName.get(a.role.id)} (group ${g.name})`);
    });
    const list = [...admins.values()].map((e) => ({ ...label(e.user), via: [...e.via] }));
    summary.administrators = list.length;
    findings.administrators = { roles: adminRoles.map((r) => r.name), users: cap(list) };
  }

  if (checks.has('disabled_with_responsibilities')) {
    const disabled = users.filter((u) => u.enabled === false);
    const counts = new Map<string, number>();
    for (const ids of chunk(disabled.map((u) => u.id), 50)) {
      const qs = new URLSearchParams({ includeInherited: 'false' });
      for (const id of ids) qs.append('ownerIds', id);
      for (const r of await paginate<any>(client, '/rest/2.0/responsibilities', qs)) counts.set(r.owner?.id, (counts.get(r.owner?.id) ?? 0) + 1);
    }
    const list = disabled.filter((u) => counts.get(u.id)).map((u) => ({ ...label(u), responsibilities: counts.get(u.id) }));
    list.sort((a, b) => b.responsibilities! - a.responsibilities!);
    summary.disabled_with_responsibilities = list.length;
    findings.disabled_with_responsibilities = cap(list);
  }

  if (checks.has('pending_activation')) {
    const list = users.filter((u) => u.enabled !== false && u.activated === false && !u.guestUser).map(label);
    summary.pending_activation = list.length;
    findings.pending_activation = cap(list);
  }

  if (checks.has('empty_groups')) {
    const groups = await client.restPaginate<any>('/rest/2.0/userGroups', {});
    const empty = (
      await mapLimit(groups, 5, async (g) => {
        const r = await client.restCall<any>(`/rest/2.0/users?${new URLSearchParams({ groupId: g.id, includeDisabled: 'true', limit: '1' })}`);
        return (r.total ?? (r.results ?? []).length) === 0 ? g : null;
      })
    ).filter(Boolean) as any[];
    const list = await mapLimit(empty, 5, async (g) => {
      const r = await client
        .restCall<any>(`/rest/2.0/responsibilities?${new URLSearchParams({ ownerIds: g.id, includeInherited: 'false', limit: '1' })}`)
        .catch(() => null);
      return { id: g.id, name: g.name, responsibilities: r?.total ?? null };
    });
    summary.empty_groups = list.length;
    findings.empty_groups = cap(list);
  }

  if (checks.has('unused_roles')) {
    const list = (
      await mapLimit(roles.filter((r) => !r.system), 5, async (r) => {
        const resp = await client.restCall<any>(`/rest/2.0/responsibilities?${new URLSearchParams({ roleIds: r.id, includeInherited: 'false', limit: '1' })}`);
        return (resp.total ?? (resp.results ?? []).length) === 0 ? { id: r.id, name: r.name, type: r.global ? 'GLOBAL' : 'RESOURCE', ...(r.disabled ? { disabled: true } : {}) } : null;
      })
    ).filter(Boolean);
    summary.unused_roles = list.length;
    findings.unused_roles = cap(list);
  }

  if (checks.has('license_summary')) {
    const enabled = users.filter((u) => u.enabled !== false && !u.guestUser);
    const scanned = enabled.slice(0, max_users);
    if (enabled.length > scanned.length) warnings.push(`license_summary read ${scanned.length} of ${enabled.length} enabled users (raise max_users for all).`);
    const values = await mapLimit(scanned, 5, (u) => effectiveLicense(client, u.id));
    const counts: Record<string, number> = {};
    values.forEach((v) => (counts[v ?? 'unknown'] = (counts[v ?? 'unknown'] ?? 0) + 1));
    const aboveConsumer = scanned.flatMap((u, i) => (values[i] && values[i] !== 'CONSUMER' ? [{ ...label(u), license: values[i] }] : []));
    summary.license_summary = { scanned: scanned.length, ...counts };
    findings.license_summary = { aboveConsumer: cap(aboveConsumer) };
  }

  const nextActions: NextAction[] = [
    { tool: 'get_user_access', args: { instance_name, user: '<user>' }, why: 'See why a listed user has their access.' },
    { tool: 'user_lifecycle', args: { instance_name, action: 'offboard', user: '<user>', transfer_to: '<new owner>' }, why: 'Hand over the responsibilities of a disabled user.' },
    { tool: 'get_user_usage', args: { instance_name, view: 'summary' }, why: 'Active / inactive user counts (Usage Analytics).' },
  ];
  return withEnvelope({ instance: instance_name, operation: OPERATION, data: { summary, findings }, nextActions, warnings });
}
