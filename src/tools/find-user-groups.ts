import { withEnvelope } from '../utils/tool-result.js';
import type { ToolResult } from '../types.js';
import { mapLimit } from '../utils/concurrency.js';
import { compactUser } from '../utils/principals.js';
import { resolveUser } from '../utils/name-resolution.js';
import { clientFor } from './_context.js';

const OPERATION = 'find_user_groups';

export const findUserGroupsTool = {
  name: OPERATION,
  description:
    'Find Collibra user groups by name fragment, or the groups a user belongs to (user = username, email, full name or UUID). ' +
    'With include_members=true each group also lists its members (disabled accounts included, flagged) and its member count. ' +
    'Change groups and memberships with manage_user_groups.',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: { type: 'string', description: 'The name of the Collibra instance (as defined in config.json)' },
      name: { type: 'string', description: 'Name fragment to search for (case-insensitive).' },
      user: { type: 'string', description: 'Only groups this user belongs to (username, email, full name or UUID).' },
      include_members: { type: 'boolean', description: 'List each group\'s members and count (default: false).', default: false },
      member_limit: { type: 'number', description: 'Max members listed per group (default: 50).', default: 50 },
      include_everyone: { type: 'boolean', description: 'Include the built-in Everyone group (default: false).', default: false },
      limit: { type: 'number', description: 'Max groups (default: 50).', default: 50 },
      offset: { type: 'number', description: 'Pagination offset (default: 0).', default: 0 },
    },
    required: ['instance_name'],
  },
  outputSchema: {
    type: 'object',
    description: 'Envelope with data.groups (id, name, optional memberCount and members).',
    additionalProperties: true,
  },
};

export async function executeFindUserGroups(args: any): Promise<ToolResult> {
  const { instance_name, name, user, include_members = false, member_limit = 50, include_everyone = false, limit = 50, offset = 0 } = args;
  const { client } = clientFor(instance_name);

  const qp = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (name) qp.set('name', name);
  if (include_everyone) qp.set('includeEveryone', 'true');
  if (user) {
    const found = await resolveUser(client, user, { includeDisabled: true });
    if (!found.ok) throw new Error(found.error);
    qp.set('userId', found.value.id);
  }

  const resp = await client.restCall<any>(`/rest/2.0/userGroups?${qp.toString()}`);
  const results: any[] = resp.results ?? [];
  const groups = await mapLimit(results, 5, async (g) => {
    const row: Record<string, unknown> = { id: g.id, name: g.name, ...(g.system ? { system: true } : {}) };
    if (!include_members) return row;
    const members = await client.restCall<any>(
      `/rest/2.0/users?${new URLSearchParams({ groupId: g.id, includeDisabled: 'true', limit: String(member_limit) }).toString()}`,
    );
    return {
      ...row,
      memberCount: members.total ?? (members.results ?? []).length,
      members: (members.results ?? []).map((u: any) => {
        const c = compactUser(u);
        return { id: c.id, userName: c.userName, fullName: c.fullName, ...(u.enabled === false ? { enabled: false } : {}) };
      }),
    };
  });

  return withEnvelope({
    instance: instance_name,
    operation: OPERATION,
    data: { count: groups.length, total: resp.total ?? null, groups },
    pagination: { offset, limit, ...(results.length === limit ? { nextOffset: offset + limit } : {}) },
  });
}
