import type { ToolResult } from '../types.js';
import type { InverseOp } from '../utils/audit.js';
import { checkPermissions } from '../utils/permissions.js';
import {
  adminContext,
  grantsAdmin,
  guardSystemRole,
  permissionWarning,
  resolveRole,
  roleInfo,
  wouldLoseAdmin,
  type AdminContext,
  type RoleInfo,
} from '../utils/principals.js';
import { pickExact } from '../utils/resolve.js';
import type { CollibraClient } from '../utils/collibra-client.js';
import { clientFor } from './_context.js';
import { appliedResult, previewResult, refusedResult, type AdminPlan } from './_admin.js';

const TOOL = 'manage_roles';

export const manageRolesTool = {
  name: TOOL,
  description:
    'Create and change Collibra roles and the permissions they grant. ' +
    'action="create": name, scope (GLOBAL = assigned instance-wide, RESOURCE = assigned on communities/domains/assets), ' +
    'permissions, optional description. ' +
    'action="update": role + any of new_name, description, permissions (permissions REPLACES the whole set — prefer ' +
    'add_permissions / remove_permissions). ' +
    'action="add_permissions" / "remove_permissions": role + permissions; the rest of the set is kept. ' +
    'action="enable" / "disable": role. Roles are never deleted by this server. ' +
    'Permission names are like "ASSET_CHANGE" (find_roles list_known_permissions=true lists them). A permission change applies ' +
    'immediately to everyone holding the role and may change their license type; the preview says how many hold it. ' +
    'Guards: system roles (e.g. Sysadmin) are refused, and a change that would remove the administration rights of the ' +
    'account this server uses is refused. ' +
    'Two-step safety: confirm=false (default) previews; confirm=true applies. Changes can be reverted with undo_write ' +
    '(a created role is reverted by disabling it).',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: { type: 'string', description: 'The name of the Collibra instance (as defined in config.json)' },
      action: { type: 'string', enum: ['create', 'update', 'add_permissions', 'remove_permissions', 'enable', 'disable'] },
      role: { type: 'string', description: 'For every action but create: role name or UUID.' },
      name: { type: 'string', description: 'For create: the role name (unique).' },
      scope: { type: 'string', enum: ['GLOBAL', 'RESOURCE'], description: 'For create: global or resource role.' },
      new_name: { type: 'string', description: 'For update: the new role name.' },
      description: { type: 'string', description: 'For create/update: the role description.' },
      permissions: {
        type: 'array',
        items: { type: 'string' },
        description: 'Permission names, e.g. ["ASSET_ADD","ASSET_CHANGE"]. For create, add_permissions, remove_permissions, or update (replaces all).',
      },
      confirm: { type: 'boolean', description: 'When false (default), returns a preview. Set true to apply.', default: false },
    },
    required: ['instance_name', 'action'],
  },
};

/** How many responsibilities use the role (everyone a permission change reaches). */
async function holderCount(client: CollibraClient, roleId: string): Promise<number | null> {
  const r = await client
    .restCall<any>(`/rest/2.0/responsibilities?${new URLSearchParams({ roleIds: roleId, includeInherited: 'false', limit: '1' })}`)
    .catch(() => null);
  return typeof r?.total === 'number' ? r.total : null;
}

/** Refuse a change that leaves the server's own account without administration rights. */
function guardOwnAdmin(ctx: AdminContext, before: RoleInfo, after: { permissions: string[]; disabled: boolean }, plan: AdminPlan) {
  if (!grantsAdmin(before)) return;
  const stillAdmin = !after.disabled && grantsAdmin({ ...before, permissions: after.permissions });
  if (!stillAdmin && wouldLoseAdmin(ctx, { roleIds: [before.id] })) {
    plan.blockers.push(
      `The account this server signs in with gets its administration rights from "${before.name}"; this change would remove them.`,
    );
  }
}

export async function executeManageRoles(args: any): Promise<ToolResult> {
  const { instance_name, action, confirm = false } = args;
  const { client } = clientFor(instance_name);
  const ctx = await adminContext(client);
  const plan: AdminPlan = { changes: [], blockers: [], warnings: [], skipped: [] };
  const permission = permissionWarning(ctx);
  if (permission) plan.warnings.push(permission);
  const requested = args.permissions ? checkPermissions(args.permissions) : null;
  if (requested?.unknown.length) {
    plan.warnings.push(
      `Not in the permission list this server knows: ${requested.unknown.join(', ')}. Collibra rejects names it does not have ` +
        '(see find_roles list_known_permissions=true).',
    );
  }

  // ------------------------------------------------------------------ create
  if (action === 'create') {
    const name = (args.name ?? '').trim();
    if (!name || !args.scope) throw new Error('action "create" needs name and scope (GLOBAL or RESOURCE).');
    const resp = await client.restCall<any>(`/rest/2.0/roles?${new URLSearchParams({ name, limit: '100', includeDisabled: 'true' })}`);
    const clash = pickExact<any>(resp.results ?? [], name, (r) => [r.name], (r) => r.name, 'role');
    if (clash.ok) plan.blockers.push(`A role named "${clash.match.name}" already exists (${clash.match.id}${clash.match.disabled ? ', disabled — use action "enable"' : ''}).`);
    const body = {
      name,
      global: args.scope === 'GLOBAL',
      ...(args.description ? { description: args.description } : {}),
      permissions: requested?.permissions ?? [],
    };
    if (!body.permissions.length) plan.warnings.push('The role grants no permissions yet.');
    plan.changes.push({ create: name, scope: args.scope, permissions: body.permissions });
    if (!confirm) return previewResult(TOOL, action, plan);
    if (plan.blockers.length) return refusedResult(instance_name, plan);
    const created = roleInfo(await client.restCallWithBody<any>('/rest/2.0/roles', 'POST', body));
    return appliedResult(action, [{ created: created.name, id: created.id, scope: created.global ? 'GLOBAL' : 'RESOURCE', permissions: created.permissions }], [], [
      { method: 'PATCH', path: `/rest/2.0/roles/${created.id}`, body: { disabled: true }, description: `disable created role "${created.name}"` },
    ]);
  }

  // ------------------------------------------------------------------ change an existing role
  if (!args.role) throw new Error(`action "${action}" needs role.`);
  const found = await resolveRole(client, args.role, { includeDisabled: true });
  if (!found.ok) throw new Error(found.error);
  const role = found.value;
  const guard = guardSystemRole(role, 'change');
  if (guard) plan.blockers.push(guard);

  const body: Record<string, unknown> = {};
  const previous: Record<string, unknown> = {};
  let permissions = role.permissions;
  let disabled = role.disabled;

  if (action === 'update') {
    const newName = args.new_name?.trim();
    if (newName && newName !== role.name) {
      const resp = await client.restCall<any>(`/rest/2.0/roles?${new URLSearchParams({ name: newName, limit: '100', includeDisabled: 'true' })}`);
      const clash = pickExact<any>(resp.results ?? [], newName, (r) => [r.name], (r) => r.name, 'role');
      if (clash.ok && clash.match.id !== role.id) plan.blockers.push(`A role named "${clash.match.name}" already exists (${clash.match.id}).`);
      body.name = newName;
      previous.name = role.name;
      plan.changes.push({ field: 'name', from: role.name, to: newName });
    }
    if (args.description !== undefined && args.description !== (role.description ?? '')) {
      body.description = args.description;
      previous.description = role.description ?? '';
      plan.changes.push({ field: 'description', from: role.description, to: args.description });
    }
    if (requested) permissions = requested.permissions;
    if (!Object.keys(body).length && !requested) throw new Error('action "update" needs new_name, description or permissions.');
  } else if (action === 'add_permissions' || action === 'remove_permissions') {
    if (!requested?.permissions.length) throw new Error(`action "${action}" needs permissions.`);
    const adding = action === 'add_permissions';
    for (const p of requested.permissions) {
      if (role.permissions.includes(p) === adding) plan.skipped!.push({ permission: p, already: adding ? 'granted' : 'not granted' });
    }
    permissions = adding
      ? [...new Set([...role.permissions, ...requested.permissions])].sort()
      : role.permissions.filter((p) => !requested.permissions.includes(p));
  } else if (action === 'enable' || action === 'disable') {
    disabled = action === 'disable';
    if (disabled === role.disabled) plan.skipped!.push({ role: role.name, already: disabled ? 'disabled' : 'enabled' });
    else {
      body.disabled = disabled;
      previous.disabled = role.disabled;
      plan.changes.push({ field: 'disabled', from: role.disabled, to: disabled });
    }
  } else {
    throw new Error('action must be one of create, update, add_permissions, remove_permissions, enable, disable.');
  }

  const added = permissions.filter((p) => !role.permissions.includes(p));
  const removed = role.permissions.filter((p) => !permissions.includes(p));
  if (added.length || removed.length) {
    body.permissions = permissions;
    previous.permissions = role.permissions;
    plan.changes.push({ field: 'permissions', added, removed, resulting: permissions.length });
  }
  guardOwnAdmin(ctx, role, { permissions, disabled }, plan);
  if (plan.changes.length) {
    const holders = await holderCount(client, role.id);
    if (holders) {
      plan.warnings.push(
        `"${role.name}" is assigned ${holders} time(s); the change applies to all of them immediately` +
          (added.length ? ' and may change the license type of the users who hold it.' : '.'),
      );
    }
  }
  const subject = { id: role.id, name: role.name, scope: role.global ? 'GLOBAL' : 'RESOURCE' };
  if (!confirm) return previewResult(TOOL, action, plan, { role: subject });
  if (plan.blockers.length) return refusedResult(instance_name, plan);
  if (!plan.changes.length) return appliedResult(action, [], [], [], { role: subject, note: 'Nothing to change.' });

  const response = await client.restCallWithBody<any>(`/rest/2.0/roles/${encodeURIComponent(role.id)}`, 'PATCH', body);
  const updated = response?.id ? roleInfo(response) : { ...role, ...body, permissions, disabled };
  const undo: InverseOp[] = [{ method: 'PATCH', path: `/rest/2.0/roles/${role.id}`, body: previous, description: `restore role "${role.name}"` }];
  return appliedResult(action, [{ role: updated.name, id: role.id, disabled: updated.disabled, permissionCount: updated.permissions.length, added, removed }], [], undo);
}
