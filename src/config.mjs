// Configuration for poe-character-mcp.
// Defaults live here; config.json (next to package.json) overrides them; a few
// environment variables override both. No secrets are stored here: the pipeline
// keeps the POESESSID in <pipelineRoot>/session.txt and this server never
// returns it to clients.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');

const DEFAULTS = {
  pipelineRoot: 'E:/worksrc/PathOfBuildingCommunity/_bdanalysis/poe1_cn',
  treeDataDir: 'D:/PoeCharm/PathOfBuildingCommunity-Portable/TreeData/3_30',
  translationCsvDir: 'D:/PoeCharm/Data/Translate/zh-rCN',
  cacheDir: path.join(ROOT, 'cache'),
  powershellExe: 'powershell.exe',
  actionTimeoutMs: 240000,
  allowActions: true,
  maxRows: 500,
  // Loopback port used to serve reports/*.html so the DSH sidebar browser (and
  // any browser) can render them instead of showing the HTML source.
  htmlServerPort: 5862,
  // PoE2 Tencent CN: character data comes from the public WeGame companion API
  // (share link), not from the website and not from the POESESSID. The share
  // code is fixed for the account's shared role link; the API also returns a
  // fresh share_code which is stored in data/share_code.txt as a fallback.
  poe2: {
    enabled: true,
    root: 'E:/worksrc/PathOfBuildingCommunity/_bdanalysis/poe2_cn',
    treeDataDir: 'E:/worksrc/PathOfBuildingCommunity/PathOfBuilding-PoE2/src/TreeData/0_5',
    shareCode: '4YtAvviQqXrmc5ZfkjyvX3JwJBxWapLBdgV-MPMLBSOrFaDslTBo_mzsRrpOnlun',
    // Optional multi-role map: { "<characterName>": "<shareCode>" }. The primary
    // character stays in characterName/shareCode above; entries here are extra
    // roles the account has shared (each gets its own snapshot channel).
    shareCodes: {},
    accountName: '布萊恩#5012',
    characterName: '黄瓜不',
    league: '周年庆巅峰挑战',
    shareCodeFile: '',
    fetchDelayMs: 300,
    timeoutMs: 30000
  }
};

function readJsonIfPresent(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function envOverrides() {
  const out = {};
  if (process.env.POE1CN_ROOT) out.pipelineRoot = process.env.POE1CN_ROOT;
  if (process.env.POE1CN_TREE_DIR) out.treeDataDir = process.env.POE1CN_TREE_DIR;
  if (process.env.POE1CN_CSV_DIR) out.translationCsvDir = process.env.POE1CN_CSV_DIR;
  if (process.env.POE1CN_CACHE_DIR) out.cacheDir = process.env.POE1CN_CACHE_DIR;
  if (process.env.POE1CN_PS) out.powershellExe = process.env.POE1CN_PS;
  if (process.env.POE1CN_ALLOW_ACTIONS === '0') out.allowActions = false;
  if (process.env.POE1CN_ACTION_TIMEOUT_MS) out.actionTimeoutMs = Number(process.env.POE1CN_ACTION_TIMEOUT_MS);
  if (process.env.POE1CN_MAX_ROWS) out.maxRows = Number(process.env.POE1CN_MAX_ROWS);
  if (process.env.POE_HTML_PORT) out.htmlServerPort = Number(process.env.POE_HTML_PORT);
  const poe2 = { ...(out.poe2 || {}) };
  if (process.env.POE2_ROOT) poe2.root = process.env.POE2_ROOT;
  if (process.env.POE2_TREE_DIR) poe2.treeDataDir = process.env.POE2_TREE_DIR;
  if (process.env.POE2_SHARE_CODE) poe2.shareCode = process.env.POE2_SHARE_CODE;
  if (process.env.POE2_SHARE_CODES) {
    try {
      const parsed = JSON.parse(process.env.POE2_SHARE_CODES);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) poe2.shareCodes = parsed;
    } catch {
      // ignore malformed env override; config.json remains authoritative
    }
  }
  if (process.env.POE2_LEAGUE) poe2.league = process.env.POE2_LEAGUE;
  if (process.env.POE2_ENABLED === '0') poe2.enabled = false;
  if (Object.keys(poe2).length) out.poe2 = poe2;
  return out;
}

/**
 * Values from the shared copilot home config ($POE_COPILOT_HOME/config.json,
 * default ~/.poe-copilot/config.json) written by poe-copilot scripts/setup.mjs.
 * Precedence: DEFAULTS < home config < this package's config.json < env.
 */
function homeOverrides() {
  const homeDir = process.env.POE_COPILOT_HOME || path.join(os.homedir(), '.poe-copilot');
  const home = readJsonIfPresent(path.join(homeDir, 'config.json')) || {};
  const out = {};
  if (typeof home.pipelineRoot === 'string' && home.pipelineRoot) out.pipelineRoot = home.pipelineRoot;
  if (typeof home.treeDataDir === 'string' && home.treeDataDir) out.treeDataDir = home.treeDataDir;
  if (typeof home.translateZhDir === 'string' && home.translateZhDir) out.translationCsvDir = home.translateZhDir;
  if (typeof home.dataDir === 'string' && home.dataDir) out.cacheDir = path.join(home.dataDir, 'character-mcp-cache');
  if (home.poe2 && typeof home.poe2 === 'object' && !Array.isArray(home.poe2)) out.poe2 = home.poe2;
  return out;
}

/**
 * Fallback for installs where the pipeline comes from node_modules
 * (poe1cn-pipeline is a git-ref dependency of the copilot bundle) instead of a
 * checkout pointed at by the home config.
 */
function packagePipelineRoot() {
  try {
    const pkgJson = createRequire(import.meta.url).resolve('poe1cn-pipeline/package.json');
    return path.dirname(pkgJson);
  } catch {
    return null;
  }
}

let cached = null;

export function loadConfig({ reload = false } = {}) {
  if (cached && !reload) return cached;
  const fileConfig = readJsonIfPresent(path.join(ROOT, 'config.json')) || {};
  const homeConf = homeOverrides();
  const cfg = { ...DEFAULTS, ...homeConf, ...fileConfig, ...envOverrides() };
  cfg.pipelineRoot = path.resolve(String(cfg.pipelineRoot));
  if (!fs.existsSync(path.join(cfg.pipelineRoot, 'PoE1CN.ps1'))) {
    const pkgRoot = packagePipelineRoot();
    if (pkgRoot) cfg.pipelineRoot = pkgRoot;
  }
  cfg.cacheDir = path.resolve(ROOT, String(cfg.cacheDir));
  cfg.treeDataDir = String(cfg.treeDataDir);
  cfg.translationCsvDir = String(cfg.translationCsvDir);
  cfg.maxRows = Math.max(1, Math.min(5000, Number(cfg.maxRows) || 500));
  cfg.actionTimeoutMs = Math.max(1000, Number(cfg.actionTimeoutMs) || 240000);
  cfg.htmlServerPort = Math.max(0, Math.min(65535, Number(cfg.htmlServerPort) || 5862));
  // Merge the PoE2 block field-by-field so config.json may override one field.
  cfg.poe2 = { ...DEFAULTS.poe2, ...(homeConf.poe2 || {}), ...(fileConfig.poe2 || {}), ...((envOverrides().poe2) || {}) };
  cfg.poe2.root = path.resolve(String(cfg.poe2.root));
  // A fresh install has no dev checkout: put the WeGame snapshot store under the home dir.
  const homeRoot = path.join(os.homedir(), '.poe-copilot');
  if (!fs.existsSync(cfg.poe2.root) && fs.existsSync(path.join(homeRoot, 'data', 'poe2_cn'))) {
    cfg.poe2.root = path.join(homeRoot, 'data', 'poe2_cn');
  }
  if (!fs.existsSync(cfg.poe2.root)) {
    // No data dir configured at all (first run): use the home dir, it is created on fetch.
    if (!process.env.PO2_ROOT_KEEP_DEV_PATH && !fs.existsSync(cfg.poe2.root)) {
      cfg.poe2.root = path.join(homeRoot, 'data', 'poe2_cn');
    }
  }
  if (!fs.existsSync(cfg.treeDataDir)) {
    const treeFallbacks = [
      path.join(homeRoot, 'pob', 'poe1', 'src', 'TreeData'),
      path.join(homeRoot, 'pob', 'poe1', 'TreeData')
    ];
    for (const base of treeFallbacks) {
      if (!fs.existsSync(base)) continue;
      const versions = fs
        .readdirSync(base)
        .filter((n) => /^3_\d+$/.test(n))
        .sort((a, b) => Number(b.split('_')[1]) - Number(a.split('_')[1]));
      if (versions.length) {
        cfg.treeDataDir = path.join(base, versions[0]);
        break;
      }
    }
  }
  if (!fs.existsSync(cfg.translationCsvDir)) {
    const autoTranslate = path.join(homeRoot, 'translate', 'zh-rCN');
    if (fs.existsSync(autoTranslate)) cfg.translationCsvDir = autoTranslate;
  }
  if (!fs.existsSync(cfg.poe2.treeDataDir)) {
    const base = path.join(homeRoot, 'pob', 'poe2', 'src', 'TreeData');
    if (fs.existsSync(base)) {
      const versions = fs
        .readdirSync(base)
        .filter((n) => /^0_\d+$/.test(n))
        .sort((a, b) => Number(b.split('_')[1]) - Number(a.split('_')[1]));
      if (versions.length) cfg.poe2.treeDataDir = path.join(base, versions[0]);
    }
  }
  cfg.poe2.treeDataDir = String(cfg.poe2.treeDataDir);
  cfg.poe2.fetchDelayMs = Math.max(0, Math.min(5000, Number(cfg.poe2.fetchDelayMs) || 300));
  cfg.poe2.timeoutMs = Math.max(1000, Number(cfg.poe2.timeoutMs) || 30000);
  if (!cfg.poe2.shareCodeFile) cfg.poe2.shareCodeFile = path.join(cfg.poe2.root, 'data', 'share_code.txt');
  if (!cfg.poe2.shareCodes || typeof cfg.poe2.shareCodes !== 'object') cfg.poe2.shareCodes = {};
  cached = cfg;
  return cfg;
}

export function ensureCacheDir(cfg = loadConfig()) {
  fs.mkdirSync(cfg.cacheDir, { recursive: true });
  return cfg.cacheDir;
}
