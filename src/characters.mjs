// Account character inventory for both games.
//
// This is a read-only view over local snapshots + config: it never touches the
// network, so it is safe to call from any session. PoE1 characters come from the
// account-wide raw/characters.json saved by a fetch (or the per-character index
// channels when raw data is compressed); PoE2 characters come from the
// configured share-code dictionary.
import path from 'node:path';
import {
  exists,
  latestByCharacter,
  latestSnapshotId,
  listSnapshots,
  readManifest,
  readRawJson,
  readSummary,
  snapshotDir
} from './paths.mjs';

function safeCall(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function latestSnapshotForCharacter(cfg, characterName, index) {
  const mapped = (index.latestByCharacter || {})[characterName];
  if (mapped && exists(snapshotDir(cfg, mapped))) return mapped;
  for (const entry of listSnapshots(cfg)) {
    if (!entry || entry.ok === false || !entry.snapshotId) continue;
    if (entry.characterName && String(entry.characterName) === String(characterName)) return entry.snapshotId;
  }
  return null;
}

function latestSnapshotMeta(cfg) {
  const latest = latestSnapshotId(cfg);
  if (!latest) return { latestSnapshotId: null, accountName: null };
  const summary = safeCall(() => readSummary(cfg, latest), null);
  const manifest = safeCall(() => readManifest(cfg, latest), null);
  return {
    latestSnapshotId: latest,
    accountName:
      (summary && summary.accountName) ||
      (manifest && manifest.accountName) ||
      null
  };
}

/**
 * PoE1 account characters. Snapshot data is account-wide, so the newest
 * snapshot's raw/characters.json lists every character on the account even when
 * only one of them has been captured. Characters that only exist in the index
 * channels are still returned (hasSnapshot=true).
 */
export function listPoe1Characters(cfg) {
  const index = listSnapshots(cfg).length ? { latestByCharacter: latestByCharacter(cfg), snapshots: listSnapshots(cfg) } : { latestByCharacter: {}, snapshots: [] };
  const meta = latestSnapshotMeta(cfg);
  let rawCharacters = [];
  let source = 'index';
  if (meta.latestSnapshotId) {
    try {
      const raw = readRawJson(cfg, meta.latestSnapshotId, 'characters');
      const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.items) ? raw.items : [];
      if (list.length) {
        rawCharacters = list;
        source = 'raw/characters.json';
      }
    } catch {
      // raw may be compressed/absent; fall back to the index channels
    }
  }
  const byName = new Map();
  for (const character of rawCharacters) {
    if (!character || !character.name) continue;
    const name = String(character.name);
    const snapId = latestSnapshotForCharacter(cfg, name, index);
    const snapSummary = snapId ? safeCall(() => readSummary(cfg, snapId), null) : null;
    const snapManifest = snapId ? safeCall(() => readManifest(cfg, snapId), null) : null;
    byName.set(name, {
      name,
      level: snapSummary?.character?.level ?? (character.level == null ? null : Number(character.level)),
      class: snapSummary?.character?.className || snapSummary?.character?.class || character.class || null,
      league: snapSummary?.character?.league || character.league || null,
      accountName: snapSummary?.accountName || snapManifest?.accountName || meta.accountName || null,
      lastLoginTime: character.last_login_time == null ? null : Number(character.last_login_time),
      latestSnapshotId: snapId,
      hasSnapshot: Boolean(snapId)
    });
  }
  for (const entry of listSnapshots(cfg)) {
    const name = entry && entry.characterName ? String(entry.characterName) : null;
    if (!name || byName.has(name)) continue;
    const snapId = latestSnapshotForCharacter(cfg, name, index);
    const snapSummary = snapId ? safeCall(() => readSummary(cfg, snapId), null) : null;
    const snapManifest = snapId ? safeCall(() => readManifest(cfg, snapId), null) : null;
    byName.set(name, {
      name,
      level: snapSummary?.character?.level ?? null,
      class: snapSummary?.character?.className || snapSummary?.character?.class || null,
      league: snapSummary?.character?.league || entry.league || null,
      accountName: snapSummary?.accountName || snapManifest?.accountName || entry.accountName || null,
      lastLoginTime: null,
      latestSnapshotId: snapId,
      hasSnapshot: Boolean(snapId)
    });
  }
  const characters = [...byName.values()].sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return {
    game: 'poe1',
    accountName: meta.accountName,
    characters,
    count: characters.length,
    latestSnapshotId: meta.latestSnapshotId,
    latestByCharacter: index.latestByCharacter || {},
    source
  };
}

/**
 * PoE2 configured share-code roles. Each dictionary entry is one character
 * channel; latestSnapshotId comes from the PoE2 index and is null until that
 * role has been fetched at least once.
 */
export async function listPoe2Characters(cfg) {
  const source = await import('./poe2/source.mjs');
  const store = await import('./poe2/store.mjs');
  const targets = source.listShareTargets(cfg);
  const index = store.readPoe2Index(cfg);
  const latestByChar = index.latestByCharacter || {};
  const characters = [];
  for (const target of targets) {
    const name = target.characterName || null;
    const snapshotId = name ? latestByChar[name] || null : null;
    let summary = null;
    if (snapshotId) {
      summary = safeCall(() => store.readPoe2Snapshot(cfg, snapshotId).summary, null);
    }
    characters.push({
      name,
      level: summary && summary.character ? summary.character.level : null,
      class: summary && summary.character ? summary.character.className : null,
      league: (summary && summary.character && summary.character.league) || target.league || null,
      accountName: target.accountName || null,
      latestSnapshotId: snapshotId,
      hasSnapshot: Boolean(snapshotId),
      primary: Boolean(target.primary),
      shareCodeMasked: target.shareCodeMasked
    });
  }
  return {
    game: 'poe2',
    accountName: (cfg.poe2 && cfg.poe2.accountName) || null,
    characters,
    count: characters.length,
    latestSnapshotId: store.latestPoe2SnapshotId(cfg),
    latestByCharacter: latestByChar,
    source: 'config.poe2.shareCodes'
  };
}

export async function listCharacters(cfg, { game = 'poe1' } = {}) {
  return game === 'poe2' ? listPoe2Characters(cfg) : listPoe1Characters(cfg);
}
