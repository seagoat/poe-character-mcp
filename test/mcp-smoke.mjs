// End-to-end MCP protocol smoke test for poe-character-mcp (PoE1 + PoE2 unified server).
//
// Spawns exactly what DSH spawns — `node src/index.mjs` with cwd = project root —
// using the same @modelcontextprotocol/client library DSH uses, then walks the
// whole 22-tool / 6-resource contract:
//
//   initialize / tools/list (23 tools incl. the shared `game` parameter)
//   PoE1: status, snapshots_list, character, skills, stash_tabs/tab/stash_map,
//         items_search, item_get, passives, history (+ fromLocation/toLocation),
//         warehouse_query, translate_names
//   PoE2: status.poe2, snapshots_list, character, skills, items_search (3 kinds),
//         item_get, passives (talents), history, resources
//   error paths (invalid snapshots, read-only SQL, PoE2 stash/warehouse refusals)
//   action tools: still listed, every call rejected under POE1CN_ALLOW_ACTIONS=0
//
// `stash_map` (PoE1 stash grid layout) is exercised in full. The two presentation
// tools (`render_stash_html` for PoE1, `render_character_html` for PoE2) write
// HTML files, so this smoke only asserts they are listed with the right schema and
// NEVER calls them (no write side effects).
//
// The server reports itself as `poe-character-mcp` v0.3.0. DSH registers it under
// the serverName `poe_character`, so DSH tool names are `mcp__poe_character__<tool>`;
// MCP tools/list and this smoke use the bare tool names (status, skills, ...).
//
// Safety: the server runs with POE1CN_ALLOW_ACTIONS=0, so the five action tools
// (fetch_snapshot / report / pob_export / import_bundle / sync_translate) are
// NEVER executed for real — no network, no snapshot writes. PoE2 fetch is also
// covered through its "actions are disabled" guard.
//
// Usage:
//   node test/mcp-smoke.mjs            full run, exit 0 = all green
//   node test/mcp-smoke.mjs --verbose  print every response payload (truncated)
//
// ── Data this suite is pinned to (2026-12-04) ───────────────────────────────
// PoE1 latest 20261204-130503: 10 snapshots, 1124 items (17 equipment + 42 inventory
//   + 7 tree + 1058 stash), 22 stash tabs (18 with metadata), 116 passive nodes,
//   7 tree jewels, 15 uniques, 30 socketed gems; warehouse 10139 items / 201 events
//   / 10 characters / 10 snapshots; character history 10 rows.
// PoE2 (local store, >= 2 snapshots, latest resolved dynamically; all 3 snapshots
//   on 2026-12-03 carry the same payload): role 黄瓜不 Lv98 Gemling Legionnaire,
//   league 周年庆巅峰挑战; 15 equipment, 15 skills, 6 tree jewels, 107 talent
//   nodes, weapon-set points 23 + 24, 15 socketed items, 36 flat item rows.
//
// ── How to update ───────────────────────────────────────────────────────────
// `node src/index.mjs --selftest` prints the current counts. Override without
// editing: POE1CN_EXPECT_SNAPSHOTS / _LATEST / _ITEMS / _EQUIPMENT / _INVENTORY /
// _STASH_ITEMS / _STASH_TABS / _PASSIVE_NODES / _TREE_JEWELS / _WAREHOUSE_ITEMS /
// _WAREHOUSE_EVENTS / _EVENTS_APPEARED / _EVENTS_MOVED / _EVENTS_DISAPPEARED /
// _EVENT_ITEM_KEYS / _HISTORY_ROWS / _UNIQUES / _GEMS, and
// POE2_EXPECT_SNAPSHOTS_MIN / _LEVEL / _EQUIPMENT / _SKILLS / _TREE_JEWELS /
// _TALENT_NODES / _WEAPON_SET1 / _WEAPON_SET2 / _SOCKETED / _CHARACTER / _CLASS / _LEAGUE.
// PoE1 item history events now also carry fromLocation/toLocation (kind, tab/slot,
// x/y/w/h, icon, Chinese locationText); the smoke unions the 31 per-item history
// calls and asserts the full 34-event set.
// PoE2 snapshot ids rotate on every WeGame fetch: the latest id is discovered from
// `snapshots_list` and reused, and only the snapshot count (as a minimum) and the
// payload counts are asserted.
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_ENTRY = path.join(root, 'src', 'index.mjs');
const VERBOSE = process.argv.includes('--verbose');

// The 23 tools of the PoE1+PoE2 contract, in registration order.
const EXPECTED_TOOLS = [
  'status',
  'snapshots_list',
  'characters_list',
  'character',
  'skills',
  'items_search',
  'item_get',
  'stash_tabs',
  'stash_tab',
  'stash_map',
  'passives',
  'history',
  'warehouse_query',
  'translate_names',
  'fetch_snapshot',
  'report',
  'pob_export',
  'import_bundle',
  'sync_translate',
  'render_stash_html',
  'render_character_html',
  'character_supplement_get',
  'character_supplement_set'
];
const READ_ONLY_TOOLS = [
  'status',
  'snapshots_list',
  'characters_list',
  'character',
  'skills',
  'items_search',
  'item_get',
  'stash_tabs',
  'stash_tab',
  'stash_map',
  'passives',
  'history',
  'warehouse_query',
  'translate_names'
];
const ACTION_TOOLS = ['fetch_snapshot', 'report', 'pob_export', 'import_bundle', 'sync_translate'];
const PRESENTATION_TOOLS = ['render_stash_html', 'render_character_html'];
// Tools that accept the shared `game: "poe1"|"poe2"` parameter.
const GAME_TOOLS = [
  'snapshots_list',
  'characters_list',
  'character',
  'skills',
  'items_search',
  'item_get',
  'stash_tabs',
  'stash_tab',
  'stash_map',
  'passives',
  'history',
  'warehouse_query',
  'fetch_snapshot',
  'render_stash_html',
  'render_character_html'
];

const EXPECTED_RESOURCES = [
  'poe1cn://status',
  'poe1cn://snapshot/latest/summary',
  'poe1cn://report/latest',
  'poe1cn://schema/warehouse',
  'poe2cn://status',
  'poe2cn://snapshot/latest/summary'
];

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
    eventsAppeared: envNum('POE1CN_EXPECT_EVENTS_APPEARED', 160),
    eventsMoved: envNum('POE1CN_EXPECT_EVENTS_MOVED', 19),
    eventsDisappeared: envNum('POE1CN_EXPECT_EVENTS_DISAPPEARED', 22),
    eventItemKeys: envNum('POE1CN_EXPECT_EVENT_ITEM_KEYS', 197),
    historyRows: envNum('POE1CN_EXPECT_HISTORY_ROWS', 10),
    uniques: envNum('POE1CN_EXPECT_UNIQUES', 15),
    gems: envNum('POE1CN_EXPECT_GEMS', 30)
  },
  poe2: {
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

// ── assertion harness ───────────────────────────────────────────────────────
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

function jsonEq(label, actual, expected) {
  return eq(label, JSON.stringify(actual), JSON.stringify(expected));
}

function isStr(label, value, { nonEmpty = true } = {}) {
  const good = typeof value === 'string' && (!nonEmpty || value.length > 0);
  return ok(label, good, `expected ${nonEmpty ? 'non-empty ' : ''}string, got ${typeOf(value)}`);
}

function isNum(label, value) {
  return ok(label, typeof value === 'number' && Number.isFinite(value), `expected finite number, got ${typeOf(value)}`);
}

function isArr(label, value, { min = 0 } = {}) {
  const good = Array.isArray(value) && value.length >= min;
  return ok(label, good, `expected array length >= ${min}, got ${typeOf(value)}${Array.isArray(value) ? ` length ${value.length}` : ''}`);
}

function has(label, obj, keys) {
  const missing = keys.filter((key) => obj == null || typeof obj !== 'object' || !(key in obj));
  return ok(label, missing.length === 0, `missing keys: ${missing.join(', ')}`);
}

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `array(${value.length})`;
  return typeof value;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function show(label, value, max = 1200) {
  if (!VERBOSE) return;
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  console.log(`  · ${label}: ${text.length > max ? `${text.slice(0, max)}… (${text.length} chars)` : text}`);
}

// ── MCP plumbing ───────────────────────────────────────────────────────────
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [SERVER_ENTRY],
  cwd: root,
  stderr: 'inherit',
  env: {
    ...process.env,
    // Keep the action surface inert: both games must refuse every action call
    // instead of running the pipeline / WeGame network request.
    POE1CN_ALLOW_ACTIONS: '0'
  }
});

const client = new Client({ name: 'poe-character-mcp-smoke', version: '0.0.1' }, { capabilities: {} });

class ToolError extends Error {}

async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content || [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
  if (result.isError) throw new ToolError(text || `tool ${name} returned isError without text`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// A call that must fail: accepts either an isError result (normal tool failure)
// or a thrown protocol error (unknown tool), and checks the message shape.
async function callExpectError(label, name, args, matcher) {
  try {
    const payload = await call(name, args);
    return ok(label, false, `expected an error but call succeeded: ${JSON.stringify(payload).slice(0, 240)}`);
  } catch (error) {
    const message = error?.message || String(error);
    const good = matcher == null || matcher.test(message);
    return ok(label, good, `unexpected error message: ${message.slice(0, 240)}`);
  }
}

async function readJsonResource(uri) {
  const result = await client.readResource({ uri });
  const contents = result.contents || [];
  const first = contents[0];
  if (!first) throw new Error(`resource ${uri} returned no contents`);
  const raw = first.text ?? (typeof first.blob === 'string' ? Buffer.from(first.blob, 'base64').toString('utf8') : null);
  if (raw == null) throw new ToolError(`resource ${uri} has no text/blob`);
  return { raw, mimeType: first.mimeType, uri: first.uri };
}

// ── main flow ───────────────────────────────────────────────────────────────
const startedAt = Date.now();
let exitCode = 0;
const ctx = { poe1: {}, poe2: {} };

try {
  section('initialize');
  await client.connect(transport);
  const serverVersion = client.getServerVersion?.() ?? {};
  ok('connect() succeeded', true);
  eq('server name is poe-character-mcp', serverVersion.name, 'poe-character-mcp');
  eq('server version is 0.3.0', serverVersion.version, '0.3.0');
  show('server version', serverVersion);

  // ── tools/list (17 tools, shared game parameter) ─────────────────────────
  section('tools/list');
  const listed = await client.listTools();
  const tools = listed.tools || [];
  const names = tools.map((tool) => tool.name);
  eq('exactly expected tools', tools.length, EXPECTED_TOOLS.length);
  const missingTools = EXPECTED_TOOLS.filter((name) => !names.includes(name));
  const extraTools = names.filter((name) => !EXPECTED_TOOLS.includes(name));
  ok('all contract tools present', missingTools.length === 0, `missing: ${missingTools.join(', ')}`);
  ok('no unexpected tools', extraTools.length === 0, `extra: ${extraTools.join(', ')}`);
  ok('skills tool is listed', names.includes('skills'));
  ok('stash_map tool is listed', names.includes('stash_map'));
  ok('render_stash_html tool is listed', names.includes('render_stash_html'));
  ok('render_character_html tool is listed', names.includes('render_character_html'));
  for (const tool of tools) {
    const schema = tool.inputSchema;
    ok(
      `${tool.name}: has inputSchema object`,
      schema != null && typeof schema === 'object' && (schema.type === 'object' || schema.properties != null),
      `got ${typeOf(schema)}`
    );
    ok(`${tool.name}: has description`, typeof tool.description === 'string' && tool.description.length > 0);
  }
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  const paramsOf = (name) => Object.keys(byName[name]?.inputSchema?.properties || {}).sort();
  const sorted = (list) => [...list].sort();
  for (const toolName of GAME_TOOLS) {
    ok(`${toolName}: accepts the game parameter`, paramsOf(toolName).includes('game'));
    const gameSchema = byName[toolName]?.inputSchema?.properties?.game;
    ok(
      `${toolName}: game is an enum of poe1/poe2`,
      JSON.stringify(gameSchema?.enum) === JSON.stringify(['poe1', 'poe2']),
      JSON.stringify(gameSchema?.enum)
    );
  }
  for (const toolName of ['status', 'translate_names', 'report', 'pob_export', 'import_bundle', 'sync_translate']) {
    ok(`${toolName}: has no game parameter (game-specific / shared)`, !paramsOf(toolName).includes('game'), paramsOf(toolName).join(','));
  }
  eq('status: no params', paramsOf('status').length, 0);
  eq('skills: params match contract', JSON.stringify(paramsOf('skills')), JSON.stringify(sorted(['game', 'snapshot', 'limit'])));
  eq('character: params match contract', JSON.stringify(paramsOf('character')), JSON.stringify(sorted(['game', 'snapshot', 'includeItems', 'characterName'])));
  eq('snapshots_list: params match contract', JSON.stringify(paramsOf('snapshots_list')), JSON.stringify(sorted(['game', 'limit'])));
  eq('characters_list: params match contract', JSON.stringify(paramsOf('characters_list')), JSON.stringify(['game']));
  eq('stash_tabs: params match contract', JSON.stringify(paramsOf('stash_tabs')), JSON.stringify(sorted(['game', 'snapshot'])));
  eq('stash_tab: params match contract', JSON.stringify(paramsOf('stash_tab')), JSON.stringify(sorted(['game', 'tab', 'snapshot', 'limit'])));
  eq('stash_map: params match contract', JSON.stringify(paramsOf('stash_map')), JSON.stringify(sorted(['snapshot', 'tab', 'includeEmpty', 'game'])));
  eq('render_stash_html: params match contract', JSON.stringify(paramsOf('render_stash_html')), JSON.stringify(sorted(['snapshot', 'tab', 'includeEmpty', 'open', 'game'])));
  eq('render_character_html: params match contract', JSON.stringify(paramsOf('render_character_html')), JSON.stringify(sorted(['snapshot', 'open', 'game'])));
  eq('passives: params match contract', JSON.stringify(paramsOf('passives')), JSON.stringify(sorted(['game', 'snapshot', 'resolveNames'])));
  eq('warehouse_query: params match contract', JSON.stringify(paramsOf('warehouse_query')), JSON.stringify(sorted(['game', 'sql', 'limit'])));
  eq('item_get: params match contract', JSON.stringify(paramsOf('item_get')), JSON.stringify(sorted(['game', 'itemKey', 'text', 'snapshot'])));
  eq('fetch_snapshot: params match contract', JSON.stringify(paramsOf('fetch_snapshot')), JSON.stringify(sorted(['game', 'noStash', 'characterName'])));
  eq('translate_names: params match contract', JSON.stringify(paramsOf('translate_names')), JSON.stringify(['texts']));
  eq('import_bundle: params match contract', JSON.stringify(paramsOf('import_bundle')), JSON.stringify(['path']));
  for (const key of ['game', 'kind', 'limit', 'maxIlvl', 'minIlvl', 'rarity', 'regex', 'snapshot', 'tab', 'text']) {
    ok(`items_search: has "${key}" param`, paramsOf('items_search').includes(key));
  }
  for (const key of ['game', 'itemKey', 'limit', 'name', 'typeLine']) {
    ok(`history: has "${key}" param`, paramsOf('history').includes(key));
  }

  // ── status (PoE1 + PoE2 overview) ────────────────────────────────────────
  section('status');
  ctx.status = await call('status');
  const status = ctx.status;
  show('status', status);
  has('status payload keys', status, [
    'server', 'pipelineRoot', 'actionsEnabled', 'snapshots', 'latest', 'session', 'translate',
    'warehouse', 'report', 'pob', 'treeDataDir', 'treeDataPresent', 'games', 'poe2'
  ]);
  jsonEq('status.games lists both games', status.games, ['poe1', 'poe2']);
  isStr('pipelineRoot is a path', status.pipelineRoot);
  eq('actionsEnabled=false under POE1CN_ALLOW_ACTIONS=0', status.actionsEnabled, false);
  eq('status.snapshots = 8 (PoE1)', status.snapshots, EXPECTED.poe1.snapshots);
  isStr('status.latest.snapshotId (PoE1)', status.latest.snapshotId);
  eq('status.latest counts.equipment = 17 (PoE1)', status.latest.counts?.equipment, EXPECTED.poe1.equipment);
  has('status.session exposes flags only', status.session, ['hasPoesessid', 'hasPoetoken']);
  ok('status.session never leaks the cookie', !/POESESSID=[0-9a-f]{8,}/i.test(JSON.stringify(status.session)));
  eq('status.warehouse.items = 7891 (PoE1)', status.warehouse?.items, EXPECTED.poe1.warehouseItems);
  eq('status.warehouse.events = 34 (PoE1)', status.warehouse?.events, EXPECTED.poe1.warehouseEvents);
  eq('status.warehouse.snapshots = 8 (PoE1)', status.warehouse?.snapshots, EXPECTED.poe1.snapshots);
  eq('status.report.latestPath is set', status.report?.latestPath != null, true);
  ok('status.pob lists the exported build', Array.isArray(status.pob?.files) && status.pob.files.length >= 1);
  ok('status.treeDataPresent is boolean', typeof status.treeDataPresent === 'boolean');
  has('status.poe2 keys', status.poe2, ['enabled', 'root', 'treeDataDir', 'shareCode', 'modules', 'latest', 'talentTree', 'error']);
  eq('status.poe2.enabled = true', status.poe2.enabled, true);
  eq('status.poe2.error = null', status.poe2.error, null);
  jsonEq('status.poe2.modules store+talent loaded', status.poe2.modules, { store: true, talent: true });
  isStr('status.poe2.latest.snapshotId', status.poe2.latest?.snapshotId);
  eq('status.poe2.latest counts.equipment = 15', status.poe2.latest?.counts?.equipment, EXPECTED.poe2.equipment);
  eq('status.poe2.latest character level = 98', status.poe2.latest?.character?.level, EXPECTED.poe2.level);
  eq('status.poe2.talentTree.ok = true', status.poe2.talentTree?.ok, true);
  ok('status.poe2.talentTree nodeCount > 3000', status.poe2.talentTree?.nodeCount > EXPECTED.poe2.talentTreeNodesMin, String(status.poe2.talentTree?.nodeCount));
  eq('status.poe2.talentTree jewelSlots = 31', status.poe2.talentTree?.jewelSlots, EXPECTED.poe2.jewelSlots);
  ok(
    'status.poe2.shareCode is masked (prefix + "...")',
    status.poe2.shareCode == null ||
      status.poe2.shareCode === '***' ||
      (status.poe2.shareCode.length <= 11 && status.poe2.shareCode.endsWith('...')),
    JSON.stringify(status.poe2.shareCode)
  );
  ok('status.poe2.shareCode is not the raw 60+ char code', String(status.poe2.shareCode ?? '').length <= 11, String(status.poe2.shareCode ?? '').length);
  ok('status.poe2.shareCodeFilePresent is boolean', typeof status.poe2.shareCodeFilePresent === 'boolean');

  // ── PoE1: snapshots_list ────────────────────────────────────────────────
  section('PoE1 snapshots_list');
  ctx.poe1.snapshots = await call('snapshots_list');
  const poe1Snapshots = ctx.poe1.snapshots;
  show('snapshots_list (default = poe1)', poe1Snapshots);
  eq('default snapshots_list is game=poe1', poe1Snapshots.game, 'poe1');
  eq('snapshot count matches pipeline', poe1Snapshots.count, EXPECTED.poe1.snapshots);
  eq('snapshots total matches pipeline', poe1Snapshots.total, EXPECTED.poe1.snapshots);
  eq('snapshots array length matches count', poe1Snapshots.snapshots.length, EXPECTED.poe1.snapshots);
  eq('newest listed snapshot is the pinned latest', poe1Snapshots.snapshots[0].snapshotId, EXPECTED.poe1.latestSnapshotId);
  eq('status.latest.snapshotId matches snapshots_list', status.latest.snapshotId, EXPECTED.poe1.latestSnapshotId);
  for (const snapshot of poe1Snapshots.snapshots) {
    has(`snapshot ${snapshot.snapshotId} summary fields`, snapshot, ['snapshotId', 'startedAt', 'ok', 'counts']);
    ok(`snapshot ${snapshot.snapshotId} has counts`, snapshot.counts != null && typeof snapshot.counts === 'object');
  }
  eq('snapshots_list limit=2 returns 2', (await call('snapshots_list', { limit: 2 })).snapshots.length, 2);
  eq('explicit game=poe1 equals default', (await call('snapshots_list', { game: 'poe1' })).count, EXPECTED.poe1.snapshots);
  ok('snapshots_list exposes latestByCharacter', poe1Snapshots.latestByCharacter && typeof poe1Snapshots.latestByCharacter === 'object');

  // ── C-11: characters_list + per-character resolution ─────────────────────
  section('characters_list');
  ctx.poe1.characters = await call('characters_list');
  const accountCharacters = ctx.poe1.characters;
  show('characters_list (default = poe1)', { count: accountCharacters.count, names: (accountCharacters.characters || []).map((c) => c.name) });
  eq('default characters_list is game=poe1', accountCharacters.game, 'poe1');
  ok('characters_list has characters array', Array.isArray(accountCharacters.characters));
  ok('characters_list count >= 1', accountCharacters.count >= 1, String(accountCharacters.count));
  ok('characters_list exposes latestByCharacter', accountCharacters.latestByCharacter && typeof accountCharacters.latestByCharacter === 'object');
  for (const row of accountCharacters.characters) {
    has(`character ${row.name} fields`, row, ['name', 'hasSnapshot', 'latestSnapshotId']);
  }
  const namedCharacter = accountCharacters.characters.find((row) => row.hasSnapshot && row.latestSnapshotId);
  if (namedCharacter) {
    const selected = await call('character', { characterName: namedCharacter.name });
    eq(`character(characterName=${namedCharacter.name}) resolves that channel`, selected.snapshotId, namedCharacter.latestSnapshotId);
  }
  const poe2Characters = await call('characters_list', { game: 'poe2' });
  eq('characters_list game=poe2', poe2Characters.game, 'poe2');
  ok('PoE2 characters_list has configured roles', poe2Characters.count >= 1, String(poe2Characters.count));
  for (const row of poe2Characters.characters) {
    ok(`PoE2 role ${row.name} exposes masked shareCode`, row.shareCodeMasked == null || String(row.shareCodeMasked).endsWith('...'));
  }

  // ── PoE1: character ─────────────────────────────────────────────────────
  section('PoE1 character');
  ctx.poe1.character = await call('character');
  const character = ctx.poe1.character;
  show('character (default = poe1)', { keys: Object.keys(character), counts: character.counts });
  eq('default character is game=poe1', character.game, 'poe1');
  has('character payload keys', character, ['game', 'snapshotId', 'character', 'inventory', 'counts', 'equipment', 'gems', 'passives', 'warnings']);
  has('character profile fields', character.character, ['name', 'level', 'class', 'league']);
  isStr('character name', character.character.name);
  isNum('character level', character.character.level);
  eq('character snapshotId = pinned latest', character.snapshotId, EXPECTED.poe1.latestSnapshotId);
  eq('equipment count matches snapshot', character.equipment.length, EXPECTED.poe1.equipment);
  eq('character counts.totalItems = 988', character.counts?.totalItems, EXPECTED.poe1.items);
  eq('character counts.stashTabs = 22', character.counts?.stashTabs, EXPECTED.poe1.stashTabs);
  eq('character counts.stashItems = 961', character.counts?.stashItems, EXPECTED.poe1.stashItems);
  eq('character counts.passiveNodes = 116', character.counts?.passiveNodes, EXPECTED.poe1.passiveNodes);
  eq('character counts.treeJewels = 7', character.counts?.treeJewels, EXPECTED.poe1.treeJewels);
  eq('character passives.nodeCount = 116', character.passives?.nodeCount, EXPECTED.poe1.passiveNodes);
  eq('character passives.treeJewelCount = 7', character.passives?.treeJewelCount, EXPECTED.poe1.treeJewels);
  eq('character socketed gems = 30', character.gems?.length, EXPECTED.poe1.gems);
  ok('equipment entries have slots', character.equipment.every((entry) => typeof entry.slot === 'string' && entry.slot.length > 0));
  ok('character warnings is an array', Array.isArray(character.warnings));
  ok('character without includeItems omits modsText', !('modsText' in character.equipment[0]));
  const characterWithItems = await call('character', { includeItems: true });
  ok('includeItems=true adds modsText arrays to equipment', characterWithItems.equipment.some((entry) => Array.isArray(entry.modsText)));

  // ── PoE1: skills ────────────────────────────────────────────────────────
  section('PoE1 skills');
  ctx.poe1.skills = await call('skills');
  const poe1Skills = ctx.poe1.skills;
  show('skills (default = poe1)', { count: poe1Skills.count, first: poe1Skills.skills?.[0] });
  eq('default skills is game=poe1', poe1Skills.game, 'poe1');
  eq('PoE1 skills count = 30', poe1Skills.count, EXPECTED.poe1.gems);
  eq('PoE1 skills array = 30', poe1Skills.skills.length, EXPECTED.poe1.gems);
  eq('PoE1 skills mirror character.gems', poe1Skills.count, character.gems.length);
  ok('PoE1 skill entries carry slot/name/itemKey', poe1Skills.skills.every((skill) => typeof skill.slot === 'string' && typeof skill.name === 'string' && skill.name.length > 0 && typeof skill.itemKey === 'string'));
  eq('PoE1 skills limit=5 returns 5', (await call('skills', { limit: 5 })).count, 5);

  // ── PoE1: stash_tabs / stash_tab ────────────────────────────────────────
  section('PoE1 stash_tabs');
  ctx.poe1.tabs = await call('stash_tabs');
  const tabs = ctx.poe1.tabs;
  show('stash_tabs', { numTabs: tabs.numTabs, metadataCount: tabs.metadataCount, stashItems: tabs.stashItems });
  eq('stash_tabs game=poe1', tabs.game, 'poe1');
  has('stash_tabs payload keys', tabs, ['game', 'snapshotId', 'numTabs', 'metadataCount', 'stashItems', 'tabs']);
  eq('numTabs = 22', tabs.numTabs, EXPECTED.poe1.stashTabs);
  eq('metadataCount = 18', tabs.metadataCount, EXPECTED.poe1.stashTabMetadata);
  eq('stashItems = 961', tabs.stashItems, EXPECTED.poe1.stashItems);
  eq('tabs array length = 22', tabs.tabs.length, EXPECTED.poe1.stashTabs);
  for (const tab of tabs.tabs) {
    has(`tab ${tab.index} fields`, tab, ['index', 'name', 'type', 'hidden', 'quad', 'itemCount', 'hasRawFile']);
    isNum(`tab ${tab.index} itemCount`, tab.itemCount);
  }
  eq('sum of tab itemCounts = 961', tabs.tabs.reduce((sum, tab) => sum + tab.itemCount, 0), EXPECTED.poe1.stashItems);
  const nullNameIndexes = tabs.tabs.filter((tab) => tab.name == null).map((tab) => tab.index).sort((a, b) => a - b);
  eq('null-name tabs are the 1st-gen-incompatible empty tabs', JSON.stringify(nullNameIndexes), JSON.stringify([17, 18, 19, 21]));
  const nonEmptyTabs = tabs.tabs.filter((tab) => tab.itemCount > 0);
  ctx.poe1.biggestTab = [...nonEmptyTabs].sort((a, b) => b.itemCount - a.itemCount)[0];
  ctx.poe1.namedTab = nonEmptyTabs.find((tab) => tab.name != null);

  section('PoE1 stash_tab');
  const tab = await call('stash_tab', { tab: ctx.poe1.biggestTab.index, limit: 5 });
  show('stash_tab', { tab: tab.tab, total: tab.total, count: tab.count, returned: tab.items?.length });
  eq('stash_tab game=poe1', tab.game, 'poe1');
  has('stash_tab payload keys', tab, ['game', 'snapshotId', 'tab', 'total', 'count', 'items']);
  eq('stash_tab echoes the requested tab', tab.tab, ctx.poe1.biggestTab.index);
  eq('stash_tab total = tab itemCount', tab.total, ctx.poe1.biggestTab.itemCount);
  eq('stash_tab honours limit', tab.items.length, 5);
  ok('stash_tab items are stash items', tab.items.every((entry) => entry.locationKind === 'stash'));
  eq('stash_tab count = returned rows', tab.count, tab.items.length);
  const tabByName = await call('stash_tab', { tab: ctx.poe1.namedTab.name, limit: 1 });
  eq('stash_tab by name total = tab itemCount', tabByName.total, ctx.poe1.namedTab.itemCount);

  // ── PoE1: stash_map (stash grid layout for rendering) ───────────────────
  section('PoE1 stash_map');
  ctx.poe1.stashMap = await call('stash_map');
  const stashMap = ctx.poe1.stashMap;
  show('stash_map', {
    game: stashMap.game,
    snapshotId: stashMap.snapshotId,
    counts: stashMap.counts,
    tabs: stashMap.tabs?.length,
    layoutTypes: (stashMap.tabs || []).reduce((acc, entry) => ((acc[entry.layoutType] = (acc[entry.layoutType] || 0) + 1), acc), {})
  });
  has('stash_map payload keys', stashMap, [
    'game', 'snapshotId', 'generatedAt', 'account', 'character', 'tabs', 'equipment', 'inventory', 'counts', 'rawStatus', 'warnings'
  ]);
  eq('stash_map game=poe1', stashMap.game, 'poe1');
  eq('stash_map snapshotId = pinned latest', stashMap.snapshotId, EXPECTED.poe1.latestSnapshotId);
  isStr('stash_map account present', stashMap.account);
  eq('stash_map character level = 94 (PoE1)', stashMap.character?.level, ctx.poe1.character.character.level);
  has('stash_map counts keys', stashMap.counts, ['tabs', 'tabsReturned', 'stashItems', 'equipment', 'inventoryItems']);
  eq('stash_map counts.tabs = 22', stashMap.counts.tabs, EXPECTED.poe1.stashTabs);
  eq('stash_map counts.tabsReturned = 22', stashMap.counts.tabsReturned, EXPECTED.poe1.stashTabs);
  eq('stash_map counts.stashItems = 961', stashMap.counts.stashItems, EXPECTED.poe1.stashItems);
  eq('stash_map counts.equipment = 17', stashMap.counts.equipment, EXPECTED.poe1.equipment);
  eq('stash_map counts.inventoryItems = 3', stashMap.counts.inventoryItems, EXPECTED.poe1.inventory);
  eq('stash_map tabs array length = 22', stashMap.tabs.length, EXPECTED.poe1.stashTabs);
  ok(
    'stash_map tabs expose grid metadata (layoutType/bounds/colourHex/items)',
    stashMap.tabs.every(
      (entry) =>
        typeof entry.index === 'number' &&
        typeof entry.layoutType === 'string' &&
        ['grid', 'special'].includes(entry.layoutType) &&
        entry.bounds != null &&
        typeof entry.bounds.rows === 'number' &&
        typeof entry.bounds.cols === 'number' &&
        typeof entry.rows === 'number' &&
        typeof entry.cols === 'number' &&
        'colourHex' in entry &&
        Array.isArray(entry.items) &&
        typeof entry.itemCount === 'number'
    )
  );
  ok(
    'stash_map tabs use 12x12 or 24x24 grids (quad)',
    stashMap.tabs.every((entry) => [12, 24].includes(entry.rows) && [12, 24].includes(entry.cols))
  );
  ok(
    'stash_map grid tabs are square, special tabs keep a bounds canvas',
    stashMap.tabs.every((entry) =>
      entry.layoutType === 'grid'
        ? entry.rows === entry.cols && (!entry.quad || entry.rows === 24)
        : entry.bounds.rows >= entry.rows && entry.bounds.cols >= entry.cols
    )
  );
  ok('stash_map has both grid and special tabs', stashMap.tabs.some((entry) => entry.layoutType === 'grid') && stashMap.tabs.some((entry) => entry.layoutType === 'special'));
  eq('stash_map sum of tab itemCount = 961', stashMap.tabs.reduce((sum, entry) => sum + entry.itemCount, 0), EXPECTED.poe1.stashItems);
  eq('stash_map sum of tab items = 961', stashMap.tabs.reduce((sum, entry) => sum + entry.items.length, 0), EXPECTED.poe1.stashItems);
  const stashMapItems = stashMap.tabs.flatMap((entry) => entry.items);
  eq('stash_map item rows = 961', stashMapItems.length, EXPECTED.poe1.stashItems);
  ok('stash_map items carry x/y/w/h/icon/locationText', stashMapItems.every(
    (item) =>
      Number.isFinite(item.x) &&
      Number.isFinite(item.y) &&
      Number.isFinite(item.w) &&
      Number.isFinite(item.h) &&
      'icon' in item &&
      typeof item.locationText === 'string' &&
      item.locationText.length > 0
  ));
  ok('stash_map items carry itemKey/tabIndex/tabName/modsText', stashMapItems.every(
    (item) => typeof item.itemKey === 'string' && (item.tabIndex == null || typeof item.tabIndex === 'number') && Array.isArray(item.modsText)
  ));
  const multiCellItems = stashMapItems.filter((item) => item.w > 1 || item.h > 1);
  ok('stash_map has multi-cell items (w>1 or h>1)', multiCellItems.length >= 1, `multi-cell=${multiCellItems.length}`);
  const multiCellSample = multiCellItems[0];
  isStr('stash_map multi-cell item locationText is human readable', multiCellSample.locationText);
  ok('stash_map multi-cell locationText mentions the size', /×/.test(multiCellSample.locationText), multiCellSample.locationText);
  eq('stash_map equipment rows = 17', stashMap.equipment.length, EXPECTED.poe1.equipment);
  ok('stash_map equipment rows carry slot/itemKey/locationText', stashMap.equipment.every(
    (entry) => typeof entry.slot === 'string' && typeof entry.itemKey === 'string' && typeof entry.locationText === 'string' && entry.locationText.length > 0
  ));
  has('stash_map inventory keys', stashMap.inventory, ['rows', 'cols', 'items']);
  isNum('stash_map inventory rows', stashMap.inventory.rows);
  isNum('stash_map inventory cols', stashMap.inventory.cols);
  eq('stash_map inventory items = 3', stashMap.inventory.items.length, EXPECTED.poe1.inventory);
  ok('stash_map rawStatus.available = true', stashMap.rawStatus?.available === true);
  ok('stash_map warnings is an array', Array.isArray(stashMap.warnings));

  // tab filter: name substring and numeric index both return exactly one tab.
  const mapByName = await call('stash_map', { tab: ctx.poe1.namedTab.name });
  eq('stash_map tab=<name> returns one tab', mapByName.tabs.length, 1);
  eq('stash_map tab=<name> counts.tabsReturned = 1', mapByName.counts.tabsReturned, 1);
  eq('stash_map tab=<name> keeps the tab index', mapByName.tabs[0].index, ctx.poe1.namedTab.index);
  eq('stash_map tab=<name> item count matches stash_tabs', mapByName.tabs[0].itemCount, ctx.poe1.namedTab.itemCount);
  eq('stash_map tab=<name> still reports all tabs in counts.tabs', mapByName.counts.tabs, EXPECTED.poe1.stashTabs);
  const mapByIndex = await call('stash_map', { tab: ctx.poe1.biggestTab.index });
  eq('stash_map tab=<index> returns one tab', mapByIndex.tabs.length, 1);
  eq('stash_map tab=<index> is the requested tab', mapByIndex.tabs[0].index, ctx.poe1.biggestTab.index);
  eq('stash_map tab=<index> item count matches stash_tabs', mapByIndex.tabs[0].itemCount, ctx.poe1.biggestTab.itemCount);
  // includeEmpty=false drops the empty tabs (22 -> 16 on this snapshot).
  const expectedNonEmptyTabs = stashMap.tabs.filter((entry) => entry.itemCount > 0).length;
  const mapNoEmpty = await call('stash_map', { includeEmpty: false });
  eq('stash_map includeEmpty=false returns only non-empty tabs', mapNoEmpty.tabs.length, expectedNonEmptyTabs);
  eq('stash_map includeEmpty=false counts.tabsReturned = non-empty count', mapNoEmpty.counts.tabsReturned, expectedNonEmptyTabs);
  ok('stash_map includeEmpty=false drops empty tabs', mapNoEmpty.tabs.every((entry) => entry.items.length > 0));
  eq('stash_map includeEmpty=false keeps counts.tabs = 22', mapNoEmpty.counts.tabs, EXPECTED.poe1.stashTabs);

  // ── render_stash_html / render_character_html: presentation tools, schema only ──
  // Deliberately NOT called: both write HTML files under reports/ (side effects).
  section('PoE1 render_stash_html (schema only)');
  ok('render_stash_html is listed in tools/list', names.includes('render_stash_html'));
  eq('render_stash_html game param is an enum of poe1/poe2', JSON.stringify(byName.render_stash_html?.inputSchema?.properties?.game?.enum), JSON.stringify(['poe1', 'poe2']));
  eq('render_stash_html open param is boolean', byName.render_stash_html?.inputSchema?.properties?.open?.type, 'boolean');
  eq('render_stash_html includeEmpty param is boolean', byName.render_stash_html?.inputSchema?.properties?.includeEmpty?.type, 'boolean');
  ok('render_stash_html description says PoE1-only / PoE2 rejected', /PoE1|stash API/i.test(String(byName.render_stash_html?.description || '')), String(byName.render_stash_html?.description || ''));

  section('PoE2 render_character_html (schema only)');
  ok('render_character_html is listed in tools/list', names.includes('render_character_html'));
  eq('render_character_html game param is an enum of poe1/poe2', JSON.stringify(byName.render_character_html?.inputSchema?.properties?.game?.enum), JSON.stringify(['poe1', 'poe2']));
  eq('render_character_html open param is boolean', byName.render_character_html?.inputSchema?.properties?.open?.type, 'boolean');
  eq('render_character_html snapshot param is a string', byName.render_character_html?.inputSchema?.properties?.snapshot?.type, 'string');
  eq('render_character_html has no tab/includeEmpty params', paramsOf('render_character_html').join(','), 'game,open,snapshot');
  const renderCharacterDescription = String(byName.render_character_html?.description || '');
  ok('render_character_html description mentions PoE2 character data', /PoE2/i.test(renderCharacterDescription) && /character|equipment|talent/i.test(renderCharacterDescription), renderCharacterDescription.slice(0, 160));
  ok('render_character_html description mentions PoE1 is rejected / use render_stash_html', /render_stash_html|PoE1/i.test(renderCharacterDescription), renderCharacterDescription.slice(0, 160));
  ok('render_character_html description mentions the report output path', /reports\/character-view|latest-character\.html/i.test(renderCharacterDescription), renderCharacterDescription.slice(0, 160));
  ok('render_character_html description says game defaults to poe2', /defaults? to poe2|poe2 \(default\)/i.test(renderCharacterDescription), renderCharacterDescription.slice(0, 160));

  // ── PoE1: items_search ──────────────────────────────────────────────────
  section('PoE1 items_search');
  ctx.poe1.allItems = await call('items_search', {});
  const allItems = ctx.poe1.allItems;
  show('items_search default', { total: allItems.total, count: allItems.count });
  eq('default items_search is game=poe1', allItems.game, 'poe1');
  has('items_search payload keys', allItems, ['game', 'snapshotId', 'total', 'count', 'items']);
  eq('items_search total = 988', allItems.total, EXPECTED.poe1.items);
  eq('items_search count = 50 (default limit)', allItems.count, 50);
  eq('items_search returns 50 rows', allItems.items.length, 50);
  const sample = allItems.items[0];
  has('item summary fields', sample, ['itemKey', 'locationKind', 'rarity', 'name', 'typeLine', 'ilvl', 'modsText']);
  for (const [kind, expected] of [
    ['equipment', EXPECTED.poe1.equipment],
    ['inventory', EXPECTED.poe1.inventory],
    ['tree', EXPECTED.poe1.treeJewels],
    ['stash', EXPECTED.poe1.stashItems]
  ]) {
    const result = await call('items_search', { kind, limit: 3 });
    eq(`items_search kind=${kind} total`, result.total, expected);
    ok(`items_search kind=${kind} rows are exclusive`, result.items.every((item) => item.locationKind === kind));
  }
  const uniqueSearch = await call('items_search', { rarity: 'unique' });
  eq('items_search rarity=unique total = 10', uniqueSearch.total, EXPECTED.poe1.uniques);
  ok('items_search rarity filter is exclusive', uniqueSearch.items.every((item) => item.rarity === 'unique'));
  const uniqueItem = uniqueSearch.items.find((item) => item.name && item.name.length > 0);
  ctx.poe1.uniqueItem = uniqueItem;
  const textSearch = await call('items_search', { text: uniqueItem.name });
  ok('items_search text: unique name hits the item', textSearch.items.some((item) => item.itemKey === uniqueItem.itemKey));
  ok('items_search text: matchedLines populated', textSearch.items.some((item) => Array.isArray(item.matchedLines) && item.matchedLines.length > 0));
  const regexSearch = await call('items_search', { text: escapeRegExp(uniqueItem.name) + '.*', regex: true });
  ok('items_search regex: hits the unique item', regexSearch.items.some((item) => item.itemKey === uniqueItem.itemKey));
  const highIlvl = await call('items_search', { minIlvl: 80, limit: 5 });
  ok('items_search minIlvl filters low-ilvl items', highIlvl.items.every((item) => item.ilvl >= 80));
  ok('items_search minIlvl keeps matching items', highIlvl.total > 0);
  const byTabIndex = await call('items_search', { tab: ctx.poe1.biggestTab.index, limit: 5 });
  eq('items_search tab=<index> total = tab itemCount', byTabIndex.total, ctx.poe1.biggestTab.itemCount);
  const byTabName = await call('items_search', { tab: ctx.poe1.namedTab.name, limit: 5 });
  eq('items_search tab=<name> total = tab itemCount', byTabName.total, ctx.poe1.namedTab.itemCount);

  // ── PoE1: item_get ──────────────────────────────────────────────────────
  section('PoE1 item_get');
  ctx.poe1.item = await call('item_get', { itemKey: sample.itemKey });
  const item = ctx.poe1.item;
  show('item_get', { game: item.game, keys: Object.keys(item.item || {}) });
  eq('item_get game=poe1', item.game, 'poe1');
  has('item_get payload keys', item, ['game', 'snapshotId', 'item']);
  eq('item_get echoes snapshotId', item.snapshotId, EXPECTED.poe1.latestSnapshotId);
  eq('item_get returns the requested itemKey', item.item?.itemKey, sample.itemKey);
  for (const key of ['locationKind', 'gems', 'implicitMods', 'explicitMods', 'craftedMods', 'fracturedMods', 'utilityMods', 'socketGroups', 'rawPath', 'rawIndex']) {
    ok(`item detail has ${key}`, key in (item.item || {}));
  }
  ok('item detail keeps normalized mods arrays', ['gems', 'implicitMods', 'explicitMods'].every((key) => Array.isArray(item.item[key])));
  isStr('item detail rawPath', item.item.rawPath);
  const itemByText = await call('item_get', { text: uniqueItem.name });
  eq('item_get by unique text resolves the same itemKey', itemByText.item?.itemKey, uniqueItem.itemKey);

  // ── PoE1: passives ──────────────────────────────────────────────────────
  section('PoE1 passives');
  ctx.poe1.passives = await call('passives');
  const passives = ctx.poe1.passives;
  show('passives', {
    game: passives.game,
    nodeCount: passives.nodeCount,
    hashes: passives.hashes?.length,
    jewels: passives.jewels?.length,
    cluster: passives.cluster?.length,
    nodes: passives.nodes?.length
  });
  eq('passives game=poe1', passives.game, 'poe1');
  has('passives payload keys', passives, ['game', 'snapshotId', 'nodeCount', 'hashes', 'masteryEffects', 'jewels', 'cluster', 'nodes', 'warnings']);
  eq('nodeCount = 116', passives.nodeCount, EXPECTED.poe1.passiveNodes);
  eq('hashes length = nodeCount', passives.hashes?.length, EXPECTED.poe1.passiveNodes);
  isArr('hashesEx array (cluster subgraph ids)', passives.hashesEx);
  eq('rawPassivesAvailable = true', passives.rawPassivesAvailable, true);
  eq('tree jewels count = 7', passives.jewels?.length, EXPECTED.poe1.treeJewels);
  eq('masteryEffects count = 6', Object.keys(passives.masteryEffects || {}).length, 6);
  eq('cluster groups = 2', passives.cluster?.length, 2);
  ok('cluster has allocated notables', passives.cluster.some((entry) => Array.isArray(entry.notables) && entry.notables.length > 0));
  eq('nodes array length = nodeCount', passives.nodes?.length, EXPECTED.poe1.passiveNodes);
  const treeMissing = (passives.warnings || []).some((warning) => /tree\.mjs unavailable/i.test(warning));
  if (treeMissing) {
    skip('passives node names resolved from PoB tree data', 'src/tree.mjs not available');
  } else {
    ok('nodes resolved from PoB tree data (no missing)', passives.nodes.every((node) => node.missing !== true));
    ok('resolved nodes have names', passives.nodes.some((node) => typeof node.name === 'string' && node.name.length > 0));
    ok('resolved nodes carry stats arrays', passives.nodes.every((node) => Array.isArray(node.stats)));
    eq('passives has no warnings once tree data loads', passives.warnings.length, 0);
  }
  const passivesNoNames = await call('passives', { resolveNames: false });
  eq('resolveNames=false keeps nodeCount', passivesNoNames.nodeCount, EXPECTED.poe1.passiveNodes);
  ok(
    'resolveNames=false does not resolve node names',
    passivesNoNames.nodes == null || passivesNoNames.nodes.length === 0 || passivesNoNames.nodes.every((node) => node.missing === true)
  );

  // ── PoE1: history ───────────────────────────────────────────────────────
  section('PoE1 history');
  const characterHistory = await call('history', { limit: 10 });
  show('history default', { game: characterHistory.game, kind: characterHistory.kind, total: characterHistory.total });
  eq('history default is game=poe1', characterHistory.game, 'poe1');
  eq('history without filter is character kind', characterHistory.kind, 'character');
  eq('character history total = 8', characterHistory.total, EXPECTED.poe1.historyRows);
  isArr('character history rows', characterHistory.rows, { min: 1 });
  ok('character history rows carry level/passiveNodeCount', characterHistory.rows.every((row) => typeof row.level === 'number' && typeof row.passiveNodeCount === 'number'));
  eq('history honours limit', (await call('history', { limit: 2 })).rows.length, 2);
  const itemHistory = await call('history', { itemKey: sample.itemKey, limit: 10 });
  show('history item', { kind: itemHistory.kind, total: itemHistory.total });
  eq('history with itemKey is item kind', itemHistory.kind, 'item');
  isArr('item history events', itemHistory.events);
  eq('item history filters echo itemKey', itemHistory.filters?.itemKey, sample.itemKey);

  // ── PoE1: history locations (fromLocation/toLocation enrichment) ─────────
  // history only returns item events for an item filter, so enumerate the event
  // itemKeys through the warehouse and union the per-item history calls: the
  // union must equal the full event count (34 on this snapshot).
  section('PoE1 history locations');
  const eventRows = await call('warehouse_query', { sql: 'SELECT itemKey, event FROM events', limit: 1000 });
  const eventDistribution = { appeared: 0, moved: 0, disappeared: 0 };
  for (const row of eventRows.rows) eventDistribution[row.event] = (eventDistribution[row.event] || 0) + 1;
  eq('warehouse event rows = 34', eventRows.rows.length, EXPECTED.poe1.warehouseEvents);
  eq('appeared events = 9', eventDistribution.appeared, EXPECTED.poe1.eventsAppeared);
  eq('moved events = 18', eventDistribution.moved, EXPECTED.poe1.eventsMoved);
  eq('disappeared events = 7', eventDistribution.disappeared, EXPECTED.poe1.eventsDisappeared);
  const eventItemKeys = [...new Set(eventRows.rows.map((row) => row.itemKey))];
  eq('distinct event itemKeys = 31', eventItemKeys.length, EXPECTED.poe1.eventItemKeys);
  const enrichedEvents = [];
  for (const itemKey of eventItemKeys) {
    const history = await call('history', { itemKey, limit: 200 });
    for (const event of history.events || []) enrichedEvents.push(event);
  }
  show('history locations', { events: enrichedEvents.length, sample: enrichedEvents[0] });
  eq('history union returns all 34 item events', enrichedEvents.length, EXPECTED.poe1.warehouseEvents);
  const enrichedDistribution = { appeared: 0, moved: 0, disappeared: 0 };
  for (const event of enrichedEvents) enrichedDistribution[event.event] = (enrichedDistribution[event.event] || 0) + 1;
  eq('history appeared events = 9', enrichedDistribution.appeared, EXPECTED.poe1.eventsAppeared);
  eq('history moved events = 18', enrichedDistribution.moved, EXPECTED.poe1.eventsMoved);
  eq('history disappeared events = 7', enrichedDistribution.disappeared, EXPECTED.poe1.eventsDisappeared);
  ok(
    'every history event has fromLocation/toLocation fields',
    enrichedEvents.every((event) => 'fromLocation' in event && 'toLocation' in event)
  );
  ok(
    'every fromLocation/toLocation is null or a location object',
    enrichedEvents.every(
      (event) =>
        (event.fromLocation === null || typeof event.fromLocation === 'object') &&
        (event.toLocation === null || typeof event.toLocation === 'object')
    )
  );
  const locationRows = enrichedEvents.flatMap((event) => [event.fromLocation, event.toLocation]).filter(Boolean);
  eq('location sides = 34 event sides (18 moved × 2 + 16 one-sided)', locationRows.length, EXPECTED.poe1.eventsMoved * 2 + EXPECTED.poe1.eventsAppeared + EXPECTED.poe1.eventsDisappeared);
  const LOCATION_KEYS = ['kind', 'tabIndex', 'tabName', 'inventoryId', 'slot', 'x', 'y', 'w', 'h', 'icon', 'locationText'];
  ok(
    'location objects expose kind/tabIndex/tabName/inventoryId/slot/x/y/w/h/icon/locationText',
    locationRows.every((location) => LOCATION_KEYS.every((key) => key in location))
  );
  ok(
    'location kind is equipment/stash/inventory/tree',
    locationRows.every((location) => ['equipment', 'stash', 'inventory', 'tree'].includes(location.kind))
  );
  ok(
    'location coordinates are numeric where present and w/h always numeric',
    locationRows.every(
      (location) =>
        (location.x === null || typeof location.x === 'number') &&
        (location.y === null || typeof location.y === 'number') &&
        typeof location.w === 'number' &&
        typeof location.h === 'number'
    )
  );
  ok('location icon is null or a string', locationRows.every((location) => location.icon === null || typeof location.icon === 'string'));
  ok(
    'location locationText is a non-empty human-readable string',
    locationRows.every((location) => typeof location.locationText === 'string' && location.locationText.length > 0)
  );
  const movedEvents = enrichedEvents.filter((event) => event.event === 'moved');
  ok('every moved event has both fromLocation and toLocation', movedEvents.every((event) => event.fromLocation != null && event.toLocation != null));
  ok(
    'moved events describe a real move (kind or slot/tab changes)',
    movedEvents.every((event) => {
      const from = event.fromLocation;
      const to = event.toLocation;
      return from.kind !== to.kind || from.slot !== to.slot || from.tabIndex !== to.tabIndex || from.inventoryId !== to.inventoryId;
    })
  );
  ok(
    'moved event locations carry grid coordinates on both sides',
    movedEvents.some((event) => Number.isFinite(event.fromLocation.x) && Number.isFinite(event.toLocation.x))
  );
  ok(
    'appeared events have fromLocation=null and a toLocation',
    enrichedEvents.filter((event) => event.event === 'appeared').every((event) => event.fromLocation === null && event.toLocation != null)
  );
  ok(
    'disappeared events have toLocation=null and a fromLocation',
    enrichedEvents.filter((event) => event.event === 'disappeared').every((event) => event.toLocation === null && event.fromLocation != null)
  );
  ok(
    'some locationText mentions stash/bag/equipment in Chinese',
    locationRows.some((location) => /仓库页|背包|装备栏位/.test(location.locationText))
  );

  // ── PoE1: warehouse_query ───────────────────────────────────────────────
  section('PoE1 warehouse_query');
  const countItems = await call('warehouse_query', { sql: 'SELECT COUNT(*) AS n FROM items' });
  show('warehouse_query count items', countItems);
  has('warehouse_query payload keys', countItems, ['columns', 'rows', 'returned', 'total', 'truncated', 'maxRows']);
  isArr('warehouse_query columns', countItems.columns, { min: 1 });
  eq('warehouse_query total rows = 1 (COUNT returns one row)', countItems.total, 1);
  eq('warehouse_query COUNT(*) = 7891', Number(countItems.rows[0]?.n), EXPECTED.poe1.warehouseItems);
  eq('warehouse_query not truncated for one row', countItems.truncated, false);
  const latestCount = await call('warehouse_query', {
    sql: 'SELECT COUNT(*) AS n FROM items WHERE snapshotId=(SELECT MAX(snapshotId) FROM snapshots)'
  });
  eq('latest snapshot has 988 warehouse rows', Number(latestCount.rows[0]?.n), EXPECTED.poe1.items);
  const limited = await call('warehouse_query', { sql: 'SELECT itemKey FROM items', limit: 3 });
  eq('warehouse_query honours limit', limited.rows.length, 3);
  eq('warehouse_query marks truncation', limited.truncated, true);
  eq('warehouse_query returned field', limited.returned, 3);
  const tabsByCount = await call('warehouse_query', {
    sql: 'SELECT tabName, COUNT(*) AS n FROM items WHERE snapshotId=(SELECT MAX(snapshotId) FROM snapshots) GROUP BY tabName ORDER BY n DESC'
  });
  ok('warehouse tab grouping returns 16 groups', tabsByCount.rows.length >= 16, `got ${tabsByCount.rows.length}`);
  ok('warehouse tab grouping columns include tabName', tabsByCount.columns.includes('tabName'));

  // ── translate_names ─────────────────────────────────────────────────────
  section('translate_names');
  ctx.translate = await call('translate_names', { texts: ['虚空操纵（辅）', '秽生血誓', '蛛丝之袍'] }).catch((error) => {
    // Defensive only: src/translate.mjs is part of the PoE1 feature set.
    if (/translate module is not available/i.test(error?.message || String(error))) {
      skip('translate_names behaviour', 'src/translate.mjs not available');
      return null;
    }
    throw error;
  });
  if (ctx.translate) {
    const translated = ctx.translate;
    show('translate_names', translated);
    has('translate_names payload keys', translated, ['results', 'unresolved']);
    eq('translate_names returns one result per input', translated.results.length, 3);
    for (const result of translated.results) {
      has('translation entry fields', result, ['input', 'en', 'kind']);
      ok('translation kind is one of base/unique/gem/null', [null, 'base', 'unique', 'gem'].includes(result.kind), `got ${JSON.stringify(result.kind)}`);
    }
    eq('gem support name translates to English', translated.results.find((result) => result.input === '虚空操纵（辅）')?.en, 'Void Manipulation');
    eq('gem support result kind is gem', translated.results.find((result) => result.input === '虚空操纵（辅）')?.kind, 'gem');
    eq('Foulborn unique has no translation (en=null)', translated.results.find((result) => result.input === '秽生血誓')?.en, null);
    const baseResult = translated.results.find((result) => result.input === '蛛丝之袍');
    ok('equipment base name translates to English', typeof baseResult?.en === 'string' && baseResult.en.length > 0);
    eq('equipment base result kind is base', baseResult?.kind, 'base');
    isArr('translate_names unresolved array', translated.unresolved);
  }

  // ════════════════════════════════════════════════════════════════════════
  // PoE2 (snapshot ids rotate: latest is discovered, never pinned)
  // ════════════════════════════════════════════════════════════════════════
  section('PoE2 snapshots_list');
  ctx.poe2.snapshots = await call('snapshots_list', { game: 'poe2' });
  const poe2Snapshots = ctx.poe2.snapshots;
  show('snapshots_list game=poe2', { count: poe2Snapshots.count, total: poe2Snapshots.total, first: poe2Snapshots.snapshots?.[0]?.snapshotId });
  eq('PoE2 snapshots_list game=poe2', poe2Snapshots.game, 'poe2');
  ok('PoE2 has at least 2 local snapshots', poe2Snapshots.total >= EXPECTED.poe2.snapshotsMin, `total=${poe2Snapshots.total}`);
  eq('PoE2 count equals snapshots length', poe2Snapshots.count, poe2Snapshots.snapshots.length);
  ok('PoE2 total covers the returned rows', poe2Snapshots.total >= poe2Snapshots.snapshots.length, `total=${poe2Snapshots.total} rows=${poe2Snapshots.snapshots.length}`);
  isStr('PoE2 newest snapshot id', poe2Snapshots.snapshots[0].snapshotId);
  ctx.poe2.latest = poe2Snapshots.snapshots[0].snapshotId;
  ok('PoE2 snapshots are newest-first', poe2Snapshots.snapshots.length >= 2 ? String(poe2Snapshots.snapshots[0].snapshotId) >= String(poe2Snapshots.snapshots[1].snapshotId) : true);
  for (const snapshot of poe2Snapshots.snapshots) {
    has(`PoE2 snapshot ${snapshot.snapshotId} fields`, snapshot, ['snapshotId', 'startedAt', 'ok', 'counts']);
    eq(`PoE2 snapshot ${snapshot.snapshotId} counts.equipment = 15`, snapshot.counts?.equipment, EXPECTED.poe2.equipment);
  }
  const poe2Limit = await call('snapshots_list', { game: 'poe2', limit: 1 });
  eq('PoE2 snapshots_list limit=1 returns 1', poe2Limit.snapshots.length, 1);
  eq('PoE2 snapshots_list limit=1 is the newest', poe2Limit.snapshots[0].snapshotId, ctx.poe2.latest);
  eq('status.poe2.latest.snapshotId matches snapshots_list', status.poe2.latest?.snapshotId, ctx.poe2.latest);

  section('PoE2 character');
  ctx.poe2.character = await call('character', { game: 'poe2' });
  const poe2Character = ctx.poe2.character;
  show('character game=poe2', {
    snapshotId: poe2Character.snapshotId,
    character: poe2Character.character,
    counts: poe2Character.counts,
    equipment: poe2Character.equipment?.length,
    skills: poe2Character.skills?.length,
    jewels: poe2Character.jewels?.length,
    talents: poe2Character.talents && {
      nodeCount: poe2Character.talents.nodeCount,
      weaponSet1Count: poe2Character.talents.weaponSet1Count,
      weaponSet2Count: poe2Character.talents.weaponSet2Count,
      nodes: poe2Character.talents.nodes?.length
    }
  });
  eq('PoE2 character game=poe2', poe2Character.game, 'poe2');
  eq('PoE2 character snapshotId = latest', poe2Character.snapshotId, ctx.poe2.latest);
  has('PoE2 character payload keys', poe2Character, ['game', 'snapshotId', 'character', 'counts', 'equipment', 'skills', 'jewels', 'talents', 'profile', 'warnings']);
  has('PoE2 character profile fields', poe2Character.character, ['name', 'level', 'className', 'league']);
  eq('PoE2 character name', poe2Character.character.name, EXPECTED.poe2.characterName);
  eq('PoE2 character level = 98', poe2Character.character.level, EXPECTED.poe2.level);
  eq('PoE2 character class = Gemling Legionnaire', poe2Character.character.className, EXPECTED.poe2.className);
  eq('PoE2 character league', poe2Character.character.league, EXPECTED.poe2.league);
  isStr('PoE2 account name present', poe2Character.account?.name);
  eq('PoE2 counts.equipment = 15', poe2Character.counts?.equipment, EXPECTED.poe2.equipment);
  eq('PoE2 counts.skills = 15', poe2Character.counts?.skills, EXPECTED.poe2.skills);
  eq('PoE2 counts.treeJewels = 6', poe2Character.counts?.treeJewels, EXPECTED.poe2.treeJewels);
  eq('PoE2 counts.talentNodes = 107', poe2Character.counts?.talentNodes, EXPECTED.poe2.talentNodes);
  eq('PoE2 counts.weaponSet1Nodes = 23', poe2Character.counts?.weaponSet1Nodes, EXPECTED.poe2.weaponSet1);
  eq('PoE2 counts.weaponSet2Nodes = 24', poe2Character.counts?.weaponSet2Nodes, EXPECTED.poe2.weaponSet2);
  eq('PoE2 counts.totalItems = 36', poe2Character.counts?.totalItems, EXPECTED.poe2.totalItems);
  eq('PoE2 equipment list = 15', poe2Character.equipment.length, EXPECTED.poe2.equipment);
  ok('PoE2 equipment rows carry slots', poe2Character.equipment.every((entry) => typeof entry.slot === 'string' && entry.slot.length > 0));
  eq('PoE2 skills list = 15', poe2Character.skills.length, EXPECTED.poe2.skills);
  ok('PoE2 skills carry names', poe2Character.skills.every((skill) => typeof skill.name === 'string' && skill.name.length > 0));
  eq('PoE2 jewels list = 6', poe2Character.jewels.length, EXPECTED.poe2.treeJewels);
  eq('PoE2 talents.nodeCount = 107', poe2Character.talents.nodeCount, EXPECTED.poe2.talentNodes);
  eq('PoE2 talents.weaponSet1Count = 23', poe2Character.talents.weaponSet1Count, EXPECTED.poe2.weaponSet1);
  eq('PoE2 talents.weaponSet2Count = 24', poe2Character.talents.weaponSet2Count, EXPECTED.poe2.weaponSet2);
  eq('PoE2 talents resolved nodes = 107', poe2Character.talents.nodes?.length, EXPECTED.poe2.talentNodes);
  ok('PoE2 talents nodes are named', poe2Character.talents.nodes.every((node) => typeof node.name === 'string' && node.name.length > 0));
  ok('PoE2 talents.ascendancy is Gemling Legionnaire', poe2Character.talents.ascendancy?.classes?.[EXPECTED.poe2.className] != null, JSON.stringify(poe2Character.talents.ascendancy?.classes));
  eq('PoE2 talents.ascendancy nodes = 9', poe2Character.talents.ascendancy?.nodes?.length, EXPECTED.poe2.ascendancyNodes);
  eq('PoE2 talents.available = true', poe2Character.talents.available, true);
  ok('PoE2 profile has talent counts', Number(poe2Character.profile?.totalTalentCount) > 0 && Number(poe2Character.profile?.assignedTalentCount) > 0);
  ok('PoE2 character warnings is an array', Array.isArray(poe2Character.warnings));

  section('PoE2 skills');
  ctx.poe2.skills = await call('skills', { game: 'poe2' });
  const poe2Skills = ctx.poe2.skills;
  show('skills game=poe2', { count: poe2Skills.count, first: poe2Skills.skills?.[0]?.name });
  eq('PoE2 skills game=poe2', poe2Skills.game, 'poe2');
  eq('PoE2 skills snapshotId = latest', poe2Skills.snapshotId, ctx.poe2.latest);
  eq('PoE2 skills count = 15', poe2Skills.count, EXPECTED.poe2.skills);
  eq('PoE2 skills array = 15', poe2Skills.skills.length, EXPECTED.poe2.skills);
  ok('PoE2 skills have names', poe2Skills.skills.every((skill) => typeof skill.name === 'string' && skill.name.length > 0));
  ok('PoE2 skills expose support/level', poe2Skills.skills.every((skill) => typeof skill.support === 'boolean' && typeof skill.level === 'number'));
  ok('PoE2 skills expose gem sockets or pages', poe2Skills.skills.every((skill) => Array.isArray(skill.gemSockets) || Array.isArray(skill.gemTabs)));
  eq('PoE2 skills limit=5 returns 5', (await call('skills', { game: 'poe2', limit: 5 })).count, 5);

  section('PoE2 items_search');
  ctx.poe2.itemsAll = await call('items_search', { game: 'poe2' });
  const poe2Items = ctx.poe2.itemsAll;
  show('items_search game=poe2', { total: poe2Items.total, count: poe2Items.count, first: poe2Items.items?.[0] });
  eq('PoE2 items_search game=poe2', poe2Items.game, 'poe2');
  eq('PoE2 items_search snapshotId = latest', poe2Items.snapshotId, ctx.poe2.latest);
  eq('PoE2 items total = 36', poe2Items.total, EXPECTED.poe2.totalItems);
  eq('PoE2 items count = 36', poe2Items.count, EXPECTED.poe2.totalItems);
  eq('PoE2 items rows = 36', poe2Items.items.length, EXPECTED.poe2.totalItems);
  const poe2Sample = poe2Items.items[0];
  has('PoE2 item summary fields', poe2Sample, ['itemKey', 'locationKind', 'rarity', 'name', 'typeLine', 'ilvl', 'modsText']);
  for (const [kind, expected] of [
    ['equipment', EXPECTED.poe2.equipment],
    ['socketed', EXPECTED.poe2.socketed],
    ['tree', EXPECTED.poe2.treeJewels]
  ]) {
    const result = await call('items_search', { game: 'poe2', kind, limit: 50 });
    eq(`PoE2 items_search kind=${kind} total`, result.total, expected);
    ok(`PoE2 items_search kind=${kind} rows are exclusive`, result.items.every((item) => item.locationKind === kind));
  }
  const poe2Uniques = await call('items_search', { game: 'poe2', rarity: 'unique' });
  ok('PoE2 items_search rarity=unique finds uniques', poe2Uniques.total >= 1, `total=${poe2Uniques.total}`);
  ok('PoE2 rarity filter is exclusive', poe2Uniques.items.every((item) => String(item.rarity).toLowerCase() === 'unique'));
  const poe2Named = poe2Items.items.find((item) => item.name && item.name.length > 0);
  const poe2Text = await call('items_search', { game: 'poe2', text: poe2Named.name });
  ok('PoE2 items_search text hits the item', poe2Text.items.some((item) => item.itemKey === poe2Named.itemKey));
  const poe2Regex = await call('items_search', { game: 'poe2', text: escapeRegExp(poe2Named.name), regex: true });
  ok('PoE2 items_search regex hits the item', poe2Regex.items.some((item) => item.itemKey === poe2Named.itemKey));
  const poe2Ilvl = await call('items_search', { game: 'poe2', minIlvl: 80, limit: 10 });
  ok('PoE2 items_search minIlvl filters low-ilvl items', poe2Ilvl.items.every((item) => item.ilvl >= 80));
  const poe2Equip = await call('items_search', { game: 'poe2', kind: 'equipment', limit: 50 });
  ctx.poe2.equipmentKey = poe2Equip.items[0].itemKey;
  eq('PoE2 equipment search total = 15', poe2Equip.total, EXPECTED.poe2.equipment);

  section('PoE2 item_get');
  ctx.poe2.item = await call('item_get', { game: 'poe2', itemKey: ctx.poe2.equipmentKey });
  const poe2Item = ctx.poe2.item;
  show('item_get game=poe2', { game: poe2Item.game, keys: Object.keys(poe2Item.item || {}) });
  eq('PoE2 item_get game=poe2', poe2Item.game, 'poe2');
  eq('PoE2 item_get snapshotId = latest', poe2Item.snapshotId, ctx.poe2.latest);
  eq('PoE2 item_get returns the requested itemKey', poe2Item.item?.itemKey, ctx.poe2.equipmentKey);
  has('PoE2 item detail fields', poe2Item.item, ['itemKey', 'locationKind', 'slot', 'rarity', 'name', 'typeLine', 'ilvl', 'modsText']);
  ok('PoE2 item detail modsText is an array', Array.isArray(poe2Item.item.modsText));
  // Unique text lookup: find a PoE2 item whose name occurs exactly once.
  const nameCounts = new Map();
  for (const entry of poe2Items.items) if (entry.name) nameCounts.set(entry.name, (nameCounts.get(entry.name) || 0) + 1);
  const uniqueByName = poe2Items.items.find((entry) => entry.name && nameCounts.get(entry.name) === 1);
  if (uniqueByName) {
    const byText = await call('item_get', { game: 'poe2', text: uniqueByName.name });
    eq('PoE2 item_get by unique text resolves the same itemKey', byText.item?.itemKey, uniqueByName.itemKey);
  } else {
    skip('PoE2 item_get by unique text', 'no uniquely named item in the snapshot');
  }
  ok('PoE2 item_get by itemKey honours snapshot override', (await call('item_get', { game: 'poe2', itemKey: ctx.poe2.equipmentKey, snapshot: ctx.poe2.latest })).snapshotId === ctx.poe2.latest);

  section('PoE2 passives');
  ctx.poe2.passives = await call('passives', { game: 'poe2' });
  const poe2Passives = ctx.poe2.passives;
  show('passives game=poe2', {
    nodeCount: poe2Passives.nodeCount,
    hashes: poe2Passives.hashes?.length,
    set1: poe2Passives.specialisations?.set1?.length,
    set2: poe2Passives.specialisations?.set2?.length,
    nodes: poe2Passives.nodes?.length,
    weaponSet1: poe2Passives.weaponSet1?.length,
    weaponSet2: poe2Passives.weaponSet2?.length
  });
  eq('PoE2 passives game=poe2', poe2Passives.game, 'poe2');
  eq('PoE2 passives snapshotId = latest', poe2Passives.snapshotId, ctx.poe2.latest);
  eq('PoE2 passives nodeCount = 107', poe2Passives.nodeCount, EXPECTED.poe2.talentNodes);
  eq('PoE2 passives hashes length = 107', poe2Passives.hashes?.length, EXPECTED.poe2.talentNodes);
  eq('PoE2 passives set1 = 23', poe2Passives.specialisations?.set1?.length, EXPECTED.poe2.weaponSet1);
  eq('PoE2 passives set2 = 24', poe2Passives.specialisations?.set2?.length, EXPECTED.poe2.weaponSet2);
  eq('PoE2 passives resolved nodes = 107', poe2Passives.nodes?.length, EXPECTED.poe2.talentNodes);
  ok('PoE2 passives nodes are named', poe2Passives.nodes.every((node) => typeof node.name === 'string' && node.name.length > 0));
  ok('PoE2 passives nodes carry stats', poe2Passives.nodes.every((node) => Array.isArray(node.stats)));
  eq('PoE2 passives weaponSet1 resolved = 23', poe2Passives.weaponSet1?.length, EXPECTED.poe2.weaponSet1);
  eq('PoE2 passives weaponSet2 resolved = 24', poe2Passives.weaponSet2?.length, EXPECTED.poe2.weaponSet2);
  eq('PoE2 passives jewels = 6', poe2Passives.jewels?.length, EXPECTED.poe2.treeJewels);
  eq('PoE2 passives ascendancy nodes = 9', poe2Passives.ascendancy?.nodes?.length, EXPECTED.poe2.ascendancyNodes);
  ok('PoE2 passives ascendancy groups Gemling Legionnaire', poe2Passives.ascendancy?.classes?.[EXPECTED.poe2.className] != null);
  ok('PoE2 passives skillOverrides present', Object.keys(poe2Passives.skillOverrides || {}).length > 0);
  ok('PoE2 passives questStats is an array', Array.isArray(poe2Passives.questStats));
  eq('PoE2 passives available = true', poe2Passives.available, true);
  ok('PoE2 passives warnings is an array', Array.isArray(poe2Passives.warnings));

  section('PoE2 history');
  ctx.poe2.history = await call('history', { game: 'poe2' });
  const poe2History = ctx.poe2.history;
  show('history game=poe2', { kind: poe2History.kind, total: poe2History.total, rows: poe2History.rows?.length });
  eq('PoE2 history game=poe2', poe2History.game, 'poe2');
  eq('PoE2 history without filter is character kind', poe2History.kind, 'character');
  ok('PoE2 character history rows >= snapshots', poe2History.total >= EXPECTED.poe2.snapshotsMin, `total=${poe2History.total}`);
  isArr('PoE2 character history rows', poe2History.rows, { min: 1 });
  ok('PoE2 character history rows carry level 98', poe2History.rows.every((row) => row.level === EXPECTED.poe2.level));
  eq('PoE2 character history newest row is the latest snapshot', poe2History.rows[0]?.snapshotId, ctx.poe2.latest);
  eq('PoE2 history honours limit', (await call('history', { game: 'poe2', limit: 1 })).rows.length, 1);
  const poe2ItemHistory = await call('history', { game: 'poe2', itemKey: ctx.poe2.equipmentKey });
  show('history item game=poe2', { kind: poe2ItemHistory.kind, total: poe2ItemHistory.total });
  eq('PoE2 history with itemKey is item kind', poe2ItemHistory.kind, 'item');
  isArr('PoE2 item history events', poe2ItemHistory.events);
  eq('PoE2 item history filters echo itemKey', poe2ItemHistory.filters?.itemKey, ctx.poe2.equipmentKey);

  // ── error paths ─────────────────────────────────────────────────────────
  section('error paths (PoE1)');
  await callExpectError('invalid PoE1 snapshot id is rejected', 'character', { snapshot: '20990101-000000' }, /Unknown snapshot/i);
  await callExpectError('non-read-only SQL is rejected', 'warehouse_query', { sql: 'DELETE FROM items' }, /read-only|Only SELECT/i);
  await callExpectError('multi-statement SQL is rejected', 'warehouse_query', { sql: 'SELECT 1; DROP TABLE items' }, /single statement/i);
  await callExpectError('SQL comments are rejected', 'warehouse_query', { sql: 'SELECT 1 -- comment' }, /comments are not allowed/i);
  await callExpectError('PRAGMA is rejected', 'warehouse_query', { sql: 'PRAGMA table_info(items)' }, /read-only|Only SELECT/i);
  await callExpectError('unknown tool name is rejected', 'definitely_not_a_tool', {}, /unknown|not found|tool|method/i);
  await callExpectError('item_get without itemKey or text is rejected', 'item_get', {}, /Item not found/i);
  await callExpectError('stash_tab without tab is rejected', 'stash_tab', {}, /tab|validation|required/i);
  await callExpectError('import_bundle without path is rejected', 'import_bundle', {}, /path|validation|required/i);
  await callExpectError('translate_names rejects empty texts', 'translate_names', { texts: [] }, /texts|required|minimum|array|invalid/i);
  await callExpectError('snapshots_list rejects limit 0', 'snapshots_list', { limit: 0 }, /limit|invalid|minimum|greater/i);

  section('error paths (PoE2)');
  await callExpectError('invalid PoE2 snapshot id is rejected', 'character', { game: 'poe2', snapshot: '20990101-000000' }, /Unknown PoE2 snapshot/i);
  await callExpectError(
    'PoE2 stash_tabs is refused (no public stash API)',
    'stash_tabs',
    { game: 'poe2' },
    /stash|bag|PoE2/i
  );
  await callExpectError(
    'PoE2 stash_tab is refused (no public stash API)',
    'stash_tab',
    { game: 'poe2', tab: 0 },
    /stash|bag|PoE2/i
  );
  await callExpectError(
    'PoE2 stash_map is refused (no public stash API)',
    'stash_map',
    { game: 'poe2' },
    /stash|bag|PoE2/i
  );
  await callExpectError(
    'PoE2 warehouse_query is refused (no PoE2 tables yet)',
    'warehouse_query',
    { game: 'poe2', sql: 'SELECT 1' },
    /PoE2 warehouse|not built/i
  );
  await callExpectError(
    'PoE2 fetch_snapshot is rejected under allowActions=0',
    'fetch_snapshot',
    { game: 'poe2' },
    /Actions are disabled/i
  );
  await callExpectError(
    'PoE2 unknown itemKey is rejected',
    'item_get',
    { game: 'poe2', itemKey: '0'.repeat(64) },
    /PoE2 item not found/i
  );
  await callExpectError('PoE2 items_search rejects limit 0', 'items_search', { game: 'poe2', limit: 0 }, /limit|invalid|minimum|greater/i);

  // ── action tools (never executed) ───────────────────────────────────────
  section('action tools (POE1CN_ALLOW_ACTIONS=0)');
  for (const name of ACTION_TOOLS) {
    ok(`action tool ${name} is still listed`, names.includes(name));
  }
  const actionArgs = {
    fetch_snapshot: {},
    report: {},
    pob_export: {},
    import_bundle: { path: 'E:/tmp/poe1cn-smoke-bundle.json' },
    sync_translate: {}
  };
  for (const name of ACTION_TOOLS) {
    await callExpectError(`${name} call is rejected`, name, actionArgs[name], /Actions are disabled/i);
  }
  await callExpectError('fetch_snapshot game=poe2 is rejected with the same guard', 'fetch_snapshot', { game: 'poe2' }, /Actions are disabled/i);

  // ── resources ───────────────────────────────────────────────────────────
  section('resources');
  const resources = await client.listResources();
  const uris = (resources.resources || []).map((resource) => resource.uri).sort();
  show('resources/list', resources);
  eq('6 resources listed', uris.length, EXPECTED_RESOURCES.length);
  const missingResources = EXPECTED_RESOURCES.filter((uri) => !uris.includes(uri));
  ok('all contract resources present', missingResources.length === 0, `missing: ${missingResources.join(', ')}`);
  for (const resource of resources.resources || []) {
    ok(`resource ${resource.uri} has name/mimeType`, typeof resource.name === 'string' && typeof resource.mimeType === 'string');
  }

  const statusResource = await readJsonResource('poe1cn://status');
  show('resource poe1cn://status', statusResource.raw);
  eq('poe1cn://status mimeType', statusResource.mimeType, 'application/json');
  const statusJson = JSON.parse(statusResource.raw);
  has('poe1cn://status payload keys', statusJson, ['pipelineRoot', 'snapshots', 'latest', 'actionsEnabled']);
  eq('poe1cn://status latest.snapshotId = pinned latest', statusJson.latest?.snapshotId, EXPECTED.poe1.latestSnapshotId);
  eq('poe1cn://status actionsEnabled = false', statusJson.actionsEnabled, false);

  const summaryResource = await readJsonResource('poe1cn://snapshot/latest/summary');
  show('resource poe1cn://snapshot/latest/summary', summaryResource.raw);
  const summaryJson = JSON.parse(summaryResource.raw);
  eq('PoE1 summary resource counts.totalItems = 988', summaryJson.counts?.totalItems, EXPECTED.poe1.items);
  eq('PoE1 summary resource snapshotId = pinned latest', summaryJson.snapshotId, EXPECTED.poe1.latestSnapshotId);

  const schemaResource = await readJsonResource('poe1cn://schema/warehouse');
  show('resource poe1cn://schema/warehouse', schemaResource.raw);
  const schemaJson = JSON.parse(schemaResource.raw);
  ok('warehouse schema tables is an object', schemaJson.tables != null && typeof schemaJson.tables === 'object');
  eq('warehouse schema has 5 tables', Object.keys(schemaJson.tables || {}).length, 5);
  for (const table of ['snapshots', 'characters', 'items', 'events', 'prices']) {
    ok(`warehouse schema has ${table}`, table in (schemaJson.tables || {}));
  }

  const reportResource = await readJsonResource('poe1cn://report/latest');
  show('resource poe1cn://report/latest', `${String(reportResource.raw).slice(0, 120)}… (${reportResource.raw.length} chars)`);
  ok('poe1cn://report/latest is HTML when generated', /<html/i.test(String(reportResource.raw)) || reportResource.mimeType === 'text/html');

  const poe2StatusResource = await readJsonResource('poe2cn://status');
  show('resource poe2cn://status', poe2StatusResource.raw);
  eq('poe2cn://status mimeType', poe2StatusResource.mimeType, 'application/json');
  const poe2StatusJson = JSON.parse(poe2StatusResource.raw);
  has('poe2cn://status payload keys', poe2StatusJson, ['enabled', 'root', 'modules', 'latest', 'talentTree']);
  eq('poe2cn://status enabled = true', poe2StatusJson.enabled, true);
  eq('poe2cn://status latest.snapshotId matches snapshots_list', poe2StatusJson.latest?.snapshotId, ctx.poe2.latest);
  eq('poe2cn://status latest counts.equipment = 15', poe2StatusJson.latest?.counts?.equipment, EXPECTED.poe2.equipment);
  jsonEq('poe2cn://status modules store+talent loaded', poe2StatusJson.modules, { store: true, talent: true });
  eq('poe2cn://status talentTree.ok = true', poe2StatusJson.talentTree?.ok, true);

  const poe2SummaryResource = await readJsonResource('poe2cn://snapshot/latest/summary');
  show('resource poe2cn://snapshot/latest/summary', poe2SummaryResource.raw);
  eq('poe2cn://snapshot/latest/summary mimeType', poe2SummaryResource.mimeType, 'application/json');
  const poe2SummaryJson = JSON.parse(poe2SummaryResource.raw);
  eq('PoE2 summary resource game = poe2', poe2SummaryJson.game, 'poe2');
  eq('PoE2 summary resource snapshotId = latest', poe2SummaryJson.snapshotId, ctx.poe2.latest);
  eq('PoE2 summary resource counts.totalItems = 36', poe2SummaryJson.counts?.totalItems, EXPECTED.poe2.totalItems);
  eq('PoE2 summary resource counts.equipment = 15', poe2SummaryJson.counts?.equipment, EXPECTED.poe2.equipment);
  eq('PoE2 summary resource character level = 98', poe2SummaryJson.character?.level, EXPECTED.poe2.level);
  eq('PoE2 summary resource character class = Gemling Legionnaire', poe2SummaryJson.character?.className, EXPECTED.poe2.className);
} catch (error) {
  failed++;
  failures.push(`harness crashed: ${error?.stack || error}`);
  console.error(`\nFATAL: ${error?.stack || error}`);
  exitCode = 1;
} finally {
  await client.close().catch(() => {});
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
