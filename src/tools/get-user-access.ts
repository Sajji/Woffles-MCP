import { withEnvelope, type NextAction } from '../utils/tool-result.js';
import type { ToolResult } from '../types.js';
import {
  ADMIN_PERMISSIONS,
  compactUser,
  effectiveLicense,
  groupsOfUser,
  nameOwners,
  nameResources,
  resolveUserRecord,
  responsibilitiesOf,
  roleInfo,
} from '../utils/principals.js';
import { clientFor } from './_context.js';

const OPERATION = 'get_user_access';

export const getUserAccessTool = {
  name: OPERATION,
  description:
    'Everything one Collibra user can do, in one call: profile (enabled, activated, source), group memberships, global roles ' +
    '(held directly or through a group) with the global permissions they grant, resource responsibilities (roles on ' +
    'communities, domains and assets, directly or through a group) and the license type Collibra counts for the user (e.g. CONSUMER, AUTHOR, CREATOR — depends on the pricebook). ' +
    'Accepts a username, email address, full name or UUID; disabled users are found too. ' +
    'Use it before changing someone\'s access, for access reviews, or to answer "what can X do / why can X edit this?".',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: { type: 'string', description: 'The name of the Collibra instance (as defined in config.json)' },
      user: { type: 'string', description: 'Username, email address, full name or UUID of the user.' },
      include_resource_responsibilities: {
        type: 'boolean',
        description: 'List the community/domain/asset responsibilities (default: true). Global roles are always listed.',
        default: true,
      },
      responsibility_limit: {
        type: 'number',
        description: 'Max resource responsibilities listed (default: 100). The total is always reported.',
        default: 100,
        maximum: 1000,
      },
    },
    required: ['instance_name', 'user'],
  },
  outputSchema: {
    type: 'object',
    description: 'Envelope with data.user, groups, globalRoles, globalPermissions, license and resourceResponsibilities.',
    additionalProperties: true,
  },
};

export async function executeGetUserAccess(args: any): Promise<ToolResult> {
  const { instance_name, user, include_resource_responsibilities = true, responsibility_limit = 100 } = args;
  const { client } = clientFor(instance_name);

  const found = await resolveUserRecord(client, user, { includeDisabled: true });
  if (!found.ok) throw new Error(found.error);
  const u = found.value;

  const groups = await groupsOfUser(client, u.id);
  const [assignments, globalRoles, license] = await Promise.all([
    responsibilitiesOf(client, [u.id, ...groups.map((g) => g.id)], 'ALL', { throughGroups: true }),
    client.restPaginate<any>('/rest/2.0/roles', { ownerId: u.id, type: 'GLOBAL', roleInheritanceMode: 'DIRECTLY_AND_VIA_GROUPS' }),
    effectiveLicense(client, u.id),
  ]);
  // Collibra also counts groups that /userGroups?userId omits (Everyone), so owners are named from the responsibilities.
  const groupName = new Map(groups.map((g) => [g.id, g.name]));
  const unknownOwners = assignments.filter((a) => a.owner.id !== u.id && !groupName.has(a.owner.id));
  for (const [id, name] of await nameOwners(client, unknownOwners)) groupName.set(id, name);
  const via = (ownerId: string) => (ownerId === u.id ? 'direct' : `group: ${groupName.get(ownerId) ?? ownerId}`);

  const roles = globalRoles.map(roleInfo);
  const globalAssignments = assignments.filter((a) => !a.resource);
  const globalRoleRows = roles.map((r) => ({
    id: r.id,
    name: r.name,
    via: globalAssignments.filter((a) => a.role.id === r.id).map((a) => via(a.owner.id)),
    ...(r.disabled ? { disabled: true } : {}),
  }));
  const globalPermissions = [...new Set(roles.filter((r) => !r.disabled).flatMap((r) => r.permissions))].sort();

  const resourceAssignments = assignments.filter((a) => a.resource);
  const shown = include_resource_responsibilities ? resourceAssignments.slice(0, responsibility_limit) : [];
  const unnamed = await nameResources(client, shown);
  const warnings: string[] = [];
  if (unnamed) warnings.push(`${unnamed} resource name(s) were not looked up; their ids are listed.`);
  if (license === null) warnings.push('The effective license type could not be read.');

  const nextActions: NextAction[] = [
    {
      tool: 'user_lifecycle',
      args: { instance_name, action: 'clone_access', source_user: u.userName, target_user: '<new user>' },
      why: 'Give another user the same groups and roles.',
    },
    u.enabled
      ? { tool: 'user_lifecycle', args: { instance_name, action: 'offboard', user: u.userName }, why: 'Disable the user and hand over their responsibilities.' }
      : { tool: 'manage_users', args: { instance_name, action: 'enable', users: [u.userName] }, why: 'Re-enable this disabled account.' },
  ];

  return withEnvelope({
    instance: instance_name,
    operation: OPERATION,
    data: {
      user: { ...compactUser(u), createdOn: u.createdOn ?? null, lastModifiedOn: u.lastModifiedOn ?? null },
      license,
      isAdministrator: globalPermissions.some((p) => (ADMIN_PERMISSIONS as readonly string[]).includes(p)),
      groups: groups.map((g) => ({ id: g.id, name: g.name })),
      globalRoles: globalRoleRows,
      globalPermissions,
      resourceResponsibilities: {
        total: resourceAssignments.length,
        direct: resourceAssignments.filter((a) => a.owner.id === u.id).length,
        viaGroups: resourceAssignments.filter((a) => a.owner.id !== u.id).length,
        ...(include_resource_responsibilities
          ? {
              items: shown.map((a) => ({ id: a.id, role: a.role.name, roleId: a.role.id, resource: a.resource, via: via(a.owner.id) })),
            }
          : {}),
      },
    },
    nextActions,
    warnings,
  });
}
