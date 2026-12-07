// Liquid currency & wealth breakdown for PoE1 CN snapshots (C-13).
//
// Reads raw stash_tab_*.json and raw/items.json (MainInventory) directly so the
// exact Tencent CN `lockedToAccount` flag cleanly separates tradable unbound
// orbs from account-bound orbs without any extra network calls.
import fs from 'node:fs';
import path from 'node:path';
import { listSnapshots, snapshotDir, readSummary, readManifest } from './paths.mjs';

const KEY_CURRENCY_KEYS = [
  ['divine', '神圣石'],
  ['chaos', '混沌石'],
  ['exalted', '崇高石'],
  ['mirror', '卡兰德的魔镜'],
  ['mirrorShard', '魔镜碎片'],
  ['gcp', '宝石匠的棱镜'],
  ['annul', '剥离石'],
  ['fracturing', '分裂石'],
  ['ancient', '远古石'],
  ['veiledChaos', '隐匿混沌石'],
  ['veiledOrb', '隐匿石'],
  ['regal', '富豪石'],
  ['vaal', '瓦尔宝珠'],
  ['fusing', '链接石'],
  ['chrom', '幻色石'],
  ['scouring', '重铸石'],
  ['alteration', '改造石'],
  ['alchemy', '点金石'],
  ['regret', '后悔石'],
  ['unmaking', '撤回石'],
  ['prismaticCatalyst', '棱光催化剂']
];

const CN_TO_KEY = new Map(KEY_CURRENCY_KEYS.map(([k, cn]) => [cn, k]));

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function emptyBucket() {
  return {
    divine: 0,
    chaos: 0,
    exalted: 0,
    mirror: 0,
    mirrorShard: 0,
    gcp: 0,
    annul: 0,
    fracturing: 0,
    ancient: 0,
    veiledChaos: 0,
    veiledOrb: 0,
    prismaticCatalyst: 0,
    all: {}
  };
}

function addCurrency(bucket, typeLine, stack) {
  const name = String(typeLine || '').trim();
  if (!name) return;
  const qty = Number.isFinite(Number(stack)) && Number(stack) > 0 ? Number(stack) : 1;
  bucket.all[name] = (bucket.all[name] || 0) + qty;
  const key = CN_TO_KEY.get(name);
  if (key && key in bucket) {
    bucket[key] += qty;
  }
}

function isCurrencyLike(item) {
  // PoE1 frameType 5 = Currency; also catch catalysts/fragments/eldritch currency by typeLine
  if (item?.frameType === 5) return true;
  const t = String(item?.typeLine || '');
  return CN_TO_KEY.has(t) || /余烬|灵液|催化剂|混沌石|神圣石|崇高石|魔镜/.test(t);
}

function hasStashFiles(dir) {
  const rawDir = path.join(dir, 'raw');
  if (!fs.existsSync(rawDir)) return false;
  return fs.readdirSync(rawDir).some((f) => /^stash_tab_\d+\.json$/i.test(f));
}

function getSnapshotAccountLeague(cfg, snapshotId) {
  let accountName = null;
  let league = null;
  try {
    const summary = readSummary(cfg, snapshotId);
    if (summary) {
      accountName = summary.accountName || summary.account || null;
      league = summary.character?.league || summary.league || null;
    }
  } catch {
    // ignore
  }
  if (!accountName || !league) {
    try {
      const manifest = readManifest(cfg, snapshotId);
      if (manifest) {
        accountName = accountName || manifest.accountName || null;
        league = league || manifest.league || null;
      }
    } catch {
      // ignore
    }
  }
  return {
    accountName: accountName ? String(accountName).trim() : null,
    league: league ? String(league).trim() : null
  };
}

function isSameAccountStashCandidate(cfg, targetMeta, candId) {
  const candMeta = getSnapshotAccountLeague(cfg, candId);
  // Strict account isolation: never fall back across different PoE accounts!
  if (targetMeta.accountName && candMeta.accountName && targetMeta.accountName !== candMeta.accountName) {
    return false;
  }
  if (targetMeta.accountName && !candMeta.accountName) {
    return false;
  }
  if (targetMeta.league && candMeta.league && targetMeta.league !== candMeta.league) {
    return false;
  }
  return true;
}

export function resolveStashSnapshotId(cfg, requestedId) {
  const all = listSnapshots(cfg)
    .map((x) => (typeof x === 'string' ? x : x?.snapshotId))
    .filter(Boolean);

  if (requestedId && requestedId !== 'latest') {
    const dir = snapshotDir(cfg, requestedId);
    if (hasStashFiles(dir)) {
      return {
        snapshotId: requestedId,
        dir,
        hasStash: true,
        fallbackUsed: false,
        requestedSnapshotId: requestedId
      };
    }
    // Requested snapshot was captured with -NoStash; only fall back to a SAME-ACCOUNT stash-bearing snapshot <= requested
    const targetMeta = getSnapshotAccountLeague(cfg, requestedId);
    const idx = all.indexOf(requestedId);
    const candidates = idx >= 0 ? all.slice(idx + 1) : all;
    for (const id of candidates) {
      const candDir = snapshotDir(cfg, id);
      if (hasStashFiles(candDir) && isSameAccountStashCandidate(cfg, targetMeta, id)) {
        return {
          snapshotId: id,
          dir: candDir,
          hasStash: true,
          fallbackUsed: true,
          requestedSnapshotId: requestedId
        };
      }
    }
    return {
      snapshotId: requestedId,
      dir,
      hasStash: false,
      fallbackUsed: false,
      requestedSnapshotId: requestedId
    };
  }

  const newestId = all[0] || null;
  if (!newestId) {
    return { snapshotId: null, dir: null, hasStash: false, fallbackUsed: false, requestedSnapshotId: null };
  }
  const newestDir = snapshotDir(cfg, newestId);
  if (hasStashFiles(newestDir)) {
    return {
      snapshotId: newestId,
      dir: newestDir,
      hasStash: true,
      fallbackUsed: false,
      requestedSnapshotId: newestId
    };
  }
  // Latest snapshot was character-only (noStash); only fall back to a SAME-ACCOUNT stash-bearing snapshot
  const newestMeta = getSnapshotAccountLeague(cfg, newestId);
  for (const id of all.slice(1)) {
    const dir = snapshotDir(cfg, id);
    if (hasStashFiles(dir) && isSameAccountStashCandidate(cfg, newestMeta, id)) {
      return {
        snapshotId: id,
        dir,
        hasStash: true,
        fallbackUsed: true,
        requestedSnapshotId: newestId
      };
    }
  }
  return {
    snapshotId: newestId,
    dir: newestDir,
    hasStash: false,
    fallbackUsed: false,
    requestedSnapshotId: newestId
  };
}

export function computeWealthFromSnapshotDir(dir, meta = {}) {
  const rawDir = path.join(dir, 'raw');
  const unbound = emptyBucket();
  const bound = emptyBucket();
  const byLocation = [];
  const pricedStashItems = [];

  // Map tab index -> tab name
  const tabNameByIndex = new Map();
  const tabsMeta = readJsonSafe(path.join(rawDir, 'stash_tabs.json'));
  const tabsArr = Array.isArray(tabsMeta?.tabs) ? tabsMeta.tabs : Array.isArray(tabsMeta) ? tabsMeta : [];
  for (const t of tabsArr) {
    if (t && typeof t.i === 'number') {
      tabNameByIndex.set(t.i, t.n || `#${t.i}`);
    }
  }

  const processItems = (items, locationLabel, isStash) => {
    let locUnboundD = 0;
    let locUnboundC = 0;
    let locBoundD = 0;
    let locBoundC = 0;

    for (const item of items || []) {
      const isBound = Boolean(item?.lockedToAccount || item?.accountBound || item?.untradeable);
      const qty = Number.isFinite(Number(item?.stackSize)) && Number(item.stackSize) > 0 ? Number(item.stackSize) : 1;
      const typeLine = String(item?.typeLine || item?.baseType || '').trim();

      if (isCurrencyLike(item)) {
        addCurrency(isBound ? bound : unbound, typeLine, qty);
        if (typeLine === '神圣石') {
          if (isBound) locBoundD += qty;
          else locUnboundD += qty;
        } else if (typeLine === '混沌石') {
          if (isBound) locBoundC += qty;
          else locUnboundC += qty;
        }
      }

      if (isStash && typeof item?.note === 'string' && /~(?:price|b\/o)\s+/i.test(item.note)) {
        pricedStashItems.push({
          location: locationLabel,
          name: item.name || typeLine,
          typeLine,
          note: item.note,
          ilvl: item.ilvl ?? null,
          lockedToAccount: isBound
        });
      }
    }

    if (locUnboundD || locUnboundC || locBoundD || locBoundC) {
      byLocation.push({
        location: locationLabel,
        unbound: { divine: locUnboundD, chaos: locUnboundC },
        bound: { divine: locBoundD, chaos: locBoundC }
      });
    }
  };

  // 1. Scan MainInventory from raw/items.json
  const charRaw = readJsonSafe(path.join(rawDir, 'items.json'));
  const invItems = (charRaw?.items || []).filter((it) => it?.inventoryId === 'MainInventory');
  processItems(invItems, '背包', false);

  // 2. Scan all raw/stash_tab_*.json
  let stashTabCount = 0;
  if (fs.existsSync(rawDir)) {
    const stashFiles = fs
      .readdirSync(rawDir)
      .filter((f) => /^stash_tab_\d+\.json$/i.test(f))
      .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
    stashTabCount = stashFiles.length;
    for (const f of stashFiles) {
      const idx = Number(f.match(/\d+/)[0]);
      const data = readJsonSafe(path.join(rawDir, f));
      if (!data) continue;
      if (Array.isArray(data.tabs) && tabNameByIndex.size === 0) {
        for (const t of data.tabs) {
          if (t && typeof t.i === 'number') tabNameByIndex.set(t.i, t.n || `#${t.i}`);
        }
      }
      const tabName = tabNameByIndex.get(idx) || `#${idx}`;
      processItems(data.items || [], `仓库「${tabName}」`, true);
    }
  }

  return {
    game: 'poe1',
    snapshotId: meta.snapshotId ?? path.basename(dir),
    generatedAt: meta.generatedAt ?? null,
    characterName: meta.characterName ?? null,
    league: meta.league ?? null,
    fallbackUsed: Boolean(meta.fallbackUsed),
    requestedSnapshotId: meta.requestedSnapshotId ?? null,
    stashTabCount,
    liquidUnbound: {
      divine: unbound.divine,
      chaos: unbound.chaos,
      exalted: unbound.exalted,
      mirror: unbound.mirror,
      mirrorShard: unbound.mirrorShard,
      gcp: unbound.gcp,
      annul: unbound.annul,
      fracturing: unbound.fracturing,
      ancient: unbound.ancient,
      veiledOrb: unbound.veiledOrb + unbound.veiledChaos,
      prismaticCatalyst: unbound.prismaticCatalyst
    },
    accountBound: {
      divine: bound.divine,
      chaos: bound.chaos,
      exalted: bound.exalted,
      gcp: bound.gcp,
      annul: bound.annul,
      prismaticCatalyst: bound.prismaticCatalyst
    },
    byLocation,
    allUnboundCurrency: unbound.all,
    allBoundCurrency: bound.all,
    pricedStashCount: pricedStashItems.length,
    pricedStashItems: pricedStashItems.slice(0, 50),
    note: '仅统计本地快照通货仓与背包内的实体通货（按 lockedToAccount 精确区分非绑定/绑定）；不包含游戏内离线集市摊位待领取通货。'
  };
}

export function getWealthSummary(cfg, { snapshot } = {}) {
  const resolved = resolveStashSnapshotId(cfg, snapshot);
  if (!resolved.snapshotId || !resolved.dir) {
    throw new Error('No PoE1 snapshots found');
  }
  const summary = readSummary(cfg, resolved.snapshotId);
  return computeWealthFromSnapshotDir(resolved.dir, {
    snapshotId: resolved.snapshotId,
    generatedAt: summary?.generatedAt ?? null,
    characterName: summary?.character?.name ?? null,
    league: summary?.character?.league ?? null,
    fallbackUsed: resolved.fallbackUsed,
    requestedSnapshotId: resolved.requestedSnapshotId
  });
}
