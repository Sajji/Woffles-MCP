import type { ToolResult } from '../types.js';
import type { InverseOp } from '../utils/audit.js';
import type { CollibraClient } from '../utils/collibra-client.js';
import { mapLimit } from '../utils/concurrency.js';
import {
  adminContext,
  compactUser,
  groupsOfUser,
  nameResources,
  permissionWarning,
  resolveOwner,
  resolveUserRecord,
  responsibilitiesOf,
  roleInfo,
  type Assignment,
  type RoleInfo,
} from '../utils/principals.js';
import {
  createAssignments,
  describeAssignment,
  licenseChanges,
  licenses,
  markExisting,
  removeAssignments,
  resolveAssignments,
  type ResolvedAssignment,
} from '../utils/responsibility-ops.js';
import { clientFor } from './_context.js';
import { appliedResult, attempt, previewResult, refusedResult, type AdminPlan } from './_admin.js';
import { existingAccount, resolveGroups } from './manage-users.js';
import { guardOwnAdminGroups } from './manage-user-groups.js';

const TOOL = 'user_lifecycle';
const LISTED = 50;
const CLONE_PARTS = ['groups', 'global_roles', 'resource_responsibilities'] as const;

export const userLifecycleTool = {
  name: TOOL,
  description:
    'Joiner / mover / leaver workflows for Collibra users, each previewed as one plan and applied in a safe order. ' +
    'action="onboard": create new_user (or take an existing user), add groups, global_roles and resource responsibilities ' +
    '[{role, resource_type, resource}] in one step. ' +
    'action="clone_access": give target_user the groups, global roles and resource responsibilities that source_user holds ' +
    'directly ("same access as Jane"); what the target already has is skipped. ' +
    'action="offboard": hand the user\'s resource responsibilities to transfer_to (a user or group) — created first, so ' +
    'ownership never lapses — then remove the user\'s global roles and group memberships and disable the account. ' +
    'Without transfer_to, resource responsibilities stay on the disabled user unless remove_resource_responsibilities=true. ' +
    'Accounts are disabled, never deleted. The account this server uses cannot offboard itself. ' +
    'Two-step safety: confirm=false (default) previews; confirm=true applies. The whole applied plan can be reverted with ' +
    'undo_write (a created user is reverted by disabling it). Requires the USER_ADMINISTRATION global permission.',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: { type: 'string', description: 'The name of the Collibra instance (as defined in config.json)' },
      action: { type: 'string', enum: ['onboard', 'clone_access', 'offboard'] },
      new_user: {
        type: 'object',
        description: 'For onboard: the account to create (or give user for an existing account).',
        properties: {
          user_name: { type: 'string' },
          email: { type: 'string' },
          first_name: { type: 'string' },
          last_name: { type: 'string' },
          title: { type: 'string' },
          department: { type: 'string' },
          language: { type: 'string' },
        },
        required: ['user_name', 'email'],
      },
      user: { type: 'string', description: 'For onboard (existing account) and offboard: username, email, full name or UUID.' },
      groups: { type: 'array', items: { type: 'string' }, description: 'For onboard: group names or UUIDs to join.' },
      global_roles: { type: 'array', items: { type: 'string' }, description: 'For onboard: global role names or UUIDs.' },
      responsibilities: {
        type: 'array',
        description: 'For onboard: resource roles to give the user.',
        items: {
          type: 'object',
          properties: {
            role: { type: 'string', description: 'Resource role name or UUID.' },
            resource_type: { type: 'string', enum: ['COMMUNITY', 'DOMAIN', 'ASSET'] },
            resource: { type: 'string', description: 'Community or domain name/UUID, or asset UUID.' },
          },
          required: ['role', 'resource_type', 'resource'],
        },
      },
      source_user: { type: 'string', description: 'For clone_access: whose access to copy.' },
      target_user: { type: 'string', description: 'For clone_access: who receives it.' },
      include: {
        type: 'array',
        items: { type: 'string', enum: [...CLONE_PARTS] },
        description: 'For clone_access: what to copy (default: all three).',
      },
      transfer_to: { type: 'string', description: 'For offboard: user or group that takes over the resource responsibilities.' },
      transfer_to_type: { type: 'string', enum: ['User', 'UserGroup'], description: 'For offboard: whether transfer_to is a user or a group.' },
      remove_resource_responsibilities: {
        type: 'boolean',
        description: 'For offboard without transfer_to: also remove the resource responsibilities (default: false).',
        default: false,
      },
      remove_global_roles: { type: 'boolean', description: 'For offboard: remove the user\'s global roles (default: true).', default: true },
      remove_from_groups: { type: 'boolean', description: 'For offboard: remove the user from all groups (default: true).', default: true },
      disable: { type: 'boolean', description: 'For offboard: disable the account (default: true).', default: true },
      confirm: { type: 'boolean', description: 'When false (default), returns a preview. Set true to apply.', default: false },
    },
    required: ['instance_name', 'action'],
  },
};

const listed = <T>(items: T[]) => (items.length > LISTED ? { count: items.length, first: items.slice(0, LISTED) } : { count: items.length, items });

async function rolesById(client: CollibraClient, ids: string[]): Promise<Map<string, RoleInfo>> {
  const out = new Map<string, RoleInfo>();
  await mapLimit([...new Set(ids)], 5, async (id) => out.set(id, roleInfo(await client.restCall<any>(`/rest/2.0/roles/${encodeURIComponent(id)}`))));
  return out;
}

/** A user's direct responsibilities as planned assignments for `owner` (removal: the user's own; transfer: someone else's). */
function asResolved(items: Assignment[], roles: Map<string, RoleInfo>, owner: ResolvedAssignment['owner'], keepIds: boolean): ResolvedAssignment[] {
  return items.map((a) => ({
    role: roles.get(a.role.id)!,
    owner: { ...owner },
    resource: a.resource ?? { id: null, type: null, name: null },
    ...(keepIds ? { existingId: a.id } : {}),
  }));
}

export async function executeUserLifecycle(args: any): Promise<ToolResult> {
  const { instance_name, action, confirm = false } = args;
  const { client } = clientFor(instance_name);
  const ctx = await adminContext(client);
  const plan: AdminPlan = { changes: [], blockers: [], warnings: [], skipped: [] };
  const permission = permissionWarning(ctx);
  if (permission) plan.warnings.push(permission);
  const errors: string[] = [];
  const applied: Record<string, unknown>[] = [];

  // ================================================================== onboard
  if (action === 'onboard') {
    if (!!args.new_user === !!args.user) throw new Error('action "onboard" needs either new_user (to create) or user (existing account).');
    let subject: { id: string | null; userName: string };
    if (args.new_user) {
      const n = args.new_user;
      subject = { id: null, userName: n.user_name };
      const [byName, byEmail] = await Promise.all([existingAccount(client, n.user_name, 'USERNAME'), existingAccount(client, n.email, 'EMAIL')]);
      if (byName) plan.blockers.push(`Username "${n.user_name}" already belongs to ${byName.userName} (${byName.id}); onboard it with user instead.`);
      if (byEmail && byEmail !== byName) plan.blockers.push(`Email "${n.email}" already belongs to ${byEmail.userName} (${byEmail.id}).`);
      plan.warnings.push('The new user has no password; they set one through Collibra\'s account activation / password-reset email.');
    } else {
      const found = await resolveUserRecord(client, args.user, { includeDisabled: true });
      if (!found.ok) throw new Error(found.error);
      subject = { id: found.value.id, userName: found.value.userName };
      if (found.value.enabled === false) plan.warnings.push(`${found.value.userName} is disabled; enable it with manage_users to let them sign in.`);
    }

    const wantedGroups = [...(await resolveGroups(client, args.groups ?? [], plan)).values()];
    const current = subject.id ? new Set((await groupsOfUser(client, subject.id)).map((g) => g.id)) : new Set<string>();
    const groupsToAdd = wantedGroups.filter((g, i, all) => !current.has(g.id) && all.findIndex((x) => x.id === g.id) === i);
    for (const g of wantedGroups.filter((g) => current.has(g.id))) plan.skipped!.push({ group: g.name, already: 'a member' });

    const specs = [
      ...(args.global_roles ?? []).map((role: string) => ({ role, resource_type: 'GLOBAL' as const })),
      ...(args.responsibilities ?? []),
    ];
    const owner = { id: subject.id ?? 'new-user', type: 'User' as const, label: subject.userName };
    let items = await resolveAssignments(client, specs, plan, owner);
    if (subject.id) {
      await markExisting(client, items);
      for (const a of items.filter((x) => x.existingId)) plan.skipped!.push({ ...describeAssignment(a), already: 'assigned' });
      items = items.filter((a) => !a.existingId);
    }

    plan.changes = [
      ...(args.new_user ? [{ createUser: subject.userName, email: args.new_user.email }] : []),
      ...groupsToAdd.map((g) => ({ addToGroup: g.name })),
      ...items.map((a) => ({ assign: describeAssignment(a) })),
    ];
    const before = subject.id ? await licenses(client, [subject.id]) : new Map();
    if (!confirm) {
      return previewResult(TOOL, action, plan, {
        user: subject,
        ...(subject.id ? { currentLicense: before.get(subject.id) ?? null } : {}),
      });
    }
    if (plan.blockers.length) return refusedResult(instance_name, plan);

    const tail: InverseOp[] = [];
    if (args.new_user) {
      const n = args.new_user;
      const created = await client.restCallWithBody<any>('/rest/2.0/users', 'POST', {
        userName: n.user_name,
        emailAddress: n.email,
        ...(n.first_name ? { firstName: n.first_name } : {}),
        ...(n.last_name ? { lastName: n.last_name } : {}),
        ...(n.title ? { title: n.title } : {}),
        ...(n.department ? { department: n.department } : {}),
        ...(n.language ? { language: n.language } : {}),
        ...(groupsToAdd.length ? { userGroupIds: groupsToAdd.map((g) => g.id) } : {}),
      });
      subject.id = created.id;
      applied.push({ createdUser: compactUser(created), groups: groupsToAdd.map((g) => g.name) });
      tail.push({ method: 'PATCH', path: `/rest/2.0/users/${created.id}`, body: { enabled: false }, description: `disable created user ${n.user_name}` });
    } else if (groupsToAdd.length) {
      const body = { userId: subject.id, userGroupIds: groupsToAdd.map((g) => g.id) };
      const path = `/rest/2.0/users/${subject.id}/userGroups`;
      const done = await attempt('add to groups', errors, () => client.restCallWithBody<any>(path, 'POST', body));
      if (done !== undefined) {
        applied.push({ addedToGroups: groupsToAdd.map((g) => g.name) });
        tail.push({ method: 'DELETE', path, body, description: `remove ${subject.userName} from the groups onboarding added` });
      }
    }
    for (const a of items) a.owner.id = subject.id!;
    const { created, undo } = await createAssignments(client, items, errors);
    applied.push(...created.map((c) => ({ responsibilityId: c.id, ...describeAssignment(c.assignment) })));
    const after = await licenses(client, [subject.id!]);
    return appliedResult(action, applied, errors, [...undo, ...tail], {
      user: { id: subject.id, userName: subject.userName },
      license: after.get(subject.id!) ?? null,
      ...(licenseChanges(before, after, () => subject.userName).length ? { licenseChanges: licenseChanges(before, after, () => subject.userName) } : {}),
    });
  }

  // ================================================================== clone_access
  if (action === 'clone_access') {
    if (!args.source_user || !args.target_user) throw new Error('action "clone_access" needs source_user and target_user.');
    const [src, tgt] = await Promise.all([
      resolveUserRecord(client, args.source_user, { includeDisabled: true }),
      resolveUserRecord(client, args.target_user, { includeDisabled: true }),
    ]);
    if (!src.ok) throw new Error(src.error);
    if (!tgt.ok) throw new Error(tgt.error);
    const source = src.value;
    const target = tgt.value;
    if (source.id === target.id) plan.blockers.push('source_user and target_user are the same account.');
    if (target.enabled === false) plan.warnings.push(`${target.userName} is disabled; the access applies once the account is enabled.`);
    const include = new Set<string>(args.include?.length ? args.include : CLONE_PARTS);

    let groupsToAdd: { id: string; name: string }[] = [];
    if (include.has('groups')) {
      const [sg, tg] = await Promise.all([groupsOfUser(client, source.id), groupsOfUser(client, target.id)]);
      const have = new Set(tg.map((g) => g.id));
      groupsToAdd = sg.filter((g) => !g.system && !have.has(g.id));
      for (const g of sg.filter((g) => have.has(g.id))) plan.skipped!.push({ group: g.name, already: 'a member' });
    }

    let items: ResolvedAssignment[] = [];
    const parts = [include.has('global_roles') && 'GLOBAL', include.has('resource_responsibilities') && 'RESOURCE'].filter(Boolean) as string[];
    if (parts.length) {
      const direct = await responsibilitiesOf(client, [source.id], parts.length === 2 ? 'ALL' : (parts[0] as 'GLOBAL' | 'RESOURCE'));
      const roles = await rolesById(client, direct.map((a) => a.role.id));
      items = asResolved(direct, roles, { id: target.id, type: 'User', label: target.userName }, false).filter((a) => {
        if (a.role.disabled) plan.warnings.push(`Skipped "${a.role.name}": the role is disabled.`);
        return !a.role.disabled;
      });
      await nameResources(client, items);
      await markExisting(client, items);
      for (const a of items.filter((x) => x.existingId)) plan.skipped!.push({ ...describeAssignment(a), already: 'assigned' });
      items = items.filter((a) => !a.existingId);
    }
    plan.warnings.splice(0, plan.warnings.length, ...new Set(plan.warnings));
    plan.changes = [...groupsToAdd.map((g) => ({ addToGroup: g.name })), ...items.map((a) => ({ assign: describeAssignment(a) }))];
    const before = await licenses(client, [target.id]);
    const subject = { source: source.userName, target: target.userName };
    if (!confirm) {
      return previewResult(TOOL, action, plan, {
        ...subject,
        currentLicense: before.get(target.id) ?? null,
        note: 'Only what source_user holds directly is copied; responsibilities that come through groups arrive with the groups.',
      });
    }
    if (plan.blockers.length) return refusedResult(instance_name, plan);

    const tail: InverseOp[] = [];
    if (groupsToAdd.length) {
      const body = { userId: target.id, userGroupIds: groupsToAdd.map((g) => g.id) };
      const path = `/rest/2.0/users/${target.id}/userGroups`;
      const done = await attempt('add to groups', errors, () => client.restCallWithBody<any>(path, 'POST', body));
      if (done !== undefined) {
        applied.push({ addedToGroups: groupsToAdd.map((g) => g.name) });
        tail.push({ method: 'DELETE', path, body, description: `remove ${target.userName} from the cloned groups` });
      }
    }
    const { created, undo } = await createAssignments(client, items, errors);
    applied.push(...created.map((c) => ({ responsibilityId: c.id, ...describeAssignment(c.assignment) })));
    const after = await licenses(client, [target.id]);
    const changes = licenseChanges(before, after, () => target.userName);
    return appliedResult(action, applied, errors, [...undo, ...tail], { ...subject, ...(changes.length ? { licenseChanges: changes } : {}) });
  }

  // ================================================================== offboard
  if (action === 'offboard') {
    if (!args.user) throw new Error('action "offboard" needs user.');
    const { remove_resource_responsibilities = false, remove_global_roles = true, remove_from_groups = true, disable = true } = args;
    const found = await resolveUserRecord(client, args.user, { includeDisabled: true });
    if (!found.ok) throw new Error(found.error);
    const u = found.value;
    if (u.id === ctx.userId) plan.blockers.push(`${u.userName} is the account this server signs in with; it cannot offboard itself.`);

    let heir: ResolvedAssignment['owner'] | null = null;
    if (args.transfer_to) {
      const t = await resolveOwner(client, args.transfer_to, args.transfer_to_type);
      if (!t.ok) throw new Error(t.error);
      heir = t.value;
      if (heir.id === u.id) plan.blockers.push('transfer_to is the user being offboarded.');
      if (heir.type === 'User') {
        const rec = await client.restCall<any>(`/rest/2.0/users/${encodeURIComponent(heir.id)}`);
        if (rec.enabled === false) plan.blockers.push(`transfer_to ${rec.userName} is disabled.`);
      }
    }

    const direct = await responsibilitiesOf(client, [u.id]);
    const roles = await rolesById(client, direct.map((a) => a.role.id));
    const self = { id: u.id, type: 'User' as const, label: u.userName };
    const globals = asResolved(direct.filter((a) => !a.resource), roles, self, true);
    const resources = asResolved(direct.filter((a) => a.resource), roles, self, true);
    await nameResources(client, resources);

    let transfers: ResolvedAssignment[] = [];
    if (heir) {
      transfers = resources.map((a) => ({ ...a, owner: { ...heir! }, existingId: undefined }));
      await markExisting(client, transfers);
      for (const a of transfers.filter((x) => x.existingId)) plan.skipped!.push({ ...describeAssignment(a), already: 'held by transfer_to' });
      transfers = transfers.filter((a) => !a.existingId);
    }
    const removeResources = heir || remove_resource_responsibilities ? resources : [];
    const removeGlobals = remove_global_roles ? globals : [];
    if (!removeResources.length && resources.length) {
      plan.warnings.push(
        `${resources.length} resource responsibilit${resources.length === 1 ? 'y stays' : 'ies stay'} assigned to ${u.userName}. ` +
          'Pass transfer_to to hand them over, or remove_resource_responsibilities=true to remove them.',
      );
    }
    const groups = remove_from_groups ? await groupsOfUser(client, u.id) : [];
    guardOwnAdminGroups(ctx, u.id, groups, plan);
    const disabling = disable && u.enabled !== false;
    if (disable && !disabling) plan.skipped!.push({ user: u.userName, already: 'disabled' });

    plan.changes = [
      ...(transfers.length ? [{ transferTo: heir!.label, responsibilities: listed(transfers.map(describeAssignment)) }] : []),
      ...(removeResources.length ? [{ removeResourceResponsibilities: listed(removeResources.map(describeAssignment)) }] : []),
      ...(removeGlobals.length ? [{ removeGlobalRoles: removeGlobals.map((a) => a.role.name) }] : []),
      ...(groups.length ? [{ removeFromGroups: groups.map((g) => g.name) }] : []),
      ...(disabling ? [{ disable: u.userName }] : []),
    ];
    const subject = { user: { id: u.id, userName: u.userName } };
    if (!confirm) return previewResult(TOOL, action, plan, subject);
    if (plan.blockers.length) return refusedResult(instance_name, plan);

    // Order: hand over first, so no resource is left without its owner if a later step fails.
    const transferred = await createAssignments(client, transfers, errors);
    if (transferred.created.length) applied.push({ transferredTo: heir!.label, count: transferred.created.length });
    const transferFailed = errors.length > 0;
    if (transferFailed && removeResources.length) {
      errors.push(`The ${removeResources.length} resource responsibilities of ${u.userName} were NOT removed because the hand-over failed.`);
    }
    const removal = await removeAssignments(client, [...(transferFailed ? [] : removeResources), ...removeGlobals], errors);
    if (removal.removed.length) applied.push({ removedResponsibilities: removal.removed.length });

    const tail: InverseOp[] = [];
    if (groups.length) {
      const path = `/rest/2.0/users/${u.id}/userGroups`;
      const done = await attempt('remove from groups', errors, () => client.restCallWithBody<any>(path, 'PUT', { userGroupIds: [] }));
      if (done !== undefined) {
        applied.push({ removedFromGroups: groups.map((g) => g.name) });
        tail.push({ method: 'PUT', path, body: { userGroupIds: groups.map((g) => g.id) }, description: `restore the groups of ${u.userName}` });
      }
    }
    const head: InverseOp[] = [];
    if (disabling) {
      const done = await attempt('disable', errors, () => client.restCallWithBody<any>(`/rest/2.0/users/${u.id}`, 'PATCH', { enabled: false }));
      if (done !== undefined) {
        applied.push({ disabled: u.userName });
        head.push({ method: 'PATCH', path: `/rest/2.0/users/${u.id}`, body: { enabled: true }, description: `enable ${u.userName} again` });
      }
    }
    // Undo runs in this order: enable, restore groups, re-assign removed, remove transferred.
    return appliedResult(action, applied, errors, [...head, ...tail, ...removal.undo, ...transferred.undo], subject);
  }

  throw new Error('action must be one of onboard, clone_access, offboard.');
}
