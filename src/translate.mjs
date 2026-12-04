// CN -> EN item/base/unique/gem name lookup for the poe-character-mcp server.
//
// Data sources, highest priority first:
//   1. the pipeline translation cache (<pipelineRoot>/data/translate/cache):
//        base.txt / unique.txt / gem.txt
//      written by the PowerShell pipeline in "textmap-1" format
//      (one "CN=EN" line per entry, or "CN<TAB>EN" when a key is not
//      representable in the "=" form).
//   2. the PoeCharm zh-rCN two-column CSV tables
//      (<translationCsvDir>/Items_*.txt.csv, Uniques.txt.csv,
//       Items_Gems.txt.csv, Gems_data.txt.csv). Column order is EN,CN.
//
// The merged maps are cached as JSON under <cacheDir>/translate-names.json with
// a fingerprint over every source file (path + size + mtime). Missing/unreadable
// sources are tolerated: the cache falls back to whatever is available.
//
// Lookup normalises full-width brackets/colons/commas and whitespace (NFKC), and
// gem names additionally accept the support/awakened suffixes in both widths
// (the escaped CN suffix literals above).
// Foulborn uniques (for example the CN name below) are not part of the CSVs and
// therefore resolve to en=null instead of throwing.
//
// Only Node.js built-ins are used and the source file is plain ASCII.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const TRANSLATE_CACHE_FORMAT = 1;

const SCRIPT_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CACHE_FILE_NAME = 'translate-names.json';

// Gem name suffixes in CN ("support" and "awakened support"). Kept as unicode
// escapes so this file stays ASCII; the escaped literals are U+FF08 U+8F85
// U+FF09 and U+FF08 U+5F3A U+8F85 U+FF09.
const SUPPORT_SUFFIX = '(\u8F85)';
const AWAKENED_SUFFIX = '(\u5F3A\u8F85)';

const BASE_CSV_FILES = [
  'Items_Armour.txt.csv',
  'Items_Weapons.txt.csv',
  'Items_Accessories.txt.csv',
  'Items_Jewels.txt.csv',
  'Items_Flasks.txt.csv'
];
const UNIQUE_CSV_FILE = 'Uniques.txt.csv';
const GEM_CSV_FILES = ['Items_Gems.txt.csv', 'Gems_data.txt.csv'];
const PIPELINE_CACHE_FILES = ['base.txt', 'unique.txt', 'gem.txt'];
const PIPELINE_CACHE_META = 'table-meta.json';

function nowMs() {
  return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
}

// Resolve <cacheDir> exactly like config.mjs: relative values are relative to
// the project root (parent of src/).
export function resolveCacheDir(cfg) {
  const raw = cfg && cfg.cacheDir != null && String(cfg.cacheDir).trim() !== ''
    ? String(cfg.cacheDir).trim()
    : path.join(SCRIPT_ROOT, 'cache');
  return path.isAbsolute(raw) ? raw : path.resolve(SCRIPT_ROOT, raw);
}

export function translateCachePath(cfg) {
  return path.join(resolveCacheDir(cfg), CACHE_FILE_NAME);
}

export function pipelineTranslateCacheDir(cfg) {
  const root = cfg && cfg.pipelineRoot != null ? String(cfg.pipelineRoot) : '';
  if (!root) return path.join(SCRIPT_ROOT, '..');
  return path.join(path.resolve(root), 'data', 'translate', 'cache');
}

export function translationCsvDir(cfg) {
  const dir = cfg && cfg.translationCsvDir != null ? String(cfg.translationCsvDir) : '';
  return dir ? path.resolve(dir) : '';
}

// Normalise CN text so that full-width / half-width variants and stray
// whitespace map to the same key.
export function normalizeCn(text) {
  if (text == null) return '';
  let value = String(text);
  try {
    value = value.normalize('NFKC');
  } catch {
    // Node without ICU: fall back to the explicit replacements below.
  }
  return value.replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// Source readers
// ---------------------------------------------------------------------------

function readTextFile(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

// Parse a pipeline "textmap-1" cache file. Values escape backslashes in the
// "=" form; a file that needs TSV uses a tab separator instead.
export function parseTextMap(text) {
  const out = [];
  if (typeof text !== 'string' || text.length === 0) return out;
  const tsv = text.indexOf('\t') >= 0;
  for (const rawLine of text.split('\n')) {
    if (rawLine.length === 0) continue;
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) continue;
    if (tsv) {
      const tab = line.indexOf('\t');
      if (tab < 1) continue;
      out.push([line.slice(0, tab), line.slice(tab + 1)]);
    } else {
      const eq = line.indexOf('=');
      if (eq < 1) continue;
      const key = line.slice(0, eq);
      let value = line.slice(eq + 1);
      if (value.indexOf('\\') >= 0) value = value.replace(/\\\\/g, '\\');
      out.push([key, value]);
    }
  }
  return out;
}

// Parse one two-column CSV line; returns [en, cn] or null.
function splitCsvLine(line) {
  const fields = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
      continue;
    }
    if (ch === ',') {
      fields.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  fields.push(current);
  if (fields.length < 2) return null;
  return [fields[0].trim(), fields[1].trim()];
}

// Read a PoeCharm zh-rCN CSV (EN,CN, no header, UTF-8, quoted where needed).
export function readCsvPairs(file) {
  const text = readTextFile(file);
  if (text == null) return null;
  const clean = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
  const out = [];
  for (const rawLine of clean.split(/\r?\n/)) {
    if (rawLine.length === 0 || rawLine.trim().length === 0) continue;
    const pair = splitCsvLine(rawLine);
    if (!pair) continue;
    const en = pair[0];
    const cn = pair[1];
    if (en.length === 0 || cn.length === 0) continue;
    out.push([cn, en]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Map construction
// ---------------------------------------------------------------------------

function addUniqueKey(map, key, value) {
  if (!key || map.has(key)) return;
  map.set(key, value);
}

function stripGemSuffix(key) {
  if (key.endsWith(AWAKENED_SUFFIX)) return key.slice(0, key.length - AWAKENED_SUFFIX.length).trim();
  if (key.endsWith(SUPPORT_SUFFIX)) return key.slice(0, key.length - SUPPORT_SUFFIX.length).trim();
  return '';
}

// Add a gem entry plus its suffix-stripped alias (suffixed CN name -> base name).
function addGemEntry(map, key, value) {
  const normalized = normalizeCn(key);
  if (!normalized) return;
  addUniqueKey(map, normalized, value);
  const stripped = stripGemSuffix(normalized);
  if (stripped) addUniqueKey(map, stripped, value);
}

function listSourceFiles(cfg) {
  const cacheDir = pipelineTranslateCacheDir(cfg);
  const csvDir = translationCsvDir(cfg);
  const files = [];
  files.push({ type: 'pipeline-cache-readme', file: path.join(cacheDir, PIPELINE_CACHE_META) });
  for (const name of PIPELINE_CACHE_FILES) {
    files.push({ type: 'pipeline-cache', file: path.join(cacheDir, name) });
  }
  if (csvDir) {
    for (const name of BASE_CSV_FILES) files.push({ type: 'csv-base', file: path.join(csvDir, name) });
    files.push({ type: 'csv-unique', file: path.join(csvDir, UNIQUE_CSV_FILE) });
    for (const name of GEM_CSV_FILES) files.push({ type: 'csv-gem', file: path.join(csvDir, name) });
  }
  return files;
}

// Fingerprint every candidate source file (existing ones get size+mtime, absent
// ones are recorded so installing a file later invalidates the cache).
function fingerprintSources(files) {
  const hash = createHash('sha256');
  const sources = [];
  for (const entry of files) {
    let stat = null;
    try {
      stat = fs.statSync(entry.file);
    } catch {
      stat = null;
    }
    if (stat && stat.isFile()) {
      hash.update(entry.type + '|' + entry.file + '|' + stat.size + '|' + stat.mtimeMs + '\n');
      sources.push({ type: entry.type, file: entry.file, bytes: stat.size, mtimeMs: stat.mtimeMs });
    } else {
      hash.update(entry.type + '|' + entry.file + '|missing\n');
      sources.push({ type: entry.type, file: entry.file, missing: true });
    }
  }
  return { fingerprint: hash.digest('hex'), sources };
}

function buildMaps(files) {
  const base = new Map();
  const unique = new Map();
  const gem = new Map();
  const stats = { base: 0, unique: 0, gem: 0 };
  const cacheDir = path.dirname(files.find((entry) => entry.type === 'pipeline-cache').file);

  // 1) pipeline translation cache wins over CSV fallbacks.
  for (const name of PIPELINE_CACHE_FILES) {
    const file = path.join(cacheDir, name);
    const text = readTextFile(file);
    if (text == null) continue;
    const pairs = parseTextMap(text);
    if (name === 'base.txt') {
      for (const [key, en] of pairs) addUniqueKey(base, normalizeCn(key), en);
    } else if (name === 'unique.txt') {
      for (const [key, en] of pairs) addUniqueKey(unique, normalizeCn(key), en);
    } else {
      for (const [key, en] of pairs) addGemEntry(gem, key, en);
      // The pipeline cache already stores stripped aliases; the calls above
      // normalise both forms for callers that pass full-width input.
    }
  }

  // 2) PoeCharm CSV fallbacks fill only the gaps.
  for (const file of files) {
    if (!/^csv-/.test(file.type)) continue;
    const pairs = readCsvPairs(file.file);
    if (!pairs) continue;
    for (const [cn, en] of pairs) {
      if (file.type === 'csv-base') addUniqueKey(base, normalizeCn(cn), en);
      else if (file.type === 'csv-unique') addUniqueKey(unique, normalizeCn(cn), en);
      else addGemEntry(gem, cn, en);
    }
  }

  stats.base = base.size;
  stats.unique = unique.size;
  stats.gem = gem.size;
  return { base, unique, gem, counts: stats };
}

// ---------------------------------------------------------------------------
// Own cache
// ---------------------------------------------------------------------------

function mapsToJson(maps) {
  return {
    base: Object.fromEntries(maps.base),
    unique: Object.fromEntries(maps.unique),
    gem: Object.fromEntries(maps.gem)
  };
}

function mapsFromJson(data) {
  const base = new Map();
  const unique = new Map();
  const gem = new Map();
  if (data && data.base && typeof data.base === 'object') {
    for (const key of Object.keys(data.base)) base.set(key, data.base[key]);
  }
  if (data && data.unique && typeof data.unique === 'object') {
    for (const key of Object.keys(data.unique)) unique.set(key, data.unique[key]);
  }
  if (data && data.gem && typeof data.gem === 'object') {
    for (const key of Object.keys(data.gem)) gem.set(key, data.gem[key]);
  }
  return { base, unique, gem };
}

function readCache(cachePath, fingerprint) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  } catch {
    return null;
  }
  if (!data || data.format !== TRANSLATE_CACHE_FORMAT) return null;
  if (data.fingerprint !== fingerprint) return null;
  if (!data.maps || typeof data.maps !== 'object') return null;
  return data;
}

function writeCache(cachePath, payload) {
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  const tmpPath = cachePath + '.tmp-' + process.pid;
  fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
  fs.renameSync(tmpPath, cachePath);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function emptyMaps() {
  return {
    base: new Map(),
    unique: new Map(),
    gem: new Map(),
    meta: {
      sources: [],
      counts: { base: 0, unique: 0, gem: 0 },
      loadedAt: new Date().toISOString(),
      loadedFromCache: false,
      ms: 0,
      fingerprint: null,
      cachePath: null
    }
  };
}

function buildMeta(cfg, sources, counts, fingerprint, started, loadedFromCache) {
  return {
    sources,
    counts,
    loadedAt: new Date().toISOString(),
    loadedFromCache,
    ms: Math.round((nowMs() - started) * 100) / 100,
    fingerprint,
    cachePath: translateCachePath(cfg),
    pipelineCacheDir: pipelineTranslateCacheDir(cfg),
    csvDir: translationCsvDir(cfg) || null
  };
}

// Load the merged CN -> EN name maps (base / unique / gem). Pass {refresh:true}
// to bypass and rewrite the local cache.
export function loadNameMaps(cfg, options = {}) {
  const started = nowMs();
  const cachePath = translateCachePath(cfg);
  const files = listSourceFiles(cfg);
  const { fingerprint, sources } = fingerprintSources(files);
  if (!(options && options.refresh)) {
    const cached = readCache(cachePath, fingerprint);
    if (cached) {
      const maps = mapsFromJson(cached.maps);
      return {
        base: maps.base,
        unique: maps.unique,
        gem: maps.gem,
        meta: {
          ...(cached.meta || {}),
          sources: cached.meta && Array.isArray(cached.meta.sources) ? cached.meta.sources : sources,
          counts: cached.meta && cached.meta.counts ? cached.meta.counts : {
            base: maps.base.size,
            unique: maps.unique.size,
            gem: maps.gem.size
          },
          loadedAt: cached.builtAt || new Date().toISOString(),
          loadedFromCache: true,
          ms: Math.round((nowMs() - started) * 100) / 100,
          fingerprint,
          cachePath,
          pipelineCacheDir: pipelineTranslateCacheDir(cfg),
          csvDir: translationCsvDir(cfg) || null
        }
      };
    }
  }
  let built;
  try {
    built = buildMaps(files);
  } catch {
    return emptyMaps();
  }
  const meta = buildMeta(cfg, sources, built.counts, fingerprint, started, false);
  try {
    writeCache(cachePath, {
      format: TRANSLATE_CACHE_FORMAT,
      fingerprint,
      builtAt: meta.loadedAt,
      counts: built.counts,
      sources,
      meta: { sources, counts: built.counts },
      maps: mapsToJson(built)
    });
  } catch {
    // A read-only cache directory must not break translations.
  }
  return { base: built.base, unique: built.unique, gem: built.gem, meta };
}

function lookupGem(gem, key) {
  if (!gem || !(gem instanceof Map)) return null;
  if (gem.has(key)) return gem.get(key);
  const stripped = stripGemSuffix(key);
  if (stripped && gem.has(stripped)) return gem.get(stripped);
  return null;
}

function hasGemSuffix(key) {
  return key.endsWith(SUPPORT_SUFFIX) || key.endsWith(AWAKENED_SUFFIX);
}

// Translate a single CN name. Returns {input, en, kind} and never throws;
// unknown names (e.g. Foulborn uniques) come back with en=null, kind=null.
export function translateText(maps, text) {
  const input = text == null ? '' : String(text);
  const result = { input, en: null, kind: null };
  if (!maps || input.length === 0) return result;
  const key = normalizeCn(input);
  if (!key) return result;
  try {
    let en = null;
    if (hasGemSuffix(key)) {
      en = lookupGem(maps.gem, key);
      if (en != null) return { input, en, kind: 'gem' };
    }
    if (maps.unique && typeof maps.unique.get === 'function' && maps.unique.has(key)) {
      return { input, en: maps.unique.get(key), kind: 'unique' };
    }
    if (maps.base && typeof maps.base.get === 'function' && maps.base.has(key)) {
      return { input, en: maps.base.get(key), kind: 'base' };
    }
    en = lookupGem(maps.gem, key);
    if (en != null) return { input, en, kind: 'gem' };
    return result;
  } catch {
    return result;
  }
}

// Translate many CN names at once. Returns {results, unresolved, meta}.
export function translateTexts(cfg, texts) {
  const list = Array.isArray(texts) ? texts : [];
  let maps;
  try {
    maps = loadNameMaps(cfg);
  } catch {
    maps = emptyMaps();
  }
  const results = [];
  const unresolved = [];
  for (const text of list) {
    const translated = translateText(maps, text);
    results.push(translated);
    if (translated.en == null) unresolved.push(translated.input);
  }
  const meta = {
    ...maps.meta,
    total: results.length,
    translated: results.length - unresolved.length,
    unresolvedCount: unresolved.length
  };
  return { results, unresolved, meta };
}

// Lightweight status probe (never throws).
export function translateStatus(cfg) {
  const started = nowMs();
  try {
    const maps = loadNameMaps(cfg);
    return {
      ok: true,
      counts: maps.meta.counts,
      sources: maps.meta.sources,
      loadedAt: maps.meta.loadedAt,
      cached: Boolean(maps.meta.loadedFromCache),
      cachePath: maps.meta.cachePath,
      pipelineCacheDir: maps.meta.pipelineCacheDir,
      csvDir: maps.meta.csvDir,
      ms: Math.round((nowMs() - started) * 100) / 100
    };
  } catch (error) {
    return {
      ok: false,
      counts: { base: 0, unique: 0, gem: 0 },
      sources: [],
      loadedAt: null,
      cached: false,
      cachePath: translateCachePath(cfg),
      error: error && error.message ? error.message : String(error),
      ms: Math.round((nowMs() - started) * 100) / 100
    };
  }
}
