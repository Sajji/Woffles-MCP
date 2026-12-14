import type { ToolResult } from '../types.js';
import { mapLimit } from '../utils/concurrency.js';
import { isNotFound } from '../utils/collibra-client.js';
import {
  adminContext,
  compactAssignment,
  nameOwners,
  nameResources,
  permissionWarning,
  RESOURCE_SCOPES,
  roleInfo,
  type OwnerType,
  type RoleInfo,
} from '../utils/principals.js';
import {
  createAssignments,
  describeAssignment,
  guardOwnAdminRemoval,
  licenseChanges,
  licenses,
  markExisting,
  removeAssignments,
  resolveAssignments,
  type ResolvedAssignment,
} from '../utils/responsibility-ops.js';
import type { CollibraClient } from '../utils/collibra-client.js';
import { clientFor } from './_context.js';
import { appliedResult, previewResult, refusedResult, type AdminPlan } from './_admin.js';

const TOOL = 'manage_responsibilities';

export const assignmentItemSchema = {
  type: 'object',
  properties: {
    role: { type: 'string', description: 'Role name or UUID.' },
    owner: { type: 'string', description: 'User (username, email, full name) or group name, or UUID.' },
    owner_type: { type: 'string', enum: ['User', 'UserGroup'], description: 'Whether owner is a user or a group (default: try user, then group).' },
    resource_type: { type: 'string', enum: RESOURCE_SCOPES, description: 'GLOBAL for a global role; COMMUNITY, DOMAIN or ASSET for a resource role.' },
    resource: { type: 'string', description: 'Community or domain name/UUID, or asset UUID. Omit for GLOBAL.' },
  },
  required: ['role', 'owner', 'resource_type'],
};

export const manageResponsibilitiesTool = {
  name: TOOL,
  description:
    'Assign or remove responsibilities: a role given to a user or group, either globally (global roles such as "Catalog Author") ' +
    'or on a community, domain or asset (resource roles such as "Steward"). ' +
    'action="assign": assignments [{role, owner, resource_type, resource}] — existing ones are skipped. ' +
    'action="remove": the same assignments, or responsibility_ids (from find_responsibilities / get_user_access). ' +
    'Roles, owners, communities and domains are accepted by name; assets by UUID. A global role must be assigned GLOBAL and a ' +
    'resource role on a resource. The preview shows the current license type of affected users; the result reports license changes. ' +
    'Guard: removing the administration rights of the account this server uses is refused. ' +
    'Two-step safety: confirm=false (default) previews; confirm=true applies. Applied changes can be reverted with undo_write. ' +
    'For one asset with other edits at the same time, edit_asset also sets responsibilities.',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: { type: 'string', description: 'The name of the Collibra instance (as defined in config.json)' },
      action: { type: 'string', enum: ['assign', 'remove'] },
      assignments: { type: 'array', items: assignmentItemSchema, minItems: 1, maxItems: 1000 },
      responsibility_ids: {
        type: 'array',
        items: { type: 'string', format: 'uuid' },
        minItems: 1,
        maxItems: 1000,
        description: 'For remove: responsibility UUIDs.',
      },
      confirm: { type: 'boolean', description: 'When false (default), returns a preview. Set true to apply.', default: false },
    },
    required: ['instance_name', 'action'],
  },
};

/** Responsibilities by id, resolved to the same shape as planned assignments. */
async function assignmentsById(client: CollibraClient, ids: string[], plan: AdminPlan): Promise<ResolvedAssignment[]> {
  const rows = await mapLimit([...new Set(ids)], 5, async (id) => {
    try {
      return compactAssignment(await client.restCall<any>(`/rest/2.0/responsibilities/${encodeURIComponent(id)}`));
    } catch (error) {
      if (isNotFound(error)) {
        plan.skipped!.push({ responsibility: id, already: 'does not exist' });
        return null;
      }
      throw error;
    }
  });
  const found = rows.filter((r): r is NonNullable<typeof r> => !!r);
  const roleIds = [...new Set(found.map((a) => a.role.id))];
  const roles = new Map<string, RoleInfo>();
  await mapLimit(roleIds, 5, async (id) => roles.set(id, roleInfo(await client.restCall<any>(`/rest/2.0/roles/${encodeURIComponent(id)}`))));
  const [names] = await Promise.all([nameOwners(client, found), nameResources(client, found)]);
  return found.map((a) => ({
    role: roles.get(a.role.id)!,
    owner: { id: a.owner.id, type: (a.owner.type ?? 'User') as OwnerType, label: names.get(a.owner.id) ?? a.owner.id },
    resource: a.resource ?? { id: null, type: null, name: null },
    existingId: a.id,
  }));
}

export async function executeManageResponsibilities(args: any): Promise<ToolResult> {
  const { instance_name, action, confirm = false } = args;
  if (action !== 'assign' && action !== 'remove') throw new Error('action must be assign or remove.');
  const { client } = clientFor(instance_name);
  const ctx = await adminContext(client);
  const plan: AdminPlan = { changes: [], blockers: [], warnings: [], skipped: [] };
  const permission = permissionWarning(ctx);
  if (permission) plan.warnings.push(permission);

  let items: ResolvedAssignment[] = [];
  if (args.assignments?.length) {
    items = await resolveAssignments(client, args.assignments, plan);
    await markExisting(client, items);
  }
  if (action === 'remove' && args.responsibility_ids?.length) {
    items.push(...(await assignmentsById(client, args.responsibility_ids, plan)));
  }
  if (!args.assignments?.length && !(action === 'remove' && args.responsibility_ids?.length)) {
    throw new Error(action === 'assign' ? 'action "assign" needs assignments.' : 'action "remove" needs assignments or responsibility_ids.');
  }

  const targets = items.filter((a) => {
    const exists = !!a.existingId;
    if (exists === (action === 'assign')) {
      plan.skipped!.push({ ...describeAssignment(a), already: exists ? 'assigned' : 'not assigned' });
      return false;
    }
    return true;
  });
  if (action === 'remove') guardOwnAdminRemoval(ctx, targets, plan);
  plan.changes = targets.map((a) => ({ [action]: describeAssignment(a), ...(a.existingId ? { responsibilityId: a.existingId } : {}) }));

  const userIds = targets.filter((a) => a.owner.type === 'User').map((a) => a.owner.id);
  const labels = new Map(targets.map((a) => [a.owner.id, a.owner.label]));
  const before = await licenses(client, userIds);
  if (!confirm) {
    const current = [...before.entries()].map(([id, license]) => ({ user: labels.get(id), license }));
    if (targets.some((a) => a.owner.type === 'UserGroup')) {
      plan.warnings.push('Changes to group responsibilities reach every member of the group and may change their license type.');
    }
    return previewResult(TOOL, action, plan, current.length ? { currentLicenses: current } : {});
  }
  if (plan.blockers.length) return refusedResult(instance_name, plan);

  const errors: string[] = [];
  let applied: unknown[];
  let undo;
  if (action === 'assign') {
    const res = await createAssignments(client, targets, errors);
    applied = res.created.map((c) => ({ responsibilityId: c.id, ...describeAssignment(c.assignment) }));
    undo = res.undo;
  } else {
    const res = await removeAssignments(client, targets, errors);
    applied = res.removed.map((a) => ({ removed: a.existingId, ...describeAssignment(a) }));
    undo = res.undo;
  }
  const changes = licenseChanges(before, await licenses(client, userIds), (id) => labels.get(id) ?? id);
  return appliedResult(action, applied, errors, undo, changes.length ? { licenseChanges: changes } : {});
}
