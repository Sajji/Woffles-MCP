/**
 * Write guardrails enforced by the dispatcher: preview tokens on every tool
 * with a confirm flag, and per-instance read-only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { setConfig } from '../src/config.js';

const ASSET = 'aaaaaaaa-0000-0000-0000-000000000001';
const DESCRIPTION_TYPE = '00000000-0000-0000-0000-000000003114';

let server: Server;
let registry: typeof import('../src/tools/index.js');
const writes: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    const json = (body: unknown) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (req.method !== 'GET') {
      writes.push(`${req.method} ${url.pathname}`);
      req.resume();
      return req.on('end', () => json([{ id: 'attr-1' }]));
    }
    if (url.pathname === `/rest/2.0/assets/${ASSET}`) {
      return json({ id: ASSET, name: 'Customer', displayName: 'Customer', type: { id: 't', name: 'Business Term' }, domain: { id: 'd', name: 'Glossary' } });
    }
    if (url.pathname.startsWith('/rest/2.0/attributeTypes/')) return json({ id: DESCRIPTION_TYPE, name: 'Description', kind: 'STRING' });
    json({ total: 0, results: [] });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  setConfig({
    instances: [
      { name: 'Sandbox', baseUrl, username: 'svc', password: 'pw' },
      { name: 'Production', baseUrl, username: 'svc', password: 'pw', readOnly: true },
    ],
  });
  registry = await import('../src/tools/index.js');
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

const edit = (extra: object = {}, instance = 'Sandbox') => ({
  instance_name: instance,
  asset_id: ASSET,
  operations: [{ op: 'update_attribute', attribute_type_id: DESCRIPTION_TYPE, value: 'New description' }],
  ...extra,
});

describe('preview token', () => {
  it('is returned by a preview and named in its instructions', async () => {
    const preview = (await registry.executeTool('edit_asset', edit())).structured as any;
    expect(preview.mode).toMatch(/PREVIEW/);
    expect(preview.previewToken).toMatch(/^v1\.\d+\./);
    expect(preview.instructions).toContain('preview_token set to previewToken');
    expect(writes).toEqual([]);
  });

  it('is required to apply', async () => {
    await expect(registry.executeTool('edit_asset', edit({ confirm: true }))).rejects.toThrow(/requires a preview_token/);
    expect(writes).toEqual([]);
  });

  it('is rejected when the arguments differ from the previewed call', async () => {
    const { previewToken } = (await registry.executeTool('edit_asset', edit())).structured as any;
    const changed = edit({
      operations: [{ op: 'update_attribute', attribute_type_id: DESCRIPTION_TYPE, value: 'Something else' }],
      confirm: true,
      preview_token: previewToken,
    });
    await expect(registry.executeTool('edit_asset', changed)).rejects.toThrow(/issued for different arguments/);
    expect(writes).toEqual([]);
  });

  it('is rejected for a different tool', async () => {
    const { previewToken } = (await registry.executeTool('edit_asset', edit())).structured as any;
    await expect(
      registry.executeTool('bulk_delete_assets', { instance_name: 'Sandbox', asset_ids: [ASSET], confirm: true, preview_token: previewToken }),
    ).rejects.toThrow(/issued for different arguments/);
  });

  it('applies the previewed call when the token is sent back', async () => {
    const { previewToken } = (await registry.executeTool('edit_asset', edit())).structured as any;
    const applied = (await registry.executeTool('edit_asset', edit({ confirm: true, preview_token: previewToken }))).structured as any;
    expect(applied.mode).toBe('APPLIED');
    expect(writes.length).toBeGreaterThan(0);
  });

  it('expires', async () => {
    const { checkPreviewToken, issuePreviewToken } = await import('../src/utils/preview-token.js');
    const args = { instance_name: 'Sandbox', asset_id: ASSET };
    const token = issuePreviewToken('edit_asset', args, Date.now() - 16 * 60 * 1000);
    expect(checkPreviewToken('edit_asset', args, token)).toBe('expired');
    expect(checkPreviewToken('edit_asset', args, issuePreviewToken('edit_asset', args))).toBeNull();
  });

  it('is declared on every tool that has a confirm flag', () => {
    for (const t of registry.registeredTools as any[]) {
      const props = t.inputSchema.properties ?? {};
      expect('preview_token' in props, t.name).toBe('confirm' in props);
    }
  });
});

describe('per-instance read-only', () => {
  it('still advertises write tools while one instance is writable', () => {
    expect(registry.listTools().some((t) => t.name === 'edit_asset')).toBe(true);
  });

  it('refuses writes, including previews, on a read-only instance', async () => {
    await expect(registry.executeTool('edit_asset', edit({}, 'Production'))).rejects.toThrow(/instance is read-only/);
  });

  it('allows reads on a read-only instance', async () => {
    const result = (await registry.executeTool('find_tags', { instance_name: 'Production' })).structured as any;
    expect(result.error).toBeUndefined();
  });

  it('reports the flag per instance', async () => {
    const result = (await registry.executeTool('get_instances', {})).structured as any;
    expect(result.readOnly).toBe(false);
    expect(result.instances.map((i: any) => [i.name, i.readOnly])).toEqual([
      ['Sandbox', false],
      ['Production', true],
    ]);
  });

  it('hides write tools once every instance is read-only', async () => {
    const { loadConfig } = await import('../src/config.js');
    setConfig({ instances: loadConfig().instances.map((i) => ({ ...i, readOnly: true })) });
    expect(registry.listTools().some((t) => t.name === 'edit_asset')).toBe(false);
  });
});

describe('limit parameters', () => {
  it('advertise the maximum their description promises', () => {
    for (const t of registry.registeredTools as any[]) {
      for (const [name, prop] of Object.entries<any>(t.inputSchema.properties ?? {})) {
        const promised = /max(?:imum)?[:\s]+(\d+)/i.exec(prop.description ?? '');
        if (promised && prop.maximum !== undefined) expect(prop.maximum, `${t.name}.${name}`).toBe(Number(promised[1]));
      }
    }
  });

  it('reject a page size above the tool maximum', async () => {
    await expect(registry.executeTool('list_assessments', { instance_name: 'Sandbox', limit: 100 })).rejects.toThrow(/limit/);
  });
});
