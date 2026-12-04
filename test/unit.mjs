// Unit tests for poe-character-mcp: direct module imports, no MCP transport, no network.
//
//   node test/unit.mjs        (exit 0 = all checks passed, 0 skipped)
//
// Covers:
//   - src/config.mjs       defaults, config.json/env merge, clamping, PoE2 block
//   - src/paths.mjs        PoE1 snapshot listing/resolution, summary/normalized reads,
//                          history rows, session/translate/report/pob status
//   - src/warehouse.mjs    read-only SQL guard + real PoE1 warehouse queries
//   - src/data.mjs         PoE1 snapshot loading, item search/filter, item lookup,
//                          passives/stash/history/status view models
//   - src/poe2/store.mjs   PoE2 snapshot store read-back (index/latest/summary/items/
//                          history), entirely from local files (no WeGame network)
//   - src/poe2/talent.mjs  local 0_5 tree.json talent resolution (node names/stats,
//                          weapon sets, ascendancy grouping)
//
// ── Data this suite is pinned to (2026-12-03) ───────────────────────────────
// PoE1: 8 snapshots, latest 20261203-001919; 988 items = 17 equipment + 3 inventory
//       + 7 tree + 961 stash; 22 stash tabs (18 with metadata); 116 passive nodes;
//       7 tree jewels; warehouse 7891 item rows / 34 events / 8 characters
//       / 8 snapshots; character history 8 rows.
// PoE2: local snapshot store with >= 2 snapshots, latest resolved dynamically
//       (20261203-110559 at the time of writing); role "黄瓜不" Lv98
//       Gemling Legionnaire, league 周年庆巅峰挑战; 15 equipped, 15 skills,
//       6 tree jewels, 107 talent nodes, weapon-set points 23 + 24, 15 socketed
//       items, 36 flat item rows.
//
// ── How to update the expected numbers ──────────────────────────────────────
// 1) `node src/index.mjs --selftest` prints the current PoE1 snapshot/counts and
//    the PoE2 latest snapshot/character/counts.
// 2) Override without editing this file: POE1CN_EXPECT_SNAPSHOTS / _LATEST /
//    _ITEMS / _EQUIPMENT / _INVENTORY / _STASH_ITEMS / _STASH_TABS /
//    _PASSIVE_NODES / _TREE_JEWELS / _WAREHOUSE_ITEMS / _WAREHOUSE_EVENTS /
//    _WAREHOUSE_CHARACTERS / _HISTORY_ROWS / _UNIQUES, and POE2_EXPECT_SNAPSHOTS_MIN /
//    _LEVEL / _EQUIPMENT / _SKILLS / _TREE_JEWELS / _TALENT_NODES / _WEAPON_SET1 /
//    _WEAPON_SET2 / _SOCKETED / _CHARACTER / _CLASS / _LEAGUE.
// 3) PoE2 snapshot ids rotate on every live WeGame fetch, so ids are never pinned
//    here: the latest id is resolved through the store and only counts/character
//    are asserted.
//
// The fs/module guards below are defensive fallbacks for a checkout without the
// pipeline data or before a module lands: those sections SKIP instead of failing.
// A normal checkout runs everything with 0 skips.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = path.join(root, 'src');
const has = (name) => fs.existsSync(path.join(srcDir, name));

function envNum(name, fallback) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function envStr(name, fallback) {
  const raw = process.env[name];
  return raw == null || raw === '' ? fallback : raw;
}

const EXPECTED = {
  poe1: {
    snapshots: envNum('POE1CN_EXPECT_SNAPSHOTS', 10),
    latestSnapshotId: envStr('POE1CN_EXPECT_LATEST', '20261204-130503'),
    items: envNum('POE1CN_EXPECT_ITEMS', 1124),
    equipment: envNum('POE1CN_EXPECT_EQUIPMENT', 17),
    inventory: envNum('POE1CN_EXPECT_INVENTORY', 42),
    stashItems: envNum('POE1CN_EXPECT_STASH_ITEMS', 1058),
    stashTabs: envNum('POE1CN_EXPECT_STASH_TABS', 22),
    stashTabMetadata: envNum('POE1CN_EXPECT_STASH_TAB_METADATA', 18),
    passiveNodes: envNum('POE1CN_EXPECT_PASSIVE_NODES', 116),
    treeJewels: envNum('POE1CN_EXPECT_TREE_JEWELS', 7),
    warehouseItems: envNum('POE1CN_EXPECT_WAREHOUSE_ITEMS', 10139),
    warehouseEvents: envNum('POE1CN_EXPECT_WAREHOUSE_EVENTS', 201),
    warehouseCharacters: envNum('POE1CN_EXPECT_WAREHOUSE_CHARACTERS', 10),
    historyRows: envNum('POE1CN_EXPECT_HISTORY_ROWS', 10),
    uniques: envNum('POE1CN_EXPECT_UNIQUES', 15),
    gems: envNum('POE1CN_EXPECT_GEMS', 30)
  },
  poe2: {
    // Snapshot ids/counts rotate on every live fetch: assert a minimum and let the
    // store resolve the latest id dynamically.
    snapshotsMin: envNum('POE2_EXPECT_SNAPSHOTS_MIN', 2),
    level: envNum('POE2_EXPECT_LEVEL', 98),
    equipment: envNum('POE2_EXPECT_EQUIPMENT', 15),
    skills: envNum('POE2_EXPECT_SKILLS', 15),
    treeJewels: envNum('POE2_EXPECT_TREE_JEWELS', 6),
    talentNodes: envNum('POE2_EXPECT_TALENT_NODES', 107),
    weaponSet1: envNum('POE2_EXPECT_WEAPON_SET1', 23),
    weaponSet2: envNum('POE2_EXPECT_WEAPON_SET2', 24),
    socketed: envNum('POE2_EXPECT_SOCKETED', 15),
    totalItems: envNum('POE2_EXPECT_TOTAL_ITEMS', 36),
    ascendancyNodes: envNum('POE2_EXPECT_ASCENDANCY_NODES', 9),
    jewelSlots: envNum('POE2_EXPECT_JEWEL_SLOTS', 31),
    talentTreeNodesMin: envNum('POE2_EXPECT_TALENT_TREE_NODES_MIN', 3000),
    characterName: envStr('POE2_EXPECT_CHARACTER', '黄瓜不'),
    className: envStr('POE2_EXPECT_CLASS', 'Gemling Legionnaire'),
    league: envStr('POE2_EXPECT_LEAGUE', '周年庆巅峰挑战')
  }
};

// ── assertion harness ────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;
let skipped = 0;
const failures = [];
let currentSection = '';

function section(title) {
  currentSection = title;
  console.log(`\n── ${title} ${'─'.repeat(Math.max(0, 62 - title.length))}`);
}

function skip(label, reason) {
  skipped++;
  console.log(`  SKIP  ${label}${reason ? ` — ${reason}` : ''}`);
}

function ok(label, condition, detail = '') {
  if (condition) {
    passed++;
    console.log(`  PASS  ${label}`);
    return true;
  }
  failed++;
  const message = `${currentSection} :: ${label}${detail ? ` — ${detail}` : ''}`;
  failures.push(message);
  console.log(`  FAIL  ${label}${detail ? `\n        ${detail}` : ''}`);
  return false;
}

function eq(label, actual, expected) {
  return ok(label, Object.is(actual, expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function isStr(label, value, { nonEmpty = true } = {}) {
  const good = typeof value === 'string' && (!nonEmpty || value.length > 0);
  return ok(label, good, `expected ${nonEmpty ? 'non-empty ' : ''}string, got ${value === null ? 'null' : typeof value}`);
}

function isArr(label, value, { min = 0 } = {}) {
  const good = Array.isArray(value) && value.length >= min;
  return ok(label, good, `expected array length >= ${min}, got ${value === null ? 'null' : typeof value}`);
}

function throwsWith(label, fn, matcher) {
  try {
    fn();
  } catch (error) {
    const message = error?.message || String(error);
    return ok(label, matcher == null || matcher.test(message), `unexpected message: ${message.slice(0, 240)}`);
  }
  return ok(label, false, 'expected a throw, but nothing was thrown');
}

function isArrayOfObjects(label, value) {
  return ok(label, Array.isArray(value) && value.every((row) => row != null && typeof row === 'object'));
}

const startedAt = Date.now();
let exitCode = 0;
const modules = {};

try {
  // ── src/config.mjs ────────────────────────────────────────────────────────
  section('src/config.mjs');
  if (!has('config.mjs')) {
    skip('config.mjs tests', 'src/config.mjs missing');
  } else {
    const { loadConfig, ensureCacheDir, ROOT } = await import('../src/config.mjs');
    eq('ROOT resolves to the project directory', ROOT, root);

    const cfg = loadConfig({ reload: true });
    modules.config = cfg;
    ok('pipelineRoot is absolute', path.isAbsolute(cfg.pipelineRoot), cfg.pipelineRoot);
    ok('cacheDir is absolute', path.isAbsolute(cfg.cacheDir), cfg.cacheDir);
    ok('maxRows is clamped into 1..5000', cfg.maxRows >= 1 && cfg.maxRows <= 5000, String(cfg.maxRows));
    ok('actionTimeoutMs is at least 1000', cfg.actionTimeoutMs >= 1000, String(cfg.actionTimeoutMs));
    ok('allowActions is boolean', typeof cfg.allowActions === 'boolean');

    const previousAllow = cfg.allowActions;
    process.env.POE1CN_ALLOW_ACTIONS = '0';
    eq('POE1CN_ALLOW_ACTIONS=0 disables actions', loadConfig({ reload: true }).allowActions, false);
    delete process.env.POE1CN_ALLOW_ACTIONS;
    eq('removing POE1CN_ALLOW_ACTIONS restores allowActions', loadConfig({ reload: true }).allowActions, previousAllow);

    const previousRoot = process.env.POE1CN_ROOT;
    process.env.POE1CN_ROOT = root;
    eq('POE1CN_ROOT overrides pipelineRoot', loadConfig({ reload: true }).pipelineRoot, root);
    if (previousRoot == null) delete process.env.POE1CN_ROOT;
    else process.env.POE1CN_ROOT = previousRoot;
    loadConfig({ reload: true }); // restore the module cache

    const cacheDir = ensureCacheDir(loadConfig());
    ok('ensureCacheDir creates the cache directory', fs.existsSync(cacheDir), cacheDir);

    // PoE2 configuration block (game-2 support added 2026-12-03).
    ok('config.poe2 exists', cfg.poe2 != null && typeof cfg.poe2 === 'object');
    ok('config.poe2.enabled is boolean', typeof cfg.poe2.enabled === 'boolean', String(cfg.poe2.enabled));
    isStr('config.poe2.root is a path', cfg.poe2.root);
    ok('config.poe2.root is absolute', path.isAbsolute(cfg.poe2.root), cfg.poe2.root);
    isStr('config.poe2.treeDataDir is a path', cfg.poe2.treeDataDir);
    ok('config.poe2.treeDataDir exists on this machine', fs.existsSync(cfg.poe2.treeDataDir), cfg.poe2.treeDataDir);
    isStr('config.poe2.shareCodeFile is derived', cfg.poe2.shareCodeFile);
    ok('config.poe2.shareCodeFile lives under the PoE2 data dir', cfg.poe2.shareCodeFile.includes(path.join('poe2_cn', 'data')), cfg.poe2.shareCodeFile);
    ok('config.poe2.timeoutMs is at least 1000', cfg.poe2.timeoutMs >= 1000, String(cfg.poe2.timeoutMs));
  }

  const cfg = modules.config;
  const pipelinePresent = cfg != null && fs.existsSync(path.join(cfg.pipelineRoot, 'data', 'snapshots'));

  if (!pipelinePresent) {
    section('PoE1 pipeline data');
    skip('PoE1 pipeline data tests', 'PoE1 pipeline data directory missing');
  } else {
    // ── src/paths.mjs ───────────────────────────────────────────────────────
    section('src/paths.mjs');
    if (!has('paths.mjs')) {
      skip('paths.mjs tests', 'src/paths.mjs missing');
    } else {
      const paths = await import('../src/paths.mjs');

      const snapshots = paths.listSnapshots(cfg);
      ok('listSnapshots returns an array', Array.isArray(snapshots));
      ok('listSnapshots is newest-first', snapshots.length >= 2 ? String(snapshots[0].snapshotId) >= String(snapshots[1].snapshotId) : true);
      eq('listSnapshots length = 8', snapshots.length, EXPECTED.poe1.snapshots);
      const latest = paths.latestSnapshotId(cfg);
      eq('latestSnapshotId matches the pinned snapshot', latest, EXPECTED.poe1.latestSnapshotId);
      ok('latest snapshot directory exists', fs.existsSync(paths.snapshotDir(cfg, latest)), paths.snapshotDir(cfg, latest));

      eq('resolveSnapshotId("latest") resolves', paths.resolveSnapshotId(cfg, 'latest'), latest);
      eq('resolveSnapshotId(undefined) resolves', paths.resolveSnapshotId(cfg, undefined), latest);
      eq('resolveSnapshotId("") resolves like latest', paths.resolveSnapshotId(cfg, ''), latest);
      throwsWith('unknown snapshot id throws with the known list', () => paths.resolveSnapshotId(cfg, '20990101-000000'), /Unknown snapshot/i);

      const summary = paths.readSummary(cfg, latest);
      ok('readSummary returns an object', summary != null && typeof summary === 'object');
      eq('summary schema is 2', summary.schema, 2);
      eq('summary snapshotId matches', summary.snapshotId, latest);
      eq('summary counts.totalItems = 988', summary.counts?.totalItems, EXPECTED.poe1.items);
      eq('summary counts.stashTabs = 22', summary.counts?.stashTabs, EXPECTED.poe1.stashTabs);
      eq('summary counts.stashItems = 961', summary.counts?.stashItems, EXPECTED.poe1.stashItems);
      eq('summary counts.passiveNodes = 116', summary.counts?.passiveNodes, EXPECTED.poe1.passiveNodes);
      eq('summary counts.treeJewels = 7', summary.counts?.treeJewels, EXPECTED.poe1.treeJewels);

      const normalized = paths.readNormalizedItems(cfg, latest);
      ok('readNormalizedItems returns items array', Array.isArray(normalized?.items));
      eq('normalized items count = 988', normalized?.items?.length, EXPECTED.poe1.items);
      ok('normalized itemKeys are 64-hex', /^[0-9a-f]{64}$/.test(String(normalized.items[0]?.itemKey)));
      ok('normalized items expose locationKind', typeof normalized.items[0]?.locationKind === 'string');

      ok('readManifest returns an object', paths.readManifest(cfg, latest) != null && typeof paths.readManifest(cfg, latest) === 'object');
      eq('latest snapshot raw data is available uncompressed', paths.rawDataStatus(cfg, latest).available, true);

      const session = paths.sessionStatus(cfg);
      ok('sessionStatus.hasPoesessid is boolean', typeof session.hasPoesessid === 'boolean');
      ok('sessionStatus never includes the raw cookie value', !JSON.stringify(session).match(/POESESSID=[0-9a-f]{8,}/i));
      ok('sessionStatus.hasPoetoken is boolean', typeof session.hasPoetoken === 'boolean');

      isArrayOfObjects('history rows parse as JSONL objects', paths.readHistoryRows(cfg, 'character'));
      eq('character history rows = 8', paths.readHistoryRows(cfg, 'character').length, EXPECTED.poe1.historyRows);
      ok('item history rows parse as JSONL objects', Array.isArray(paths.readHistoryRows(cfg, 'items')));

      const translate = paths.translateStatus(cfg);
      ok('translateStatus returns an object', translate != null && typeof translate === 'object');
      ok('translateStatus.installed is boolean', typeof translate.installed === 'boolean');

      const report = paths.reportInfo(cfg);
      ok('reportInfo reports the pipeline reports directory', typeof report === 'object' && 'latestPath' in report);
      ok('pobInfo reports the pipeline pob directory', typeof paths.pobInfo(cfg) === 'object' && Array.isArray(paths.pobInfo(cfg).files));
    }

    // ── src/warehouse.mjs ───────────────────────────────────────────────────
    section('src/warehouse.mjs');
    if (!has('warehouse.mjs')) {
      skip('warehouse.mjs tests', 'src/warehouse.mjs missing');
    } else {
      const wh = await import('../src/warehouse.mjs');

      // read-only guard: accepted statements
      eq('accepts plain SELECT', wh.validateReadOnlySql('SELECT 1').toUpperCase(), 'SELECT 1');
      eq('accepts WITH ... SELECT', wh.validateReadOnlySql('WITH x AS (SELECT 1) SELECT * FROM x').startsWith('WITH'), true);
      eq('strips one trailing semicolon', wh.validateReadOnlySql('SELECT 1;'), 'SELECT 1');
      eq('accepts lowercase select', wh.validateReadOnlySql('  select 1  '), 'select 1');
      eq('accepts columns named delete/update', wh.validateReadOnlySql('SELECT delete_flag, updated_at FROM items').startsWith('SELECT'), true);

      // read-only guard: rejected statements
      throwsWith('rejects INSERT', () => wh.validateReadOnlySql('INSERT INTO items VALUES (1)'), /read-only|SELECT/i);
      throwsWith('rejects UPDATE', () => wh.validateReadOnlySql('UPDATE items SET ilvl = 1'), /read-only|SELECT/i);
      throwsWith('rejects DELETE', () => wh.validateReadOnlySql('DELETE FROM items'), /read-only|SELECT/i);
      throwsWith('rejects DROP', () => wh.validateReadOnlySql('DROP TABLE items'), /read-only|SELECT/i);
      throwsWith('rejects PRAGMA', () => wh.validateReadOnlySql('PRAGMA table_info(items)'), /read-only|SELECT/i);
      throwsWith('rejects ATTACH', () => wh.validateReadOnlySql("ATTACH DATABASE 'x.db' AS x"), /read-only|SELECT/i);
      throwsWith('rejects multiple statements', () => wh.validateReadOnlySql('SELECT 1; DROP TABLE items'), /single statement|read-only/i);
      throwsWith('rejects -- comments', () => wh.validateReadOnlySql('SELECT 1 -- hi'), /comment/i);
      throwsWith('rejects /* */ comments', () => wh.validateReadOnlySql('SELECT 1 /* hi */'), /comment/i);
      throwsWith('rejects empty SQL', () => wh.validateReadOnlySql('   '), /required/i);
      throwsWith('rejects non-string null SQL', () => wh.validateReadOnlySql(null), /required/i);

      const schema = wh.warehouseSchema();
      eq('warehouseSchema lists 5 tables', Object.keys(schema.tables).length, 5);
      for (const table of ['snapshots', 'characters', 'items', 'events', 'prices']) {
        ok(`warehouseSchema has table ${table}`, Array.isArray(schema.tables[table]));
      }

      const warehouseStatus = wh.warehouseStatus(cfg);
      ok('warehouseStatus.ok', warehouseStatus.ok === true, `dbPath ${warehouseStatus.dbPath}`);
      eq('warehouseStatus.items = 7891', warehouseStatus.items, EXPECTED.poe1.warehouseItems);
      eq('warehouseStatus.events = 34', warehouseStatus.events, EXPECTED.poe1.warehouseEvents);
      eq('warehouseStatus.characters = 8', warehouseStatus.characters, EXPECTED.poe1.warehouseCharacters);
      eq('warehouseStatus.snapshots = 8', warehouseStatus.snapshots, EXPECTED.poe1.snapshots);
      ok('warehouseStatus.dbBytes > 0', warehouseStatus.dbBytes > 0, String(warehouseStatus.dbBytes));
      isStr('warehouseStatus.lastUpdate present', warehouseStatus.lastUpdate);

      const count = wh.queryWarehouse(cfg, { sql: 'SELECT COUNT(*) AS n FROM items' });
      ok('queryWarehouse returns columns', Array.isArray(count.columns) && count.columns.length === 1, JSON.stringify(count.columns));
      eq('queryWarehouse total warehouse items = 7891', Number(count.rows[0]?.n), EXPECTED.poe1.warehouseItems);
      eq('queryWarehouse not truncated for one row', count.truncated, false);
      eq('queryWarehouse total rows = 1 (COUNT returns one row)', count.total, 1);

      const latestCount = wh.queryWarehouse(cfg, {
        sql: 'SELECT COUNT(*) AS n FROM items WHERE snapshotId=(SELECT MAX(snapshotId) FROM snapshots)'
      });
      eq('latest snapshot has 988 warehouse rows', Number(latestCount.rows[0]?.n), EXPECTED.poe1.items);

      const limited = wh.queryWarehouse(cfg, { sql: 'SELECT itemKey FROM items', limit: 3 });
      eq('queryWarehouse honours limit', limited.rows.length, 3);
      eq('queryWarehouse flags truncation', limited.truncated, true);
      eq('queryWarehouse maxRows respects the config default', limited.maxRows >= 3, true);

      const tabs = wh.queryWarehouse(cfg, {
        sql: 'SELECT tabName, COUNT(*) AS n FROM items WHERE snapshotId=(SELECT MAX(snapshotId) FROM snapshots) GROUP BY tabName ORDER BY n DESC'
      });
      const tabCounts = wh.queryWarehouse(cfg, {
        sql: 'SELECT COUNT(DISTINCT tabName) AS n FROM items WHERE snapshotId=(SELECT MAX(snapshotId) FROM snapshots) AND tabName IS NOT NULL'
      });
      const namedGroups = tabs.rows.filter((row) => row.tabName != null);
      eq('named warehouse tab groups = distinct non-null tabName count', namedGroups.length, Number(tabCounts.rows[0]?.n));
      ok('warehouse tab grouping includes the null-tabName group for equipment/inventory', tabs.rows.some((row) => row.tabName == null));
      ok('warehouse tab grouping covers the 16 non-empty stash tabs', tabs.rows.length >= 16, String(tabs.rows.length));
      ok('warehouse tab grouping columns include tabName', tabs.columns.includes('tabName'), JSON.stringify(tabs.columns));

      throwsWith(
        'queryWarehouse rejects mutations end-to-end',
        () => wh.queryWarehouse(cfg, { sql: 'DELETE FROM items' }),
        /read-only|SELECT/i
      );
      eq('warehouse events table has 34 rows', wh.queryWarehouse(cfg, { sql: 'SELECT COUNT(*) AS n FROM events' }).rows[0]?.n, EXPECTED.poe1.warehouseEvents);
    }

    // ── src/data.mjs ────────────────────────────────────────────────────────
    section('src/data.mjs');
    if (!has('data.mjs')) {
      skip('data.mjs tests', 'src/data.mjs not present');
    } else {
      const data = await import('../src/data.mjs');
      const exercise = await dataTestPlan(data, cfg);
      if (exercise.skips) for (const [label, reason] of exercise.skips) skip(label, reason);
    }
  }

  // ── src/poe2/store.mjs + src/poe2/talent.mjs (PoE2, offline) ─────────────
  section('src/poe2 (store + talent, local files only)');
  const poe2Enabled = cfg != null && cfg.poe2 != null && cfg.poe2.enabled === true;
  const poe2DataPresent = poe2Enabled && fs.existsSync(path.join(cfg.poe2.root, 'data', 'snapshots'));
  if (!poe2Enabled) {
    skip('PoE2 module tests', 'config.poe2.enabled is false');
  } else if (!poe2DataPresent) {
    skip('PoE2 module tests', 'PoE2 snapshot store is empty: ' + path.join(cfg.poe2.root, 'data', 'snapshots'));
  } else if (!has('poe2/store.mjs')) {
    skip('PoE2 module tests', 'src/poe2/store.mjs missing');
  } else {
    await poe2TestPlan(cfg);
  }
} catch (error) {
  failed++;
  failures.push(`harness crashed: ${error?.stack || error}`);
  console.error(`\nFATAL: ${error?.stack || error}`);
  exitCode = 1;
}

// ── PoE1 data.mjs behaviour tests ───────────────────────────────────────────
async function dataTestPlan(data, cfg) {
  const skips = [];

  // ── resolveSnapshot ─────────────────────────────────────────────────────
  const snap = data.resolveSnapshot(cfg, 'latest');
  eq('resolveSnapshot snapshotId = pinned latest', snap.snapshotId, EXPECTED.poe1.latestSnapshotId);
  eq('resolveSnapshot returns 988 normalized items', snap.items.length, EXPECTED.poe1.items);
  ok('resolveSnapshot items carry locationKind', typeof snap.items[0]?.locationKind === 'string');
  ok('resolveSnapshot exposes rawStatus.available', snap.rawStatus?.available === true);
  throwsWith('resolveSnapshot rejects an unknown snapshot', () => data.resolveSnapshot(cfg, '20990101-000000'), /Unknown snapshot/i);

  // ── summarizeItem ───────────────────────────────────────────────────────
  const summary = data.summarizeItem(snap.items[0]);
  for (const key of ['itemKey', 'locationKind', 'rarity', 'name', 'typeLine', 'ilvl', 'corrupted', 'links', 'stackSize', 'modsText']) {
    ok(`summarizeItem has ${key}`, key in summary);
  }
  ok('summarizeItem omits modsText with withMods=false', !('modsText' in data.summarizeItem(snap.items[0], { withMods: false })));

  // ── searchItems ─────────────────────────────────────────────────────────
  const all = data.searchItems(cfg, {});
  eq('searchItems {} total = 988', all.total, EXPECTED.poe1.items);
  eq('searchItems {} default count = 50 (limit)', all.count, 50);
  eq('searchItems {} returns 50 rows', all.items.length, 50);
  eq('searchItems limit=3 returns 3 rows', data.searchItems(cfg, { limit: 3 }).items.length, 3);
  eq('searchItems limit is clamped to maxRows', data.searchItems(cfg, { limit: 99999 }).items.length, Math.min(EXPECTED.poe1.items, cfg.maxRows));

  eq('searchItems kind=equipment total = 17', data.searchItems(cfg, { kind: 'equipment' }).total, EXPECTED.poe1.equipment);
  eq('searchItems kind=inventory total = 3', data.searchItems(cfg, { kind: 'inventory' }).total, EXPECTED.poe1.inventory);
  eq('searchItems kind=tree total = 7', data.searchItems(cfg, { kind: 'tree' }).total, EXPECTED.poe1.treeJewels);
  eq('searchItems kind=stash total = 961', data.searchItems(cfg, { kind: 'stash' }).total, EXPECTED.poe1.stashItems);
  ok('searchItems kind filter is exclusive', data.searchItems(cfg, { kind: 'stash' }).items.every((item) => item.locationKind === 'stash'));

  const uniques = data.searchItems(cfg, { rarity: 'unique' });
  eq('searchItems rarity=unique total = 10', uniques.total, EXPECTED.poe1.uniques);
  ok('searchItems rarity filter is exclusive', uniques.items.every((item) => item.rarity === 'unique'));

  const highIlvl = data.searchItems(cfg, { minIlvl: 80, limit: 5 });
  ok('searchItems minIlvl filters out low ilvl', highIlvl.items.every((item) => item.ilvl >= 80));
  ok('searchItems minIlvl keeps matching items', highIlvl.total > 0);
  const lowIlvl = data.searchItems(cfg, { maxIlvl: 0, limit: 5 });
  ok('searchItems maxIlvl filters out high ilvl', lowIlvl.items.every((item) => item.ilvl <= 0));

  // Text search against real data: a unique item name (single match expected).
  const uniqueNamed = uniques.items.find((item) => item.name && item.name.length > 0);
  const byUniqueName = data.searchItems(cfg, { text: uniqueNamed.name });
  ok('searchItems text: unique name finds the item', byUniqueName.items.some((item) => item.itemKey === uniqueNamed.itemKey));
  ok('searchItems text: matchedLines populated', byUniqueName.items.some((item) => Array.isArray(item.matchedLines) && item.matchedLines.length > 0));

  // Regex search over the same name (escape it so it stays a literal).
  const byRegex = data.searchItems(cfg, { text: uniqueNamed.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '.*', regex: true });
  ok('searchItems regex finds the unique item', byRegex.items.some((item) => item.itemKey === uniqueNamed.itemKey));
  throwsWith('searchItems rejects an invalid regex', () => data.searchItems(cfg, { text: '(', regex: true }), /Invalid regular expression/i);

  // Stash tab filter by index and by name.
  const tabs = data.getTabs(cfg, {});
  const biggest = [...tabs.tabs].sort((a, b) => b.itemCount - a.itemCount)[0];
  const byTabIndex = data.searchItems(cfg, { tab: biggest.index, limit: 5 });
  eq('searchItems tab=<index> total matches that tab itemCount', byTabIndex.total, biggest.itemCount);
  ok('searchItems tab=<index> returns only that tab', byTabIndex.items.every((item) => item.tabIndex === biggest.index));
  const namedTab = tabs.tabs.find((tab) => tab.name != null && tab.itemCount > 0);
  const byTabName = data.searchItems(cfg, { tab: namedTab.name, limit: 5 });
  eq('searchItems tab=<name substring> total matches that tab itemCount', byTabName.total, namedTab.itemCount);
  ok('searchItems tab=<name> returns items from tabs whose name contains it', byTabName.items.every((item) => String(item.tabName || '').includes(namedTab.name)));

  // ── getItem ─────────────────────────────────────────────────────────────
  const firstItem = snap.items[0];
  const item = data.getItem(cfg, { itemKey: firstItem.itemKey });
  eq('getItem echoes the snapshotId', item.snapshotId, snap.snapshotId);
  eq('getItem returns the requested itemKey', item.item.itemKey, firstItem.itemKey);
  ok('getItem keeps the normalized detail fields', Array.isArray(item.item.gems) && Array.isArray(item.item.explicitMods) && Array.isArray(item.item.implicitMods));
  isStr('getItem exposes rawPath', item.item.rawPath);
  ok('getItem attaches raw endpoint data for equipment', item.item.raw != null && typeof item.item.raw === 'object');

  const byText = data.getItem(cfg, { text: uniqueNamed.name });
  eq('getItem by unique text resolves the same itemKey', byText.item.itemKey, uniqueNamed.itemKey);
  throwsWith('getItem by unknown text throws', () => data.getItem(cfg, { text: '不存在的物品名字xyz' }), /No item matched/i);
  throwsWith('getItem by unknown itemKey throws', () => data.getItem(cfg, { itemKey: '0'.repeat(64) }), /Item not found/i);
  throwsWith('getItem by ambiguous text throws with match count', () => data.getItem(cfg, { text: '之' }), /matched \d+ items/i);

  // ── getCharacter ────────────────────────────────────────────────────────
  const character = data.getCharacter(cfg, {});
  eq('getCharacter counts.totalItems = 988', character.counts.totalItems, EXPECTED.poe1.items);
  eq('getCharacter counts.equipment = 17', character.counts.equipment, EXPECTED.poe1.equipment);
  eq('getCharacter equipment list = 17', character.equipment.length, EXPECTED.poe1.equipment);
  ok('getCharacter equipment rows expose slots', character.equipment.every((entry) => typeof entry.slot === 'string'));
  eq('getCharacter gems list = 30', character.gems.length, EXPECTED.poe1.gems);
  eq('getCharacter passives.nodeCount = 116', character.passives.nodeCount, EXPECTED.poe1.passiveNodes);
  eq('getCharacter passives.treeJewelCount = 7', character.passives.treeJewelCount, EXPECTED.poe1.treeJewels);
  eq('getCharacter passives.masteryEffectCount = 6', character.passives.masteryEffectCount, 6);
  ok('getCharacter warnings is an array of strings', Array.isArray(character.warnings) && character.warnings.every((warning) => typeof warning === 'string'));
  ok('getCharacter without includeItems has no modsText', !('modsText' in character.equipment[0]));
  const characterWithMods = data.getCharacter(cfg, { includeItems: true });
  ok('getCharacter includeItems adds modsText', Array.isArray(characterWithMods.equipment[0]?.modsText));

  // ── getTabs / getTabItems ───────────────────────────────────────────────
  eq('getTabs numTabs = 22', tabs.numTabs, EXPECTED.poe1.stashTabs);
  eq('getTabs metadataCount = 18', tabs.metadataCount, EXPECTED.poe1.stashTabMetadata);
  eq('getTabs stashItems = 961', tabs.stashItems, EXPECTED.poe1.stashItems);
  eq('getTabs tabs array length = 22', tabs.tabs.length, EXPECTED.poe1.stashTabs);
  eq('getTabs sum of itemCount = 961', tabs.tabs.reduce((sum, tab) => sum + tab.itemCount, 0), EXPECTED.poe1.stashItems);
  const nullNameIndexes = tabs.tabs.filter((tab) => tab.name == null).map((tab) => tab.index).sort((a, b) => a - b);
  eq('getTabs null names are the 1st-gen-incompatible tabs', JSON.stringify(nullNameIndexes), JSON.stringify([17, 18, 19, 21]));

  const tabItems = data.getTabItems(cfg, { tab: biggest.index, limit: 5 });
  eq('getTabItems total = tab itemCount', tabItems.total, biggest.itemCount);
  eq('getTabItems honours limit', tabItems.items.length, 5);
  ok('getTabItems returns stash items only', tabItems.items.every((entry) => entry.locationKind === 'stash'));
  eq('getTabItems echoes the tab request', tabItems.tab, biggest.index);
  const tabByName = data.getTabItems(cfg, { tab: namedTab.name, limit: 1 });
  eq('getTabItems by name total = tab itemCount', tabByName.total, namedTab.itemCount);
  throwsWith('getTabItems without tab throws', () => data.getTabItems(cfg, {}), /tab is required/i);

  // ── getPassives (async: local PoB 3_30 tree data) ───────────────────────
  const passives = await data.getPassives(cfg, {});
  eq('getPassives nodeCount = 116', passives.nodeCount, EXPECTED.poe1.passiveNodes);
  eq('getPassives hashes length = 116', passives.hashes.length, EXPECTED.poe1.passiveNodes);
  eq('getPassives hashesEx length = 9', passives.hashesEx.length, 9);
  eq('getPassives jewels length = 7', passives.jewels.length, EXPECTED.poe1.treeJewels);
  eq('getPassives masteryEffects count = 6', Object.keys(passives.masteryEffects).length, 6);
  ok('getPassives cluster array populated', Array.isArray(passives.cluster) && passives.cluster.length === 2);
  ok('getPassives cluster notables resolved', passives.cluster.some((entry) => Array.isArray(entry.notables) && entry.notables.length > 0));
  eq('getPassives nodes array length = 116', passives.nodes.length, EXPECTED.poe1.passiveNodes);
  eq('getPassives rawPassivesAvailable = true', passives.rawPassivesAvailable, true);
  const treeMissing = (passives.warnings || []).some((warning) => /tree\.mjs unavailable/i.test(warning));
  if (treeMissing) {
    skips.push(['getPassives node names', 'src/tree.mjs not available']);
  } else {
    ok('getPassives resolves node names from PoB tree data', passives.nodes.filter((node) => node.missing !== true).length === EXPECTED.poe1.passiveNodes);
    ok('getPassives node names are non-empty strings', passives.nodes.every((node) => typeof node.name === 'string' && node.name.length > 0));
    ok('getPassives resolved nodes carry stats arrays', passives.nodes.every((node) => Array.isArray(node.stats)));
    eq('getPassives has no warnings', passives.warnings.length, 0);
  }
  const passivesNoNames = await data.getPassives(cfg, { resolveNames: false });
  eq('getPassives resolveNames=false keeps nodeCount', passivesNoNames.nodeCount, EXPECTED.poe1.passiveNodes);
  ok(
    'getPassives resolveNames=false does not resolve node names',
    passivesNoNames.nodes == null ||
      passivesNoNames.nodes.length === 0 ||
      passivesNoNames.nodes.every((node) => node.missing === true)
  );

  // ── getHistory ──────────────────────────────────────────────────────────
  const characterHistory = data.getHistory(cfg, {});
  eq('getHistory without filter is character kind', characterHistory.kind, 'character');
  eq('getHistory character total = 8 snapshots', characterHistory.total, EXPECTED.poe1.historyRows);
  eq('getHistory character rows = 8', characterHistory.rows.length, EXPECTED.poe1.historyRows);
  ok('getHistory character rows carry level/passiveNodeCount', characterHistory.rows.every((row) => typeof row.level === 'number' && typeof row.passiveNodeCount === 'number'));
  eq('getHistory character rows capped by limit', data.getHistory(cfg, { limit: 2 }).rows.length, 2);
  const itemHistory = data.getHistory(cfg, { itemKey: firstItem.itemKey });
  eq('getHistory with itemKey is item kind', itemHistory.kind, 'item');
  ok('getHistory item events is an array', Array.isArray(itemHistory.events));
  eq('getHistory item filters echo the itemKey', itemHistory.filters.itemKey, firstItem.itemKey);

  // ── getStatus ───────────────────────────────────────────────────────────
  const status = data.getStatus(cfg);
  eq('getStatus snapshots = 8', status.snapshots, EXPECTED.poe1.snapshots);
  eq('getStatus latest.snapshotId = pinned latest', status.latest.snapshotId, EXPECTED.poe1.latestSnapshotId);
  eq('getStatus latest.counts.equipment = 17', status.latest.counts.equipment, EXPECTED.poe1.equipment);
  eq('getStatus actionsEnabled reflects config', status.actionsEnabled, Boolean(cfg.allowActions));
  ok('getStatus session never leaks the cookie', !JSON.stringify(status.session).match(/POESESSID=[0-9a-f]{8,}/i));
  eq('getStatus warehouse.items = 7891', status.warehouse.items, EXPECTED.poe1.warehouseItems);
  eq('getStatus warehouse.snapshots = 8', status.warehouse.snapshots, EXPECTED.poe1.snapshots);
  eq('getStatus report.latestPath points at reports/latest.html', status.report.latestPath != null, true);
  ok('getStatus pob lists the exported build', Array.isArray(status.pob.files) && status.pob.files.length >= 1);
  ok('getStatus treeDataPresent is boolean', typeof status.treeDataPresent === 'boolean');

  return { skips };
}

// ── PoE2 store + talent behaviour tests (offline: local JSON/JSONL only) ────
async function poe2TestPlan(cfg) {
  const store = await import('../src/poe2/store.mjs');
  const talent = await import('../src/poe2/talent.mjs');
  const exp = EXPECTED.poe2;

  // ── paths / index / latest ──────────────────────────────────────────────
  const dataDir = store.poe2DataDir(cfg);
  ok('poe2DataDir is under the configured root', dataDir.startsWith(cfg.poe2.root), dataDir);
  ok('poe2DataDir exists', fs.existsSync(dataDir), dataDir);

  const index = store.readPoe2Index(cfg);
  eq('readPoe2Index schema = 1', index.schema, 1);
  eq('readPoe2Index game = poe2', index.game, 'poe2');
  isArr('readPoe2Index snapshots array', index.snapshots);
  ok('PoE2 has at least 2 local snapshots', index.snapshots.length >= exp.snapshotsMin, `got ${index.snapshots.length}, min ${exp.snapshotsMin}`);
  const listed = store.listPoe2Snapshots(cfg);
  ok('listPoe2Snapshots is newest-first', listed.length >= 2 ? String(listed[0].snapshotId) >= String(listed[1].snapshotId) : true);

  const latestId = store.latestPoe2SnapshotId(cfg);
  isStr('latestPoe2SnapshotId is non-empty', latestId);
  ok('latest PoE2 snapshot dir exists', fs.existsSync(store.poe2SnapshotDir(cfg, latestId)), store.poe2SnapshotDir(cfg, latestId));
  eq('latest id = newest index entry', latestId, listed[0].snapshotId);
  const latestFile = fs.readFileSync(store.poe2LatestPath(cfg), 'utf8').trim();
  eq('data/latest.txt points at the latest snapshot', latestFile, latestId);
  throwsWith('resolvePoe2SnapshotId(unknown) throws', () => store.resolvePoe2SnapshotId(cfg, 'do-not-exist-000000'), /Unknown PoE2 snapshot/i);

  // ── summary / character / counts ────────────────────────────────────────
  const snap = store.readPoe2Snapshot(cfg, 'latest');
  eq('readPoe2Snapshot("latest") snapshotId', snap.snapshotId, latestId);
  eq('summary.game = poe2', snap.summary.game, 'poe2');
  eq('summary.snapshotId matches the store', snap.summary.snapshotId, latestId);
  ok('summary has a generatedAt timestamp', typeof snap.summary.generatedAt === 'string' && snap.summary.generatedAt.length > 0);
  const character = snap.summary.character || {};
  eq('PoE2 character name', character.name, exp.characterName);
  eq('PoE2 character level = 98', character.level, exp.level);
  eq('PoE2 character class = Gemling Legionnaire', character.className, exp.className);
  eq('PoE2 character league', character.league, exp.league);
  isStr('PoE2 account name present', snap.summary.account?.name);
  const counts = snap.summary.counts || {};
  eq('PoE2 counts.equipment = 15', counts.equipment, exp.equipment);
  eq('PoE2 counts.skills = 15', counts.skills, exp.skills);
  eq('PoE2 counts.treeJewels = 6', counts.treeJewels, exp.treeJewels);
  eq('PoE2 counts.talentNodes = 107', counts.talentNodes, exp.talentNodes);
  eq('PoE2 counts.weaponSet1Nodes = 23', counts.weaponSet1Nodes, exp.weaponSet1);
  eq('PoE2 counts.weaponSet2Nodes = 24', counts.weaponSet2Nodes, exp.weaponSet2);
  eq('PoE2 counts.socketedItems = 15', counts.socketedItems, exp.socketed);
  eq('PoE2 counts.totalItems = 36', counts.totalItems, exp.totalItems);
  ok('PoE2 profile.totalTalentCount >= 100', Number(snap.summary.profile?.totalTalentCount) >= 100, String(snap.summary.profile?.totalTalentCount));
  ok('PoE2 profile.assignedTalentCount > 0', Number(snap.summary.profile?.assignedTalentCount) > 0, String(snap.summary.profile?.assignedTalentCount));

  // ── flat item rows ──────────────────────────────────────────────────────
  const items = snap.items;
  eq('PoE2 items total = 36', items.length, exp.totalItems);
  const byKind = { equipment: 0, socketed: 0, tree: 0 };
  for (const item of items) byKind[item.locationKind] = (byKind[item.locationKind] || 0) + 1;
  eq('PoE2 items kind=equipment = 15', byKind.equipment, exp.equipment);
  eq('PoE2 items kind=socketed = 15', byKind.socketed, exp.socketed);
  eq('PoE2 items kind=tree = 6', byKind.tree, exp.treeJewels);
  ok('PoE2 itemKeys are unique 64-hex ids', new Set(items.map((item) => item.itemKey)).size === items.length && items.every((item) => /^[0-9a-f]{64}$/.test(String(item.itemKey))));
  ok('PoE2 equipment rows carry a slot', items.filter((item) => item.locationKind === 'equipment').every((item) => typeof item.slot === 'string' && item.slot.length > 0));
  ok(
    'PoE2 socketed rows carry parentItemKey + socketIndex',
    items.filter((item) => item.locationKind === 'socketed').every((item) => typeof item.parentItemKey === 'string' && Number.isInteger(item.socketIndex))
  );
  ok(
    'PoE2 tree jewel rows carry PassiveJewel_N socket ids',
    items.filter((item) => item.locationKind === 'tree').every((item) => /^PassiveJewel_\d+$/.test(String(item.socketId)))
  );
  ok('PoE2 equipment rows have skills summary', Array.isArray(snap.summary.skills) && snap.summary.skills.length === exp.skills);
  ok('PoE2 every skill has a name', snap.summary.skills.every((skill) => typeof skill.name === 'string' && skill.name.length > 0));
  isArr('PoE2 jewels rows', snap.summary.jewels, { min: exp.treeJewels });
  eq('PoE2 jewels rows length = 6', snap.summary.jewels.length, exp.treeJewels);
  ok('PoE2 jewels carry socketId + itemKey', snap.summary.jewels.every((jewel) => typeof jewel.socketId === 'string' && typeof jewel.itemKey === 'string'));

  // ── talents (raw + resolved) ────────────────────────────────────────────
  const talents = snap.summary.talents || {};
  eq('PoE2 talents.hashes = 107', (talents.hashes || []).length, exp.talentNodes);
  eq('PoE2 talents.specialisations.set1 = 23', ((talents.specialisations || {}).set1 || []).length, exp.weaponSet1);
  eq('PoE2 talents.specialisations.set2 = 24', ((talents.specialisations || {}).set2 || []).length, exp.weaponSet2);
  ok('PoE2 talents.jewelData is an object', talents.jewelData != null && typeof talents.jewelData === 'object');
  ok('PoE2 talents.skillOverrides has entries', Object.keys(talents.skillOverrides || {}).length > 0);
  ok('PoE2 talents.questStats is an array', Array.isArray(talents.questStats));

  const resolved = await talent.resolveTalents(cfg, {
    hashes: talents.hashes || [],
    set1: (talents.specialisations || {}).set1 || [],
    set2: (talents.specialisations || {}).set2 || [],
    skillOverrides: talents.skillOverrides || {},
    jewelData: talents.jewelData || {},
    jewels: snap.summary.jewels || []
  });
  eq('talent.resolveTalents available = true', resolved.available, true);
  eq('resolved talent nodes = 107', resolved.nodes.length, exp.talentNodes);
  ok('resolved talent nodes all have names', resolved.nodes.every((node) => typeof node.name === 'string' && node.name.length > 0));
  ok('resolved talent nodes carry stats arrays', resolved.nodes.every((node) => Array.isArray(node.stats)));
  eq('resolved weaponSet1 nodes = 23', resolved.weaponSet1.length, exp.weaponSet1);
  eq('resolved weaponSet2 nodes = 24', resolved.weaponSet2.length, exp.weaponSet2);
  ok('resolved ascendancy groups Gemling Legionnaire', resolved.ascendancy?.nodes?.length === exp.ascendancyNodes && resolved.ascendancy?.classes?.[exp.className] != null, JSON.stringify(Object.keys(resolved.ascendancy?.byAscendancy || {})));
  ok(
    'resolved ascendancy nodes carry ascendancyName',
    (resolved.ascendancy?.nodes || []).some((node) => node.ascendancyName === exp.className)
  );
  eq('resolved talents unknown ids = 0', resolved.unknown.length, 0);
  eq('resolved talents warnings = 0', resolved.warnings.length, 0);
  ok('resolved nodes expose id/name/stats/isNotable', resolved.nodes.every((node) => Number.isFinite(Number(node.id)) && 'isNotable' in node));
  ok('resolved nodes include the character ascendancy', resolved.nodes.some((node) => node.ascendancyName === exp.className));

  const talentStatus = talent.talentStatus(cfg);
  eq('talentStatus.ok = true', talentStatus.ok, true);
  eq('talentStatus.version = 0_5', talentStatus.version, '0_5');
  ok('talentStatus.nodeCount > 3000', talentStatus.nodeCount > exp.talentTreeNodesMin, String(talentStatus.nodeCount));
  ok('talentStatus.ascendancyNodeCount > 0', talentStatus.ascendancyNodeCount > 0, String(talentStatus.ascendancyNodeCount));
  eq('talentStatus.jewelSlots = 31', talentStatus.jewelSlots, exp.jewelSlots);
  ok('talentStatus.classCount = 8', talentStatus.classCount === 8, String(talentStatus.classCount));

  // ── storage / history ───────────────────────────────────────────────────
  ok('PoE2 raw responses stored (7 endpoints)', snap.rawStatus.available === true && snap.rawStatus.files.length === 7, `files=${snap.rawStatus.files.length}`);
  ok('PoE2 raw bytes > 0', snap.rawStatus.bytes > 0, String(snap.rawStatus.bytes));
  const characterHistory = store.readPoe2History(cfg, 'character');
  ok('PoE2 character history rows >= snapshots', characterHistory.length >= exp.snapshotsMin, `${characterHistory.length} rows`);
  eq('PoE2 character history last row is the latest snapshot', characterHistory[characterHistory.length - 1]?.snapshotId, latestId);
  eq('PoE2 character history last row level = 98', characterHistory[characterHistory.length - 1]?.level, exp.level);
  const itemHistory = store.readPoe2History(cfg, 'items');
  ok('PoE2 item history is an array', Array.isArray(itemHistory));
  ok('PoE2 item history rows carry event/itemKey', itemHistory.every((row) => typeof row.event === 'string' && typeof row.itemKey === 'string'));
  throwsWith('readPoe2History(unknown) throws', () => store.readPoe2History(cfg, 'nope'), /Unknown PoE2 history file/i);
}

const elapsedMs = Date.now() - startedAt;
const checks = passed + failed;
console.log(`\n${'═'.repeat(70)}`);
if (failed === 0) {
  console.log(`PASS  ${checks} checks, ${passed} passed, ${skipped} skipped — ${elapsedMs} ms`);
} else {
  console.log(`FAIL  ${checks} checks, ${passed} passed, ${failed} failed, ${skipped} skipped — ${elapsedMs} ms`);
  for (const failure of failures) console.log(`  ✗ ${failure}`);
  exitCode = 1;
}
process.exit(exitCode);
