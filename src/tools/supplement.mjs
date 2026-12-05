// Supplementary character facts that the CN/WeGame API cannot return:
// spectres, Animate Guardian gear, grafts/mercenaries and hand-written mods.
// Stored per (game, characterName) and merged into the PoB XML on export.
import { z } from 'zod';
import { loadConfig } from '../config.mjs';
import {
  loadSupplement,
  saveSupplement,
  characterNameForSnapshot,
  supplementFile
} from '../supplement.mjs';
import { json, safe } from './util.mjs';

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
    mercenary: z.any().optional().describe('Mercenary description (stored only)')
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
}
