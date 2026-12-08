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
        characterName: z
          .string()
          .optional()
          .describe('Character channel (see characters_list). PoE1 selects the pipeline character; PoE2 selects a configured share-code role.'),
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
        const target = source.resolveShareTarget(cfg, args.characterName);
        const bundle = await source.fetchPoe2Bundle(cfg, {
          characterName: target.characterName,
          shareCode: target.shareCode
        });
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
          characterName: saved.characterName,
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
          previousSnapshotId: saved.previousSnapshotId || null,
          durationMs: Date.now() - started,
          warnings: bundle.warnings || []
        });
      }
      const result = await fetchSnapshot(cfg, args);
      // Record the two character dimensions the cloud payload has no table for
      // (socketed gems + allocated passive nodes) so the warehouse can explain a
      // DPS/defence change later. Best-effort: a failure never fails the fetch.
      if (result && result.ok && result.snapshotId) {
        try {
          const { ingestCharacterHistory } = await import('../history-ingest.mjs');
          const { archiveSupplementForSnapshot } = await import('../supplement.mjs');
          const history = await ingestCharacterHistory(cfg, { snapshots: [result.snapshotId] });
          const archived = archiveSupplementForSnapshot(cfg, result.snapshotId);
          result.history = {
            rows: history.rows,
            db: history.db ? (history.db.ok ? 'ok' : history.db.error || 'failed') : 'skipped',
            supplement: archived && archived.written ? archived.hash : 'none'
          };
        } catch (error) {
          result.warnings = [...(result.warnings || []), 'history ingest failed: ' + error.message];
        }
      }
      return json(result);
    })
  );

  server.registerTool(
    'history_ingest',
    {
      title: 'Ingest character dimension history (skills + passives) into the warehouse',
      description:
        'PoE1 only: the warehouse already records snapshots/items/events, but socketed gems (skill groups) and allocated ' +
        'passive nodes had no table, so a timeline could not explain a DPS/defence change. This extracts both from every ' +
        'snapshot that does not have them yet, appends data/warehouse/{skills,passives}.jsonl and runs the Python importer ' +
        '(tools/warehouse_db.py) incrementally. Idempotent per snapshotId; skips snapshots whose raw data is compressed.',
      inputSchema: {
        snapshots: z
          .array(z.string())
          .optional()
          .describe('Only ingest these snapshot ids (default: every snapshot that is still missing)'),
        importDb: z.boolean().optional().describe('Run the SQLite importer afterwards (default true)')
      }
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      const { ingestCharacterHistory } = await import('../history-ingest.mjs');
      return json(await ingestCharacterHistory(cfg, { snapshots: args.snapshots, importDb: args.importDb }));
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
      title: 'Export a Path of Building build (PoE1 & PoE2)',
      description:
        'Generate a PoB/PoB2 XML build file from a snapshot (English item names/mods via the local translation table) ' +
        'and merge saved character supplements (see character_supplement_set) afterwards. ' +
        'PoE1: runs the PowerShell exporter (~20-40 s). PoE2: runs the native JS PoB2 XML exporter (<1 s).',
      inputSchema: {
        game: z.enum(['poe1', 'poe2']).optional().describe('Game: poe1 (default) or poe2'),
        snapshot: snapshotSchema,
        characterName: z
          .string()
          .optional()
          .describe('Character channel (see characters_list); when set, snapshot defaults to that character\'s latest snapshot'),
        format: z.enum(['xml', 'json']).optional().describe('xml (default) for the installed PoB, json for dev-mode PoB (PoE1 only)'),
        open: z.boolean().optional().describe('Launch the PoB executable after exporting (PoE1 only, default false)')
      }
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      const game = args.game || 'poe1';
      if (game === 'poe2') {
        const fs = await import('node:fs');
        const { exportPoe2ToPobXml } = await import('../poe2/pob-export.mjs');
        const { mergeIntoPobFile } = await import('../supplement.mjs');
        const result = exportPoe2ToPobXml(cfg, {
          snapshot: args.snapshot,
          characterName: args.characterName
        });
        let supplements = null;
        if (result.ok && result.path) {
          try {
            supplements = mergeIntoPobFile(cfg, {
              game: 'poe2',
              filePath: result.path,
              snapshot: result.snapshotId,
              characterName: result.characterName
            });
            if (supplements.found && result.publishedTo && fs.existsSync(result.publishedTo)) {
              const copy = mergeIntoPobFile(cfg, {
                game: 'poe2',
                filePath: result.publishedTo,
                snapshot: result.snapshotId,
                characterName: result.characterName
              });
              supplements.published = { filePath: result.publishedTo, applied: copy.applied, skipped: copy.skipped };
            }
          } catch (error) {
            supplements = { found: false, error: error && error.message ? error.message : String(error) };
          }
        }
        return json({ ...result, supplements });
      }
      const { resolveSnapshotId } = await import('../paths.mjs');
      const resolvedSnapshot = resolveSnapshotId(cfg, args.snapshot, { characterName: args.characterName });
      const result = await runPobExport(cfg, { ...args, snapshot: resolvedSnapshot });
      result.snapshotId = resolvedSnapshot;
      result.characterName = args.characterName || null;
      // Merge the side table only for XML (PoB json is a dev-mode format) and
      // only when the export actually produced a file.
      let supplements = null;
      if (result.ok && result.path && (args.format || 'xml') === 'xml') {
        try {
          const fs = await import('node:fs');
          const { mergeIntoPobFile } = await import('../supplement.mjs');
          supplements = mergeIntoPobFile(cfg, { filePath: result.path, snapshot: resolvedSnapshot });
          // The pipeline also publishes a copy into the PoB Builds folder; the
          // build PoB actually opens is that copy, so it needs the merge too.
          const published = result.publishedTo;
          if (supplements.found && published && /\.xml$/i.test(published) && fs.existsSync(published)) {
            const copy = mergeIntoPobFile(cfg, { filePath: published, snapshot: resolvedSnapshot });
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
    safe(async (args = {}) => {
      const cfg = loadConfig();
      const result = await runImport(cfg, args);
      if (result.snapshotId) {
        try {
          const { listSnapshots, latestByCharacter } = await import('../paths.mjs');
          const entry = listSnapshots(cfg).find((row) => row && row.snapshotId === result.snapshotId);
          result.characterName = result.characterName || (entry && entry.characterName) || null;
          result.league = result.league || (entry && entry.league) || null;
          result.latestByCharacter = latestByCharacter(cfg);
        } catch {
          // best-effort enrichment only; the import itself already succeeded
        }
      }
      return json(result);
    })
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

  server.registerTool(
    'pob_metrics_record',
    {
      title: 'Record a PoB calculation sample for a snapshot',
      description:
        'PoE1 only: cache the numbers of a PoB calculation (DPS / EHP / life / ES / physical MaxHit / resistances) for a ' +
        'snapshot into the warehouse `metrics` table. Hosts call this right after a real calculation, so history curves can ' +
        "read the cached numbers instead of recomputing. One row per snapshot: a snapshot that already has a sample is left " +
        'untouched (re-record only after clearing the row).',
      inputSchema: {
        snapshot: snapshotSchema,
        characterName: z.string().optional(),
        source: z.string().optional().describe('Who produced it, e.g. synced_calc / backfill'),
        pobVersion: z.string().optional(),
        xmlHash: z.string().optional().describe('Hash of the exported XML, so a stale sample can be spotted'),
        metrics: z.object({
          dps: z.number().optional(),
          dpsSource: z.string().optional(),
          ehp: z.number().optional(),
          life: z.number().optional(),
          energyShield: z.number().optional(),
          physMaxHit: z.number().optional(),
          resistances: z
            .object({
              fire: z.number().optional(),
              cold: z.number().optional(),
              lightning: z.number().optional(),
              chaos: z.number().optional()
            })
            .optional()
        })
      }
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      const fs = await import('node:fs');
      const path = await import('node:path');
      const { readSummary, latestSnapshotId } = await import('../paths.mjs');
      const { historyWarehouseDir, runDbImport } = await import('../history-ingest.mjs');

      const snapshotId =
        args.snapshot && args.snapshot !== 'latest' ? String(args.snapshot) : latestSnapshotId(cfg);
      if (!snapshotId) throw new Error('无法确定快照：请传 snapshot');
      const summary = readSummary(cfg, snapshotId);
      const characterName =
        args.characterName || (summary && summary.character && summary.character.name) || null;
      const metrics = args.metrics || {};
      const res = metrics.resistances || {};
      const row = {
        snapshotId,
        time: (summary && summary.generatedAt) || null,
        characterName,
        source: args.source || 'manual',
        pobVersion: args.pobVersion || null,
        dps: metrics.dps ?? null,
        dpsSource: metrics.dpsSource || null,
        ehp: metrics.ehp ?? null,
        life: metrics.life ?? null,
        energyShield: metrics.energyShield ?? null,
        physMaxHit: metrics.physMaxHit ?? null,
        fireRes: res.fire ?? null,
        coldRes: res.cold ?? null,
        lightRes: res.lightning ?? null,
        chaosRes: res.chaos ?? null,
        xmlHash: args.xmlHash || null,
        recordedAt: new Date().toISOString()
      };
      const dir = historyWarehouseDir(cfg);
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, 'metrics.jsonl'), JSON.stringify(row) + '\n', 'utf8');
      const db = await runDbImport(cfg);
      return json({ ok: Boolean(db && db.ok), row, db: db && db.db ? db.db : db });
    })
  );
}
