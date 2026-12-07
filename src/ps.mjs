// Action bridge: run the PoE1 CN pipeline CLI (PoE1CN.ps1) as a child process.
// Long actions (fetch/report/pob/import/sync) stream their log to this process,
// which returns the tail plus the fields detected in the log. Secrets never
// appear here: session.txt is read by the pipeline itself.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readSummary } from './paths.mjs';

export function decodePowerShell(buffer) {
  const utf8 = buffer.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try {
    return new TextDecoder('gbk').decode(buffer);
  } catch {
    return utf8;
  }
}

function quotePs(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

// PowerShell named switches (-Snapshot, -Format, -NoStash…) must stay bare:
// quoting them turns them into positional string arguments and the call dies
// with PositionalParameterNotFound. Only values get quoted.
const PS_SWITCH = /^-[A-Za-z][A-Za-z0-9]*$/;

function quotePsArg(value) {
  const text = String(value);
  return PS_SWITCH.test(text) ? text : quotePs(text);
}

function buildCommand(scriptPath, verbArgs) {
  const parts = [
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
    '$OutputEncoding=[Text.Encoding]::UTF8',
    '& ' + quotePs(scriptPath) + (verbArgs.length ? ' ' + verbArgs.map(quotePsArg).join(' ') : '')
  ];
  return ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', parts.join('; ')];
}

function tailLines(text, count) {
  const lines = String(text).split(/\r?\n/).filter((line) => line.trim() !== '');
  return lines.slice(-count);
}

export function runPipeline(cfg, verbArgs, { timeoutMs } = {}) {
  if (!cfg.allowActions) {
    return Promise.reject(
      new Error('Actions are disabled (config.allowActions=false or POE1CN_ALLOW_ACTIONS=0). Read-only tools still work.')
    );
  }
  const scriptPath = path.join(cfg.pipelineRoot, 'PoE1CN.ps1');
  const args = buildCommand(scriptPath, verbArgs);
  const limit = timeoutMs || cfg.actionTimeoutMs;
  const started = Date.now();
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cfg.powershellExe, args, {
        cwd: cfg.pipelineRoot,
        windowsHide: true,
        env: { ...process.env, POE1CN_MCP: '1' }
      });
    } catch (error) {
      reject(new Error('Failed to start PowerShell: ' + error.message));
      return;
    }
    const chunks = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
    }, limit);
    child.stdout.on('data', (data) => chunks.push(data));
    child.stderr.on('data', (data) => chunks.push(data));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new Error('PowerShell process error: ' + error.message));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const output = decodePowerShell(Buffer.concat(chunks));
      resolve({
        ok: !timedOut && code === 0,
        exitCode: typeof code === 'number' ? code : null,
        timedOut,
        durationMs: Date.now() - started,
        output,
        logTail: tailLines(output, 60)
      });
    });
  });
}

function match(text, regex, group = 1) {
  const m = regex.exec(text);
  return m ? m[group] : null;
}

function collectWarnings(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^warning:/i.test(line))
    .map((line) => line.replace(/^warning:\s*/i, ''));
}

function collectCounts(text) {
  const out = {};
  const patterns = [
    ['equipment', /equipment\s*:\s*(\d+)/i],
    ['inventory', /inventory\s*:\s*(\d+)/i],
    ['treeJewels', /tree jewels\s*:\s*(\d+)/i],
    ['passiveNodes', /passive nodes\s*:\s*(\d+)/i],
    ['stashTabs', /^stash\s*:\s*(\d+)\s+tabs/im],
    ['stashTabFiles', /(\d+)\s+files/i],
    ['stashItems', /(\d+)\s+items\s*$/im],
    ['stashTabMetadata', /\((\d+)\s+named\)/i]
  ];
  for (const [key, regex] of patterns) {
    const value = match(text, regex);
    if (value != null) out[key] = Number(value);
  }
  return out;
}

export async function fetchSnapshot(cfg, { noStash = false, characterName } = {}) {
  const args = ['fetch'];
  if (noStash) args.push('-NoStash');
  if (characterName) args.push('-CharacterName', String(characterName));
  const run = await runPipeline(cfg, args);
  const snapshotId =
    match(run.output, /fetch done snapshot=([0-9]{8}-[0-9]{6})/i) ||
    match(run.output, /Snapshot saved:.*[\\/]([0-9]{8}-[0-9]{6})/i) ||
    match(run.output, /Snapshot:\s*([0-9]{8}-[0-9]{6})/i);
  // Fetching a specific character means "this is the character I'm playing now":
  // persist it into the pipeline config, otherwise the next fetch/validate falls
  // back to the old target and every downstream tool keeps the old character.
  let configUpdated = null;
  if (run.ok && snapshotId && characterName) {
    try {
      configUpdated = persistCharacterTarget(cfg, snapshotId, String(characterName));
    } catch (error) {
      configUpdated = { error: error instanceof Error ? error.message : String(error) };
    }
  }
  return {
    ok: run.ok && Boolean(snapshotId),
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    durationMs: run.durationMs,
    snapshotId,
    counts: collectCounts(run.output),
    character: match(run.output, /character\s*:\s*(.+)$/im),
    configUpdated,
    warnings: collectWarnings(run.output),
    logTail: run.logTail
  };
}

/** Write the fetched character back into <pipelineRoot>/config.json. */
function persistCharacterTarget(cfg, snapshotId, fallbackName) {
  const configFile = path.join(cfg.pipelineRoot, 'config.json');
  const conf = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  let name = fallbackName;
  let league = null;
  try {
    const summary = readSummary(cfg, snapshotId);
    if (summary?.character?.name) name = String(summary.character.name);
    league = summary?.league ?? summary?.character?.league ?? null;
  } catch {
    // keep the name we were given
  }
  const changed = conf.characterName !== name || (league && conf.league !== league);
  if (!changed) return { characterName: conf.characterName, league: conf.league ?? null, changed: false };
  conf.characterName = name;
  if (league) conf.league = league;
  fs.writeFileSync(configFile, JSON.stringify(conf, null, 2) + '\n', 'utf8');
  return { characterName: name, league: league ?? conf.league ?? null, changed: true };
}

export async function runReport(cfg, { snapshot, open = false } = {}) {
  const args = ['report'];
  if (snapshot) args.push('-Snapshot', String(snapshot));
  if (open) args.push('-Open');
  const run = await runPipeline(cfg, args);
  return {
    ok: run.ok,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    durationMs: run.durationMs,
    path: match(run.output, /Report:\s*(.+)$/im),
    logTail: run.logTail
  };
}

export async function runPobExport(cfg, { snapshot, format = 'xml', open = false } = {}) {
  const args = ['pob'];
  if (snapshot) args.push('-Snapshot', String(snapshot));
  if (format) args.push('-Format', String(format));
  if (open) args.push('-Open');
  const run = await runPipeline(cfg, args);
  const translatedPct = match(run.output, /mods translated\s+([0-9.]+)\s*%/i);
  return {
    ok: run.ok,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    durationMs: run.durationMs,
    path: match(run.output, /PoB export:\s*(.+?)\s*\(format/im),
    format: match(run.output, /\(format\s+([a-z]+)/i),
    translatedPct: translatedPct == null ? null : Number(translatedPct),
    publishedTo: match(run.output, /published to PoB Builds:\s*(.+)$/im),
    warnings: collectWarnings(run.output),
    logTail: run.logTail
  };
}

export async function runImport(cfg, { path: bundlePath } = {}) {
  if (!bundlePath) throw new Error('path is required');
  const run = await runPipeline(cfg, ['import', '-Path', String(bundlePath)]);
  return {
    ok: run.ok,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    durationMs: run.durationMs,
    snapshotId: match(run.output, /imported snapshot:\s*([0-9]{8}-[0-9]{6})/i),
    characterName: match(run.output, /imported character:\s*(.+)$/im),
    league: match(run.output, /imported league:\s*(.+)$/im),
    counts: collectCounts(run.output),
    warnings: collectWarnings(run.output),
    logTail: run.logTail
  };
}

export async function runSyncTranslate(cfg, { force = false, offline = false } = {}) {
  const args = ['sync-translate'];
  if (force) args.push('-Force');
  if (offline) args.push('-Offline');
  const run = await runPipeline(cfg, args);
  return {
    ok: run.ok,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    durationMs: run.durationMs,
    updated: Number(match(run.output, /updated=(\d+)/i) || 0),
    notModified: Number(match(run.output, /notModified=(\d+)/i) || 0),
    skippedReason: match(run.output, /skipped=([^\r\n]*)/i),
    logTail: run.logTail
  };
}
