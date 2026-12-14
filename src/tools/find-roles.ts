import { withEnvelope } from '../utils/tool-result.js';
import type { ToolResult } from '../types.js';
import { KNOWN_PERMISSIONS, normalizePermission } from '../utils/permissions.js';
import { grantsAdmin, resolveOwner, roleInfo } from '../utils/principals.js';
import { clientFor } from './_context.js';

const OPERATION = 'find_roles';

export const findRolesTool = {
  name: OPERATION,
  description:
    'Find Collibra roles: global roles (assigned instance-wide) and resource roles (assigned on a community, domain or asset). ' +
    'Filter by name fragment, type, a permission the role grants (e.g. "USER_ADMINISTRATION" — "which roles let someone manage users?"), ' +
    'or holder (the roles a user or group holds, directly or through groups). ' +
    'Each role reports its permission count and whether it grants administration; include_permissions=true lists the permissions. ' +
    'list_known_permissions=true returns the permission names Collibra accepts (for manage_roles). Change roles with manage_roles.',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: { type: 'string', description: 'The name of the Collibra instance (as defined in config.json)' },
      name: { type: 'string', description: 'Role name fragment (case-insensitive).' },
      type: { type: 'string', enum: ['ALL', 'GLOBAL', 'RESOURCE'], description: 'Role type (default: ALL).', default: 'ALL' },
      permission: { type: 'string', description: 'Only roles that grant this permission, e.g. "ASSET_CHANGE".' },
      holder: { type: 'string', description: 'Only roles held by this user or group (username, email, full name, group name or UUID).' },
      include_disabled: { type: 'boolean', description: 'Include disabled roles (default: false).', default: false },
      include_permissions: { type: 'boolean', description: 'List each role\'s permissions (default: false).', default: false },
      list_known_permissions: {
        type: 'boolean',
        description: 'Return only the catalogue of permission names this server knows (default: false).',
        default: false,
      },
      limit: { type: 'number', description: 'Max roles (default: 100).', default: 100 },
      offset: { type: 'number', description: 'Pagination offset (default: 0).', default: 0 },
    },
    required: ['instance_name'],
  },
  outputSchema: {
    type: 'object',
    description: 'Envelope with data.roles (id, name, global, disabled, system, permissionCount, grantsAdministration, permissions?).',
    additionalProperties: true,
  },
};

export async function executeFindRoles(args: any): Promise<ToolResult> {
  const {
    instance_name,
    name,
    type = 'ALL',
    permission,
    holder,
    include_disabled = false,
    include_permissions = false,
    list_known_permissions = false,
    limit = 100,
    offset = 0,
  } = args;

  if (list_known_permissions) {
    return withEnvelope({
      instance: instance_name,
      operation: OPERATION,
      data: {
        count: KNOWN_PERMISSIONS.length,
        permissions: KNOWN_PERMISSIONS,
        note: 'Permission names from the Core REST schema. Newer Collibra versions may accept more.',
      },
    });
  }

  const { client } = clientFor(instance_name);
  const params: Record<string, string> = { type };
  if (name) params.name = name;
  if (include_disabled) params.includeDisabled = 'true';
  let holderLabel: string | null = null;
  if (holder) {
    const owner = await resolveOwner(client, holder);
    if (!owner.ok) throw new Error(owner.error);
    params.ownerId = owner.value.id;
    params.roleInheritanceMode = 'DIRECTLY_AND_VIA_GROUPS';
    holderLabel = `${owner.value.type === 'User' ? 'user' : 'group'} ${owner.value.label}`;
  }

  let roles = (await client.restPaginate<any>('/rest/2.0/roles', params)).map(roleInfo);
  const wanted = permission ? normalizePermission(permission) : null;
  if (wanted) roles = roles.filter((r) => r.permissions.includes(wanted));
  roles.sort((a, b) => Number(b.global) - Number(a.global) || a.name.localeCompare(b.name));
  const page = roles.slice(offset, offset + limit);

  return withEnvelope({
    instance: instance_name,
    operation: OPERATION,
    data: {
      count: page.length,
      total: roles.length,
      ...(holderLabel ? { holder: holderLabel } : {}),
      ...(wanted ? { permission: wanted } : {}),
      roles: page.map((r) => ({
        id: r.id,
        name: r.name,
        type: r.global ? 'GLOBAL' : 'RESOURCE',
        ...(r.description ? { description: r.description } : {}),
        ...(r.disabled ? { disabled: true } : {}),
        ...(r.system ? { system: true } : {}),
        permissionCount: r.permissions.length,
        grantsAdministration: grantsAdmin(r),
        ...(include_permissions ? { permissions: r.permissions } : {}),
      })),
    },
    pagination: { offset, limit, ...(offset + limit < roles.length ? { nextOffset: offset + limit } : {}) },
  });
}
