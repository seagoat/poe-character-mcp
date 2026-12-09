// Passive tree data from the local Path of Building TreeData copy.
//
// PoB ships the GGG passive tree as a generated Lua table
// (<treeDataDir>/tree.lua, ~2.2 MB, ~94k lines). This module contains a small,
// tolerant Lua-table subset parser that is only used to read the sections the
// MCP server needs:
//
//   alternate_ascendancies, classes, groups, nodes
//
// Everything else in the file (constants, jewelSlots, points, max_x, ...) is
// skipped without being materialised.
//
// The parsed result is cached as JSON under <cacheDir>/tree-<version>.json with
// a fingerprint of (source path + source mtime + source size). A cold parse is
// roughly a few hundred ms; a cache hit is a single JSON.parse.
//
// Only Node.js built-ins are used and the source file is plain ASCII.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TREE_CACHE_FORMAT = 2;

const SCRIPT_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TREE_FILE_NAME = 'tree.lua';
const DEFAULT_TREE_DIR = 'D:/PoeCharm/PathOfBuildingCommunity-Portable/TreeData/3_30';
const WANTED_TOP_KEYS = ['alternate_ascendancies', 'classes', 'groups', 'nodes'];

const NUMBER_RE = /-?(?:0[xX][0-9a-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/y;
const NAME_RE = /[A-Za-z_][A-Za-z0-9_]*/y;
const HEX2_RE = /^[0-9a-fA-F]{1,2}$/;
const HEX_CODE_RE = /^[0-9a-fA-F]+$/;

function nowMs() {
  return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

// Resolve <cacheDir> the same way config.mjs does: absolute paths are kept,
// relative ones are resolved against the project root (the parent of src/).
export function resolveCacheDir(cfg) {
  const raw = cfg && cfg.cacheDir != null && String(cfg.cacheDir).trim() !== ''
    ? String(cfg.cacheDir).trim()
    : path.join(SCRIPT_ROOT, 'cache');
  return path.isAbsolute(raw) ? raw : path.resolve(SCRIPT_ROOT, raw);
}

export function resolveTreeDir(cfg) {
  let dir = cfg && cfg.treeDataDir != null ? String(cfg.treeDataDir).trim() : '';
  dir = dir.replace(/[\\/]+$/, '');
  if (!dir) dir = DEFAULT_TREE_DIR;
  if (/\.lua$/i.test(dir)) dir = path.dirname(dir);
  return path.resolve(dir);
}

export function treeVersion(cfg) {
  const base = path.basename(resolveTreeDir(cfg));
  if (/^\d+_\d+/.test(base)) return base;
  const explicit = cfg && cfg.treeVersion != null ? String(cfg.treeVersion).trim() : '';
  return explicit || '3_30';
}

export function treeSourcePath(cfg) {
  return path.join(resolveTreeDir(cfg), TREE_FILE_NAME);
}

export function treeCachePath(cfg) {
  return path.join(resolveCacheDir(cfg), 'tree-' + treeVersion(cfg) + '.json');
}

// ---------------------------------------------------------------------------
// Tolerant Lua table subset parser
//
// Supported: tables (array, keyed and mixed parts), double/single quoted
// strings with Lua escapes (including backslash-newline continuation, \z,
// \ddd, \xHH, \u{XXXX}), long bracket strings/comments, decimal and hex
// numbers, booleans, nil, line comments (--...), long comments (--[[...]]).
// Unexpected input raises an Error with the source line number.
// ---------------------------------------------------------------------------

export class LuaTableParser {
  constructor(text) {
    this.text = String(text == null ? '' : text);
    this.pos = 0;
    this.length = this.text.length;
  }

  fail(message) {
    throw new Error('Lua parse error near line ' + this.lineAt(this.pos) + ': ' + message);
  }

  lineAt(pos) {
    let line = 1;
    const limit = Math.min(Math.max(pos, 0), this.length);
    for (let i = 0; i < limit; i++) {
      if (this.text.charCodeAt(i) === 10) line++;
    }
    return line;
  }

  // Long bracket opener ("[", "=" * level, "[") at pos, or -1.
  longBracketLevel(pos) {
    if (this.text.charCodeAt(pos) !== 91 /* [ */) return -1;
    let i = pos + 1;
    while (this.text.charCodeAt(i) === 61 /* = */) i++;
    if (this.text.charCodeAt(i) !== 91) return -1;
    return i - (pos + 1);
  }

  skipTrivia() {
    const text = this.text;
    while (this.pos < this.length) {
      const code = text.charCodeAt(this.pos);
      if (code === 32 || code === 9 || code === 10 || code === 13) {
        this.pos++;
        continue;
      }
      if (code === 45 /* - */ && text.charCodeAt(this.pos + 1) === 45) {
        this.pos += 2;
        const level = this.longBracketLevel(this.pos);
        if (level >= 0) {
          this.skipLongBracket(level);
        } else {
          while (this.pos < this.length && text.charCodeAt(this.pos) !== 10) this.pos++;
        }
        continue;
      }
      break;
    }
  }

  readName() {
    NAME_RE.lastIndex = this.pos;
    const match = NAME_RE.exec(this.text);
    if (!match) this.fail('expected a name');
    this.pos = NAME_RE.lastIndex;
    return match[0];
  }

  readNumber() {
    NUMBER_RE.lastIndex = this.pos;
    const match = NUMBER_RE.exec(this.text);
    if (!match) this.fail('expected a number');
    this.pos = NUMBER_RE.lastIndex;
    const raw = match[0];
    if (/^-?0[xX]/.test(raw)) {
      const negative = raw.charCodeAt(0) === 45;
      const body = negative ? raw.slice(3) : raw.slice(2);
      const value = parseInt(body, 16);
      return negative ? -value : value;
    }
    return Number(raw);
  }

  // Read one value; may throw on malformed input.
  readValue() {
    this.skipTrivia();
    if (this.pos >= this.length) this.fail('unexpected end of file');
    const text = this.text;
    const ch = text[this.pos];
    if (ch === '{') return this.readTable();
    if (ch === '"' || ch === "'") return this.readString(ch);
    if (ch === '[') {
      const level = this.longBracketLevel(this.pos);
      if (level >= 0) return this.readLongString(level);
      this.fail('unexpected "["');
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) return this.readNumber();
    if (/[A-Za-z_]/.test(ch)) {
      const name = this.readName();
      if (name === 'true') return true;
      if (name === 'false') return false;
      if (name === 'nil') return null;
      this.fail('unexpected name "' + name + '"');
    }
    this.fail('unexpected character ' + JSON.stringify(ch));
  }

  readLongString(level) {
    const start = this.pos + level + 2;
    const close = ']' + '='.repeat(level) + ']';
    const end = this.text.indexOf(close, start);
    if (end < 0) this.fail('unterminated long string');
    this.pos = end + close.length;
    return this.text.slice(start, end);
  }

  // Read a quoted string (quote is '"' or "'").
  readString(quote) {
    const text = this.text;
    const quoteCode = quote.charCodeAt(0);
    this.pos++;
    let out = '';
    while (this.pos < this.length) {
      const code = text.charCodeAt(this.pos);
      if (code === quoteCode) {
        this.pos++;
        return out;
      }
      if (code === 92 /* backslash */) {
        this.pos++;
        out += this.readEscape();
        continue;
      }
      out += text[this.pos];
      this.pos++;
    }
    this.fail('unterminated string');
  }

  readEscape() {
    const text = this.text;
    if (this.pos >= this.length) this.fail('unterminated escape');
    const ch = text[this.pos];
    switch (ch) {
      case 'n': this.pos++; return '\n';
      case 'r': this.pos++; return '\r';
      case 't': this.pos++; return '\t';
      case 'a': this.pos++; return '\x07';
      case 'b': this.pos++; return '\b';
      case 'f': this.pos++; return '\f';
      case 'v': this.pos++; return '\v';
      case '\\': this.pos++; return '\\';
      case '"': this.pos++; return '"';
      case "'": this.pos++; return "'";
      case '\n': this.pos++; return '\n';
      case '\r':
        this.pos++;
        if (text[this.pos] === '\n') this.pos++;
        return '\n';
      case 'z':
        this.pos++;
        while (this.pos < this.length) {
          const code = text.charCodeAt(this.pos);
          if (code === 32 || code === 9 || code === 10 || code === 13) this.pos++;
          else break;
        }
        return '';
      case 'x': {
        this.pos++;
        const hex = text.slice(this.pos, this.pos + 2);
        if (!HEX2_RE.test(hex)) this.fail('bad hex escape');
        this.pos += hex.length;
        return String.fromCharCode(parseInt(hex, 16));
      }
      case 'u': {
        this.pos++;
        if (text[this.pos] !== '{') this.fail('bad unicode escape');
        const end = text.indexOf('}', this.pos + 1);
        if (end < 0) this.fail('unterminated unicode escape');
        const hex = text.slice(this.pos + 1, end);
        if (!HEX_CODE_RE.test(hex)) this.fail('bad unicode escape');
        this.pos = end + 1;
        return String.fromCodePoint(parseInt(hex, 16));
      }
      default:
        if (ch >= '0' && ch <= '9') {
          let digits = '';
          while (digits.length < 3 && this.pos < this.length) {
            const code = text.charCodeAt(this.pos);
            if (code < 48 || code > 57) break;
            digits += text[this.pos];
            this.pos++;
          }
          return String.fromCharCode(parseInt(digits, 10));
        }
        this.pos++;
        return ch;
    }
  }

  readTable() {
    const text = this.text;
    if (text[this.pos] !== '{') this.fail('expected a table');
    this.pos++;
    const entries = [];
    let position = 0;
    let hasKeyed = false;
    for (;;) {
      this.skipTrivia();
      if (this.pos >= this.length) this.fail('unterminated table');
      const ch = text[this.pos];
      if (ch === '}') {
        this.pos++;
        break;
      }
      if (ch === ',' || ch === ';') {
        this.pos++;
        continue;
      }
      if (ch === '[') {
        this.pos++;
        const key = this.readValue();
        this.skipTrivia();
        if (text[this.pos] !== ']') this.fail('expected "]" after table key');
        this.pos++;
        this.skipTrivia();
        if (text[this.pos] !== '=') this.fail('expected "=" after table key');
        this.pos++;
        const value = this.readValue();
        entries.push({ key: String(key), value, positional: false });
        hasKeyed = true;
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        const save = this.pos;
        const name = this.readName();
        this.skipTrivia();
        if (text[this.pos] === '=') {
          this.pos++;
          const value = this.readValue();
          entries.push({ key: name, value, positional: false });
          hasKeyed = true;
          continue;
        }
        this.pos = save;
      }
      const value = this.readValue();
      position++;
      entries.push({ key: null, value, positional: true, index: position });
    }
    if (!hasKeyed) {
      const array = new Array(position);
      for (const entry of entries) array[entry.index - 1] = entry.value;
      return array;
    }
    const object = {};
    let arrayIndex = 0;
    for (const entry of entries) {
      if (entry.positional) {
        arrayIndex = entry.index;
        object[String(arrayIndex)] = entry.value;
      } else {
        object[entry.key] = entry.value;
      }
    }
    return object;
  }

  // Lightweight skip (no materialisation) for uninterested top-level sections.
  skipValue() {
    this.skipTrivia();
    if (this.pos >= this.length) this.fail('unexpected end of file');
    const text = this.text;
    const ch = text[this.pos];
    if (ch === '{') {
      this.skipTable();
      return;
    }
    if (ch === '"' || ch === "'") {
      this.skipString(ch);
      return;
    }
    if (ch === '[') {
      const level = this.longBracketLevel(this.pos);
      if (level >= 0) {
        this.skipLongBracket(level);
        return;
      }
      this.fail('unexpected "["');
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      this.readNumber();
      return;
    }
    if (/[A-Za-z_]/.test(ch)) {
      this.readName();
      return;
    }
    this.fail('unexpected character while skipping');
  }

  skipTable() {
    const text = this.text;
    this.pos++;
    let depth = 1;
    while (depth > 0) {
      if (this.pos >= this.length) this.fail('unterminated table while skipping');
      const ch = text[this.pos];
      if (ch === '{') {
        depth++;
        this.pos++;
        continue;
      }
      if (ch === '}') {
        depth--;
        this.pos++;
        continue;
      }
      if (ch === '-' && text[this.pos + 1] === '-') {
        this.pos += 2;
        const level = this.longBracketLevel(this.pos);
        if (level >= 0) this.skipLongBracket(level);
        else while (this.pos < this.length && text.charCodeAt(this.pos) !== 10) this.pos++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        this.skipString(ch);
        continue;
      }
      if (ch === '[') {
        const level = this.longBracketLevel(this.pos);
        if (level >= 0) {
          this.skipLongBracket(level);
          continue;
        }
      }
      this.pos++;
    }
  }

  skipString(quote) {
    const text = this.text;
    const quoteCode = quote.charCodeAt(0);
    this.pos++;
    while (this.pos < this.length) {
      const code = text.charCodeAt(this.pos);
      if (code === 92 /* backslash */) {
        this.pos++;
        if (text[this.pos] === '\r' && text[this.pos + 1] === '\n') this.pos += 2;
        else this.pos++;
        continue;
      }
      if (code === quoteCode) {
        this.pos++;
        return;
      }
      this.pos++;
    }
    this.fail('unterminated string while skipping');
  }

  skipLongBracket(level) {
    const close = ']' + '='.repeat(level) + ']';
    const start = this.pos + level + 2;
    const end = this.text.indexOf(close, start);
    if (end < 0) this.fail('unterminated long bracket');
    this.pos = end + close.length;
  }
}

// Parse the top-level table and materialise only the requested keys.
export function parseLuaSections(text, wantedKeys) {
  const wanted = new Set(wantedKeys);
  const parser = new LuaTableParser(text);
  parser.skipTrivia();
  if (parser.text.startsWith('return', parser.pos)) {
    parser.pos += 'return'.length;
  }
  parser.skipTrivia();
  const text2 = parser.text;
  if (text2[parser.pos] !== '{') parser.fail('expected top-level table');
  parser.pos++;
  const out = {};
  for (;;) {
    parser.skipTrivia();
    if (parser.pos >= parser.length) parser.fail('unterminated top-level table');
    const ch = text2[parser.pos];
    if (ch === '}') {
      parser.pos++;
      break;
    }
    if (ch === ',' || ch === ';') {
      parser.pos++;
      continue;
    }
    let key;
    if (ch === '[') {
      parser.pos++;
      key = parser.readValue();
      parser.skipTrivia();
      if (text2[parser.pos] !== ']') parser.fail('expected "]" after top-level key');
      parser.pos++;
    } else if (/[A-Za-z_]/.test(ch)) {
      key = parser.readName();
    } else {
      parser.fail('unexpected character in top-level table');
    }
    parser.skipTrivia();
    if (text2[parser.pos] !== '=') parser.fail('expected "=" after top-level key');
    parser.pos++;
    const keyText = String(key);
    if (wanted.has(keyText)) out[keyText] = parser.readValue();
    else parser.skipValue();
  }
  return out;
}

// Parse a complete Lua table (used by tests and ad-hoc tooling).
export function parseLuaTable(text) {
  const parser = new LuaTableParser(text);
  parser.skipTrivia();
  if (parser.text.startsWith('return', parser.pos)) parser.pos += 'return'.length;
  return parser.readValue();
}

// ---------------------------------------------------------------------------
// Tree projection
// ---------------------------------------------------------------------------

function numberOrNull(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function stringArray(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    if (typeof entry === 'string') out.push(entry);
    else if (typeof entry === 'number' || typeof entry === 'boolean') out.push(String(entry));
  }
  return out;
}

function numberArray(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    const parsed = numberOrNull(entry);
    if (parsed != null) out.push(parsed);
  }
  return out;
}

function normalizeGroup(id, raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const group = {
    id,
    x: numberOrNull(source.x),
    y: numberOrNull(source.y),
    orbits: numberArray(source.orbits),
    nodes: numberArray(source.nodes)
  };
  if (source.background && typeof source.background === 'object') {
    group.background = source.background.image != null ? String(source.background.image) : null;
    group.backgroundHalf = source.background.isHalfImage === true;
  }
  if (source.isProxy === true) group.isProxy = true;
  return group;
}

// groups is a map keyed by the same integers node.group uses. Most groups are
// positional (1..N) but the file also carries a few keyed groups with large
// explicit ids, so a Map is the only lossless representation.
function buildGroups(rawGroups) {
  const groups = new Map();
  if (Array.isArray(rawGroups)) {
    for (let index = 0; index < rawGroups.length; index++) {
      groups.set(index + 1, normalizeGroup(index + 1, rawGroups[index]));
    }
    return groups;
  }
  if (rawGroups && typeof rawGroups === 'object') {
    for (const key of Object.keys(rawGroups)) {
      const id = Number(key);
      if (!Number.isFinite(id)) continue;
      groups.set(id, normalizeGroup(id, rawGroups[key]));
    }
  }
  return groups;
}

function ascendancyStats(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const effect = numberOrNull(entry.effect);
    out.push({ effect, stats: stringArray(entry.stats) });
  }
  return out;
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
    isMastery: source.isMastery === true,
    group: numberOrNull(source.group),
    orbit: numberOrNull(source.orbit),
    orbitIndex: numberOrNull(source.orbitIndex)
  };
  // Adjacency is needed to draw the tree; the ids are quoted strings in tree.lua.
  const links = new Set();
  for (const key of ['in', 'out']) {
    for (const value of stringArray(source[key])) {
      const id = Number(value);
      if (Number.isFinite(id)) links.add(id);
    }
  }
  node.connections = [...links];
  if (typeof source.ascendancyName === 'string' && source.ascendancyName !== '') {
    node.ascendancyName = source.ascendancyName;
  }
  if (Array.isArray(source.masteryEffects)) {
    const effects = ascendancyStats(source.masteryEffects);
    if (effects.length > 0) node.masteryEffects = effects;
  }
  return node;
}

function buildTree(parsed, version, source) {
  const nodes = new Map();
  const rawNodes = parsed && parsed.nodes && typeof parsed.nodes === 'object' ? parsed.nodes : {};
  let statsCount = 0;
  let notableCount = 0;
  let keystoneCount = 0;
  let jewelSocketCount = 0;
  let masteryCount = 0;
  for (const key of Object.keys(rawNodes)) {
    const id = Number(key);
    if (!Number.isFinite(id)) continue;
    const node = projectNode(id, rawNodes[key]);
    statsCount += node.stats.length;
    if (node.isNotable) notableCount++;
    if (node.isKeystone) keystoneCount++;
    if (node.isJewelSocket) jewelSocketCount++;
    if (node.isMastery) masteryCount++;
    nodes.set(id, node);
  }
  const groups = buildGroups(parsed && parsed.groups);
  const classes = Array.isArray(parsed && parsed.classes) ? parsed.classes : [];
  const alternate = Array.isArray(parsed && parsed.alternate_ascendancies)
    ? parsed.alternate_ascendancies
    : [];
  const ascendancies = [];
  for (const klass of classes) {
    if (!klass || typeof klass !== 'object') continue;
    const className = typeof klass.name === 'string' ? klass.name : '';
    const list = Array.isArray(klass.ascendancies) ? klass.ascendancies : [];
    for (const ascendancy of list) {
      if (!ascendancy || typeof ascendancy !== 'object') continue;
      ascendancies.push({
        id: String(ascendancy.id != null ? ascendancy.id : ascendancy.name != null ? ascendancy.name : ''),
        name: String(ascendancy.name != null ? ascendancy.name : ascendancy.id != null ? ascendancy.id : ''),
        class: className,
        alternate: false
      });
    }
  }
  for (const ascendancy of alternate) {
    if (!ascendancy || typeof ascendancy !== 'object') continue;
    ascendancies.push({
      id: String(ascendancy.id != null ? ascendancy.id : ascendancy.name != null ? ascendancy.name : ''),
      name: String(ascendancy.name != null ? ascendancy.name : ascendancy.id != null ? ascendancy.id : ''),
      class: null,
      alternate: true
    });
  }
  return {
    version,
    source,
    nodes,
    groups,
    classes,
    ascendancies,
    counts: {
      nodes: nodes.size,
      stats: statsCount,
      notables: notableCount,
      keystones: keystoneCount,
      jewelSockets: jewelSocketCount,
      masteries: masteryCount,
      groups: groups.size,
      classes: classes.length,
      ascendancies: ascendancies.length
    }
  };
}

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

function cacheKeyMatches(cachePath, source, version, stat) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  } catch {
    return null;
  }
  if (!data || data.format !== TREE_CACHE_FORMAT) return null;
  if (data.version !== version) return null;
  if (data.source !== source) return null;
  if (data.sourceSize !== stat.size) return null;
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
// Public API
// ---------------------------------------------------------------------------

// Load the passive tree. Results are cached on disk; pass {refresh:true} to
// force a cold re-parse.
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
      'PoB tree data not found: ' + source +
      ' (check config.treeDataDir, e.g. D:/PoeCharm/PathOfBuildingCommunity-Portable/TreeData/' +
      version + ')'
    );
  }
  if (!(options && options.refresh)) {
    const cached = cacheKeyMatches(cachePath, source, version, stat);
    if (cached) {
      const groups = new Map();
      for (const group of Array.isArray(cached.groups) ? cached.groups : []) {
        if (group && Number.isFinite(Number(group.id))) groups.set(Number(group.id), group);
      }
      return {
        version,
        source,
        nodes: new Map(cached.nodes.map((node) => [Number(node.id), node])),
        groups,
        classes: Array.isArray(cached.classes) ? cached.classes : [],
        ascendancies: Array.isArray(cached.ascendancies) ? cached.ascendancies : [],
        counts: cached.counts || {},
        loadedFromCache: true,
        cachePath,
        loadedAt: cached.parsedAt || null,
        ms: Math.round((nowMs() - started) * 100) / 100
      };
    }
  }
  const text = fs.readFileSync(source, 'utf8');
  const parsed = parseLuaSections(text, WANTED_TOP_KEYS);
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
      groups: [...tree.groups.values()],
      classes: tree.classes,
      ascendancies: tree.ascendancies
    });
  } catch {
    // A read-only cache directory must not break tree reads.
  }
  tree.loadedFromCache = false;
  tree.cachePath = cachePath;
  tree.loadedAt = parsedAt;
  tree.ms = Math.round((nowMs() - started) * 100) / 100;
  return tree;
}

// Resolve allocated passive node ids. Never throws: unknown ids come back as
// {id, missing:true} and a missing/unreadable tree file only produces missing
// entries (use treeStatus() for diagnostics).
export function resolveNodes(cfg, ids) {
  const list = Array.isArray(ids) ? ids : ids == null ? [] : [ids];
  let tree = null;
  let failure = null;
  try {
    tree = loadTree(cfg);
  } catch (error) {
    failure = error;
  }
  const out = [];
  for (const rawId of list) {
    const id = Number(rawId);
    if (tree && Number.isFinite(id) && tree.nodes.has(id)) {
      out.push(tree.nodes.get(id));
      continue;
    }
    const missing = { id: Number.isFinite(id) ? id : rawId, missing: true };
    if (failure) missing.error = failure.message;
    out.push(missing);
  }
  return out;
}

// Lightweight status probe (never throws).
export function treeStatus(cfg) {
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
      cached: tree.loadedFromCache,
      loadedAt: tree.loadedAt,
      ms: Math.round((nowMs() - started) * 100) / 100
    };
  } catch (error) {
    return {
      ok: false,
      version,
      source,
      nodeCount: 0,
      cached: false,
      loadedAt: null,
      error: error && error.message ? error.message : String(error),
      ms: Math.round((nowMs() - started) * 100) / 100
    };
  }
}
