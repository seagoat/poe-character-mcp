// Character dimension history: snapshot -> warehouse JSONL -> SQLite.
//
// The pipeline warehouse already imports snapshots/characters/items/events, but
// two things were never recorded: the socketed gems (skill groups) and the
// allocated passive nodes. Without them a timeline cannot explain a DPS/defence
// change, so this module extracts both from each snapshot's normalized data,
// appends two JSONL streams under data/warehouse, and lets tools/warehouse_db.py
// import them with the same incremental, per-snapshot-idempotent mechanism as the
// other tables (a snapshotId already present in a table is never re-imported).
//
// Read side: warehouse tables `skills` and `passives` (schema 3).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  dataDir,
  listSnapshots,
  readNormalizedItems,
  readRawJson,
  readSummary,
  snapshotDir
} from './paths.mjs';
import { computeWealthFromSnapshotDir } from './wealth.mjs';

const STREAMS = {
  skills: 'skills.jsonl',
  passives: 'passives.jsonl',
  wealth: 'wealth.jsonl'
};

export function historyWarehouseDir(cfg) {
  return path.join(dataDir(cfg), 'warehouse');
}

function pythonExe(cfg) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(cfg.pipelineRoot, 'config.json'), 'utf8'));
    const exe = raw && raw.warehouse && raw.warehouse.pythonExe;
    return typeof exe === 'string' && exe.trim() ? exe.trim() : 'python';
  } catch {
    return 'python';
  }
}

/** Snapshot ids already present in one of the JSONL streams. */
function readStreamIds(dir, table) {
  const file = path.join(dir, STREAMS[table]);
  const ids = new Set();
  if (!fs.existsSync(file)) return ids;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && row.snapshotId) ids.add(String(row.snapshotId));
    } catch {
      // tolerate a torn line at the tail; the DB import only consumes complete lines
    }
  }
  return ids;
}

function appendRows(dir, table, rows) {
  if (rows.length === 0) return 0;
  const file = path.join(dir, STREAMS[table]);
  const body = rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
  fs.appendFileSync(file, body, 'utf8');
  return rows.length;
}

function skillRows({ snapshotId, time, characterName, items }) {
  const rows = [];
  for (const item of items) {
    if (item.locationKind !== 'equipment') continue;
    for (const gem of item.gems || []) {
      if (gem.level == null) continue; // socketed abyss jewels carry no gem level
      rows.push({
        snapshotId,
        time,
        characterName,
        slot: item.slot || item.inventoryId || null,
        gemName: gem.name || gem.typeLine || gem.baseType || null,
        typeLine: gem.typeLine || gem.name || null,
        isSupport: gem.support ? 1 : 0,
        level: Number.isFinite(gem.level) ? gem.level : null,
        quality: Number.isFinite(gem.quality) ? gem.quality : null,
        corrupted: gem.corrupted ? 1 : 0
      });
    }
  }
  return rows;
}

async function passiveRows({ cfg, snapshotId, time, characterName }) {  let raw = null;
  try {
    raw = readRawJson(cfg, snapshotId, 'passives');
  } catch {
    return { rows: [], skipped: 'passives.json missing' };
  }
  const hashes = Array.isArray(raw && raw.hashes) ? raw.hashes.map(Number) : [];
  const masteries = (raw && raw.mastery_effects) || {};
  const names = new Map();
  try {
    const tree = await import('./tree.mjs');
    for (const node of await tree.resolveNodes(cfg, hashes)) {
      names.set(Number(node.id), node);
    }
  } catch {
    // names are optional: the node ids alone are enough to detect a change
  }
  const rows = hashes.map((nodeId) => {
    const node = names.get(nodeId);
    const masteryEffect = masteries[nodeId] ?? masteries[String(nodeId)] ?? null;
    let kind = 'normal';
    if (masteryEffect != null) kind = 'mastery';
    else if (node && node.isKeystone) kind = 'keystone';
    else if (node && node.isNotable) kind = 'notable';
    else if (node && node.isJewelSocket) kind = 'jewelSocket';
    return {
      snapshotId,
      time,
      characterName,
      nodeId,
      name: node && node.name ? node.name : null,
      kind,
      masteryEffect: masteryEffect == null ? null : Number(masteryEffect)
    };
  });
  return { rows, skipped: null };
}

/**
 * Currency holdings for one snapshot, straight from the raw stash so the CN
 * `lockedToAccount` flag survives (it separates tradable from account-bound orbs).
 * Snapshots captured with -NoStash have no holdings to record; they are skipped
 * instead of writing an inventory-only row that would look like a wealth crash.
 */
function wealthRows({ cfg, snapshotId, time, characterName }) {
  const dir = snapshotDir(cfg, snapshotId);
  const wealth = computeWealthFromSnapshotDir(dir, {
    snapshotId,
    generatedAt: time,
    characterName
  });
  if (!wealth || !wealth.stashTabCount) {
    return { rows: [], skipped: 'no stash tabs (noStash fetch)' };
  }
  const rows = [];
  const push = (map, bound) => {
    for (const [typeLine, quantity] of Object.entries(map || {})) {
      const qty = Number(quantity);
      if (!Number.isFinite(qty) || qty <= 0) continue;
      rows.push({ snapshotId, time, characterName, typeLine, quantity: qty, bound: bound ? 1 : 0 });
    }
  };
  push(wealth.allUnboundCurrency, false);
  push(wealth.allBoundCurrency, true);
  return { rows, skipped: null };
}

/** Run the Python importer so the appended JSONL lands in SQLite. */
export function runDbImport(cfg) {
  const script = path.join(cfg.pipelineRoot, 'tools', 'warehouse_db.py');
  if (!fs.existsSync(script)) {
    return Promise.resolve({ ok: false, error: 'warehouse_db.py not found: ' + script });
  }
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(pythonExe(cfg), ['-u', script, '--root', cfg.pipelineRoot], {
        cwd: cfg.pipelineRoot,
        windowsHide: true
      });
    } catch (error) {
      resolve({ ok: false, error: 'failed to start python: ' + error.message });
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => resolve({ ok: false, error: error.message }));
    child.on('close', (code) => {
      const lastLine = stdout.trim().split('\n').pop() || '';
      let parsed = null;
      try {
        parsed = JSON.parse(lastLine);
      } catch {
        parsed = null;
      }
      resolve({
        ok: code === 0 && Boolean(parsed && parsed.ok),
        exitCode: code,
        db: parsed,
        stderr: stderr.slice(-2000)
      });
    });
  });
}

/**
 * Extract skills + passives for every snapshot that does not have them yet.
 *
 * Idempotent: a snapshotId already present in a stream is skipped, so this can run
 * on every fetch. Snapshots whose raw data is compressed/unavailable are skipped.
 */
export async function ingestCharacterHistory(cfg, options = {}) {
  const dir = historyWarehouseDir(cfg);
  fs.mkdirSync(dir, { recursive: true });
  const doneSkills = readStreamIds(dir, 'skills');
  const donePassives = readStreamIds(dir, 'passives');
  const doneWealth = readStreamIds(dir, 'wealth');
  const only = Array.isArray(options.snapshots) && options.snapshots.length > 0
    ? new Set(options.snapshots.map(String))
    : null;

  const entries = listSnapshots(cfg)
    .filter((entry) => entry && entry.ok !== false)
    .filter((entry) => !only || only.has(String(entry.snapshotId)));

  const ingested = [];
  const skipped = [];
  for (const entry of entries) {
    const snapshotId = String(entry.snapshotId);
    const needSkills = !doneSkills.has(snapshotId);
    const needPassives = !donePassives.has(snapshotId);
    const needWealth = !doneWealth.has(snapshotId);
    if (!needSkills && !needPassives && !needWealth) continue;

    const summary = readSummary(cfg, snapshotId);
    if (!summary) {
      skipped.push({ snapshotId, reason: 'summary.json missing' });
      continue;
    }
    const time = summary.generatedAt || null;
    const characterName = (summary.character && summary.character.name) || null;
    let skillsWritten = 0;
    let passiveWritten = 0;
    let wealthWritten = 0;

    if (needSkills) {
      let items = [];
      try {
        const normalized = readNormalizedItems(cfg, snapshotId);
        items = Array.isArray(normalized)
          ? normalized
          : normalized && Array.isArray(normalized.items)
            ? normalized.items
            : [];
      } catch {
        items = [];
      }
      if (items.length === 0) {
        skipped.push({ snapshotId, reason: 'normalized items missing' });
      } else {
        skillsWritten = appendRows(
          dir,
          'skills',
          skillRows({ snapshotId, time, characterName, items })
        );
        doneSkills.add(snapshotId);
      }
    }
    if (needPassives) {
      const { rows, skipped: reason } = await passiveRows({ cfg, snapshotId, time, characterName });
      if (reason) skipped.push({ snapshotId, reason });
      else {
        passiveWritten = appendRows(dir, 'passives', rows);
        donePassives.add(snapshotId);
      }
    }
    if (needWealth) {
      const { rows, skipped: reason } = wealthRows({ cfg, snapshotId, time, characterName });
      if (reason) skipped.push({ snapshotId, reason });
      else {
        wealthWritten = appendRows(dir, 'wealth', rows);
        doneWealth.add(snapshotId);
      }
    }
    if (skillsWritten || passiveWritten || wealthWritten) {
      ingested.push({ snapshotId, characterName, skills: skillsWritten, passives: passiveWritten, wealth: wealthWritten });
    }
  }

  const db = options.importDb === false ? null : await runDbImport(cfg);
  return {
    ok: db ? db.ok : true,
    warehouseDir: dir,
    ingested,
    skipped,
    rows: {
      skills: ingested.reduce((sum, entry) => sum + entry.skills, 0),
      passives: ingested.reduce((sum, entry) => sum + entry.passives, 0),
      wealth: ingested.reduce((sum, entry) => sum + entry.wealth, 0)
    },
    db
  };
}
