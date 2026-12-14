import type { ToolResult } from '../types.js';
import type { InverseOp } from '../utils/audit.js';
import type { CollibraClient } from '../utils/collibra-client.js';
import {
  adminContext,
  groupsOfUser,
  guardSystemGroup,
  membersOfGroup,
  permissionWarning,
  resolveGroup,
  resolveUserRecord,
  wouldLoseAdmin,
  type AdminContext,
  type GroupInfo,
} from '../utils/principals.js';
import { pickExact } from '../utils/resolve.js';
import { clientFor } from './_context.js';
import { appliedResult, attempt, previewResult, refusedResult, type AdminPlan } from './_admin.js';
import { resolveGroups } from './manage-users.js';

const TOOL = 'manage_user_groups';

export const manageUserGroupsTool = {
  name: TOOL,
  description:
    'Create and rename Collibra user groups and manage their members. ' +
    'action="create": names (groups that already exist are skipped). ' +
    'action="rename": group + new_name. ' +
    'action="add_members" / "remove_members": group + users (usernames, emails, full names or UUIDs; members already in or ' +
    'out are skipped). ' +
    'action="set_user_groups": user + groups — makes the user\'s memberships exactly that list (the preview shows what is added ' +
    'and removed). Groups are never deleted by this server. ' +
    'Guards: system groups (Everyone) are refused, and the account this server uses cannot remove itself from a group that ' +
    'gives it administration rights. ' +
    'Two-step safety: confirm=false (default) previews; confirm=true applies. Renames and membership changes can be reverted ' +
    'with undo_write. Requires the USER_ADMINISTRATION global permission.',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: { type: 'string', description: 'The name of the Collibra instance (as defined in config.json)' },
      action: { type: 'string', enum: ['create', 'rename', 'add_members', 'remove_members', 'set_user_groups'] },
      names: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 100, description: 'For create: group names.' },
      group: { type: 'string', description: 'For rename/add_members/remove_members: group name or UUID.' },
      new_name: { type: 'string', description: 'For rename: the new group name.' },
      users: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: 500,
        description: 'For add_members/remove_members: usernames, emails, full names or UUIDs.',
      },
      user: { type: 'string', description: 'For set_user_groups: username, email, full name or UUID.' },
      groups: { type: 'array', items: { type: 'string' }, description: 'For set_user_groups: every group the user should be in (empty = none).' },
      confirm: { type: 'boolean', description: 'When false (default), returns a preview. Set true to apply.', default: false },
    },
    required: ['instance_name', 'action'],
  },
};

/** Refuse removing the server's own account from groups through which it holds its last administration rights. */
export function guardOwnAdminGroups(ctx: AdminContext, userId: string, groups: GroupInfo[], plan: AdminPlan) {
  if (!ctx.userId || userId !== ctx.userId) return;
  if (wouldLoseAdmin(ctx, { ownerIds: groups.map((g) => g.id) })) {
    plan.blockers.push(
      `Removing the account this server signs in with from ${groups.map((g) => `"${g.name}"`).join(', ')} would remove its own administration rights.`,
    );
  }
}

async function resolveUsers(client: CollibraClient, refs: string[], plan: AdminPlan): Promise<any[]> {
  const out: any[] = [];
  for (const ref of [...new Set(refs)]) {
    const found = await resolveUserRecord(client, ref, { includeDisabled: true });
    if (!found.ok) plan.blockers.push(found.error);
    else if (!out.some((u) => u.id === found.value.id)) out.push(found.value);
  }
  return out;
}

async function targetGroup(client: CollibraClient, ref: string | undefined, plan: AdminPlan, verb: string): Promise<GroupInfo | null> {
  if (!ref) throw new Error('This action needs group.');
  const g = await resolveGroup(client, ref);
  if (!g.ok) throw new Error(g.error);
  const guard = guardSystemGroup(g.value, verb);
  if (guard) plan.blockers.push(guard);
  return g.value;
}

export async function executeManageUserGroups(args: any): Promise<ToolResult> {
  const { instance_name, action, confirm = false } = args;
  const { client } = clientFor(instance_name);
  const ctx = await adminContext(client);
  const plan: AdminPlan = { changes: [], blockers: [], warnings: [], skipped: [] };
  const permission = permissionWarning(ctx);
  if (permission) plan.warnings.push(permission);
  const applied: unknown[] = [];
  const errors: string[] = [];
  const undo: InverseOp[] = [];

  // ------------------------------------------------------------------ create
  if (action === 'create') {
    const names: string[] = [...new Set<string>((args.names ?? []).map((n: string) => n.trim()).filter(Boolean))];
    if (!names.length) throw new Error('action "create" needs names.');
    const toCreate: string[] = [];
    for (const name of names) {
      const resp = await client.restCall<any>(`/rest/2.0/userGroups?${new URLSearchParams({ name, limit: '100', includeEveryone: 'true' })}`);
      const hit = pickExact<any>(resp.results ?? [], name, (g) => [g.name], (g) => g.name, 'user group');
      if (hit.ok) plan.skipped!.push({ group: hit.match.name, id: hit.match.id, already: 'exists' });
      else toCreate.push(name);
    }
    plan.changes = toCreate.map((name) => ({ create: name }));
    if (!confirm) return previewResult(TOOL, action, plan, { note: 'Groups cannot be deleted through this server, so creating one cannot be undone.' });
    if (plan.blockers.length) return refusedResult(instance_name, plan);
    for (const name of toCreate) {
      const g = await attempt(name, errors, () => client.restCallWithBody<any>('/rest/2.0/userGroups', 'POST', { name }));
      if (g) applied.push({ created: g.name ?? name, id: g.id });
    }
    return appliedResult(action, applied, errors, undo, plan.skipped!.length ? { skipped: plan.skipped } : {});
  }

  // ------------------------------------------------------------------ rename
  if (action === 'rename') {
    const group = await targetGroup(client, args.group, plan, 'rename');
    const newName = (args.new_name ?? '').trim();
    if (!newName) throw new Error('action "rename" needs new_name.');
    if (newName === group!.name) plan.skipped!.push({ group: group!.name, already: 'has this name' });
    else {
      const clash = await resolveGroup(client, newName);
      if (clash.ok && clash.value.id !== group!.id) plan.blockers.push(`A group named "${clash.value.name}" already exists (${clash.value.id}).`);
      plan.changes.push({ group: group!.id, from: group!.name, to: newName });
    }
    if (!confirm) return previewResult(TOOL, action, plan);
    if (plan.blockers.length) return refusedResult(instance_name, plan);
    if (plan.changes.length) {
      await client.restCallWithBody<any>(`/rest/2.0/userGroups/${encodeURIComponent(group!.id)}`, 'PATCH', { name: newName });
      applied.push({ group: group!.id, renamed: { from: group!.name, to: newName } });
      undo.push({ method: 'PATCH', path: `/rest/2.0/userGroups/${group!.id}`, body: { name: group!.name }, description: `rename "${newName}" back to "${group!.name}"` });
    }
    return appliedResult(action, applied, errors, undo);
  }

  // ------------------------------------------------------------------ add / remove members
  if (action === 'add_members' || action === 'remove_members') {
    const adding = action === 'add_members';
    const group = (await targetGroup(client, args.group, plan, 'change the membership of'))!;
    if (!(args.users ?? []).length) throw new Error(`action "${action}" needs users.`);
    const users = await resolveUsers(client, args.users, plan);
    const members = new Set((await membersOfGroup(client, group.id)).map((u) => u.id));
    const targets = users.filter((u) => {
      const isMember = members.has(u.id);
      if (isMember === adding) plan.skipped!.push({ user: u.userName, already: adding ? 'a member' : 'not a member' });
      return isMember !== adding;
    });
    if (!adding) {
      const self = targets.find((u) => u.id === ctx.userId);
      if (self) guardOwnAdminGroups(ctx, self.id, [group], plan);
    }
    plan.changes = targets.map((u) => ({ [adding ? 'add' : 'remove']: u.userName, id: u.id }));
    if (!confirm) return previewResult(TOOL, action, plan, { group: { id: group.id, name: group.name } });
    if (plan.blockers.length) return refusedResult(instance_name, plan);
    if (targets.length) {
      const userIds = targets.map((u) => u.id);
      const path = `/rest/2.0/userGroups/${group.id}/users`;
      await client.restCallWithBody<any>(path, adding ? 'POST' : 'DELETE', { userGroupId: group.id, userIds });
      applied.push(...targets.map((u) => ({ user: u.userName, id: u.id, [adding ? 'addedTo' : 'removedFrom']: group.name })));
      undo.push({
        method: adding ? 'DELETE' : 'POST',
        path,
        body: { userGroupId: group.id, userIds },
        description: `${adding ? 'remove' : 're-add'} ${userIds.length} user(s) ${adding ? 'from' : 'to'} "${group.name}"`,
      });
    }
    return appliedResult(action, applied, errors, undo, { group: { id: group.id, name: group.name } });
  }

  // ------------------------------------------------------------------ set the groups of one user
  if (action === 'set_user_groups') {
    if (!args.user || !Array.isArray(args.groups)) throw new Error('action "set_user_groups" needs user and groups (may be empty).');
    const found = await resolveUserRecord(client, args.user, { includeDisabled: true });
    if (!found.ok) throw new Error(found.error);
    const u = found.value;
    const current = await groupsOfUser(client, u.id);
    const desired = [...(await resolveGroups(client, args.groups, plan)).values()];
    const desiredIds = new Set(desired.map((g) => g.id));
    const currentIds = new Set(current.map((g) => g.id));
    const added = desired.filter((g) => !currentIds.has(g.id));
    const removed = current.filter((g) => !desiredIds.has(g.id));
    guardOwnAdminGroups(ctx, u.id, removed, plan);
    plan.changes = [...added.map((g) => ({ add: g.name, id: g.id })), ...removed.map((g) => ({ remove: g.name, id: g.id }))];
    const subject = { id: u.id, userName: u.userName };
    if (!confirm) return previewResult(TOOL, action, plan, { user: subject, unchanged: current.filter((g) => desiredIds.has(g.id)).map((g) => g.name) });
    if (plan.blockers.length) return refusedResult(instance_name, plan);
    if (plan.changes.length) {
      const path = `/rest/2.0/users/${u.id}/userGroups`;
      await client.restCallWithBody<any>(path, 'PUT', { userGroupIds: [...desiredIds] });
      applied.push({ user: u.userName, added: added.map((g) => g.name), removed: removed.map((g) => g.name) });
      undo.push({ method: 'PUT', path, body: { userGroupIds: [...currentIds] }, description: `restore the previous groups of ${u.userName}` });
    }
    return appliedResult(action, applied, errors, undo, { user: subject });
  }

  throw new Error('action must be one of create, rename, add_members, remove_members, set_user_groups.');
}
