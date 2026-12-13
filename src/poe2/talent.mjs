// PoE2 passive tree parsing and talent resolution.
//
// Data source: the Path of Building PoE2 tree, which (unlike the PoE1
// tree.lua) ships as plain JSON at <cfg.poe2.treeDataDir>/tree.json. The
// current copy is <PoB-PoE2>/src/TreeData/0_5/tree.json: ~2.0 MB, 4914 nodes,
// 8 classes, 1623 groups, 431 nodes carrying an ascendancyName (22
// ascendancies) and 31 engine jewel-socket indexes (entries 0..30).
//
// Only the fields the MCP tools need are projected. The projection is cached
// as JSON under <cfg.cacheDir>/poe2-tree-<version>.json with a fingerprint of
// (format + source path + source size + source mtime); the cache write is
// atomic (tmp file + rename). A cold parse costs tens of milliseconds, a cache
// hit is one JSON.parse.
//
// resolveTalents() takes the raw WeGame companion payload (GetTalentTree
// hashes / specialisations.set1+set2 / skill_overrides / jewel_data, plus the
// GetJewels data) and returns allocated nodes with names and stat lines. It
// never throws: a missing tree file yields { available: false, error } and
// ids that are not in the tree land in the unknown array.
//
// Node id 1200 (an attribute picker) is the canonical skill_overrides example:
// the tree node has name "Attribute" and options Strength/Dexterity/
// Intelligence, while skill_overrides[1200] is the player's chosen option
// (for the real sample character: Intelligence, i.e. name/stats from the
// override). Those nodes therefore report both the tree `options` list and the
// selected `chosenOption`, and their top-level name/stats are the choice.
//
// Only Node.js built-ins are used and this source file is plain ASCII.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLuaSections } from '../tree.mjs';

export const TREE_CACHE_FORMAT = 1;

const SCRIPT_ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const TREE_FILE_NAME = 'tree.json';
const TREE_LUA_FILE_NAME = 'tree.lua';
const DEFAULT_TREE_DIR = 'E:/worksrc/PathOfBuildingCommunity/PathOfBuilding-PoE2/src/TreeData/0_5';
const DEFAULT_VERSION = '0_5';
const CACHE_PREFIX = 'poe2-tree-';

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function nowMs() {
  return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
}

function roundMs(value) {
  return Math.round(Number(value) * 100) / 100;
}

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function toArray(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((k) => /^\d+$/.test(k))
      .sort((a, b) => Number(a) - Number(b));
    return keys.map((k) => value[k]);
  }
  return [];
}

function stringArray(value) {
  const out = [];
  for (const entry of toArray(value)) {
    if (typeof entry === 'string') out.push(entry);
  }
  return out;
}

function errorMessage(error) {
  return error && error.message ? String(error.message) : String(error);
}

// cfg is the object returned by src/config.mjs loadConfig(); the PoE2 block is
// cfg.poe2. Reading the block defensively keeps callers (tests, ad-hoc probes)
// able to pass either the full config or a hand-built object.
function poe2Section(cfg) {
  if (cfg && typeof cfg === 'object' && cfg.poe2 && typeof cfg.poe2 === 'object') return cfg.poe2;
  return {};
}

// ---------------------------------------------------------------------------
// Path helpers (exported for tools/tests/diagnostics)
// ---------------------------------------------------------------------------

// <cacheDir> is resolved the same way config.mjs resolves it: absolute paths
// are kept, relative ones are resolved against the project root.
export function resolveCacheDir(cfg) {
  const raw = cfg && cfg.cacheDir != null && String(cfg.cacheDir).trim() !== ''
    ? String(cfg.cacheDir).trim()
    : path.join(SCRIPT_ROOT, 'cache');
  return path.isAbsolute(raw) ? raw : path.resolve(SCRIPT_ROOT, raw);
}

export function resolveTreeDir(cfg) {
  const section = poe2Section(cfg);
  let dir = section.treeDataDir != null ? String(section.treeDataDir).trim() : '';
  dir = dir.replace(/[\\/]+$/, '');
  if (!dir) dir = DEFAULT_TREE_DIR;
  if (/\.(?:json|lua)$/i.test(dir)) dir = path.dirname(dir);
  return path.resolve(dir);
}

export function treeVersion(cfg) {
  const base = path.basename(resolveTreeDir(cfg));
  const match = /^(\d+_\d+)/.exec(base);
  if (match) return match[1];
  const section = poe2Section(cfg);
  const explicit = section.treeVersion != null ? String(section.treeVersion).trim() : '';
  return explicit || DEFAULT_VERSION;
}

export function treeSourcePath(cfg) {
  const dir = resolveTreeDir(cfg);
  const jsonPath = path.join(dir, TREE_FILE_NAME);
  if (fs.existsSync(jsonPath)) return jsonPath;
  const luaPath = path.join(dir, TREE_LUA_FILE_NAME);
  if (fs.existsSync(luaPath)) return luaPath;
  return jsonPath;
}

export function treeCachePath(cfg) {
  return path.join(resolveCacheDir(cfg), CACHE_PREFIX + treeVersion(cfg) + '.json');
}

// ---------------------------------------------------------------------------
// Projection of the tree.json sections we keep
// ---------------------------------------------------------------------------

function projectOptions(rawOptions) {
  const list = toArray(rawOptions);
  if (list.length === 0) return null;
  const options = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    options.push({
      id: numberOrNull(raw.id),
      name: typeof raw.name === 'string' ? raw.name : '',
      stats: stringArray(raw.stats)
    });
  }
  return options.length > 0 ? options : null;
}

function projectNode(id, raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const node = {
    id,
    name: typeof source.name === 'string' ? source.name : '',
    stats: stringArray(source.stats),
    isNotable: source.isNotable === true,
    isKeystone: source.isKeystone === true,
    isJewelSocket: source.isJewelSocket === true,
    isAttribute: source.isAttribute === true,
    isAscendancyStart: source.isAscendancyStart === true,
    group: numberOrNull(source.group),
    orbit: numberOrNull(source.orbit),
    orbitIndex: numberOrNull(source.orbitIndex),
    skill: numberOrNull(source.skill)
  };
  const options = projectOptions(source.options);
  if (options) node.options = options;
  if (typeof source.ascendancyName === 'string' && source.ascendancyName !== '') {
    node.ascendancyName = source.ascendancyName;
  }
  const classesStart = stringArray(source.classesStart);
  if (classesStart.length > 0) node.classesStart = classesStart;
  if (typeof source.stringId === 'string' && source.stringId !== '') node.stringId = source.stringId;
  return node;
}

function projectClass(rawClass, fallbackIntegerId = null) {
  const source = rawClass && typeof rawClass === 'object' ? rawClass : {};
  const ascendancies = [];
  for (const rawAscendancy of toArray(source.ascendancies)) {
    if (!rawAscendancy || typeof rawAscendancy !== 'object') continue;
    const name = rawAscendancy.name != null
      ? String(rawAscendancy.name)
      : rawAscendancy.id != null ? String(rawAscendancy.id) : '';
    if (!name) continue;
    ascendancies.push({
      id: rawAscendancy.id != null ? String(rawAscendancy.id) : name,
      internalId: rawAscendancy.internalId != null ? String(rawAscendancy.internalId) : null,
      name
    });
  }
  return {
    name: typeof source.name === 'string' ? source.name : '',
    integerId: numberOrNull(source.integerId) ?? fallbackIntegerId,
    ascendancies
  };
}

function ascendancyNodesCount(nodes, counts) {
  if (counts && Number.isFinite(Number(counts.ascendancyNodes))) return Number(counts.ascendancyNodes);
  let total = 0;
  for (const node of nodes.values()) if (node.ascendancyName) total += 1;
  return total;
}

function buildTree(parsed, version, source) {
  const nodes = new Map();
  const rawNodes = parsed && parsed.nodes && typeof parsed.nodes === 'object' ? parsed.nodes : {};
  const counts = {
    nodes: 0,
    stats: 0,
    notables: 0,
    keystones: 0,
    jewelSockets: 0,
    attributes: 0,
    ascendancyNodes: 0,
    ascendancyStarts: 0,
    classes: 0,
    ascendancies: 0,
    jewelSlots: 0
  };
  for (const key of Object.keys(rawNodes)) {
    const id = Number(key);
    if (!Number.isFinite(id)) continue;
    const node = projectNode(id, rawNodes[key]);
    nodes.set(id, node);
    counts.nodes += 1;
    counts.stats += node.stats.length;
    if (node.isNotable) counts.notables += 1;
    if (node.isKeystone) counts.keystones += 1;
    if (node.isJewelSocket) counts.jewelSockets += 1;
    if (node.isAttribute) counts.attributes += 1;
    if (node.isAscendancyStart) counts.ascendancyStarts += 1;
    if (node.ascendancyName) counts.ascendancyNodes += 1;
  }

  const classes = [];
  const rawClasses = parsed && parsed.classes;
  if (Array.isArray(rawClasses)) {
    for (let idx = 0; idx < rawClasses.length; idx += 1) {
      const rawClass = rawClasses[idx];
      if (!rawClass || typeof rawClass !== 'object') continue;
      classes.push(projectClass(rawClass, idx));
    }
  } else if (rawClasses && typeof rawClasses === 'object') {
    for (const key of Object.keys(rawClasses).sort((a, b) => Number(a) - Number(b))) {
      const rawClass = rawClasses[key];
      if (!rawClass || typeof rawClass !== 'object') continue;
      classes.push(projectClass(rawClass, numberOrNull(key)));
    }
  }
  const ascendancies = new Map();
  for (const klass of classes) {
    for (const ascendancy of klass.ascendancies) {
      ascendancies.set(ascendancy.name, {
        id: ascendancy.id,
        name: ascendancy.name,
        class: klass.name,
        internalId: ascendancy.internalId
      });
    }
  }

  const jewelSlots = [];
  for (const rawId of toArray(parsed && parsed.jewelSlots)) {
    const id = numberOrNull(rawId);
    if (id != null) jewelSlots.push(id);
  }
  counts.classes = classes.length;
  counts.ascendancies = ascendancies.size;
  counts.jewelSlots = jewelSlots.length;

  return { version, source, nodes, classes, ascendancies, jewelSlots, counts };
}

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

function readCache(cachePath, source, version, stat) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  } catch {
    return null;
  }
  if (!data || data.format !== TREE_CACHE_FORMAT) return null;
  if (data.version !== version) return null;
  if (data.source !== source) return null;
  if (Number(data.sourceSize) !== stat.size) return null;
  if (Math.abs(Number(data.sourceMtimeMs) - stat.mtimeMs) > 0.5) return null;
  if (!Array.isArray(data.nodes)) return null;
  return data;
}

function writeCacheFile(cachePath, payload) {
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  const tmpPath = cachePath + '.tmp-' + process.pid;
  fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
  fs.renameSync(tmpPath, cachePath);
}

// ---------------------------------------------------------------------------
// loadTree / talentStatus
// ---------------------------------------------------------------------------

// Load the PoE2 passive tree. Results are cached on disk; pass
// { refresh: true } to force a cold re-parse. Throws when tree.json is
// missing/unreadable (callers that must not throw: resolveTalents,
// talentStatus).
export function loadTree(cfg, options = {}) {
  const started = nowMs();
  const version = treeVersion(cfg);
  const source = treeSourcePath(cfg);
  const cachePath = treeCachePath(cfg);
  let stat;
  try {
    stat = fs.statSync(source);
  } catch (error) {
    throw new Error(
      'PoE2 tree data not found: ' + source +
      ' (check config.poe2.treeDataDir, expected .../PathOfBuilding-PoE2/src/TreeData/' + version + '/tree.json)'
    );
  }
  if (!(options && options.refresh)) {
    const cached = readCache(cachePath, source, version, stat);
    if (cached) {
      const nodes = new Map();
      for (const node of cached.nodes) {
        if (node && Number.isFinite(Number(node.id))) nodes.set(Number(node.id), node);
      }
      const ascendancies = new Map();
      for (const ascendancy of Array.isArray(cached.ascendancies) ? cached.ascendancies : []) {
        if (ascendancy && typeof ascendancy.name === 'string') ascendancies.set(ascendancy.name, ascendancy);
      }
      return {
        version,
        source,
        nodes,
        classes: Array.isArray(cached.classes) ? cached.classes : [],
        ascendancies,
        jewelSlots: Array.isArray(cached.jewelSlots) ? cached.jewelSlots : [],
        counts: cached.counts || {},
        loadedFromCache: true,
        cachePath,
        loadedAt: cached.parsedAt || null,
        ms: roundMs(nowMs() - started)
      };
    }
  }

  const text = fs.readFileSync(source, 'utf8');
  const parsed = /\.lua$/i.test(source)
    ? parseLuaSections(text, ['classes', 'nodes', 'jewelSlots'])
    : JSON.parse(text);
  const tree = buildTree(parsed, version, source);
  const parsedAt = new Date().toISOString();
  try {
    writeCacheFile(cachePath, {
      format: TREE_CACHE_FORMAT,
      version,
      source,
      sourceSize: stat.size,
      sourceMtimeMs: stat.mtimeMs,
      parsedAt,
      counts: tree.counts,
      nodes: [...tree.nodes.values()],
      classes: tree.classes,
      ascendancies: [...tree.ascendancies.values()],
      jewelSlots: tree.jewelSlots
    });
  } catch {
    // A read-only cache directory must not break tree reads.
  }
  tree.loadedFromCache = false;
  tree.cachePath = cachePath;
  tree.loadedAt = parsedAt;
  tree.ms = roundMs(nowMs() - started);
  return tree;
}

// Lightweight status probe (never throws).
export function talentStatus(cfg) {
  const started = nowMs();
  const version = treeVersion(cfg);
  const source = treeSourcePath(cfg);
  try {
    const tree = loadTree(cfg);
    return {
      ok: true,
      version: tree.version,
      source: tree.source,
      nodeCount: tree.nodes.size,
      ascendancyNodeCount: ascendancyNodesCount(tree.nodes, tree.counts),
      classCount: tree.classes.length,
      ascendancyCount: tree.ascendancies.size,
      jewelSlots: tree.jewelSlots.length,
      cached: tree.loadedFromCache,
      loadedAt: tree.loadedAt,
      cachePath: tree.cachePath,
      ms: roundMs(nowMs() - started)
    };
  } catch (error) {
    return {
      ok: false,
      version,
      source,
      nodeCount: 0,
      ascendancyNodeCount: 0,
      classCount: 0,
      ascendancyCount: 0,
      jewelSlots: 0,
      cached: false,
      loadedAt: null,
      error: errorMessage(error),
      ms: roundMs(nowMs() - started)
    };
  }
}

// ---------------------------------------------------------------------------
// resolveTalents: raw GetTalentTree/GetJewels payload -> named allocated nodes
// ---------------------------------------------------------------------------

function toIdList(value, warnings, label) {
  if (value == null) return [];
  const list = Array.isArray(value) ? value : [value];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const id = Number(raw);
    if (!Number.isFinite(id)) {
      warnings.push(label + ': ignoring non-numeric node id ' + JSON.stringify(String(raw)));
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function normalizeOverrides(value, warnings) {
  const overrides = new Map();
  let source = value;
  if (source == null) return overrides;
  if (typeof source === 'string') {
    try {
      source = JSON.parse(source);
    } catch {
      warnings.push('skillOverrides: could not parse JSON string');
      return overrides;
    }
  }
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    warnings.push('skillOverrides: unsupported shape (expected object keyed by node id)');
    return overrides;
  }
  for (const key of Object.keys(source)) {
    const id = Number(key);
    if (!Number.isFinite(id)) {
      warnings.push('skillOverrides: ignoring non-numeric key ' + JSON.stringify(key));
      continue;
    }
    const entry = source[key];
    if (!entry || typeof entry !== 'object') continue;
    overrides.set(id, entry);
  }
  return overrides;
}

function profileOptionSource(override) {
  const stats = stringArray(override.stats);
  return {
    id: override.id != null ? override.id : null,
    name: typeof override.name === 'string' ? override.name : '',
    stats
  };
}

// Resolve one allocated node id into the public node shape. Returns null for
// ids that are not part of the tree. `applied` counts skill_overrides choices.
export function resolveTalentNode(tree, id, overrides) {
  const node = tree && tree.nodes ? tree.nodes.get(Number(id)) : null;
  if (!node) return null;
  const resolved = {
    id: node.id,
    name: node.name,
    stats: node.stats.slice(),
    isNotable: node.isNotable,
    isKeystone: node.isKeystone,
    isJewelSocket: node.isJewelSocket,
    isAttribute: node.isAttribute
  };
  if (node.ascendancyName) resolved.ascendancyName = node.ascendancyName;
  if (node.isAscendancyStart) resolved.isAscendancyStart = true;
  if (node.classesStart) resolved.classesStart = node.classesStart.slice();
  if (node.options) {
    resolved.options = node.options.map((option) => ({
      id: option.id,
      name: option.name,
      stats: option.stats.slice()
    }));
  }
  const override = overrides ? overrides.get(node.id) : null;
  if (override) {
    // An attribute picker node (isAttribute, or in principle a multiple-choice
    // node with options) replaces the tree name/stats with the chosen option.
    if (node.isAttribute || node.options) {
      const chosenOption = profileOptionSource(override);
      resolved.chosenOption = chosenOption;
      if (chosenOption.name) resolved.name = chosenOption.name;
      if (chosenOption.stats.length > 0) resolved.stats = chosenOption.stats.slice();
    }
  }
  return resolved;
}

function socketIndexFromId(socketId) {
  const match = /^PassiveJewel_(\d+)$/.exec(String(socketId == null ? '' : socketId));
  return match ? Number(match[1]) : null;
}

function projectJewel(rawJewel) {
  const jewel = rawJewel && typeof rawJewel === 'object' ? rawJewel : {};
  const mods = [];
  if (Array.isArray(jewel.mod_descriptions)) {
    for (const entry of jewel.mod_descriptions) {
      if (!entry || typeof entry !== 'object') continue;
      if (Array.isArray(entry.values)) {
        const text = entry.values.filter((value) => typeof value === 'string' && value !== '').join(' ');
        if (text) mods.push(text);
      } else if (typeof entry.text === 'string' && entry.text !== '') {
        mods.push(entry.text);
      }
    }
  }
  return {
    id: typeof jewel.id === 'string' ? jewel.id : null,
    name: typeof jewel.display_name === 'string' && jewel.display_name !== ''
      ? jewel.display_name
      : typeof jewel.name === 'string' ? jewel.name : null,
    baseType: typeof jewel.name === 'string' ? jewel.name : null,
    rarity: numberOrNull(jewel.rarity),
    level: numberOrNull(jewel.level),
    mods
  };
}

// Accept the weird shapes the companion API uses for GetJewels.jewel_data:
// a JSON string, a parsed array, or the whole response object.
function parseJewelsInput(value, warnings) {
  let source = value;
  if (source == null) return null;
  if (typeof source === 'string') {
    try {
      source = JSON.parse(source);
    } catch {
      warnings.push('jewels: could not parse the JSON string in jewel_data');
      return null;
    }
  }
  if (source && typeof source === 'object' && !Array.isArray(source) && source.jewel_data !== undefined) {
    let nested = source.jewel_data;
    if (typeof nested === 'string') {
      try {
        nested = JSON.parse(nested);
      } catch {
        warnings.push('jewels: could not parse response.jewel_data');
        return null;
      }
    }
    source = nested;
  }
  if (!Array.isArray(source)) {
    warnings.push('jewels: unsupported shape (expected array or JSON string)');
    return null;
  }
  return source;
}

function normalizeJewelData(rawJewelData, rawJewels, tree, warnings) {
  const entries = new Map();

  function ensureEntry(index, socketId) {
    let entry = entries.get(index);
    if (!entry) {
      entry = {
        socketIndex: index,
        socketId: socketId || 'PassiveJewel_' + index,
        nodeId: null
      };
      if (tree && Array.isArray(tree.jewelSlots) && index >= 0 && index < tree.jewelSlots.length) {
        entry.nodeId = tree.jewelSlots[index];
      }
      entries.set(index, entry);
    }
    return entry;
  }

  // GetTalentTree.jewel_data: { "<socketIndex>": { type, radius? } } (in this
  // data the type is a PoE2 jewel class such as JewelDiamond / JewelTimeless).
  let socketMap = rawJewelData;
  if (typeof socketMap === 'string') {
    try {
      socketMap = JSON.parse(socketMap);
    } catch {
      warnings.push('jewelData: could not parse the JSON string');
      socketMap = null;
    }
  }
  if (socketMap && typeof socketMap === 'object' && !Array.isArray(socketMap) &&
      socketMap.jewel_data !== undefined) {
    socketMap = socketMap.jewel_data;
    if (typeof socketMap === 'string') {
      try {
        socketMap = JSON.parse(socketMap);
      } catch {
        warnings.push('jewelData: could not parse jewel_data');
        socketMap = null;
      }
    }
  }
  if (Array.isArray(socketMap)) {
    for (const raw of socketMap) {
      if (!raw || typeof raw !== 'object') continue;
      const index = numberOrNull(raw.socketIndex != null ? raw.socketIndex : raw.socket_index);
      if (index == null) {
        warnings.push('jewelData: ignoring array entry without a numeric socketIndex');
        continue;
      }
      const entry = ensureEntry(index, raw.socketId != null ? raw.socketId : raw.socket_id);
      if (typeof raw.type === 'string') entry.type = raw.type;
      if (numberOrNull(raw.radius) != null) entry.radius = numberOrNull(raw.radius);
    }
  } else if (socketMap && typeof socketMap === 'object') {
    for (const key of Object.keys(socketMap)) {
      const index = Number(key);
      if (!Number.isFinite(index) || index < 0) {
        warnings.push('jewelData: ignoring non-numeric socket index ' + JSON.stringify(key));
        continue;
      }
      const value = socketMap[key];
      const entry = ensureEntry(index);
      if (typeof value === 'string') {
        entry.type = value;
      } else if (value && typeof value === 'object') {
        if (typeof value.type === 'string') entry.type = value.type;
        const radius = numberOrNull(value.radius);
        if (radius != null) entry.radius = radius;
      }
    }
  }

  // GetJewels.jewel_data entries: { socket_id: 'PassiveJewel_<n>', socket_name,
  // jewel: { id, display_name, name, rarity, level, mod_descriptions } }.
  const jewelList = parseJewelsInput(rawJewels, warnings);
  if (jewelList) {
    for (const raw of jewelList) {
      if (!raw || typeof raw !== 'object') {
        warnings.push('jewels: ignoring non-object entry');
        continue;
      }
      const index = socketIndexFromId(raw.socket_id);
      if (index == null) {
        warnings.push('jewels: ignoring entry with unparseable socket_id ' +
          JSON.stringify(String(raw.socket_id == null ? '' : raw.socket_id)));
        continue;
      }
      const entry = ensureEntry(index, raw.socket_id);
      if (typeof raw.socket_name === 'string' && raw.socket_name !== '') entry.socketName = raw.socket_name;
      if (raw.jewel && typeof raw.jewel === 'object') entry.jewel = projectJewel(raw.jewel);
    }
  }

  return [...entries.values()].sort((left, right) => left.socketIndex - right.socketIndex);
}

function emptyResult() {
  return {
    available: false,
    error: null,
    nodes: [],
    weaponSet1: [],
    weaponSet2: [],
    ascendancy: { nodes: [], byAscendancy: {}, classes: {} },
    unknown: [],
    jewelData: [],
    warnings: []
  };
}

// Resolve the raw WeGame companion payload into named allocated nodes.
//
// input: {
//   hashes, set1, set2,              // node ids (numbers or numeric strings)
//   specialisations: { set1, set2 }, // alternative to set1/set2
//   skillOverrides,                  // { "<nodeId>": { id, name, stats, ... } }
//   jewelData,                       // GetTalentTree.jewel_data socket map
//   jewels                           // GetJewels.jewel_data (string/array/response)
// }
// opts: passed to loadTree, e.g. { refresh: true }.
export function resolveTalents(cfg, input, opts) {
  const started = nowMs();
  const result = emptyResult();
  const warnings = [];
  let tree;
  try {
    tree = loadTree(cfg, opts || {});
  } catch (error) {
    result.error = errorMessage(error);
    result.version = treeVersion(cfg);
    result.warnings = warnings;
    result.ms = roundMs(nowMs() - started);
    return result;
  }
  result.available = true;
  result.version = tree.version;

  const source = input && typeof input === 'object' ? input : {};
  // Tolerate a full GetTalentTree response: { result, talent_tree }.
  let talent = source;
  if (!Array.isArray(talent.hashes) && talent.talent_tree && typeof talent.talent_tree === 'object') {
    talent = talent.talent_tree;
  }

  const specialisations = talent.specialisations && typeof talent.specialisations === 'object'
    ? talent.specialisations
    : {};
  const hashes = toIdList(talent.hashes, warnings, 'hashes');
  const set1 = toIdList(specialisations.set1 != null ? specialisations.set1 : talent.set1, warnings, 'set1');
  const set2 = toIdList(specialisations.set2 != null ? specialisations.set2 : talent.set2, warnings, 'set2');
  const overrides = normalizeOverrides(
    talent.skillOverrides != null ? talent.skillOverrides : talent.skill_overrides,
    warnings
  );

  const unknown = [];
  const unknownSeen = new Set();
  function resolveList(ids, listName) {
    const out = [];
    for (const id of ids) {
      const node = resolveTalentNode(tree, id, overrides);
      if (node) {
        out.push(node);
        continue;
      }
      if (!unknownSeen.has(id)) {
        unknownSeen.add(id);
        unknown.push({ id, source: listName });
      }
    }
    return out;
  }

  const nodes = resolveList(hashes, 'hashes');
  const weaponSet1 = resolveList(set1, 'set1');
  const weaponSet2 = resolveList(set2, 'set2');

  // Ascendancy passives are the resolved hashes that carry ascendancyName.
  const byAscendancy = {};
  const ascendancyClasses = {};
  const ascendancyNodes = [];
  for (const node of nodes) {
    if (!node.ascendancyName) continue;
    ascendancyNodes.push(node);
    if (!byAscendancy[node.ascendancyName]) byAscendancy[node.ascendancyName] = [];
    byAscendancy[node.ascendancyName].push(node);
  }
  for (const name of Object.keys(byAscendancy)) {
    const meta = tree.ascendancies.get(name);
    if (meta) ascendancyClasses[name] = meta.class;
    else warnings.push('ascendancyName ' + JSON.stringify(name) + ' is not listed in tree classes');
  }

  // skill_overrides whose node id is not in the tree at all are a data issue
  // (rather than just "not allocated") and are worth reporting.
  for (const id of overrides.keys()) {
    if (!tree.nodes.has(id)) warnings.push('skillOverrides: node ' + id + ' is not in the tree');
  }

  const jewelData = normalizeJewelData(
    source.jewelData != null ? source.jewelData
      : source.jewel_data != null ? source.jewel_data
        : talent.jewel_data,
    source.jewels != null ? source.jewels : null,
    tree,
    warnings
  );

  result.nodes = nodes;
  result.weaponSet1 = weaponSet1;
  result.weaponSet2 = weaponSet2;
  result.ascendancy = { nodes: ascendancyNodes, byAscendancy, classes: ascendancyClasses };
  result.unknown = unknown;
  result.jewelData = jewelData;
  result.warnings = warnings;
  if (unknown.length > 0) {
    warnings.push(unknown.length + ' allocated node id(s) not found in the tree (see unknown)');
  }
  result.counts = {
    nodes: nodes.length,
    weaponSet1: weaponSet1.length,
    weaponSet2: weaponSet2.length,
    ascendancyNodes: ascendancyNodes.length,
    unknown: unknown.length,
    jewelSockets: jewelData.length,
    overrides: overrides.size
  };
  result.ms = roundMs(nowMs() - started);
  return result;
}
