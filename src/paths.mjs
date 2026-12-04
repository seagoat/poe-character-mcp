// Read-only access to the PoE1 CN pipeline data tree
// (<pipelineRoot>/data/{snapshots,index.json,latest.txt,history,translate,warehouse,...}).
// Every JSON read is cached by file mtime+size so repeated tool calls stay fast.
import fs from 'node:fs';
import path from 'node:path';

const jsonCache = new Map();

export function readJson(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  const hit = jsonCache.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.value;
  let value = null;
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    value = null;
  }
  jsonCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, value });
  return value;
}

export function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

export function exists(file) {
  try {
    fs.accessSync(file);
    return true;
  } catch {
    return false;
  }
}

export function statOrNull(file) {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

export function dataDir(cfg) {
  return path.join(cfg.pipelineRoot, 'data');
}

export function indexPath(cfg) {
  return path.join(dataDir(cfg), 'index.json');
}

export function readIndex(cfg) {
  const index = readJson(indexPath(cfg));
  if (!index || !Array.isArray(index.snapshots)) return { schema: 0, snapshots: [] };
  return index;
}

export function listSnapshots(cfg) {
  return [...readIndex(cfg).snapshots].sort((a, b) =>
    String(b.snapshotId || '').localeCompare(String(a.snapshotId || ''))
  );
}

export function latestSnapshotId(cfg) {
  const file = path.join(dataDir(cfg), 'latest.txt');
  const text = readText(file);
  if (text && text.trim()) return text.trim();
  const ok = listSnapshots(cfg).filter((entry) => entry.ok !== false);
  return ok.length > 0 ? ok[0].snapshotId : null;
}

export function resolveSnapshotId(cfg, requested) {
  const wanted = requested == null || requested === '' ? 'latest' : String(requested);
  if (wanted === 'latest') {
    const id = latestSnapshotId(cfg);
    if (!id) throw new Error('No snapshots found. Run the pipeline fetch first (tool fetch_snapshot).');
    return id;
  }
  const dir = snapshotDir(cfg, wanted);
  if (!exists(dir)) {
    const ids = listSnapshots(cfg).slice(0, 10).map((entry) => entry.snapshotId);
    throw new Error('Unknown snapshot "' + wanted + '". Known snapshots: ' + ids.join(', '));
  }
  return wanted;
}

export function snapshotDir(cfg, snapshotId) {
  return path.join(dataDir(cfg), 'snapshots', snapshotId);
}

export function snapshotRawDir(cfg, snapshotId) {
  return path.join(snapshotDir(cfg, snapshotId), 'raw');
}

export function readSummary(cfg, snapshotId) {
  return readJson(path.join(snapshotDir(cfg, snapshotId), 'normalized', 'summary.json'));
}

export function readNormalizedItems(cfg, snapshotId) {
  return readJson(path.join(snapshotDir(cfg, snapshotId), 'normalized', 'items.json'));
}

export function readManifest(cfg, snapshotId) {
  return readJson(path.join(snapshotRawDir(cfg, snapshotId), 'manifest.json'));
}

export function rawDataStatus(cfg, snapshotId) {
  const rawDir = snapshotRawDir(cfg, snapshotId);
  const zip = path.join(snapshotDir(cfg, snapshotId), 'raw.zip');
  if (exists(rawDir)) return { available: true, compressed: false, path: rawDir };
  if (exists(zip)) return { available: false, compressed: true, path: zip };
  return { available: false, compressed: false, path: null };
}

export function readRawJson(cfg, snapshotId, name) {
  const status = rawDataStatus(cfg, snapshotId);
  if (!status.available) {
    throw new Error(
      'Raw data for snapshot ' + snapshotId + ' is ' +
      (status.compressed ? 'compressed into raw.zip (not read by this server)' : 'missing') +
      '; normalized data is still available via other tools.'
    );
  }
  const value = readJson(path.join(status.path, name + '.json'));
  if (value == null) throw new Error('Raw file not found: ' + name + '.json in snapshot ' + snapshotId);
  return value;
}

export function readHistoryRows(cfg, name) {
  const file = path.join(dataDir(cfg), 'history', name + '.jsonl');
  const text = readText(file);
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

function decodeJwtPayload(token) {
  try {
    const parts = String(token).split('.');
    if (parts.length < 2) return null;
    let payload = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    while (payload.length % 4) payload += '=';
    return JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

export function sessionStatus(cfg) {
  const text = readText(path.join(cfg.pipelineRoot, 'session.txt')) || '';
  const poesessid = /POESESSID=([^;\s]+)/i.exec(text);
  const poetoken = /POETOKEN=([^;\s]+)/i.exec(text);
  let hoursLeft = null;
  let expiresAt = null;
  if (poetoken) {
    const payload = decodeJwtPayload(poetoken[1]);
    if (payload && payload.exp) {
      expiresAt = new Date(payload.exp * 1000).toISOString();
      hoursLeft = Math.round(((payload.exp * 1000) - Date.now()) / 36000) / 100;
    }
  }
  return {
    placeholder_never_returned: undefined,
    hasPoesessid: Boolean(poesessid),
    hasPoetoken: Boolean(poetoken),
    expiresAt,
    hoursLeft,
    note: 'Only POESESSID is required by the pipeline; the value is never returned by this server.'
  };
}

export function translateStatus(cfg) {
  const base = path.join(dataDir(cfg), 'translate');
  const meta = readJson(path.join(base, 'catalog', 'catalog-meta.json'));
  const cacheMeta = readJson(path.join(base, 'cache', 'table-meta.json'));
  const cacheDir = path.join(base, 'cache');
  const cacheFiles = {};
  let cacheBytes = 0;
  try {
    for (const name of fs.readdirSync(cacheDir)) {
      const st = statOrNull(path.join(cacheDir, name));
      if (!st) continue;
      cacheFiles[name] = st.size;
      cacheBytes += st.size;
    }
  } catch {
    // no cache yet
  }
  const unknownFile = path.join(base, 'unknown.jsonl');
  const unknownText = readText(unknownFile) || '';
  const unknownCount = unknownText.split(/\r?\n/).filter((line) => line.trim()).length;
  const files = meta && meta.files ? meta.files : {};
  const syncedAtList = Object.values(files).map((f) => f && f.fetchedAt).filter(Boolean).sort();
  return {
    installed: Object.keys(cacheFiles).length > 0,
    syncedAt: syncedAtList.length ? syncedAtList[syncedAtList.length - 1] : null,
    catalogFiles: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v && v.entries])),
    csvDir: cfg.translationCsvDir,
    cacheFiles,
    cacheBytes,
    tableMetaPresent: Boolean(cacheMeta),
    unknownCount
  };
}

export function reportInfo(cfg) {
  const dir = path.join(cfg.pipelineRoot, 'reports');
  const latest = path.join(dir, 'latest.html');
  const latestStat = statOrNull(latest);
  let newest = null;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!/^report-.*\.html$/i.test(name)) continue;
      const file = path.join(dir, name);
      const st = statOrNull(file);
      if (st && (!newest || st.mtimeMs > newest.mtimeMs)) newest = { name, file, size: st.size, mtimeMs: st.mtimeMs };
    }
  } catch {
    // no reports yet
  }
  return {
    latestPath: latestStat ? latest : null,
    latestBytes: latestStat ? latestStat.size : null,
    latestMtime: latestStat ? new Date(latestStat.mtimeMs).toISOString() : null,
    newest
  };
}

export function pobInfo(cfg) {
  const dir = path.join(cfg.pipelineRoot, 'pob');
  const files = [];
  let newest = null;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!/\.xml$/i.test(name)) continue;
      const file = path.join(dir, name);
      const st = statOrNull(file);
      if (!st) continue;
      const entry = { name, file, size: st.size, mtimeMs: st.mtimeMs };
      files.push(entry);
      if (!newest || entry.mtimeMs > newest.mtimeMs) newest = entry;
    }
  } catch {
    // no exports yet
  }
  return { dir, files, newest };
}
