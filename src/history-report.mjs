// Snapshot history reports over the long-term warehouse.
//
// The warehouse already stores one row per snapshot (snapshots), per equipped item
// (items, locationKind='equipment'), per socketed gem (skills), per allocated node
// (passives) and per currency holding (wealth). This module turns that into the two
// shapes a chat needs: a timeline with deltas, and a point-in-time diff. It is pure
// local SQL — no network, no PoB, so it answers "what changed" instantly.
import { queryWarehouse } from './warehouse.mjs';
import { latestByCharacter } from './paths.mjs';
import {
  listPoe2Snapshots,
  readPoe2History,
  readPoe2Snapshot
} from './poe2/store.mjs';

const MAX_ROWS = 500;

function rows(cfg, sql, params, limit = MAX_ROWS) {
  // queryWarehouse only accepts literal SQL, so inline the (already validated)
  // character name and snapshot ids. They are slugs from our own DB, but escape
  // single quotes anyway.
  const q = (value) => "'" + String(value).replace(/'/g, "''") + "'";
  const withParams = String(sql).replace(/\?/g, () => q(params.shift()));
  return queryWarehouse(cfg, { sql: withParams, limit }).rows;
}

function defaultCharacter(cfg) {
  const latest = latestByCharacter(cfg) || {};
  const names = Object.keys(latest);
  if (names.length === 1) return names[0];
  // Fall back to whoever has the newest snapshot row.
  const found = queryWarehouse(cfg, {
    sql: 'SELECT characterName FROM snapshots ORDER BY snapshotId DESC LIMIT 1',
    limit: 1
  }).rows;
  return found[0]?.characterName ?? names[0] ?? null;
}

function resolveCharacter(cfg, characterName) {
  const name = characterName && String(characterName).trim() ? String(characterName).trim() : defaultCharacter(cfg);
  if (!name) throw new Error('无法确定角色：请传 characterName');
  return name;
}

function parseKeys(text) {
  try {
    const parsed = JSON.parse(text ?? '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function fmt(value) {
  return value == null ? '?' : Number(value).toLocaleString('en-US');
}

/** Snapshot list for one character, newest first (warehouse rows only). */
export function characterTimeline(cfg, { characterName, limit = 10 } = {}) {
  const name = resolveCharacter(cfg, characterName);
  const max = Math.max(2, Math.min(60, Number(limit) || 10));
  const snapshots = queryWarehouse(cfg, {
    sql:
      'SELECT s.snapshotId, s.time, s.level, s.league, s.passiveNodes, s.gold, c.equipmentKeysJson ' +
      'FROM snapshots s LEFT JOIN characters c ON c.snapshotId = s.snapshotId ' +
      `WHERE s.characterName = '${name.replace(/'/g, "''")}' ORDER BY s.snapshotId DESC LIMIT ${max}`,
    limit: max
  }).rows;
  if (snapshots.length === 0) {
    return { ok: false, characterName: name, snapshots: [], error: '仓库里没有这个角色的快照（先跑 history_ingest / 抓取）' };
  }

  const ids = snapshots.map((row) => row.snapshotId);
  const idList = ids.map((id) => `'${id.replace(/'/g, "''")}'`).join(',');
  const gems = new Map(
    queryWarehouse(cfg, {
      sql: `SELECT snapshotId, COUNT(*) AS n FROM skills WHERE snapshotId IN (${idList}) GROUP BY snapshotId`,
      limit: MAX_ROWS
    }).rows.map((row) => [row.snapshotId, row.n])
  );
  // Cached PoB samples (schema 5): present only for snapshots a host has actually
  // calculated. Missing samples stay null — a curve must not invent zeros.
  const metrics = new Map(
    queryWarehouse(cfg, {
      sql:
        'SELECT snapshotId, dps, dpsSource, ehp, life, energyShield, physMaxHit, fireRes, coldRes, lightRes, ' +
        `chaosRes, pobVersion, source FROM metrics WHERE snapshotId IN (${idList})`,
      limit: MAX_ROWS
    }).rows.map((row) => [row.snapshotId, row])
  );
  const divine = new Map();
  const chaos = new Map();
  const wealthRows = queryWarehouse(cfg, {
    sql:
      `SELECT snapshotId, typeLine, SUM(quantity) AS q FROM wealth WHERE bound = 0 AND snapshotId IN (${idList}) ` +
      "AND typeLine IN ('神圣石','混沌石') GROUP BY snapshotId, typeLine",
    limit: MAX_ROWS
  }).rows;
  for (const row of wealthRows) {
    const bucket = row.typeLine === '神圣石' ? divine : chaos;
    bucket.set(row.snapshotId, Number(row.q) || 0);
  }

  const enriched = snapshots.map((row) => ({
    snapshotId: row.snapshotId,
    time: row.time,
    level: row.level,
    league: row.league,
    passiveNodes: row.passiveNodes,
    gold: row.gold,
    gems: gems.get(row.snapshotId) ?? 0,
    divine: divine.has(row.snapshotId) ? divine.get(row.snapshotId) : null,
    chaos: chaos.has(row.snapshotId) ? chaos.get(row.snapshotId) : null,
    metrics: metrics.get(row.snapshotId) ?? null,
    gearKeys: parseKeys(row.equipmentKeysJson)
  }));

  // Oldest → newest for delta computation, then present newest first.
  const ascending = [...enriched].reverse();
  for (let i = 1; i < ascending.length; i += 1) {
    const prev = ascending[i - 1];
    const now = ascending[i];
    const changedSlots = [];
    for (const slot of new Set([...Object.keys(prev.gearKeys), ...Object.keys(now.gearKeys)])) {
      if (prev.gearKeys[slot] !== now.gearKeys[slot]) changedSlots.push(slot);
    }
    now.delta = {
      level: now.level != null && prev.level != null ? now.level - prev.level : null,
      nodes: now.passiveNodes != null && prev.passiveNodes != null ? now.passiveNodes - prev.passiveNodes : null,
      gems: now.gems - prev.gems,
      divine: now.divine != null && prev.divine != null ? now.divine - prev.divine : null,
      chaos: now.chaos != null && prev.chaos != null ? now.chaos - prev.chaos : null,
      gearSlots: changedSlots
    };
  }

  const lines = [`角色 ${name} 的快照时间线（新→旧，共 ${enriched.length} 个）：`];
  for (const row of enriched) {
    const delta = row.delta;
    const bits = [];
    if (delta) {
      if (delta.gearSlots.length) bits.push(`装备换 ${delta.gearSlots.join('/')}`);
      if (delta.nodes) bits.push(`天赋 ${delta.nodes > 0 ? '+' : ''}${delta.nodes}`);
      if (delta.gems) bits.push(`宝石 ${delta.gems > 0 ? '+' : ''}${delta.gems}`);
      if (delta.divine) bits.push(`D ${delta.divine > 0 ? '+' : ''}${delta.divine}`);
      if (delta.chaos) bits.push(`C ${delta.chaos > 0 ? '+' : ''}${delta.chaos}`);
      if (delta.level) bits.push(`等级 ${delta.level > 0 ? '+' : ''}${delta.level}`);
      if (delta.divine) bits.push(`神圣 ${delta.divine > 0 ? '+' : ''}${delta.divine}D`);
      if (delta.exalted) bits.push(`崇高 ${delta.exalted > 0 ? '+' : ''}${delta.exalted}`);
    }
    lines.push(
      `- ${row.snapshotId} ${row.time ?? ''} Lv${row.level ?? '?'} · 天赋 ${row.passiveNodes ?? '?'} · 宝石 ${row.gems}` +
        (row.divine == null ? '' : ` · 非绑定 ${fmt(row.divine)}D/${fmt(row.chaos)}C`) +
        (row.metrics && row.metrics.dps != null
          ? ` · DPS ${fmt(row.metrics.dps)} / EHP ${fmt(row.metrics.ehp)}`
          : '') +
        (bits.length ? `  ← 变化：${bits.join('，')}` : '  ← 无变化')
    );
  }
  return { ok: true, characterName: name, count: enriched.length, snapshots: enriched, text: lines.join('\n') };
}

function snapshotPair(cfg, name, from, to) {
  const q = (value) => `'${String(value).replace(/'/g, "''")}'`;
  const resolve = (requested, offset) => {
    if (requested && requested !== 'latest') return requested;
    const rowsFound = queryWarehouse(cfg, {
      sql:
        'SELECT s.snapshotId FROM snapshots s LEFT JOIN characters c ON c.snapshotId = s.snapshotId ' +
        `WHERE c.characterName = ${q(name)} ORDER BY s.snapshotId DESC LIMIT ${offset}`,
      limit: offset
    }).rows;
    return rowsFound[offset - 1]?.snapshotId ?? null;
  };
  const toId = resolve(to, 1);
  const fromId = resolve(from, 2);
  if (!fromId || !toId) throw new Error('快照不足两个，无法对比');
  return { fromId, toId };
}

function equipmentBySlot(cfg, snapshotId) {
  const found = queryWarehouse(cfg, {
    sql:
      'SELECT slot, itemKey, typeLine, name, rarity, ilvl, links FROM items ' +
      `WHERE snapshotId = '${String(snapshotId).replace(/'/g, "''")}' AND locationKind = 'equipment'`,
    limit: MAX_ROWS
  }).rows;
  const out = new Map();
  for (const row of found) {
    if (row.slot) out.set(row.slot, row);
  }
  return out;
}

function passivesOf(cfg, snapshotId) {
  const found = queryWarehouse(cfg, {
    sql:
      'SELECT nodeId, name, kind, masteryEffect FROM passives ' +
      `WHERE snapshotId = '${String(snapshotId).replace(/'/g, "''")}'`,
    limit: MAX_ROWS
  }).rows;
  return new Map(found.map((row) => [Number(row.nodeId), row]));
}

function skillsOf(cfg, snapshotId) {
  const found = queryWarehouse(cfg, {
    sql:
      'SELECT slot, gemName, typeLine, isSupport, level, quality, corrupted FROM skills ' +
      `WHERE snapshotId = '${String(snapshotId).replace(/'/g, "''")}'`,
    limit: MAX_ROWS
  }).rows;
  const out = new Map();
  for (const row of found) {
    out.set(`${row.slot}|${row.gemName}`, row);
  }
  return out;
}

function wealthOf(cfg, snapshotId) {
  const found = queryWarehouse(cfg, {
    sql:
      'SELECT typeLine, bound, SUM(quantity) AS q FROM wealth ' +
      `WHERE snapshotId = '${String(snapshotId).replace(/'/g, "''")}' GROUP BY typeLine, bound`,
    limit: MAX_ROWS
  }).rows;
  const out = new Map();
  for (const row of found) out.set(`${row.typeLine}|${row.bound}`, Number(row.q) || 0);
  return out;
}

/** Point-in-time diff between two snapshots (default: latest vs previous). */
export function characterDiff(cfg, { characterName, from, to } = {}) {
  const name = resolveCharacter(cfg, characterName);
  const { fromId, toId } = snapshotPair(cfg, name, from, to);
  const sections = [];
  const result = {
    ok: true,
    characterName: name,
    from: fromId,
    to: toId,
    gear: [],
    passives: { added: [], removed: [], masteryChanged: [] },
    skills: { added: [], removed: [], changed: [] },
    wealth: []
  };

  // ── equipment ────────────────────────────────────────────────────────────────
  const gearBefore = equipmentBySlot(cfg, fromId);
  const gearAfter = equipmentBySlot(cfg, toId);
  const rawGear = [];
  for (const slot of new Set([...gearBefore.keys(), ...gearAfter.keys()])) {
    const before = gearBefore.get(slot) ?? null;
    const after = gearAfter.get(slot) ?? null;
    if ((before?.itemKey ?? '') === (after?.itemKey ?? '')) continue;
    rawGear.push({
      slot,
      itemKeyFrom: before?.itemKey ?? null,
      itemKeyTo: after?.itemKey ?? null,
      from: before ? { name: before.name || before.typeLine, typeLine: before.typeLine, ilvl: before.ilvl, links: before.links } : null,
      to: after ? { name: after.name || after.typeLine, typeLine: after.typeLine, ilvl: after.ilvl, links: after.links } : null
    });
  }
  // Two slots whose items simply swapped places are one change, not two.
  const consumed = new Set();
  for (let i = 0; i < rawGear.length; i += 1) {
    if (consumed.has(i)) continue;
    const a = rawGear[i];
    let paired = false;
    for (let j = i + 1; j < rawGear.length; j += 1) {
      if (consumed.has(j)) continue;
      const b = rawGear[j];
      if (a.itemKeyFrom && a.itemKeyTo && b.itemKeyFrom === a.itemKeyTo && b.itemKeyTo === a.itemKeyFrom) {
        result.gear.push({
          slots: [a.slot, b.slot],
          swap: true,
          from: a.from,
          to: a.to
        });
        consumed.add(j);
        paired = true;
        break;
      }
    }
    if (!paired) {
      result.gear.push({
        slot: a.slot,
        from: a.from,
        to: a.to
      });
    }
  }

  // ── passives ─────────────────────────────────────────────────────────────────
  const passivesBefore = passivesOf(cfg, fromId);
  const passivesAfter = passivesOf(cfg, toId);
  for (const [nodeId, node] of passivesAfter) {
    if (!passivesBefore.has(nodeId)) result.passives.added.push({ nodeId, name: node.name, kind: node.kind });
    else if (Number(passivesBefore.get(nodeId).masteryEffect) !== Number(node.masteryEffect)) {
      result.passives.masteryChanged.push({
        nodeId,
        name: node.name,
        from: passivesBefore.get(nodeId).masteryEffect,
        to: node.masteryEffect
      });
    }
  }
  for (const [nodeId, node] of passivesBefore) {
    if (!passivesAfter.has(nodeId)) result.passives.removed.push({ nodeId, name: node.name, kind: node.kind });
  }

  // ── skills ───────────────────────────────────────────────────────────────────
  const skillsBefore = skillsOf(cfg, fromId);
  const skillsAfter = skillsOf(cfg, toId);
  for (const [key, gem] of skillsAfter) {
    const before = skillsBefore.get(key);
    if (!before) result.skills.added.push({ slot: gem.slot, gem: gem.gemName, level: gem.level, quality: gem.quality });
    else if (Number(before.level) !== Number(gem.level) || Number(before.quality) !== Number(gem.quality)) {
      result.skills.changed.push({
        slot: gem.slot,
        gem: gem.gemName,
        from: { level: before.level, quality: before.quality },
        to: { level: gem.level, quality: gem.quality }
      });
    }
  }
  for (const [key, gem] of skillsBefore) {
    if (!skillsAfter.has(key)) result.skills.removed.push({ slot: gem.slot, gem: gem.gemName });
  }

  // ── wealth ───────────────────────────────────────────────────────────────────
  const wealthBefore = wealthOf(cfg, fromId);
  const wealthAfter = wealthOf(cfg, toId);
  // A snapshot captured with -NoStash has no currency rows at all; comparing it
  // would report every currency as "0 → N", which reads like a fake windfall.
  result.wealthComparable = wealthBefore.size > 0 && wealthAfter.size > 0;
  if (result.wealthComparable) {
    const wealthKeys = new Set([...wealthBefore.keys(), ...wealthAfter.keys()]);
    for (const key of wealthKeys) {
      const [typeLine, bound] = key.split('|');
      const before = wealthBefore.get(key) ?? 0;
      const after = wealthAfter.get(key) ?? 0;
      if (before === after) continue;
      result.wealth.push({ typeLine, bound: Number(bound) === 1, from: before, to: after, delta: after - before });
    }
    result.wealth.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
    result.wealth = result.wealth.slice(0, 20);
  }

  // ── human-readable summary ───────────────────────────────────────────────────
  sections.push(`${name}：${fromId} → ${toId}`);
  if (result.gear.length === 0) sections.push('装备：无变化');
  else {
    sections.push(`装备（${result.gear.length} 处变化）：`);
    for (const item of result.gear) {
      const describe = (entry) => (entry ? `${entry.name ?? entry.typeLine}` : '（空）');
      if (item.swap) {
        sections.push(`- ${item.slots.join(' ↔ ')} 互换：${describe(item.from)} ↔ ${describe(item.to)}`);
      } else {
        sections.push(`- ${item.slot}：${describe(item.from)} → ${describe(item.to)}`);
      }
    }
  }
  if (!result.passives.added.length && !result.passives.removed.length && !result.passives.masteryChanged.length) {
    sections.push('天赋：无变化');
  } else {
    const add = result.passives.added.map((node) => node.name ?? node.nodeId).join('、');
    const remove = result.passives.removed.map((node) => node.name ?? node.nodeId).join('、');
    const mastery = result.passives.masteryChanged.map((node) => node.name ?? node.nodeId).join('、');
    sections.push(`天赋：点入 ${add || '无'}；退出 ${remove || '无'}${mastery ? `；专精改动 ${mastery}` : ''}`);
  }
  if (!result.skills.added.length && !result.skills.removed.length && !result.skills.changed.length) {
    sections.push('宝石：无变化');
  } else {
    for (const gem of result.skills.added) sections.push(`宝石新增：${gem.slot} ${gem.gem} Lv${gem.level ?? '?'}/Q${gem.quality ?? '?'}`);
    for (const gem of result.skills.removed) sections.push(`宝石移除：${gem.slot} ${gem.gem}`);
    for (const gem of result.skills.changed) {
      sections.push(`宝石变化：${gem.slot} ${gem.gem} Lv${gem.from.level}→${gem.to.level} Q${gem.from.quality ?? '?'}→${gem.to.quality ?? '?'}`);
    }
  }
  if (!result.wealthComparable) {
    sections.push('通货：两次快照里有一次没抓仓库（-NoStash），无法对比');
  } else if (result.wealth.length === 0) sections.push('通货：无变化');
  else {
    sections.push('通货（非绑定/绑定）：');
    for (const row of result.wealth.slice(0, 10)) {
      sections.push(
        `- ${row.typeLine}${row.bound ? '（绑定）' : ''}：${fmt(row.from)} → ${fmt(row.to)}（${row.delta > 0 ? '+' : ''}${fmt(row.delta)}）`
      );
    }
  }
  result.text = sections.join('\n');
  return result;
}

// ---------------------------------------------------------------------------
// PoE2 timeline & diff (JSONL history + WeGame snapshot files, zero stash)
// ---------------------------------------------------------------------------

function resolvePoe2Character(cfg, requested) {
  const trimmed = requested && String(requested).trim() ? String(requested).trim() : '';
  if (trimmed) return trimmed;
  const rows = readPoe2History(cfg, 'character');
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i]?.characterName) return String(rows[i].characterName);
  }
  const latest = listPoe2Snapshots(cfg).find((entry) => entry && entry.ok !== false && entry.characterName);
  if (latest?.characterName) return String(latest.characterName);
  throw new Error('无法确定 PoE2 角色：暂无本地 PoE2 快照');
}

/** Snapshot timeline for one PoE2 character (newest first, from character.jsonl). */
export function poe2CharacterTimeline(cfg, { characterName, limit = 10 } = {}) {
  const name = resolvePoe2Character(cfg, characterName);
  const max = Math.max(2, Math.min(60, Number(limit) || 10));
  const rawRows = readPoe2History(cfg, 'character').filter(
    (row) => row && String(row.characterName || '') === name && row.snapshotId
  );

  // Deduplicate by snapshotId (keep latest entry per id), sort newest -> oldest.
  const byId = new Map();
  for (const row of rawRows) {
    byId.set(String(row.snapshotId), row);
  }
  const sortedNewest = [...byId.values()]
    .sort((a, b) => String(b.snapshotId).localeCompare(String(a.snapshotId)))
    .slice(0, max);

  if (sortedNewest.length === 0) {
    return {
      ok: false,
      game: 'poe2',
      characterName: name,
      snapshots: [],
      error: `PoE2 本地历史里没有角色「${name}」的快照`
    };
  }

  const enriched = sortedNewest.map((row) => ({
    snapshotId: String(row.snapshotId),
    time: row.time ?? null,
    level: row.level == null ? null : Number(row.level),
    league: row.league ?? null,
    passiveNodes: row.talentNodeCount == null ? null : Number(row.talentNodeCount),
    weaponSet1Nodes: row.weaponSet1Nodes == null ? null : Number(row.weaponSet1Nodes),
    weaponSet2Nodes: row.weaponSet2Nodes == null ? null : Number(row.weaponSet2Nodes),
    gems: row.skillCount == null ? null : Number(row.skillCount),
    treeJewels: row.treeJewelCount == null ? null : Number(row.treeJewelCount),
    // PoE2 has no stash API: these are WeGame season currency totals (per role),
    // i.e. the closest equivalent to PoE1 liquid wealth. Absent on old snapshots.
    divine: row.divine == null ? null : Number(row.divine),
    exalted: row.exalted == null ? null : Number(row.exalted),
    chaos: null,
    metrics: null,
    gearKeys: row.equipmentKeys && typeof row.equipmentKeys === 'object' ? row.equipmentKeys : {}
  }));

  // Compute deltas oldest -> newest
  const ascending = [...enriched].reverse();
  for (let i = 1; i < ascending.length; i += 1) {
    const prev = ascending[i - 1];
    const now = ascending[i];
    const changedSlots = [];
    for (const slot of new Set([...Object.keys(prev.gearKeys), ...Object.keys(now.gearKeys)])) {
      if (prev.gearKeys[slot] !== now.gearKeys[slot]) changedSlots.push(slot);
    }
    now.delta = {
      level: now.level != null && prev.level != null ? now.level - prev.level : null,
      nodes: now.passiveNodes != null && prev.passiveNodes != null ? now.passiveNodes - prev.passiveNodes : null,
      gems: now.gems != null && prev.gems != null ? now.gems - prev.gems : null,
      divine: now.divine != null && prev.divine != null ? now.divine - prev.divine : null,
      exalted: now.exalted != null && prev.exalted != null ? now.exalted - prev.exalted : null,
      chaos: null,
      gearSlots: changedSlots
    };
  }

  const lines = [`PoE2 角色 ${name} 的快照时间线（新→旧，共 ${enriched.length} 个；WeGame 无仓库通货接口）：`];
  for (const row of enriched) {
    const delta = row.delta;
    const bits = [];
    if (delta) {
      if (delta.gearSlots.length) bits.push(`装备换 ${delta.gearSlots.join('/')}`);
      if (delta.nodes) bits.push(`天赋 ${delta.nodes > 0 ? '+' : ''}${delta.nodes}`);
      if (delta.gems) bits.push(`技能 ${delta.gems > 0 ? '+' : ''}${delta.gems}`);
      if (delta.level) bits.push(`等级 ${delta.level > 0 ? '+' : ''}${delta.level}`);
    }
    lines.push(
      `- ${row.snapshotId} ${row.time ?? ''} Lv${row.level ?? '?'} · 天赋 ${row.passiveNodes ?? '?'} · 技能 ${row.gems ?? '?'}` +
        (bits.length ? `  ← 变化：${bits.join('，')}` : '  ← 无变化')
    );
  }

  return {
    ok: true,
    game: 'poe2',
    characterName: name,
    count: enriched.length,
    snapshots: enriched,
    text: lines.join('\n')
  };
}

/** Point-in-time diff between two PoE2 snapshots of the same character. */
export function poe2CharacterDiff(cfg, { characterName, from, to } = {}) {
  const name = resolvePoe2Character(cfg, characterName);
  const charSnapshots = listPoe2Snapshots(cfg).filter(
    (entry) => entry && entry.ok !== false && String(entry.characterName || '') === name && entry.snapshotId
  );
  const toId = to && to !== 'latest' ? String(to) : charSnapshots[0]?.snapshotId ?? null;
  const fromId =
    from && from !== 'latest'
      ? String(from)
      : charSnapshots.find((entry) => String(entry.snapshotId) !== toId)?.snapshotId ?? null;
  if (!fromId || !toId) {
    throw new Error(`PoE2 角色「${name}」快照不足两个，无法对比`);
  }

  const snapBefore = readPoe2Snapshot(cfg, fromId, { characterName: name });
  const snapAfter = readPoe2Snapshot(cfg, toId, { characterName: name });
  const sumBefore = snapBefore.summary || {};
  const sumAfter = snapAfter.summary || {};

  const result = {
    ok: true,
    game: 'poe2',
    characterName: name,
    from: fromId,
    to: toId,
    gear: [],
    passives: { added: [], removed: [], masteryChanged: [] },
    skills: { added: [], removed: [], changed: [] },
    wealth: [],
    wealthComparable: false
  };

  // Equipment diff (slot-by-slot + swap detection)
  const gearBefore = new Map();
  for (const item of sumBefore.equipment || []) {
    if (item?.slot) gearBefore.set(item.slot, item);
  }
  const gearAfter = new Map();
  for (const item of sumAfter.equipment || []) {
    if (item?.slot) gearAfter.set(item.slot, item);
  }
  const rawGear = [];
  for (const slot of new Set([...gearBefore.keys(), ...gearAfter.keys()])) {
    const before = gearBefore.get(slot) ?? null;
    const after = gearAfter.get(slot) ?? null;
    if ((before?.itemKey ?? '') === (after?.itemKey ?? '')) continue;
    rawGear.push({
      slot,
      itemKeyFrom: before?.itemKey ?? null,
      itemKeyTo: after?.itemKey ?? null,
      from: before ? { name: before.name || before.typeLine, typeLine: before.typeLine, ilvl: before.ilvl ?? null, links: null } : null,
      to: after ? { name: after.name || after.typeLine, typeLine: after.typeLine, ilvl: after.ilvl ?? null, links: null } : null
    });
  }
  const consumed = new Set();
  for (let i = 0; i < rawGear.length; i += 1) {
    if (consumed.has(i)) continue;
    const a = rawGear[i];
    let paired = false;
    for (let j = i + 1; j < rawGear.length; j += 1) {
      if (consumed.has(j)) continue;
      const b = rawGear[j];
      if (a.itemKeyFrom && a.itemKeyTo && b.itemKeyFrom === a.itemKeyTo && b.itemKeyTo === a.itemKeyFrom) {
        result.gear.push({ slots: [a.slot, b.slot], swap: true, from: a.from, to: a.to });
        consumed.add(j);
        paired = true;
        break;
      }
    }
    if (!paired) {
      result.gear.push({ slot: a.slot, from: a.from, to: a.to });
    }
  }

  // Talent hashes diff
  const hashesBefore = new Set((sumBefore.talents?.hashes || []).map(Number));
  const hashesAfter = new Set((sumAfter.talents?.hashes || []).map(Number));
  for (const nodeId of hashesAfter) {
    if (!hashesBefore.has(nodeId)) result.passives.added.push({ nodeId, name: null, kind: 'talent' });
  }
  for (const nodeId of hashesBefore) {
    if (!hashesAfter.has(nodeId)) result.passives.removed.push({ nodeId, name: null, kind: 'talent' });
  }

  // Skill diff
  const skillMap = (summary) => {
    const map = new Map();
    for (const sk of summary.skills || []) {
      const label = sk?.name || sk?.id;
      if (!label) continue;
      const supports = Array.isArray(sk.supports) ? sk.supports.map((s) => s?.name || s?.id).filter(Boolean).sort().join('+') : '';
      map.set(String(label), {
        slot: sk.slot || 'Skill',
        gem: String(label),
        level: sk.level ?? null,
        quality: sk.quality ?? null,
        supports
      });
    }
    return map;
  };
  const skillsBefore = skillMap(sumBefore);
  const skillsAfter = skillMap(sumAfter);
  for (const [key, sk] of skillsAfter) {
    const before = skillsBefore.get(key);
    if (!before) {
      result.skills.added.push({ slot: sk.slot, gem: sk.gem, level: sk.level, quality: sk.quality });
    } else if (before.level !== sk.level || before.quality !== sk.quality || before.supports !== sk.supports) {
      result.skills.changed.push({
        slot: sk.slot,
        gem: sk.gem,
        from: { level: before.level, quality: before.quality },
        to: { level: sk.level, quality: sk.quality }
      });
    }
  }
  for (const [key, sk] of skillsBefore) {
    if (!skillsAfter.has(key)) {
      result.skills.removed.push({ slot: sk.slot, gem: sk.gem });
    }
  }

  const sections = [`[PoE2] ${name}：${fromId} → ${toId}`];
  if (result.gear.length === 0) {
    sections.push('装备：无变化');
  } else {
    sections.push(`装备（${result.gear.length} 处变化）：`);
    for (const item of result.gear) {
      const describe = (entry) => (entry ? `${entry.name ?? entry.typeLine}` : '（空）');
      if (item.swap) {
        sections.push(`- ${item.slots.join(' ↔ ')} 互换：${describe(item.from)} ↔ ${describe(item.to)}`);
      } else {
        sections.push(`- ${item.slot}：${describe(item.from)} → ${describe(item.to)}`);
      }
    }
  }
  if (!result.passives.added.length && !result.passives.removed.length) {
    sections.push('天赋：无变化');
  } else {
    sections.push(`天赋：新增 ${result.passives.added.length} 点，退出 ${result.passives.removed.length} 点`);
  }
  if (!result.skills.added.length && !result.skills.removed.length && !result.skills.changed.length) {
    sections.push('技能：无变化');
  } else {
    for (const sk of result.skills.added) sections.push(`技能新增：${sk.gem} Lv${sk.level ?? '?'}`);
    for (const sk of result.skills.removed) sections.push(`技能移除：${sk.gem}`);
    for (const sk of result.skills.changed) sections.push(`技能变化：${sk.gem} Lv${sk.from.level ?? '?'}→${sk.to.level ?? '?'}`);
  }
  sections.push('通货：PoE2 WeGame 接口不含仓库/通货数据');
  result.text = sections.join('\n');
  return result;
}
