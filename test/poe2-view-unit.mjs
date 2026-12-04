#!/usr/bin/env node
// PoE2 character-view unit test: map builder -> HTML renderer -> loopback URL.
//
//   node test/poe2-view-unit.mjs        (exit 0 = every check passed)
//
// Read-only: it never fetches from WeGame and never writes a snapshot. It uses
// the newest local PoE2 snapshot (pinned by id for the whole run, so a
// concurrent fetch cannot shift the data mid-test), builds the view model with
// src/poe2/view.mjs, renders reports/character-view-<snapshot>.html
// (+ latest-character.html) through src/html/character-view.mjs and checks the
// generated page.
//
// The expected numbers are the current reference role as of 2026-12-03
// (Lv98 Gemling Legionnaire): 15 equipped items, 15 skills, 6 tree jewels,
// 107 main-tree nodes, 23 + 24 weapon-set nodes, 9 ascendancy nodes. Update
// EXPECTED when the reference role re-gears or re-allocates.
//
// This file is kept plain ASCII on purpose (the Chinese constants are \u
// escapes) so it prints cleanly on any Windows console code page.
import fs from 'node:fs';
import path from 'node:path';

import { loadConfig } from '../src/config.mjs';
import { latestPoe2SnapshotId, readPoe2Snapshot } from '../src/poe2/store.mjs';
import { buildPoe2Map, stripMarkup, treeNodePoint, loadTreeGeometry } from '../src/poe2/view.mjs';
import { renderPoe2Html } from '../src/html/character-view.mjs';

// "huang-gua-bu" (cucumber... not), kept escaped so this file stays ASCII.
const EXPECTED_NAME = '\u9ec4\u74dc\u4e0d';
const EXPECTED_CLASS = 'Gemling Legionnaire';
const EXPECTED = {
  equipment: 15,
  skills: 15,
  jewels: 6,
  talentNodes: 107,
  weaponSet1: 23,
  weaponSet2: 24,
  ascendancyNodes: 9
};

// Chinese needles for the generated HTML (escaped to keep the source ASCII).
const ZH = {
  latest: '\u6700\u65b0',
  equipment: '\u88c5\u5907',
  skills: '\u6280\u80fd',
  talents: '\u5929\u8d4b',
  jewels: '\u73e0\u5b9d',
  stashNote: '\u6ca1\u6709\u516c\u5f00\u7684\u4ed3\u5e93',
  notable: '\u5173\u952e\u70b9'
};

let passed = 0;
let skipped = 0;
const failures = [];

function section(title) {
  console.log('\n== ' + title + ' ==');
}

function check(name, ok, detail) {
  const suffix = detail == null || detail === '' ? '' : ' [' + detail + ']';
  if (ok) {
    passed += 1;
    console.log('PASS ' + name + suffix);
  } else {
    failures.push(name + suffix);
    console.log('FAIL ' + name + suffix);
  }
  return Boolean(ok);
}

function skip(name, detail) {
  skipped += 1;
  console.log('SKIP ' + name + (detail ? ' [' + detail + ']' : ''));
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

async function main() {
  const cfg = loadConfig();

  section('CONFIG');
  check('config.poe2 present', Boolean(cfg.poe2), cfg.poe2 ? 'root=' + cfg.poe2.root : 'missing');
  check('config.poe2.enabled', Boolean(cfg.poe2 && cfg.poe2.enabled), String(cfg.poe2 && cfg.poe2.enabled));
  const treeFile = path.join(String(cfg.poe2.treeDataDir), 'tree.json');
  check('PoE2 tree.json present', fs.existsSync(treeFile), treeFile);

  const latestId = latestPoe2SnapshotId(cfg);
  check('local PoE2 snapshot available', Boolean(latestId), String(latestId));
  if (!latestId) {
    console.log('\nRESULT: FAIL (no local PoE2 snapshot; run: node src/index.mjs --fetch-poe2)');
    process.exit(1);
  }
  const snapshot = readPoe2Snapshot(cfg, latestId);
  const summaryCounts = snapshot.summary.counts || {};

  // --- build --------------------------------------------------------------
  section('BUILD');
  const started = Date.now();
  const map = buildPoe2Map(cfg, { snapshot: latestId });
  console.log('buildPoe2Map() in ' + (Date.now() - started) + ' ms');
  check('map.ok', map.ok === true, String(map.ok));
  check('map.snapshotId = pinned snapshot', map.snapshotId === latestId, map.snapshotId);
  check('map.generatedAt is an ISO timestamp',
    typeof map.generatedAt === 'string' && !Number.isNaN(new Date(map.generatedAt).getTime()),
    map.generatedAt);

  // --- character ----------------------------------------------------------
  section('CHARACTER');
  const character = map.character || {};
  check('character.name = expected role', character.name === EXPECTED_NAME, JSON.stringify(character.name));
  check('character.level >= 98', Number(character.level) >= 98, 'level=' + character.level);
  check('character.className = ' + EXPECTED_CLASS, character.className === EXPECTED_CLASS, JSON.stringify(character.className));
  check('character.league present', typeof character.league === 'string' && character.league.length > 0, JSON.stringify(character.league));
  check('account present', typeof map.account === 'string' && map.account.length > 0, String(map.account));

  // --- counts -------------------------------------------------------------
  section('COUNTS');
  for (const key of ['equipment', 'skills', 'jewels', 'talentNodes', 'weaponSet1', 'weaponSet2', 'ascendancyNodes']) {
    check('counts.' + key + ' = ' + EXPECTED[key], map.counts[key] === EXPECTED[key], 'got ' + map.counts[key]);
  }
  check('summary.counts.equipment matches map', summaryCounts.equipment === map.counts.equipment, 'got ' + summaryCounts.equipment);
  check('summary.counts.skills matches map', summaryCounts.skills === map.counts.skills, 'got ' + summaryCounts.skills);
  check('summary.counts.treeJewels matches map.jewels', summaryCounts.treeJewels === map.counts.jewels, 'got ' + summaryCounts.treeJewels);
  check('summary.counts.talentNodes matches map', summaryCounts.talentNodes === map.counts.talentNodes, 'got ' + summaryCounts.talentNodes);
  check('summary.counts.weaponSet1Nodes matches map', summaryCounts.weaponSet1Nodes === map.counts.weaponSet1, 'got ' + summaryCounts.weaponSet1Nodes);
  check('summary.counts.weaponSet2Nodes matches map', summaryCounts.weaponSet2Nodes === map.counts.weaponSet2, 'got ' + summaryCounts.weaponSet2Nodes);
  check('counts.socketedItems matches the normalizer (granted gems excluded)',
    map.counts.socketedItems === summaryCounts.socketedItems,
    map.counts.socketedItems + ' vs ' + summaryCounts.socketedItems);
  check('counts.grantedSkills counted', map.counts.grantedSkills >= 1, 'got ' + map.counts.grantedSkills);

  // --- equipment ----------------------------------------------------------
  section('EQUIPMENT');
  const equipment = Array.isArray(map.equipment) ? map.equipment : [];
  check('equipment length = ' + EXPECTED.equipment, equipment.length === EXPECTED.equipment, 'got ' + equipment.length);
  check('every equipment row has slot + slotLabel',
    equipment.every((item) => typeof item.slot === 'string' && item.slot.length > 0 && typeof item.slotLabel === 'string' && item.slotLabel.length > 0),
    equipment.filter((item) => !item.slot || !item.slotLabel).length + ' missing');
  const withIcon = equipment.filter((item) => typeof item.icon === 'string' && /^https?:\/\//.test(item.icon));
  check('every equipment row has an icon URL', withIcon.length === equipment.length, withIcon.length + '/' + equipment.length);
  check('every equipment row has a rarity', equipment.every((item) => typeof item.rarity === 'string' && item.rarity.length > 0));
  check('every equipment row has ilvl/corrupted/links fields',
    equipment.every((item) => isFiniteNumber(item.ilvl) && typeof item.corrupted === 'boolean' && isFiniteNumber(item.links)));
  check('every equipment row has a modsText array',
    equipment.every((item) => Array.isArray(item.modsText) && item.modsText.length > 0),
    equipment.filter((item) => !item.modsText || item.modsText.length === 0).length + ' without mods');
  check('equipment sorted by sheet slot (Weapon first)',
    equipment[0] && equipment[0].slot === 'Weapon' && equipment.some((item) => item.slot === 'BodyArmour'));
  const socketed = equipment.filter((item) => Array.isArray(item.socketedItems) && item.socketedItems.length > 0);
  check('socketed runes/jewels present on equipment', socketed.length > 0, socketed.length + ' items');
  check('socketed item rows have name + icon (+ rarity or frame type)',
    socketed.every((item) => item.socketedItems.every((entry) =>
      entry.name && entry.icon && (entry.rarity || entry.frameTypeId))),
    JSON.stringify(socketed[0] ? socketed[0].socketedItems.slice(0, 1) : []));

  // --- skills -------------------------------------------------------------
  section('SKILLS');
  const skills = Array.isArray(map.skills) ? map.skills : [];
  check('skills length = ' + EXPECTED.skills, skills.length === EXPECTED.skills, 'got ' + skills.length);
  check('every skill has a name', skills.every((skill) => typeof skill.name === 'string' && skill.name.length > 0));
  check('every skill has gemSockets array', skills.every((skill) => Array.isArray(skill.gemSockets)));
  check('every skill has gemTabs with pages',
    skills.every((skill) => Array.isArray(skill.gemTabs) && skill.gemTabs.length > 0 &&
      skill.gemTabs.every((tab) => Array.isArray(tab.pages) && tab.pages.length > 0)),
    skills.filter((skill) => !skill.gemTabs || skill.gemTabs.length === 0).length + ' without gemTabs');
  const withStats = skills.filter((skill) => skill.gemTabs.some((tab) => tab.pages.some((page) => page.stats.length > 0)));
  check('gem tab pages carry stat lines', withStats.length > 0, withStats.length + '/' + skills.length);
  check('supports (socketed support gems) parsed', skills.reduce((total, skill) => total + skill.supports.length, 0) > 0,
    'supports=' + skills.reduce((total, skill) => total + skill.supports.length, 0));
  check('every skill level is numeric', skills.every((skill) => isFiniteNumber(skill.level)),
    skills.filter((skill) => !isFiniteNumber(skill.level)).length + ' missing level');
  check('skills have icon URLs', skills.filter((skill) => typeof skill.icon === 'string' && skill.icon.length > 0).length === skills.length,
    skills.filter((skill) => !skill.icon).length + ' without icon');

  // --- jewels -------------------------------------------------------------
  section('JEWELS');
  const jewels = Array.isArray(map.jewels) ? map.jewels : [];
  check('jewels length = ' + EXPECTED.jewels, jewels.length === EXPECTED.jewels, 'got ' + jewels.length);
  check('jewel socketIds match PassiveJewel_N',
    jewels.every((jewel) => /^PassiveJewel_\d+$/.test(jewel.socketId)),
    jewels.map((jewel) => jewel.socketId).join(', '));
  check('jewel socketIndex numeric', jewels.every((jewel) => isFiniteNumber(jewel.socketIndex)));
  check('jewel rows keep rarity/ilvl/modsText/jewelType',
    jewels.every((jewel) => typeof jewel.rarity === 'string' && isFiniteNumber(jewel.ilvl) &&
      Array.isArray(jewel.modsText) && jewel.modsText.length > 0 && typeof jewel.jewelType === 'string'),
    JSON.stringify(jewels[0] && { rarity: jewels[0].rarity, ilvl: jewels[0].ilvl, jewelType: jewels[0].jewelType }));
  check('jewel rows link to a tree node id', jewels.every((jewel) => isFiniteNumber(jewel.nodeId)));

  // --- talents ------------------------------------------------------------
  section('TALENTS');
  const talents = map.talents || {};
  check('talents.available', talents.available === true, String(talents.available));
  check('talents.nodes = ' + EXPECTED.talentNodes, talents.nodes.length === EXPECTED.talentNodes, 'got ' + talents.nodes.length);
  check('every talent node resolved (id/name/stats)',
    talents.nodes.every((node) => isFiniteNumber(node.id) && typeof node.name === 'string' && node.name.length > 0 && Array.isArray(node.stats)));
  check('talents.weaponSet1 = ' + EXPECTED.weaponSet1, talents.weaponSet1.length === EXPECTED.weaponSet1, 'got ' + talents.weaponSet1.length);
  check('talents.weaponSet2 = ' + EXPECTED.weaponSet2, talents.weaponSet2.length === EXPECTED.weaponSet2, 'got ' + talents.weaponSet2.length);
  const ascendancyNames = Object.keys(talents.ascendancy.byAscendancy || {});
  check('ascendancy group present', ascendancyNames.length > 0, JSON.stringify(ascendancyNames));
  check('ascendancy nodes = ' + EXPECTED.ascendancyNodes,
    talents.ascendancy.count === EXPECTED.ascendancyNodes, 'got ' + talents.ascendancy.count);
  const ascendancyNodes = ascendancyNames.reduce((total, name) => total + talents.ascendancy.byAscendancy[name].length, 0);
  check('byAscendancy node count matches count', ascendancyNodes === talents.ascendancy.count, ascendancyNodes + ' vs ' + talents.ascendancy.count);
  check('notables present', talents.nodes.filter((node) => node.isNotable).length > 0,
    'notables=' + talents.nodes.filter((node) => node.isNotable).length);
  check('jewel sockets present in talent nodes', talents.nodes.filter((node) => node.isJewelSocket).length === EXPECTED.jewels,
    'got ' + talents.nodes.filter((node) => node.isJewelSocket).length);

  // --- talent graph / SVG -------------------------------------------------
  section('TALENT GRAPH');
  const graph = map.talentGraph || {};
  check('talentGraph.available', graph.available === true, String(graph.available));
  check('talentGraph node count >= allocated nodes', graph.nodes.length >= talents.nodes.length,
    graph.nodes.length + ' nodes for ' + talents.nodes.length + ' allocated');
  check('talentGraph edges present', Array.isArray(graph.edges) && graph.edges.length > 0, 'edges=' + (graph.edges || []).length);
  check('talentGraph viewBox well formed', typeof graph.viewBox === 'string' && /^-?\d+ -?\d+ \d+ \d+$/.test(graph.viewBox), graph.viewBox);
  check('talentGraph node coordinates finite',
    graph.nodes.every((node) => isFiniteNumber(node.x) && isFiniteNumber(node.y)));
  check('talentGraph counts allocated/jewels/ascendancy',
    graph.counts.allocated === talents.nodes.length + talents.weaponSet1.length + talents.weaponSet2.length &&
    graph.counts.jewelSockets === EXPECTED.jewels && graph.counts.ascendancy >= EXPECTED.ascendancyNodes,
    JSON.stringify(graph.counts));
  const svg = talents.treeSvg;
  check('talents.treeSvg generated', typeof svg === 'string' && svg.length > 10000, 'chars=' + (svg ? svg.length : 0));
  check('treeSvg is inline SVG', typeof svg === 'string' && svg.startsWith('<svg') && svg.endsWith('</svg>'));
  check('treeSvg has viewBox/circles/lines',
    typeof svg === 'string' && svg.includes('viewBox="') && svg.includes('<circle') && svg.includes('<line'));
  check('treeSvg has searchable node attributes',
    typeof svg === 'string' && svg.includes('data-kind="node"') && svg.includes('class="talent-node'));
  check('treeSvg has no script tag', typeof svg === 'string' && !svg.includes('<script'));

  // --- geometry helpers ---------------------------------------------------
  section('GEOMETRY');
  const geometry = loadTreeGeometry(cfg);
  check('geometry nodes loaded', geometry.nodes.size > 1000, 'nodes=' + geometry.nodes.size);
  check('geometry groups loaded', geometry.groups.length > 0, 'groups=' + geometry.groups.length);
  const treeNode = geometry.nodes.get(Number(talents.nodes[0].id));
  const point = treeNodePoint(geometry, treeNode);
  check('treeNodePoint returns finite coordinates', point && isFiniteNumber(point.x) && isFiniteNumber(point.y),
    JSON.stringify(point));
  check('stripMarkup removes rich-text markers',
    stripMarkup('[Resistances|\u706b\u7130\u6297\u6027] +27%') === '\u706b\u7130\u6297\u6027 +27%',
    JSON.stringify(stripMarkup('[Resistances|\u706b\u7130\u6297\u6027] +27%')));

  // --- HTML render --------------------------------------------------------
  section('HTML');
  const renderStarted = Date.now();
  const result = await renderPoe2Html(cfg, { snapshot: latestId });
  console.log('renderPoe2Html() in ' + (Date.now() - renderStarted) + ' ms');
  check('render.ok', result.ok === true, String(result.ok));
  check('render.snapshotId', result.snapshotId === latestId, result.snapshotId);
  check('render.bytes > 20000', isFiniteNumber(result.bytes) && result.bytes > 20000, 'bytes=' + result.bytes);
  check('snapshot HTML exists', fs.existsSync(result.path), result.path);
  check('reports/latest-character.html exists', fs.existsSync(result.latestPath), result.latestPath);
  const fileStat = fs.existsSync(result.path) ? fs.statSync(result.path) : null;
  check('render.bytes matches file size', fileStat != null && fileStat.size === result.bytes,
    fileStat == null ? 'missing' : fileStat.size + ' vs ' + result.bytes);
  check('latest-character.html is a copy of the snapshot file',
    fs.existsSync(result.latestPath) && fs.readFileSync(result.latestPath, 'utf8') === fs.readFileSync(result.path, 'utf8'));
  check('snapshot file name carries the snapshot id',
    path.basename(result.path) === 'character-view-' + latestId + '.html', path.basename(result.path));

  const html = fs.readFileSync(result.path, 'utf8');
  check('HTML contains character name', html.includes(EXPECTED_NAME));
  check('HTML contains latest marker', html.includes(ZH.latest));
  check('HTML contains section keywords (equipment/skills/talents/jewels)',
    html.includes(ZH.equipment) && html.includes(ZH.skills) && html.includes(ZH.talents) && html.includes(ZH.jewels));
  check('HTML contains the no-stash PoE2 note', html.includes(ZH.stashNote));
  check('HTML contains snapshot id', html.includes(latestId));
  check('HTML contains the simplified tree SVG', html.includes('class="tree-svg"') && html.includes('data-talent-kind="notable"'));
  check('HTML contains equipment/skill/jewel/talent item hooks',
    html.includes('data-kind="equipment"') && html.includes('data-kind="skill"') &&
    html.includes('data-kind="jewel"') && html.includes('data-kind="node"'));
  check('HTML contains the search box', html.includes('id="search"') && html.includes('id="search-hint"'));
  check('HTML is a complete document', html.startsWith('<!doctype html>') && html.trimEnd().endsWith('</html>'));
  check('HTML has no unresolved template markers', !html.includes('${'));
  check('HTML has no [object Object]', !html.includes('[object Object]'));
  check('HTML has no "undefined" literal', !html.includes('undefined'));
  check('HTML has no NaN literal', !html.includes('NaN'));
  // the embedded JSON payload must be valid and carry the same counts
  const payloadMatch = html.match(/<script id="payload" type="application\/json">([\s\S]*?)<\/script>/);
  let payload = null;
  try {
    payload = payloadMatch ? JSON.parse(payloadMatch[1]) : null;
  } catch {
    payload = null;
  }
  check('embedded payload JSON parses', payload != null);
  check('payload carries counts and talents',
    payload != null && payload.counts && payload.counts.talentNodes === EXPECTED.talentNodes &&
    payload.talents && payload.talents.nodes.length === EXPECTED.talentNodes,
    payload == null ? 'no payload' : 'talentNodes=' + payload.counts.talentNodes);

  // --- loopback URL -------------------------------------------------------
  section('URL');
  if (typeof result.url === 'string' && result.url.length > 0) {
    check('url starts with http://127.0.0.1', result.url.startsWith('http://127.0.0.1'), result.url);
    check('url points at latest-character.html', result.url.endsWith('/latest-character.html'), result.url);
    check('snapshotUrl points at the snapshot file',
      typeof result.snapshotUrl === 'string' && result.snapshotUrl.endsWith('/character-view-' + latestId + '.html'),
      result.snapshotUrl);
    try {
      const response = await fetch(result.url);
      const body = await response.text();
      check('loopback URL serves the rendered page', response.ok && body.includes(EXPECTED_NAME),
        'status=' + response.status + ' bytes=' + body.length);
    } catch (error) {
      skip('loopback URL fetch', error && error.message ? error.message : String(error));
    }
  } else {
    skip('url checks', 'local HTML server unavailable: ' + String(result.serverError || result.url));
  }

  // --- summary ------------------------------------------------------------
  section('SUMMARY');
  const report = {
    snapshotId: latestId,
    character: {
      name: character.name,
      level: character.level,
      className: character.className,
      league: character.league
    },
    counts: map.counts,
    talentGraph: {
      available: graph.available,
      nodes: graph.nodes.length,
      edges: graph.edges.length,
      allocated: graph.counts.allocated,
      jewels: graph.counts.jewelSockets,
      ascendancy: graph.counts.ascendancy
    },
    html: {
      path: result.path,
      latestPath: result.latestPath,
      bytes: result.bytes,
      url: result.url || null
    },
    warnings: map.warnings,
    checks: { passed, failed: failures.length, skipped }
  };
  console.log(JSON.stringify(report, null, 2));

  if (failures.length > 0) {
    console.log('\nRESULT: FAIL (' + failures.length + ' failed, ' + passed + ' passed, ' + skipped + ' skipped)');
    console.log('failed checks:\n  - ' + failures.join('\n  - '));
    process.exit(1);
  }
  console.log('\nRESULT: PASS (' + passed + ' checks, ' + skipped + ' skipped)');
}

try {
  await main();
} catch (error) {
  console.error('FATAL ' + (error && error.stack ? error.stack : String(error)));
  process.exit(1);
}
