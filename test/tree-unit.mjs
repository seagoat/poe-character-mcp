// Unit / integration checks for src/tree.mjs and src/translate.mjs.
//
// Run from the project directory:  node test/tree-unit.mjs
// Exit code 0 = every check passed; 1 = at least one failure.
//
// Uses real data only:
//   - PoB tree.lua under config.treeDataDir
//   - latest / pinned pipeline snapshot under config.pipelineRoot
//   - the pipeline translation cache and the PoeCharm zh-rCN CSV fallback
//
// The file is plain ASCII; Chinese literals are unicode escapes.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig, ROOT } from '../src/config.mjs';
import * as tree from '../src/tree.mjs';
import * as translate from '../src/translate.mjs';

const PINNED_SNAPSHOT = '20261202-124925';
const FOULBORN_UNIQUE = '\u79FD\u751F\u8840\u8A93'; // Foulborn unique from the snapshot gear
const VOID_MANIP_SUPPORT = '\u865A\u7A7A\u64CD\u7EB5\uFF08\u8F85\uFF09'; // Void Manipulation (Support)
const EXPECTED_VOID = 'Void Manipulation';

let passed = 0;
let failed = 0;
const failures = [];

function printable(value) {
  return String(value).replace(/[^\x20-\x7E]/g, (ch) => {
    return '\\u' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0');
  });
}

function check(name, ok, detail) {
  if (ok) {
    passed += 1;
    console.log('PASS | ' + name + (detail ? ' | ' + detail : ''));
  } else {
    failed += 1;
    failures.push(name);
    console.log('FAIL | ' + name + (detail ? ' | ' + detail : ''));
  }
  return ok;
}

function section(title) {
  console.log('');
  console.log('-- ' + title + ' --');
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function isAsciiFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { ok: false, code: -1, length: 0 };
  }
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7F) return { ok: false, code: text.charCodeAt(i), length: text.length };
  }
  return { ok: true, code: 0, length: text.length };
}

function pickSnapshotId(cfg) {
  const pinned = path.join(cfg.pipelineRoot, 'data', 'snapshots', PINNED_SNAPSHOT);
  if (fs.existsSync(pinned)) return PINNED_SNAPSHOT;
  try {
    const latest = fs.readFileSync(path.join(cfg.pipelineRoot, 'data', 'latest.txt'), 'utf8').trim();
    if (latest) return latest;
  } catch {
    // fall through to directory scan
  }
  const root = path.join(cfg.pipelineRoot, 'data', 'snapshots');
  let ids = [];
  try {
    ids = fs.readdirSync(root).filter((name) => /^\d{8}-\d{6}$/.test(name)).sort();
  } catch {
    ids = [];
  }
  return ids.length > 0 ? ids[ids.length - 1] : null;
}

function main() {
  const started = Date.now();
  const cfg = loadConfig();
  console.log('poe-character-mcp tree/translate unit checks');
  console.log('project       : ' + ROOT);
  console.log('pipelineRoot  : ' + cfg.pipelineRoot);
  console.log('treeDataDir   : ' + cfg.treeDataDir);
  console.log('translationCsv: ' + cfg.translationCsvDir);
  console.log('cacheDir      : ' + cfg.cacheDir);

  const perf = {
    coldParseMs: null,
    cacheHitMs: null,
    translateColdMs: null,
    translateHitMs: null,
    treeCacheBytes: null,
    translateCacheBytes: null
  };

  // -------------------------------------------------------------------------
  // 1. tree: cold Lua parse from the real tree.lua
  // -------------------------------------------------------------------------
  section('tree parse');
  let cold = null;
  const coldStarted = Date.now();
  try {
    cold = tree.loadTree(cfg, { refresh: true });
  } catch (error) {
    check('tree load (cold)', false, 'threw: ' + printable(error.message));
  }
  perf.coldParseMs = cold ? cold.ms : Date.now() - coldStarted;
  if (cold) {
    const counts = cold.counts || {};
    check('tree load (cold): parsed from tree.lua', cold.loadedFromCache === false,
      'source=' + printable(cold.source));
    // NOTE: the task text said ">30000 nodes", but the real PoB 3_30 tree.lua
    // contains 3468 node tables (PoE has ~3.5k passives, not 30k). The parser
    // reads every node; 3000+ is the meaningful threshold for this data.
    check('tree node count', cold.nodes.size > 3000,
      'nodes=' + cold.nodes.size + ' (task text ">30000" not reachable: real tree has ' + cold.nodes.size + ')');
    check('tree nodes is a Map', cold.nodes instanceof Map, 'size=' + cold.nodes.size);
    check('tree stats total', (counts.stats || 0) > 4000, 'stats=' + (counts.stats || 0));
    check('tree notables', (counts.notables || 0) > 900, 'notables=' + (counts.notables || 0));
    check('tree masteries', (counts.masteries || 0) > 300, 'masteries=' + (counts.masteries || 0));
    check('tree groups map', cold.groups instanceof Map && cold.groups.size > 800,
      'groups=' + (cold.groups ? cold.groups.size : 0));
    check('tree classes', Array.isArray(cold.classes) && cold.classes.length === 7,
      'classes=' + (cold.classes ? cold.classes.length : 0));
    check('tree ascendancies', Array.isArray(cold.ascendancies) && cold.ascendancies.length === 37,
      'ascendancies=' + (cold.ascendancies ? cold.ascendancies.length : 0));
    check('tree version', cold.version === '3_30', 'version=' + printable(cold.version));
    check('tree cold parse budget (<5000 ms)', cold.ms < 5000, perf.coldParseMs.toFixed(1) + ' ms');
    const cachePath = tree.treeCachePath(cfg);
    let cacheOk = false;
    try {
      const stat = fs.statSync(cachePath);
      perf.treeCacheBytes = stat.size;
      cacheOk = stat.size > 100000;
    } catch {
      cacheOk = false;
    }
    check('tree JSON cache written', cacheOk,
      'path=' + printable(cachePath) + ' bytes=' + perf.treeCacheBytes);
    // group/node consistency: every node.group (when set) must exist in groups.
    let dangling = 0;
    let checkedGroups = 0;
    for (const node of cold.nodes.values()) {
      if (node.group == null) continue;
      checkedGroups += 1;
      if (!cold.groups.has(node.group)) dangling += 1;
    }
    check('tree node.group resolves into groups map', dangling === 0,
      'checked=' + checkedGroups + ' dangling=' + dangling);
    const nodeExample = cold.nodes.get(1203);
    check('tree sample node 1203 (Life)',
      nodeExample && nodeExample.name === 'Life' && nodeExample.stats.length > 0,
      nodeExample ? 'name=' + printable(nodeExample.name) + ' stats=' + nodeExample.stats.length : 'missing');
  }

  // -------------------------------------------------------------------------
  // 2. tree: cache hit performance
  // -------------------------------------------------------------------------
  section('tree cache');
  try {
    const hit = tree.loadTree(cfg);
    perf.cacheHitMs = hit.ms;
    check('tree cache hit', hit.loadedFromCache === true, 'loadedAt=' + printable(hit.loadedAt));
    check('tree cache hit node count stable', cold == null || hit.nodes.size === cold.nodes.size,
      'nodes=' + hit.nodes.size);
    check('tree cache hit budget (<500 ms)', hit.ms < 500, perf.cacheHitMs.toFixed(1) + ' ms');
  } catch (error) {
    check('tree cache hit', false, 'threw: ' + printable(error.message));
  }

  // -------------------------------------------------------------------------
  // 3. tree: resolveNodes against the real snapshot
  // -------------------------------------------------------------------------
  section('tree resolveNodes');
  const snapshotId = pickSnapshotId(cfg);
  check('snapshot found', Boolean(snapshotId), 'snapshotId=' + printable(snapshotId));
  let passives = null;
  if (snapshotId) {
    passives = readJson(path.join(cfg.pipelineRoot, 'data', 'snapshots', snapshotId, 'raw', 'passives.json'));
  }
  const hashes = passives && Array.isArray(passives.hashes) ? passives.hashes : [];
  check('snapshot raw passives hashes', hashes.length > 100, 'hashes=' + hashes.length);
  if (hashes.length >= 5) {
    const sampleIds = hashes.slice(0, 5);
    const resolved = tree.resolveNodes(cfg, sampleIds);
    let good = 0;
    const detail = [];
    for (let i = 0; i < sampleIds.length; i++) {
      const node = resolved[i] || {};
      const valid = !node.missing && typeof node.name === 'string' && node.name.length > 0 &&
        Array.isArray(node.stats) && node.stats.length > 0;
      if (valid) good += 1;
      detail.push(sampleIds[i] + ':' + (node.missing ? 'missing' : printable(node.name) + '/' + node.stats.length));
    }
    check('resolveNodes: 5/5 snapshot passives have name+stats', good === 5,
      'resolved=' + good + '/5 [' + detail.join(', ') + ']');
  } else {
    check('resolveNodes: 5/5 snapshot passives have name+stats', false, 'not enough hashes in snapshot');
  }
  const mixed = tree.resolveNodes(cfg, [999999999, 1203]);
  check('resolveNodes: unknown id -> missing=true', mixed[0] && mixed[0].missing === true,
    'id=' + printable(mixed[0] ? mixed[0].id : 'n/a'));
  check('resolveNodes: known id after unknown still resolves', Boolean(mixed[1] && !mixed[1].missing && mixed[1].name),
    'name=' + printable(mixed[1] ? mixed[1].name : 'n/a'));
  check('resolveNodes: empty list -> []', Array.isArray(tree.resolveNodes(cfg, [])) && tree.resolveNodes(cfg, []).length === 0, '');
  // missing tree data must not throw
  let soft = null;
  let softThrew = false;
  try {
    soft = tree.resolveNodes({ ...cfg, treeDataDir: 'Z:/does-not-exist/tree-data' }, [1203]);
  } catch {
    softThrew = true;
  }
  check('resolveNodes does not throw when tree data is missing',
    !softThrew && Array.isArray(soft) && soft[0] && soft[0].missing === true, 'missing=true');
  const status = tree.treeStatus(cfg);
  check('treeStatus ok', status.ok === true && status.nodeCount > 3000,
    'ok=' + status.ok + ' nodes=' + status.nodeCount + ' cached=' + status.cached);

  // -------------------------------------------------------------------------
  // 4. Lua parser robustness (backsplash/newline continuation, escapes, comments)
  // -------------------------------------------------------------------------
  section('lua parser subset');
  const BS = String.fromCharCode(92);
  const NL = String.fromCharCode(10);
  const SQ = String.fromCharCode(39);
  const DQ = String.fromCharCode(34);
  const luaSample = 'return { [' + SQ + 'a' + SQ + '] = ' + SQ + 'x' + BS + NL + 'y' + SQ +
    ', [' + SQ + 'b' + SQ + '] = {1,2,3}, [' + SQ + 'c' + SQ + '] = true, [' + SQ + 'hex' + SQ +
    '] = -0x10, -- trailing comment' + NL +
    ' [' + SQ + 'q' + SQ + '] = ' + DQ + 'one' + BS + DQ + 'two' + DQ + ', [' + SQ + 'z' + SQ + '] = nil }';
  let parsedSample = null;
  let parseThrew = null;
  try {
    parsedSample = tree.parseLuaTable(luaSample);
  } catch (error) {
    parseThrew = error;
  }
  check('lua parser: backslash line continuation', !parseThrew && parsedSample && parsedSample.a === 'x\ny',
    parseThrew ? printable(parseThrew.message) : 'a=' + printable(parsedSample ? parsedSample.a : ''));
  check('lua parser: numeric array', !parseThrew && parsedSample && Array.isArray(parsedSample.b) &&
    parsedSample.b.length === 3 && parsedSample.b[2] === 3, 'b=[1,2,3]');
  check('lua parser: booleans', !parseThrew && parsedSample && parsedSample.c === true, 'c=true');
  check('lua parser: negative hex number', !parseThrew && parsedSample && parsedSample.hex === -16,
    'hex=' + (parsedSample ? printable(parsedSample.hex) : ''));
  check('lua parser: escaped quote', !parseThrew && parsedSample &&
    parsedSample.q === 'one' + DQ + 'two', 'q=' + printable(parsedSample ? parsedSample.q : ''));
  check('lua parser: nil', !parseThrew && parsedSample && parsedSample.z === null, 'z=null');
  let badThrew = null;
  try {
    tree.parseLuaTable('return { ["a"] = }');
  } catch (error) {
    badThrew = error;
  }
  check('lua parser: malformed input reports source line', Boolean(badThrew) && /line \d+/.test(badThrew.message),
    badThrew ? printable(badThrew.message) : 'no error');

  // -------------------------------------------------------------------------
  // 5. translate: cold build of the CN -> EN maps
  // -------------------------------------------------------------------------
  section('translate maps');
  let maps = null;
  const mapStarted = Date.now();
  try {
    maps = translate.loadNameMaps(cfg, { refresh: true });
  } catch (error) {
    check('translate maps (cold)', false, 'threw: ' + printable(error.message));
  }
  perf.translateColdMs = maps ? maps.meta.ms : Date.now() - mapStarted;
  if (maps) {
    check('translate maps (cold): built from sources', maps.meta.loadedFromCache === false,
      'sources=' + maps.meta.sources.length + ' ms=' + perf.translateColdMs.toFixed(1));
    check('translate base map size', maps.base instanceof Map && maps.base.size > 3800,
      'base=' + maps.base.size);
    check('translate unique map size', maps.unique instanceof Map && maps.unique.size > 1500,
      'unique=' + maps.unique.size);
    check('translate gem map size', maps.gem instanceof Map && maps.gem.size > 2000,
      'gem=' + maps.gem.size);
    check('translate sources include cache and csv', maps.meta.sources.some((s) => s.type === 'pipeline-cache' && !s.missing) &&
      maps.meta.sources.some((s) => s.type === 'csv-base' && !s.missing),
      'sources=' + maps.meta.sources.length);
    check('translate cold budget (<5000 ms)', maps.meta.ms < 5000, perf.translateColdMs.toFixed(1) + ' ms');
    const cachePath = translate.translateCachePath(cfg);
    let cacheBytes = null;
    try {
      cacheBytes = fs.statSync(cachePath).size;
    } catch {
      cacheBytes = null;
    }
    perf.translateCacheBytes = cacheBytes;
    check('translate JSON cache written', cacheBytes != null && cacheBytes > 100000,
      'path=' + printable(cachePath) + ' bytes=' + cacheBytes);
    // CSV reader sanity directly on the PoeCharm fallback files.
    const csvPairs = translate.readCsvPairs(path.join(cfg.translationCsvDir, 'Uniques.txt.csv'));
    check('readCsvPairs reads PoeCharm uniques CSV', Array.isArray(csvPairs) && csvPairs.length > 1000,
      'pairs=' + (csvPairs ? csvPairs.length : 0));
    const textMapPairs = translate.parseTextMap('k1=v1\nk2=v2\n');
    check('parseTextMap reads pipeline textmap', textMapPairs.length === 2 &&
      textMapPairs[1][0] === 'k2' && textMapPairs[1][1] === 'v2', 'pairs=' + textMapPairs.length);
  }

  // -------------------------------------------------------------------------
  // 6. translate: cache hit
  // -------------------------------------------------------------------------
  section('translate cache');
  try {
    const mapsHit = translate.loadNameMaps(cfg);
    perf.translateHitMs = mapsHit.meta.ms;
    check('translate cache hit', mapsHit.meta.loadedFromCache === true, 'loadedAt=' + printable(mapsHit.meta.loadedAt));
    check('translate cache hit counts stable', maps && mapsHit.base.size === maps.base.size &&
      mapsHit.unique.size === maps.unique.size && mapsHit.gem.size === maps.gem.size,
      'base=' + mapsHit.base.size + ' unique=' + mapsHit.unique.size + ' gem=' + mapsHit.gem.size);
    check('translate cache hit budget (<500 ms)', mapsHit.meta.ms < 500, perf.translateHitMs.toFixed(1) + ' ms');
  } catch (error) {
    check('translate cache hit', false, 'threw: ' + printable(error.message));
  }

  // -------------------------------------------------------------------------
  // 7. translate real snapshot names
  // -------------------------------------------------------------------------
  section('translate real snapshot names');
  let normalizedItems = null;
  let rawItems = null;
  if (snapshotId) {
    const snapDir = path.join(cfg.pipelineRoot, 'data', 'snapshots', snapshotId);
    normalizedItems = readJson(path.join(snapDir, 'normalized', 'items.json'));
    rawItems = readJson(path.join(snapDir, 'raw', 'items.json'));
  }
  const itemList = normalizedItems && Array.isArray(normalizedItems.items) ? normalizedItems.items : [];
  const equipment = itemList.filter((item) => item.locationKind === 'equipment');
  const treeJewels = itemList.filter((item) => item.locationKind === 'tree');
  const baseNames = [];
  for (const item of equipment) if (item.baseType) baseNames.push(item.baseType);
  for (const item of treeJewels) if (item.baseType) baseNames.push(item.baseType);
  check('snapshot equipment+tree jewel bases = 24', baseNames.length === 24,
    'equipment=' + equipment.length + ' treeJewels=' + treeJewels.length + ' bases=' + baseNames.length);
  if (baseNames.length > 0) {
    const baseResult = translate.translateTexts(cfg, baseNames);
    const translated = baseResult.results.filter((entry) => entry.en != null).length;
    check('translate 24/24 equipment+jewel bases', translated === 24 && baseResult.unresolved.length === 0,
      translated + '/' + baseNames.length + ' unresolved=' + baseResult.unresolved.length);
    const kinds = {};
    for (const entry of baseResult.results) kinds[entry.kind || 'null'] = (kinds[entry.kind || 'null'] || 0) + 1;
    check('translate bases report kind=base', (kinds.base || 0) === 24, 'kinds=' + printable(JSON.stringify(kinds)));
  }

  const socketedGems = [];
  if (rawItems && Array.isArray(rawItems.items)) {
    for (const item of rawItems.items) {
      const socketed = Array.isArray(item.socketedItems) ? item.socketedItems : [];
      for (const gem of socketed) {
        if (gem && (gem.frameType === 4 || gem.support !== undefined)) {
          if (typeof gem.typeLine === 'string' && gem.typeLine) socketedGems.push(gem.typeLine);
        }
      }
    }
  }
  check('snapshot socketed gems = 27', socketedGems.length === 27, 'gems=' + socketedGems.length);
  if (socketedGems.length > 0) {
    const gemResult = translate.translateTexts(cfg, socketedGems);
    const translated = gemResult.results.filter((entry) => entry.en != null).length;
    check('translate 27/27 socketed gems', translated === 27 && gemResult.unresolved.length === 0,
      translated + '/' + socketedGems.length + ' unresolved=' + printable(JSON.stringify(gemResult.unresolved)));
    const kinds = {};
    for (const entry of gemResult.results) kinds[entry.kind || 'null'] = (kinds[entry.kind || 'null'] || 0) + 1;
    check('translate gems report kind=gem', (kinds.gem || 0) === 27, 'kinds=' + printable(JSON.stringify(kinds)));
    const voidResult = translate.translateText(maps, VOID_MANIP_SUPPORT);
    check('translate Void Manipulation (Support) gem suffix',
      voidResult.en === EXPECTED_VOID && voidResult.kind === 'gem',
      'input=' + printable(VOID_MANIP_SUPPORT) + ' en=' + printable(voidResult.en) + ' kind=' + voidResult.kind);
  }

  // Foulborn uniques are intentionally unresolved and must not throw.
  let foulbornThrew = false;
  let foulborn = null;
  try {
    foulborn = translate.translateText(maps, FOULBORN_UNIQUE);
  } catch {
    foulbornThrew = true;
  }
  check('translate Foulborn unique -> en=null (no throw)',
    !foulbornThrew && foulborn && foulborn.en === null && foulborn.kind === null,
    'input=' + printable(FOULBORN_UNIQUE) + ' en=' + printable(foulborn ? foulborn.en : 'n/a'));
  const foulbornBatch = translate.translateTexts(cfg, [FOULBORN_UNIQUE]);
  check('translateTexts reports unresolved Foulborn unique',
    foulbornBatch.unresolved.length === 1 && foulbornBatch.results[0].en === null,
    'unresolved=' + foulbornBatch.unresolved.length);
  const translateStatus = translate.translateStatus(cfg);
  check('translateStatus ok', translateStatus.ok === true && translateStatus.counts.base > 0,
    'base=' + translateStatus.counts.base + ' cached=' + translateStatus.cached);

  // -------------------------------------------------------------------------
  // 8. hard requirements: ASCII sources
  // -------------------------------------------------------------------------
  section('hard requirements');
  const asciiTargets = [
    path.join(ROOT, 'src', 'tree.mjs'),
    path.join(ROOT, 'src', 'translate.mjs'),
    path.join(ROOT, 'test', 'tree-unit.mjs')
  ];
  for (const file of asciiTargets) {
    const result = isAsciiFile(file);
    check('ASCII source: ' + printable(path.basename(file)), result.ok,
      'chars=' + result.length + (result.ok ? '' : ' firstNonAscii=U+' + result.code.toString(16).toUpperCase()));
  }

  // -------------------------------------------------------------------------
  // SUMMARY
  // -------------------------------------------------------------------------
  const totalMs = Date.now() - started;
  console.log('');
  console.log('SUMMARY');
  console.log('  checks        : ' + (passed + failed) + ' total, ' + passed + ' passed, ' + failed + ' failed');
  console.log('  snapshot      : ' + printable(snapshotId));
  if (cold) {
    console.log('  tree          : nodes=' + cold.nodes.size + ' groups=' + cold.groups.size +
      ' classes=' + cold.classes.length + ' ascendancies=' + cold.ascendancies.length +
      ' stats=' + (cold.counts.stats || 0));
  }
  console.log('  perf.tree     : cold parse=' + fmt(perf.coldParseMs) + ' ms, cache hit=' + fmt(perf.cacheHitMs) + ' ms');
  console.log('  perf.translate: cold build=' + fmt(perf.translateColdMs) + ' ms, cache hit=' + fmt(perf.translateHitMs) + ' ms');
  console.log('  caches        : tree=' + fmtBytes(perf.treeCacheBytes) + ', translate=' + fmtBytes(perf.translateCacheBytes));
  console.log('  wall clock    : ' + totalMs + ' ms');
  console.log('  result        : ' + (failed === 0 ? 'PASS (exit 0)' : 'FAIL (exit 1)'));
  if (failed > 0) console.log('  failures      : ' + failures.map(printable).join('; '));
  return failed === 0;
}

function fmt(value) {
  if (value == null || Number.isNaN(Number(value))) return 'n/a';
  return Number(value).toFixed(1);
}

function fmtBytes(value) {
  if (value == null) return 'n/a';
  return String(value) + ' bytes';
}

let ok = false;
try {
  ok = main();
} catch (error) {
  failed += 1;
  console.log('FAIL | unexpected error | ' + printable(error && error.stack ? error.stack : error));
}
process.exit(ok ? 0 : 1);
