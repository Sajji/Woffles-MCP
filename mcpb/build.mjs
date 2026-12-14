#!/usr/bin/env node
// Builds the Claude Desktop extension: build/woffles-collibra-<version>.mcpb
//
// Usage:  npm run pack:mcpb
//
// Stages the compiled server, its production dependencies, the skills and the
// manifest (manifest.json in this folder, with the version from package.json) in
// build/mcpb, then packs the folder with Anthropic's mcpb CLI. Needs network
// access for `npm ci` and to fetch the CLI.

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { execSync } from 'child_process';
import { join, resolve } from 'path';
import { fileURLToPath } from 'url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const stage = join(root, 'build', 'mcpb');
const out = join(root, 'build', `woffles-collibra-${pkg.version}.mcpb`);

if (!existsSync(join(root, 'dist', 'index.js'))) {
  console.error('dist/index.js is missing. Run "npm run build" first.');
  process.exit(1);
}

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

// Type declarations and source maps are not needed to run the server.
cpSync(join(root, 'dist'), join(stage, 'dist'), { recursive: true, filter: (src) => !/\.(d\.ts|map)$/.test(src) });
for (const item of ['skills', 'config.schema.json', 'package.json', 'package-lock.json', 'LICENSE']) {
  cpSync(join(root, item), join(stage, item), { recursive: true });
}

const manifest = JSON.parse(readFileSync(join(root, 'mcpb', 'manifest.json'), 'utf8'));
manifest.version = pkg.version;
writeFileSync(join(stage, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

const run = (command, cwd) => execSync(command, { cwd, stdio: 'inherit' });
run('npm ci --omit=dev --ignore-scripts --no-audit --no-fund', stage);
rmSync(out, { force: true });
run(`npx --yes @anthropic-ai/mcpb pack "${stage}" "${out}"`, root);

console.log(`\nBuilt ${out}`);
