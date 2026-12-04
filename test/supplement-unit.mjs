// Offline tests for the character supplement side table and PoB XML merge.
// Run: node test/supplement-unit.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  saveSupplement,
  loadSupplement,
  applySupplementToXml,
  normalizeEntities,
  supplementFile
} from '../src/supplement.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poe-sup-'));
const cfg = { cacheDir: dir };

const SAMPLE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<PathOfBuilding>
\t<Build ascendClassName="Necromancer" className="Witch" level="94" targetVersion="3_0" viewMode="SKILLS">
\t\t</Build>
\t<Config activeConfigSet="1">
\t\t<ConfigSet id="1" title="Default"/>
\t</Config>
\t<Import exportParty="false"/>
</PathOfBuilding>
`;

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('ok  ' + name);
  } catch (error) {
    console.error('FAIL ' + name);
    console.error('     ' + (error && error.message ? error.message : String(error)));
    process.exitCode = 1;
  }
}

test('save then load round-trips every section', () => {
  const saved = saveSupplement(cfg, {
    characterName: '叁翼丝瓜',
    entities: { spectres: ['Metadata/Monsters/PerfectForestWarrior', { id: 'Metadata/Monsters/DancingSword' }] },
    customMods: '10% increased Damage\n+5 to Level of all Skill Gems',
    configInputs: { enemyIsBoss: 'Pinnacle', conditionStationary: true, enemyLevel: 85 }
  });
  assert.equal(saved.entities.spectres.length, 2);
  assert.equal(saved.customMods.split('\n').length, 2);

  const loaded = loadSupplement(cfg, { characterName: '叁翼丝瓜' });
  assert.equal(loaded.entities.spectres[0].id, 'Metadata/Monsters/PerfectForestWarrior');
  assert.equal(loaded.entities.spectres[1].id, 'Metadata/Monsters/DancingSword');
  assert.equal(loaded.configInputs.enemyLevel, 85);
  assert.equal(loaded.configInputs.conditionStationary, true);
  assert.ok(loaded.updatedAt, 'updatedAt is set');
  assert.ok(fs.existsSync(supplementFile(cfg, 'poe1', '叁翼丝瓜')));
});

test('set is a partial upsert: omitted sections keep their value', () => {
  saveSupplement(cfg, { characterName: '叁翼丝瓜', customMods: 'only this changed' });
  const loaded = loadSupplement(cfg, { characterName: '叁翼丝瓜' });
  assert.equal(loaded.customMods, 'only this changed');
  assert.equal(loaded.entities.spectres.length, 2, 'entities untouched');
  assert.equal(loaded.configInputs.enemyLevel, 85, 'configInputs untouched');
});

test('missing character returns an empty supplement, not an error', () => {
  const loaded = loadSupplement(cfg, { characterName: '没有人' });
  assert.equal(loaded.updatedAt, null);
  assert.deepEqual(loaded.entities.spectres, []);
  assert.equal(loaded.customMods, '');
});

test('normalizeEntities caps spectres and drops empties', () => {
  const entities = normalizeEntities({
    spectres: [...Array.from({ length: 12 }, (_, i) => `id-${i}`), { name: 'no id' }],
    animateGuardian: [{ slot: 'Helmet', itemText: 'Rarity: UNIQUE' }, {}]
  });
  assert.equal(entities.spectres.length, 10);
  assert.equal(entities.animateGuardian.length, 1);
});

test('applySupplementToXml writes spectres and config inputs', () => {
  const supplement = {
    entities: { spectres: [{ id: 'Metadata/Monsters/PerfectForestWarrior' }, { id: 'Metadata/Monsters/DancingSword' }] },
    customMods: '10% increased Damage\n+5 to Level of all Skill Gems',
    configInputs: { enemyIsBoss: 'Pinnacle', conditionStationary: true, enemyLevel: 85 }
  };
  const { xml, applied, skipped } = applySupplementToXml(SAMPLE_XML, supplement);
  assert.equal(applied.spectres, 2);
  assert.equal(applied.customMods, true);
  assert.equal(applied.configInputs, 3);
  assert.deepEqual(skipped, []);

  assert.match(xml, /<PathOfBuilding>\n\t<Spectre id="Metadata\/Monsters\/PerfectForestWarrior"\/>/);
  assert.match(xml, /<ConfigSet id="1" title="Default">/);
  assert.match(xml, /<Input name="customMods" string="10% increased Damage&#10;\+5 to Level of all Skill Gems"\/>/);
  assert.match(xml, /<Input name="enemyIsBoss" string="Pinnacle"\/>/);
  assert.match(xml, /<Input name="conditionStationary" boolean="true"\/>/);
  assert.match(xml, /<Input name="enemyLevel" number="85"\/>/);
  assert.match(xml, /<\/ConfigSet>/);
});

test('applying twice does not duplicate spectres or inputs', () => {
  const supplement = {
    entities: { spectres: [{ id: 'Metadata/Monsters/PerfectForestWarrior' }] },
    customMods: '10% increased Damage',
    configInputs: { enemyLevel: 85 }
  };
  const once = applySupplementToXml(SAMPLE_XML, supplement).xml;
  const twice = applySupplementToXml(once, supplement).xml;
  assert.equal((twice.match(/<Spectre id=/g) || []).length, 1);
  assert.equal((twice.match(/name="customMods"/g) || []).length, 1);
  assert.equal((twice.match(/name="enemyLevel"/g) || []).length, 1);
});

test('a file without <ConfigSet> reports what it skipped', () => {
  const bare = '<?xml version="1.0"?>\n<PathOfBuilding>\n</PathOfBuilding>\n';
  const { xml, applied, skipped } = applySupplementToXml(bare, {
    entities: { spectres: [] },
    customMods: 'x',
    configInputs: {}
  });
  assert.equal(applied.customMods, true);
  assert.equal(xml, bare, 'xml untouched when there is nowhere to write');
  assert.ok(skipped.some((line) => line.includes('ConfigSet')));
});

console.log(`\n${passed} supplement test groups passed${process.exitCode ? ' (with failures)' : ''}`);
fs.rmSync(dir, { recursive: true, force: true });
