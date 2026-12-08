// Supplementary character facts that the CN/WeGame API cannot return:
// spectres, Animate Guardian gear, grafts/mercenaries and hand-written mods.
// Stored per (game, characterName) and merged into the PoB XML on export.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { loadConfig } from '../config.mjs';
import {
  loadSupplement,
  saveSupplement,
  characterNameForSnapshot,
  supplementFile,
  supplementHistoryFile,
  readSupplementRevisions
} from '../supplement.mjs';
import { json, safe } from './util.mjs';

/** Node ids in every <Spec nodes="..."> of a PoB XML. */
function readSpecNodeIds(xml) {
  const ids = new Set();
  for (const match of xml.matchAll(/<Spec\b[^>]*?\bnodes="([^"]*)"/g)) {
    for (const part of match[1].split(',')) {
      const id = Number(part);
      if (Number.isInteger(id) && id > 0) ids.add(id);
    }
  }
  return ids;
}

/** PoB's builds folder, from the pipeline config (`pobBuildsDir`). */
function pobBuildsDir(cfg) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(cfg.pipelineRoot, 'config.json'), 'utf8'));
    return typeof raw.pobBuildsDir === 'string' ? raw.pobBuildsDir : null;
  } catch {
    return null;
  }
}

const gameSchema = z.enum(['poe1', 'poe2']).optional().describe('Game: poe1 (default) or poe2');

const characterSchema = z
  .string()
  .optional()
  .describe('Character name; default = the character in the latest snapshot');

const spectreSchema = z.union([
  z.string().describe('PoB minion id, e.g. Metadata/Monsters/...'),
  z.object({
    id: z.string().describe('PoB minion id (<Spectre id="..."/> must resolve in PoB data)'),
    name: z.string().optional().describe('Human-readable spectre name, informational only')
  })
]);

const entitiesSchema = z
  .object({
    spectres: z.array(spectreSchema).max(10).optional().describe('Raise Spectre list, in order'),
    animateGuardian: z
      .array(
        z.object({
          slot: z.string().optional().describe('PoB slot name, e.g. Helmet / Body Armour'),
          itemText: z.string().optional().describe('PoB item text block for that slot'),
          name: z.string().optional()
        })
      )
      .optional()
      .describe('Animate Guardian gear (stored; not written into the XML yet)'),
    grafts: z.array(z.any()).optional().describe('Graft / mercenary entities (stored only)'),
    mercenary: z.any().optional().describe('Mercenary description (stored only)'),
    weaponSetNotes: z.string().nullable().optional().describe('PoE2 Weapon Set I/II usage notes (stored only)'),
    spiritNotes: z.string().nullable().optional().describe('PoE2 Spirit reservation allocation notes (stored only)')
  })
  .describe('Cloud-API-missing entities');

export function registerSupplementTools(server) {
  server.registerTool(
    'character_supplement_get',
    {
      title: 'Get the saved character supplement',
      description:
        'Read the side table of facts the cloud API cannot return for a character (spectres, Animate Guardian gear, ' +
        'grafts/mercenary, custom modifiers, extra config inputs). Keyed by (game, characterName); survives new snapshots.',
      inputSchema: {
        game: gameSchema,
        characterName: characterSchema,
        snapshot: z.string().optional().describe('Snapshot used to resolve the character name (default: latest)')
      }
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      const game = args.game || 'poe1';
      const characterName = args.characterName || characterNameForSnapshot(cfg, args.snapshot);
      if (!characterName) throw new Error('Cannot resolve the character name: pass characterName explicitly.');
      const supplement = loadSupplement(cfg, { game, characterName });
      return json({
        ...supplement,
        file: supplementFile(cfg, game, characterName),
        empty: !supplement.updatedAt
      });
    })
  );

  server.registerTool(
    'character_supplement_set',
    {
      title: 'Save the character supplement',
      description:
        'Upsert the side table for a character. Only the sections you pass are changed. Spectres, customMods, config ' +
        'inputs, extraTreeNodes and Animate Guardian gear are merged into the PoB XML by pob_export (the guardian as ' +
        'its own <ItemSet> + skillMinionItemSet).',
      inputSchema: {
        game: gameSchema,
        characterName: characterSchema,
        snapshot: z.string().optional().describe('Snapshot used to resolve the character name (default: latest)'),
        entities: entitiesSchema.optional(),
        customMods: z
          .string()
          .optional()
          .describe('Free-form PoB custom modifiers, one per line (merged as a <CustomModifierBlock> body inside <ConfigSet>; real newlines, never &#10;)'),
        configInputs: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .optional()
          .describe('Extra PoB config inputs, e.g. {"enemyIsBoss":"Pinnacle","conditionStationary":true}'),
        extraTreeNodes: z
          .array(z.number().int())
          .optional()
          .describe(
            'Node ids to allocate in <Spec nodes> on export. Needed for cluster-jewel passives, whose PoB ids are ' +
              'dynamic (65536 + per-instance hash): open the build in PoB, allocate them, save, diff <Spec nodes> and ' +
              'store the added ids here. Pass [] to clear.'
          )
      }
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      const game = args.game || 'poe1';
      const characterName = args.characterName || characterNameForSnapshot(cfg, args.snapshot);
      if (!characterName) throw new Error('Cannot resolve the character name: pass characterName explicitly.');
      if (
        args.entities === undefined &&
        args.customMods === undefined &&
        args.configInputs === undefined &&
        args.extraTreeNodes === undefined
      ) {
        throw new Error('Nothing to save: pass entities, customMods, configInputs and/or extraTreeNodes.');
      }
      const saved = saveSupplement(cfg, {
        game,
        characterName,
        entities: args.entities,
        customMods: args.customMods,
        configInputs: args.configInputs,
        extraTreeNodes: args.extraTreeNodes
      });
      return json({
        ok: true,
        ...saved,
        file: supplementFile(cfg, game, characterName),
        counts: {
          spectres: saved.entities.spectres.length,
          animateGuardian: saved.entities.animateGuardian.length,
          grafts: saved.entities.grafts.length,
          customModLines: saved.customMods ? saved.customMods.split(/\r?\n/).filter(Boolean).length : 0,
          configInputs: Object.keys(saved.configInputs).length,
          extraTreeNodes: saved.extraTreeNodes.length
        }
      });
    })
  );

  server.registerTool(
    'character_supplement_history',
    {
      title: 'List saved supplement revisions',
      description:
        'The ground-truth entry for a snapshot history: manual facts the cloud API cannot return (spectres, Animate ' +
        'Guardian gear, grafts, custom modifiers, extraTreeNodes) are stored as one live file per character, and every ' +
        'save appends a revision (time, hash, counts, full payload). Use this to see when the manual data changed and to ' +
        'restore an earlier version.',
      inputSchema: {
        game: gameSchema,
        characterName: characterSchema,
        snapshot: z.string().optional().describe('Snapshot used to resolve the character name (default: latest)'),
        limit: z.number().int().min(1).max(200).optional().describe('Revisions to return, newest first (default 20)'),
        hash: z.string().optional().describe('Return the full payload of this revision hash'),
        includePayload: z.boolean().optional().describe('Include the full payload of every returned revision')
      }
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      const game = args.game || 'poe1';
      const characterName = args.characterName || characterNameForSnapshot(cfg, args.snapshot);
      const revisions = readSupplementRevisions(cfg, { characterName, limit: args.limit ?? 20 });
      const rows = revisions.map((revision) => ({
        updatedAt: revision.updatedAt ?? null,
        hash: revision.hash ?? null,
        spectres: Array.isArray(revision.entities?.spectres) ? revision.entities.spectres.length : 0,
        animateGuardian: Array.isArray(revision.entities?.animateGuardian)
          ? revision.entities.animateGuardian.length
          : 0,
        grafts: Array.isArray(revision.entities?.grafts) ? revision.entities.grafts.length : 0,
        customMods: typeof revision.customMods === 'string' && revision.customMods
          ? revision.customMods.split(/\r?\n/).filter(Boolean).length
          : 0,
        extraTreeNodes: Array.isArray(revision.extraTreeNodes) ? revision.extraTreeNodes.length : 0,
        payload: args.includePayload || (args.hash && revision.hash === args.hash) ? revision : undefined
      }));
      return json({
        ok: true,
        game,
        characterName,
        file: supplementHistoryFile(cfg),
        count: rows.length,
        rows
      });
    })
  );

  server.registerTool(
    'pob_capture_cluster_nodes',
    {
      title: 'Capture PoB-assigned cluster node ids into the supplement',
      description:
        'Cluster-jewel passives live at dynamic ids (65536 + a per-instance hash PoB computes at load), which neither the ' +
        'CN character API nor pob_export can produce, so PoB drops them. Workflow: pob_export, open the build in PoB ' +
        '(it allocates them), save, then call this tool — it diffs <Spec nodes> between the PoB file and our export, keeps ' +
        'the cluster ids (>= 65536) and stores them as extraTreeNodes so every later export allocates them automatically.',
      inputSchema: {
        game: gameSchema,
        characterName: characterSchema,
        snapshot: z.string().optional().describe('Snapshot used to resolve the character name (default: latest)'),
        pobXmlPath: z
          .string()
          .optional()
          .describe('Path of the PoB-saved build; default = <pipeline config pobBuildsDir>/<character>.xml'),
        replace: z
          .boolean()
          .optional()
          .describe('Replace extraTreeNodes instead of merging (use right after changing cluster jewels)')
      }
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      const game = args.game || 'poe1';
      const characterName = args.characterName || characterNameForSnapshot(cfg, args.snapshot);
      if (!characterName) throw new Error('Cannot resolve the character name: pass characterName explicitly.');

      const exportPath = path.join(cfg.pipelineRoot, 'pob', `${characterName}.xml`);
      if (!fs.existsSync(exportPath)) {
        throw new Error(`pob_export 产物不存在：${exportPath}（先跑一次 pob_export）`);
      }
      const buildsDir = pobBuildsDir(cfg);
      const pobPath = args.pobXmlPath || (buildsDir ? path.join(buildsDir, `${characterName}.xml`) : null);
      if (!pobPath) throw new Error('无法定位 PoB 保存的文件：传 pobXmlPath，或在 pipeline config.json 配 pobBuildsDir');
      if (!fs.existsSync(pobPath)) throw new Error(`PoB 文件不存在：${pobPath}`);

      const exportIds = readSpecNodeIds(fs.readFileSync(exportPath, 'utf8'));
      const pobIds = readSpecNodeIds(fs.readFileSync(pobPath, 'utf8'));
      const clusterIds = [...pobIds].filter((id) => id >= 65536).sort((a, b) => a - b);
      const added = clusterIds.filter((id) => !exportIds.has(id));

      if (clusterIds.length === 0) {
        return json({
          ok: false,
          reason: 'PoB 文件里没有任何星团节点（>= 65536）：先在 PoB 里点亮星团被动并保存',
          exportPath,
          pobPath
        });
      }

      const existing = loadSupplement(cfg, { game, characterName });
      const extraTreeNodes = args.replace
        ? clusterIds
        : [...new Set([...(existing.extraTreeNodes || []), ...clusterIds])].sort((a, b) => a - b);
      const saved = saveSupplement(cfg, { game, characterName, extraTreeNodes });

      return json({
        ok: true,
        game,
        characterName,
        added,
        extraTreeNodes: saved.extraTreeNodes,
        replaced: Boolean(args.replace),
        exportPath,
        pobPath,
        file: supplementFile(cfg, game, characterName)
      });
    })
  );
}
