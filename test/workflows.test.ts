/**
 * Workflow triggers: user vs event classification, start guardrails, instance
 * tracking, and the "workflowsTriggered" warning on write previews.
 * In-process mock; never touches a real instance.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { withPreviewToken } from './helpers/preview.js';
import { clearWorkflowDefinitionCache } from '../src/utils/workflows.js';

const USER_DEF = '1d000000-0000-0000-0000-000000000001';
const EVENT_DEF = '1d000000-0000-0000-0000-000000000002';
const DISABLED_DEF = '1d000000-0000-0000-0000-000000000003';
const ASSET_OK = 'a0000000-0000-0000-0000-000000000001'; // both definitions apply
const ASSET_OTHER = 'a0000000-0000-0000-0000-000000000002'; // nothing applies
const DOMAIN = 'd0000000-0000-0000-0000-000000000001';
const STATUS_OLD = '00000000-0000-0000-0000-000000005008';
const STATUS_NEW = '00000000-0000-0000-0000-000000005009';

const DEFINITIONS = [
  {
    id: USER_DEF, name: 'Request Review', enabled: true, startEvents: [],
    businessItemDiscriminator: 'ASSET', startLabel: 'Request review', exclusivity: 'UNCONSTRAINED',
    createdBy: 'x', createdOn: 1,
  },
  {
    id: EVENT_DEF, name: 'Status Approval', enabled: true, startEvents: ['ASSET_STATUS_CHANGED'],
    businessItemDiscriminator: 'ASSET',
  },
  { id: DISABLED_DEF, name: 'Old Flow', enabled: false, startEvents: [], businessItemDiscriminator: 'ASSET' },
];
const APPLICABLE: Record<string, string[]> = { [ASSET_OK]: [USER_DEF, EVENT_DEF], [ASSET_OTHER]: [] };

const requests: { method: string; path: string; query: URLSearchParams; body: any }[] = [];
let failDefinitions = false;
let server: Server;
let dir: string;
let registry: typeof import('../src/tools/index.js');

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = new URL(req.url!, 'http://x');
      const q = url.searchParams;
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method!, path: url.pathname, query: q, body });
      const send = (b: unknown, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(b));
      const list = (results: any[]) => send({ results, total: results.length });
      const p = url.pathname;

      if (p === '/rest/2.0/workflowDefinitions') {
        if (failDefinitions) return send({ message: 'boom' }, 500);
        const item = q.get('assetId') ?? q.get('domainId');
        let defs = item ? DEFINITIONS.filter((d) => (APPLICABLE[item] ?? []).includes(d.id)) : DEFINITIONS;
        if (q.get('enabled') === 'true') defs = defs.filter((d) => d.enabled);
        return list(defs);
      }
      const defMatch = p.match(/^\/rest\/2\.0\/workflowDefinitions\/([^/]+)$/);
      if (defMatch) return send(DEFINITIONS.find((d) => d.id === defMatch[1]));
      if (p.endsWith('/startFormData')) {
        return send({ formProperties: [{ id: 'reason', name: 'Reason', required: true, writable: true }, { id: 'note', required: false }] });
      }
      if (p === '/rest/2.0/workflowInstances' && req.method === 'POST') {
        return send((body.businessItemIds ?? [null]).map((id: string, i: number) => ({
          id: `wi${i}`, workflowDefinition: { id: body.workflowDefinitionId, name: 'Request Review' },
          businessItem: id ? { id } : null, startDate: 1, ended: false,
          tasks: [{ id: 'task1', title: 'Review it', owner: { id: 'u1', userName: 'jo' } }],
        })));
      }
      if (p === '/rest/2.0/workflowInstances') {
        return list([
          { id: 'wi1', workflowDefinition: { id: USER_DEF, name: 'Request Review' }, businessItem: { id: ASSET_OK }, startDate: 1, ended: false,
            tasks: [{ id: 'task1', title: 'Review it', owner: { id: 'u1', userName: 'jo' }, candidateUsers: [] }] },
          { id: 'wi2', workflowDefinition: { id: USER_DEF, name: 'Request Review' }, ended: true, inError: true, errorMessage: 'bad', tasks: [] },
        ]);
      }
      const assetMatch = p.match(/^\/rest\/2\.0\/assets\/([^/]+)$/);
      if (assetMatch) {
        if (req.method === 'PATCH') return send({ id: assetMatch[1] });
        return send({ id: assetMatch[1], name: 'Asset', status: { id: STATUS_OLD } });
      }
      return list([]);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  dir = mkdtempSync(join(tmpdir(), 'woffles-wf-'));
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({ readOnly: false, instances: [{ name: 'Mock', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, username: 'u', password: 'p' }] }),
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
  requests.length = 0;
  failDefinitions = false;
  clearWorkflowDefinitionCache();
});

const call = async (name: string, args: object) =>
  (await registry.executeTool(name, withPreviewToken(registry, name, { instance_name: 'Mock', ...args }))).structured as any;
const posts = (path: string) => requests.filter((r) => r.method === 'POST' && r.path === path);

describe('find_workflow_definitions', () => {
  it('classifies definitions as user- or event-triggered and drops empty fields', async () => {
    const res = await call('find_workflow_definitions', {});
    const byId = Object.fromEntries(res.data.definitions.map((d: any) => [d.id, d]));
    expect(byId[USER_DEF]).toMatchObject({ trigger: 'user', scope: 'ASSET', startLabel: 'Request review' });
    expect(byId[USER_DEF].startEvents).toBeUndefined();
    expect(byId[USER_DEF].createdBy).toBeUndefined();
    expect(byId[EVENT_DEF]).toMatchObject({ trigger: 'event', startEvents: ['ASSET_STATUS_CHANGED'] });
  });

  it('filters by trigger and start_event client-side', async () => {
    const events = await call('find_workflow_definitions', { trigger: 'event' });
    expect(events.data.definitions.map((d: any) => d.id)).toEqual([EVENT_DEF]);
    expect(events.data.filteredOut).toBe(2);
    const byEvent = await call('find_workflow_definitions', { start_event: 'asset_status_changed' });
    expect(byEvent.data.definitions.map((d: any) => d.id)).toEqual([EVENT_DEF]);
  });

  it('maps business_item_id + type to the API filter and points event workflows at the causing tool', async () => {
    await call('find_workflow_definitions', { business_item_id: DOMAIN, business_item_type: 'DOMAIN', enabled: true });
    const q = requests.at(-1)!.query;
    expect(q.get('domainId')).toBe(DOMAIN);
    expect(q.get('enabled')).toBe('true');

    const res = await call('find_workflow_definitions', { business_item_id: ASSET_OK });
    const tools = res.nextActions.map((a: any) => a.tool);
    expect(tools).toContain('start_workflow_instance');
    expect(tools).toContain('edit_asset');
  });
});

describe('start_workflow_instance guardrails', () => {
  it('previews a ready start and reports missing required form fields as a blocker', async () => {
    const res = await call('start_workflow_instance', { workflow_definition_id: USER_DEF, business_item_ids: [ASSET_OK] });
    expect(res.status).toBe('blocked');
    expect(res.missingRequiredFields).toEqual([{ id: 'reason', name: 'Reason' }]);

    const ready = await call('start_workflow_instance', {
      workflow_definition_id: USER_DEF, business_item_ids: [ASSET_OK], form_properties: { reason: 'x' },
    });
    expect(ready.status).toBe('ready');
    expect(ready.blockers).toBeUndefined();
  });

  it('blocks a disabled definition and sends no POST', async () => {
    const res = await call('start_workflow_instance', {
      workflow_definition_id: DISABLED_DEF, form_properties: { reason: 'x' }, confirm: true,
    });
    expect(res.error).toBe(true);
    expect(res.message).toMatch(/disabled/);
    expect(posts('/rest/2.0/workflowInstances')).toHaveLength(0);
  });

  it('blocks items the definition is not assigned to', async () => {
    const res = await call('start_workflow_instance', {
      workflow_definition_id: USER_DEF, business_item_ids: [ASSET_OK, ASSET_OTHER], form_properties: { reason: 'x' },
    });
    expect(res.status).toBe('blocked');
    expect(res.blockers.join(' ')).toContain(ASSET_OTHER);
    expect(res.blockers.join(' ')).not.toContain(ASSET_OK);
  });

  it('refuses a manual start of an event-triggered definition unless allowed', async () => {
    // Missing start-form fields only concern a manual start: the status stays event_triggered.
    const noForm = await call('start_workflow_instance', { workflow_definition_id: EVENT_DEF, business_item_ids: [ASSET_OK] });
    expect(noForm.status).toBe('event_triggered');
    expect(noForm.missingRequiredFields).toHaveLength(1);
    // ...but an item the definition doesn't apply to blocks the event route as well.
    const unassigned = await call('start_workflow_instance', { workflow_definition_id: EVENT_DEF, business_item_ids: [ASSET_OTHER] });
    expect(unassigned.status).toBe('blocked');

    const preview = await call('start_workflow_instance', {
      workflow_definition_id: EVENT_DEF, business_item_ids: [ASSET_OK], form_properties: { reason: 'x' },
    });
    expect(preview.status).toBe('event_triggered');
    expect(preview.eventTrigger.howToTrigger[0]).toMatchObject({ event: 'ASSET_STATUS_CHANGED', tool: 'edit_asset' });
    expect(preview.nextActions[0].tool).toBe('edit_asset');

    const refused = await call('start_workflow_instance', {
      workflow_definition_id: EVENT_DEF, business_item_ids: [ASSET_OK], form_properties: { reason: 'x' }, confirm: true,
    });
    expect(refused.error).toBe(true);
    expect(posts('/rest/2.0/workflowInstances')).toHaveLength(0);

    const forced = await call('start_workflow_instance', {
      workflow_definition_id: EVENT_DEF, business_item_ids: [ASSET_OK], form_properties: { reason: 'x' },
      allow_event_triggered: true, confirm: true,
    });
    expect(forced.mode).toBe('APPLIED');
    expect(posts('/rest/2.0/workflowInstances')).toHaveLength(1);
  });

  it('starts a user workflow and returns trackable instances', async () => {
    const res = await call('start_workflow_instance', {
      workflow_definition_id: USER_DEF, business_item_ids: [ASSET_OK], form_properties: { reason: 'x' }, confirm: true,
    });
    expect(res.mode).toBe('APPLIED');
    expect(posts('/rest/2.0/workflowInstances')[0].body).toMatchObject({
      workflowDefinitionId: USER_DEF, businessItemIds: [ASSET_OK], businessItemType: 'ASSET', formProperties: { reason: 'x' },
    });
    expect(res.started[0]).toMatchObject({ id: 'wi0', ended: false, openTasks: [{ id: 'task1', title: 'Review it' }] });
    expect(res.nextActions[0]).toMatchObject({ tool: 'find_workflow_instances', args: { business_item_id: ASSET_OK } });
  });
});

describe('find_workflow_instances', () => {
  it('sends the REST parameter names and maps instance fields', async () => {
    const res = await call('find_workflow_instances', {
      workflow_instance_id: 'wi', workflow_definition_id: USER_DEF, business_item_id: ASSET_OK,
      business_item_name: 'Asset', parent_workflow_instance_id: 'p1', workflow_definition_name: 'Review',
    });
    const q = requests.at(-1)!.query;
    expect(q.get('workflowInstanceIdPhrase')).toBe('wi');
    expect(q.get('workflowDefinitionId')).toBe(USER_DEF);
    expect(q.get('workflowDefinitionName')).toBe('Review');
    expect(q.get('businessItemId')).toBe(ASSET_OK);
    expect(q.get('businessItemName')).toBe('Asset');
    expect(q.get('parentWorkflowInstanceId')).toBe('p1');

    const [running, failed] = res.data.instances;
    expect(running).toMatchObject({ id: 'wi1', ended: false, openTasks: [{ id: 'task1', owner: { id: 'u1', name: 'jo' } }] });
    expect(running.inError).toBeUndefined();
    expect(failed).toMatchObject({ id: 'wi2', ended: true, inError: true, errorMessage: 'bad' });
    expect(failed.openTasks).toBeUndefined();
    expect(res.nextActions[0]).toMatchObject({ tool: 'complete_workflow_task', args: { task_id: 'task1' } });
  });
});

describe('workflowsTriggered on write previews', () => {
  const statusChange = (asset: string, value = STATUS_NEW) => ({
    asset_id: asset, operations: [{ op: 'update_property', property: 'statusId', value }],
  });

  it('edit_asset warns that a status change starts the status workflow', async () => {
    const res = await call('edit_asset', statusChange(ASSET_OK));
    expect(res.workflowsTriggered).toEqual([{ id: EVENT_DEF, name: 'Status Approval', events: ['ASSET_STATUS_CHANGED'] }]);
    expect(res.workflowWarning).toBeDefined();
  });

  it('omits the field when no workflow applies or nothing changes', async () => {
    expect((await call('edit_asset', statusChange(ASSET_OTHER))).workflowsTriggered).toBeUndefined();
    expect((await call('edit_asset', statusChange(ASSET_OK, STATUS_OLD))).workflowsTriggered).toBeUndefined();
  });

  it('a failed definitions lookup never breaks the preview', async () => {
    failDefinitions = true;
    const res = await call('edit_asset', statusChange(ASSET_OK));
    expect(res.mode).toMatch(/PREVIEW/);
    expect(res.workflowsTriggered).toBeUndefined();
  });

  it('the applied edit points at find_workflow_instances', async () => {
    const res = await call('edit_asset', { ...statusChange(ASSET_OK), confirm: true });
    expect(res.workflowsTriggered).toHaveLength(1);
    expect(res.nextActions.at(-1)).toMatchObject({ tool: 'find_workflow_instances', args: { business_item_id: ASSET_OK } });
  });
});
