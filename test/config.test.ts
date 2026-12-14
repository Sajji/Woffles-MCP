/**
 * Configuration sources and shape: environment-only configuration, where a
 * config file is looked for, and schema-driven checks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { checkConfigShape } from '../src/utils/config-schema.js';

const ENV_KEYS = [
  'COLLIBRA_CONFIG_PATH', 'COLLIBRA_MCP_API_URL', 'COLLIBRA_MCP_API_USR', 'COLLIBRA_MCP_API_PWD', 'COLLIBRA_MCP_READ_ONLY',
  'COLLIBRA_MCP_INSTANCE_NAME', 'COLLIBRA_MCP_API_SKIP_TLS_VERIFY', 'COLLIBRA_MCP_API_CA_FILE', 'COLLIBRA_MCP_API_PROXY',
  'APPDATA', 'XDG_CONFIG_HOME', 'WOFFLES_PREVIEW_SECRET',
];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
let dir: string;
let cwd: string;

beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  dir = mkdtempSync(join(tmpdir(), 'woffles-config-'));
  // No config.json in the working directory or the user config directory unless a test puts one there.
  cwd = process.cwd();
  process.chdir(dir);
  process.env.APPDATA = join(dir, 'appdata');
  process.env.XDG_CONFIG_HOME = join(dir, 'xdg');
  vi.resetModules();
});

afterEach(() => {
  process.chdir(cwd);
  for (const k of ENV_KEYS) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
  rmSync(dir, { recursive: true, force: true });
});

const load = async () => (await import('../src/config.js')).loadConfig();
const instanceFile = (name: string) => JSON.stringify({ instances: [{ name, baseUrl: 'https://c.example', username: 'u', password: 'p' }] });

describe('configuration from the environment', () => {
  it('builds one read-only instance from the COLLIBRA_MCP_* variables', async () => {
    Object.assign(process.env, { COLLIBRA_MCP_API_URL: 'https://collibra.example/', COLLIBRA_MCP_API_USR: 'svc', COLLIBRA_MCP_API_PWD: 's3cret' });
    const config = await load();
    expect(config.readOnly).toBe(true);
    expect(config.instances).toEqual([{ name: 'Collibra', baseUrl: 'https://collibra.example', username: 'svc', password: 's3cret' }]);
    expect((await import('../src/config.js')).getPlaintextPasswordInstances()).toEqual([]);
  });

  it('is writable only when asked, and carries the optional transport settings', async () => {
    Object.assign(process.env, {
      COLLIBRA_MCP_API_URL: 'https://collibra.example', COLLIBRA_MCP_API_USR: 'svc', COLLIBRA_MCP_API_PWD: 's3cret',
      COLLIBRA_MCP_READ_ONLY: 'false', COLLIBRA_MCP_INSTANCE_NAME: 'Prod', COLLIBRA_MCP_API_PROXY: 'http://proxy.example:8080',
      COLLIBRA_MCP_API_CA_FILE: '/certs/ca.pem',
    });
    const config = await load();
    expect(config.readOnly).toBe(false);
    expect(config.instances[0]).toMatchObject({ name: 'Prod', proxy: 'http://proxy.example:8080', tls: { caFile: '/certs/ca.pem' } });
  });

  it('expects callers to bring credentials when none are set', async () => {
    process.env.COLLIBRA_MCP_API_URL = 'https://collibra.example';
    const config = await load();
    expect(config.http?.auth).toBe('passthrough');
    expect(config.instances[0].username).toBeUndefined();
  });

  it('ignores placeholders an installer left unfilled', async () => {
    Object.assign(process.env, {
      COLLIBRA_MCP_API_URL: 'https://collibra.example', COLLIBRA_MCP_API_USR: 'svc', COLLIBRA_MCP_API_PWD: 's3cret',
      COLLIBRA_MCP_API_CA_FILE: '${user_config.ca_file}',
    });
    expect((await load()).instances[0].tls).toBeUndefined();
  });
});

describe('where configuration is found', () => {
  it('prefers a config file over the environment', async () => {
    writeFileSync(join(dir, 'config.json'), instanceFile('FromFile'));
    process.env.COLLIBRA_MCP_API_URL = 'https://ignored.example';
    expect((await load()).instances[0].name).toBe('FromFile');
  });

  it('falls back to the user configuration directory', async () => {
    const userDir = process.platform === 'win32' ? join(dir, 'appdata', 'woffles-mcp') : join(dir, 'xdg', 'woffles-mcp');
    (await import('fs')).mkdirSync(userDir, { recursive: true });
    writeFileSync(join(userDir, 'config.json'), instanceFile('FromUserDir'));
    expect((await load()).instances[0].name).toBe('FromUserDir');
  });

  it('requires an explicitly named file to exist, even when the environment could configure the server', async () => {
    process.env.COLLIBRA_CONFIG_PATH = join(dir, 'missing.json');
    process.env.COLLIBRA_MCP_API_URL = 'https://collibra.example';
    await expect(load()).rejects.toThrow(/Configuration file not found at .*missing\.json/);
  });

  it('says how to configure the server when nothing is found', async () => {
    await expect(load()).rejects.toThrow(/COLLIBRA_MCP_API_URL/);
  });
});

describe('configuration shape', () => {
  const base = { instances: [{ name: 'A', baseUrl: 'https://c.example', username: 'u', password: 'p' }] };

  it('reports wrong types with the path to the value', () => {
    const report = checkConfigShape({ ...base, readOnly: 'yes', instances: [{ ...base.instances[0], timeoutMs: 'soon' }], http: { auth: 'oauth' } });
    expect(report.errors).toEqual(
      expect.arrayContaining(['readOnly must be boolean', 'instances[0].timeoutMs must be number', 'http.auth must be one of: server, passthrough']),
    );
  });

  it('lists unrecognised keys but not notes', () => {
    const report = checkConfigShape({ ...base, $schema: './config.schema.json', _comment_x: 'note', readonly: true, http: { prot: 1 } });
    expect(report.errors).toEqual([]);
    expect(report.unknownKeys).toEqual(['readonly', 'http.prot']);
  });

  it('refuses to start on a wrong type', async () => {
    const { setConfig } = await import('../src/config.js');
    expect(() => setConfig({ ...base, capabilityChecks: 'no' } as any)).toThrow(/Invalid configuration:\s+- capabilityChecks must be boolean/);
  });

  it('accepts the shipped example configurations', async () => {
    const { setConfig, getUnknownConfigKeys } = await import('../src/config.js');
    const root = join(cwd);
    process.env.WOFFLES_PREVIEW_SECRET = 'test-secret';
    for (const file of ['config.example.json', join('deploy', 'config.shared.example.json')]) {
      const parsed = JSON.parse(readFileSync(join(root, file), 'utf-8'));
      // The example's keychain reference cannot be resolved on a test machine.
      for (const i of parsed.instances) if (typeof i.password === 'string' && i.password.startsWith('${keychain:')) i.password = 'placeholder';
      expect(() => setConfig(parsed), file).not.toThrow();
      expect(getUnknownConfigKeys(), file).toEqual([]);
    }
  });
});
