/**
 * Names in place of UUIDs: asset type, domain, status, attribute, relation
 * role and user references are resolved by the server, and a name that is
 * unknown or shared is reported with its candidates instead of guessed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { setConfig } from '../src/config.js';
import { withPreviewToken } from './helpers/preview.js';

const id = (n: number) => `aaaaaaaa-0000-0000-0000-${String(n).padStart(12, '0')}`;
const TERM_TYPE = id(1);
const BUSINESS_ASSET_TYPE = id(2);
const COLUMN_TYPE = id(3);
const DATA_ASSET_TYPE = id(4);
const UNRELATED_TYPE = id(5);
const CANDIDATE = id(10);
const ACCEPTED = id(11);
const SYNONYM = id(20);
const REPRESENTS = id(21);
const REPRESENTS_ELSEWHERE = id(22);
const GLOSSARY = id(30);
const DEFINITION = id(40);
const TERM_A = id(50);
const TERM_B = id(51);
const COLUMN = id(52);
const JANE = id(60);
const ALEX_1 = id(61);
const ALEX_2 = id(62);

const assetTypes = [
  { id: BUSINESS_ASSET_TYPE, name: 'Business Asset', publicId: 'BusinessAsset', product: 'GLOSSARY' },
  { id: TERM_TYPE, name: 'Business Term', publicId: 'BusinessTerm', product: 'GLOSSARY', parent: { id: BUSINESS_ASSET_TYPE, name: 'Business Asset' } },
  { id: DATA_ASSET_TYPE, name: 'Data Asset', publicId: 'DataAsset', product: 'CATALOG' },
  { id: COLUMN_TYPE, name: 'Column', publicId: 'Column', product: 'CATALOG', parent: { id: DATA_ASSET_TYPE, name: 'Data Asset' } },
];
const relationTypes = [
  { id: SYNONYM, role: 'is synonym of', coRole: 'has synonym', sourceType: { id: TERM_TYPE, name: 'Business Term' }, targetType: { id: TERM_TYPE, name: 'Business Term' } },
  { id: REPRESENTS, role: 'represents', coRole: 'represented by', sourceType: { id: BUSINESS_ASSET_TYPE, name: 'Business Asset' }, targetType: { id: DATA_ASSET_TYPE, name: 'Data Asset' } },
  { id: REPRESENTS_ELSEWHERE, role: 'represents', coRole: 'is shown by', sourceType: { id: UNRELATED_TYPE, name: 'Report' }, targetType: { id: UNRELATED_TYPE, name: 'Report' } },
];
const assets: Record<string, any> = {
  [TERM_A]: { id: TERM_A, name: 'Customer', type: { id: TERM_TYPE }, domain: { id: GLOSSARY }, status: { id: CANDIDATE } },
  [TERM_B]: { id: TERM_B, name: 'Client', type: { id: TERM_TYPE }, domain: { id: GLOSSARY }, status: { id: CANDIDATE } },
  [COLUMN]: { id: COLUMN, name: 'CUST_ID', type: { id: COLUMN_TYPE }, domain: { id: GLOSSARY }, status: { id: CANDIDATE } },
};
const users = [
  { id: JANE, userName: 'jane.smith', firstName: 'Jane', lastName: 'Smith', emailAddress: 'jane@agency.example' },
  { id: ALEX_1, userName: 'akim', firstName: 'Alex', lastName: 'Kim', emailAddress: 'alex.kim@agency.example' },
  { id: ALEX_2, userName: 'akim2', firstName: 'Alex', lastName: 'Kim', emailAddress: 'alex.kim2@agency.example' },
];

let server: Server;
let registry: typeof import('../src/tools/index.js');
const requests: { method: string; path: string; query: URLSearchParams; body: any }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const url = new URL(req.url!, 'http://x');
      const p = url.pathname;
      const q = url.searchParams;
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method!, path: p, query: q, body });
      const json = (payload: unknown) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload));
      const list = (results: unknown[]) => json({ total: results.length, results });

      if (req.method === 'POST') {
        if (p === '/rest/2.0/assets/bulk') return json(body.map((a: any, i: number) => ({ id: id(900 + i), name: a.name })));
        if (p === '/rest/2.0/relations') return json({ id: id(950), type: { id: body.typeId }, source: { id: body.sourceId }, target: { id: body.targetId } });
        return json(Array.isArray(body) ? body.map((_: any, i: number) => ({ id: id(970 + i) })) : {});
      }
      if (p === '/rest/2.0/assetTypes') return list(assetTypes);
      if (p === '/rest/2.0/statuses') return list([{ id: CANDIDATE, name: 'Candidate' }, { id: ACCEPTED, name: 'Accepted' }]);
      if (p === '/rest/2.0/relationTypes') return list(relationTypes);
      if (p === '/rest/2.0/domains') {
        const name = q.get('name');
        if (name === 'Glossary') return list([{ id: GLOSSARY, name: 'Glossary', community: { name: 'Finance' } }]);
        if (name === 'Shared') return list([{ id: id(31), name: 'Shared', community: { name: 'Finance' } }, { id: id(32), name: 'Shared', community: { name: 'HR' } }]);
        return list([]);
      }
      if (p === `/rest/2.0/domains/${GLOSSARY}`) return json({ id: GLOSSARY, name: 'Glossary', type: { id: id(33) }, community: { id: id(34) } });
      if (p === `/rest/2.0/assignments/assetType/${TERM_TYPE}`) {
        return json([{ characteristicTypes: [{ attributeType: { id: DEFINITION, name: 'Definition', resourceType: 'StringAttributeType' } }], statuses: [{ id: CANDIDATE, name: 'Candidate' }] }]);
      }
      if (p === `/rest/2.0/attributeTypes/${DEFINITION}`) return json({ id: DEFINITION, name: 'Definition', resourceType: 'StringAttributeType' });
      if (p.startsWith('/rest/2.0/assets/') && assets[p.split('/')[4]]) return json(assets[p.split('/')[4]]);
      if (p === '/rest/2.0/roles') return list([{ id: id(70), name: 'Steward' }]);
      if (p === '/rest/2.0/users') {
        const name = (q.get('name') ?? '').toLowerCase();
        const fields = q.getAll('nameSearchFields');
        const hit = (u: any) =>
          fields.includes('LASTNAME')
            ? u.lastName.toLowerCase().includes(name)
            : [u.userName, u.firstName, u.lastName, u.emailAddress].some((f) => f.toLowerCase().includes(name));
        return list(users.filter(hit));
      }
      list([]);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  setConfig({
    instances: [{ name: 'Mock', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, username: 'svc', password: 'pw' }],
  });
  registry = await import('../src/tools/index.js');
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => (requests.length = 0));

const call = async (name: string, args: object) =>
  (await registry.executeTool(name, withPreviewToken(registry, name, { instance_name: 'Mock', ...args }))).structured as any;
const posted = (path: string) => requests.filter((r) => r.method === 'POST' && r.path === path).map((r) => r.body);

describe('get_asset_types', () => {
  it('lists every type as id and name when unfiltered', async () => {
    const res = await call('get_asset_types', {});
    expect(res.returned).toBe(4);
    expect(Object.keys(res.assetTypes[0]).sort()).toEqual(['id', 'name']);
  });

  it('filters by name, public ID and product, and adds detail to filtered results', async () => {
    expect((await call('get_asset_types', { name: 'term' })).assetTypes).toEqual([
      { id: TERM_TYPE, name: 'Business Term', publicId: 'BusinessTerm', product: 'GLOSSARY', parent: 'Business Asset' },
    ]);
    expect((await call('get_asset_types', { public_id: 'dataasset' })).assetTypes.map((t: any) => t.name)).toEqual(['Data Asset']);
    expect((await call('get_asset_types', { product: 'catalog', name: 'col' })).assetTypes.map((t: any) => t.name)).toEqual(['Column']);
    expect((await call('get_asset_types', { name: 'no such type' })).total).toBe(4);
  });
});

describe('edit_asset by name', () => {
  const op = async (operation: object) => (await call('edit_asset', { asset_id: TERM_A, operations: [operation] })).operations[0];

  it('resolves an attribute by name from the asset assignment', async () => {
    const resolved = await op({ op: 'update_attribute', attribute_name: 'definition', value: 'A paying party' });
    expect(resolved.error).toBeUndefined();
    expect(resolved.input.attribute_type_id).toBe(DEFINITION);
  });

  it('rejects an attribute the asset cannot hold and lists what it can', async () => {
    const resolved = await op({ op: 'update_attribute', attribute_name: 'Sensitivity', value: 'High' });
    expect(resolved.error).toMatch(/cannot be set on this asset.*Definition/);
  });

  it('resolves a status name for a status change', async () => {
    const resolved = await op({ op: 'update_property', property: 'statusId', value: 'accepted' });
    expect(resolved.proposed).toBe(ACCEPTED);
  });

  it('moves the asset to a domain given by name', async () => {
    const preview = await op({ op: 'update_property', property: 'domainId', value: 'Glossary' });
    expect(preview).toMatchObject({ current: GLOSSARY, proposed: GLOSSARY });

    await call('edit_asset', { asset_id: TERM_A, operations: [{ op: 'update_property', property: 'domainId', value: 'Glossary' }], confirm: true });
    const patch = requests.find((r) => r.method === 'PATCH' && r.path === `/rest/2.0/assets/${TERM_A}`);
    expect(patch?.body).toEqual({ id: TERM_A, domainId: GLOSSARY });
  });

  it('refuses a domain name shared by several communities', async () => {
    const resolved = await op({ op: 'update_property', property: 'domainId', value: 'Shared' });
    expect(resolved.error).toMatch(/ambiguous.*Finance.*HR/);
  });

  it('picks the relation type whose ends match the two assets, through their supertypes', async () => {
    const resolved = await op({ op: 'add_relation', relation_role: 'represents', target_asset_id: COLUMN });
    expect(resolved.error).toBeUndefined();
    expect(resolved.input.relation_type_id).toBe(REPRESENTS);
  });

  it('explains a role given in the reverse direction', async () => {
    const resolved = await op({ op: 'add_relation', relation_role: 'represented by', target_asset_id: COLUMN });
    expect(resolved.error).toMatch(/reverse label.*use the role "represents"/);
  });
});

describe('bulk_create_assets by name', () => {
  const term = { name: 'Invoice', asset_type: 'BusinessTerm', domain: 'Glossary', status: 'Candidate', attributes: { Definition: 'A bill' } };

  it('previews with every name resolved to its UUID', async () => {
    const preview = await call('bulk_create_assets', { assets: [term] });
    expect(preview.details[0]).toMatchObject({ asset_type_id: TERM_TYPE, domain_id: GLOSSARY, action: 'CREATE', attributeCount: 1 });
    expect(posted('/rest/2.0/assets/bulk')).toEqual([]);
  });

  it('creates the asset and its attributes with the resolved UUIDs', async () => {
    const applied = await call('bulk_create_assets', { assets: [term], confirm: true });
    expect(applied.created).toBe(1);
    expect(posted('/rest/2.0/assets/bulk')[0]).toEqual([{ name: 'Invoice', typeId: TERM_TYPE, domainId: GLOSSARY, statusId: CANDIDATE }]);
    expect(posted('/rest/2.0/attributes/bulk')[0]).toEqual([{ assetId: id(900), typeId: DEFINITION, value: 'A bill' }]);
  });

  it('creates nothing when a name is shared by several domains, and lists them', async () => {
    const res = await call('bulk_create_assets', { assets: [{ ...term, domain: 'Shared' }], confirm: true });
    expect(res.error).toBe(true);
    expect(res.unresolved[0].problems[0]).toMatch(/ambiguous.*Finance.*HR/);
    expect(posted('/rest/2.0/assets/bulk')).toEqual([]);
  });

  it('still accepts UUIDs', async () => {
    const preview = await call('bulk_create_assets', { assets: [{ name: 'Receipt', asset_type_id: TERM_TYPE, domain_id: GLOSSARY, attributes: { [DEFINITION]: 'Proof' } }] });
    expect(preview.details[0]).toMatchObject({ action: 'CREATE', attributeCount: 1 });
  });
});

describe('relations by role', () => {
  it('create_relation resolves the role between the two assets', async () => {
    const res = await call('create_relation', { source_asset_id: TERM_A, target_asset_id: TERM_B, relation_role: 'is synonym of' });
    expect(res.action).toBe('created');
    expect(posted('/rest/2.0/relations')[0]).toEqual({ sourceId: TERM_A, targetId: TERM_B, typeId: SYNONYM });
  });

  it('bulk_create_relations creates nothing when a role does not apply to the assets', async () => {
    const res = await call('bulk_create_relations', { relations: [{ source_asset_id: COLUMN, target_asset_id: TERM_A, relation_role: 'is synonym of' }], confirm: true });
    expect(res.error).toBe(true);
    expect(res.unresolved[0].problem).toMatch(/applies to these assets/);
    expect(posted('/rest/2.0/relations/bulk')).toEqual([]);
  });
});

describe('user references', () => {
  const taskUser = async (user: string) => {
    await call('find_workflow_tasks', { user_id: user });
    return requests.find((r) => r.path === '/rest/2.0/workflowTasks')?.query.get('userId');
  };

  it('accept a username, an email address, a full name or a UUID', async () => {
    expect(await taskUser('jane.smith')).toBe(JANE);
    expect(await taskUser('JANE@agency.example')).toBe(JANE);
    expect(await taskUser('Jane Smith')).toBe(JANE);
    expect(await taskUser(JANE)).toBe(JANE);
  });

  it('refuse a name several users share and list each of them', async () => {
    const res = await call('find_workflow_tasks', { user_id: 'Alex Kim' });
    expect(res.error).toBe(true);
    expect(res.message).toMatch(/Several users are named "Alex Kim".*akim.*akim2/);
    expect(res.message).not.toMatch(/@agency\.example/);
  });

  it('resolve the owner of a responsibility by full name', async () => {
    const res = await call('edit_asset', { asset_id: TERM_A, operations: [{ op: 'set_responsibility', role: 'Steward', owner: 'Jane Smith' }] });
    expect(res.operations[0].error).toBeUndefined();
    expect(res.operations[0].plan).toBe('ASSIGN Steward → jane.smith');
  });
});
