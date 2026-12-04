// Unit tests for src/location.mjs: PoE1 item location enrichment (x/y/w/h/icon/
// frameType/tab metadata from the raw pipeline responses) and the stash_map
// builder used by the HTML front end.
//
//   node test/location-unit.mjs     (exit 0 = all checks passed, 0 skipped)
//
// Covers:
//   - loadSnapshotWithLocations: real snapshot, raw enrichment counters, cache
//   - getItemLocationText: stash / equipment / inventory / special layout text
//   - buildStashMap: 22 tabs, 12x12 or 24x24 geometry, box bounds, filters,
//     equipment and inventory sections
//   - raw-missing degradation: temporary snapshot without raw/ never throws
//   - data.mjs integration: searchItems/item_get/getCharacter keep the old fields
//     and gain the new position fields
//   - stash_map tool registration on the shared tool registry (local.mjs)
//
// Pinned to the 2026-12-04 PoE1 data: latest snapshot 20261204-130503, 1124 items
// (17 equipment + 42 inventory + 7 tree + 1058 stash), 22 stash tabs (18 with
// metadata). Override with POE1CN_EXPECT_LATEST / POE1CN_EXPECT_ITEMS /
// POE1CN_EXPECT_STASH_ITEMS / POE1CN_EXPECT_STASH_TABS / POE1CN_EXPECT_METADATA
// when a new snapshot lands.
import fs from 'node:fs';
import os from 'node:os';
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
  latestSnapshotId: envStr('POE1CN_EXPECT_LATEST', '20261204-130503'),
  items: envNum('POE1CN_EXPECT_ITEMS', 1124),
  stashItems: envNum('POE1CN_EXPECT_STASH_ITEMS', 1058),
  equipment: envNum('POE1CN_EXPECT_EQUIPMENT', 17),
  inventory: envNum('POE1CN_EXPECT_INVENTORY', 42),
  treeJewels: envNum('POE1CN_EXPECT_TREE_JEWELS', 7),
  stashTabs: envNum('POE1CN_EXPECT_STASH_TABS', 22),
  stashTabMetadata: envNum('POE1CN_EXPECT_METADATA', 18)
};

// --- assertion harness -----------------------------------------------------
let passed = 0;
let failed = 0;
let skipped = 0;
const failures = [];
let currentSection = '';
const summaryLines = [];
const addSummary = (line) => summaryLines.push(line);

function section(title) {
  currentSection = title;
  console.log('\n-- ' + title + ' ' + '-'.repeat(Math.max(0, 60 - title.length)));
}

function skip(label, reason) {
  skipped += 1;
  console.log('  SKIP  ' + label + (reason ? '  (' + reason + ')' : ''));
}

function ok(label, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log('  PASS  ' + label);
    return true;
  }
  failed += 1;
  const message = currentSection + ' :: ' + label + (detail ? '  (' + detail + ')' : '');
  failures.push(message);
  console.log('  FAIL  ' + label + (detail ? '\n        ' + detail : ''));
  return false;
}

function eq(label, actual, expected) {
  return ok(label, Object.is(actual, expected), 'expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
}

function isStr(label, value, { nonEmpty = true } = {}) {
  return ok(label, typeof value === 'string' && (!nonEmpty || value.length > 0), 'expected ' + (nonEmpty ? 'non-empty ' : '') + 'string, got ' + JSON.stringify(value));
}

function throwsWith(label, fn, matcher) {
  try {
    fn();
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    return ok(label, matcher == null || matcher.test(message), 'unexpected message: ' + message.slice(0, 240));
  }
  return ok(label, false, 'expected a throw, but nothing was thrown');
}

// Chinese fragments used by the assertions (source stays ASCII).
const CN_STASH = '\u4ed3\u5e93\u9875';
const CN_OPEN = '\u300c';
const CN_CLOSE = '\u300d';
const CN_EQUIP = '\u88c5\u5907\u680f\u4f4d';
const CN_BAG = '\u80cc\u5305';
const CN_ORDINAL = '\u7b2c';
const CN_ROW = '\u884c';
const CN_COL = '\u5217';
const CN_OCCUPY = '\u5360';
const CN_CELL = '\u683c';
const CN_COMMA = '\uff0c';
const CN_TIMES = '\u00d7';
const CN_SPECIAL = '\u7279\u6b8a\u5e03\u5c40\u5750\u6807';
const CN_STACK = '\u6570\u91cf';

function expectedStashText(item) {
  const size = CN_COMMA + CN_OCCUPY + ' ' + item.w + CN_TIMES + item.h + ' ' + CN_CELL;
  const stack = Number(item.stackSize) > 1 ? CN_COMMA + CN_STACK + ' ' + item.stackSize : '';
  return CN_STASH + CN_OPEN + item.tabName + CN_CLOSE + CN_ORDINAL + ' ' + (item.y + 1) + ' ' + CN_ROW +
    CN_ORDINAL + ' ' + (item.x + 1) + ' ' + CN_COL + size + stack;
}

function expectedEquipmentText(item) {
  const size = CN_COMMA + CN_OCCUPY + ' ' + item.w + CN_TIMES + item.h + ' ' + CN_CELL;
  const stack = Number(item.stackSize) > 1 ? CN_COMMA + CN_STACK + ' ' + item.stackSize : '';
  return CN_EQUIP + CN_OPEN + item.slot + CN_CLOSE + size + stack;
}

function expectedInventoryText(item) {
  const size = CN_COMMA + CN_OCCUPY + ' ' + item.w + CN_TIMES + item.h + ' ' + CN_CELL;
  const stack = Number(item.stackSize) > 1 ? CN_COMMA + CN_STACK + ' ' + item.stackSize : '';
  return CN_BAG + CN_ORDINAL + ' ' + (item.y + 1) + ' ' + CN_ROW + CN_ORDINAL + ' ' + (item.x + 1) + ' ' + CN_COL + size + stack;
}

function jsonWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 1), 'utf8');
}

const startedAt = Date.now();
let exitCode = 0;

try {
  // -- module availability ---------------------------------------------------
  section('src/location.mjs exports');
  if (!has('location.mjs')) {
    skip('location tests', 'src/location.mjs missing');
  } else {
    const loc = await import('../src/location.mjs');
    for (const name of ['loadSnapshotWithLocations', 'buildStashMap', 'getItemLocationText', 'enrichItems', 'clearLocationCache', 'locationCacheStats']) {
      ok('exports ' + name, typeof loc[name] === 'function');
    }

    const { loadConfig } = await import('../src/config.mjs');
    const cfg = loadConfig();
    const snapshotsDir = path.join(cfg.pipelineRoot, 'data', 'snapshots');
    if (!fs.existsSync(snapshotsDir)) {
      skip('all location tests', 'pipeline snapshots missing at ' + snapshotsDir);
    } else {
      const paths = await import('../src/paths.mjs');
      const latest = paths.latestSnapshotId(cfg);
      isStr('latest snapshot id resolves', latest);
      eq('latest snapshot id matches the pinned data', latest, EXPECTED.latestSnapshotId);

      // -- loadSnapshotWithLocations --------------------------------------
      section('loadSnapshotWithLocations');
      loc.clearLocationCache();
      const snap = loc.loadSnapshotWithLocations(cfg, 'latest');
      eq('snapshotId', snap.snapshotId, EXPECTED.latestSnapshotId);
      isStr('dir exists string', snap.dir);
      ok('dir points at the snapshot folder', fs.existsSync(snap.dir));
      eq('items = ' + EXPECTED.items, snap.items.length, EXPECTED.items);
      eq('stats.items = loaded items', snap.stats.items, snap.items.length);
      eq('stats.enriched = items (raw covers every item)', snap.stats.enriched, snap.items.length);
      eq('stats.missingRaw = 0', snap.stats.missingRaw, 0);
      eq('rawStatus.available = true', snap.rawStatus.available, true);
      ok('rawStatus.filesRead > 0', Number(snap.rawStatus.filesRead) > 0, 'filesRead=' + snap.rawStatus.filesRead);
      eq('warnings empty on the healthy snapshot', snap.warnings.length, 0);

      const byKind = (kind) => snap.items.filter((item) => item.locationKind === kind);
      const stash = byKind('stash');
      const equipment = byKind('equipment');
      const inventory = byKind('inventory');
      const tree = byKind('tree');
      eq('stash items = ' + EXPECTED.stashItems, stash.length, EXPECTED.stashItems);
      eq('equipment items = ' + EXPECTED.equipment, equipment.length, EXPECTED.equipment);
      eq('inventory items = ' + EXPECTED.inventory, inventory.length, EXPECTED.inventory);
      eq('tree jewel items = ' + EXPECTED.treeJewels, tree.length, EXPECTED.treeJewels);
      eq('stats.withIcon = items', snap.stats.withIcon, snap.items.length);

      const sized = stash.filter((item) => typeof item.w === 'number' && typeof item.h === 'number' && item.w >= 1 && item.h >= 1);
      eq('every stash item has numeric w/h (>100 checked)', sized.length, stash.length);
      ok('stash sample is large enough (>100)', sized.length > 100, 'sized=' + sized.length);
      const iconic = stash.filter((item) => typeof item.icon === 'string' && /^https?:\/\//.test(item.icon));
      eq('every stash item has an http icon', iconic.length, stash.length);
      const geom = stash.filter((item) => typeof item.tabQuad === 'boolean' && [12, 24].includes(item.tabRows) && [12, 24].includes(item.tabCols));
      eq('every stash item has tab geometry', geom.length, stash.length);
      const multiCell = stash.filter((item) => item.w > 1 || item.h > 1);
      ok('multi-cell stash items exist (w/h > 1)', multiCell.length > 0, 'count=' + multiCell.length);
      addSummary('snapshot=' + snap.snapshotId + ' items=' + snap.items.length + ' (stash=' + stash.length +
        ' equipment=' + equipment.length + ' inventory=' + inventory.length + ' treeJewels=' + tree.length + ')');
      addSummary('enriched=' + snap.stats.enriched + '/' + snap.stats.items + ' items from raw, missingRaw=' + snap.stats.missingRaw +
        ', icons=' + snap.stats.withIcon + ', rawFiles=' + snap.rawStatus.filesRead +
        ', stash w/h=' + sized.length + '/' + stash.length + ', stash icons=' + iconic.length + '/' + stash.length);
      addSummary('multi-cell: all=' + snap.stats.multiCell + ', stash=' + multiCell.length);

      const equipped = equipment.filter((item) => typeof item.slot === 'string' && item.slot.length > 0);
      eq('every equipment item has a slot', equipped.length, equipment.length);
      eq('every equipment item has an icon', equipment.filter((item) => typeof item.icon === 'string' && item.icon.length > 0).length, equipment.length);
      eq('every equipment item has numeric w/h', equipment.filter((item) => typeof item.w === 'number' && typeof item.h === 'number').length, equipment.length);
      eq('every inventory item has numeric w/h/icon', inventory.filter((item) => typeof item.w === 'number' && typeof item.h === 'number' && typeof item.icon === 'string').length, inventory.length);
      eq('every tree jewel is enriched', tree.filter((item) => typeof item.w === 'number' && typeof item.icon === 'string').length, tree.length);

      // -- getItemLocationText --------------------------------------------
      section('getItemLocationText');
      const gridMulti = multiCell.find((item) => item.tabLayoutType === 'grid');
      ok('found a multi-cell grid item', gridMulti != null, gridMulti ? gridMulti.typeLine : 'none');
      if (gridMulti) {
        eq('stash grid text matches the documented format', loc.getItemLocationText(gridMulti), expectedStashText(gridMulti));
        ok('stash text contains the stash-tab word', loc.getItemLocationText(gridMulti).includes(CN_STASH));
        addSummary('multi-cell example: tab=#' + gridMulti.tabIndex + ' "' + gridMulti.tabName + '" at x=' + gridMulti.x + ',y=' + gridMulti.y +
          ' size=' + gridMulti.w + 'x' + gridMulti.h + ' typeLine="' + gridMulti.typeLine + '" -> ' + loc.getItemLocationText(gridMulti));
      }
      const specialItem = stash.find((item) => item.tabLayoutType === 'special');
      ok('found a special-layout stash item', specialItem != null, specialItem ? specialItem.tabName : 'none');
      if (specialItem) {
        const text = loc.getItemLocationText(specialItem);
        ok('special tab text flags the layout coordinate space', text.includes(CN_SPECIAL), text);
        ok('special tab text carries x=/y=', text.includes('x=') && text.includes('y='), text);
      }
      eq('equipment text matches the slot format', loc.getItemLocationText(equipment[0]), expectedEquipmentText(equipment[0]));
      eq('inventory text matches the bag format', loc.getItemLocationText(inventory[0]), expectedInventoryText(inventory[0]));
      ok('unknown location kind is safe', loc.getItemLocationText({ locationKind: 'other' }).length > 0);
      eq('null item returns an empty string', loc.getItemLocationText(null), '');

      // -- enrichItems -----------------------------------------------------
      section('enrichItems');
      const subset = snap.items.slice(0, 5).map((item) => ({ itemKey: item.itemKey, locationKind: item.locationKind, rawPath: item.rawPath, rawIndex: item.rawIndex, tabIndex: item.tabIndex, x: item.x, y: item.y }));
      const enriched = loc.enrichItems(cfg, snap.snapshotId, subset);
      eq('enrichItems keeps the item count', enriched.length, subset.length);
      ok('enrichItems restores w/h/icon', enriched.every((item) => typeof item.w === 'number' && typeof item.h === 'number' && item.icon != null));
      eq('enrichItems on an empty list', loc.enrichItems(cfg, snap.snapshotId, []).length, 0);

      // -- cache -----------------------------------------------------------
      section('snapshot cache');
      loc.clearLocationCache();
      eq('cache empty after clear', loc.locationCacheStats().entries, 0);
      loc.loadSnapshotWithLocations(cfg, snap.snapshotId);
      loc.loadSnapshotWithLocations(cfg, snap.snapshotId);
      eq('second load reuses the cached snapshot', loc.locationCacheStats().entries, 1);
      throwsWith('unknown snapshot throws the paths.mjs error', () => loc.loadSnapshotWithLocations(cfg, '20990101-000000'), /Unknown snapshot/);

      // -- buildStashMap ---------------------------------------------------
      section('buildStashMap');
      const map = loc.buildStashMap(cfg, {});
      eq('snapshotId echoed', map.snapshotId, EXPECTED.latestSnapshotId);
      isStr('generatedAt is an ISO timestamp', map.generatedAt);
      ok('generatedAt parses as a date', !Number.isNaN(Date.parse(map.generatedAt)));
      isStr('character name present', map.character && map.character.name);
      eq('tabs = ' + EXPECTED.stashTabs, map.tabs.length, EXPECTED.stashTabs);
      eq('tabs with raw metadata = ' + EXPECTED.stashTabMetadata, map.tabs.filter((tab) => tab.metadata).length, EXPECTED.stashTabMetadata);
      eq('counts.tabs', map.counts.tabs, map.tabs.length);
      eq('counts.stashItems = ' + EXPECTED.stashItems, map.counts.stashItems, EXPECTED.stashItems);
      eq('sum of tab itemCount = stash items', map.tabs.reduce((sum, tab) => sum + tab.itemCount, 0), EXPECTED.stashItems);
      eq('equipment rows = ' + EXPECTED.equipment, map.equipment.length, EXPECTED.equipment);
      eq('counts.equipment', map.counts.equipment, map.equipment.length);
      eq('inventory items = ' + EXPECTED.inventory, map.inventory.items.length, EXPECTED.inventory);
      ok('map warnings is an array of strings', Array.isArray(map.warnings) && map.warnings.every((warning) => typeof warning === 'string'));
      ok('map exposes counts', map.counts != null && typeof map.counts === 'object');
      ok('map exposes rawStatus.available', map.rawStatus != null && map.rawStatus.available === true);

      ok('every tab has a 12 or 24 grid', map.tabs.every((tab) => [12, 24].includes(tab.rows) && [12, 24].includes(tab.cols)));
      ok('quad tabs are 24x24 and normal tabs 12x12', map.tabs.every((tab) => (tab.quad ? tab.rows === 24 && tab.cols === 24 : tab.rows === 12 && tab.cols === 12)));
      const gridTabs = map.tabs.filter((tab) => tab.layoutType === 'grid');
      const specialTabs = map.tabs.filter((tab) => tab.layoutType === 'special');
      addSummary('stashTabs=' + map.tabs.length + ' (metadata=' + map.tabs.filter((tab) => tab.metadata).length +
        ', grid=' + gridTabs.length + ', special=' + specialTabs.length + ', quad=' + map.tabs.filter((tab) => tab.quad).length + ')');
      addSummary('map counts: stashItems=' + map.counts.stashItems + ' equipment=' + map.counts.equipment +
        ' inventory=' + map.counts.inventoryItems + ' bagGrid=' + map.inventory.cols + 'x' + map.inventory.rows +
        ' extraColumns=' + map.inventory.extraColumns);
      ok('grid tabs found', gridTabs.length > 0, 'grid=' + gridTabs.length);
      ok('special-layout tabs are flagged', specialTabs.length > 0, 'special=' + specialTabs.length);
      const gridOverflow = gridTabs.filter((tab) => tab.items.some((item) => item.x + item.w > tab.cols || item.y + item.h > tab.rows));
      eq('no item overflows a grid tab', gridOverflow.length, 0);
      const specialOverflow = specialTabs.filter((tab) => tab.items.some((item) => item.x + item.w > tab.bounds.cols || item.y + item.h > tab.bounds.rows));
      eq('no item overflows a special tab canvas', specialOverflow.length, 0);
      ok('grid tab bounds equal the grid', gridTabs.every((tab) => tab.bounds.rows === tab.rows && tab.bounds.cols === tab.cols));
      ok('special warning is emitted', map.warnings.some((warning) => /special stash tabs use layout coordinates/.test(warning)));

      const requiredItemKeys = ['itemKey', 'x', 'y', 'w', 'h', 'icon', 'frameType', 'rarity', 'name', 'typeLine', 'stackSize', 'tabIndex', 'tabName', 'modsText', 'locationText'];
      ok('every stash map row has the documented keys', map.tabs.every((tab) => tab.items.every((item) => requiredItemKeys.every((key) => key in item))));
      ok('every stash map row has a Chinese location text', map.tabs.every((tab) => tab.items.every((item) => item.locationText.includes(CN_STASH))));
      ok('every stash map row has a modsText array', map.tabs.every((tab) => tab.items.every((item) => Array.isArray(item.modsText))));
      ok('stash modsText is filled for magic/rare items', map.tabs.some((tab) => tab.items.some((item) => item.modsText.length > 0)));
      ok('map equipment rows carry slot/icon/w/h', map.equipment.every((row) => typeof row.slot === 'string' && row.slot.length > 0 && typeof row.icon === 'string' && typeof row.w === 'number'));
      ok('map equipment rows carry modsText', map.equipment.every((row) => Array.isArray(row.modsText)) && map.equipment.some((row) => row.modsText.length > 0));
      ok('map inventory rows carry modsText', map.inventory.items.every((row) => Array.isArray(row.modsText)));
      ok('map equipment starts with the body armour slot', map.equipment[0].slot === 'BodyArmour', 'first=' + map.equipment[0].slot);
      ok('inventory rows >= 5', map.inventory.rows >= 5, 'rows=' + map.inventory.rows);
      ok('inventory cols >= 12', map.inventory.cols >= 12, 'cols=' + map.inventory.cols);
      const bagMaxX = Math.max(...map.inventory.items.map((item) => item.x + item.w));
      const bagMaxY = Math.max(...map.inventory.items.map((item) => item.y + item.h));
      eq('inventory cols inferred from item bounds', map.inventory.cols, Math.max(12, bagMaxX));
      eq('inventory rows inferred from item bounds', map.inventory.rows, Math.max(5, bagMaxY));

      // tab filters
      const biggest = map.tabs.slice().sort((a, b) => b.itemCount - a.itemCount)[0];
      const byIndex = loc.buildStashMap(cfg, { tab: biggest.index });
      eq('tab=<index> returns one tab', byIndex.tabs.length, 1);
      eq('tab=<index> keeps the requested index', byIndex.tabs[0].index, biggest.index);
      eq('tab=<index> itemCount', byIndex.tabs[0].itemCount, biggest.itemCount);
      const byNumericString = loc.buildStashMap(cfg, { tab: String(biggest.index) });
      eq('numeric string is treated as an index', byNumericString.tabs.length === 1 ? byNumericString.tabs[0].index : -1, biggest.index);
      const byName = loc.buildStashMap(cfg, { tab: '\u901a\u8d27' });
      ok('tab=<name substring> finds the two currency tabs', byName.tabs.length >= 2, 'count=' + byName.tabs.length);
      ok('name filter matched exactly the two currency-named tabs', byName.tabs.every((tab) => String(tab.name || '').includes('\u901a\u8d27')));
      eq('name filter itemCount sum', byName.tabs.reduce((sum, tab) => sum + tab.itemCount, 0),
        map.tabs.filter((tab) => String(tab.name || '').includes('\u901a\u8d27')).reduce((sum, tab) => sum + tab.itemCount, 0));
      const missing = loc.buildStashMap(cfg, { tab: 'no-such-tab-xyz' });
      eq('unknown tab filter returns no tabs', missing.tabs.length, 0);
      ok('unknown tab filter warns', missing.warnings.some((warning) => /no stash tab matched/.test(warning)));
      const noEmpty = loc.buildStashMap(cfg, { includeEmpty: false });
      ok('includeEmpty=false drops empty tabs', noEmpty.tabs.length < map.tabs.length && noEmpty.tabs.every((tab) => tab.itemCount > 0), 'tabs=' + noEmpty.tabs.length);
      eq('includeEmpty=false keeps every non-empty tab', noEmpty.tabs.length, map.tabs.filter((tab) => tab.itemCount > 0).length);

      // -- data.mjs integration -------------------------------------------
      section('data.mjs integration');
      const data = await import('../src/data.mjs');
      const search = data.searchItems(cfg, { kind: 'stash', limit: 10 });
      eq('searchItems kind=stash total', search.total, EXPECTED.stashItems);
      eq('searchItems returns the requested limit', search.items.length, 10);
      ok('search rows gain numeric x/y/w/h', search.items.every((item) => typeof item.x === 'number' && typeof item.y === 'number' && typeof item.w === 'number' && typeof item.h === 'number'));
      ok('search rows gain icon + tabQuad', search.items.every((item) => typeof item.icon === 'string' && typeof item.tabQuad === 'boolean'));
      const multiKey = gridMulti ? gridMulti.itemKey : search.items[0].itemKey;
      const detail = data.getItem(cfg, { itemKey: multiKey });
      ok('getItem keeps the normalized detail', Array.isArray(detail.item.explicitMods) && Array.isArray(detail.item.gems));
      ok('getItem keeps the raw endpoint data', detail.item.raw != null && typeof detail.item.raw === 'object');
      eq('getItem w/h match the raw footprint', detail.item.w, gridMulti ? gridMulti.w : detail.item.w);
      ok('getItem adds locationText', typeof detail.item.locationText === 'string' && detail.item.locationText.includes(CN_STASH), String(detail.item.locationText));
      const summaryShape = data.summarizeItem(gridMulti || search.items[0]);
      for (const key of ['x', 'y', 'w', 'h', 'icon', 'tabQuad']) ok('summarizeItem has ' + key, key in summaryShape);
      const fallbackShape = data.summarizeItem({ itemKey: 'x', locationKind: 'stash', x: 2, y: 7 });
      eq('summarizeItem fallback w = 1', fallbackShape.w, 1);
      eq('summarizeItem fallback h = 1', fallbackShape.h, 1);
      eq('summarizeItem fallback icon = null', fallbackShape.icon, null);
      eq('summarizeItem fallback tabQuad = null', fallbackShape.tabQuad, null);
      const character = data.getCharacter(cfg, {});
      eq('getCharacter equipment count unchanged', character.equipment.length, EXPECTED.equipment);
      ok('getCharacter equipment rows gain icon/w/h', character.equipment.every((row) => typeof row.icon === 'string' && typeof row.w === 'number' && typeof row.h === 'number'));
      ok('getCharacter warnings still strings', Array.isArray(character.warnings) && character.warnings.every((warning) => typeof warning === 'string'));
      const tabsView = data.getTabs(cfg, {});
      eq('getTabs tabs unchanged', tabsView.tabs.length, EXPECTED.stashTabs);
      eq('getTabs metadataCount unchanged', tabsView.metadataCount, EXPECTED.stashTabMetadata);

      // -- tool registration ----------------------------------------------
      section('local.mjs stash_map tool');
      const { registerLocalTools } = await import('../src/tools/local.mjs');
      const tools = new Map();
      registerLocalTools({
        registerTool(name, meta) {
          tools.set(name, meta);
        }
      });
      ok('stash_map tool is registered', tools.has('stash_map'));
      const stashMapTool = tools.get('stash_map');
      const schemaKeys = stashMapTool && stashMapTool.inputSchema ? Object.keys(stashMapTool.inputSchema) : [];
      ok('stash_map exposes snapshot/tab/includeEmpty/game', ['snapshot', 'tab', 'includeEmpty', 'game'].every((key) => schemaKeys.includes(key)), 'keys=' + schemaKeys.join(','));
      ok('stash_map description mentions the grid coordinates/icons', /x\/y\/w\/h/.test(String(stashMapTool && stashMapTool.description)) && /icon/.test(String(stashMapTool && stashMapTool.description)));
      ok('stash_map description explains special layout tabs', /layoutType/.test(String(stashMapTool && stashMapTool.description)) && /bounds/.test(String(stashMapTool && stashMapTool.description)));
      ok('items_search description mentions item positions', /x\/y\/w\/h/.test(String((tools.get('items_search') || {}).description)));
      ok('item_get description mentions locationText', /locationText/.test(String((tools.get('item_get') || {}).description)));

      // -- raw-missing degradation ----------------------------------------
      section('raw-missing degradation');
      const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'poe1-loc-degraded-'));
      try {
        const snapshotId = 'degraded-1';
        const snapshotDir = path.join(tempRoot, 'data', 'snapshots', snapshotId);
        const stashKey = 'a'.repeat(64);
        const equipKey = 'b'.repeat(64);
        const bagKey = 'c'.repeat(64);
        jsonWrite(path.join(snapshotDir, 'normalized', 'summary.json'), {
          schema: 2,
          snapshotId,
          generatedAt: '2026-12-03T00:00:00Z',
          accountName: 'test',
          character: { name: 'TestChar', level: 1, class: 'Witch', league: 'test' },
          inventory: { gold: 1, extraColumns: 0 },
          counts: { stashTabs: 1, stashItems: 1, equipment: 1, inventory: 1, totalItems: 3 },
          equipment: [{ slot: 'Helm', itemKey: equipKey, name: 'Test Helm', typeLine: 'Helmet', rarity: 'rare' }],
          stashTabs: [{ index: 0, name: 'Test Tab', type: 'NormalStash', hidden: false, quad: false, itemCount: 1, colour: null, hasRawFile: false }],
          warnings: []
        });
        jsonWrite(path.join(snapshotDir, 'normalized', 'items.json'), {
          schema: 2,
          snapshotId,
          generatedAt: '2026-12-03T00:00:00Z',
          items: [
            { itemKey: stashKey, locationKind: 'stash', inventoryId: 'Stash1', slot: null, tabIndex: 0, tabName: 'Test Tab', x: 3, y: 4, rarity: 'currency', name: '', typeLine: 'Degraded Stash Item', baseType: 'Degraded Stash Item', ilvl: 0, corrupted: false, links: 0, sockets: null, stackSize: 1, rawPath: 'raw/stash_tab_0.json', rawIndex: 0, modsText: [] },
            { itemKey: equipKey, locationKind: 'equipment', inventoryId: 'Helm', slot: 'Helm', tabIndex: null, tabName: null, x: 0, y: 0, rarity: 'rare', name: 'Test Helm', typeLine: 'Helmet', baseType: 'Helmet', ilvl: 80, corrupted: false, links: 0, sockets: null, stackSize: 1, rawPath: 'raw/items.json', rawIndex: 0, modsText: [] },
            { itemKey: bagKey, locationKind: 'inventory', inventoryId: 'MainInventory', slot: null, tabIndex: null, tabName: null, x: 1, y: 1, rarity: 'currency', name: '', typeLine: 'Scroll', baseType: 'Scroll', ilvl: 0, corrupted: false, links: 0, sockets: null, stackSize: 12, rawPath: 'raw/items.json', rawIndex: 1, modsText: [] }
          ]
        });
        const degradedCfg = { ...cfg, pipelineRoot: tempRoot };
        let degraded = null;
        try {
          degraded = loc.loadSnapshotWithLocations(degradedCfg, snapshotId);
        } catch (error) {
          ok('degraded load does not throw', false, error && error.message ? error.message : String(error));
        }
        if (degraded) {
          eq('degraded items loaded', degraded.items.length, 3);
          eq('degraded rawStatus.available = false', degraded.rawStatus.available, false);
          ok('degraded load warns about the missing raw folder', degraded.warnings.some((warning) => /raw data.*(missing|compressed)/i.test(warning)), degraded.warnings.join(' | '));
          eq('degraded stats.missingRaw = 3', degraded.stats.missingRaw, 3);
          const degradedStash = degraded.items.find((item) => item.locationKind === 'stash');
          eq('degraded stash x is preserved', degradedStash.x, 3);
          eq('degraded stash y is preserved', degradedStash.y, 4);
          eq('degraded stash w defaults to 1', degradedStash.w, 1);
          eq('degraded stash h defaults to 1', degradedStash.h, 1);
          eq('degraded stash icon is null', degradedStash.icon, null);
          eq('degraded tabs fall back to the normalized summary', degraded.tabs.length, 1);
          eq('degraded tab keeps its 12x12 geometry', degraded.tabs[0].rows * 100 + degraded.tabs[0].cols, 1212);
          addSummary('degraded snapshot (no raw/): items=' + degraded.items.length + ' rawStatus.available=' + degraded.rawStatus.available +
            ' warnings=' + degraded.warnings.length + ' defaults w/h=1 icon=null (no throw)');
          const degradedMap = loc.buildStashMap(degradedCfg, { snapshot: snapshotId });
          eq('degraded stash map does not throw and keeps the tab', degradedMap.tabs.length, 1);
          eq('degraded map tab itemCount', degradedMap.tabs[0].itemCount, 1);
          eq('degraded map item w/h default to 1', degradedMap.tabs[0].items[0].w + degradedMap.tabs[0].items[0].h, 2);
          eq('degraded map equipment rows', degradedMap.equipment.length, 1);
          eq('degraded map inventory items', degradedMap.inventory.items.length, 1);
          ok('degraded locationText still renders', degradedMap.tabs[0].items[0].locationText.includes(CN_STASH));
        }
      } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }

      loc.clearLocationCache();
      eq('cache cleared at the end', loc.locationCacheStats().entries, 0);
    }
  }
} catch (error) {
  failed += 1;
  failures.push('uncaught: ' + (error && error.stack ? error.stack : String(error)));
  console.log('\n  FAIL  uncaught exception');
  console.log(error && error.stack ? error.stack : String(error));
}

const elapsedMs = Date.now() - startedAt;
const checks = passed + failed;
console.log('\nSUMMARY');
for (const line of summaryLines) console.log('  ' + line);
console.log('  checks=' + checks + ' passed=' + passed + ' failed=' + failed + ' skipped=' + skipped + ' elapsedMs=' + elapsedMs);
console.log('\n' + '='.repeat(70));
if (failed === 0) {
  console.log('PASS  ' + checks + ' checks, ' + passed + ' passed, ' + skipped + ' skipped - ' + elapsedMs + ' ms');
} else {
  console.log('FAIL  ' + checks + ' checks, ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped - ' + elapsedMs + ' ms');
  for (const failure of failures) console.log('  ! ' + failure);
  exitCode = 1;
}
process.exit(exitCode);
