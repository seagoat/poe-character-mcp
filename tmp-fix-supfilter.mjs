import fs from 'node:fs';
const p = 'E:/worksrc/PathOfBuildingCommunity/_bdanalysis/poe-character-mcp/src/poe2/store.mjs';
let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const from = ".filter((item) => item && item.id && item.frameTypeId !== 'Gem' && item.support !== false)";
const to = '.filter((item) => item && item.id && item.support === true)';
if (!t.includes(from)) {
  console.error('MISS support filter');
  process.exit(1);
}
t = t.replace(from, to);
fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
console.log('support filter fixed');
