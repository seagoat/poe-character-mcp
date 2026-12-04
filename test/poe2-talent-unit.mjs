// Unit checks for src/poe2/talent.mjs (PoE2 passive tree + talent resolution).
//
// Run from the project directory:  node test/poe2-talent-unit.mjs
// Exit code 0 = every check passed; 1 = at least one failure.
//
// Uses real data only:
//   - Path of Building PoE2 tree.json (config.poe2.treeDataDir, TreeData/0_5)
//   - WeGame companion response samples in ../data_new (GetTalentTree.json,
//     GetJewels.json) captured for the real character.
//
// The file is plain ASCII; Chinese data literals are unicode escapes.
import fs from 'node:fs';
import path from 'node:path';

import { loadConfig, ROOT } from '../src/config.mjs';
import * as talent from '../src/poe2/talent.mjs';

const DATA_NEW_DIR = path.resolve(ROOT, '..', 'data_new');
// Intelligence in Chinese: the chosen option of tree node 1200 on the sample.
const INTELLIGENCE = '\u667A\u6167';
const EXPECTED_NODE_COUNT = 4914;
const EXPECTED_ASCENDANCY_NODES = 431;
const EXPECTED_HASHES = 106;
const EXPECTED_WEAPON_SET = 24;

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
    if (text.charCodeAt(i) > 0x7F) {
      return { ok: false, code: text.charCodeAt(i), length: text.length };
    }
  }
  return { ok: true, code: 0, length: text.length };
}

function fmt(value) {
  if (value == null || Number.isNaN(Number(value))) return 'n/a';
  return Number(value).toFixed(1);
}

function fmtBytes(value) {
  if (value == null) return 'n/a';
  return String(value) + ' bytes';
}

function fileBytes(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return null;
  }
}

function everyNodeHasNameAndStats(nodes) {
  if (!Array.isArray(nodes)) return false;
  for (const node of nodes) {
    if (!node || typeof node.name !== 'string' || node.name === '') return false;
    if (!Array.isArray(node.stats)) return false;
  }
  return true;
}

function main() {
  const started = Date.now();
  const cfg = loadConfig();
  console.log('poe-character-mcp PoE2 talent unit checks');
  console.log('project       : ' + ROOT);
  console.log('treeDataDir   : ' + talent.resolveTreeDir(cfg));
  console.log('tree source   : ' + talent.treeSourcePath(cfg));
  console.log('tree version  : ' + talent.treeVersion(cfg));
  console.log('cacheDir      : ' + talent.resolveCacheDir(cfg));
  console.log('cache file    : ' + talent.treeCachePath(cfg));
  console.log('data samples  : ' + DATA_NEW_DIR);

  const perf = {
    coldMs: null,
    cacheHitMs: null,
    resolveMs: null,
    treeCacheBytes: null
  };

  // -------------------------------------------------------------------------
  // 1. tree: cold parse of the real 0_5 tree.json
  // -------------------------------------------------------------------------
  section('tree load (cold)');
  let cold = null;
  const coldStarted = Date.now();
  try {
    cold = talent.loadTree(cfg, { refresh: true });
  } catch (error) {
    check('tree load (cold)', false, 'threw: ' + printable(error.message));
  }
  perf.coldMs = cold ? cold.ms : Date.now() - coldStarted;
  if (cold) {
    check('cold load parsed tree.json (not from cache)', cold.loadedFromCache === false,
      'source=' + printable(cold.source));
    check('tree version is 0_5', cold.version === '0_5', 'version=' + printable(cold.version));
    check('tree nodes is a Map', cold.nodes instanceof Map, 'size=' + cold.nodes.size);
    check('tree node count (real 0_5 tree)', cold.nodes.size > 4800,
      'nodes=' + cold.nodes.size + ' (expected ~' + EXPECTED_NODE_COUNT + ')');
    check('tree ascendancy node count 431',
      cold.counts && cold.counts.ascendancyNodes === EXPECTED_ASCENDANCY_NODES,
      'ascendancyNodes=' + (cold.counts ? cold.counts.ascendancyNodes : 'n/a'));
    check('tree classes = 8', Array.isArray(cold.classes) && cold.classes.length === 8,
      'classes=' + (cold.classes ? cold.classes.length : 0));
    check('tree ascendancy map', cold.ascendancies instanceof Map && cold.ascendancies.size >= 22,
      'ascendancies=' + (cold.ascendancies ? cold.ascendancies.size : 0));
    check('tree jewelSlots array', Array.isArray(cold.jewelSlots) && cold.jewelSlots.length === 31,
      'jewelSlots=' + (cold.jewelSlots ? cold.jewelSlots.length : 0));
    const gemling = cold.ascendancies.get('Gemling Legionnaire');
    check('tree ascendancy Gemling Legionnaire -> Mercenary',
      Boolean(gemling) && gemling.class === 'Mercenary',
      gemling ? 'class=' + printable(gemling.class) + ' internalId=' + printable(gemling.internalId) : 'missing');
    const sample = cold.nodes.get(331);
    check('tree sample node 331 = Deflection and Evasion',
      Boolean(sample) && sample.name === 'Deflection and Evasion' && sample.stats.length === 2,
      sample ? 'name=' + printable(sample.name) + ' stats=' + sample.stats.length : 'missing');
    const attribute = cold.nodes.get(1200);
    check('tree sample attribute node 1200 has 3 options',
      Boolean(attribute) && attribute.isAttribute === true && Array.isArray(attribute.options) &&
        attribute.options.length === 3,
      attribute ? 'name=' + printable(attribute.name) + ' options=' +
        (attribute.options ? attribute.options.length : 0) : 'missing');
    check('tree cold parse budget (<3000 ms)', cold.ms < 3000, perf.coldMs.toFixed(1) + ' ms');
    check('tree cache file is <cacheDir>/poe2-tree-0_5.json',
      path.basename(talent.treeCachePath(cfg)) === 'poe2-tree-0_5.json',
      printable(talent.treeCachePath(cfg)));
    perf.treeCacheBytes = fileBytes(talent.treeCachePath(cfg));
    check('tree JSON cache written', perf.treeCacheBytes != null && perf.treeCacheBytes > 100000,
      'bytes=' + fmtBytes(perf.treeCacheBytes));
  }

  // -------------------------------------------------------------------------
  // 2. tree: cache hit
  // -------------------------------------------------------------------------
  section('tree cache hit');
  let warm = null;
  try {
    warm = talent.loadTree(cfg);
    perf.cacheHitMs = warm.ms;
    check('cache hit (no re-parse)', warm.loadedFromCache === true,
      'loadedAt=' + printable(warm.loadedAt));
    check('cache hit node count stable', cold == null || warm.nodes.size === cold.nodes.size,
      'nodes=' + warm.nodes.size);
    check('cache hit ascendancy count stable',
      warm.counts && warm.counts.ascendancyNodes === EXPECTED_ASCENDANCY_NODES,
      'ascendancyNodes=' + (warm.counts ? warm.counts.ascendancyNodes : 'n/a'));
    check('cache hit budget (<500 ms)', warm.ms < 500, perf.cacheHitMs.toFixed(1) + ' ms');
  } catch (error) {
    check('cache hit (no re-parse)', false, 'threw: ' + printable(error.message));
  }

  // -------------------------------------------------------------------------
  // 3. resolveTalents against the real GetTalentTree / GetJewels samples
  // -------------------------------------------------------------------------
  section('resolveTalents real sample');
  const talentTreeFile = path.join(DATA_NEW_DIR, 'GetTalentTree.json');
  const jewelsFile = path.join(DATA_NEW_DIR, 'GetJewels.json');
  const talentRaw = readJson(talentTreeFile);
  const jewelsRaw = readJson(jewelsFile);
  const talentTree = talentRaw && talentRaw.talent_tree ? talentRaw.talent_tree : null;
  check('GetTalentTree.json readable', Boolean(talentTree), printable(talentTreeFile));
  check('GetJewels.json readable', Boolean(jewelsRaw && jewelsRaw.jewel_data != null), printable(jewelsFile));
  check('sample hashes = ' + EXPECTED_HASHES,
    Boolean(talentTree) && Array.isArray(talentTree.hashes) && talentTree.hashes.length === EXPECTED_HASHES,
    'hashes=' + (talentTree && Array.isArray(talentTree.hashes) ? talentTree.hashes.length : 'n/a'));
  check('sample specialisations set1/set2 = 24/24',
    Boolean(talentTree) && talentTree.specialisations && talentTree.specialisations.set1 &&
      talentTree.specialisations.set1.length === EXPECTED_WEAPON_SET &&
      talentTree.specialisations.set2 && talentTree.specialisations.set2.length === EXPECTED_WEAPON_SET,
    talentTree && talentTree.specialisations
      ? 'set1=' + talentTree.specialisations.set1.length + ' set2=' + talentTree.specialisations.set2.length
      : 'n/a');

  let resolved = null;
  const resolveStarted = Date.now();
  if (talentTree && jewelsRaw) {
    try {
      resolved = talent.resolveTalents(cfg, {
        hashes: talentTree.hashes,
        set1: talentTree.specialisations.set1,
        set2: talentTree.specialisations.set2,
        skillOverrides: talentTree.skill_overrides,
        jewelData: talentTree.jewel_data,
        jewels: jewelsRaw.jewel_data
      });
    } catch (error) {
      check('resolveTalents does not throw', false, 'threw: ' + printable(error.message));
    }
  }
  perf.resolveMs = Date.now() - resolveStarted;

  if (resolved) {
    check('resolveTalents available', resolved.available === true && resolved.error == null,
      'version=' + printable(resolved.version));
    check('hashes ' + EXPECTED_HASHES + '/' + EXPECTED_HASHES + ' resolved, 0 unknown',
      resolved.nodes.length === EXPECTED_HASHES && resolved.unknown.length === 0,
      'nodes=' + resolved.nodes.length + ' unknown=' + resolved.unknown.length);
    check('every resolved node has a name and a stats array', everyNodeHasNameAndStats(resolved.nodes),
      'nodes=' + resolved.nodes.length);
    check('resolved ids are unique',
      new Set(resolved.nodes.map((node) => node.id)).size === resolved.nodes.length,
      'unique=' + new Set(resolved.nodes.map((node) => node.id)).size);
    const first = resolved.nodes[0];
    check('resolved node 331 = Deflection and Evasion',
      Boolean(first) && first.id === 331 && first.name === 'Deflection and Evasion' &&
        first.stats.length === 2,
      first ? 'name=' + printable(first.name) + ' stats=' + first.stats.length : 'missing');

    const attribute = resolved.nodes.find((node) => node.id === 1200);
    check('attribute 1200 name = chosen option name',
      Boolean(attribute) && attribute.name === INTELLIGENCE,
      attribute ? 'name=' + printable(attribute.name) : 'missing');
    check('attribute 1200 chosenOption present',
      Boolean(attribute) && Boolean(attribute.chosenOption) &&
        attribute.chosenOption.name === INTELLIGENCE &&
        Array.isArray(attribute.chosenOption.stats),
      attribute && attribute.chosenOption
        ? 'chosen=' + printable(attribute.chosenOption.name) + ' stats=' +
          attribute.chosenOption.stats.length
        : 'missing');
    check('attribute 1200 chosenOption stats are the Intelligence stats',
      Boolean(attribute) && Boolean(attribute.chosenOption) &&
        attribute.chosenOption.stats.length === 1 &&
        attribute.chosenOption.stats[0].includes('Intelligence'),
      attribute && attribute.chosenOption && attribute.chosenOption.stats
        ? printable(attribute.chosenOption.stats[0]) : 'missing');
    check('attribute 1200 tree options preserved',
      Boolean(attribute) && Array.isArray(attribute.options) && attribute.options.length === 3,
      attribute ? 'options=' + (attribute.options ? attribute.options.length : 0) : 'missing');

    check('weaponSet1 ' + EXPECTED_WEAPON_SET + '/' + EXPECTED_WEAPON_SET + ' resolved',
      resolved.weaponSet1.length === EXPECTED_WEAPON_SET &&
        everyNodeHasNameAndStats(resolved.weaponSet1),
      'nodes=' + resolved.weaponSet1.length);
    check('weaponSet2 ' + EXPECTED_WEAPON_SET + '/' + EXPECTED_WEAPON_SET + ' resolved',
      resolved.weaponSet2.length === EXPECTED_WEAPON_SET &&
        everyNodeHasNameAndStats(resolved.weaponSet2),
      'nodes=' + resolved.weaponSet2.length);
    check('ascendancy grouping non-empty (9 Gemling Legionnaire nodes)',
      resolved.ascendancy && resolved.ascendancy.nodes.length === 9,
      'ascendancyNodes=' + (resolved.ascendancy ? resolved.ascendancy.nodes.length : 0));
    check('ascendancy byAscendancy Gemling Legionnaire',
      Boolean(resolved.ascendancy) &&
        Array.isArray(resolved.ascendancy.byAscendancy['Gemling Legionnaire']) &&
        resolved.ascendancy.byAscendancy['Gemling Legionnaire'].length === 9,
      'names=' + printable(JSON.stringify(Object.keys(resolved.ascendancy.byAscendancy))));
    check('ascendancy class for Gemling Legionnaire = Mercenary',
      Boolean(resolved.ascendancy) &&
        resolved.ascendancy.classes['Gemling Legionnaire'] === 'Mercenary',
      resolved.ascendancy
        ? printable(JSON.stringify(resolved.ascendancy.classes)) : 'n/a');

    check('jewelData merged 6 sockets', resolved.jewelData.length === 6,
      'sockets=' + resolved.jewelData.length);
    const socket0 = resolved.jewelData[0];
    check('jewel socket 0 maps to the tree jewelSlots[0] node',
      Boolean(socket0) && cold != null && socket0.socketIndex === 0 && socket0.nodeId === cold.jewelSlots[0],
      socket0 ? 'socketIndex=' + socket0.socketIndex + ' nodeId=' + socket0.nodeId : 'missing');
    check('jewel socket 0 has parsed jewel data',
      Boolean(socket0) && Boolean(socket0.jewel) && typeof socket0.jewel.baseType === 'string' &&
        socket0.jewel.baseType !== '' && Array.isArray(socket0.jewel.mods) &&
        socket0.jewel.mods.length > 0,
      socket0 && socket0.jewel
        ? 'baseType=' + printable(socket0.jewel.baseType) + ' rarity=' + socket0.jewel.rarity +
          ' mods=' + socket0.jewel.mods.length
        : 'missing');
    const socket16 = resolved.jewelData.find((entry) => entry.socketIndex === 16);
    check('jewel socket 16 keeps the timeless type + radius',
      Boolean(socket16) && socket16.type === 'JewelTimeless' && socket16.radius === 1800,
      socket16 ? 'type=' + printable(socket16.type) + ' radius=' + socket16.radius : 'missing');
    check('resolveTalents warnings empty for real data', resolved.warnings.length === 0,
      'warnings=' + printable(JSON.stringify(resolved.warnings)));
    check('resolveTalents counts expose all sections',
      Boolean(resolved.counts) && resolved.counts.nodes === EXPECTED_HASHES &&
        resolved.counts.weaponSet1 === EXPECTED_WEAPON_SET &&
        resolved.counts.weaponSet2 === EXPECTED_WEAPON_SET &&
        resolved.counts.jewelSockets === 6 && resolved.counts.unknown === 0,
      resolved.counts ? printable(JSON.stringify(resolved.counts)) : 'n/a');

    // A full raw GetTalentTree response { result, talent_tree } is tolerated.
    const full = talent.resolveTalents(cfg, talentRaw);
    check('full GetTalentTree response accepted',
      full.available === true && full.nodes.length === EXPECTED_HASHES && full.unknown.length === 0,
      'nodes=' + full.nodes.length);
  }

  // -------------------------------------------------------------------------
  // 4. resolveTalents: missing tree data returns available:false (no throw)
  // -------------------------------------------------------------------------
  section('resolveTalents soft failure');
  const badCfg = {
    ...cfg,
    poe2: { ...(cfg.poe2 || {}), treeDataDir: 'Z:/does-not-exist/poe2-tree-data-0_5' }
  };
  let soft = null;
  let softThrew = false;
  try {
    soft = talent.resolveTalents(badCfg, { hashes: [331] });
  } catch {
    softThrew = true;
  }
  check('missing tree -> available:false, no throw',
    !softThrew && Boolean(soft) && soft.available === false,
    softThrew ? 'threw' : 'available=' + (soft ? soft.available : 'n/a'));
  check('missing tree -> error mentions the tree path',
    Boolean(soft) && typeof soft.error === 'string' && soft.error.includes('PoE2 tree data not found'),
    soft ? printable(soft.error) : 'n/a');
  check('missing tree -> empty result arrays',
    Boolean(soft) && Array.isArray(soft.nodes) && soft.nodes.length === 0 &&
      Array.isArray(soft.unknown) && soft.unknown.length === 0 &&
      Array.isArray(soft.warnings) && Array.isArray(soft.jewelData),
    'nodes=' + (soft ? soft.nodes.length : 'n/a'));
  const badStatus = talent.talentStatus(badCfg);
  check('talentStatus missing tree -> ok:false, no throw',
    badStatus.ok === false && typeof badStatus.error === 'string',
    'ok=' + badStatus.ok);

  // -------------------------------------------------------------------------
  // 5. talentStatus on the healthy tree
  // -------------------------------------------------------------------------
  section('talentStatus');
  const status = talent.talentStatus(cfg);
  check('talentStatus ok', status.ok === true, 'ok=' + status.ok);
  check('talentStatus version 0_5', status.version === '0_5', 'version=' + printable(status.version));
  check('talentStatus nodeCount matches loadTree', cold == null || status.nodeCount === cold.nodes.size,
    'nodeCount=' + status.nodeCount);
  check('talentStatus ascendancyNodeCount = ' + EXPECTED_ASCENDANCY_NODES,
    status.ascendancyNodeCount === EXPECTED_ASCENDANCY_NODES,
    'ascendancyNodeCount=' + status.ascendancyNodeCount);
  check('talentStatus reports cache hit', status.cached === true, 'cached=' + status.cached);
  check('talentStatus loadedAt is an ISO timestamp',
    typeof status.loadedAt === 'string' && /\d{4}-\d{2}-\d{2}T/.test(status.loadedAt),
    'loadedAt=' + printable(status.loadedAt));

  // -------------------------------------------------------------------------
  // 6. config + hard requirements (ASCII sources)
  // -------------------------------------------------------------------------
  section('hard requirements');
  check('config.poe2.treeDataDir present',
    Boolean(cfg.poe2) && typeof cfg.poe2.treeDataDir === 'string' && cfg.poe2.treeDataDir !== '',
    cfg.poe2 ? printable(cfg.poe2.treeDataDir) : 'missing');
  check('config.poe2.treeDataDir points at tree.json',
    fs.existsSync(talent.treeSourcePath(cfg)), printable(talent.treeSourcePath(cfg)));
  const asciiTargets = [
    path.join(ROOT, 'src', 'poe2', 'talent.mjs'),
    path.join(ROOT, 'test', 'poe2-talent-unit.mjs')
  ];
  for (const file of asciiTargets) {
    const result = isAsciiFile(file);
    check('ASCII source: ' + printable(path.basename(file)), result.ok,
      'chars=' + result.length +
      (result.ok ? '' : ' firstNonAscii=U+' + result.code.toString(16).toUpperCase()));
  }

  // -------------------------------------------------------------------------
  // SUMMARY
  // -------------------------------------------------------------------------
  const totalMs = Date.now() - started;
  console.log('');
  console.log('SUMMARY');
  console.log('  checks        : ' + (passed + failed) + ' total, ' + passed + ' passed, ' +
    failed + ' failed');
  if (cold) {
    console.log('  tree          : nodes=' + cold.nodes.size + ' classes=' + cold.classes.length +
      ' ascendancies=' + cold.ascendancies.size + ' jewelSlots=' + cold.jewelSlots.length +
      ' ascendancyNodes=' + cold.counts.ascendancyNodes);
  }
  if (resolved) {
    console.log('  talents       : hashes=' + resolved.nodes.length +
      ' set1=' + resolved.weaponSet1.length + ' set2=' + resolved.weaponSet2.length +
      ' ascendancy=' + resolved.ascendancy.nodes.length +
      ' jewels=' + resolved.jewelData.length + ' unknown=' + resolved.unknown.length);
  }
  console.log('  perf          : cold parse=' + fmt(perf.coldMs) + ' ms, cache hit=' +
    fmt(perf.cacheHitMs) + ' ms, resolveTalents=' + fmt(perf.resolveMs) + ' ms, wall=' +
    totalMs + ' ms');
  console.log('  cache         : ' + printable(talent.treeCachePath(cfg)) + ' ' +
    fmtBytes(perf.treeCacheBytes));
  console.log('  tree source   : ' + printable(talent.treeSourcePath(cfg)));
  console.log('  result        : ' + (failed === 0 ? 'PASS (exit 0)' : 'FAIL (exit 1)'));
  if (failed > 0) console.log('  failures      : ' + failures.map(printable).join('; '));
  return failed === 0;
}

let ok = false;
try {
  ok = main();
} catch (error) {
  failed += 1;
  console.log('FAIL | unexpected error | ' +
    printable(error && error.stack ? error.stack : error));
}
process.exit(ok ? 0 : 1);
