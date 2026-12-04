#!/usr/bin/env node
// poe-character-mcp entry point: serves the PoE1 Tencent-CN data tools over MCP stdio.
//
// stdout belongs to the protocol: every diagnostic goes to stderr.
// CLI flags allow a shell/CI/agent runtime to verify the server without
// speaking the protocol.
import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { ROOT, loadConfig } from './config.mjs';
import { registerLocalTools, registerResources } from './tools/local.mjs';
import { registerActionTools } from './tools/action.mjs';
import { registerHtmlTools } from './tools/html.mjs';
import { registerSupplementTools } from './tools/supplement.mjs';
import * as data from './data.mjs';
import { reportInfo, pobInfo } from './paths.mjs';
import { warehouseStatus } from './warehouse.mjs';

let VERSION = '0.1.0';
try {
  VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || VERSION;
} catch {
  // keep fallback
}

function log(message) {
  process.stderr.write('[poe-character-mcp] ' + message + '\n');
}

const USAGE = `poe-character-mcp ${VERSION} - Path of Exile 1 (Tencent CN) character-data MCP server (stdio)

Usage:
  node src/index.mjs                 serve MCP over stdio (what MCP clients run)
  node src/index.mjs --selftest      check config/data/modules, print JSON, exit 0/1
  node src/index.mjs --fetch-poe2    fetch a PoE2 snapshot from the WeGame API now (writes poe2_cn)
  node src/index.mjs --render-stash   render reports/latest-stash.html for the latest PoE1 snapshot
  node src/index.mjs --render-character  render reports/latest-character.html for the latest PoE2 snapshot
  node src/index.mjs --serve-reports  serve <pipelineRoot>/reports on http://127.0.0.1:5862 (for sidebar/browser)
  node src/index.mjs --version       print the version
  node src/index.mjs --help          this text

Config: config.json next to package.json (see config.example.json); env overrides
POE1CN_ROOT, POE1CN_TREE_DIR, POE1CN_CSV_DIR, POE1CN_CACHE_DIR, POE1CN_PS,
POE1CN_ALLOW_ACTIONS=0, POE1CN_ACTION_TIMEOUT_MS, POE1CN_MAX_ROWS,
POE2_ROOT, POE2_TREE_DIR, POE2_SHARE_CODE, POE2_LEAGUE, POE2_ENABLED=0.
`;

async function selftest() {
  const out = {
    server: 'poe-character-mcp',
    version: VERSION,
    node: process.version,
    cwd: process.cwd()
  };
  let ok = true;
  try {
    const cfg = loadConfig({ reload: true });
    out.config = {
      pipelineRoot: cfg.pipelineRoot,
      treeDataDir: cfg.treeDataDir,
      translationCsvDir: cfg.translationCsvDir,
      cacheDir: cfg.cacheDir,
      allowActions: Boolean(cfg.allowActions)
    };
    out.pipelineRootExists = fs.existsSync(cfg.pipelineRoot);
    if (!out.pipelineRootExists) ok = false;
    const status = data.getStatus(cfg);
    out.snapshots = status.snapshots;
    out.latest = status.latest;
    out.session = status.session;
    out.translate = { installed: status.translate.installed, syncedAt: status.translate.syncedAt, unknownCount: status.translate.unknownCount };
    out.treeDataPresent = status.treeDataPresent;
    out.warehouse = warehouseStatus(cfg);
    out.report = reportInfo(cfg).latestPath;
    out.pob = pobInfo(cfg).newest ? pobInfo(cfg).newest.name : null;
    if (!status.latest) ok = false;
    try {
      const tree = await import('./tree.mjs');
      const treeStatus = await tree.treeStatus(cfg);
      out.treeModule = { ok: true, nodeCount: treeStatus.nodeCount, cached: treeStatus.cached };
    } catch (error) {
      out.treeModule = { ok: false, error: error.message };
    }
    try {
      const translate = await import('./translate.mjs');
      const translateStatus = await translate.translateStatus(cfg);
      out.translateModule = { ok: true, counts: translateStatus.counts };
    } catch (error) {
      out.translateModule = { ok: false, error: error.message };
    }
    out.poe2 = {
      enabled: Boolean(cfg.poe2 && cfg.poe2.enabled),
      root: cfg.poe2 ? cfg.poe2.root : null,
      treeDataDir: cfg.poe2 ? cfg.poe2.treeDataDir : null,
      shareCodePresent: Boolean(cfg.poe2 && cfg.poe2.shareCode)
    };
    if (cfg.poe2 && cfg.poe2.enabled) {
      try {
        const store = await import('./poe2/store.mjs');
        const id = store.latestPoe2SnapshotId(cfg);
        out.poe2.storeModule = { ok: true, latestSnapshot: id };
        if (id) {
          const snap = store.readPoe2Snapshot(cfg, id);
          out.poe2.latest = {
            snapshotId: id,
            character: snap.summary.character,
            counts: snap.summary.counts
          };
        }
      } catch (error) {
        out.poe2.storeModule = { ok: false, error: error.message };
      }
      try {
        const talent = await import('./poe2/talent.mjs');
        out.poe2.talentModule = talent.talentStatus(cfg);
      } catch (error) {
        out.poe2.talentModule = { ok: false, error: error.message };
      }
    }
  } catch (error) {
    ok = false;
    out.error = error && error.message ? error.message : String(error);
  }
  out.ok = ok;
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  return ok;
}

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(USAGE);
  process.exit(0);
}
if (argv.includes('--version') || argv.includes('-v')) {
  process.stdout.write(VERSION + '\n');
  process.exit(0);
}
if (argv.includes('--selftest')) {
  process.exit((await selftest()) ? 0 : 1);
}
if (argv.includes('--fetch-poe2')) {
  try {
    const cfg = loadConfig({ reload: true });
    if (!cfg.poe2.enabled) throw new Error('PoE2 is disabled in config (poe2.enabled=false / POE2_ENABLED=0)');
    const source = await import('./poe2/source.mjs');
    const store = await import('./poe2/store.mjs');
    const bundle = await source.fetchPoe2Bundle(cfg);
    const saved = store.savePoe2Snapshot(cfg, bundle);
    const role = bundle.role || {};
    const mask = (value) => (value ? String(value).slice(0, 8) + '...' : null);
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          snapshotId: saved.snapshotId,
          counts: saved.counts,
          character: { name: role.name || null, level: role.level ?? null, className: role.class_name || null },
          shareCodeUsed: mask(bundle.shareCodeUsed),
          shareCodeReturned: mask(bundle.shareCodeReturned),
          warnings: bundle.warnings || []
        },
        null,
        2
      ) + '\n'
    );
    process.exit(0);
  } catch (error) {
    process.stderr.write('[poe-character-mcp] fetch-poe2 failed: ' + (error && error.stack ? error.stack : String(error)) + '\n');
    process.exit(1);
  }
}

if (argv.includes('--render-stash')) {
  try {
    const cfg = loadConfig({ reload: true });
    const render = await import('./html/stash-view.mjs');
    const result = await render.renderStashHtml(cfg, {});
    process.stdout.write(JSON.stringify({ ok: true, path: result.path, latestPath: result.latestPath, snapshotId: result.snapshotId, counts: result.counts, bytes: result.bytes, warnings: result.warnings }, null, 2) + '\n');
    process.exit(0);
  } catch (error) {
    process.stderr.write('[poe-character-mcp] render-stash failed: ' + (error && error.stack ? error.stack : String(error)) + '\n');
    process.exit(1);
  }
}
if (argv.includes('--render-character')) {
  try {
    const cfg = loadConfig({ reload: true });
    if (!cfg.poe2 || !cfg.poe2.enabled) throw new Error('PoE2 is disabled in config (poe2.enabled=false / POE2_ENABLED=0)');
    const render = await import('./html/character-view.mjs');
    const result = await render.renderPoe2Html(cfg, {});
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          snapshotId: result.snapshotId,
          path: result.path,
          latestPath: result.latestPath,
          bytes: result.bytes,
          counts: result.counts,
          character: result.character,
          url: result.url,
          talentGraph: result.talentGraph,
          warnings: result.warnings
        },
        null,
        2
      ) + '\n'
    );
    process.exit(0);
  } catch (error) {
    process.stderr.write('[poe-character-mcp] render-character failed: ' + (error && error.stack ? error.stack : String(error)) + '\n');
    process.exit(1);
  }
}
if (argv.includes('--serve-reports')) {
  try {
    const cfg = loadConfig({ reload: true });
    const render = await import('./html/stash-view.mjs');
    const rendered = await render.renderStashHtml(cfg, {});
    const server = await import('./html/server.mjs');
    const info = await server.ensureReportsServer(cfg);
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          url: info.url,
          stashUrl: info.url + 'latest-stash.html',
          reportUrl: info.url + 'latest.html',
          port: info.port,
          root: info.root,
          path: rendered.path,
          snapshotId: rendered.snapshotId,
          bytes: rendered.bytes
        },
        null,
        2
      ) + '\n'
    );
    // Keep the process alive (the timer keeps the event loop busy) so the
    // server keeps serving; we never fall through to the stdio MCP loop here.
    // Run in a foreground console and press Ctrl+C to stop.
    await new Promise((resolve) => setTimeout(resolve, 24 * 24 * 60 * 60 * 1000));
  } catch (error) {
    process.stderr.write('[poe-character-mcp] serve-reports failed: ' + (error && error.stack ? error.stack : String(error)) + '\n');
    process.exit(1);
  }
}
process.on('uncaughtException', (error) => log('uncaught: ' + (error && error.stack ? error.stack : String(error))));
process.on('unhandledRejection', (error) => log('unhandled: ' + (error && error.stack ? error.stack : String(error))));

serveStdio(
  () => {
    const server = new McpServer(
      { name: 'poe-character-mcp', version: VERSION },
      {
        capabilities: { tools: {}, resources: {} },
        instructions:
          'Local Path of Exile data server for the Tencent-CN realm: PoE1 (poe.game.qq.com pipeline snapshots) and PoE2 ' +
          '(public WeGame companion API snapshots). Read tools expose character, equipment, skills, stash (PoE1 only), ' +
          'passives/talents, item search, local history, PoE1 warehouse SQL and CN->EN name lookup. Use the game ' +
          'parameter (poe1 default / poe2) on the shared tools. Action tools (fetch_snapshot, report, pob_export, ' +
          'import_bundle, sync_translate) run the local pipeline and may take 20-120 s; PoE2 fetch is a quick read-only ' +
          'WeGame API call. PoE2 has no public stash/bag API. Never send the POESESSID anywhere.'
      }
    );
    registerLocalTools(server);
    registerActionTools(server);
    registerHtmlTools(server);
    registerSupplementTools(server);
    registerResources(server);
    return server;
  },
  { onerror: (error) => log(error && error.stack ? error.stack : String(error)) }
);

log('v' + VERSION + ' ready');
