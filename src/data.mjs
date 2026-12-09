// Local snapshot data access for the PoE1 CN pipeline.
// All functions are read-only and work from the normalized files plus the raw
// endpoint responses when needed (raw data may be zipped for old snapshots).
import path from 'node:path';
import {
  exists,
  readHistoryRows,
  pobInfo,
  readManifest,
  readNormalizedItems,
  readRawJson,
  readSummary,
  reportInfo,
  resolveSnapshotId,
  sessionStatus,
  listSnapshots,
  latestSnapshotId,
  rawDataStatus,
  snapshotDir,
  translateStatus
} from './paths.mjs';
import { warehouseStatus } from './warehouse.mjs';
import { enrichHistoryEvents } from './history-location.mjs';
import { getItemLocationText, loadSnapshotWithLocations } from './location.mjs';

function lower(value) {
  return String(value == null ? '' : value).toLowerCase();
}

function includesText(haystack, needle) {
  return lower(haystack).includes(lower(needle));
}

function flattenMods(item) {
  const groups = ['implicitMods', 'enchantMods', 'explicitMods', 'craftedMods', 'fracturedMods', 'utilityMods', 'veiledMods', 'desecratedMods'];
  const out = [];
  for (const group of groups) {
    for (const mod of item[group] || []) out.push(String(mod));
  }
  return out;
}

export function summarizeItem(item, { withMods = true } = {}) {
  const out = {
    itemKey: item.itemKey,
    locationKind: item.locationKind,
    slot: item.slot ?? null,
    tabIndex: item.tabIndex ?? null,
    tabName: item.tabName ?? null,
    inventoryId: item.inventoryId ?? null,
    rarity: item.rarity,
    name: item.name || '',
    typeLine: item.typeLine || '',
    baseType: item.baseType || '',
    ilvl: item.ilvl,
    corrupted: Boolean(item.corrupted),
    links: item.links ?? 0,
    sockets: item.sockets ?? null,
    stackSize: item.stackSize ?? 1,
    // Grid position + footprint + icon from the raw response (defaults when the
    // snapshot has no raw folder: x/y as normalized, 1x1, no icon).
    x: Number.isFinite(Number(item.x)) ? Number(item.x) : null,
    y: Number.isFinite(Number(item.y)) ? Number(item.y) : null,
    w: Number.isFinite(Number(item.w)) ? Number(item.w) : 1,
    h: Number.isFinite(Number(item.h)) ? Number(item.h) : 1,
    icon: item.icon ?? null,
    tabQuad: item.tabQuad ?? null
  };
  if (withMods) out.modsText = item.modsText || [];
  return out;
}

function itemSearchText(item) {
  const parts = [item.name, item.typeLine, item.baseType, item.sockets];
  parts.push(...(item.modsText || []));
  for (const gem of item.gems || []) parts.push(gem.name, gem.typeLine);
  return parts.filter(Boolean).join('\n');
}

function isStashTabMatch(item, tab) {
  if (tab == null || tab === '') return true;
  const wanted = String(tab).trim();
  if (/^\d+$/.test(wanted)) return Number(item.tabIndex) === Number(wanted);
  if (item.tabIndex != null && String(item.tabIndex) === wanted) return true;
  return item.tabName ? includesText(item.tabName, wanted) : false;
}

export function resolveSnapshot(cfg, requested, { locations = true, characterName } = {}) {
  const snapshotId = resolveSnapshotId(cfg, requested, { characterName });
  const summary = readSummary(cfg, snapshotId);
  const manifest = readManifest(cfg, snapshotId);
  const rawStatus = rawDataStatus(cfg, snapshotId);
  const warnings = [];
  let items = [];
  if (locations) {
    // Location enrichment is best-effort: a missing/compressed raw folder must
    // never break the historical tools, it only degrades the new fields.
    try {
      const located = loadSnapshotWithLocations(cfg, snapshotId);
      items = located.items;
      warnings.push(...(located.warnings || []));
    } catch (error) {
      warnings.push('item location enrichment failed: ' + (error && error.message ? error.message : String(error)));
      const normalized = readNormalizedItems(cfg, snapshotId);
      items = normalized && Array.isArray(normalized.items) ? normalized.items : [];
    }
  } else {
    const normalized = readNormalizedItems(cfg, snapshotId);
    items = normalized && Array.isArray(normalized.items) ? normalized.items : [];
  }
  return {
    snapshotId,
    dir: snapshotDir(cfg, snapshotId),
    summary,
    manifest,
    rawStatus,
    items,
    warnings
  };
}

export function searchItems(cfg, opts = {}) {
  const snap = resolveSnapshot(cfg, opts.snapshot);
  const limit = Math.max(1, Math.min(cfg.maxRows, Number(opts.limit) || 50));
  const text = opts.text == null ? '' : String(opts.text);
  let regex = null;
  if (opts.regex && text) {
    try {
      regex = new RegExp(text, 'i');
    } catch (error) {
      throw new Error('Invalid regular expression: ' + error.message);
    }
  }
  const kind = opts.kind ? lower(opts.kind) : null;
  const rarity = opts.rarity ? lower(opts.rarity) : null;
  const minIlvl = opts.minIlvl == null ? null : Number(opts.minIlvl);
  const maxIlvl = opts.maxIlvl == null ? null : Number(opts.maxIlvl);
  const matches = [];
  for (const item of snap.items) {
    if (kind && item.locationKind !== kind) continue;
    if (rarity && lower(item.rarity) !== rarity) continue;
    if (minIlvl != null && Number(item.ilvl) < minIlvl) continue;
    if (maxIlvl != null && Number(item.ilvl) > maxIlvl) continue;
    if (!isStashTabMatch(item, opts.tab)) continue;
    let matchedLines = null;
    if (text) {
      const haystack = itemSearchText(item);
      const hit = regex ? regex.test(haystack) : includesText(haystack, text);
      if (!hit) continue;
      const lines = new Set();
      const check = (line) => {
        if (!line) return;
        const value = String(line);
        if (regex ? regex.test(value) : includesText(value, text)) lines.add(value);
      };
      check(item.typeLine);
      check(item.name);
      for (const line of item.modsText || []) check(line);
      matchedLines = [...lines].slice(0, 20);
    }
    const entry = summarizeItem(item, { withMods: true });
    if (matchedLines && matchedLines.length) entry.matchedLines = matchedLines;
    matches.push(entry);
  }
  return {
    snapshotId: snap.snapshotId,
    total: matches.length,
    count: Math.min(matches.length, limit),
    items: matches.slice(0, limit)
  };
}

export function getItem(cfg, { itemKey, text, snapshot }) {
  const snap = resolveSnapshot(cfg, snapshot);
  let item = itemKey ? snap.items.find((candidate) => candidate.itemKey === String(itemKey)) : null;
  if (!item && !itemKey && text) {
    const hits = snap.items.filter((candidate) => includesText(itemSearchText(candidate), text));
    if (hits.length === 0) throw new Error('No item matched text "' + text + '" in snapshot ' + snap.snapshotId);
    if (hits.length > 1) {
      const keys = hits.slice(0, 8).map((hit) => hit.itemKey.slice(0, 12) + ':' + hit.typeLine);
      throw new Error('Text "' + text + '" matched ' + hits.length + ' items; pass itemKey instead. First matches: ' + keys.join(', '));
    }
    item = hits[0];
  }
  if (!item) throw new Error('Item not found: ' + (itemKey || text));
  const detail = { ...item };
  if (item.rawPath && item.rawIndex != null) {
    try {
      const rawName = String(item.rawPath).replace(/^raw[\\/]+/, '').replace(/\.json$/i, '');
      const raw = readRawJson(cfg, snap.snapshotId, rawName);
      const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.items) ? raw.items : null;
      if (list && list[item.rawIndex]) detail.raw = list[item.rawIndex];
    } catch {
      // raw may be zipped; normalized data is enough
    }
  }
  detail.locationText = getItemLocationText(detail);
  return { snapshotId: snap.snapshotId, item: detail };
}

export function getCharacter(cfg, { snapshot, includeItems = false, characterName } = {}) {
  const snap = resolveSnapshot(cfg, snapshot, { characterName });
  const summary = snap.summary || {};
  const withMods = includeItems === true;
  const equipment = [];
  const byKey = new Map(snap.items.map((item) => [item.itemKey, item]));
  for (const entry of summary.equipment || []) {
    const normalized = byKey.get(entry.itemKey);
    if (normalized) {
      equipment.push(summarizeItem(normalized, { withMods }));
    } else {
      equipment.push({ ...entry, modsText: withMods ? entry.modsText || [] : undefined });
    }
  }
  const gems = [];
  // PoE1's raw response keeps each socketed gem as a full item (with an icon URL),
  // and the normalizer drops it. Join raw icons back by parent item + socket id.
  const gemIcons = new Map();
  try {
    const rawItems = readRawJson(cfg, snap.snapshotId, 'items');
    const rawItemList = Array.isArray(rawItems) ? rawItems : (rawItems && Array.isArray(rawItems.items) ? rawItems.items : []);
    for (const rawItem of rawItemList) {
      for (const sock of rawItem.socketedItems || []) {
        const icon = typeof sock.icon === 'string' && sock.icon ? sock.icon : null;
        if (!icon) continue;
        const id = rawItem.inventoryId ? String(rawItem.inventoryId) : null;
        if (id && sock.socket != null) gemIcons.set(id + ':' + sock.socket, icon);
        if (id && sock.typeLine) gemIcons.set(id + ':name:' + sock.typeLine, icon);
      }
    }
  } catch {
    /* icons are optional */
  }
  for (const item of snap.items) {
    if (item.locationKind !== 'equipment') continue;
    // Link groups: gems in the same link only affect each other, and the socket
    // colour is what the group looks like in game. socketGroups comes from the
    // pipeline normalizer: [{ group, colours: [...], size }].
    const socketGroups = Array.isArray(item.socketGroups) ? item.socketGroups : [];
    const groupRanges = [];
    {
      let cursor = 0;
      socketGroups.forEach((group, index) => {
        const colours = Array.isArray(group && group.colours) ? group.colours.map(String) : [];
        const size = Number(group && group.size) || colours.length || 0;
        groupRanges.push({ index, start: cursor, end: cursor + size, colours, size });
        cursor += size;
      });
    }
    for (const gem of item.gems || []) {
      if (gem.level == null) continue; // socketed abyss jewels have no gem level
      const socketIndex = Number.isFinite(Number(gem.socket)) ? Number(gem.socket) : null;
      const range = socketIndex == null ? null : groupRanges.find((r) => socketIndex >= r.start && socketIndex < r.end) || null;
      const icon =
        (item.slot ? gemIcons.get(item.slot + ':' + gem.socket) : null) ||
        (item.slot && gem.typeLine ? gemIcons.get(item.slot + ':name:' + gem.typeLine) : null) ||
        null;
      gems.push({
        slot: item.slot,
        itemKey: item.itemKey,
        name: gem.name,
        typeLine: gem.typeLine,
        icon,
        support: gem.support,
        level: gem.level,
        quality: gem.quality,
        corrupted: gem.corrupted,
        groupId: item.slot ? item.slot + ':' + (range ? range.index : 0) : String(item.itemKey) + ':0',
        socketIndex,
        colour: gem.colour ?? null,
        groupColours: range ? range.colours : [],
        linkSize: range ? range.size : null,
        supports: []
      });
    }
  }
  let masteryEffectCount = null;
  try {
    const rawPassives = readRawJson(cfg, snap.snapshotId, 'passives');
    if (rawPassives && rawPassives.mastery_effects) masteryEffectCount = Object.keys(rawPassives.mastery_effects).length;
  } catch {
    masteryEffectCount = null;
  }
  return {
    snapshotId: snap.snapshotId,
    generatedAt: summary.generatedAt || null,
    accountName: summary.accountName || snap.manifest?.accountName || null,
    character: summary.character || null,
    inventory: summary.inventory || null,
    counts: summary.counts || null,
    equipment,
    gems,
    passives: {
      nodeCount: summary.passives ? summary.passives.nodeCount : null,
      masteryEffectCount,
      treeJewelCount: (summary.counts && summary.counts.treeJewels) || 0
    },
    warnings: [...(summary.warnings || []), ...(snap.warnings || [])]
  };
}

export function getTabs(cfg, { snapshot }) {
  // Tab metadata comes from the normalized summary; no item locations needed.
  const snap = resolveSnapshot(cfg, snapshot, { locations: false });
  const summary = snap.summary || {};
  const tabs = (summary.stashTabs || []).map((tab) => ({
    index: tab.index,
    name: tab.name ?? null,
    type: tab.type ?? null,
    hidden: Boolean(tab.hidden),
    quad: Boolean(tab.quad),
    itemCount: tab.itemCount ?? 0,
    hasRawFile: tab.hasRawFile !== false,
    colour: tab.colour ?? null
  }));
  const metadataCount = tabs.filter((tab) => tab.name != null).length;
  return {
    snapshotId: snap.snapshotId,
    numTabs: (summary.counts && summary.counts.stashTabs) ?? tabs.length,
    metadataCount,
    stashItems: (summary.counts && summary.counts.stashItems) ?? null,
    tabs
  };
}

export function getTabItems(cfg, { tab, snapshot, limit = 200 }) {
  if (tab == null || tab === '') throw new Error('tab is required (tab name or index)');
  const result = searchItems(cfg, { snapshot, tab: String(tab), limit });
  const matching = result.items;
  return {
    snapshotId: result.snapshotId,
    tab,
    total: result.total,
    count: result.count,
    items: matching
  };
}

export async function getPassives(cfg, { snapshot, resolveNames = true } = {}) {
  // Passive resolution only needs the snapshot id + raw passives file.
  const snap = resolveSnapshot(cfg, snapshot, { locations: false });
  const summary = snap.summary || {};
  const summaryPassives = summary.passives || {};
  let raw = null;
  try {
    raw = readRawJson(cfg, snap.snapshotId, 'passives');
  } catch {
    raw = null;
  }
  const hashes = Array.isArray(raw && raw.hashes) ? raw.hashes : Array.isArray(summaryPassives.hashes) ? summaryPassives.hashes : [];
  const hashesEx = Array.isArray(raw && raw.hashes_ex) ? raw.hashes_ex : [];
  const masteryEffects = (raw && raw.mastery_effects) || summaryPassives.masteryEffects || {};
  const jewels = ((raw && raw.items) || []).map((jewel) => ({
    itemKey: jewel.id || null,
    icon: typeof jewel.icon === 'string' && jewel.icon ? jewel.icon : null,
    name: jewel.name || '',
    typeLine: jewel.typeLine || '',
    baseType: jewel.baseType || '',
    inventoryId: jewel.inventoryId || null,
    explicitMods: (jewel.explicitMods || []).map((mod) => (typeof mod === 'string' ? mod : mod && mod.description)).filter(Boolean)
  }));
  const warnings = [];
  const nodeMap = new Map();
  if (resolveNames) {
    try {
      const tree = await import('./tree.mjs');
      const resolved = await tree.resolveNodes(cfg, hashes);
      for (const node of resolved) nodeMap.set(Number(node.id), node);
    } catch (error) {
      warnings.push('tree.mjs unavailable: ' + error.message);
    }
  }
  const nodes = hashes.map((id) => {
    const node = nodeMap.get(Number(id));
    if (!node) return { id: Number(id), missing: true };
    return {
      id: Number(node.id),
      name: node.name,
      stats: node.stats || [],
      isNotable: Boolean(node.isNotable),
      isKeystone: Boolean(node.isKeystone),
      isJewelSocket: Boolean(node.isJewelSocket)
    };
  });
  const cluster = [];
  const otherJewelData = [];
  const jewelData = (raw && raw.jewel_data) || {};
  for (const [key, value] of Object.entries(jewelData)) {
    if (!value || typeof value !== 'object') continue;
    if (!value.subgraph || !value.subgraph.nodes) {
      otherJewelData.push({ key, type: value.type || 'unknown' });
      continue;
    }
    const subNodes = value.subgraph.nodes;
    const allocatedIds = new Set(hashesEx.map(Number));
    const allocated = [];
    const expansion = [];
    for (const [relativeId, nodeValue] of Object.entries(subNodes)) {
      if (nodeValue && nodeValue.expansionJewel) {
        expansion.push({
          relativeId: Number(relativeId),
          skillId: nodeValue.skill ? Number(nodeValue.skill) : null,
          size: nodeValue.expansionJewel.size ?? null,
          parent: nodeValue.expansionJewel.parent ? Number(nodeValue.expansionJewel.parent) : null,
          proxy: nodeValue.expansionJewel.proxy ? Number(nodeValue.expansionJewel.proxy) : null
        });
      }
      if (!allocatedIds.has(Number(relativeId))) continue;
      allocated.push({
        relativeId: Number(relativeId),
        skillId: nodeValue.skill ? Number(nodeValue.skill) : null,
        name: nodeValue.name || '',
        stats: nodeValue.stats || [],
        isNotable: Boolean(nodeValue.isNotable),
        isMastery: Boolean(nodeValue.isMastery),
        isJewelSocket: Boolean(nodeValue.isJewelSocket)
      });
    }
    const groups = [];
    try {
      for (const [groupId, groupData] of Object.entries(value.subgraph.groups || {})) {
        if (groupData && groupData.proxy) groups.push({ groupId, proxy: String(groupData.proxy) });
      }
    } catch {
      // ignore malformed groups
    }
    cluster.push({
      key,
      type: value.type || 'unknown',
      allocated,
      notables: allocated.filter((node) => node.isNotable).map((node) => node.name),
      groups,
      expansion,
      sockets: expansion.map((entry) => entry.parent).filter((id) => id != null),
      hasUnallocatedSubgraph: allocated.length === 0
    });
  }
  return {
    snapshotId: snap.snapshotId,
    nodeCount: hashes.length,
    hashes,
    hashesEx,
    ascendancy: (raw && raw.ascendancy) || null,
    alternateAscendancy: (raw && raw.alternate_ascendancy) || null,
    masteryEffects,
    jewels,
    cluster,
    otherJewelData,
    nodes,
    rawPassivesAvailable: raw != null,
    warnings
  };
}

export function getHistory(cfg, { itemKey, name, typeLine, limit = 100 } = {}) {
  const maxRows = Math.max(1, Math.min(cfg.maxRows, Number(limit) || 100));
  const hasItemFilter = Boolean(itemKey || name || typeLine);
  if (!hasItemFilter) {
    const rows = readHistoryRows(cfg, 'character');
    const sliced = rows.slice(-maxRows).reverse();
    return { kind: 'character', total: rows.length, count: sliced.length, rows: sliced };
  }
  const rows = readHistoryRows(cfg, 'items');
  const filtered = rows.filter((row) => {
    if (itemKey && String(row.itemKey) !== String(itemKey)) return false;
    if (name && !includesText(row.typeLine, name) && !includesText(row.name, name)) return false;
    if (typeLine && !includesText(row.typeLine, typeLine)) return false;
    return true;
  });
  const sliced = filtered.slice(-maxRows).reverse();
  // Best-effort: attach the exact stash/bag row+column (and equipment slot) the
  // item occupied on both sides of the change. Legacy fields are untouched; a
  // side that cannot be resolved becomes null instead of failing the tool.
  let events = sliced;
  try {
    events = enrichHistoryEvents(cfg, sliced);
  } catch {
    events = sliced.map((event) => ({ ...event, fromLocation: null, toLocation: null }));
  }
  return {
    kind: 'item',
    total: filtered.length,
    count: sliced.length,
    filters: { itemKey: itemKey || null, name: name || null, typeLine: typeLine || null },
    events
  };
}

export function getStatus(cfg) {
  const snapshots = listSnapshots(cfg);
  const pinnedLatestId = latestSnapshotId(cfg);
  const latest =
    snapshots.find((entry) => entry && entry.snapshotId === pinnedLatestId) ||
    snapshots.find((entry) => entry.ok !== false) ||
    snapshots[0] ||
    null;
  let latestSummary = null;
  if (latest) {
    try {
      latestSummary = readSummary(cfg, latest.snapshotId);
    } catch {
      latestSummary = null;
    }
  }
  let wh = null;
  try {
    wh = warehouseStatus(cfg);
  } catch (error) {
    wh = { ok: false, error: error.message };
  }
  return {
    server: 'poe-character-mcp',
    pipelineRoot: cfg.pipelineRoot,
    actionsEnabled: Boolean(cfg.allowActions),
    snapshots: snapshots.length,
    latest: latest
      ? {
          snapshotId: latest.snapshotId,
          startedAt: latest.startedAt,
          finishedAt: latest.finishedAt,
          ok: latest.ok,
          counts: latest.counts,
          character: latestSummary && latestSummary.character ? latestSummary.character : null,
          gold: latestSummary && latestSummary.inventory ? latestSummary.inventory.gold : null
        }
      : null,
    session: sessionStatus(cfg),
    translate: translateStatus(cfg),
    warehouse: wh,
    report: reportInfo(cfg),
    pob: pobInfo(cfg),
    treeDataDir: cfg.treeDataDir,
    treeDataPresent: exists(cfg.treeDataDir)
  };
}
