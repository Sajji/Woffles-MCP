import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

process.env.COLLIBRA_CONFIG_PATH = fileURLToPath(new URL('./fixtures/config.write.json', import.meta.url));

const read = (path: string) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8');

let canonical: string[];
let legacy: Set<string>;
let writes: Set<string>;

beforeAll(async () => {
  const registry = await import('../src/tools/index.js');
  const { WRITE_TOOL_NAMES } = await import('../src/tools/annotations.js');
  canonical = registry.registeredTools.map((t) => t.name).filter((n) => registry.canonicalOf(n) === n);
  legacy = new Set(Object.keys(registry.LEGACY_TOOLS));
  writes = new Set(WRITE_TOOL_NAMES);
});

const advertised = () => canonical.filter((n) => !legacy.has(n));
const advertisedWrites = () => advertised().filter((n) => writes.has(n));
const advertisedReads = () => advertised().filter((n) => !writes.has(n));

/** First capture group of every match, as numbers. */
const numbers = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((m) => Number(m[1]));

describe('documentation matches the tool registry', () => {
  it('lists every advertised tool in a README table', () => {
    const rows = new Set([...read('README.md').matchAll(/^\|\s*`([a-z_]+)`\s*\|/gm)].map((m) => m[1]));
    expect(advertised().filter((n) => !rows.has(n))).toEqual([]);
  });

  it('lists every write tool in the README Write Operations table', () => {
    const readme = read('README.md');
    const section = readme.slice(readme.indexOf('### Write Operations'), readme.indexOf('## Quick Start'));
    const rows = new Set([...section.matchAll(/^\|\s*`([a-z_]+)`\s*\|/gm)].map((m) => m[1]));
    expect([...writes].filter((n) => !rows.has(n))).toEqual([]);
  });

  it('gives every tool, legacy included, a TOOLS_REFERENCE heading', () => {
    const headings = new Set([...read('docs/TOOLS_REFERENCE.md').matchAll(/^###\s+`?([a-z_]+)`?/gm)].map((m) => m[1]));
    expect(canonical.filter((n) => !headings.has(n))).toEqual([]);
  });

  it('states the current tool counts', () => {
    const readme = read('README.md');
    const quickstart = read('QUICKSTART.md');
    const install = read('INSTALL.md');
    const setup = read('docs/CLAUDE_DESKTOP_SETUP.md');
    const reference = read('docs/TOOLS_REFERENCE.md');
    const total = advertised().length;
    const reads = advertisedReads().length;
    const writeCount = advertisedWrites().length;

    expect(numbers(readme, /\*\*(\d+) advertised tools\*\*/g)).toEqual([total]);
    expect(numbers(readme, /\((\d+) advertised \+ \d+ legacy\)/g)).toEqual([total]);
    expect(numbers(readme, /\(\d+ advertised \+ (\d+) legacy\)/g)).toEqual([legacy.size]);
    expect(numbers(readme, /including (\d+) write tools/g)).toEqual([writes.size]);
    expect(numbers(readme, /write tools \((\d+) advertised/g)).toEqual([writeCount]);
    expect(numbers(readme, /(\d+) read tools are advertised/g)).toEqual([reads]);
    expect(numbers(reference, /(\d+) advertised tools/g)).toEqual([total]);
    expect(numbers(reference, /(\d+) legacy tools that remain callable/g)).toEqual([legacy.size]);
    expect(numbers(quickstart, /exposes \*\*(\d+) tools\*\*/g)).toEqual([total]);
    expect(numbers(quickstart, /(\d+) legacy names/g)).toEqual([legacy.size]);
    expect(numbers(quickstart, /all (\d+) write tools/g)).toEqual([writeCount]);
    expect(numbers(install, /\*\*(\d+) tools\*\*/g)).toEqual([reads, total]);
    expect(numbers(setup, /(\d+) in read-only mode or (?:\d+)/g)).toEqual([reads]);
    expect(numbers(setup, /\d+ in read-only mode or (\d+)/g)).toEqual([total]);
    expect(numbers(setup, /the (\d+) write tools/g)).toEqual([writeCount]);
    expect(numbers(setup, /\((\d+) read-only, \d+ with writes enabled\)/g)).toEqual([reads]);
    expect(numbers(setup, /\(\d+ read-only, (\d+) with writes enabled\)/g)).toEqual([total]);
  });
});
