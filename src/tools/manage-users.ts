import type { ToolResult } from '../types.js';
import type { InverseOp } from '../utils/audit.js';
import { mapLimit } from '../utils/concurrency.js';
import {
  adminContext,
  compactUser,
  guardSystemGroup,
  permissionWarning,
  resolveGroup,
  resolveUserRecord,
  responsibilitiesOf,
  type GroupInfo,
} from '../utils/principals.js';
import { clientFor } from './_context.js';
import { appliedResult, attempt, previewResult, refusedResult, type AdminPlan } from './_admin.js';
import type { CollibraClient } from '../utils/collibra-client.js';

const TOOL = 'manage_users';

/** Tool field → [ChangeUserRequest field, User field]. */
const PROFILE_FIELDS = {
  user_name: ['username', 'userName'],
  email: ['email', 'emailAddress'],
  first_name: ['firstName', 'firstName'],
  last_name: ['lastName', 'lastName'],
  title: ['title', 'title'],
  department: ['department', 'department'],
  language: ['language', 'language'],
} as const;
type ProfileField = keyof typeof PROFILE_FIELDS;

const profileProperties = {
  user_name: { type: 'string', description: 'Username (unique; printable characters, no leading/trailing spaces).' },
  email: { type: 'string', description: 'Main email address.' },
  first_name: { type: 'string' },
  last_name: { type: 'string' },
  title: { type: 'string', description: 'Organizational title.' },
  department: { type: 'string', description: 'Organizational department.' },
  language: { type: 'string', description: 'UI language code, e.g. "en".' },
};

export const manageUsersTool = {
  name: TOOL,
  description:
    'Create, update, enable or disable Collibra user accounts. ' +
    'action="create": new_users (1-100), each with user_name, email, optional names/title/department/language and groups to join; ' +
    'existing usernames or emails are refused. New internal users have no password: they set one through Collibra\'s ' +
    'activation / password-reset email. ' +
    'action="update": user + changes (only differing fields are sent). ' +
    'action="enable" / "disable": users (list). Disabling keeps the account, its history and its responsibilities; ' +
    'use user_lifecycle action="offboard" to also hand responsibilities over. Users are never deleted by this server. ' +
    'Guards: the account this server uses cannot disable itself. ' +
    'Two-step safety: confirm=false (default) previews; confirm=true applies. Applied changes can be reverted with undo_write ' +
    '(a created user is reverted by disabling it). Requires the USER_ADMINISTRATION global permission.',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: { type: 'string', description: 'The name of the Collibra instance (as defined in config.json)' },
      action: { type: 'string', enum: ['create', 'update', 'enable', 'disable'] },
      new_users: {
        type: 'array',
        minItems: 1,
        maxItems: 100,
        description: 'For create: the users to add.',
        items: {
          type: 'object',
          properties: {
            ...profileProperties,
            groups: { type: 'array', items: { type: 'string' }, description: 'Group names or UUIDs to add the user to.' },
          },
          required: ['user_name', 'email'],
        },
      },
      user: { type: 'string', description: 'For update: username, email, full name or UUID of the user.' },
      changes: {
        type: 'object',
        description: 'For update: the profile fields to change.',
        properties: profileProperties,
        additionalProperties: false,
      },
      users: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: 200,
        description: 'For enable/disable: usernames, emails, full names or UUIDs.',
      },
      confirm: { type: 'boolean', description: 'When false (default), returns a preview. Set true to apply.', default: false },
    },
    required: ['instance_name', 'action'],
  },
};

const norm = (s: unknown) => (typeof s === 'string' ? s.trim().toLowerCase() : '');

/** An existing account (enabled or not) with exactly this username or email. */
export async function existingAccount(client: CollibraClient, value: string, field: 'USERNAME' | 'EMAIL'): Promise<any | null> {
  const qs = new URLSearchParams({ name: value, nameSearchFields: field, includeDisabled: 'true', limit: '50' });
  const resp = await client.restCall<any>(`/rest/2.0/users?${qs.toString()}`);
  const key = field === 'USERNAME' ? 'userName' : 'emailAddress';
  return (resp.results ?? []).find((u: any) => norm(u[key]) === norm(value)) ?? null;
}

/** Resolve group references once; system groups and unknown names are blockers. */
export async function resolveGroups(client: CollibraClient, refs: string[], plan: AdminPlan): Promise<Map<string, GroupInfo>> {
  const out = new Map<string, GroupInfo>();
  for (const ref of [...new Set(refs.map((r) => r.trim()).filter(Boolean))]) {
    const g = await resolveGroup(client, ref);
    if (!g.ok) {
      plan.blockers.push(g.error);
      continue;
    }
    const guard = guardSystemGroup(g.value, 'change the membership of');
    if (guard) plan.blockers.push(guard);
    else out.set(ref, g.value);
  }
  return out;
}

export async function executeManageUsers(args: any): Promise<ToolResult> {
  const { instance_name, action, confirm = false } = args;
  const { client } = clientFor(instance_name);
  const ctx = await adminContext(client);
  const plan: AdminPlan = { changes: [], blockers: [], warnings: [], skipped: [] };
  const permission = permissionWarning(ctx);
  if (permission) plan.warnings.push(permission);

  // ------------------------------------------------------------------ create
  if (action === 'create') {
    const newUsers: any[] = args.new_users ?? [];
    if (!newUsers.length) throw new Error('action "create" needs new_users.');
    const seen = new Map<string, number>();
    newUsers.forEach((u, i) => {
      for (const k of [`u:${norm(u.user_name)}`, `e:${norm(u.email)}`]) {
        if (seen.has(k)) plan.blockers.push(`new_users[${i}] repeats the ${k.startsWith('u:') ? 'username' : 'email'} of new_users[${seen.get(k)}].`);
        else seen.set(k, i);
      }
      if (u.user_name !== u.user_name.trim()) plan.blockers.push(`new_users[${i}].user_name has leading or trailing spaces.`);
    });
    const groups = await resolveGroups(client, newUsers.flatMap((u) => u.groups ?? []), plan);
    await mapLimit(newUsers, 5, async (u, i) => {
      const [byName, byEmail] = await Promise.all([existingAccount(client, u.user_name, 'USERNAME'), existingAccount(client, u.email, 'EMAIL')]);
      for (const hit of [byName, byEmail].filter(Boolean)) {
        plan.blockers.push(
          `new_users[${i}]: ${hit === byName ? `username "${u.user_name}"` : `email "${u.email}"`} already belongs to ` +
            `${hit.userName} (${hit.id}${hit.enabled === false ? ', disabled — use action "enable"' : ''}).`,
        );
      }
    });
    const bodies = newUsers.map((u) => ({
      userName: u.user_name,
      emailAddress: u.email,
      ...(u.first_name ? { firstName: u.first_name } : {}),
      ...(u.last_name ? { lastName: u.last_name } : {}),
      ...(u.title ? { title: u.title } : {}),
      ...(u.department ? { department: u.department } : {}),
      ...(u.language ? { language: u.language } : {}),
      ...((u.groups ?? []).length ? { userGroupIds: [...new Set((u.groups as string[]).map((g) => groups.get(g.trim())?.id).filter(Boolean))] } : {}),
    }));
    plan.changes = bodies.map((b, i) => ({
      create: b.userName,
      email: b.emailAddress,
      ...(newUsers[i].groups?.length ? { groups: (newUsers[i].groups as string[]).map((g) => groups.get(g.trim())?.name ?? g) } : {}),
    }));
    plan.warnings.push('New users have no password; they set one through Collibra\'s account activation / password-reset email.');
    if (!confirm) return previewResult(TOOL, action, plan);
    if (plan.blockers.length) return refusedResult(instance_name, plan);

    const created = await client.restCallWithBody<any[]>('/rest/2.0/users/bulk', 'POST', bodies);
    const users = (Array.isArray(created) ? created : []).map(compactUser);
    const undo: InverseOp[] = users.map((u: any) => ({
      method: 'PATCH',
      path: `/rest/2.0/users/${u.id}`,
      body: { enabled: false },
      description: `disable created user ${u.userName}`,
    }));
    return appliedResult(action, users, [], undo, {
      nextActions: [
        {
          tool: 'manage_responsibilities',
          args: { instance_name, action: 'assign' },
          why: 'Give the new users roles (user_lifecycle action="onboard" does create + groups + roles in one step).',
        },
      ],
    });
  }

  // ------------------------------------------------------------------ update
  if (action === 'update') {
    if (!args.user || !args.changes || !Object.keys(args.changes).length) throw new Error('action "update" needs user and changes.');
    const found = await resolveUserRecord(client, args.user, { includeDisabled: true });
    if (!found.ok) throw new Error(found.error);
    const u = found.value;
    const body: Record<string, string> = {};
    const previous: Record<string, string> = {};
    for (const [field, value] of Object.entries(args.changes as Record<ProfileField, string>)) {
      const [apiField, userField] = PROFILE_FIELDS[field as ProfileField];
      const current = u[userField] ?? '';
      if (String(value) === String(current)) {
        plan.skipped!.push({ field, unchanged: current });
        continue;
      }
      body[apiField] = value;
      previous[apiField] = current;
      plan.changes.push({ field, from: current || null, to: value });
    }
    for (const [field, kind] of [['username', 'USERNAME'], ['email', 'EMAIL']] as const) {
      if (!body[field]) continue;
      const hit = await existingAccount(client, body[field], kind);
      if (hit && hit.id !== u.id) plan.blockers.push(`${field === 'username' ? 'Username' : 'Email'} "${body[field]}" already belongs to ${hit.userName} (${hit.id}).`);
    }
    if (u.userSource && u.userSource !== 'INTERNAL') {
      plan.warnings.push(`${u.userName} comes from ${u.userSource}; the next ${u.userSource} sync may overwrite profile changes.`);
    }
    const subject = { id: u.id, userName: u.userName };
    if (!confirm) return previewResult(TOOL, action, plan, { user: subject });
    if (plan.blockers.length) return refusedResult(instance_name, plan);
    if (!plan.changes.length) return appliedResult(action, [], [], [], { user: subject, note: 'Nothing to change.' });

    const updated = await client.restCallWithBody<any>(`/rest/2.0/users/${encodeURIComponent(u.id)}`, 'PATCH', body);
    return appliedResult(action, [compactUser(updated ?? { ...u })], [], [
      { method: 'PATCH', path: `/rest/2.0/users/${u.id}`, body: previous, description: `restore the profile of ${u.userName}` },
    ]);
  }

  // ------------------------------------------------------------------ enable / disable
  if (action === 'enable' || action === 'disable') {
    const refs: string[] = args.users ?? [];
    if (!refs.length) throw new Error(`action "${action}" needs users.`);
    const enable = action === 'enable';
    const targets: any[] = [];
    for (const ref of [...new Set(refs)]) {
      const found = await resolveUserRecord(client, ref, { includeDisabled: true });
      if (!found.ok) {
        plan.blockers.push(found.error);
        continue;
      }
      const u = found.value;
      if (targets.some((t) => t.id === u.id)) continue;
      if ((u.enabled !== false) === enable) {
        plan.skipped!.push({ user: u.userName, already: enable ? 'enabled' : 'disabled' });
        continue;
      }
      if (!enable && u.id === ctx.userId) {
        plan.blockers.push(`${u.userName} is the account this server signs in with; it cannot disable itself.`);
        continue;
      }
      targets.push(u);
    }
    if (!enable) {
      await mapLimit(targets, 5, async (u) => {
        const held = (await responsibilitiesOf(client, [u.id]).catch(() => [])).length;
        if (held) {
          plan.warnings.push(
            `${u.userName} still holds ${held} responsibilit${held === 1 ? 'y' : 'ies'}; a disabled owner stays assigned. ` +
              'Use user_lifecycle action="offboard" with transfer_to to hand them over.',
          );
        }
      });
    }
    plan.changes = targets.map((u) => ({ user: u.userName, id: u.id, set: enable ? 'enabled' : 'disabled' }));
    if (!confirm) return previewResult(TOOL, action, plan);
    if (plan.blockers.length) return refusedResult(instance_name, plan);

    const applied: unknown[] = [];
    const errors: string[] = [];
    const undo: InverseOp[] = [];
    for (const u of targets) {
      const done = await attempt(u.userName, errors, () =>
        client.restCallWithBody<any>(`/rest/2.0/users/${encodeURIComponent(u.id)}`, 'PATCH', { enabled: enable }),
      );
      if (done === undefined) continue;
      applied.push({ user: u.userName, id: u.id, enabled: enable });
      undo.push({ method: 'PATCH', path: `/rest/2.0/users/${u.id}`, body: { enabled: !enable }, description: `${enable ? 'disable' : 'enable'} ${u.userName} again` });
    }
    return appliedResult(action, applied, errors, undo);
  }

  throw new Error('action must be one of create, update, enable, disable.');
}
