// Enrich PoE1 item history events with the exact grid location on both sides
// of the change.
//
// data/history/items.jsonl records only the coarse location of an item
// ({kind, tabIndex, tabName, inventoryId, slot}); the stash tab row/column,
// the item footprint and the icon live inside the snapshot that produced the
// event. This module maps every event back onto the raw snapshots:
//
//   * `to`   -> the itemKey as it appears in event.snapshotId (the snapshot the
//               event was produced from);
//   * `from` -> the itemKey as it appears in the *previous* snapshot of
//               data/index.json (newest-first list reversed to chronological
//               order). When no previous snapshot can be determined (oldest
//               snapshot of the index, unknown snapshot id), `from` is null.
//
// The result of enrichHistoryEvents() is a new array: every original event
// field is preserved unchanged and `fromLocation` / `toLocation` are added.
// Each location is null when it cannot be resolved (event has no `from`/`to`
// side, snapshot missing/unreadable, itemKey absent from that snapshot).
//
// A location descriptor is:
//   {kind, tabIndex, tabName, inventoryId, slot, x, y, w, h, icon, locationText}
// `kind` echoes the normalized locationKind (stash/equipment/inventory/tree).
// x/y are the top-left grid cell (layout-space coordinates for special stash
// tabs, see location.mjs); they are null for equipment, which only has a slot.
// w/h is the item footprint (1x1 when the snapshot has no raw response).
// locationText is the same Chinese human-readable string as the item tools.
//
// Location resolution delegates to location.mjs, which caches the raw snapshot
// responses per snapshot. The itemKey -> location index built here is cached
// per (pipeline root, snapshot id) as well, so repeated history calls do not
// re-read the raw files or re-walk the ~1000 normalized items of a snapshot.
//
// Read-only: local snapshot files only, no network, no third-party modules.
// Source stays pure ASCII.
import { getItemLocationText, loadSnapshotWithLocations } from './location.mjs';
import { listSnapshots, resolveSnapshotId } from './paths.mjs';

// Bounded LRU-ish cache: snapshots referenced by history events are few, but
// keep an upper bound so a long-lived server cannot grow without limit.
const INDEX_CACHE_LIMIT = 16;
const EMPTY_INDEX = new Map();
const CACHE_KEY_SEP = '\u0000';

// cacheKey -> Map(itemKey -> location descriptor)
const indexCache = new Map();
let cacheHits = 0;
let cacheMisses = 0;

function cacheKey(cfg, snapshotId) {
  const root = cfg && cfg.pipelineRoot != null ? String(cfg.pipelineRoot) : '';
  return root + CACHE_KEY_SEP + String(snapshotId);
}

function cacheSnapshotId(key) {
  const at = String(key).indexOf(CACHE_KEY_SEP);
  return at < 0 ? String(key) : String(key).slice(at + 1);
}

function finiteNumberOrNull(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function textOrNull(value) {
  if (value == null || value === '') return null;
  return String(value);
}

// Convert one enriched snapshot item (location.mjs output) into the compact
// location descriptor returned to callers.
function describeItem(item) {
  const kind = textOrNull(item.locationKind);
  const hasGrid = kind === 'stash' || kind === 'inventory' || kind === 'tree';
  return {
    kind,
    tabIndex: finiteNumberOrNull(item.tabIndex),
    tabName: textOrNull(item.tabName),
    inventoryId: textOrNull(item.inventoryId),
    slot: textOrNull(item.slot),
    x: hasGrid ? finiteNumberOrNull(item.x) : null,
    y: hasGrid ? finiteNumberOrNull(item.y) : null,
    w: finiteNumberOrNull(item.w),
    h: finiteNumberOrNull(item.h),
    icon: textOrNull(item.icon),
    locationText: getItemLocationText(item)
  };
}

function buildIndex(snapshot) {
  const index = new Map();
  const items = snapshot && Array.isArray(snapshot.items) ? snapshot.items : [];
  for (const item of items) {
    if (!item || item.itemKey == null) continue;
    const itemKey = String(item.itemKey);
    if (index.has(itemKey)) continue; // first occurrence wins; ids are unique
    index.set(itemKey, describeItem(item));
  }
  return index;
}

function touch(key, value) {
  // Refresh the LRU position of a cached snapshot index.
  indexCache.delete(key);
  indexCache.set(key, value);
}

function remember(key, value) {
  cacheMisses += 1;
  indexCache.delete(key);
  indexCache.set(key, value);
  while (indexCache.size > INDEX_CACHE_LIMIT) {
    const oldest = indexCache.keys().next().value;
    indexCache.delete(oldest);
  }
}

// Snapshot index for one snapshot id. A snapshot that resolves but cannot be
// loaded (missing/corrupt files) is remembered as an empty index: snapshot ids
// are immutable once written, so retrying on every event would only waste I/O.
function indexForSnapshot(cfg, snapshotId) {
  const key = cacheKey(cfg, snapshotId);
  const cached = indexCache.get(key);
  if (cached) {
    touch(key, cached);
    cacheHits += 1;
    return cached;
  }
  let index = EMPTY_INDEX;
  try {
    const snapshot = loadSnapshotWithLocations(cfg, snapshotId);
    index = buildIndex(snapshot);
  } catch {
    index = EMPTY_INDEX;
  }
  remember(key, index);
  return index;
}

// Chronological snapshot ids (oldest first) from data/index.json.
export function snapshotIdsInOrder(cfg) {
  try {
    return listSnapshots(cfg)
      .map((entry) => (entry && entry.snapshotId != null ? String(entry.snapshotId) : null))
      .filter(Boolean)
      .reverse();
  } catch {
    return [];
  }
}

function previousIn(sequence, snapshotId) {
  if (snapshotId == null || snapshotId === '') return null;
  const at = sequence.indexOf(String(snapshotId));
  return at > 0 ? sequence[at - 1] : null;
}

// The snapshot that precedes `snapshotId` in data/index.json order, or null
// when it is the oldest snapshot / not present in the index.
export function previousSnapshotId(cfg, snapshotId) {
  return previousIn(snapshotIdsInOrder(cfg), snapshotId);
}

// Location of one item inside one snapshot, or null when it cannot be found:
//   {kind, tabIndex, tabName, inventoryId, slot, x, y, w, h, icon, locationText}
export function locationForItem(cfg, snapshotId, itemKey) {
  if (itemKey == null || snapshotId == null || snapshotId === '') return null;
  let resolvedId;
  try {
    resolvedId = resolveSnapshotId(cfg, snapshotId);
  } catch {
    return null; // unknown snapshot id: nothing to locate
  }
  const index = indexForSnapshot(cfg, resolvedId);
  const location = index.get(String(itemKey));
  return location ? { ...location } : null;
}

// Return a new array of events where every original field is preserved and
// `fromLocation`/`toLocation` are added.
//
// options.snapshot         fallback snapshot id for events that carry none
// options.previousSnapshot forces the `from` snapshot for every event
//                          (default: the previous snapshot of each event's own
//                          snapshotId, resolved through data/index.json)
export function enrichHistoryEvents(cfg, events, options = {}) {
  if (!Array.isArray(events) || events.length === 0) return [];
  const opts = options && typeof options === 'object' ? options : {};
  const fallbackSnapshot = opts.snapshot == null || opts.snapshot === '' ? null : String(opts.snapshot);
  const explicitPrevious =
    opts.previousSnapshot === undefined
      ? undefined
      : opts.previousSnapshot == null || opts.previousSnapshot === ''
        ? null
        : String(opts.previousSnapshot);
  const sequence = explicitPrevious === undefined ? snapshotIdsInOrder(cfg) : null;
  return events.map((event) => {
    const source = event && typeof event === 'object' ? event : {};
    const out = { ...source };
    const toSnapshotId =
      source.snapshotId == null || source.snapshotId === '' ? fallbackSnapshot : String(source.snapshotId);
    const fromSnapshotId = explicitPrevious === undefined ? previousIn(sequence, toSnapshotId) : explicitPrevious;
    out.fromLocation = source.from != null ? locationForItem(cfg, fromSnapshotId, source.itemKey) : null;
    out.toLocation = source.to != null ? locationForItem(cfg, toSnapshotId, source.itemKey) : null;
    return out;
  });
}

// Cache introspection for tests/debugging. `hits` counts snapshot-index cache
// hits (single item lookups served from a cached snapshot) and `misses` counts
// snapshot indexes that had to be built.
export function historyLocationCacheStats() {
  return {
    entries: indexCache.size,
    snapshotIds: [...indexCache.keys()].map(cacheSnapshotId),
    hits: cacheHits,
    misses: cacheMisses
  };
}

export function clearHistoryLocationCache() {
  indexCache.clear();
  cacheHits = 0;
  cacheMisses = 0;
}
