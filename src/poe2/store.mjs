// Snapshot store for PoE2 WeGame data.
//
// Layout mirrors the PoE1 pipeline (<root>/data/...) so both games share one
// mental model:
//   data/snapshots/<id>/raw/<Endpoint>.json        (7 raw API responses)
//   data/snapshots/<id>/normalized/summary.json    (normalizePoe2 summary)
//   data/snapshots/<id>/normalized/items.json      (flat item rows)
//   data/index.json                                (append-only entries)
//   data/latest.txt                                (latest snapshot id)
//   data/history/character.jsonl                   (one row per snapshot)
//   data/history/items.jsonl                       (appeared/disappeared/moved)
//
// Every JSON write is atomic (temp file + rename); JSONL history is appended
// one batch at a time so a crash can at worst leave a partial trailing line,
// which every reader here ignores.
import fs from 'node:fs';
import path from 'node:path';

import { normalizePoe2 } from './normalize.mjs';

// Kept in sync with source.mjs POE2_ENDPOINTS. Duplicated on purpose so this
// module stays filesystem-only and importable without the network client.
const RAW_ENDPOINTS = [
  'GetRoleInfo',
  'GetSkills',
  'GetEquipments',
  'GetJewels',
  'GetTalentTree',
  'GetRoleProfile',
  'GetRoleSummary',
  'GetSeasonCurrencySummary',
  'GetRoleKeyData'
];

// Only these item kinds are diffed between snapshots (socketed runes/jewels
// move around with their parent item and would just add noise).
const TRACKED_KINDS = new Set(['equipment', 'tree']);

const HISTORY_NAMES = new Set(['character', 'items']);

// ---------------------------------------------------------------------------
// paths
// ---------------------------------------------------------------------------

export function poe2Root(cfg) {
  const root = cfg && cfg.poe2 ? cfg.poe2.root : null;
  if (!root) throw new Error('PoE2 storage is not configured (config.poe2.root is missing)');
  return path.resolve(String(root));
}

export function poe2DataDir(cfg) {
  return path.join(poe2Root(cfg), 'data');
}

export function poe2SnapshotsDir(cfg) {
  return path.join(poe2DataDir(cfg), 'snapshots');
}

export function poe2SnapshotDir(cfg, snapshotId) {
  return path.join(poe2SnapshotsDir(cfg), String(snapshotId));
}

export function poe2RawDir(cfg, snapshotId) {
  return path.join(poe2SnapshotDir(cfg, snapshotId), 'raw');
}

export function poe2NormalizedDir(cfg, snapshotId) {
  return path.join(poe2SnapshotDir(cfg, snapshotId), 'normalized');
}

export function poe2IndexPath(cfg) {
  return path.join(poe2DataDir(cfg), 'index.json');
}

export function poe2LatestPath(cfg) {
  return path.join(poe2DataDir(cfg), 'latest.txt');
}

export function poe2HistoryPath(cfg, name) {
  return path.join(poe2DataDir(cfg), 'history', String(name) + '.jsonl');
}

// ---------------------------------------------------------------------------
// low level io helpers
// ---------------------------------------------------------------------------

let tmpCounter = 0;

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function readJson(file) {
  const text = readText(file);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function exists(file) {
  try {
    fs.accessSync(file);
    return true;
  } catch {
    return false;
  }
}

function writeFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + (tmpCounter += 1);
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

function writeJsonAtomic(file, value) {
  writeFileAtomic(file, JSON.stringify(value) + '\n');
}

function appendJsonl(file, rows) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
  fs.appendFileSync(file, text, 'utf8');
}

function readHistoryRows(cfg, name) {
  if (!HISTORY_NAMES.has(name)) {
    throw new Error('Unknown PoE2 history file "' + String(name) + '"; expected "character" or "items"');
  }
  const text = readText(poe2HistoryPath(cfg, name));
  if (!text) return [];
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      // ignore a partially written trailing line
    }
  }
  return rows;
}

// Local copy of the masker so this module needs no import back into
// source.mjs (display only: first 8 chars + "...").
function maskShareCode(value) {
  if (!value) return null;
  const text = String(value);
  return text.length > 8 ? text.slice(0, 8) + '...' : '***';
}

function localSnapshotIdSuffix(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return (
    date.getFullYear() +
    pad(date.getMonth() + 1) +
    pad(date.getDate()) +
    '-' +
    pad(date.getHours()) +
    pad(date.getMinutes()) +
    pad(date.getSeconds())
  );
}

// YYYYMMDD-HHmmss in local time; a same-second collision gets a -2/-3 suffix.
function newSnapshotId(cfg) {
  const base = localSnapshotIdSuffix(new Date());
  let snapshotId = base;
  let suffix = 1;
  while (exists(poe2SnapshotDir(cfg, snapshotId))) {
    suffix += 1;
    snapshotId = base + '-' + suffix;
  }
  return snapshotId;
}

// ---------------------------------------------------------------------------
// index / latest
// ---------------------------------------------------------------------------

export function readPoe2Index(cfg) {
  const value = readJson(poe2IndexPath(cfg));
  const snapshots = value && Array.isArray(value.snapshots) ? value.snapshots : [];
  const latestByCharacter = {};
  if (value && value.latestByCharacter && typeof value.latestByCharacter === 'object') {
    for (const [name, id] of Object.entries(value.latestByCharacter)) {
      if (name && id) latestByCharacter[String(name)] = String(id);
    }
  }
  return { schema: 1, game: 'poe2', snapshots, latestByCharacter };
}

function writePoe2Index(cfg, snapshots, latestByCharacter) {
  const sorted = [...snapshots].sort((a, b) =>
    String(a && a.snapshotId).localeCompare(String(b && b.snapshotId))
  );
  writeJsonAtomic(poe2IndexPath(cfg), {
    schema: 1,
    game: 'poe2',
    snapshots: sorted,
    latestByCharacter: latestByCharacter || {}
  });
  const primary = cfg && cfg.poe2 && cfg.poe2.characterName ? String(cfg.poe2.characterName) : null;
  const primaryId = primary && latestByCharacter ? latestByCharacter[primary] : null;
  let pointer = primaryId || null;
  if (!pointer) {
    const current = readText(poe2LatestPath(cfg));
    if (current && current.trim() && exists(poe2SnapshotDir(cfg, current.trim()))) pointer = current.trim();
  }
  if (!pointer) {
    for (const entry of sorted) {
      if (entry && entry.ok !== false && entry.snapshotId && exists(poe2SnapshotDir(cfg, entry.snapshotId))) {
        pointer = String(entry.snapshotId);
      }
    }
  }
  if (pointer) writeFileAtomic(poe2LatestPath(cfg), pointer + '\n');
}

export function listPoe2Snapshots(cfg) {
  return [...readPoe2Index(cfg).snapshots].sort((a, b) =>
    String(b && b.snapshotId).localeCompare(String(a && a.snapshotId))
  );
}

function appendPoe2IndexEntry(cfg, entry) {
  const current = readPoe2Index(cfg);
  const snapshots = current.snapshots.filter(
    (existing) => existing && String(existing.snapshotId) !== String(entry.snapshotId)
  );
  snapshots.push(entry);
  const latestByCharacter = {};
  const sorted = [...snapshots].sort((a, b) => String(a.snapshotId).localeCompare(String(b.snapshotId)));
  for (const item of sorted) {
    if (!item || item.ok === false || !item.characterName || !item.snapshotId) continue;
    latestByCharacter[String(item.characterName)] = String(item.snapshotId);
  }
  writePoe2Index(cfg, snapshots, latestByCharacter);
  return latestByCharacter;
}

export function latestPoe2SnapshotId(cfg, { characterName } = {}) {
  const index = readPoe2Index(cfg);
  if (characterName) {
    const mapped = index.latestByCharacter[String(characterName)];
    if (mapped && exists(poe2SnapshotDir(cfg, mapped))) return mapped;
    for (const entry of [...index.snapshots].sort((a, b) => String(b.snapshotId).localeCompare(String(a.snapshotId)))) {
      if (!entry || entry.ok === false || String(entry.characterName) !== String(characterName)) continue;
      if (exists(poe2SnapshotDir(cfg, entry.snapshotId))) return String(entry.snapshotId);
    }
    return null;
  }
  const fromFile = readText(poe2LatestPath(cfg));
  if (fromFile && fromFile.trim()) {
    const candidate = fromFile.trim();
    if (exists(poe2SnapshotDir(cfg, candidate))) return candidate;
  }
  for (const entry of listPoe2Snapshots(cfg)) {
    if (!entry || entry.ok === false || !entry.snapshotId) continue;
    if (exists(poe2SnapshotDir(cfg, entry.snapshotId))) return String(entry.snapshotId);
  }
  return null;
}

export function resolvePoe2SnapshotId(cfg, requested, { characterName } = {}) {
  const wanted = requested == null || requested === '' ? 'latest' : String(requested);
  if (wanted === 'latest') {
    const id = latestPoe2SnapshotId(cfg, { characterName });
    if (!id) {
      throw new Error(
        characterName
          ? 'No PoE2 snapshot found for character "' + characterName + '". Run fetch_snapshot with game="poe2" first.'
          : 'No PoE2 snapshots found. Run fetch_snapshot with game="poe2" first.'
      );
    }
    return id;
  }
  if (!exists(poe2SnapshotDir(cfg, wanted))) {
    const known = listPoe2Snapshots(cfg).slice(0, 10).map((entry) => entry.snapshotId);
    throw new Error(
      'Unknown PoE2 snapshot "' + wanted + '". Known snapshots: ' + (known.length ? known.join(', ') : '(none)')
    );
  }
  return wanted;
}

// ---------------------------------------------------------------------------
// snapshot read
// ---------------------------------------------------------------------------

function rawStatus(cfg, snapshotId) {
  const dir = poe2RawDir(cfg, snapshotId);
  if (!exists(dir)) return { available: false, compressed: false, dir: null, files: [], bytes: 0 };
  const files = [];
  let bytes = 0;
  for (const endpoint of RAW_ENDPOINTS) {
    const file = path.join(dir, endpoint + '.json');
    try {
      const stat = fs.statSync(file);
      files.push(endpoint);
      bytes += stat.size;
    } catch {
      // endpoint file missing
    }
  }
  return { available: files.length > 0, compressed: false, dir, files, bytes };
}

function findIndexEntry(cfg, snapshotId) {
  return readPoe2Index(cfg).snapshots.find((entry) => entry && String(entry.snapshotId) === String(snapshotId)) || null;
}

/**
 * Snapshots captured before normalize.mjs learned about icons have no icon fields on
 * disk. The raw payloads are still there, so backfill them on read instead of forcing
 * a re-fetch of every historical snapshot.
 */
function enrichIconsFromRaw(dir, summary, items) {
  const rawDir = path.join(dir, 'raw');
  const readRaw = (name) => {
    try {
      return readJson(path.join(rawDir, name + '.json'));
    } catch {
      return null;
    }
  };
  const equipments = readRaw('GetEquipments');
  const rawEquip = equipments && Array.isArray(equipments.equipments) ? equipments.equipments : null;
  const skills = readRaw('GetSkills');
  const rawSkills = skills && Array.isArray(skills.skills) ? skills.skills : null;
  const jewels = readRaw('GetJewels');
  let rawJewels = null;
  if (jewels) {
    const data = typeof jewels.jewel_data === 'string' ? (() => {
      try {
        return JSON.parse(jewels.jewel_data);
      } catch {
        return null;
      }
    })() : jewels.jewel_data;
    rawJewels = Array.isArray(data) ? data : null;
  }
  const iconOf = (row) => (row && typeof row.icon === 'string' && row.icon ? row.icon : null);
  const equipIcons = new Map();
  for (const row of rawEquip || []) if (row && row.id && iconOf(row)) equipIcons.set(String(row.id), iconOf(row));
  const skillIcons = new Map();
  for (const row of rawSkills || []) {
    if (!row || !row.id) continue;
    const icon = iconOf(row) || (typeof row.gemSkill === 'string' ? row.gemSkill : null);
    if (icon) skillIcons.set(String(row.id), icon);
  }
  const jewelIcons = new Map();
  for (const entry of rawJewels || []) {
    const jewel = entry && entry.jewel;
    if (jewel && jewel.id && iconOf(jewel)) jewelIcons.set(String(jewel.id), iconOf(jewel));
  }
  if (Array.isArray(summary.equipment)) {
    for (const item of summary.equipment) {
      if (!item.icon && item.itemKey && equipIcons.has(String(item.itemKey))) item.icon = equipIcons.get(String(item.itemKey));
    }
  }
  // Supports / socket grouping for skills: old summaries only carry name+level.
  const skillRawById = new Map();
  for (const row of rawSkills || []) if (row && row.id) skillRawById.set(String(row.id), row);
  if (Array.isArray(summary.skills)) {
    for (const skill of summary.skills) {
      if (!skill.icon && skill.itemKey && skillIcons.has(String(skill.itemKey))) skill.icon = skillIcons.get(String(skill.itemKey));
      const rawSkill = skill.itemKey ? skillRawById.get(String(skill.itemKey)) : null;
      if (!rawSkill) continue;
      const gemSockets = Array.isArray(rawSkill.gemSockets) ? rawSkill.gemSockets.map(String) : [];
      if (!Array.isArray(skill.groupColours) || skill.groupColours.length === 0) skill.groupColours = gemSockets;
      if (skill.linkSize == null) skill.linkSize = gemSockets.length || null;
      if (skill.groupId == null && skill.itemKey) skill.groupId = String(skill.itemKey);
      if (!Array.isArray(skill.supports) || skill.supports.length === 0) {
        const q = (item) => {
          for (const prop of Array.isArray(item && item.properties) ? item.properties : []) {
            if (!/quality/i.test(String(prop && prop.name))) continue;
            const values = Array.isArray(prop.values) ? prop.values : [];
            const text = values.length ? String(values[0][0] ?? '') : '';
            const match = text.match(/(\d+)/);
            if (match) return Number(match[1]);
          }
          return null;
        };
        skill.supports = (Array.isArray(rawSkill.socketedItems) ? rawSkill.socketedItems : [])
          .filter((item) => item && item.id && item.support === true)
          .map((item) => ({
            name: item.name || item.typeLine || '',
            typeLine: item.typeLine || item.name || '',
            icon:
              (typeof item.icon === 'string' && item.icon) ||
              (typeof item.gemSkill === 'string' ? item.gemSkill : null),
            support: true,
            level: null,
            quality: q(item)
          }));
      }
    }
  }
  if (Array.isArray(summary.jewels)) {
    for (const jewel of summary.jewels) {
      if (!jewel.icon && jewel.itemKey && jewelIcons.has(String(jewel.itemKey))) jewel.icon = jewelIcons.get(String(jewel.itemKey));
    }
  }
  if (Array.isArray(items)) {
    for (const item of items) {
      if (item.icon || !item.itemKey) continue;
      const id = String(item.itemKey);
      item.icon = equipIcons.get(id) || jewelIcons.get(id) || skillIcons.get(id) || null;
    }
  }
  return summary;
}

export function readPoe2Snapshot(cfg, requested, { characterName } = {}) {
  const snapshotId = resolvePoe2SnapshotId(cfg, requested, { characterName });
  const dir = poe2SnapshotDir(cfg, snapshotId);
  const summary = readJson(path.join(dir, 'normalized', 'summary.json'));
  if (!summary) {
    throw new Error('PoE2 snapshot ' + snapshotId + ' has no normalized/summary.json (incomplete snapshot)');
  }
  const itemsFile = readJson(path.join(dir, 'normalized', 'items.json'));
  const items = itemsFile && Array.isArray(itemsFile.items) ? itemsFile.items : [];
  enrichIconsFromRaw(dir, summary, items);
  return {
    snapshotId,
    dir,
    summary,
    items,
    indexEntry: findIndexEntry(cfg, snapshotId),
    rawStatus: rawStatus(cfg, snapshotId)
  };
}

export function readPoe2History(cfg, name) {
  return readHistoryRows(cfg, name);
}

// ---------------------------------------------------------------------------
// history diff (equipment + tree jewels, keyed by item id)
// ---------------------------------------------------------------------------

function itemLocation(item) {
  if (!item) return null;
  if (item.locationKind === 'equipment') return { kind: 'equipment', slot: item.slot || null };
  if (item.locationKind === 'tree') return { kind: 'tree', socketId: item.socketId || null };
  return null;
}

function locationKey(location) {
  if (!location) return '';
  return location.kind === 'tree' ? 'tree:' + (location.socketId || '') : 'equipment:' + (location.slot || '');
}

function trackedItems(items) {
  const map = new Map();
  for (const item of items) {
    if (!item || !item.itemKey || !TRACKED_KINDS.has(item.locationKind)) continue;
    map.set(String(item.itemKey), item);
  }
  return map;
}

function itemEvent(kind, item, from, to, snapshotId, time) {
  return {
    snapshotId,
    time,
    event: kind,
    itemKey: String(item.itemKey),
    name: item.name || '',
    typeLine: item.typeLine || '',
    rarity: item.rarity || null,
    ilvl: item.ilvl == null ? null : item.ilvl,
    locationKind: item.locationKind,
    from,
    to
  };
}

function diffItems(previousItems, currentItems, snapshotId, time) {
  const before = trackedItems(previousItems);
  const after = trackedItems(currentItems);
  const appeared = [];
  const disappeared = [];
  const moved = [];
  for (const [itemKey, item] of after) {
    if (!before.has(itemKey)) appeared.push(itemEvent('appeared', item, null, itemLocation(item), snapshotId, time));
  }
  for (const [itemKey, item] of before) {
    if (!after.has(itemKey)) disappeared.push(itemEvent('disappeared', item, itemLocation(item), null, snapshotId, time));
  }
  for (const [itemKey, item] of after) {
    const previous = before.get(itemKey);
    if (!previous) continue;
    const from = itemLocation(previous);
    const to = itemLocation(item);
    if (locationKey(from) === locationKey(to)) continue;
    moved.push(itemEvent('moved', item, from, to, snapshotId, time));
  }
  return { appeared, disappeared, moved, all: [...appeared, ...disappeared, ...moved] };
}

function characterHistoryRow(summary, snapshotId, time, shareCodeMasked) {
  const character = summary.character || {};
  const counts = summary.counts || {};
  const equipmentKeys = {};
  for (const item of summary.equipment || []) {
    if (!item || !item.itemKey || !item.slot) continue;
    equipmentKeys[item.slot] = item.itemKey;
  }
  return {
    snapshotId,
    time,
    characterName: character.name || null,
    level: character.level == null ? null : character.level,
    className: character.className || null,
    league: character.league || null,
    accountName: (summary.account && summary.account.name) || null,
    equipmentKeys,
    skillCount: counts.skills == null ? null : counts.skills,
    treeJewelCount: counts.treeJewels == null ? null : counts.treeJewels,
    talentNodeCount: counts.talentNodes == null ? null : counts.talentNodes,
    weaponSet1Nodes: counts.weaponSet1Nodes == null ? null : counts.weaponSet1Nodes,
    weaponSet2Nodes: counts.weaponSet2Nodes == null ? null : counts.weaponSet2Nodes,
    divine: summary.wealth && summary.wealth.divine != null ? summary.wealth.divine : null,
    exalted: summary.wealth && summary.wealth.exalted != null ? summary.wealth.exalted : null,
    shareCodeMasked: shareCodeMasked || null
  };
}

// ---------------------------------------------------------------------------
// save
// ---------------------------------------------------------------------------

export function savePoe2Snapshot(cfg, bundle) {
  if (!bundle || typeof bundle !== 'object') {
    throw new Error('savePoe2Snapshot(cfg, bundle): bundle is required');
  }
  poe2Root(cfg); // fail fast when PoE2 storage is not configured

  const startedAt = bundle.startedAt || bundle.fetchedAt || new Date().toISOString();
  const { summary, items } = normalizePoe2(bundle);
  const characterName =
    bundle.characterName ||
    (summary.character && summary.character.name ? String(summary.character.name) : null);

  // Diff against the newest stored snapshot of the same character. Switching
  // alts must not create a fake "everything disappeared" event set.
  const previousSnapshotId = latestPoe2SnapshotId(cfg, { characterName }) || null;
  const previousItems = previousSnapshotId ? readPoe2Snapshot(cfg, previousSnapshotId).items : [];

  const snapshotId = newSnapshotId(cfg);
  const dir = poe2SnapshotDir(cfg, snapshotId);
  const rawDir = poe2RawDir(cfg, snapshotId);
  const normalizedDir = poe2NormalizedDir(cfg, snapshotId);
  fs.mkdirSync(rawDir, { recursive: true });
  fs.mkdirSync(normalizedDir, { recursive: true });

  // 1) raw API responses (object or already-stringified payload)
  const raw = bundle.raw && typeof bundle.raw === 'object' ? bundle.raw : {};
  for (const endpoint of RAW_ENDPOINTS) {
    if (!(endpoint in raw)) continue;
    const value = raw[endpoint];
    writeFileAtomic(
      path.join(rawDir, endpoint + '.json'),
      typeof value === 'string' ? value : JSON.stringify(value)
    );
  }

  // 2) normalized data
  summary.snapshotId = snapshotId;
  writeJsonAtomic(path.join(normalizedDir, 'summary.json'), summary);
  writeJsonAtomic(path.join(normalizedDir, 'items.json'), {
    schema: 1,
    game: 'poe2',
    snapshotId,
    generatedAt: summary.generatedAt,
    count: items.length,
    items
  });

  // 3) history + index + latest pointer
  const finishedAt = new Date().toISOString();
  const shareCodeMasked = maskShareCode(bundle.shareCodeReturned || bundle.shareCodeUsed);
  const events = diffItems(previousItems, items, snapshotId, finishedAt);
  appendJsonl(poe2HistoryPath(cfg, 'items'), events.all);
  appendJsonl(poe2HistoryPath(cfg, 'character'), [characterHistoryRow(summary, snapshotId, finishedAt, shareCodeMasked)]);
  appendPoe2IndexEntry(cfg, {
    snapshotId,
    startedAt,
    finishedAt,
    ok: true,
    characterName,
    accountName: (summary.account && summary.account.name) || (cfg.poe2 && cfg.poe2.accountName) || null,
    league: (summary.character && summary.character.league) || (cfg.poe2 && cfg.poe2.league) || null,
    errors: [],
    counts: summary.counts,
    wealth: summary.wealth || null,
    shareCodeMasked,
    fetchedAt: bundle.fetchedAt || null,
    previousSnapshotId
  });

  return {
    snapshotId,
    characterName,
    dir,
    counts: summary.counts,
    startedAt,
    finishedAt,
    shareCodeMasked,
    previousSnapshotId,
    events: {
      appeared: events.appeared.length,
      disappeared: events.disappeared.length,
      moved: events.moved.length,
      total: events.all.length
    }
  };
}
