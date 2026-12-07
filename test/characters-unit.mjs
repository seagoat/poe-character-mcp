// Offline tests for the C-11 multi-character contract:
// characters_list, per-character snapshot resolution and PoE2 share-code targets.
//
// Run: node test/characters-unit.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { listCharacters } from '../src/characters.mjs';
import { resolveSnapshotId, latestByCharacter } from '../src/paths.mjs';
import { listShareTargets, resolveShareTarget } from '../src/poe2/source.mjs';
import { latestPoe2SnapshotId, readPoe2Index, resolvePoe2SnapshotId, savePoe2Snapshot } from '../src/poe2/store.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'poe-chars-'));
const pipe = path.join(root, 'poe1');
const poe2Root = path.join(root, 'poe2');

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function makePoe1Snapshot(id, character) {
  const dir = path.join(pipe, 'data', 'snapshots', id);
  writeJson(path.join(dir, 'normalized', 'summary.json'), {
    schema: 2,
    snapshotId: id,
    accountName: 'acct#1',
    character,
    counts: { equipment: 1, inventory: 0, stashItems: 0, passiveNodes: 1 },
    warnings: []
  });
  writeJson(path.join(dir, 'raw', 'characters.json'), [
    { name: 'MainChar', level: 94, class: 'Witch', league: 'S31' },
    { name: 'AltChar', level: 80, class: 'Ranger', league: 'S31' }
  ]);
}

function makePoe2Snapshot(id, character) {
  const dir = path.join(poe2Root, 'data', 'snapshots', id);
  writeJson(path.join(dir, 'normalized', 'summary.json'), {
    schema: 1,
    snapshotId: id,
    generatedAt: '2026-12-04T00:00:00Z',
    account: { name: 'acct#1' },
    character,
    counts: { equipment: 1, skills: 1, treeJewels: 0, totalItems: 1 },
    warnings: []
  });
  writeJson(path.join(dir, 'normalized', 'items.json'), { schema: 1, game: 'poe2', snapshotId: id, items: [] });
}

// ---- PoE1 fixture ---------------------------------------------------------
makePoe1Snapshot('20260101-111111', { name: 'MainChar', level: 94, class: 'Witch', league: 'S31' });
makePoe1Snapshot('20260102-222222', { name: 'AltChar', level: 80, class: 'Ranger', league: 'S31' });
writeJson(path.join(pipe, 'data', 'index.json'), {
  schema: 2,
  snapshots: [
    { snapshotId: '20260101-111111', ok: true, characterName: 'MainChar', accountName: 'acct#1', league: 'S31', counts: {} },
    { snapshotId: '20260102-222222', ok: true, characterName: 'AltChar', accountName: 'acct#1', league: 'S31', counts: {} }
  ],
  latestByCharacter: { MainChar: '20260101-111111', AltChar: '20260102-222222' }
});
fs.writeFileSync(path.join(pipe, 'data', 'latest.txt'), '20260101-111111\n', 'utf8');

// ---- PoE2 fixture ---------------------------------------------------------
makePoe2Snapshot('20260103-333333', { name: 'Poe2Main', level: 98, className: 'Gemling Legionnaire', league: 'L' });
makePoe2Snapshot('20260104-444444', { name: 'Poe2Alt', level: 70, className: 'Ranger', league: 'L' });
writeJson(path.join(poe2Root, 'data', 'index.json'), {
  schema: 1,
  game: 'poe2',
  snapshots: [
    { snapshotId: '20260103-333333', ok: true, characterName: 'Poe2Main', league: 'L', counts: {} },
    { snapshotId: '20260104-444444', ok: true, characterName: 'Poe2Alt', league: 'L', counts: {} }
  ],
  latestByCharacter: { Poe2Main: '20260103-333333', Poe2Alt: '20260104-444444' }
});
fs.writeFileSync(path.join(poe2Root, 'data', 'latest.txt'), '20260103-333333\n', 'utf8');

const cfg = {
  pipelineRoot: pipe,
  cacheDir: path.join(root, 'cache'),
  poe2: {
    enabled: true,
    root: poe2Root,
    characterName: 'Poe2Main',
    accountName: 'acct#1',
    league: 'L',
    shareCode: 'primary-code-abcdefghijklmnopqrstuvwxyz123456',
    shareCodeFile: path.join(poe2Root, 'data', 'share_code.txt'),
    shareCodes: {
      Poe2Alt: { shareCode: 'alt-code-abcdefghijklmnopqrstuvwxyz123456', league: 'L' }
    }
  }
};
fs.mkdirSync(path.join(poe2Root, 'data'), { recursive: true });
fs.writeFileSync(path.join(poe2Root, 'data', 'share_code.txt'), cfg.poe2.shareCode + '\n', 'utf8');

let passed = 0;
const cases = [];
function test(name, fn) {
  cases.push([name, fn]);
}

test('characters_list PoE1 returns all account characters and channels', async () => {
  const result = await listCharacters(cfg, { game: 'poe1' });
  assert.equal(result.game, 'poe1');
  assert.equal(result.accountName, 'acct#1');
  assert.equal(result.count, 2);
  const main = result.characters.find((c) => c.name === 'MainChar');
  const alt = result.characters.find((c) => c.name === 'AltChar');
  assert.equal(main.level, 94);
  assert.equal(main.latestSnapshotId, '20260101-111111');
  assert.equal(alt.latestSnapshotId, '20260102-222222');
  assert.equal(result.latestByCharacter.AltChar, '20260102-222222');
  assert.equal(result.source, 'raw/characters.json');
});

test('characters_list PoE2 exposes the share-code dictionary', async () => {
  const result = await listCharacters(cfg, { game: 'poe2' });
  assert.equal(result.game, 'poe2');
  assert.equal(result.count, 2);
  const main = result.characters.find((c) => c.name === 'Poe2Main');
  const alt = result.characters.find((c) => c.name === 'Poe2Alt');
  assert.equal(main.primary, true);
  assert.equal(main.latestSnapshotId, '20260103-333333');
  assert.equal(main.level, 98);
  assert.equal(alt.primary, false);
  assert.equal(alt.latestSnapshotId, '20260104-444444');
  assert.ok(main.shareCodeMasked.includes('...'));
  assert.ok(!JSON.stringify(result).includes(cfg.poe2.shareCode), 'full share codes are never returned');
});

test('resolveSnapshotId honours the per-character channel', () => {
  assert.equal(resolveSnapshotId(cfg, 'latest', { characterName: 'AltChar' }), '20260102-222222');
  assert.equal(resolveSnapshotId(cfg, 'latest', { characterName: 'MainChar' }), '20260101-111111');
  assert.equal(resolveSnapshotId(cfg, 'latest'), '20260101-111111', 'global latest.txt stays primary');
  assert.throws(() => resolveSnapshotId(cfg, 'latest', { characterName: 'Nobody' }), /No snapshot found for character/);
});

test('resolveSnapshotId can fall back to summary scanning without a channel map', () => {
  const indexFile = path.join(pipe, 'data', 'index.json');
  const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  index.latestByCharacter = {};
  fs.writeFileSync(indexFile, JSON.stringify(index), 'utf8');
  assert.equal(resolveSnapshotId(cfg, 'latest', { characterName: 'AltChar' }), '20260102-222222');
  assert.deepEqual(latestByCharacter(cfg), {});
});

test('PoE2 share targets resolve by character name and mask codes', () => {
  const targets = listShareTargets(cfg);
  assert.equal(targets.length, 2);
  const main = resolveShareTarget(cfg, 'Poe2Main');
  const alt = resolveShareTarget(cfg, 'Poe2Alt');
  assert.equal(main.primary, true);
  assert.equal(main.shareCode, cfg.poe2.shareCode);
  assert.equal(alt.shareCode, cfg.poe2.shareCodes.Poe2Alt.shareCode);
  assert.throws(() => resolveShareTarget(cfg, 'Nobody'), /Unknown PoE2 character/);
});

test('PoE2 latestByCharacter and per-character resolution', () => {
  assert.equal(latestPoe2SnapshotId(cfg, { characterName: 'Poe2Alt' }), '20260104-444444');
  assert.equal(latestPoe2SnapshotId(cfg), '20260103-333333', 'global latest.txt stays primary');
  assert.equal(resolvePoe2SnapshotId(cfg, 'latest', { characterName: 'Poe2Alt' }), '20260104-444444');
  assert.deepEqual(readPoe2Index(cfg).latestByCharacter, {
    Poe2Main: '20260103-333333',
    Poe2Alt: '20260104-444444'
  });
});

test('PoE2 save keeps latest.txt on the primary character', () => {
  const baseRaw = {
    GetRoleInfo: { role: { name: 'Poe2Alt2', level: 70, class_name: 'Ranger', league: 'L' } },
    GetEquipments: { equipments: [] },
    GetSkills: { skills: [] },
    GetJewels: { jewel_data: '[]' },
    GetTalentTree: { talent_tree: { hashes: [], specialisations: { set1: [], set2: [] }, jewel_data: {} } },
    GetRoleProfile: {},
    GetRoleSummary: {}
  };
  const altBundle = { fetchedAt: new Date().toISOString(), characterName: 'Poe2Alt2', raw: baseRaw };
  const savedAlt = savePoe2Snapshot(cfg, altBundle);
  assert.equal(savedAlt.characterName, 'Poe2Alt2');
  assert.equal(readPoe2Index(cfg).latestByCharacter.Poe2Alt2, savedAlt.snapshotId);
  assert.equal(fs.readFileSync(path.join(poe2Root, 'data', 'latest.txt'), 'utf8').trim(), '20260103-333333', 'alt save must not move latest.txt');

  baseRaw.GetRoleInfo.role.name = 'Poe2Main';
  const mainBundle = { fetchedAt: new Date().toISOString(), characterName: 'Poe2Main', raw: baseRaw };
  const savedMain = savePoe2Snapshot(cfg, mainBundle);
  assert.equal(readPoe2Index(cfg).latestByCharacter.Poe2Main, savedMain.snapshotId);
  assert.equal(fs.readFileSync(path.join(poe2Root, 'data', 'latest.txt'), 'utf8').trim(), savedMain.snapshotId, 'primary save moves latest.txt');
});

for (const [name, fn] of cases) {
  try {
    await fn();
    passed += 1;
    console.log('ok  ' + name);
  } catch (error) {
    console.error('FAIL ' + name);
    console.error('     ' + (error && error.message ? error.message : String(error)));
    process.exitCode = 1;
  }
}

console.log(`\n${passed} character test groups passed${process.exitCode ? ' (with failures)' : ''}`);
fs.rmSync(root, { recursive: true, force: true });
