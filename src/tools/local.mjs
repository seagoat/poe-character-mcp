// Read-only MCP tools: local snapshot data for PoE1 (poe.game.qq.com pipeline)
// and PoE2 (public WeGame companion API snapshots), queries, warehouse SQL, names.
//
// PoE1 tool responses keep their historical shape; PoE2 responses carry
// game:"poe2" and use the same item-summary vocabulary where possible.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { loadConfig } from '../config.mjs';
import * as data from '../data.mjs';
import { listCharacters } from '../characters.mjs';
import { listSnapshots, latestSnapshotId, latestByCharacter, readSummary, statOrNull, snapshotRawDir } from '../paths.mjs';
import { queryWarehouse, warehouseSchema } from '../warehouse.mjs';
import { buildStashMap } from '../location.mjs';
import { getWealthSummary } from '../wealth.mjs';
import { buildPassiveTreeMap } from '../passive-tree.mjs';
import { json, safe } from './util.mjs';

const snapshotSchema = z
  .string()
  .optional()
  .describe('"latest" (default) or a snapshot id such as 20261202-124925');

const gameSchema = z
  .enum(['poe1', 'poe2'])
  .optional()
  .describe('Game: poe1 (default; poe.game.qq.com pipeline) or poe2 (WeGame companion API)');

const kindSchema = z
  .enum(['equipment', 'inventory', 'stash', 'tree', 'socketed'])
  .optional()
  .describe('Item location kind. PoE1: equipment/inventory/stash/tree. PoE2: equipment/socketed/tree');

const inputSchema = (shape) => shape;

// ---------------------------------------------------------------------------
// PoE2 helpers (modules are loaded lazily so the server still starts before the
// PoE2 feature files exist or when PoE2 is disabled).
// ---------------------------------------------------------------------------
async function poe2Store() {
  return import('../poe2/store.mjs');
}

async function poe2Talent() {
  return import('../poe2/talent.mjs');
}

function maskShareCode(value) {
  if (!value) return null;
  const text = String(value);
  return text.length > 8 ? text.slice(0, 8) + '...' : '***';
}

async function poe2Status(cfg) {
  const out = {
    enabled: Boolean(cfg.poe2 && cfg.poe2.enabled),
    root: cfg.poe2 ? cfg.poe2.root : null,
    treeDataDir: cfg.poe2 ? cfg.poe2.treeDataDir : null,
    shareCode: maskShareCode((cfg.poe2 && cfg.poe2.shareCode) || null),
    shareCodeFilePresent: cfg.poe2 ? fs.existsSync(cfg.poe2.shareCodeFile) : false,
    modules: { store: false, talent: false },
    latest: null,
    talentTree: null,
    error: null
  };
  if (!out.enabled) {
    out.error = 'PoE2 is disabled in config (poe2.enabled=false / POE2_ENABLED=0)';
    return out;
  }
  try {
    const store = await poe2Store();
    out.modules.store = true;
    out.latestByCharacter = store.readPoe2Index(cfg).latestByCharacter || {};
    try {
      const source = await import('../poe2/source.mjs');
      out.shareCodes = source.listShareTargets(cfg).map((target) => ({
        characterName: target.characterName,
        primary: Boolean(target.primary),
        shareCode: maskShareCode(target.shareCode),
        latestSnapshotId: target.characterName ? out.latestByCharacter[target.characterName] || null : null
      }));
    } catch (error) {
      out.shareCodesError = error.message;
    }
    const id = store.latestPoe2SnapshotId(cfg);
    if (id) {
      const snap = store.readPoe2Snapshot(cfg, id);
      out.latest = {
        snapshotId: id,
        generatedAt: snap.summary.generatedAt,
        character: snap.summary.character,
        counts: snap.summary.counts
      };
    }
  } catch (error) {
    out.error = 'poe2 store module: ' + error.message;
  }
  try {
    const talent = await poe2Talent();
    out.modules.talent = true;
    out.talentTree = talent.talentStatus(cfg);
  } catch (error) {
    out.talentTree = { ok: false, error: error.message };
  }
  return out;
}

async function loadPoe2Snapshot(cfg, requested, characterName) {
  const store = await poe2Store();
  const snapshotId = store.resolvePoe2SnapshotId(cfg, requested, { characterName });
  const snap = store.readPoe2Snapshot(cfg, snapshotId);
  return { snapshotId, summary: snap.summary, items: snap.items, dir: snap.dir };
}

function poe2ItemRow(item, withMods = true) {
  const out = {
    itemKey: item.itemKey,
    locationKind: item.locationKind,
    slot: item.slot ?? null,
    inventoryId: item.inventoryId ?? null,
    socketId: item.socketId ?? null,
    parentItemKey: item.parentItemKey ?? null,
    socketIndex: item.socketIndex ?? null,
    rarity: item.rarity,
    name: item.name || '',
    typeLine: item.typeLine || '',
    baseType: item.baseType || '',
    ilvl: item.ilvl,
    corrupted: Boolean(item.corrupted),
    links: item.links ?? 0,
    sockets: item.sockets ?? null,
    stackSize: item.stackSize ?? 1,
    icon: item.icon ?? null
  };
  if (withMods) out.modsText = item.modsText || [];
  return out;
}

function poe2SearchText(item) {
  const parts = [item.name, item.typeLine, item.baseType, item.sockets];
  for (const mod of item.modsText || []) parts.push(mod);
  return parts.filter(Boolean).join('\n');
}

function searchPoe2Items(cfg, items, opts) {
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
  const kind = opts.kind ? String(opts.kind) : null;
  const rarity = opts.rarity ? String(opts.rarity).toLowerCase() : null;
  const minIlvl = opts.minIlvl == null ? null : Number(opts.minIlvl);
  const maxIlvl = opts.maxIlvl == null ? null : Number(opts.maxIlvl);
  const matches = [];
  for (const item of items) {
    if (kind && item.locationKind !== kind) continue;
    if (rarity && String(item.rarity || '').toLowerCase() !== rarity) continue;
    if (minIlvl != null && Number(item.ilvl) < minIlvl) continue;
    if (maxIlvl != null && Number(item.ilvl) > maxIlvl) continue;
    let matchedLines = null;
    if (text) {
      const haystack = poe2SearchText(item);
      const hit = regex ? regex.test(haystack) : haystack.toLowerCase().includes(text.toLowerCase());
      if (!hit) continue;
      const lines = new Set();
      for (const line of item.modsText || []) {
        if (regex ? regex.test(String(line)) : String(line).toLowerCase().includes(text.toLowerCase())) lines.add(String(line));
      }
      if (regex ? regex.test(item.typeLine || '') : String(item.typeLine || '').toLowerCase().includes(text.toLowerCase())) {
        lines.add(item.typeLine);
      }
      matchedLines = [...lines].slice(0, 20);
    }
    const row = poe2ItemRow(item, true);
    if (matchedLines && matchedLines.length) row.matchedLines = matchedLines;
    matches.push(row);
  }
  return { total: matches.length, count: Math.min(matches.length, limit), items: matches.slice(0, limit) };
}

async function resolvePoe2Talents(cfg, summary) {
  try {
    const talent = await poe2Talent();
    const talents = summary.talents || {};
    return await talent.resolveTalents(cfg, {
      hashes: talents.hashes || [],
      set1: talents.specialisations ? talents.specialisations.set1 || [] : [],
      set2: talents.specialisations ? talents.specialisations.set2 || [] : [],
      skillOverrides: talents.skillOverrides || {},
      jewelData: talents.jewelData || {},
      jewels: summary.jewels || []
    });
  } catch (error) {
    return { available: false, error: error.message, nodes: [], weaponSet1: [], weaponSet2: [], unknown: [], warnings: [] };
  }
}

export function registerLocalTools(server) {
  server.registerTool(
    'status',
    {
      title: 'Pipeline status (PoE1 + PoE2)',
      description:
        'Overview of both local data pipelines. PoE1: snapshots, latest character, session presence (never the cookie), ' +
        'translation catalog, warehouse row counts, report/PoB files. PoE2: WeGame share-code data source, latest snapshot, ' +
        'talent tree module.'
    },
    safe(async () => {
      const cfg = loadConfig();
      const status = data.getStatus(cfg);
      status.games = ['poe1', 'poe2'];
      status.latestByCharacter = latestByCharacter(cfg);
      status.poe2 = await poe2Status(cfg);
      return json(status);
    })
  );

  server.registerTool(
    'snapshots_list',
    {
      title: 'List snapshots (PoE1 or PoE2)',
      description: 'List stored snapshots (newest first) with their capture time, ok flag and item counts.',
      inputSchema: inputSchema({
        game: gameSchema,
        limit: z.number().int().min(1).max(200).optional().describe('How many snapshots to return (default 20)')
      })
    },
    safe(async ({ game, limit } = {}) => {
      const cfg = loadConfig();
      const max = Math.max(1, Math.min(200, Number(limit) || 20));
      if (game === 'poe2') {
        const store = await poe2Store();
        const index = store.readPoe2Index(cfg);
        const all = index.snapshots || [];
        all.sort((a, b) => String(b.snapshotId).localeCompare(String(a.snapshotId)));
        const rows = all.slice(0, max);
        return json({
          game: 'poe2',
          count: rows.length,
          total: all.length,
          snapshots: rows,
          latestByCharacter: index.latestByCharacter || {}
        });
      }
      const all = listSnapshots(cfg);
      const rows = all.slice(0, max).map((entry) => ({
        snapshotId: entry.snapshotId,
        startedAt: entry.startedAt ?? null,
        finishedAt: entry.finishedAt ?? null,
        ok: entry.ok !== false,
        characterName: entry.characterName ?? null,
        accountName: entry.accountName ?? null,
        league: entry.league ?? null,
        counts: entry.counts || null,
        errors: entry.errors || []
      }));
      return json({
        game: 'poe1',
        count: rows.length,
        total: all.length,
        snapshots: rows,
        latestByCharacter: latestByCharacter(cfg)
      });
    })
  );

  server.registerTool(
    'characters_list',
    {
      title: 'Account characters (PoE1 account / PoE2 share-code dictionary)',
      description:
        'List every available character channel without touching the network. PoE1: all characters on the account from the ' +
        'newest snapshot raw/characters.json plus per-character index channels. PoE2: every configured share-code role ' +
        '(config.poe2.shareCodes dictionary + primary), with its latest snapshot id when one has been fetched. ' +
        'Use the returned characterName with fetch_snapshot / pob_export / character.',
      inputSchema: inputSchema({
        game: gameSchema
      })
    },
    safe(async ({ game } = {}) => {
      const cfg = loadConfig();
      return json(await listCharacters(cfg, { game: game === 'poe2' ? 'poe2' : 'poe1' }));
    })
  );

  server.registerTool(
    'character',
    {
      title: 'Current character (PoE1 or PoE2)',
      description:
        'Character summary from a snapshot. PoE1: name/level/class/league, gold, items, equipment, socketed gems, passive ' +
        'points. PoE2: role info, equipment, skills, tree jewels, talent summary and resolved talent nodes (WeGame data). ' +
        'Use includeItems=true for full mods on equipment.',
      inputSchema: inputSchema({
        game: gameSchema,
        snapshot: snapshotSchema,
        characterName: z
          .string()
          .optional()
          .describe('Character channel (see characters_list); default: latest snapshot / global latest'),
        includeItems: z.boolean().optional().describe('Include mod lines for equipped items (default false)')
      })
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      if (args.game === 'poe2') {
        const snap = await loadPoe2Snapshot(cfg, args.snapshot, args.characterName);
        const summary = snap.summary || {};
        const withMods = args.includeItems === true;
        const equipment = (summary.equipment || []).map((item) => poe2ItemRow(item, withMods));
        const skills = (summary.skills || []).map((skill) => ({
          itemKey: skill.itemKey,
          name: skill.name,
          typeLine: skill.typeLine,
          icon: skill.icon ?? null,
          support: skill.support,
          level: skill.level,
          quality: skill.quality ?? null,
          socketCount: Array.isArray(skill.gemSockets) ? skill.gemSockets.length : 0,
          groupId: skill.groupId ?? skill.itemKey ?? null,
          socketIndex: skill.socketIndex ?? null,
          colour: skill.colour ?? null,
          groupColours: Array.isArray(skill.groupColours) ? skill.groupColours : skill.gemSockets ?? [],
          linkSize: skill.linkSize ?? null,
          supports: (skill.supports || []).map((support) => ({
            name: support.name,
            typeLine: support.typeLine,
            icon: support.icon ?? null,
            support: true,
            level: support.level ?? null,
            quality: support.quality ?? null
          }))
        }));
        const talentResult = await resolvePoe2Talents(cfg, summary);
        return json({
          game: 'poe2',
          snapshotId: snap.snapshotId,
          generatedAt: summary.generatedAt || null,
          account: summary.account || null,
          character: summary.character || null,
          counts: summary.counts || null,
          equipment,
          skills,
          jewels: summary.jewels || [],
          talents: {
            nodeCount: (summary.talents && summary.talents.hashes ? summary.talents.hashes.length : 0),
            weaponSet1Count: (summary.talents && summary.talents.specialisations ? (summary.talents.specialisations.set1 || []).length : 0),
            weaponSet2Count: (summary.talents && summary.talents.specialisations ? (summary.talents.specialisations.set2 || []).length : 0),
            ascendancy: talentResult.ascendancy || null,
            available: talentResult.available !== false,
            nodes: talentResult.nodes || []
          },
          profile: summary.profile || null,
          warnings: [...(summary.warnings || []), ...((talentResult && talentResult.warnings) || [])]
        });
      }
      const result = data.getCharacter(cfg, args);
      return json({ game: 'poe1', characterName: args.characterName || null, ...result });
    })
  );

  server.registerTool(
    'skills',
    {
      title: 'Skill groups (PoE1 or PoE2)',
      description:
        'PoE2: full skill groups from the latest snapshot (gem sockets, gem tabs, support/active flags, level, per-page ' +
        'stats text). PoE1: the socketed gems of the character (same list as the character tool).',
      inputSchema: inputSchema({
        game: gameSchema,
        snapshot: snapshotSchema,
        limit: z.number().int().min(1).optional().describe('Max skill entries to return (default all)')
      })
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      if (args.game === 'poe2') {
        const snap = await loadPoe2Snapshot(cfg, args.snapshot);
        const skills = (snap.summary.skills || []).slice(0, Number(args.limit) || undefined);
        return json({ game: 'poe2', snapshotId: snap.snapshotId, count: skills.length, skills });
      }
      const character = data.getCharacter(cfg, { snapshot: args.snapshot });
      const gems = character.gems || [];
      const limited = gems.slice(0, Number(args.limit) || undefined);
      return json({ game: 'poe1', snapshotId: character.snapshotId, count: limited.length, skills: limited });
    })
  );

  server.registerTool(
    'items_search',
    {
      title: 'Search items (PoE1 or PoE2)',
      description:
        'Search equipped/inventory/stash/tree items of a snapshot by text, regex, location kind, stash tab, rarity or ' +
        'item level. PoE2 searches equipment, socketed items (jewels/runes) and passive-tree jewels; PoE2 has no stash. ' +
        'PoE1 rows carry the item position (x/y/w/h, icon, tabQuad) from the raw stash data.',
      inputSchema: inputSchema({
        game: gameSchema,
        text: z.string().optional().describe('Case-insensitive substring across name/typeLine/baseType/mod lines'),
        regex: z.boolean().optional().describe('Treat text as a JavaScript regular expression'),
        kind: kindSchema,
        tab: z.union([z.string(), z.number()]).optional().describe('PoE1 only: stash tab name (substring) or tab index'),
        rarity: z.string().optional().describe('e.g. normal, magic, rare, unique, currency, gem, divinationcard'),
        minIlvl: z.number().int().optional(),
        maxIlvl: z.number().int().optional(),
        snapshot: snapshotSchema,
        limit: z.number().int().min(1).optional().describe('Max rows (default 50, capped by config maxRows)')
      })
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      if (args.game === 'poe2') {
        const snap = await loadPoe2Snapshot(cfg, args.snapshot);
        const result = searchPoe2Items(cfg, snap.items, args);
        return json({ game: 'poe2', snapshotId: snap.snapshotId, ...result });
      }
      return json({ game: 'poe1', ...data.searchItems(cfg, args) });
    })
  );

  server.registerTool(
    'item_get',
    {
      title: 'Get one item (PoE1 or PoE2)',
      description:
        'Full normalized item by itemKey (or by an exact-enough text match) including gems, mod groups, sockets, ' +
        'properties and its location. The location block carries x/y/w/h, icon, frameType and a Chinese ' +
        'locationText: stash tab + row/column, equipment slot, or inventory coordinates.',
      inputSchema: inputSchema({
        game: gameSchema,
        itemKey: z.string().optional().describe('Item instance id (itemKey)'),
        text: z.string().optional().describe('Fallback: a text that matches exactly one item'),
        snapshot: snapshotSchema
      })
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      if (args.game === 'poe2') {
        const snap = await loadPoe2Snapshot(cfg, args.snapshot);
        let found = args.itemKey ? snap.items.find((item) => item.itemKey === String(args.itemKey)) : null;
        if (!found && !args.itemKey && args.text) {
          const hits = snap.items.filter((item) => poe2SearchText(item).toLowerCase().includes(String(args.text).toLowerCase()));
          if (hits.length === 0) throw new Error('No PoE2 item matched text "' + args.text + '" in snapshot ' + snap.snapshotId);
          if (hits.length > 1) {
            const keys = hits.slice(0, 8).map((hit) => hit.itemKey.slice(0, 12) + ':' + hit.typeLine);
            throw new Error('Text "' + args.text + '" matched ' + hits.length + ' PoE2 items; pass itemKey. First: ' + keys.join(', '));
          }
          found = hits[0];
        }
        if (!found) throw new Error('PoE2 item not found: ' + (args.itemKey || args.text));
        return json({ game: 'poe2', snapshotId: snap.snapshotId, item: found });
      }
      return json({ game: 'poe1', ...data.getItem(cfg, args) });
    })
  );

  server.registerTool(
    'stash_tabs',
    {
      title: 'List stash tabs (PoE1 only)',
      description:
        'PoE1 stash tab metadata and per-tab item counts. PoE2 has no public stash API (WeGame companion and website ' +
        'do not expose the stash), so this tool only supports PoE1.',
      inputSchema: inputSchema({ game: gameSchema, snapshot: snapshotSchema })
    },
    safe(async (args = {}) => {
      if (args.game === 'poe2') {
        throw new Error(
          'PoE2 does not expose stash/bag data through any public API: the WeGame companion API returns character, ' +
          'equipment, skills, jewels and talents only, and the website has only the trade2 market. Stash is in-game only.'
        );
      }
      return json({ game: 'poe1', ...data.getTabs(loadConfig(), args) });
    })
  );

  server.registerTool(
    'stash_tab',
    {
      title: 'Items in one stash tab (PoE1 only)',
      description: 'PoE1 items of a single stash tab, selected by tab name (substring) or tab index. PoE2 has no stash API.',
      inputSchema: inputSchema({
        game: gameSchema,
        tab: z.union([z.string(), z.number()]).optional().describe('Stash tab name (substring) or tab index (0-based)'),
        snapshot: snapshotSchema,
        limit: z.number().int().min(1).optional().describe('Max rows (default 200)')
      })
    },
    safe(async (args = {}) => {
      if (args.game === 'poe2') {
        throw new Error('PoE2 does not expose stash/bag data through any public API; use items_search/character instead.');
      }
      const { game, ...rest } = args;
      return json({ game: 'poe1', ...data.getTabItems(loadConfig(), rest) });
    })
  );

  server.registerTool(
    'stash_map',
    {
      title: 'Stash grid map (PoE1 only)',
      description:
        'PoE1 stash grid map for rendering/lookup: every stash tab with its geometry (rows/cols: 12x12 normal, 24x24 quad), ' +
        'placed items (x/y/w/h, icon, frameType, rarity, name, stackSize, tabIndex, tabName, modsText, Chinese locationText), ' +
        'the equipped items with their slot/icon and the character inventory, plus counts and rawStatus. Tab cells are ' +
        '0-based top-left coordinates, so a web UI can draw the grid and highlight items. Special stash tabs (currency, ' +
        'essence, fragment, gem, delirium, unique, ...) use their own layout coordinate space: they keep the nominal rows/cols ' +
        'but are marked layoutType:"special" and carry a tab.bounds canvas that contains every item - draw them with ' +
        'layoutType/bounds instead of rows/cols alone. Use tab= to restrict to one stash tab (index or name substring). ' +
        'PoE2 has no stash API, so this tool is PoE1 only.',
      inputSchema: inputSchema({
        game: gameSchema,
        snapshot: snapshotSchema,
        tab: z.union([z.string(), z.number()]).optional().describe('Limit to one tab: tab index (number or numeric string) or a name substring'),
        includeEmpty: z.boolean().optional().describe('Include tabs with no items (default true)')
      })
    },
    safe(async (args = {}) => {
      if (args.game === 'poe2') {
        throw new Error(
          'PoE2 does not expose stash/bag data through any public API: the WeGame companion API returns character, ' +
          'equipment, skills, jewels and talents only, and the website has only the trade2 market. The stash map is PoE1 only.'
        );
      }
      const { game, ...rest } = args;
      return json({ game: 'poe1', ...buildStashMap(loadConfig(), rest) });
    })
  );

  server.registerTool(
    'passives',
    {
      title: 'Passive tree allocation (PoE1 passives / PoE2 talents)',
      description:
        'PoE1: allocated passive nodes with names/stats from local PoB 3_30 tree data, masteries, tree and cluster jewels. ' +
        'PoE2: allocated talent nodes + weapon-set points resolved from the local PoB-PoE2 tree.json (0_5), ascendancy ' +
        'grouping, attribute choice overrides and tree jewel sockets.',
      inputSchema: inputSchema({
        game: gameSchema,
        snapshot: snapshotSchema,
        resolveNames: z.boolean().optional().describe('Resolve node names/stats from local tree data (default true)')
      })
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      if (args.game === 'poe2') {
        const snap = await loadPoe2Snapshot(cfg, args.snapshot);
        const summary = snap.summary || {};
        const talents = summary.talents || {};
        const resolved = await resolvePoe2Talents(cfg, summary);
        return json({
          game: 'poe2',
          snapshotId: snap.snapshotId,
          nodeCount: (talents.hashes || []).length,
          weaponSet1Count: talents.specialisations ? (talents.specialisations.set1 || []).length : 0,
          weaponSet2Count: talents.specialisations ? (talents.specialisations.set2 || []).length : 0,
          hashes: talents.hashes || [],
          specialisations: talents.specialisations || null,
          skillOverrides: talents.skillOverrides || {},
          jewelData: talents.jewelData || {},
          questStats: talents.questStats || [],
          nodes: resolved.nodes || [],
          weaponSet1: resolved.weaponSet1 || [],
          weaponSet2: resolved.weaponSet2 || [],
          ascendancy: resolved.ascendancy || null,
          jewels: summary.jewels || [],
          available: resolved.available !== false,
          warnings: resolved.warnings || []
        });
      }
      return json({ game: 'poe1', ...(await data.getPassives(cfg, args)) });
    })
  );

  server.registerTool(
    'passive_tree_map',
    {
      title: 'Passive tree geometry (node positions + adjacency)',
      description:
        'Local PoB passive-tree data as node positions and edges, plus the allocated node ids of the ' +
        'snapshot. PoE1 uses TreeData/3_30, PoE2 uses TreeData/0_5. Lets a UI draw the tree and point at ' +
        'the nodes a tree scan recommends (the scan itself only returns ids/names).',
      inputSchema: inputSchema({
        game: gameSchema,
        snapshot: snapshotSchema,
        characterName: z
          .string()
          .optional()
          .describe('PoE2 character channel (see characters_list); default: latest snapshot')
      })
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      const game = args.game === 'poe2' ? 'poe2' : 'poe1';
      let snapshotId = 'latest';
      let allocated = [];
      if (game === 'poe2') {
        const snap = await loadPoe2Snapshot(cfg, args.snapshot, args.characterName);
        snapshotId = snap.snapshotId;
        const hashes = snap.summary && snap.summary.talents && Array.isArray(snap.summary.talents.hashes)
          ? snap.summary.talents.hashes
          : [];
        allocated = hashes.map(Number).filter(Number.isFinite);
      } else {
        const snap = data.resolveSnapshot(cfg, args.snapshot, { locations: false });
        snapshotId = snap.snapshotId;
        const hashes = snap.summary && snap.summary.passives && Array.isArray(snap.summary.passives.hashes)
          ? snap.summary.passives.hashes
          : [];
        allocated = hashes.map(Number).filter(Number.isFinite);
      }
      const map = buildPassiveTreeMap(cfg, game);
      return json({ game, snapshotId, allocated, ...map });
    })
  );

  server.registerTool(
    'liquid_currency',
    {
      title: 'Liquid currency history (unbound Divine / Chaos per snapshot)',
      description:
        'PoE1 only. Simple net-worth tracking: how many UNBOUND Divine (神圣石) and Chaos (混沌石) orbs each snapshot held, ' +
        'read from the warehouse `wealth` table (filled by history_ingest). Deliberately narrow — no other items or ' +
        'currencies are valued here. A full real-time net-worth interface (every item priced) is reserved for later; ' +
        'D<->C conversion belongs to poe-trade-mcp, which reads the live rate at query time, so no rate is stored here.',
      inputSchema: inputSchema({
        snapshot: z
          .string()
          .optional()
          .describe('Only this snapshot id (default: every snapshot, newest first)'),
        limit: z.number().int().min(1).max(200).optional().describe('Max rows (default 20)')
      })
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      const limit = Math.max(1, Math.min(200, Number(args.limit) || 20));
      let filter = '';
      if (args.snapshot && args.snapshot !== 'latest') {
        if (!/^[0-9]{8}-[0-9]{6}$/.test(String(args.snapshot))) {
          throw new Error('Invalid snapshot id: ' + args.snapshot);
        }
        filter = " AND snapshotId = '" + args.snapshot + "'";
      }
      const sql =
        'SELECT snapshotId, time, ' +
        "SUM(CASE WHEN typeLine = '神圣石' THEN quantity ELSE 0 END) AS divine, " +
        "SUM(CASE WHEN typeLine = '混沌石' THEN quantity ELSE 0 END) AS chaos " +
        'FROM wealth WHERE bound = 0' +
        filter +
        ' GROUP BY snapshotId, time ORDER BY snapshotId DESC';
      const result = queryWarehouse(cfg, { sql, limit });
      return json({
        game: 'poe1',
        count: result.returned,
        rows: result.rows,
        note:
          '只统计非绑定神圣石/混沌石数量（每快照一行）。其余物品与通货的估值、以及完整实时身家接口为后续开发；' +
          'D↔C 汇率不落库，由 poe-trade-mcp 在查询时实时读取。'
      });
    })
  );

  server.registerTool(
    'pob_metrics_history',
    {
      title: 'Cached PoB calculation samples (PoE1)',
      description:
        'PoE1 only: cached PoB result samples per snapshot (DPS / EHP / life / ES / physical MaxHit / resistances), recorded ' +
        'whenever a host ran a real calculation (pob_metrics_record). Missing snapshots simply have no row — they were never ' +
        'calculated, so a curve must not treat them as zero.',
      inputSchema: inputSchema({
        characterName: z.string().optional().describe('Character name; default = all characters'),
        limit: z.number().int().min(1).max(200).optional().describe('Max rows (default 50)')
      })
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      const limit = Math.max(1, Math.min(200, Number(args.limit) || 50));
      const filter = args.characterName
        ? " WHERE characterName = '" + String(args.characterName).replace(/'/g, "''") + "'"
        : '';
      const result = queryWarehouse(cfg, {
        sql:
          'SELECT snapshotId, time, characterName, source, pobVersion, dps, dpsSource, ehp, life, energyShield, ' +
          'physMaxHit, fireRes, coldRes, lightRes, chaosRes, recordedAt FROM metrics' +
          filter +
          ' ORDER BY snapshotId DESC',
        limit
      });
      return json({ ok: true, count: result.returned, rows: result.rows });
    })
  );

  server.registerTool(
    'character_timeline',
    {
      title: 'Snapshot timeline with deltas (PoE1 / PoE2)',
      description:
        'Recent snapshots of one character (PoE1 warehouse SQL or PoE2 WeGame JSONL history), each with level, ' +
        'passive/talent nodes, socketed gem/skill count, unbound Divine/Chaos (PoE1) or WeGame season Divine/Exalted (PoE2), plus a one-line delta ' +
        'versus the previous snapshot.',
      inputSchema: inputSchema({
        game: gameSchema,
        characterName: z.string().optional().describe('Character name; default = the active/latest character'),
        limit: z.number().int().min(2).max(60).optional().describe('Snapshots to return, newest first (default 10)')
      })
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      const { characterTimeline, poe2CharacterTimeline } = await import('../history-report.mjs');
      if (args.game === 'poe2') {
        return json(poe2CharacterTimeline(cfg, args));
      }
      return json(characterTimeline(cfg, args));
    })
  );

  server.registerTool(
    'character_diff',
    {
      title: 'Diff two snapshots: gear / passives / gems / currency (PoE1 / PoE2)',
      description:
        'Compare two snapshots of a character — equipment slot swaps, passive/talent nodes added/removed, ' +
        'gem/skill changes, and currency deltas (PoE1 only). Defaults to latest vs the previous snapshot.',
      inputSchema: inputSchema({
        game: gameSchema,
        characterName: z.string().optional().describe('Character name; default = the active/latest character'),
        from: z.string().optional().describe('Older snapshot id (default: second newest)'),
        to: z.string().optional().describe('Newer snapshot id (default: newest)')
      })
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      const { characterDiff, poe2CharacterDiff } = await import('../history-report.mjs');
      if (args.game === 'poe2') {
        return json(poe2CharacterDiff(cfg, args));
      }
      return json(characterDiff(cfg, args));
    })
  );

  server.registerTool(
    'passives_raw',
    {
      title: 'Raw character passives payload (PoE1)',
      description:
        'PoE1 only: the raw get-passive-skills payload of a snapshot (hashes, hashes_ex, mastery_effects, skill_overrides, ' +
        "jewel_data). Needed by tools that re-run PoB's own character import — the only code path that turns the API's " +
        'relative cluster ids into PoB dynamic cluster node ids.',
      inputSchema: inputSchema({
        snapshot: snapshotSchema
      })
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      const snapshotId = args.snapshot && args.snapshot !== 'latest' ? args.snapshot : latestSnapshotId(cfg);
      const file = path.join(snapshotRawDir(cfg, snapshotId), 'passives.json');
      if (!fs.existsSync(file)) {
        throw new Error(`passives.json not found for snapshot ${snapshotId}: ${file}`);
      }
      const jsonText = fs.readFileSync(file, 'utf8');
      const payload = JSON.parse(jsonText);
      return json({
        game: 'poe1',
        snapshotId,
        path: file,
        bytes: jsonText.length,
        hashes: Array.isArray(payload.hashes) ? payload.hashes.length : 0,
        hashesEx: Array.isArray(payload.hashes_ex) ? payload.hashes_ex : [],
        jewelSocketCount: payload.jewel_data ? Object.keys(payload.jewel_data).length : 0,
        json: jsonText
      });
    })
  );

  server.registerTool(
    'history',
    {
      title: 'History (PoE1 or PoE2)',
      description:
        'Local history: PoE1 item appear/move/disappear events or the character level/gear timeline; PoE2 level/equipment/' +
        'talents timeline or item appear/disappear events between WeGame snapshots.',
      inputSchema: inputSchema({
        game: gameSchema,
        itemKey: z.string().optional(),
        name: z.string().optional().describe('Item name or type line substring'),
        typeLine: z.string().optional().describe('Type line substring'),
        limit: z.number().int().min(1).optional().describe('Max rows (default 100)')
      })
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      if (args.game === 'poe2') {
        const store = await poe2Store();
        const maxRows = Math.max(1, Math.min(cfg.maxRows, Number(args.limit) || 100));
        const hasItemFilter = Boolean(args.itemKey || args.name || args.typeLine);
        if (!hasItemFilter) {
          const rows = store.readPoe2History(cfg, 'character');
          const sliced = rows.slice(-maxRows).reverse();
          return json({ game: 'poe2', kind: 'character', total: rows.length, count: sliced.length, rows: sliced });
        }
        const rows = store.readPoe2History(cfg, 'items');
        const filtered = rows.filter((row) => {
          if (args.itemKey && String(row.itemKey) !== String(args.itemKey)) return false;
          if (args.name && !String(row.typeLine || '').toLowerCase().includes(String(args.name).toLowerCase()) &&
              !String(row.name || '').toLowerCase().includes(String(args.name).toLowerCase())) return false;
          if (args.typeLine && !String(row.typeLine || '').toLowerCase().includes(String(args.typeLine).toLowerCase())) return false;
          return true;
        });
        const sliced = filtered.slice(-maxRows).reverse();
        return json({
          game: 'poe2',
          kind: 'item',
          total: filtered.length,
          count: sliced.length,
          filters: { itemKey: args.itemKey || null, name: args.name || null, typeLine: args.typeLine || null },
          events: sliced
        });
      }
      return json({ game: 'poe1', ...data.getHistory(cfg, args) });
    })
  );

  server.registerTool(
    'warehouse_query',
    {
      title: 'Warehouse SQL (PoE1 only, read-only)',
      description:
        'Run a single read-only SELECT/WITH query against the long-term PoE1 warehouse SQLite database. Tables: ' +
        'snapshots, characters, items, events, prices. PoE2 history is JSONL for now (use the history tool).',
      inputSchema: inputSchema({
        game: gameSchema,
        sql: z.string().describe('A single SELECT or WITH ... SELECT statement (no comments, no semicolons except a trailing one)'),
        limit: z.number().int().min(1).optional().describe('Max rows returned (default 200, capped by config maxRows)')
      })
    },
    safe(async (args = {}) => {
      if (args.game === 'poe2') {
        throw new Error('The PoE2 warehouse SQLite table is not built yet; use the history tool for local PoE2 changes.');
      }
      return json(queryWarehouse(loadConfig(), args));
    })
  );

  server.registerTool(
    'translate_names',
    {
      title: 'Translate item names CN -> EN (PoE1)',
      description:
        'Translate Chinese item/base/unique/gem names to English using the local PoE1 translation cache (PoeCharm CSV ' +
        'fallback). Does not translate mod lines. Names without a translation return en=null.',
      inputSchema: inputSchema({
        texts: z.array(z.string()).min(1).max(500).describe('Chinese names to translate')
      })
    },
    safe(async ({ texts } = {}) => {
      const cfg = loadConfig();
      let translate;
      try {
        translate = await import('../translate.mjs');
      } catch (error) {
        throw new Error('translate module is not available yet: ' + error.message);
      }
      const result = await translate.translateTexts(cfg, texts || []);
      return json(result);
    })
  );

  server.registerTool(
    'poe2_trade_item_pob_text',
    {
      title: 'PoE2 trade item CN -> English PoB2 item text (exact simulation input)',
      description:
        'Convert a Chinese PoE2 trade listing item (normalized poe-trade-mcp compact listing item: rarity/name/type/base/ilvl/properties/mods + ' +
        'implicit/crafted/fractured/enchant/rune channels and optional sockets/socketedItems) into English Path of Building 2 <Item> text, ready ' +
        "for pob-calc-mcp's pob_diff_item / pob_diff_bundles whole-build simulation. Uses the local PoE2 translator (bases/uniques/runes + CN->EN " +
        'mod templates); emits Rarity/name/base, defence & quality properties (Armour, Evasion Rating, Energy Shield, Runic Ward, Spirit), Sockets/Rune, ' +
        'Item Level, Implicits, explicit/crafted/fractured/enchant/rune mods and Corrupted. Returns { itemText, baseEn, translatedMods, untranslatedMods, ' +
        'unknownBase, warnings }. Untranslated CN mod lines are omitted from itemText and listed in untranslatedMods; an unknown base makes the text ' +
        'unparseable by PoB2 (unknownBase=true + warning).',
      inputSchema: inputSchema({
        item: z
          .object({
            rarity: z.union([z.string(), z.number()]).optional().describe("'rare'|'unique'|'magic'|'normal' (case-insensitive)"),
            name: z.string().optional().describe('CN item name (rare name may stay CN; unique names are translated)'),
            typeLine: z.string().optional().describe('CN base/type line from the trade listing'),
            baseType: z.string().optional().describe('CN base type'),
            type: z.string().optional().describe('poe-trade-mcp compact `type` alias'),
            base: z.string().optional().describe('poe-trade-mcp compact `base` alias'),
            ilvl: z.number().optional(),
            corrupted: z.boolean().optional(),
            sockets: z
              .any()
              .optional()
              .describe("PoB-style socket text ('S S' / 'R-G-B R'), string[], or raw trade socket objects ({group,attr,sColour} or {group,type:'rune'})"),
            implicitMods: z.array(z.any()).optional(),
            explicitMods: z.array(z.any()).optional(),
            fracturedMods: z.array(z.any()).optional(),
            craftedMods: z.array(z.any()).optional(),
            enchantMods: z.array(z.any()).optional(),
            runeMods: z.array(z.any()).optional(),
            modsCn: z.array(z.any()).optional().describe('Explicit-like fallback when explicitMods is absent'),
            mods: z.array(z.any()).optional().describe('Explicit-like fallback when explicitMods is absent'),
            properties: z.array(z.any()).optional().describe('Trade properties [{name,value}] or raw [{name,values}]'),
            socketedItems: z.array(z.any()).optional().describe('Optional socketed rune items [{name/baseType/typeLine,...}]')
          })
          .loose()
          .describe('Normalized poe-trade-mcp compact listing item (extra fields such as id/price/seller are allowed and ignored)')
      })
    },
    safe(async (args = {}) => {
      if (!args.item || typeof args.item !== 'object') {
        throw new Error('item is required (normalized poe-trade-mcp listing item)');
      }
      const cfg = loadConfig();
      const { convertTradeItemToPobText } = await import('../poe2/trade-item-text.mjs');
      return json(convertTradeItemToPobText(args.item, cfg));
    })
  );

  server.registerTool(
    'wealth',
    {
      title: 'Liquid currency wealth summary (unbound vs account-bound)',
      description:
        'Summarize tradable unbound currency (Divine/Chaos/Exalted/GCP/etc.) separately from account-bound currency ' +
        '(lockedToAccount=true) across all PoE1 stash tabs and MainInventory. Automatically falls back to the newest ' +
        'stash-bearing snapshot when the latest snapshot is character-only.',
      inputSchema: inputSchema({
        game: gameSchema,
        snapshot: snapshotSchema
      })
    },
    safe(async ({ game, snapshot } = {}) => {
      const g = game || 'poe1';
      if (g === 'poe2') {
        return json({
          game: 'poe2',
          supported: false,
          note: 'PoE2 WeGame API does not expose stash tabs; currency wealth is PoE1-only.'
        });
      }
      const cfg = loadConfig();
      return json(getWealthSummary(cfg, { snapshot }));
    })
  );
}

function resourceContent(uri, mimeType, text) {
  return {
    contents: [
      {
        uri: uri && typeof uri === 'object' && uri.href ? uri.href : String(uri),
        mimeType,
        text: String(text)
      }
    ]
  };
}

export function registerResources(server) {
  server.registerResource(
    'status',
    'poe1cn://status',
    { title: 'Pipeline status', description: 'JSON status of the PoE1 CN data pipeline', mimeType: 'application/json' },
    safe(async (uri) => resourceContent(uri, 'application/json', JSON.stringify(data.getStatus(loadConfig()), null, 2)))
  );

  server.registerResource(
    'latest-summary',
    'poe1cn://snapshot/latest/summary',
    { title: 'Latest PoE1 snapshot summary', description: 'normalized/summary.json of the latest PoE1 snapshot', mimeType: 'application/json' },
    safe(async (uri) => {
      const cfg = loadConfig();
      const id = latestSnapshotId(cfg);
      if (!id) throw new Error('No PoE1 snapshots yet');
      const summary = readSummary(cfg, id);
      if (!summary) throw new Error('No normalized summary for snapshot ' + id);
      return resourceContent(uri, 'application/json', JSON.stringify(summary, null, 2));
    })
  );

  server.registerResource(
    'latest-report',
    'poe1cn://report/latest',
    { title: 'Latest HTML report', description: 'Self-contained HTML report generated by the PoE1 pipeline', mimeType: 'text/html' },
    safe(async (uri) => {
      const cfg = loadConfig();
      const file = path.join(cfg.pipelineRoot, 'reports', 'latest.html');
      const stat = statOrNull(file);
      if (!stat) return resourceContent(uri, 'text/plain', 'No report generated yet. Use the report tool or the 一键更新并打开报告.bat script.');
      return resourceContent(uri, 'text/html', fs.readFileSync(file, 'utf8'));
    })
  );

  server.registerResource(
    'warehouse-schema',
    'poe1cn://schema/warehouse',
    { title: 'Warehouse schema', description: 'Tables and columns of the PoE1 warehouse SQLite database', mimeType: 'application/json' },
    safe(async (uri) => resourceContent(uri, 'application/json', JSON.stringify(warehouseSchema(), null, 2)))
  );

  server.registerResource(
    'poe2-status',
    'poe2cn://status',
    { title: 'PoE2 data status', description: 'JSON status of the PoE2 WeGame snapshot store and talent tree module', mimeType: 'application/json' },
    safe(async (uri) => {
      const cfg = loadConfig();
      return resourceContent(uri, 'application/json', JSON.stringify(await poe2Status(cfg), null, 2));
    })
  );

  server.registerResource(
    'poe2-latest-summary',
    'poe2cn://snapshot/latest/summary',
    { title: 'Latest PoE2 snapshot summary', description: 'normalized summary.json of the latest PoE2 WeGame snapshot', mimeType: 'application/json' },
    safe(async (uri) => {
      const cfg = loadConfig();
      const store = await poe2Store();
      const id = store.latestPoe2SnapshotId(cfg);
      if (!id) throw new Error('No PoE2 snapshots yet; run fetch_snapshot with game="poe2"');
      const snap = store.readPoe2Snapshot(cfg, id);
      return resourceContent(uri, 'application/json', JSON.stringify({ snapshotId: id, ...snap.summary }, null, 2));
    })
  );
}
