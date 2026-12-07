import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { computeWealthFromSnapshotDir } from '../src/wealth.mjs';

test('computeWealthFromSnapshotDir separates unbound and lockedToAccount bound currency cleanly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poe-char-wealth-'));
  try {
    const raw = path.join(dir, 'raw');
    fs.mkdirSync(raw, { recursive: true });
    fs.writeFileSync(
      path.join(raw, 'stash_tabs.json'),
      JSON.stringify({
        tabs: [
          { i: 0, n: '通货', type: 'CurrencyStash' },
          { i: 1, n: '通货2', type: 'CurrencyStash' }
        ]
      })
    );
    fs.writeFileSync(
      path.join(raw, 'items.json'),
      JSON.stringify({
        items: [
          { inventoryId: 'MainInventory', frameType: 5, typeLine: '混沌石', stackSize: 15 },
          { inventoryId: 'BodyArmour', frameType: 3, typeLine: '血誓' }
        ]
      })
    );
    fs.writeFileSync(
      path.join(raw, 'stash_tab_0.json'),
      JSON.stringify({
        items: [
          { frameType: 5, typeLine: '神圣石', stackSize: 4 },
          { frameType: 5, typeLine: '混沌石', stackSize: 120 },
          { frameType: 3, name: '王者之刃', typeLine: '霸主巨斧', note: '~price 8 divine' }
        ]
      })
    );
    fs.writeFileSync(
      path.join(raw, 'stash_tab_1.json'),
      JSON.stringify({
        items: [
          { frameType: 5, typeLine: '神圣石', stackSize: 2, lockedToAccount: true },
          { frameType: 5, typeLine: '混沌石', stackSize: 30, lockedToAccount: true }
        ]
      })
    );

    const res = computeWealthFromSnapshotDir(dir, { snapshotId: '20261205-test' });
    assert.equal(res.liquidUnbound.divine, 4);
    assert.equal(res.liquidUnbound.chaos, 135);
    assert.equal(res.accountBound.divine, 2);
    assert.equal(res.accountBound.chaos, 30);
    assert.equal(res.pricedStashCount, 1);
    assert.equal(res.pricedStashItems[0].note, '~price 8 divine');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
