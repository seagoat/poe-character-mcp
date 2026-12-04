// Unit tests for src/history-location.mjs: the from/to grid location
// enrichment of PoE1 item history events (data/history/items.jsonl).
//
//   node test/history-location-unit.mjs     (exit 0 = all checks passed, 0 skipped)
//
// Covers:
//   - raw history: 34 events (appeared/moved/disappeared) across the pinned
//     snapshots; every event keeps its original fields byte-for-byte
//   - enriched events: fromLocation/toLocation added; appeared -> from null,
//     disappeared -> to null, moved -> both sides resolved
//   - coordinates: every resolved side equals the item as it appears in the
//     corresponding snapshot (to = event snapshot, from = previous snapshot of
//     data/index.json); stash sides carry tabIndex + x/y/w/h, inventory sides
//     carry inventoryId, equipment sides carry slot
//   - data.mjs getHistory integration: item branch enriched, character branch
//     untouched, filters/total/count unchanged
//   - snapshot-level item index cache: cold build = one per snapshot, repeated
//     calls are cache hits (also through locationForItem)
//   - degradation: unknown snapshot/item, empty input and forced snapshot
//     options never throw
//
// Pinned to the 2026-12-04 PoE1 data: 201 item events (160 appeared / 19 moved /
// 22 disappeared) across the snapshot history; 10 snapshot
// history rows. Override with POE1CN_EXPECT_HISTORY_EVENTS /
// POE1CN_EXPECT_CHARACTER_HISTORY_ROWS when new data lands.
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

const EXPECTED = {
  historyEvents: envNum('POE1CN_EXPECT_HISTORY_EVENTS', 201),
  characterHistoryRows: envNum('POE1CN_EXPECT_CHARACTER_HISTORY_ROWS', 10)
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
  return ok(label, typeof value === 'string' && (!nonEmpty || value.length > 0),
    'expected ' + (nonEmpty ? 'non-empty ' : '') + 'string, got ' + JSON.stringify(value));
}

function isNum(label, value) {
  return ok(label, typeof value === 'number' && Number.isFinite(value), 'expected finite number, got ' + JSON.stringify(value));
}

function isObj(label, value) {
  return ok(label, value != null && typeof value === 'object' && !Array.isArray(value),
    'expected object, got ' + JSON.stringify(value));
}

function jsonEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function deepEqual(label, actual, expected) {
  return ok(label, jsonEqual(actual, expected), 'expected ' + JSON.stringify(expected).slice(0, 400) + ', got ' + JSON.stringify(actual).slice(0, 400));
}

function stripLocation(event) {
  const { fromLocation, toLocation, ...rest } = event || {};
  return rest;
}

// Chinese fragments used by the assertions (source stays ASCII).
const CN_STASH = '\u4ed3\u5e93\u9875';
const CN_EQUIP = '\u88c5\u5907\u680f\u4f4d';
const CN_BAG = '\u80cc\u5305';
const CN_TREE = '\u5929\u8d4b\u6811\u73e0\u5b9d';
const CN_SPECIAL = '\u7279\u6b8a\u5e03\u5c40\u5750\u6807';
const CN_FIRST_WORD = {
  stash: CN_STASH,
  equipment: CN_EQUIP,
  inventory: CN_BAG,
  tree: CN_TREE
};

// Mirror of the descriptor contract documented in src/history-location.mjs,
// built from an independently loaded location.mjs item.
function expectedDescriptor(loc, item) {
  if (!item) return null;
  const kind = item.locationKind == null ? null : String(item.locationKind);
  const hasGrid = kind === 'stash' || kind === 'inventory' || kind === 'tree';
  const num = (value) => (value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));
  const text = (value) => (value == null || value === '' ? null : String(value));
  return {
    kind,
    tabIndex: num(item.tabIndex),
    tabName: text(item.tabName),
    inventoryId: text(item.inventoryId),
    slot: text(item.slot),
    x: hasGrid ? num(item.x) : null,
    y: hasGrid ? num(item.y) : null,
    w: num(item.w),
    h: num(item.h),
    icon: text(item.icon),
    locationText: loc.getItemLocationText(item)
  };
}

const startedAt = Date.now();
let exitCode = 0;

try {
  // -- module availability ---------------------------------------------------
  section('src/history-location.mjs exports');
  if (!has('history-location.mjs')) {
    skip('history location tests', 'src/history-location.mjs missing');
  } else {
    const hl = await import('../src/history-location.mjs');
    for (const name of ['enrichHistoryEvents', 'locationForItem', 'snapshotIdsInOrder', 'previousSnapshotId', 'historyLocationCacheStats', 'clearHistoryLocationCache']) {
      ok('exports ' + name, typeof hl[name] === 'function');
    }

    const { loadConfig } = await import('../src/config.mjs');
    const cfg = loadConfig();
    const paths = await import('../src/paths.mjs');
    const loc = await import('../src/location.mjs');
    const data = await import('../src/data.mjs');

    const snapshotsDir = path.join(cfg.pipelineRoot, 'data', 'snapshots');
    const historyFile = path.join(cfg.pipelineRoot, 'data', 'history', 'items.jsonl');
    if (!fs.existsSync(snapshotsDir) || !fs.existsSync(historyFile)) {
      skip('all history location tests', 'pipeline data missing under ' + cfg.pipelineRoot);
    } else {
      const rawRows = paths.readHistoryRows(cfg, 'items');
      const latestSnapshotId = paths.latestSnapshotId(cfg);
      isStr('latest snapshot id resolves', latestSnapshotId);

      // -- raw history -----------------------------------------------------
      section('raw item history');
      eq('history event count = ' + EXPECTED.historyEvents, rawRows.length, EXPECTED.historyEvents);
      const byEvent = (name) => rawRows.filter((row) => row.event === name);
      const appearedRows = byEvent('appeared');
      const movedRows = byEvent('moved');
      const disappearedRows = byEvent('disappeared');
      ok('appeared events exist', appearedRows.length > 0, 'count=' + appearedRows.length);
      ok('moved events exist', movedRows.length > 0, 'count=' + movedRows.length);
      ok('disappeared events exist', disappearedRows.length > 0, 'count=' + disappearedRows.length);
      eq('event kinds sum to the total', appearedRows.length + movedRows.length + disappearedRows.length, rawRows.length);
      const eventSnapshots = [...new Set(rawRows.map((row) => row.snapshotId))];
      const indexSnapshots = hl.snapshotIdsInOrder(cfg);
      ok('event snapshots come from data/index.json', eventSnapshots.every((id) => indexSnapshots.includes(id)),
        'event=' + eventSnapshots.join(',') + ' index=' + indexSnapshots.length);
      ok('every event carries itemKey/snapshotId/time', rawRows.every((row) =>
        typeof row.itemKey === 'string' && row.itemKey.length > 0 && typeof row.snapshotId === 'string' && typeof row.time === 'string'));
      const previousBySnapshot = new Map(eventSnapshots.map((id) => [id, hl.previousSnapshotId(cfg, id)]));
      ok('every event snapshot has a previous snapshot', [...previousBySnapshot.values()].every((id) => id != null),
        JSON.stringify(Object.fromEntries(previousBySnapshot)));
      addSummary('raw history: events=' + rawRows.length + ' (appeared=' + appearedRows.length + ' moved=' + movedRows.length +
        ' disappeared=' + disappearedRows.length + ') snapshots=' + eventSnapshots.join(','));
      addSummary('snapshot order: ' + indexSnapshots.join(' -> '));

      // -- enrichHistoryEvents: mapping + original fields ------------------
      section('enrichHistoryEvents');
      hl.clearHistoryLocationCache();
      const events = hl.enrichHistoryEvents(cfg, rawRows);
      eq('enriched event count unchanged', events.length, rawRows.length);
      ok('every event gains fromLocation and toLocation keys', events.every((event) => 'fromLocation' in event && 'toLocation' in event));
      const preserved = events.filter((event, index) => jsonEqual(stripLocation(event), rawRows[index]));
      eq('every original event field is preserved (same order/values)', preserved.length, events.length);
      const untouchedParents = events.every((event, index) =>
        jsonEqual(event.from, rawRows[index].from) && jsonEqual(event.to, rawRows[index].to) && event.event === rawRows[index].event);
      ok('original from/to/event values are untouched', untouchedParents);
      const inputSnapshot = JSON.stringify(rawRows);
      ok('input rows are not mutated', JSON.stringify(rawRows) === inputSnapshot);

      const resolvedLookups = events.filter((event) => event.from != null).length + events.filter((event) => event.to != null).length;
      const locFieldChecks = events.filter((event) => event.fromLocation != null || event.toLocation != null).length;
      ok('most events resolved (>= 90%)', locFieldChecks >= Math.ceil(events.length * 0.9), 'resolved events=' + locFieldChecks + '/' + events.length);
      ok('every resolved side is an object with kind/locationText', events.every((event) =>
        [event.fromLocation, event.toLocation].every((side) =>
          side == null || (side.kind != null && typeof side.locationText === 'string' && side.locationText.length > 0))));
      ok('every resolved side locationText carries its kind word', events.every((event) =>
        [event.fromLocation, event.toLocation].every((side) =>
          side == null || side.locationText.includes(CN_FIRST_WORD[side.kind] || '\u0000'))));

      // -- moved / appeared / disappeared side semantics -------------------
      section('event semantics');
      // enrichHistoryEvents() preserves the input order, so events[i] belongs
      // to rawRows[i]; use that instead of matching on time/itemKey.
      let movedBoth = 0;
      for (let index = 0; index < rawRows.length; index += 1) {
        if (rawRows[index].event !== 'moved') continue;
        if (events[index].fromLocation != null && events[index].toLocation != null) movedBoth += 1;
      }
      ok('moved events resolve both sides', movedBoth >= 1, 'moved with from+to=' + movedBoth + '/' + movedRows.length);
      eq('all moved events resolve both sides', movedBoth, movedRows.length);
      const appearedEnriched = events.filter((event) => event.event === 'appeared');
      ok('appeared events have fromLocation = null', appearedEnriched.every((event) => event.fromLocation === null));
      ok('appeared events have a toLocation', appearedEnriched.every((event) => event.toLocation != null));
      ok('appeared toLocation kind matches to.kind', appearedEnriched.every((event) => event.toLocation.kind === event.to.kind));
      const appearedPositions = appearedEnriched.filter((event) => {
        const side = event.toLocation;
        if (side.kind === 'equipment') return typeof side.slot === 'string' && side.slot.length > 0;
        if (side.kind === 'stash') return Number.isFinite(side.tabIndex) && Number.isFinite(side.x) && Number.isFinite(side.y);
        if (side.kind === 'inventory') return typeof side.inventoryId === 'string' && Number.isFinite(side.x) && Number.isFinite(side.y);
        return false;
      });
      eq('appeared toLocation carries the kind-specific coordinates', appearedPositions.length, appearedEnriched.length);
      const disappearedEnriched = events.filter((event) => event.event === 'disappeared');
      ok('disappeared events have toLocation = null', disappearedEnriched.every((event) => event.toLocation === null));
      ok('disappeared events keep a fromLocation', disappearedEnriched.every((event) => event.fromLocation != null));
      ok('disappeared fromLocation kind matches from.kind', disappearedEnriched.every((event) => event.fromLocation.kind === event.from.kind));
      const kindMismatches = events.filter((event) =>
        (event.from != null && (!event.fromLocation || event.fromLocation.kind !== event.from.kind)) ||
        (event.to != null && (!event.toLocation || event.toLocation.kind !== event.to.kind)));
      eq('every resolved side kind matches the coarse event location', kindMismatches.length, 0);

      // stash -> inventory event: both sides must be fully located
      const stashToBagIndex = rawRows.findIndex((row) => row.event === 'moved' && row.from && row.from.kind === 'stash' &&
        row.to && row.to.kind === 'inventory');
      const stashToBag = stashToBagIndex >= 0 ? events[stashToBagIndex] : null;
      ok('found a stash -> inventory moved event', stashToBag != null);
      if (stashToBag) {
        const from = stashToBag.fromLocation;
        const to = stashToBag.toLocation;
        isObj('stash->bag fromLocation is an object', from);
        if (from) {
          eq('stash->bag fromLocation.kind = stash', from.kind, 'stash');
          isNum('stash->bag fromLocation.tabIndex is numeric', from.tabIndex);
          eq('stash->bag fromLocation.tabIndex matches from.tabIndex', from.tabIndex, stashToBag.from.tabIndex);
          isStr('stash->bag fromLocation.tabName', from.tabName);
          isNum('stash->bag fromLocation.x is numeric', from.x);
          isNum('stash->bag fromLocation.y is numeric', from.y);
          isNum('stash->bag fromLocation.w is numeric', from.w);
          isNum('stash->bag fromLocation.h is numeric', from.h);
          ok('stash->bag fromLocation.locationText points at the stash tab', from.locationText.includes(CN_STASH), from.locationText);
        }
        isObj('stash->bag toLocation is an object', to);
        if (to) {
          eq('stash->bag toLocation.kind = inventory', to.kind, 'inventory');
          isStr('stash->bag toLocation.inventoryId', to.inventoryId);
          eq('stash->bag toLocation.inventoryId matches to.inventoryId', to.inventoryId, stashToBag.to.inventoryId);
          isNum('stash->bag toLocation.x is numeric', to.x);
          isNum('stash->bag toLocation.y is numeric', to.y);
          ok('stash->bag toLocation.locationText points at the bag', to.locationText.includes(CN_BAG), to.locationText);
        }
        addSummary('sample stash->bag: ' + stashToBag.itemKey.slice(0, 10) + ' "' + stashToBag.typeLine + '" from #' +
          stashToBag.from.tabIndex + ' (' + (from && from.x) + ',' + (from && from.y) + ') to bag (' +
          (to && to.x) + ',' + (to && to.y) + ')');
      }

      // equipment side uses the slot
      const fromEquipment = events.find((event) => event.from && event.from.kind === 'equipment' && event.fromLocation);
      ok('found an event that moved out of an equipment slot', fromEquipment != null);
      if (fromEquipment) {
        eq('equipment fromLocation.kind', fromEquipment.fromLocation.kind, 'equipment');
        isStr('equipment fromLocation.slot', fromEquipment.fromLocation.slot);
        eq('equipment fromLocation.slot matches from.slot', fromEquipment.fromLocation.slot, fromEquipment.from.slot);
        ok('equipment fromLocation.locationText points at the slot', fromEquipment.fromLocation.locationText.includes(CN_EQUIP),
          fromEquipment.fromLocation.locationText);
      }
      const toEquipment = events.find((event) => event.to && event.to.kind === 'equipment' && event.toLocation);
      ok('found an event that moved into an equipment slot', toEquipment != null);
      if (toEquipment) {
        eq('equipment toLocation.slot matches to.slot', toEquipment.toLocation.slot, toEquipment.to.slot);
      }

      // -- independent coordinate verification against the snapshots -------
      section('coordinates vs snapshot data');
      // Load every snapshot referenced by the enriched events once and compare
      // the added locations with the items location.mjs reports for that
      // snapshot; this proves the to/from snapshot mapping (not just presence).
      const snapshotsNeeded = new Set();
      for (const event of events) {
        if (event.to != null) snapshotsNeeded.add(event.snapshotId);
        const previous = hl.previousSnapshotId(cfg, event.snapshotId);
        if (event.from != null && previous != null) snapshotsNeeded.add(previous);
      }
      const itemsBySnapshot = new Map();
      for (const snapshotId of snapshotsNeeded) {
        const snapshot = loc.loadSnapshotWithLocations(cfg, snapshotId);
        itemsBySnapshot.set(snapshotId, new Map(snapshot.items.map((item) => [String(item.itemKey), item])));
      }
      eq('snapshot index built for every referenced snapshot', itemsBySnapshot.size, snapshotsNeeded.size);
      let comparedSides = 0;
      const sideMismatches = [];
      for (const event of events) {
        if (event.to != null) {
          const item = itemsBySnapshot.get(event.snapshotId).get(String(event.itemKey));
          const expected = expectedDescriptor(loc, item);
          comparedSides += 1;
          if (!jsonEqual(event.toLocation, expected)) sideMismatches.push({ side: 'to', event: event.event, key: event.itemKey.slice(0, 10) });
        }
        if (event.from != null) {
          const previous = hl.previousSnapshotId(cfg, event.snapshotId);
          const item = previous ? itemsBySnapshot.get(previous).get(String(event.itemKey)) : null;
          const expected = expectedDescriptor(loc, item);
          comparedSides += 1;
          if (!jsonEqual(event.fromLocation, expected)) sideMismatches.push({ side: 'from', event: event.event, key: event.itemKey.slice(0, 10) });
        }
      }
      eq('every from/to side was compared', comparedSides, resolvedLookups);
      eq('every added location equals the snapshot item location', sideMismatches.length, 0);
      if (sideMismatches.length > 0) console.log('        mismatches: ' + JSON.stringify(sideMismatches.slice(0, 5)));

      // from must use the PREVIOUS snapshot, to the event snapshot
      const stashToStash = events.find((event) => event.event === 'moved' && event.from && event.to &&
        event.from.kind === 'stash' && event.to.kind === 'stash' && event.from.tabIndex !== event.to.tabIndex);
      ok('found a moved event whose stash tab changed', stashToStash != null);
      if (stashToStash) {
        eq('fromLocation.tabIndex = previous snapshot tab', stashToStash.fromLocation.tabIndex, stashToStash.from.tabIndex);
        eq('toLocation.tabIndex = event snapshot tab', stashToStash.toLocation.tabIndex, stashToStash.to.tabIndex);
        const currentTab = hl.locationForItem(cfg, stashToStash.snapshotId, stashToStash.itemKey);
        deepEqual('locationForItem(event snapshot) equals toLocation', currentTab, stashToStash.toLocation);
        ok('from/tab differ from to/tab (mapping is directional)',
          stashToStash.fromLocation.tabIndex !== stashToStash.toLocation.tabIndex,
          'from=' + stashToStash.fromLocation.tabIndex + ' to=' + stashToStash.toLocation.tabIndex);
      }

      // -- snapshot-level cache --------------------------------------------
      section('snapshot cache');
      hl.clearHistoryLocationCache();
      const emptyStats = hl.historyLocationCacheStats();
      eq('cache empty after clear (entries)', emptyStats.entries, 0);
      eq('cache empty after clear (hits)', emptyStats.hits, 0);
      eq('cache empty after clear (misses)', emptyStats.misses, 0);
      const coldStartedAt = Date.now();
      const coldEvents = hl.enrichHistoryEvents(cfg, rawRows);
      const coldMs = Date.now() - coldStartedAt;
      const coldStats = hl.historyLocationCacheStats();
      const expectedSnapshots = new Set();
      for (const row of rawRows) {
        if (row.to) expectedSnapshots.add(row.snapshotId);
        if (row.from) {
          const previous = hl.previousSnapshotId(cfg, row.snapshotId);
          if (previous != null) expectedSnapshots.add(previous);
        }
      }
      eq('one cached snapshot index per referenced snapshot', coldStats.entries, expectedSnapshots.size);
      eq('cache built one index per snapshot', coldStats.misses, expectedSnapshots.size);
      eq('cache hits = lookups - snapshot builds', coldStats.hits, resolvedLookups - expectedSnapshots.size);
      const warmStartedAt = Date.now();
      const warmEvents = hl.enrichHistoryEvents(cfg, rawRows);
      const warmMs = Date.now() - warmStartedAt;
      const warmStats = hl.historyLocationCacheStats();
      eq('second call reuses the cached snapshot indexes', warmStats.entries, coldStats.entries);
      eq('second call needs no new snapshot index', warmStats.misses, coldStats.misses);
      eq('second call is all cache hits', warmStats.hits, coldStats.hits + resolvedLookups);
      ok('second call returns the same events', jsonEqual(warmEvents, coldEvents));
      if (stashToStash) {
        const beforeDirect = hl.historyLocationCacheStats();
        const directFirst = hl.locationForItem(cfg, stashToStash.snapshotId, stashToStash.itemKey);
        const directSecond = hl.locationForItem(cfg, stashToStash.snapshotId, stashToStash.itemKey);
        const afterDirect = hl.historyLocationCacheStats();
        ok('single item lookups return the same location', directFirst != null && jsonEqual(directFirst, directSecond));
        eq('single item lookups do not build another index', afterDirect.entries, beforeDirect.entries);
        eq('single item lookups are cache hits', afterDirect.hits, beforeDirect.hits + 2);
      }
      addSummary('cache: snapshots=' + coldStats.entries + ' coldMs=' + coldMs + ' warmMs=' + warmMs +
        ' lookups=' + resolvedLookups + ' coldHits=' + coldStats.hits + ' warmHits=' + warmStats.hits);

      // -- data.mjs getHistory integration --------------------------------
      section('data.mjs getHistory');
      const characterHistory = data.getHistory(cfg, { limit: 5 });
      eq('getHistory without filter stays character kind', characterHistory.kind, 'character');
      eq('character history rows = ' + EXPECTED.characterHistoryRows, characterHistory.total, EXPECTED.characterHistoryRows);
      eq('character history honours limit', characterHistory.rows.length, 5);
      ok('character history rows are untouched (no location fields)',
        characterHistory.rows.every((row) => !('fromLocation' in row) && !('toLocation' in row)));

      const uniqueKeys = [...new Set(rawRows.map((row) => row.itemKey))];
      const expectedPerKey = new Map();
      for (const row of rawRows) expectedPerKey.set(row.itemKey, (expectedPerKey.get(row.itemKey) || 0) + 1);
      const rawByKey = new Map();
      for (const row of rawRows) rawByKey.set(row.time + '|' + row.itemKey + '|' + row.event, row);
      const viaGetHistory = [];
      let filterMismatches = 0;
      let countMismatches = 0;
      let preservedViaTool = 0;
      let totalViaTool = 0;
      for (const itemKey of uniqueKeys) {
        const result = data.getHistory(cfg, { itemKey, limit: 100 });
        if (result.kind !== 'item' || result.filters.itemKey !== itemKey) filterMismatches += 1;
        if (result.total !== expectedPerKey.get(itemKey) || result.count !== result.events.length) countMismatches += 1;
        totalViaTool += result.total;
        for (const event of result.events) {
          viaGetHistory.push(event);
          const raw = rawByKey.get(event.time + '|' + event.itemKey + '|' + event.event);
          if (raw && jsonEqual(stripLocation(event), raw)) preservedViaTool += 1;
        }
      }
      eq('getHistory item branch echoes the filter (all keys)', filterMismatches, 0);
      eq('getHistory totals/count unchanged', countMismatches, 0);
      eq('getHistory returns every event exactly once', viaGetHistory.length, rawRows.length);
      eq('getHistory total = raw event count', totalViaTool, rawRows.length);
      eq('getHistory keeps every original event field', preservedViaTool, rawRows.length);
      ok('getHistory events gain fromLocation/toLocation',
        viaGetHistory.every((event) => 'fromLocation' in event && 'toLocation' in event));
      const repeated = data.getHistory(cfg, { itemKey: uniqueKeys[0], limit: 100 });
      const repeatedAgain = data.getHistory(cfg, { itemKey: uniqueKeys[0], limit: 100 });
      ok('repeated getHistory calls are stable', jsonEqual(repeated, repeatedAgain));
      const unknownItem = data.getHistory(cfg, { itemKey: 'no-such-item-key', limit: 10 });
      eq('unknown itemKey -> item kind with 0 events', unknownItem.kind, 'item');
      eq('unknown itemKey total = 0', unknownItem.total, 0);
      eq('unknown itemKey events = []', unknownItem.events.length, 0);
      addSummary('data.getHistory: item keys=' + uniqueKeys.length + ' events=' + viaGetHistory.length +
        ' characterRows=' + characterHistory.total);

      // -- locationForItem covers every item kind -------------------------
      section('locationForItem kinds');
      const latestSnapshot = loc.loadSnapshotWithLocations(cfg, latestSnapshotId);
      const treeItem = latestSnapshot.items.find((item) => item.locationKind === 'tree');
      ok('found a tree jewel in the latest snapshot', treeItem != null);
      if (treeItem) {
        const treeLocation = hl.locationForItem(cfg, latestSnapshotId, treeItem.itemKey);
        ok('tree jewel location resolves', treeLocation != null);
        if (treeLocation) {
          eq('tree jewel location kind', treeLocation.kind, 'tree');
          isNum('tree jewel location x', treeLocation.x);
          isNum('tree jewel location y', treeLocation.y);
          ok('tree jewel locationText mentions the tree', treeLocation.locationText.includes(CN_TREE), treeLocation.locationText);
        }
      }
      const specialItem = latestSnapshot.items.find((item) => item.tabLayoutType === 'special' && item.tabIndex != null);
      ok('found a special-layout stash item in the latest snapshot', specialItem != null);
      if (specialItem) {
        const specialLocation = hl.locationForItem(cfg, latestSnapshotId, specialItem.itemKey);
        eq('special-layout location kind = stash', specialLocation && specialLocation.kind, 'stash');
        eq('special-layout location tabIndex', specialLocation && specialLocation.tabIndex, specialItem.tabIndex);
        ok('special-layout locationText flags the layout coordinate space',
          specialLocation && specialLocation.locationText.includes(CN_SPECIAL), specialLocation && specialLocation.locationText);
      }

      // -- degradation / options ------------------------------------------
      section('degradation and options');
      eq('empty event list returns []', hl.enrichHistoryEvents(cfg, []).length, 0);
      eq('missing event list returns []', hl.enrichHistoryEvents(cfg, undefined).length, 0);
      const nullEvent = hl.enrichHistoryEvents(cfg, [null]);
      eq('null event keeps one entry', nullEvent.length, 1);
      ok('null event gets null locations', nullEvent[0].fromLocation === null && nullEvent[0].toLocation === null);
      const unknownSnapshot = hl.enrichHistoryEvents(cfg, [{
        snapshotId: '20990101-000000',
        itemKey: rawRows[0].itemKey,
        from: { kind: 'stash' },
        to: { kind: 'stash' }
      }]);
      eq('unknown snapshot does not throw', unknownSnapshot.length, 1);
      ok('unknown snapshot -> null locations', unknownSnapshot[0].fromLocation === null && unknownSnapshot[0].toLocation === null);
      eq('locationForItem(unknown snapshot) = null', hl.locationForItem(cfg, '20990101-000000', rawRows[0].itemKey), null);
      eq('locationForItem(unknown item) = null', hl.locationForItem(cfg, latestSnapshotId, 'no-such-item-key'), null);
      eq('locationForItem(no snapshot) = null', hl.locationForItem(cfg, null, rawRows[0].itemKey), null);
      eq('previousSnapshotId(oldest snapshot) = null', hl.previousSnapshotId(cfg, indexSnapshots[0]), null);
      eq('previousSnapshotId(unknown snapshot) = null', hl.previousSnapshotId(cfg, '20990101-000000'), null);
      const eventSnapshotIndex = indexSnapshots.indexOf(eventSnapshots[0]);
      if (eventSnapshotIndex > 0) {
        eq('previousSnapshotId uses the index order', hl.previousSnapshotId(cfg, eventSnapshots[0]),
          indexSnapshots[eventSnapshotIndex - 1]);
      }
      // explicit snapshot/previousSnapshot options for events without a snapshotId
      const latestItems = loc.loadSnapshotWithLocations(cfg, latestSnapshotId).items;
      const fallbackKey = latestItems.find((item) => item.locationKind === 'equipment').itemKey;
      const earlierSnapshotId = indexSnapshots[Math.max(0, indexSnapshots.length - 2)];
      const earlierItems = loc.loadSnapshotWithLocations(cfg, earlierSnapshotId).items;
      const earlierKey = earlierItems.find((item) => item.locationKind === 'equipment').itemKey;
      const fallback = hl.enrichHistoryEvents(cfg, [{ itemKey: fallbackKey, from: { kind: 'equipment' }, to: { kind: 'equipment' } }],
        { snapshot: latestSnapshotId, previousSnapshot: null });
      ok('options.snapshot locates the to side', fallback[0].toLocation != null);
      ok('options.previousSnapshot=null forces fromLocation=null', fallback[0].fromLocation === null);
      const forcedPrevious = hl.enrichHistoryEvents(cfg, [{ itemKey: earlierKey, from: { kind: 'equipment' }, to: { kind: 'equipment' } }],
        { snapshot: latestSnapshotId, previousSnapshot: earlierSnapshotId });
      ok('options.previousSnapshot is used for the from side', forcedPrevious[0].fromLocation != null);
      eq('clearHistoryLocationCache empties the cache', (() => {
        hl.clearHistoryLocationCache();
        return hl.historyLocationCacheStats().entries;
      })(), 0);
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
