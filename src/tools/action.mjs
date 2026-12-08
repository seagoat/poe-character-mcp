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

const currencyToWealth = (currency) => ({
  divine: currency && currency.divine != null ? currency.divine : null,
  exalted: currency && currency.exalted != null ? currency.exalted : null,
  yesterdayDivine: currency && currency.yesterdayDivine != null ? currency.yesterdayDivine : null,
  yesterdayExalted: currency && currency.yesterdayExalted != null ? currency.yesterdayExalted : null,
  source: 'GetSeasonCurrencySummary'
});

const keyDataFromLive = (live) => ({
  life: live.life,
  mana: live.mana,
  spirit: live.spirit,
  rarity: live.rarity,
  movementVelocity: live.movementVelocity,
  evasion: live.evasion,
  evasionLabel: live.evasionLabel,
  evasionRate: live.evasionRate,
  evasionRateLabel: live.evasionRateLabel,
  resistances: live.resistances,
  damageIncrease: live.damageIncrease,
  skillLevelIncrease: live.skillLevelIncrease,
  attributes: live.attributes,
  skills: live.skills,
  source: 'GetRoleKeyData'
});

const maskCode = (value) => {
  const text = value == null ? '' : String(value);
  return text ? text.slice(0, 8) + '...' : null;
};

/**
 * Fetch one PoE2 role (by character channel) and persist the snapshot. Shared by
 * fetch_snapshot and poe2_add_character so the "add" flow can fetch immediately.
 */
async function fetchPoe2IntoStore(cfg, characterName) {
  const source = await import('../poe2/source.mjs');
  const store = await import('../poe2/store.mjs');
  const target = source.resolveShareTarget(cfg, characterName);
  const bundle = await source.fetchPoe2Bundle(cfg, {
    characterName: target.characterName,
    shareCode: target.shareCode
  });
  const saved = store.savePoe2Snapshot(cfg, bundle);
  const role = bundle.role || {};
  return {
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
    shareCodeUsed: maskCode(bundle.shareCodeUsed),
    shareCodeReturned: maskCode(bundle.shareCodeReturned),
    previousSnapshotId: saved.previousSnapshotId || null,
    warnings: bundle.warnings || []
  };
}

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
        const saved = await fetchPoe2IntoStore(cfg, args.characterName);
        return json({
          game: 'poe2',
          ok: true,
          snapshotId: saved.snapshotId,
          characterName: saved.characterName,
          counts: saved.counts,
          character: saved.character,
          shareCodeUsed: saved.shareCodeUsed,
          shareCodeReturned: saved.shareCodeReturned,
          previousSnapshotId: saved.previousSnapshotId,
          durationMs: Date.now() - started,
          warnings: saved.warnings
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
    'poe2_add_character',
    {
      title: 'Add a PoE2 character from a WeGame share link',
      description:
        'Register another PoE2 character channel: paste the WeGame companion share link (or its bare share_code) and the ' +
        'character name is detected from the API (GetRoleInfo) — pass characterName only to override it. The role is persisted ' +
        'under <poe2.root>/data/share_codes/roles.json (user state, survives upgrades) and appears in characters_list game=poe2. ' +
        'By default it also fetches the first snapshot for that role (~2-4 s).',
      inputSchema: {
        shareLink: z
          .string()
          .min(16)
          .describe("WeGame share link ('.../#/share/<code>' or '...?share_code=<code>') or the bare share_code value"),
        characterName: z
          .string()
          .optional()
          .describe('Optional override; normally omitted because the name comes back from GetRoleInfo'),
        fetch: z.boolean().optional().describe('Fetch a snapshot immediately (default true)'),
        accountName: z.string().optional().describe('Optional account label for display'),
        league: z.string().optional().describe('Optional league label (overrides the configured default)')
      }
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      if (!cfg.poe2.enabled) throw new Error('PoE2 is disabled in config (poe2.enabled=false / POE2_ENABLED=0)');
      if (!cfg.allowActions) {
        throw new Error('Actions are disabled (config.allowActions=false or POE1CN_ALLOW_ACTIONS=0). Read-only tools still work.');
      }
      const source = await import('../poe2/source.mjs');
      const probe = await source.probeShareCode(cfg, args.shareLink);
      const room = String(args.characterName || probe.characterName || '').trim();
      if (!room) throw new Error('GetRoleInfo returned no role name; pass characterName explicitly');
      const stored = source.upsertRole(cfg, {
        characterName: room,
        shareCode: probe.shareCode,
        accountName: args.accountName || probe.accountName,
        league: args.league || probe.league
      });
      const fetched = args.fetch === false ? null : await fetchPoe2IntoStore(cfg, room);
      return json({
        game: 'poe2',
        ok: true,
        characterName: room,
        detectedName: probe.characterName,
        level: probe.level,
        className: probe.className,
        shareCodeMasked: maskCode(stored.shareCode),
        registryFile: source.rolesRegistryPath(cfg),
        fetched: Boolean(fetched),
        ...(fetched
          ? {
              snapshotId: fetched.snapshotId,
              counts: fetched.counts,
              character: fetched.character,
              warnings: fetched.warnings
            }
          : {})
      });
    })
  );

  server.registerTool(
    'poe2_remove_character',
    {
      title: 'Remove a runtime-added PoE2 character',
      description:
        'Remove a character from the runtime role registry (data/share_codes/roles.json). Configured roles from ' +
        'config.poe2.shareCodes or the primary share code are not affected; snapshots stay on disk.',
      inputSchema: {
        characterName: z.string().min(1).describe('Character channel name to remove')
      }
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      const source = await import('../poe2/source.mjs');
      const room = String(args.characterName).trim();
      const removed = source.removeRole(cfg, room);
      return json({
        game: 'poe2',
        ok: true,
        characterName: room,
        removed,
        registryFile: source.rolesRegistryPath(cfg),
        ...(removed ? {} : { hint: '该角色不在运行期注册表里（可能来自 config.poe2.shareCodes 或主分享码）' })
      });
    })
  );

  server.registerTool(
    'poe2_wealth',
    {
      title: 'PoE2 season currency (divine / exalted orbs)',
      description:
        'PoE2 has no public stash/bag API, so the PoE1 "wealth = currency in stash" method does not apply. The WeGame ' +
        'companion API exposes per-role season currency totals (the divine/exalted numbers the helper page shows); this tool ' +
        'reads them from the newest snapshot, or asks the API live with live=true.',
      inputSchema: {
        characterName: z.string().optional().describe('PoE2 character channel (default: latest global PoE2 snapshot)'),
        snapshot: snapshotSchema,
        live: z.boolean().optional().describe('Query WeGame now instead of reading the newest snapshot (default false)')
      }
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      if (!cfg.poe2.enabled) throw new Error('PoE2 is disabled in config (poe2.enabled=false / POE2_ENABLED=0)');
      const store = await import('../poe2/store.mjs');
      const source = await import('../poe2/source.mjs');
      if (args.live) {
        if (!cfg.allowActions) {
          throw new Error('Actions are disabled (config.allowActions=false or POE1CN_ALLOW_ACTIONS=0).');
        }
        const live = await source.fetchSeasonCurrency(cfg, { characterName: args.characterName });
        return json({
          game: 'poe2',
          ok: true,
          live: true,
          snapshotId: null,
          characterName: live.characterName,
          level: live.level,
          className: live.className,
          wealth: currencyToWealth(live),
          fetchedAt: live.fetchedAt,
          warnings: live.warnings
        });
      }
      let snapshotId =
        args.snapshot && args.snapshot !== 'latest'
          ? args.snapshot
          : store.latestPoe2SnapshotId(cfg, { characterName: args.characterName });
      if (!snapshotId) throw new Error('No PoE2 snapshot yet for this character; fetch one first');
      let summary = store.readPoe2Snapshot(cfg, snapshotId).summary || {};
      const effectiveName = (summary.character && summary.character.name) || args.characterName || null;
      // Older snapshots predate the currency endpoint: fall back to the newest
      // snapshot of the same character that has it before asking the API.
      if (!summary.wealth && effectiveName) {
        const altId = store.latestPoe2SnapshotId(cfg, { characterName: effectiveName });
        if (altId && altId !== snapshotId) {
          const alt = store.readPoe2Snapshot(cfg, altId).summary || {};
          if (alt.wealth) {
            summary = alt;
            snapshotId = altId;
          }
        }
      }
      // Still nothing and actions are allowed: read the live season totals.
      if (!summary.wealth && cfg.allowActions) {
        const live = await source.fetchSeasonCurrency(cfg, { characterName: effectiveName || args.characterName });
        return json({
          game: 'poe2',
          ok: true,
          live: true,
          snapshotId,
          characterName: live.characterName,
          level: live.level,
          className: live.className,
          wealth: currencyToWealth(live),
          fetchedAt: live.fetchedAt,
          warnings: live.warnings
        });
      }
      return json({
        game: 'poe2',
        ok: true,
        live: false,
        snapshotId,
        characterName: (summary.character && summary.character.name) || args.characterName || null,
        level: (summary.character && summary.character.level) || null,
        className: (summary.character && summary.character.className) || null,
        league: (summary.character && summary.character.league) || null,
        wealth: summary.wealth || null,
        generatedAt: summary.generatedAt || null,
        fetchedAt: summary.fetchedAt || null,
        ...(summary.wealth
          ? {}
          : { hint: '该快照没有赛季通货数据（旧快照或接口未返回）；用 live=true 或重新抓取快照' })
      });
    })
  );

  server.registerTool(
    'poe2_key_data',
    {
      title: 'PoE2 official key stats (life/mana/evasion/resists/spirit/DPS)',
      description:
        'The "关键数据" card of the WeGame helper page for one role: life, mana, evasion value/rate, four resistances, ' +
        'spirit, rarity, movement speed, attributes and per-skill DPS. Reads the newest snapshot, falls back to the newest ' +
        'snapshot of that character that has the block, then to a live API read. Official helper numbers can differ from ' +
        'local PoB math (different snapshot moment / unbuffed panel values).',
      inputSchema: {
        characterName: z.string().optional().describe('PoE2 character channel (default: latest global PoE2 snapshot)'),
        snapshot: snapshotSchema,
        live: z.boolean().optional().describe('Query WeGame now instead of reading the newest snapshot (default false)')
      }
    },
    safe(async (args = {}) => {
      const cfg = loadConfig();
      if (!cfg.poe2.enabled) throw new Error('PoE2 is disabled in config (poe2.enabled=false / POE2_ENABLED=0)');
      const store = await import('../poe2/store.mjs');
      const source = await import('../poe2/source.mjs');
      if (args.live) {
        if (!cfg.allowActions) {
          throw new Error('Actions are disabled (config.allowActions=false or POE1CN_ALLOW_ACTIONS=0).');
        }
        const live = await source.fetchKeyData(cfg, { characterName: args.characterName });
        return json({ game: 'poe2', ok: true, live: true, snapshotId: null, characterName: live.characterName, level: live.level, className: live.className, keyData: keyDataFromLive(live), fetchedAt: live.fetchedAt });
      }
      let snapshotId =
        args.snapshot && args.snapshot !== 'latest'
          ? args.snapshot
          : store.latestPoe2SnapshotId(cfg, { characterName: args.characterName });
      if (!snapshotId) throw new Error('No PoE2 snapshot yet for this character; fetch one first');
      let summary = store.readPoe2Snapshot(cfg, snapshotId).summary || {};
      const effectiveName = (summary.character && summary.character.name) || args.characterName || null;
      if (!summary.keyData && effectiveName) {
        const altId = store.latestPoe2SnapshotId(cfg, { characterName: effectiveName });
        if (altId && altId !== snapshotId) {
          const alt = store.readPoe2Snapshot(cfg, altId).summary || {};
          if (alt.keyData) {
            summary = alt;
            snapshotId = altId;
          }
        }
      }
      if (!summary.keyData && cfg.allowActions) {
        const live = await source.fetchKeyData(cfg, { characterName: effectiveName || args.characterName });
        return json({ game: 'poe2', ok: true, live: true, snapshotId, characterName: live.characterName, level: live.level, className: live.className, keyData: keyDataFromLive(live), fetchedAt: live.fetchedAt });
      }
      return json({
        game: 'poe2',
        ok: true,
        live: false,
        snapshotId,
        characterName: (summary.character && summary.character.name) || args.characterName || null,
        level: (summary.character && summary.character.level) || null,
        className: (summary.character && summary.character.className) || null,
        keyData: summary.keyData || null,
        generatedAt: summary.generatedAt || null,
        ...(summary.keyData ? {} : { hint: '该快照没有官方面板数据（旧快照）；用 live=true 或重新抓取快照' })
      });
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
        open: z.boolean().optional().describe('Launch the PoB executable after exporting (PoE1 only, default false)'),
        mainSkill: z
          .string()
          .optional()
          .describe(
            'PoE2 only: build-intent main skill (CN or EN). Forces mainSocketGroup so DPS is computed for the skill the player actually plays (e.g. 烈焰爆破)'
          )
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
          characterName: args.characterName,
          mainSkill: args.mainSkill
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
