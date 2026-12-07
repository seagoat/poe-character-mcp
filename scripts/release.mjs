#!/usr/bin/env node
// Build a self-contained, dependency-free release of this MCP server.
//
//   node scripts/release.mjs
//
// Output: release/ (checked in). The bundle inlines `@modelcontextprotocol/server`
// and every local module, so consumers can install it without a toolchain:
//
//   pnpm add "git+https://github.com/seagoat/poe-character-mcp.git#<sha>"
//
// or from a path inside another repo. Keep `release/package.json` name/version in
// sync with the root package.json — the release script does that from the root.
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const ROOT = path.resolve(HERE, '..');
const OUT = path.join(ROOT, 'release');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'dist'), { recursive: true });

await build({
  entryPoints: [path.join(ROOT, 'src/index.mjs')],
  outfile: path.join(OUT, 'dist/index.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: false,
  logLevel: 'info',
  banner: {
    js: [
      "import { createRequire as __releaseCreateRequire } from 'node:module';",
      'const require = __releaseCreateRequire(import.meta.url);'
    ].join('\n')
  }
});

const releasePkg = {
  name: pkg.name,
  version: pkg.version,
  description: pkg.description,
  type: 'module',
  main: 'dist/index.mjs',
  bin: { [pkg.name]: 'dist/index.mjs' },
  files: ['dist'],
  engines: { node: '>=22' },
  license: 'MIT'
};
fs.writeFileSync(path.join(OUT, 'package.json'), JSON.stringify(releasePkg, null, 2) + '\n', 'utf8');

const size = Math.round(fs.statSync(path.join(OUT, 'dist/index.mjs')).size / 1024);
console.log(`\nrelease ready: ${pkg.name}@${pkg.version} (${size} KB, dependency-free)`);
console.log('next: git add release && commit && push');
