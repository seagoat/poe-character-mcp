// Item location enrichment and the stash map for the PoE1 CN pipeline.
//
// normalized/items.json keeps only the top-left grid cell of each item (x/y).
// The raw endpoint responses also carry the item footprint (w/h), the icon URL
// and the frame type, while raw/stash_tabs.json carries the stash tab metadata
// (name/type/colour/quad). This module re-attaches those fields and builds the
// stash map consumed by the HTML front end.
//
// Read-only: local snapshot files only, no network, no third-party modules.
// Source stays pure ASCII: the Chinese location strings are written as \uXXXX
// escapes so the file is identical on every console/encoding.
//
// Coordinate models (important):
//   * normal / premium / quad stash tabs use the real inventory grid: x/y are
//     the top-left cell of the item, rows x cols is 12x12 or 24x24 (quad);
//   * special stash tabs (currency/essence/fragment/gem/delirium/unique/...)
//     store their items in the tab's own layout space: x is the layout slot
//     column (up to 166 in the currency tab) and y the layout section row, so
//     the nominal 12x12 grid does NOT contain them. Those tabs are marked
//     layoutType:"special" and carry item bounds in `bounds` (a drawable
//     canvas), keeping the historical rows/cols fields.
import path from 'node:path';
import {
  readNormalizedItems,
  readRawJson,
  readSummary,
  rawDataStatus,
  resolveSnapshotId,
  snapshotDir,
  snapshotRawDir,
  statOrNull
} from './paths.mjs';

const NORMAL_ROWS = 12;
const NORMAL_COLS = 12;
const QUAD_ROWS = 24;
const QUAD_COLS = 24;
const BAG_DEFAULT_ROWS = 5;
const BAG_DEFAULT_COLS = 12;
const SNAPSHOT_CACHE_LIMIT = 4;

// Chinese fragments for getItemLocationText() (see the file header).
const CN_STASH = '\u4ed3\u5e93\u9875'; // cang ku ye
const CN_OPEN = '\u300c';
const CN_CLOSE = '\u300d';
const CN_EQUIP = '\u88c5\u5907\u680f\u4f4d'; // zhuang bei lan wei
const CN_BAG = '\u80cc\u5305'; // bei bao
const CN_ORDINAL = '\u7b2c'; // di
const CN_ROW = '\u884c'; // hang
const CN_COL = '\u5217'; // lie
const CN_OCCUPY = '\u5360'; // zhan
const CN_CELL = '\u683c'; // ge
const CN_COMMA = '\uff0c';
const CN_TIMES = '\u00d7';
const CN_SPECIAL = '\u7279\u6b8a\u5e03\u5c40\u5750\u6807'; // te shu bu ju zuo biao
const CN_STACK = '\u6570\u91cf'; // shu liang
const CN_TREE = '\u5929\u8d4b\u6811\u73e0\u5b9d'; // tian fu shu zhu bao
const CN_COORD = '\u5750\u6807'; // zuo biao
const CN_UNKNOWN = '\u672a\u77e5'; // wei zhi

function numberOr(value, fallback) {
  if (value == null) return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function isNumeric(value) {
  return value != null && value !== '' && Number.isFinite(Number(value));
}

function lower(value) {
  return String(value == null ? '' : value).toLowerCase();
}

function hexToColour(value) {
  const match = /^#?([0-9a-f]{6})$/i.exec(String(value));
  if (!match) return null;
  const hex = match[1];
  return {
    r: parseInt(hex.slice(0, 2), 16),
    g: parseInt(hex.slice(2, 4), 16),
    b: parseInt(hex.slice(4, 6), 16)
  };
}

function colourOf(value) {
  if (value == null) return null;
  if (typeof value === 'string') return hexToColour(value);
  if (typeof value === 'object') {
    if (isNumeric(value.r) && isNumeric(value.g) && isNumeric(value.b)) {
      return { r: Number(value.r), g: Number(value.g), b: Number(value.b) };
    }
    if (typeof value.hex === 'string') return hexToColour(value.hex);
  }
  return null;
}

function colourToHex(colour) {
  if (!colour) return null;
  const pad = (part) => Math.max(0, Math.min(255, Math.round(Number(part) || 0))).toString(16).padStart(2, '0');
  return '#' + pad(colour.r) + pad(colour.g) + pad(colour.b);
}

function rawNameFromPath(rawPath) {
  return String(rawPath).replace(/^raw[\\/]+/i, '').replace(/\.json$/i, '');
}

function rawItemsOf(value) {
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.items)) return value.items;
  return null;
}

function findRawById(list, itemKey) {
  if (itemKey == null) return null;
  const wanted = String(itemKey);
  for (const candidate of list) {
    if (candidate && candidate.id != null && String(candidate.id) === wanted) return candidate;
  }
  return null;
}

// A stash tab draws on the real inventory grid only for the normal/premium/quad
// tab types; every other special tab (currency, essence, gem, unique, ...) has
// its own layout coordinate space.
function isGridStashType(type) {
  const text = String(type == null ? '' : type);
  return text === '' || /^(?:normal|premium|quad)stash$/i.test(text);
}

function tabGrid(type, quadFlag) {
  const quad = Boolean(quadFlag) || /quad/i.test(String(type == null ? '' : type));
  return quad ? { quad: true, rows: QUAD_ROWS, cols: QUAD_COLS } : { quad: false, rows: NORMAL_ROWS, cols: NORMAL_COLS };
}

function buildTabList(summary, rawTabs) {
  const rawByIndex = new Map();
  for (const raw of rawTabs || []) {
    const index = raw && isNumeric(raw.i) ? Number(raw.i) : null;
    if (index != null && !rawByIndex.has(index)) rawByIndex.set(index, raw);
  }
  const summaryTabs = summary && Array.isArray(summary.stashTabs) ? summary.stashTabs : [];
  const ordered = [];
  const seen = new Set();
  for (const entry of summaryTabs) {
    if (!entry || !isNumeric(entry.index)) continue;
    const index = Number(entry.index);
    if (seen.has(index)) continue;
    seen.add(index);
    ordered.push({ index, entry, raw: rawByIndex.get(index) || null });
  }
  // Defensive: keep tab metadata that only exists in the raw response.
  for (const [index, raw] of rawByIndex) {
    if (seen.has(index)) continue;
    seen.add(index);
    ordered.push({ index, entry: null, raw });
  }
  ordered.sort((a, b) => a.index - b.index);
  const tabs = [];
  for (const { index, entry, raw } of ordered) {
    const type = (raw && raw.type) || (entry && entry.type) || null;
    const name = raw && raw.n != null ? raw.n : entry && entry.name != null ? entry.name : null;
    const grid = tabGrid(type, entry && entry.quad);
    const colour = colourOf(raw && raw.colour) || colourOf(entry && entry.colour);
    tabs.push({
      index,
      name: name == null ? null : String(name),
      type: type == null ? null : String(type),
      colour,
      colourHex: colourToHex(colour),
      quad: grid.quad,
      rows: grid.rows,
      cols: grid.cols,
      layoutType: isGridStashType(type) ? 'grid' : 'special',
      bounds: { rows: grid.rows, cols: grid.cols },
      hidden: Boolean(entry && entry.hidden),
      hasRawFile: entry ? entry.hasRawFile !== false : true,
      metadata: Boolean(raw && raw.n != null),
      itemCount: numberOr(entry && entry.itemCount, 0)
    });
  }
  return tabs;
}

// ---------------------------------------------------------------------------
// Snapshot-level cache: raw files are read once per snapshot and reused, keyed
// by the snapshot directory and validated by the raw/normalized mtimes.
// ---------------------------------------------------------------------------
const snapshotCache = new Map();

export function clearLocationCache() {
  snapshotCache.clear();
}

export function locationCacheStats() {
  return { entries: snapshotCache.size, snapshotDirs: [...snapshotCache.keys()] };
}

function snapshotStamp(cfg, snapshotId) {
  const dir = snapshotDir(cfg, snapshotId);
  const files = [
    snapshotRawDir(cfg, snapshotId),
    path.join(dir, 'raw.zip'),
    path.join(dir, 'normalized', 'items.json'),
    path.join(dir, 'normalized', 'summary.json')
  ];
  return files
    .map((file) => {
      const stat = statOrNull(file);
      return stat ? stat.mtimeMs + ':' + stat.size : '0';
    })
    .join('|');
}

function enrichItem(item, context) {
  const out = { ...item };
  const stats = context.stats;
  stats.items += 1;

  let raw = null;
  if (item.rawPath) {
    const list = context.rawItems(item.rawPath);
    if (list) {
      const index = numberOr(item.rawIndex, null);
      const at = index != null && index >= 0 && index < list.length ? list[index] : null;
      if (at && (at.id == null || item.itemKey == null || String(at.id) === String(item.itemKey))) {
        raw = at;
      } else {
        raw = findRawById(list, item.itemKey);
      }
    }
  }

  if (raw) {
    if (isNumeric(raw.x)) out.x = Number(raw.x);
    if (isNumeric(raw.y)) out.y = Number(raw.y);
    if (isNumeric(raw.w)) out.w = Number(raw.w);
    if (isNumeric(raw.h)) out.h = Number(raw.h);
    if (isNumeric(raw.frameType)) out.frameType = Number(raw.frameType);
    out.icon = typeof raw.icon === 'string' && raw.icon ? raw.icon : null;
    stats.enriched += 1;
    if (out.w > 1 || out.h > 1) stats.multiCell += 1;
  } else {
    out.icon = null;
    if (item.rawPath) stats.missingRaw += 1;
  }
  if (isNumeric(out.x) === false) out.x = null;
  if (isNumeric(out.y) === false) out.y = null;
  if (isNumeric(out.w) === false) out.w = 1;
  if (isNumeric(out.h) === false) out.h = 1;
  if (typeof out.icon !== 'string' || !out.icon) out.icon = null;
  if (out.icon) stats.withIcon += 1;

  if (out.locationKind === 'stash' && out.tabIndex != null) {
    const tab = context.tabsByIndex.get(Number(out.tabIndex));
    if (tab) {
      out.tabQuad = tab.quad;
      out.tabRows = tab.rows;
      out.tabCols = tab.cols;
      out.tabLayoutType = tab.layoutType;
    } else {
      out.tabQuad = null;
      out.tabRows = null;
      out.tabCols = null;
      out.tabLayoutType = null;
      stats.orphanTabs += 1;
    }
  } else {
    out.tabQuad = null;
    out.tabRows = null;
    out.tabCols = null;
    out.tabLayoutType = null;
  }
  return out;
}

function itemBounds(items) {
  let maxX = 0;
  let maxY = 0;
  for (const item of items) {
    maxX = Math.max(maxX, numberOr(item.x, 0) + numberOr(item.w, 1));
    maxY = Math.max(maxY, numberOr(item.y, 0) + numberOr(item.h, 1));
  }
  return { maxX, maxY };
}

function getSnapshotLocationData(cfg, snapshotId) {
  const dir = path.resolve(snapshotDir(cfg, snapshotId));
  const stamp = snapshotStamp(cfg, snapshotId);
  const cached = snapshotCache.get(dir);
  if (cached) {
    if (cached.stamp !== stamp) {
      snapshotCache.delete(dir);
    } else {
      // refresh LRU position
      snapshotCache.delete(dir);
      snapshotCache.set(dir, cached);
      return cached;
    }
  }

  const warnings = [];
  const summary = readSummary(cfg, snapshotId);
  const rawStatus = rawDataStatus(cfg, snapshotId);
  let rawTabs = null;
  if (rawStatus.available) {
    try {
      rawTabs = readRawJson(cfg, snapshotId, 'stash_tabs');
    } catch (error) {
      warnings.push('stash tab metadata unreadable (' + (error && error.message ? error.message : String(error)) + '); tab names fall back to normalized data');
    }
  } else {
    warnings.push(
      'raw data for snapshot ' + snapshotId + ' is ' +
        (rawStatus.compressed ? 'compressed into raw.zip' : 'missing') +
        '; item w/h default to 1x1 and icons are null'
    );
  }
  const tabs = buildTabList(summary, rawTabs && Array.isArray(rawTabs.tabs) ? rawTabs.tabs : rawItemsOf(rawTabs));
  const tabsByIndex = new Map(tabs.map((tab) => [tab.index, tab]));

  const rawFiles = new Map();
  const context = {
    stats: { items: 0, enriched: 0, missingRaw: 0, withIcon: 0, multiCell: 0, orphanTabs: 0, rawFiles: 0 },
    tabsByIndex,
    rawItems(rawPath) {
      if (!rawStatus.available) return null;
      const name = rawNameFromPath(rawPath);
      if (!name) return null;
      if (rawFiles.has(name)) return rawFiles.get(name);
      let list = null;
      try {
        list = rawItemsOf(readRawJson(cfg, snapshotId, name));
      } catch {
        list = null;
      }
      rawFiles.set(name, list);
      return list;
    }
  };

  const normalized = readNormalizedItems(cfg, snapshotId);
  const sourceItems = normalized && Array.isArray(normalized.items) ? normalized.items : [];
  const items = [];
  const itemsByKey = new Map();
  const itemsByTab = new Map();
  for (const item of sourceItems) {
    const enriched = enrichItem(item, context);
    items.push(enriched);
    if (enriched.itemKey != null) itemsByKey.set(String(enriched.itemKey), enriched);
    if (enriched.locationKind === 'stash' && enriched.tabIndex != null) {
      const index = Number(enriched.tabIndex);
      if (!itemsByTab.has(index)) itemsByTab.set(index, []);
      itemsByTab.get(index).push(enriched);
    }
  }
  context.stats.rawFiles = rawFiles.size;

  // Per-tab item count and drawable bounds. Normal/quad tabs keep their real
  // 12x12 / 24x24 grid; special tabs expose the larger layout-space canvas so a
  // renderer does not clip their items.
  for (const tab of tabs) {
    const tabItems = itemsByTab.get(tab.index) || [];
    tab.itemCount = tabItems.length;
    const { maxX, maxY } = itemBounds(tabItems);
    if (tab.layoutType === 'special') {
      tab.bounds = { rows: Math.max(tab.rows, maxY), cols: Math.max(tab.cols, maxX) };
    } else if (maxX > tab.cols || maxY > tab.rows) {
      warnings.push(
        'stash tab #' + tab.index + (tab.name ? ' (' + tab.name + ')' : '') + ' has items outside its ' +
          tab.rows + 'x' + tab.cols + ' grid (max x+w=' + maxX + ', y+h=' + maxY + ')'
      );
    }
  }
  if (context.stats.missingRaw > 0) {
    warnings.push(context.stats.missingRaw + ' items could not be matched to a raw response; their w/h/icon use defaults');
  }
  if (context.stats.orphanTabs > 0) {
    warnings.push(context.stats.orphanTabs + ' stash items point at a tab index without metadata');
  }
  const specialTabs = tabs.filter((tab) => tab.layoutType === 'special');
  const stats = {
    ...context.stats,
    tabs: tabs.length,
    quadTabs: tabs.filter((tab) => tab.quad).length,
    specialTabs: specialTabs.length
  };

  const entry = {
    stamp,
    snapshotId,
    dir,
    summary,
    tabs,
    tabsByIndex,
    items,
    itemsByKey,
    rawStatus: { ...rawStatus, filesRead: rawFiles.size },
    warnings,
    stats
  };
  snapshotCache.set(dir, entry);
  while (snapshotCache.size > SNAPSHOT_CACHE_LIMIT) {
    const oldest = snapshotCache.keys().next().value;
    snapshotCache.delete(oldest);
  }
  return entry;
}

// Load a snapshot (normalized summary/items) with every item enriched with the
// raw location fields: x, y, w, h, icon, frameType and (for stash items)
// tabQuad/tabRows/tabCols/tabLayoutType.
// Returns a read-only view; treat items/tabs as immutable.
export function loadSnapshotWithLocations(cfg, requested) {
  const snapshotId = resolveSnapshotId(cfg, requested);
  const data = getSnapshotLocationData(cfg, snapshotId);
  return {
    snapshotId,
    dir: data.dir,
    summary: data.summary,
    items: data.items,
    tabs: data.tabs.map((tab) => ({ ...tab, bounds: { ...tab.bounds } })),
    rawStatus: data.rawStatus,
    warnings: [...data.warnings],
    stats: { ...data.stats }
  };
}

// Re-enrich an already-loaded item list for a snapshot (used by data.mjs when a
// caller passes its own subset of normalized items). Items that were already
// enriched by loadSnapshotWithLocations are returned as copies of the cached
// rows; unknown items are enriched on the fly from the same raw cache.
export function enrichItems(cfg, snapshotId, items) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const data = getSnapshotLocationData(cfg, snapshotId);
  const rawFiles = new Map();
  const context = {
    stats: { items: 0, enriched: 0, missingRaw: 0, withIcon: 0, multiCell: 0, orphanTabs: 0, rawFiles: data.rawStatus.filesRead || 0 },
    tabsByIndex: data.tabsByIndex,
    rawItems(rawPath) {
      if (!data.rawStatus.available) return null;
      const name = rawNameFromPath(rawPath);
      if (!name) return null;
      if (rawFiles.has(name)) return rawFiles.get(name);
      let list = null;
      try {
        list = rawItemsOf(readRawJson(cfg, snapshotId, name));
      } catch {
        list = null;
      }
      rawFiles.set(name, list);
      return list;
    }
  };
  return items.map((item) => {
    const known = item && item.itemKey != null ? data.itemsByKey.get(String(item.itemKey)) : null;
    return known ? { ...known } : enrichItem(item, context);
  });
}

// Chinese human-readable location for one (enriched) item:
//   stash normal:  yi cang ku "tong huo 2" di 3 hang di 10 lie, zhan 1x2 ge
//   stash special: layout coordinate space (layoutType:"special")
//   equipment:     slot name
//   inventory:     bag row/column
export function getItemLocationText(item) {
  if (!item || typeof item !== 'object') return '';
  const w = numberOr(item.w, 1);
  const h = numberOr(item.h, 1);
  const x = numberOr(item.x, null);
  const y = numberOr(item.y, null);
  const size = CN_COMMA + CN_OCCUPY + ' ' + w + CN_TIMES + h + ' ' + CN_CELL;
  const stackSize = numberOr(item.stackSize, 1);
  const stack = stackSize > 1 ? CN_COMMA + CN_STACK + ' ' + stackSize : '';
  const kind = String(item.locationKind == null ? '' : item.locationKind);

  const rowCol = () => {
    if (x == null || y == null) return '';
    return CN_ORDINAL + ' ' + (y + 1) + ' ' + CN_ROW + CN_ORDINAL + ' ' + (x + 1) + ' ' + CN_COL;
  };

  if (kind === 'stash') {
    const name =
      item.tabName != null && String(item.tabName) !== ''
        ? String(item.tabName)
        : item.tabIndex != null
          ? '#' + item.tabIndex
          : CN_UNKNOWN;
    const where = CN_STASH + CN_OPEN + name + CN_CLOSE;
    if (item.tabLayoutType === 'special') {
      const coords = 'x=' + (x == null ? '?' : x) + ' y=' + (y == null ? '?' : y);
      return where + CN_SPECIAL + ' (' + coords + ')' + size + stack;
    }
    return where + rowCol() + size + stack;
  }
  if (kind === 'equipment') {
    const slot = item.slot != null ? String(item.slot) : item.inventoryId != null ? String(item.inventoryId) : CN_UNKNOWN;
    return CN_EQUIP + CN_OPEN + slot + CN_CLOSE + size + stack;
  }
  if (kind === 'inventory') {
    return CN_BAG + rowCol() + size + stack;
  }
  if (kind === 'tree') {
    const coords = 'x=' + (x == null ? '?' : x) + ' y=' + (y == null ? '?' : y);
    return CN_TREE + CN_COORD + ' (' + coords + ')' + size + stack;
  }
  return CN_UNKNOWN;
}

function stashItemRow(item) {
  return {
    itemKey: item.itemKey,
    x: numberOr(item.x, 0),
    y: numberOr(item.y, 0),
    w: numberOr(item.w, 1),
    h: numberOr(item.h, 1),
    icon: item.icon || null,
    frameType: item.frameType == null ? null : numberOr(item.frameType, null),
    rarity: item.rarity || null,
    name: item.name || '',
    typeLine: item.typeLine || '',
    stackSize: numberOr(item.stackSize, 1),
    tabIndex: item.tabIndex == null ? null : numberOr(item.tabIndex, null),
    tabName: item.tabName == null ? null : item.tabName,
    modsText: Array.isArray(item.modsText) ? item.modsText : [],
    locationText: getItemLocationText(item)
  };
}

function equipmentRow(item) {
  return {
    slot: item.slot != null ? item.slot : item.inventoryId != null ? item.inventoryId : null,
    itemKey: item.itemKey,
    name: item.name || '',
    typeLine: item.typeLine || '',
    rarity: item.rarity || null,
    icon: item.icon || null,
    x: numberOr(item.x, 0),
    y: numberOr(item.y, 0),
    w: numberOr(item.w, 1),
    h: numberOr(item.h, 1),
    frameType: item.frameType == null ? null : numberOr(item.frameType, null),
    ilvl: numberOr(item.ilvl, null),
    corrupted: Boolean(item.corrupted),
    links: numberOr(item.links, 0),
    sockets: item.sockets || null,
    stackSize: numberOr(item.stackSize, 1),
    modsText: Array.isArray(item.modsText) ? item.modsText : [],
    locationText: getItemLocationText(item)
  };
}

function inventoryRow(item) {
  return {
    itemKey: item.itemKey,
    inventoryId: item.inventoryId == null ? null : item.inventoryId,
    x: numberOr(item.x, 0),
    y: numberOr(item.y, 0),
    w: numberOr(item.w, 1),
    h: numberOr(item.h, 1),
    icon: item.icon || null,
    frameType: item.frameType == null ? null : numberOr(item.frameType, null),
    rarity: item.rarity || null,
    name: item.name || '',
    typeLine: item.typeLine || '',
    stackSize: numberOr(item.stackSize, 1),
    modsText: Array.isArray(item.modsText) ? item.modsText : [],
    locationText: getItemLocationText(item)
  };
}

function matchesTab(tab, wanted) {
  const text = String(wanted).trim();
  if (text === '') return true;
  if (/^\d+$/.test(text)) return tab.index === Number(text);
  if (tab.name != null && lower(tab.name).includes(lower(text))) return true;
  if (tab.type != null && lower(tab.type).includes(lower(text))) return true;
  return false;
}

const BAG_INVENTORY_ID = /^maininventory\d*$/i;

function isBagItem(item) {
  if (item.locationKind === 'inventory') return true;
  return item.inventoryId != null && BAG_INVENTORY_ID.test(String(item.inventoryId));
}

// Stash map for the HTML front end: every stash tab with its grid geometry and
// placed items, plus equipped items and the character inventory.
export function buildStashMap(cfg, { snapshot, tab, includeEmpty = true } = {}) {
  const snap = loadSnapshotWithLocations(cfg, snapshot);
  const warnings = [...snap.warnings];
  const tabs = snap.tabs.map((entry) => ({ ...entry, bounds: { ...entry.bounds }, items: [] }));
  const tabsByIndex = new Map(tabs.map((entry) => [entry.index, entry]));
  const equipment = [];
  const bag = [];
  let orphanStashItems = 0;

  for (const item of snap.items) {
    if (item.locationKind === 'stash') {
      const index = item.tabIndex == null ? null : numberOr(item.tabIndex, null);
      const owner = index == null ? null : tabsByIndex.get(index);
      if (!owner) {
        orphanStashItems += 1;
        continue;
      }
      owner.items.push(stashItemRow(item));
      continue;
    }
    if (item.locationKind === 'equipment') {
      equipment.push(equipmentRow(item));
      continue;
    }
    if (isBagItem(item)) bag.push(inventoryRow(item));
  }
  if (orphanStashItems > 0) {
    warnings.push(orphanStashItems + ' stash items are not attached to any known tab and were skipped');
  }

  for (const entry of tabs) {
    entry.itemCount = entry.items.length;
    entry.items.sort((a, b) => a.y - b.y || a.x - b.x);
  }

  // Keep the character-tool equipment order (weapon slots, rings, flasks, ...).
  const equipmentByKey = new Map(equipment.map((row) => [String(row.itemKey), row]));
  const orderedEquipment = [];
  for (const entry of (snap.summary && snap.summary.equipment) || []) {
    const row = entry && entry.itemKey != null ? equipmentByKey.get(String(entry.itemKey)) : null;
    if (row) {
      orderedEquipment.push(row);
      equipmentByKey.delete(String(entry.itemKey));
    }
  }
  for (const row of equipmentByKey.values()) orderedEquipment.push(row);

  let selected = tabs;
  if (tab != null && tab !== '') {
    selected = tabs.filter((entry) => matchesTab(entry, tab));
    if (selected.length === 0) {
      const known = tabs.map((entry) => '#' + entry.index + (entry.name ? ' ' + entry.name : '')).join(', ');
      warnings.push('no stash tab matched "' + String(tab) + '"; known tabs: ' + known);
    }
  }
  if (includeEmpty === false) selected = selected.filter((entry) => entry.items.length > 0);

  const bagBounds = itemBounds(bag);
  const inventory = {
    rows: Math.max(BAG_DEFAULT_ROWS, bagBounds.maxY),
    cols: Math.max(BAG_DEFAULT_COLS, bagBounds.maxX),
    extraColumns: snap.summary && snap.summary.inventory ? numberOr(snap.summary.inventory.extraColumns, null) : null,
    gold: snap.summary && snap.summary.inventory ? numberOr(snap.summary.inventory.gold, null) : null,
    items: bag.slice().sort((a, b) => a.y - b.y || a.x - b.x)
  };

  const specialTabs = tabs.filter((entry) => entry.layoutType === 'special' && entry.items.length > 0);
  if (specialTabs.length > 0) {
    const listed = specialTabs.map((entry) => '#' + entry.index + (entry.name ? ' (' + entry.name + ')' : '')).join(', ');
    warnings.push(
      'special stash tabs use layout coordinates instead of the nominal grid (' + listed + '): ' +
        'draw them with layoutType="special" and tab.bounds, not with rows/cols alone'
    );
  }

  return {
    snapshotId: snap.snapshotId,
    generatedAt: new Date().toISOString(),
    account: (snap.summary && snap.summary.accountName) || null,
    character: (snap.summary && snap.summary.character) || null,
    tabs: selected,
    equipment: orderedEquipment,
    inventory,
    counts: {
      tabs: tabs.length,
      tabsReturned: selected.length,
      stashItems: tabs.reduce((sum, entry) => sum + entry.itemCount, 0),
      equipment: orderedEquipment.length,
      inventoryItems: bag.length
    },
    rawStatus: snap.rawStatus,
    warnings
  };
}
