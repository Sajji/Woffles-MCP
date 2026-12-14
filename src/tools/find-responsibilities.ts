import { withEnvelope } from '../utils/tool-result.js';
import type { ToolResult } from '../types.js';
import {
  compactAssignment,
  groupsOfUser,
  nameOwners,
  nameResources,
  paginate,
  resolveOwner,
  resolveResource,
  resolveRole,
  RESOURCE_SCOPES,
  type ResourceScope,
} from '../utils/principals.js';
import { clientFor } from './_context.js';

const OPERATION = 'find_responsibilities';

export const findResponsibilitiesTool = {
  name: OPERATION,
  description:
    'Find responsibilities — who holds which role where. Filter by owner (user or group; for a user, the responsibilities of ' +
    'their groups are included and marked), role, and resource (GLOBAL, or a community/domain by name or UUID, or an asset UUID). ' +
    'Answers "what is Jane responsible for?", "who are the stewards of domain X?", "who has the Sysadmin role?". ' +
    'include_inherited (default: true when a resource is given) adds responsibilities a resource inherits from its community/domain. ' +
    'Assign or remove with manage_responsibilities.',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: { type: 'string', description: 'The name of the Collibra instance (as defined in config.json)' },
      owner: { type: 'string', description: 'User (username, email, full name) or group name, or UUID.' },
      owner_type: { type: 'string', enum: ['User', 'UserGroup'], description: 'Whether owner is a user or a group (default: try user, then group).' },
      include_group_responsibilities: {
        type: 'boolean',
        description: 'For a user owner, also the responsibilities held by their groups (default: true).',
        default: true,
      },
      role: { type: 'string', description: 'Role name or UUID.' },
      resource_type: { type: 'string', enum: RESOURCE_SCOPES, description: 'GLOBAL for global roles only; COMMUNITY, DOMAIN or ASSET with resource.' },
      resource: { type: 'string', description: 'Community or domain name/UUID, or asset UUID (needs resource_type).' },
      include_inherited: { type: 'boolean', description: 'Include responsibilities inherited from parent community/domain (default: true with a resource, else false).' },
      limit: { type: 'number', description: 'Max results (default: 100).', default: 100 },
      offset: { type: 'number', description: 'Pagination offset (default: 0).', default: 0 },
    },
    required: ['instance_name'],
  },
  outputSchema: {
    type: 'object',
    description: 'Envelope with data.responsibilities (id, role, owner, resource or null for global, inheritedFrom?).',
    additionalProperties: true,
  },
};

export async function executeFindResponsibilities(args: any): Promise<ToolResult> {
  const { instance_name, owner, owner_type, include_group_responsibilities = true, role, resource_type, resource, limit = 100, offset = 0 } = args;
  const { client } = clientFor(instance_name);

  const qs = new URLSearchParams();
  let ownerInfo: { id: string; type: string; label: string } | null = null;
  if (owner) {
    const o = await resolveOwner(client, owner, owner_type);
    if (!o.ok) throw new Error(o.error);
    ownerInfo = o.value;
    qs.append('ownerIds', o.value.id);
    if (o.value.type === 'User' && include_group_responsibilities) {
      for (const g of await groupsOfUser(client, o.value.id)) qs.append('ownerIds', g.id);
    }
  }
  if (role) {
    const r = await resolveRole(client, role, { includeDisabled: true });
    if (!r.ok) throw new Error(r.error);
    qs.set('roleIds', r.value.id);
  }
  if (resource && !resource_type) throw new Error('resource needs resource_type (COMMUNITY, DOMAIN or ASSET).');
  let target: { id: string | null } | null = null;
  if (resource_type) {
    const res = await resolveResource(client, resource_type as ResourceScope, resource);
    if (!res.ok) throw new Error(res.error);
    target = res.value;
    if (res.value.id) qs.set('resourceIds', res.value.id);
    qs.set('type', resource_type === 'GLOBAL' ? 'GLOBAL' : 'RESOURCE');
  }
  const includeInherited = args.include_inherited ?? !!target?.id;
  qs.set('includeInherited', String(includeInherited));

  // Collibra expands a user owner to their groups (Everyone included); without
  // group responsibilities the expansion is filtered out here, so this page is cut client-side.
  const directOnly = ownerInfo?.type === 'User' && !include_group_responsibilities;
  let rows: any[];
  let total: number | null;
  if (directOnly) {
    const all = (await paginate<any>(client, '/rest/2.0/responsibilities', qs)).filter((r) => r.owner?.id === ownerInfo!.id);
    total = all.length;
    rows = all.slice(offset, offset + limit);
  } else {
    qs.set('limit', String(limit));
    qs.set('offset', String(offset));
    const resp = await client.restCall<any>(`/rest/2.0/responsibilities?${qs.toString()}`);
    rows = resp.results ?? [];
    total = resp.total ?? null;
  }
  const items = rows.map(compactAssignment);
  const [names, unnamed] = await Promise.all([nameOwners(client, items), nameResources(client, items)]);

  const responsibilities = items.map((a) => ({
    id: a.id,
    role: a.role.name,
    roleId: a.role.id,
    owner: { ...a.owner, name: names.get(a.owner.id) ?? null, ...(ownerInfo && a.owner.id !== ownerInfo.id ? { viaGroup: true } : {}) },
    resource: a.resource,
    ...(target?.id && a.resource?.id && a.resource.id !== target.id ? { inheritedFrom: a.resource.type } : {}),
  }));

  return withEnvelope({
    instance: instance_name,
    operation: OPERATION,
    data: {
      count: responsibilities.length,
      total,
      ...(ownerInfo ? { owner: { id: ownerInfo.id, type: ownerInfo.type, name: ownerInfo.label } } : {}),
      responsibilities,
    },
    pagination: { offset, limit, ...(rows.length === limit && (total === null || offset + limit < total) ? { nextOffset: offset + limit } : {}) },
    warnings: unnamed ? [`${unnamed} resource name(s) were not looked up.`] : [],
  });
}
