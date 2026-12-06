// Read-only SQL access to the long-term warehouse database
// (<pipelineRoot>/data/warehouse/poe1cn.db, tables: snapshots, characters,
// items, events, prices). Uses the built-in node:sqlite module (Node >= 22.5).
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dataDir, statOrNull } from './paths.mjs';

const FORBIDDEN = /\b(insert|update|delete|drop|alter|create|attach|detach|pragma|vacuum|reindex|replace|begin|commit|rollback|savepoint|release)\b/i;

export function warehouseDir(cfg) {
  return path.join(dataDir(cfg), 'warehouse');
}

export function warehouseDbPath(cfg) {
  return path.join(warehouseDir(cfg), 'poe1cn.db');
}

export function warehouseSchema() {
  return {
    tables: {
      snapshots: ['snapshotId', 'time', 'ok', 'characterName', 'level', 'league', 'equipment', 'inventory', 'treeJewels', 'stashTabs', 'stashItems', 'passiveNodes', 'gold'],
      characters: ['snapshotId', 'time', 'characterName', 'level', 'className', 'league', 'gold', 'equipmentKeysJson'],
      items: ['snapshotId', 'time', 'itemKey', 'locationKind', 'slot', 'inventoryId', 'tabIndex', 'tabName', 'rarity', 'typeLine', 'name', 'ilvl', 'corrupted', 'links', 'stackSize', 'modsTextJson', 'x', 'y', 'w', 'h'],
      events: ['snapshotId', 'time', 'event', 'itemKey', 'typeLine', 'rarity', 'ilvl', 'fromJson', 'toJson', 'delta'],
      prices: ['time', 'league', 'itemKey', 'typeLine', 'source', 'amount', 'currency'],
      skills: ['snapshotId', 'time', 'characterName', 'slot', 'gemName', 'typeLine', 'isSupport', 'level', 'quality', 'corrupted'],
      passives: ['snapshotId', 'time', 'characterName', 'nodeId', 'name', 'kind', 'masteryEffect'],
      wealth: ['snapshotId', 'time', 'characterName', 'typeLine', 'quantity', 'bound']
    },
    notes: [
      'SELECT / WITH only; one statement; comments are rejected.',
      'items rows are one row per item per snapshot (~986 rows per full snapshot).',
      'items.x/y = top-left grid cell, items.w/h = footprint in cells (warehouse schema 2; NULL when the snapshot raw data was compressed/unavailable).',
      'stash items use the tab grid (12 columns normal, 24 quad); special tabs (currency/essence/...) use their layout coordinates.',
      'events is empty until an item appears/moves/disappears between snapshots.',
      'skills = socketed gems per snapshot (one row per gem: slot, gemName, level, quality, isSupport).',
      'passives = allocated passive nodes per snapshot (nodeId, name, kind = normal/notable/keystone/jewelSocket/mastery, masteryEffect).',
      'Both skills and passives are filled by the history_ingest action tool (schema 3); older snapshots stay empty until ingested.',
      'wealth = per-snapshot currency holdings (one row per typeLine + binding state); snapshots captured with -NoStash are skipped, so a wealth curve never shows a fake drop.',
      'prices is reserved for future valuation features.'
    ]
  };
}

export function validateReadOnlySql(sql) {
  const text = String(sql == null ? '' : sql).trim();
  if (!text) throw new Error('sql is required');
  if (text.length > 20000) throw new Error('sql is too long');
  if (/;\s*\S/.test(text)) throw new Error('Only a single statement is allowed');
  const body = text.replace(/;+\s*$/, '').trim();
  if (!/^(select|with)\b/i.test(body)) throw new Error('Only SELECT / WITH queries are allowed');
  if (body.includes('--') || body.includes('/*')) throw new Error('SQL comments are not allowed');
  if (FORBIDDEN.test(body)) throw new Error('Only read-only SELECT queries are allowed');
  return body;
}

export function queryWarehouse(cfg, { sql, limit }) {
  const body = validateReadOnlySql(sql);
  const maxRows = Math.max(1, Math.min(cfg.maxRows, Number(limit) || 200));
  const dbPath = warehouseDbPath(cfg);
  if (!fs.existsSync(dbPath)) {
    throw new Error('Warehouse database not found: ' + dbPath + '. Run the pipeline fetch or `warehouse -RebuildDb` first.');
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const stmt = db.prepare(body);
    const rows = stmt.all();
    let columns = rows.length > 0 ? Object.keys(rows[0]) : [];
    if (columns.length === 0) {
      try {
        const cols = stmt.columns();
        columns = cols.map((c) => c.name || c.column);
      } catch {
        columns = [];
      }
    }
    return {
      columns,
      rows: rows.slice(0, maxRows),
      returned: Math.min(rows.length, maxRows),
      total: rows.length,
      truncated: rows.length > maxRows,
      maxRows
    };
  } finally {
    db.close();
  }
}

export function warehouseStatus(cfg) {
  const dir = warehouseDir(cfg);
  const dbPath = warehouseDbPath(cfg);
  const dbStat = statOrNull(dbPath);
  const out = {
    dir,
    dbPath,
    dbBytes: dbStat ? dbStat.size : 0,
    items: 0,
    events: 0,
    characters: 0,
    snapshots: 0,
    prices: 0,
    skills: 0,
    passives: 0,
    wealth: 0,
    lastUpdate: null,
    ok: Boolean(dbStat)
  };
  if (!dbStat) return out;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    for (const table of ['items', 'events', 'characters', 'snapshots', 'prices', 'skills', 'passives', 'wealth']) {
      try {
        const row = db.prepare('SELECT COUNT(*) AS n FROM ' + table).get();
        out[table] = row && typeof row.n === 'number' ? row.n : Number(row && row.n) || 0;
      } catch {
        // table missing: keep 0
      }
    }
    try {
      const row = db.prepare('SELECT MAX(time) AS t FROM items').get();
      out.lastUpdate = row ? row.t || null : null;
    } catch {
      out.lastUpdate = null;
    }
  } finally {
    db.close();
  }
  return out;
}
