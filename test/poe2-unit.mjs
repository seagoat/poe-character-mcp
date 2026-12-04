#!/usr/bin/env node
// PoE2 end-to-end test: live WeGame fetch -> snapshot save -> read back.
//
//   node test/poe2-unit.mjs        (exit 0 = every check passed)
//
// Network is expected: the public WeGame companion API is read-only and needs
// no login (about 2-4 s for the 7 endpoints, 300 ms apart). When the live
// fetch fails the test degrades to the newest local snapshot and says so
// loudly; storage/read-back checks still run.
//
// Reference role (the current shared PoE2 role; the name is escaped below so
// this file stays ASCII). The expected numbers below are the *live* values as
// of 2026-12-03 11:00 (Lv98): 15 equipped items, 15 skills, 107 talent hashes,
// 23 + 24 weapon-set nodes, 6 tree jewels, 15 socketed items (16 socketed
// entries in the raw payload, one of them a granted weapon skill without an
// item id, kept on the weapon as grantedSkills), which makes 36 flat item rows
// (15 equipment + 15 socketed + 6 tree).
//
// Note: the older _bdanalysis/data_new sample was captured at Lv97 and had
// 106 hashes / 24 + 24 weapon-set nodes / 16 socketed items (37 rows); the
// character leveled up before this test was written. Update EXPECTED whenever
// the reference role changes gear or talents.
import fs from 'node:fs';

import { loadConfig } from '../src/config.mjs';
import { fetchPoe2Bundle, fetchPoe2Role, maskShareCode } from '../src/poe2/source.mjs';
import {
  savePoe2Snapshot,
  poe2DataDir,
  readPoe2Index,
  latestPoe2SnapshotId,
  resolvePoe2SnapshotId,
  readPoe2Snapshot,
  readPoe2History
} from '../src/poe2/store.mjs';

// "huang-gua-bu" (cucumber... not); kept escaped to keep this source ASCII.
const EXPECTED_NAME = '\u9ec4\u74dc\u4e0d';
const EXPECTED = {
  equipment: 15,
  skills: 15,
  talentNodes: 107,
  weaponSet1Nodes: 23,
  weaponSet2Nodes: 24,
  treeJewels: 6,
  socketedItems: 15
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

async function main() {
  const cfg = loadConfig();

  section('CONFIG');
  if (!cfg.poe2) {
    console.log('FAIL config.poe2 is missing from src/config.mjs');
    process.exit(1);
  }
  check('config.poe2 present', Boolean(cfg.poe2), 'root=' + cfg.poe2.root);
  check('config.poe2.enabled', cfg.poe2.enabled === true, String(cfg.poe2.enabled));
  const dataDir = poe2DataDir(cfg);
  check('data dir is creatable', Boolean(dataDir), dataDir);

  // --- live fetch --------------------------------------------------------
  section('FETCH');
  let bundle = null;
  let fetchError = null;
  let fetchMs = 0;
  const fetchStarted = Date.now();
  try {
    bundle = await fetchPoe2Bundle(cfg);
  } catch (error) {
    fetchError = error;
  }
  fetchMs = Date.now() - fetchStarted;
  const live = Boolean(bundle);
  if (live) {
    const role = bundle.role || {};
    console.log('live fetch ok in ' + fetchMs + ' ms: ' + role.name + ' Lv' + role.level + ' ' + role.class_name);
    console.log('share code: used=' + maskShareCode(bundle.shareCodeUsed) +
      ' returned=' + maskShareCode(bundle.shareCodeReturned) +
      ' rotated=' + bundle.shareCodeRotated);
    for (const warning of bundle.warnings || []) console.log('warning: ' + warning);
  } else {
    console.log('!! DEGRADED: live fetch failed: ' + (fetchError && fetchError.message ? fetchError.message : fetchError));
  }

  // --- save (live) or fall back to the newest local snapshot --------------
  section('SAVE');
  let saved = null;
  let saved2 = null;
  let snapshotId = null;
  if (live) {
    const saveStarted = Date.now();
    saved = savePoe2Snapshot(cfg, bundle);
    snapshotId = saved.snapshotId;
    console.log('saved ' + saved.snapshotId + ' in ' + (Date.now() - saveStarted) + ' ms -> ' + saved.dir);
    console.log('item events: ' + JSON.stringify(saved.events));
  } else {
    snapshotId = latestPoe2SnapshotId(cfg);
    if (!snapshotId) {
      console.log('FAIL no live fetch and no local PoE2 snapshot to fall back to');
      process.exit(1);
    }
    console.log('!! DEGRADED: using local snapshot ' + snapshotId + ' (data may be stale)');
  }

  const snap = readPoe2Snapshot(cfg, snapshotId);
  const summary = snap.summary || {};
  const items = Array.isArray(snap.items) ? snap.items : [];
  const counts = summary.counts || {};
  if (!live) {
    console.log('degraded snapshot path: ' + snap.dir);
  }

  // --- character + counts -------------------------------------------------
  section('COUNTS');
  const character = summary.character || {};
  check('character.name = expected role', character.name === EXPECTED_NAME, JSON.stringify(character.name));
  const minLevel = live ? 98 : 97;
  check('character.level >= ' + minLevel, Number(character.level) >= minLevel, 'level=' + character.level);
  for (const [key, expected] of Object.entries(EXPECTED)) {
    check('counts.' + key + ' = ' + expected, counts[key] === expected, 'got ' + counts[key]);
  }
  const talents = summary.talents || {};
  check('talents.hashes = ' + EXPECTED.talentNodes, Array.isArray(talents.hashes) && talents.hashes.length === EXPECTED.talentNodes,
    'got ' + (Array.isArray(talents.hashes) ? talents.hashes.length : 'n/a'));
  const specialisations = talents.specialisations || {};
  check('talents.specialisations.set1 = ' + EXPECTED.weaponSet1Nodes,
    Array.isArray(specialisations.set1) && specialisations.set1.length === EXPECTED.weaponSet1Nodes,
    'got ' + (Array.isArray(specialisations.set1) ? specialisations.set1.length : 'n/a'));
  check('talents.specialisations.set2 = ' + EXPECTED.weaponSet2Nodes,
    Array.isArray(specialisations.set2) && specialisations.set2.length === EXPECTED.weaponSet2Nodes,
    'got ' + (Array.isArray(specialisations.set2) ? specialisations.set2.length : 'n/a'));
  check('profile.totalTalentCount present', Number(summary.profile && summary.profile.totalTalentCount) > 0,
    'total=' + (summary.profile && summary.profile.totalTalentCount) +
    ' assigned=' + (summary.profile && summary.profile.assignedTalentCount));
  check('character.league present', typeof character.league === 'string' && character.league.length > 0, character.league);

  // --- flat item rows -----------------------------------------------------
  section('ITEMS');
  const byKind = { equipment: 0, socketed: 0, tree: 0 };
  for (const item of items) byKind[item.locationKind] = (byKind[item.locationKind] || 0) + 1;
  const expectedTotal = EXPECTED.equipment + EXPECTED.socketedItems + EXPECTED.treeJewels;
  check('items total = equipment + socketed + tree', items.length === expectedTotal,
    items.length + ' = ' + EXPECTED.equipment + ' + ' + EXPECTED.socketedItems + ' + ' + EXPECTED.treeJewels +
    ' (by kind: ' + JSON.stringify(byKind) + ')');
  const grantedSkills = (summary.equipment || []).reduce((total, item) => total + ((item && item.grantedSkills) || []).length, 0);
  check('no dropped-item warnings', !(summary.warnings || []).some((warning) => String(warning).includes('dropped')),
    (summary.warnings || []).length + ' summary warning(s)');
  console.log('granted weapon skills kept on equipment rows: ' + grantedSkills);
  for (const warning of summary.warnings || []) console.log('summary warning: ' + warning);
  check('summary.equipment rows have a slot',
    Array.isArray(summary.equipment) && summary.equipment.length === EXPECTED.equipment && summary.equipment.every((item) => item && item.slot),
    String(Array.isArray(summary.equipment) ? summary.equipment.length : 'n/a'));
  const missingKey = items.filter((item) => !item || !/^[0-9a-f]{64}$/.test(String(item.itemKey)));
  check('every item has a real itemKey (64 hex chars)', missingKey.length === 0, missingKey.length + ' missing');
  const itemGrantedSkills = (summary.skills || []).filter((skill) => skill && skill.itemKey == null);
  const badSkills = (summary.skills || []).filter(
    (skill) => !skill || typeof skill.name !== 'string' || skill.name === '' || skill.itemKey === 'undefined'
  );
  check('every skill has a name and no bogus itemKey', badSkills.length === 0,
    itemGrantedSkills.length + ' item-granted skill(s) with null itemKey');
  const badMods = items.filter((item) => !item || !Array.isArray(item.modsText));
  check('every item has a modsText array', badMods.length === 0, badMods.length + ' malformed');
  const keys = new Set(items.map((item) => item && item.itemKey));
  check('itemKeys are unique', keys.size === items.length, keys.size + ' unique of ' + items.length);
  const socketedRows = items.filter((item) => item.locationKind === 'socketed');
  check('socketed rows carry parentItemKey + socketIndex',
    socketedRows.length === counts.socketedItems &&
      socketedRows.every((item) => typeof item.parentItemKey === 'string' && Number.isInteger(item.socketIndex)),
    socketedRows.length + ' rows');
  const treeRows = items.filter((item) => item.locationKind === 'tree');
  check('tree jewel rows carry PassiveJewel_N socket ids',
    treeRows.length === EXPECTED.treeJewels && treeRows.every((item) => /^PassiveJewel_\d+$/.test(String(item.socketId))),
    treeRows.map((item) => item.socketId).join(','));

  // --- storage read-back --------------------------------------------------
  section('STORAGE');
  check('raw responses stored (7 endpoints)',
    snap.rawStatus.available === true && snap.rawStatus.files.length === 7,
    'files=' + snap.rawStatus.files.length + ' bytes=' + snap.rawStatus.bytes);
  const index = readPoe2Index(cfg);
  const indexEntry = index.snapshots.find((entry) => entry && String(entry.snapshotId) === String(snapshotId)) || null;
  check('index.json contains the snapshot', Boolean(indexEntry), index.snapshots.length + ' entries');
  check('index entry is ok with counts',
    Boolean(indexEntry) && indexEntry.ok === true && indexEntry.counts && indexEntry.counts.equipment === EXPECTED.equipment,
    indexEntry ? JSON.stringify(indexEntry.counts) : 'no entry');
  check('index entry keeps the share code masked',
    Boolean(indexEntry) && (!indexEntry.shareCodeMasked || indexEntry.shareCodeMasked.endsWith('...')),
    indexEntry ? indexEntry.shareCodeMasked : 'no entry');
  check('latest.txt points at the snapshot', latestPoe2SnapshotId(cfg) === snapshotId, latestPoe2SnapshotId(cfg));
  check('resolvePoe2SnapshotId("latest")', resolvePoe2SnapshotId(cfg, 'latest') === snapshotId);
  check('readPoe2Snapshot("latest")', readPoe2Snapshot(cfg, 'latest').snapshotId === snapshotId);
  let unknownThrew = false;
  try {
    resolvePoe2SnapshotId(cfg, 'does-not-exist-000000');
  } catch {
    unknownThrew = true;
  }
  check('resolvePoe2SnapshotId(unknown) throws', unknownThrew);

  // --- history ------------------------------------------------------------
  section('HISTORY');
  const characterHistory = readPoe2History(cfg, 'character');
  check('character history readable', Array.isArray(characterHistory) && characterHistory.length >= 1,
    characterHistory.length + ' rows');
  check('character history last row is this snapshot',
    characterHistory.length > 0 && characterHistory[characterHistory.length - 1].snapshotId === snapshotId,
    characterHistory.length > 0 ? characterHistory[characterHistory.length - 1].snapshotId : 'n/a');
  const itemHistory = readPoe2History(cfg, 'items');
  check('items history readable', Array.isArray(itemHistory), itemHistory.length + ' rows');
  let unknownHistoryThrew = false;
  try {
    readPoe2History(cfg, 'nope');
  } catch {
    unknownHistoryThrew = true;
  }
  check('readPoe2History(unknown) throws', unknownHistoryThrew);

  // --- second save: identical data must diff to zero events ---------------
  section('SECOND SAVE / DIFF');
  if (live) {
    const itemRowsBefore = readPoe2History(cfg, 'items').length;
    saved2 = savePoe2Snapshot(cfg, bundle);
    check('second save creates a distinct snapshot id', saved2.snapshotId !== saved.snapshotId,
      saved.snapshotId + ' -> ' + saved2.snapshotId);
    check('identical bundle produces 0 item events', saved2.events.total === 0, JSON.stringify(saved2.events));
    const itemRowsAfter = readPoe2History(cfg, 'items').length;
    check('items history row count unchanged by a no-op save', itemRowsAfter === itemRowsBefore,
      itemRowsBefore + ' -> ' + itemRowsAfter);
    const characterHistory2 = readPoe2History(cfg, 'character');
    check('character history got the second row',
      characterHistory2[characterHistory2.length - 1].snapshotId === saved2.snapshotId,
      characterHistory2.length + ' rows');
    check('latest now points at the second snapshot', latestPoe2SnapshotId(cfg) === saved2.snapshotId);
  } else {
    skip('second save / diff', 'degraded run (no bundle to save)');
  }

  // --- share code ---------------------------------------------------------
  section('SHARE CODE');
  if (live) {
    check('share code used present',
      typeof bundle.shareCodeUsed === 'string' && bundle.shareCodeUsed.length > 8,
      maskShareCode(bundle.shareCodeUsed));
    check('share code mask hides the tail',
      maskShareCode(bundle.shareCodeUsed) === bundle.shareCodeUsed.slice(0, 8) + '...',
      maskShareCode(bundle.shareCodeUsed));
    if (bundle.shareCodeReturned && bundle.shareCodeReturned !== bundle.shareCodeUsed) {
      let fileText = null;
      try {
        fileText = fs.readFileSync(bundle.shareCodeFile, 'utf8').trim();
      } catch {
        fileText = null;
      }
      check('rotated share code persisted to share_code.txt', fileText === bundle.shareCodeReturned, bundle.shareCodeFile);
    } else {
      skip('rotated share code persisted', 'API returned the same share code');
    }
  } else {
    skip('share code checks', 'degraded run');
  }

  // --- status probe -------------------------------------------------------
  section('STATUS PROBE');
  if (live) {
    const probe = await fetchPoe2Role(cfg);
    check('fetchPoe2Role ok', probe.ok === true, probe.ok ? probe.name + ' Lv' + probe.level : probe.error);
    check('fetchPoe2Role name/level',
      probe.ok === true && probe.name === EXPECTED_NAME && Number(probe.level) >= 98,
      probe.ok ? 'Lv' + probe.level : 'not ok');
    check('fetchPoe2Role never returns the raw share code',
      !JSON.stringify(probe).includes(String(bundle.shareCodeUsed)),
      'masked=' + probe.shareCodeMasked);
  } else {
    skip('fetchPoe2Role', 'degraded run');
  }

  // --- summary ------------------------------------------------------------
  section('SUMMARY');
  const report = {
    mode: live ? 'live' : 'degraded',
    fetchMs,
    firstSnapshotId: saved ? saved.snapshotId : null,
    secondSnapshotId: saved2 ? saved2.snapshotId : null,
    snapshotPath: saved ? saved.dir : snap.dir,
    dataDir,
    character: {
      name: character.name,
      level: character.level,
      className: character.className,
      league: character.league
    },
    counts,
    items: { total: items.length, ...byKind },
    shareCodeUsed: maskShareCode(bundle && bundle.shareCodeUsed),
    shareCodeReturned: maskShareCode(bundle && bundle.shareCodeReturned),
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
