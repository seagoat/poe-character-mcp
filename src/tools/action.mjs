// Action MCP tools: they run the pipeline CLI on the local machine.
// Network access only happens inside fetch_snapshot / sync_translate; report,
// pob_export and import_bundle are fully local. Disabled when config.allowActions
// is false (POE1CN_ALLOW_ACTIONS=0).
import { z } from 'zod';
import { loadConfig } from '../config.mjs';
import { runReport, runPobExport, runImport, runSyncTranslate, fetchSnapshot } from '../ps.mjs';
import { json, safe } from './util.mjs';

const snapshotSchema = z
  .string()
  .optional()
  .describe('"latest" (default) or a snapshot id such as 20261202-124925');

export function registerActionTools(server) {
  server.registerTool(
    'fetch_snapshot',
    {
      title: 'Fetch a new snapshot (PoE1 network / PoE2 WeGame)',
      description:
        'Refreshes the local snapshot store. PoE1: fetches character/equipment/inventory/passives/all stash tabs from ' +
        'poe.game.qq.com using the pipeline POESESSID (40-90 s). PoE2: fetches role, equipment, skills, jewels, talent ' +
        'tree and profile from the public WeGame companion API (share link; no login needed, ~2-4 s).',
      inputSchema: {
        game: z.enum(['poe1', 'poe2']).optional().describe('Game: poe1 (default) or poe2'),
        noStash: z.boolean().optional().describe('PoE1 only: skip stash tabs (faster, no stash data)')
      }
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      if (args.game === 'poe2') {
        if (!cfg.poe2.enabled) throw new Error('PoE2 is disabled in config (poe2.enabled=false / POE2_ENABLED=0)');
        if (!cfg.allowActions) {
          throw new Error('Actions are disabled (config.allowActions=false or POE1CN_ALLOW_ACTIONS=0). Read-only tools still work.');
        }
        const started = Date.now();
        const source = await import('../poe2/source.mjs');
        const store = await import('../poe2/store.mjs');
        const bundle = await source.fetchPoe2Bundle(cfg);
        const saved = store.savePoe2Snapshot(cfg, bundle);
        const role = bundle.role || {};
        const mask = (value) => {
          const text = value == null ? '' : String(value);
          return text ? text.slice(0, 8) + '...' : null;
        };
        return json({
          game: 'poe2',
          ok: true,
          snapshotId: saved.snapshotId,
          counts: saved.counts,
          character: {
            name: role.name || null,
            level: role.level ?? null,
            className: role.class_name || null,
            accountName: role.account_name || null,
            leagueId: role.league_id || null,
            lastLoginTime: role.last_login_time || null
          },
          shareCodeUsed: mask(bundle.shareCodeUsed),
          shareCodeReturned: mask(bundle.shareCodeReturned),
          durationMs: Date.now() - started,
          warnings: bundle.warnings || []
        });
      }
      return json(await fetchSnapshot(cfg, args));
    })
  );

  server.registerTool(
    'report',
    {
      title: 'Regenerate the HTML report (PoE1)',
      description: 'PoE1 only: regenerate the self-contained HTML report for a snapshot (default: latest). Takes 20-40 s.',
      inputSchema: {
        snapshot: snapshotSchema,
        open: z.boolean().optional().describe('Open the report in the default browser (default false)')
      }
    },
    safe(async (args = {}) => json(await runReport(loadConfig(), args)))
  );

  server.registerTool(
    'pob_export',
    {
      title: 'Export a Path of Building build (PoE1)',
      description:
        'PoE1 only: generate a PoB build file from a snapshot (English item names/mods via the local translation table), ' +
        'publish it into the configured PoB Builds folder, and optionally launch PoB. Takes 20-40 s. ' +
        'Saved character supplements (see character_supplement_set) are merged into the XML afterwards: spectres and ' +
        'custom modifiers are written; Animate Guardian gear is reported but not written yet.',
      inputSchema: {
        snapshot: snapshotSchema,
        format: z.enum(['xml', 'json']).optional().describe('xml (default) for the installed PoB, json for dev-mode PoB'),
        open: z.boolean().optional().describe('Launch the PoB executable after exporting (default false)')
      }
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      const result = await runPobExport(cfg, args);
      // Merge the side table only for XML (PoB json is a dev-mode format) and
      // only when the export actually produced a file.
      let supplements = null;
      if (result.ok && result.path && (args.format || 'xml') === 'xml') {
        try {
          const fs = await import('node:fs');
          const { mergeIntoPobFile } = await import('../supplement.mjs');
          supplements = mergeIntoPobFile(cfg, { filePath: result.path, snapshot: args.snapshot });
          // The pipeline also publishes a copy into the PoB Builds folder; the
          // build PoB actually opens is that copy, so it needs the merge too.
          const published = result.publishedTo;
          if (supplements.found && published && /\.xml$/i.test(published) && fs.existsSync(published)) {
            const copy = mergeIntoPobFile(cfg, { filePath: published, snapshot: args.snapshot });
            supplements.published = { filePath: published, applied: copy.applied, skipped: copy.skipped };
          }
          if (supplements.found && args.open) {
            supplements.warning = 'PoB was launched by the pipeline before the merge; reopen the file to see the supplements.';
          }
        } catch (error) {
          supplements = { found: false, error: error && error.message ? error.message : String(error) };
        }
      }
      return json({ ...result, supplements });
    })
  );

  server.registerTool(
    'import_bundle',
    {
      title: 'Import a browser bookmarklet bundle (PoE1)',
      description:
        'PoE1 only: import a JSON bundle downloaded by the browser bookmarklet (poe1cn-browser-export-*.json) as a new ' +
        'snapshot. Works without any cookie; useful on machines without a POESESSID.',
      inputSchema: {
        path: z.string().describe('Absolute path to the bundle JSON file')
      }
    },
    safe(async (args = {}) => json(await runImport(loadConfig(), args)))
  );

  server.registerTool(
    'sync_translate',
    {
      title: 'Sync the translation catalog (PoE1, network)',
      description:
        'PoE1 only: refresh the local CN->EN translation catalog from the official trade data endpoints (3 conditional ' +
        'GETs; the server normally answers 304 so traffic is tiny). Falls back to the local cache on failure.',
      inputSchema: {
        force: z.boolean().optional().describe('Ignore the auto-sync age window'),
        offline: z.boolean().optional().describe('Do not use the network; report the local cache state only')
      }
    },
    safe(async (args = {}) => json(await runSyncTranslate(loadConfig(), args)))
  );
}
