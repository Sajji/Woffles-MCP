/**
 * User administration tools against a stateful in-process Collibra mock:
 * guards, the requests each apply sends (and their order), and undo_write
 * replaying the recorded inverse calls. Never touches a real instance.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { withPreviewToken } from './helpers/preview.js';

const uid = (kind: string, n: number) => `${kind.padEnd(8, '0')}-0000-0000-0000-${String(n).padStart(12, '0')}`;
const U = { svc: uid('a1', 1), jane: uid('a1', 2), bob: uid('a1', 3), alice: uid('a1', 4), old: uid('a1', 5) };
const G = { everyone: uid('b1', 1), admins: uid('b1', 2), stewards: uid('b1', 3) };
const R = { sysadmin: uid('c1', 1), userAdmin: uid('c1', 2), author: uid('c1', 3), steward: uid('c1', 4) };
const DOMAIN = uid('d1', 1);
const COMMUNITY = uid('e1', 1);

type User = { id: string; userName: string; firstName: string; lastName: string; emailAddress: string; enabled: boolean; activated: boolean };
type Resp = { id: string; role: string; owner: string; ownerType: 'User' | 'UserGroup'; resource: { id: string; type: string } | null };

function initialState() {
  const user = (id: string, userName: string, first: string, last: string, enabled = true): User => ({
    id, userName, firstName: first, lastName: last, emailAddress: `${userName}@example.gov`, enabled, activated: true,
  });
  return {
    users: [
      user(U.svc, 'svc', 'Service', 'Account'),
      user(U.jane, 'jane', 'Jane', 'Smith'),
      user(U.bob, 'bob', 'Bob', 'Jones'),
      user(U.alice, 'alice', 'Alice', 'Admin'),
      user(U.old, 'old', 'Old', 'Timer', false),
    ],
    groups: [
      { id: G.everyone, name: 'Everyone', system: true },
      { id: G.admins, name: 'Admins', system: false },
      { id: G.stewards, name: 'Stewards', system: false },
    ],
    members: { [G.admins]: [U.alice], [G.stewards]: [U.jane, U.bob] } as Record<string, string[]>,
    roles: [
      { id: R.sysadmin, name: 'Sysadmin', global: true, system: true, disabled: false, permissionList: ['SYSTEM_ADMINISTRATION', 'USER_ADMINISTRATION'] },
      { id: R.userAdmin, name: 'User Admins', global: true, system: false, disabled: false, permissionList: ['USER_ADMINISTRATION'] },
      { id: R.author, name: 'Catalog Author', global: true, system: false, disabled: false, permissionList: ['ASSET_ADD'] },
      { id: R.steward, name: 'Steward', global: false, system: false, disabled: false, permissionList: ['ASSET_CHANGE'] },
    ] as any[],
    resps: [
      { id: uid('f1', 1), role: R.steward, owner: U.jane, ownerType: 'User', resource: { id: DOMAIN, type: 'Domain' } },
      { id: uid('f1', 2), role: R.author, owner: U.jane, ownerType: 'User', resource: null },
      { id: uid('f1', 3), role: R.userAdmin, owner: U.svc, ownerType: 'User', resource: null },
      { id: uid('f1', 4), role: R.sysadmin, owner: G.admins, ownerType: 'UserGroup', resource: null },
      { id: uid('f1', 5), role: R.steward, owner: U.old, ownerType: 'User', resource: { id: COMMUNITY, type: 'Community' } },
      { id: uid('f1', 6), role: R.steward, owner: G.stewards, ownerType: 'UserGroup', resource: { id: DOMAIN, type: 'Domain' } },
      { id: uid('f1', 7), role: R.author, owner: G.everyone, ownerType: 'UserGroup', resource: null },
    ] as Resp[],
    seq: 100,
  };
}

let state = initialState();
let failBulkPost = false;
const requests: { method: string; path: string; query: URLSearchParams; body: any }[] = [];
let server: Server;
let dir: string;
let registry: typeof import('../src/tools/index.js');

const groupsOf = (userId: string) => Object.entries(state.members).filter(([, m]) => m.includes(userId)).map(([g]) => g);
const isUser = (id: string) => state.users.some((u) => u.id === id);
/** Like Collibra: a user in ownerIds / ownerId also matches what their groups and Everyone hold. */
const expandOwner = (id: string) => (isUser(id) ? [id, ...groupsOf(id), G.everyone] : [id]);
const respJson = (r: Resp) => ({
  id: r.id,
  role: { id: r.role, name: state.roles.find((x) => x.id === r.role)?.name },
  owner: { id: r.owner, resourceType: r.ownerType },
  baseResource: r.resource ? { id: r.resource.id, resourceType: r.resource.type } : undefined,
});
const nextId = (kind: string) => uid(kind, ++state.seq);

function handle(method: string, p: string, q: URLSearchParams, body: any): [unknown, number?] {
  const page = (all: any[]) => {
    const offset = Number(q.get('offset') ?? 0);
    const limit = Number(q.get('limit') ?? 1000) || 1000;
    return [{ results: all.slice(offset, offset + limit), total: all.length }];
  };
  const has = (s: unknown, needle: string | null) => !needle || String(s ?? '').toLowerCase().includes(needle.toLowerCase());
  let m: RegExpMatchArray | null;

  if (p === '/rest/2.0/users/current') return [state.users.find((u) => u.id === U.svc)];
  if (p === '/rest/2.0/users/current/globalPermissions') return [{ globalPermissions: ['USER_ADMINISTRATION'] }];
  if (p === '/rest/2.0/users' && method === 'GET') {
    let list = state.users.filter((u) => q.get('includeDisabled') === 'true' || u.enabled);
    const ids = q.getAll('userId');
    if (ids.length) list = list.filter((u) => ids.includes(u.id));
    if (q.get('groupId')) list = list.filter((u) => (state.members[q.get('groupId')!] ?? []).includes(u.id));
    const fields = q.getAll('nameSearchFields');
    const name = q.get('name');
    if (name) {
      const values = (u: User) =>
        (fields.length ? fields : ['USERNAME', 'FIRSTNAME', 'LASTNAME']).map(
          (f) => ({ USERNAME: u.userName, FIRSTNAME: u.firstName, LASTNAME: u.lastName, EMAIL: u.emailAddress })[f],
        );
      list = list.filter((u) => values(u).some((v) => has(v, name)));
    }
    return page(list);
  }
  if ((p === '/rest/2.0/users/bulk' || p === '/rest/2.0/users') && method === 'POST') {
    const created = (Array.isArray(body) ? body : [body]).map((b: any) => {
      const u: User = { id: nextId('a1'), userName: b.userName, firstName: b.firstName ?? '', lastName: b.lastName ?? '', emailAddress: b.emailAddress, enabled: true, activated: false };
      state.users.push(u);
      for (const g of b.userGroupIds ?? []) (state.members[g] ??= []).push(u.id);
      return u;
    });
    return [Array.isArray(body) ? created : created[0], 201];
  }
  if ((m = p.match(/^\/rest\/2\.0\/users\/([^/]+)\/effectiveLicenseType$/))) {
    const id = m[1];
    return [state.resps.some((r) => r.owner === id || groupsOf(id).includes(r.owner)) ? 'AUTHOR' : 'CONSUMER'];
  }
  if ((m = p.match(/^\/rest\/2\.0\/users\/([^/]+)\/userGroups$/))) {
    const id = m[1];
    if (method === 'PUT') {
      for (const g of Object.keys(state.members)) state.members[g] = state.members[g].filter((x) => x !== id);
      for (const g of body.userGroupIds) (state.members[g] ??= []).push(id);
    } else if (method === 'POST') {
      for (const g of body.userGroupIds) if (!(state.members[g] ??= []).includes(id)) state.members[g].push(id);
    } else if (method === 'DELETE') {
      for (const g of body.userGroupIds) state.members[g] = (state.members[g] ?? []).filter((x) => x !== id);
    }
    return [{}];
  }
  if ((m = p.match(/^\/rest\/2\.0\/users\/([^/]+)$/))) {
    const u = state.users.find((x) => x.id === m![1]);
    if (!u) return [{ message: 'not found' }, 404];
    if (method === 'PATCH') {
      if (body.enabled !== undefined) u.enabled = body.enabled;
      if (body.username) u.userName = body.username;
      if (body.email) u.emailAddress = body.email;
      if (body.firstName !== undefined) u.firstName = body.firstName;
      if (body.lastName !== undefined) u.lastName = body.lastName;
    }
    return [u];
  }

  if (p === '/rest/2.0/userGroups' && method === 'GET') {
    let list = state.groups.filter((g) => q.get('includeEveryone') === 'true' || g.id !== G.everyone);
    if (q.get('userId')) list = list.filter((g) => groupsOf(q.get('userId')!).includes(g.id));
    list = list.filter((g) => has(g.name, q.get('name')));
    return page(list);
  }
  if (p === '/rest/2.0/userGroups' && method === 'POST') {
    const g = { id: nextId('b1'), name: body.name, system: false };
    state.groups.push(g);
    return [g, 201];
  }
  if ((m = p.match(/^\/rest\/2\.0\/userGroups\/([^/]+)\/users$/))) {
    const g = m[1];
    const cur = (state.members[g] ??= []);
    state.members[g] = method === 'POST' ? [...new Set([...cur, ...body.userIds])] : cur.filter((x) => !body.userIds.includes(x));
    return [{}];
  }
  if ((m = p.match(/^\/rest\/2\.0\/userGroups\/([^/]+)$/))) {
    const g = state.groups.find((x) => x.id === m![1]);
    if (!g) return [{ message: 'not found' }, 404];
    if (method === 'PATCH') g.name = body.name;
    return [g];
  }

  if (p === '/rest/2.0/roles' && method === 'GET') {
    let list = state.roles.filter((r) => q.get('includeDisabled') === 'true' || !r.disabled);
    if (q.get('type') === 'GLOBAL') list = list.filter((r) => r.global);
    if (q.get('type') === 'RESOURCE') list = list.filter((r) => !r.global);
    const owner = q.get('ownerId');
    if (owner) {
      const owners = q.get('roleInheritanceMode') === 'DIRECTLY' ? [owner] : expandOwner(owner);
      const held = new Set(state.resps.filter((r) => owners.includes(r.owner)).map((r) => r.role));
      list = list.filter((r) => held.has(r.id));
    }
    return page(list.filter((r) => has(r.name, q.get('name'))));
  }
  if (p === '/rest/2.0/roles' && method === 'POST') {
    const r = { id: nextId('c1'), name: body.name, global: body.global, system: false, disabled: false, permissionList: body.permissions };
    state.roles.push(r);
    return [r, 201];
  }
  if ((m = p.match(/^\/rest\/2\.0\/roles\/([^/]+)$/))) {
    const r = state.roles.find((x) => x.id === m![1]);
    if (!r) return [{ message: 'not found' }, 404];
    if (method === 'PATCH') {
      if (body.permissions) r.permissionList = body.permissions;
      if (body.disabled !== undefined) r.disabled = body.disabled;
      if (body.name) r.name = body.name;
    }
    return [r];
  }

  if (p === '/rest/2.0/responsibilities' && method === 'GET') {
    let list = state.resps;
    const owners = q.getAll('ownerIds').flatMap(expandOwner);
    const roles = q.getAll('roleIds');
    const resources = q.getAll('resourceIds');
    if (owners.length) list = list.filter((r) => owners.includes(r.owner));
    if (roles.length) list = list.filter((r) => roles.includes(r.role));
    if (resources.length) list = list.filter((r) => r.resource && resources.includes(r.resource.id));
    if (q.get('type') === 'GLOBAL') list = list.filter((r) => !r.resource);
    if (q.get('type') === 'RESOURCE') list = list.filter((r) => r.resource);
    const [res] = page(list) as [any];
    return [{ ...res, results: res.results.map(respJson) }];
  }
  if (p === '/rest/2.0/responsibilities/bulk' && method === 'POST') {
    if (failBulkPost) return [{ message: 'boom' }, 500];
    const created = body.map((b: any) => {
      const r: Resp = {
        id: nextId('f1'),
        role: b.roleId,
        owner: b.ownerId,
        ownerType: state.users.some((u) => u.id === b.ownerId) ? 'User' : 'UserGroup',
        resource: b.resourceId ? { id: b.resourceId, type: b.resourceDiscriminator } : null,
      };
      state.resps.push(r);
      return respJson(r);
    });
    return [created, 201];
  }
  if (p === '/rest/2.0/responsibilities/bulk' && method === 'DELETE') {
    state.resps = state.resps.filter((r) => !body.includes(r.id));
    return [{}];
  }
  if ((m = p.match(/^\/rest\/2\.0\/responsibilities\/([^/]+)$/))) {
    const r = state.resps.find((x) => x.id === m![1]);
    return r ? [respJson(r)] : [{ message: 'not found' }, 404];
  }

  if (p === `/rest/2.0/domains/${DOMAIN}`) return [{ id: DOMAIN, name: 'Finance Glossary' }];
  if (p === '/rest/2.0/domains') return page(has('Finance Glossary', q.get('name')) ? [{ id: DOMAIN, name: 'Finance Glossary' }] : []);
  if (p === `/rest/2.0/communities/${COMMUNITY}`) return [{ id: COMMUNITY, name: 'Finance' }];
  return [{ message: `unmocked ${method} ${p}` }, 404];
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = new URL(req.url!, 'http://x');
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method!, path: url.pathname, query: url.searchParams, body });
      const [payload, status = 200] = handle(req.method!, url.pathname, url.searchParams, body);
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  dir = mkdtempSync(join(tmpdir(), 'woffles-users-'));
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({
      readOnly: false,
      audit: { enabled: true },
      instances: [{ name: 'Mock', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, username: 'svc', password: 'p' }],
    }),
  );
  process.env.COLLIBRA_CONFIG_PATH = join(dir, 'config.json');
  process.env.COLLIBRA_MCP_CACHE_DIR = dir;
  registry = await import('../src/tools/index.js');
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  state = initialState();
  failBulkPost = false;
  requests.length = 0;
});

const call = async (name: string, args: object) =>
  (await registry.executeTool(name, withPreviewToken(registry, name, { instance_name: 'Mock', ...args }))).structured as any;
const apply = (name: string, args: object) => call(name, { ...args, confirm: true });
const writes = () => requests.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.path}`);
const user = (name: string) => state.users.find((u) => u.userName === name)!;
const undo = async (seq: number) => {
  const preview = await call('undo_write', { seq });
  expect(preview.actions.every((a: any) => a.action === 'rest_call')).toBe(true);
  return call('undo_write', { seq, confirm: true });
};

describe('read tools', () => {
  it('get_user_access combines groups, global roles, resource responsibilities and license', async () => {
    const res = await call('get_user_access', { user: 'Jane Smith' });
    expect(res.data.user.userName).toBe('jane');
    expect(res.data.groups.map((g: any) => g.name)).toEqual(['Stewards']);
    expect(res.data.globalRoles).toEqual([{ id: R.author, name: 'Catalog Author', via: ['direct', 'group: Everyone'] }]);
    expect(res.data.globalPermissions).toEqual(['ASSET_ADD']);
    expect(res.data.license).toBe('AUTHOR');
    expect(res.data.resourceResponsibilities).toMatchObject({ total: 2, direct: 1, viaGroups: 1 });
    expect(res.data.resourceResponsibilities.items.map((i: any) => i.via).sort()).toEqual(['direct', 'group: Stewards']);
    expect(res.data.resourceResponsibilities.items[0].resource.name).toBe('Finance Glossary');
  });

  it('find_roles filters by a granted permission', async () => {
    const res = await call('find_roles', { permission: 'user administration' });
    expect(res.data.roles.map((r: any) => r.name)).toEqual(['Sysadmin', 'User Admins']);
    expect(res.data.roles.every((r: any) => r.grantsAdministration)).toBe(true);
  });

  it('find_responsibilities includes what a user holds through groups, marked', async () => {
    const res = await call('find_responsibilities', { owner: 'jane' });
    expect(res.data.count).toBe(4);
    expect(res.data.responsibilities.find((r: any) => r.owner.id === G.stewards).owner).toMatchObject({ viaGroup: true, name: 'Stewards' });
    expect(res.data.responsibilities.find((r: any) => r.owner.id === G.everyone).owner).toMatchObject({ viaGroup: true, name: 'Everyone' });

    const own = await call('find_responsibilities', { owner: 'jane', include_group_responsibilities: false });
    expect(own.data.responsibilities.map((r: any) => r.owner.id)).toEqual([U.jane, U.jane]);
    expect(own.data.total).toBe(2);
  });
});

describe('manage_users', () => {
  it('refuses an existing username and creates new users with their groups, undone by disabling', async () => {
    const blocked = await call('manage_users', { action: 'create', new_users: [{ user_name: 'BOB', email: 'x@example.gov' }] });
    expect(blocked.status).toBe('blocked');
    expect(blocked.blockers[0]).toContain('already belongs to bob');

    const args = { action: 'create', new_users: [{ user_name: 'carol', email: 'carol@example.gov', groups: ['stewards'] }] };
    expect((await call('manage_users', args)).status).toBe('ready');
    const res = await apply('manage_users', args);
    expect(res.mode).toBe('APPLIED');
    expect(res._undo).toBeUndefined();
    expect(requests.find((r) => r.path === '/rest/2.0/users/bulk')!.body).toEqual([
      { userName: 'carol', emailAddress: 'carol@example.gov', userGroupIds: [G.stewards] },
    ]);
    expect(state.members[G.stewards]).toContain(user('carol').id);

    await undo(res.undo.seq);
    expect(user('carol').enabled).toBe(false);
  });

  it('never lets the server account disable itself, and finds disabled users by email to enable', async () => {
    const res = await call('manage_users', { action: 'disable', users: ['svc', 'jane'] });
    expect(res.status).toBe('blocked');
    expect(res.blockers[0]).toContain('cannot disable itself');
    expect(res.warnings.some((w: string) => w.includes('jane still holds 2 responsibilities'))).toBe(true);

    await apply('manage_users', { action: 'enable', users: ['old@example.gov'] });
    expect(user('old').enabled).toBe(true);
  });
});

describe('manage_user_groups', () => {
  it('adds only non-members and refuses the Everyone group', async () => {
    const res = await apply('manage_user_groups', { action: 'add_members', group: 'Stewards', users: ['jane', 'alice'] });
    expect(res.applied).toEqual([{ user: 'alice', id: U.alice, addedTo: 'Stewards' }]);
    expect(requests.find((r) => r.method === 'POST')!.body).toEqual({ userGroupId: G.stewards, userIds: [U.alice] });

    const everyone = await call('manage_user_groups', { action: 'add_members', group: 'Everyone', users: ['bob'] });
    expect(everyone.status).toBe('blocked');
  });

  it('set_user_groups replaces memberships and undo restores them', async () => {
    const res = await apply('manage_user_groups', { action: 'set_user_groups', user: 'jane', groups: ['Admins'] });
    expect(res.applied[0]).toEqual({ user: 'jane', added: ['Admins'], removed: ['Stewards'] });
    expect(groupsOf(U.jane)).toEqual([G.admins]);
    await undo(res.undo.seq);
    expect(groupsOf(U.jane)).toEqual([G.stewards]);
  });
});

describe('manage_roles', () => {
  it('refuses removing the server account\'s own administration rights and changing system roles', async () => {
    const own = await call('manage_roles', { action: 'remove_permissions', role: 'User Admins', permissions: ['USER_ADMINISTRATION'] });
    expect(own.status).toBe('blocked');
    expect(own.blockers[0]).toContain('administration rights');
    const system = await call('manage_roles', { action: 'disable', role: 'Sysadmin' });
    expect(system.blockers[0]).toContain('system role');
  });

  it('adds permissions to the existing set and warns how many hold the role', async () => {
    const args = { action: 'add_permissions', role: 'Steward', permissions: ['asset add'] };
    const preview = await call('manage_roles', args);
    expect(preview.warnings.some((w: string) => w.includes('assigned 3 time(s)'))).toBe(true);
    const res = await apply('manage_roles', args);
    expect(requests.find((r) => r.method === 'PATCH')!.body).toEqual({ permissions: ['ASSET_ADD', 'ASSET_CHANGE'] });
    await undo(res.undo.seq);
    expect(state.roles.find((r) => r.id === R.steward).permissionList).toEqual(['ASSET_CHANGE']);
  });
});

describe('manage_responsibilities', () => {
  it('checks role scope, skips existing assignments and bulk-assigns the rest', async () => {
    const wrong = await call('manage_responsibilities', { action: 'assign', assignments: [{ role: 'Steward', owner: 'bob', resource_type: 'GLOBAL' }] });
    expect(wrong.blockers[0]).toContain('resource role');

    const res = await apply('manage_responsibilities', {
      action: 'assign',
      assignments: [
        { role: 'Steward', owner: 'jane', resource_type: 'DOMAIN', resource: 'Finance Glossary' },
        { role: 'Steward', owner: 'bob', resource_type: 'DOMAIN', resource: 'finance glossary' },
      ],
    });
    expect(requests.find((r) => r.path === '/rest/2.0/responsibilities/bulk')!.body).toEqual([
      { roleId: R.steward, ownerId: U.bob, resourceId: DOMAIN, resourceDiscriminator: 'Domain' },
    ]);
    expect(res.applied).toHaveLength(1);
    await undo(res.undo.seq);
    expect(state.resps.filter((r) => r.owner === U.bob)).toHaveLength(0);
  });

  it('refuses removing the global role that makes the server account an administrator', async () => {
    const res = await call('manage_responsibilities', { action: 'remove', responsibility_ids: [uid('f1', 3)] });
    expect(res.status).toBe('blocked');
  });

  it('allows removing one administration grant while another still reaches the server account', async () => {
    state.members[G.admins].push(U.svc);
    expect((await call('manage_responsibilities', { action: 'remove', responsibility_ids: [uid('f1', 3)] })).status).toBe('ready');
    expect((await call('manage_user_groups', { action: 'set_user_groups', user: 'svc', groups: [] })).status).toBe('ready');
    state.resps = state.resps.filter((r) => r.id !== uid('f1', 3));
    expect((await call('manage_user_groups', { action: 'set_user_groups', user: 'svc', groups: [] })).status).toBe('blocked');
  });
});

describe('user_lifecycle', () => {
  it('offboard hands responsibilities over before removing them, then undo reverses everything', async () => {
    const res = await apply('user_lifecycle', { action: 'offboard', user: 'jane', transfer_to: 'bob' });
    expect(writes()).toEqual([
      'POST /rest/2.0/responsibilities/bulk',
      'DELETE /rest/2.0/responsibilities/bulk',
      `PUT /rest/2.0/users/${U.jane}/userGroups`,
      `PATCH /rest/2.0/users/${U.jane}`,
    ]);
    expect(user('jane').enabled).toBe(false);
    expect(groupsOf(U.jane)).toEqual([]);
    expect(state.resps.filter((r) => r.owner === U.jane)).toEqual([]);
    expect(state.resps.filter((r) => r.owner === U.bob).map((r) => r.resource?.id)).toEqual([DOMAIN]);
    // Group-owned responsibilities that reach jane are not hers to remove.
    expect(state.resps.map((r) => r.id)).toEqual(expect.arrayContaining([uid('f1', 6), uid('f1', 7)]));

    await undo(res.undo.seq);
    expect(user('jane').enabled).toBe(true);
    expect(groupsOf(U.jane)).toEqual([G.stewards]);
    expect(state.resps.filter((r) => r.owner === U.jane).map((r) => r.role).sort()).toEqual([R.author, R.steward].sort());
    expect(state.resps.filter((r) => r.owner === U.bob)).toEqual([]);
  });

  it('stops an offboard undo at the first failed step, so the hand-over is not removed', async () => {
    const res = await apply('user_lifecycle', { action: 'offboard', user: 'jane', transfer_to: 'bob' });
    failBulkPost = true;
    const out = await undo(res.undo.seq);
    expect(out.errors.some((e: string) => e.includes('skipped because an earlier undo step failed'))).toBe(true);
    expect(state.resps.filter((r) => r.owner === U.bob)).toHaveLength(1);
  });

  it('offboard refuses the server account and keeps resource responsibilities without transfer_to', async () => {
    expect((await call('user_lifecycle', { action: 'offboard', user: 'svc' })).status).toBe('blocked');
    const res = await call('user_lifecycle', { action: 'offboard', user: 'jane' });
    expect(res.warnings.some((w: string) => w.includes('1 resource responsibility stays'))).toBe(true);
  });

  it('clone_access copies groups and direct responsibilities the target lacks', async () => {
    state.members[G.stewards] = [U.jane];
    const res = await apply('user_lifecycle', { action: 'clone_access', source_user: 'jane', target_user: 'bob' });
    expect(groupsOf(U.bob)).toEqual([G.stewards]);
    const body = requests.find((r) => r.path === '/rest/2.0/responsibilities/bulk')!.body;
    expect(body).toHaveLength(2);
    expect(body).toEqual(
      expect.arrayContaining([
        { roleId: R.steward, ownerId: U.bob, resourceId: DOMAIN, resourceDiscriminator: 'Domain' },
        { roleId: R.author, ownerId: U.bob },
      ]),
    );
    expect(res.licenseChanges).toEqual([{ user: 'bob', from: 'CONSUMER', to: 'AUTHOR' }]);
  });

  it('onboard creates the user with groups, then assigns roles to the new id', async () => {
    const res = await apply('user_lifecycle', {
      action: 'onboard',
      new_user: { user_name: 'dave', email: 'dave@example.gov' },
      groups: ['Stewards'],
      global_roles: ['Catalog Author'],
      responsibilities: [{ role: 'Steward', resource_type: 'DOMAIN', resource: DOMAIN }],
    });
    const dave = user('dave');
    expect(writes()).toEqual(['POST /rest/2.0/users', 'POST /rest/2.0/responsibilities/bulk']);
    expect(state.members[G.stewards]).toContain(dave.id);
    expect(state.resps.filter((r) => r.owner === dave.id)).toHaveLength(2);
    expect(res.license).toBe('AUTHOR');
  });
});

describe('access_review', () => {
  it('finds administrators (direct and via groups) and disabled owners', async () => {
    const res = await call('access_review', { checks: ['administrators', 'disabled_with_responsibilities', 'unused_roles'] });
    const admins = Object.fromEntries(res.data.findings.administrators.users.map((u: any) => [u.userName, u.via]));
    expect(admins).toEqual({ svc: ['User Admins (direct)'], alice: ['Sysadmin (group Admins)'] });
    expect(res.data.findings.disabled_with_responsibilities).toEqual([
      { id: U.old, userName: 'old', fullName: 'Old Timer', enabled: false, responsibilities: 1 },
    ]);
    expect(res.data.summary.unused_roles).toBe(0);
  });
});
