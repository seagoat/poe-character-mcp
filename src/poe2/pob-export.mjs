// Formal PoE2 WeGame snapshot -> Path of Building 2 (.xml) exporter (Contract C-02).
//
// Reads a locally stored PoE2 snapshot (raw/GetRoleInfo, GetEquipments,
// GetSkills, GetJewels, GetTalentTree, GetRoleProfile), translates CN names,
// runes, gems, and mods via src/poe2/translate.mjs, resolves passive tree class/
// ascendancy/sockets/weapon-sets/attribute-overrides via src/poe2/talent.mjs,
// and writes a standard PoB2 XML ready for both PathOfBuilding-PoE2 GUI and
// headless pob-calc-mcp calculations.
import fs from 'node:fs';
import path from 'node:path';
import { poe2DataDir, poe2RawDir, poe2SnapshotDir, resolvePoe2SnapshotId } from './store.mjs';
import { loadTree } from './talent.mjs';
import { loadPoe2Translator, stripPoe2Markup } from './translate.mjs';

const INVENTORY_TO_POB2_SLOT = {
  Weapon: 'Weapon 1',
  Offhand: 'Weapon 2',
  Weapon2: 'Weapon 1 Swap',
  Offhand2: 'Weapon 2 Swap',
  Helm: 'Helmet',
  BodyArmour: 'Body Armour',
  Gloves: 'Gloves',
  Boots: 'Boots',
  Amulet: 'Amulet',
  Ring: 'Ring 1',
  Ring2: 'Ring 2',
  Ring3: 'Ring 3',
  Belt: 'Belt'
};

function xmlAttr(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function xmlText(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function safeFileName(name) {
  return String(name || 'character').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'character';
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function parseJewelDataArray(rawJewels) {
  if (!rawJewels) return [];
  const data = rawJewels.jewel_data;
  if (Array.isArray(data)) return data;
  if (typeof data === 'string' && data.trim()) {
    try {
      const parsed = JSON.parse(data);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function extractModText(entry) {
  if (typeof entry === 'string') return entry.trim();
  if (entry && typeof entry === 'object') {
    return String(entry.description || entry.text || entry.name || '').trim();
  }
  return '';
}

function extractQuality(properties) {
  for (const prop of properties || []) {
    const name = stripPoe2Markup(prop?.name || '');
    if (/品质|Quality/i.test(name)) {
      const raw = prop?.values?.[0]?.[0];
      const m = /(\d+)/.exec(String(raw || ''));
      if (m) return Number(m[1]);
    }
  }
  return null;
}

function extractGemLevel(properties) {
  for (const prop of properties || []) {
    const name = stripPoe2Markup(prop?.name || '');
    if (/^等级$|^Level$/i.test(name)) {
      const raw = prop?.values?.[0]?.[0];
      const m = /(\d+)/.exec(String(raw || ''));
      if (m) return Number(m[1]);
    }
  }
  return 1;
}

function rarityToPob(rarity) {
  if (typeof rarity === 'number') {
    return ['NORMAL', 'MAGIC', 'RARE', 'UNIQUE'][rarity] || 'RARE';
  }
  const up = String(rarity || 'RARE').toUpperCase();
  if (up === 'NORMAL' || up === 'MAGIC' || up === 'RARE' || up === 'UNIQUE' || up === 'RELIC') {
    return up;
  }
  return 'RARE';
}

function resolveClassMeta(tree, classNameRaw) {
  const target = String(classNameRaw || '').trim();
  const low = target.toLowerCase();
  const classes = Array.isArray(tree?.classes) ? tree.classes : [];

  // 1. Match ascendancy name first (WeGame role.class_name is usually the Ascendancy name, e.g. "Gemling Legionnaire")
  for (let ci = 0; ci < classes.length; ci++) {
    const cls = classes[ci];
    const ascs = Array.isArray(cls.ascendancies) ? cls.ascendancies : [];
    for (let ai = 0; ai < ascs.length; ai++) {
      const asc = ascs[ai];
      if (
        String(asc.name || '').toLowerCase() === low ||
        String(asc.id || '').toLowerCase() === low ||
        String(asc.internalId || '').toLowerCase() === low
      ) {
        return {
          classId: ci,
          className: cls.name,
          classInternalId: cls.integerId ?? ci,
          ascendClassId: ai + 1,
          ascendClassName: asc.name,
          ascendancyInternalId: asc.internalId || asc.id || asc.name
        };
      }
    }
  }

  // 2. Match base class name
  for (let ci = 0; ci < classes.length; ci++) {
    const cls = classes[ci];
    if (String(cls.name || '').toLowerCase() === low) {
      return {
        classId: ci,
        className: cls.name,
        classInternalId: cls.integerId ?? ci,
        ascendClassId: 0,
        ascendClassName: 'None',
        ascendancyInternalId: ''
      };
    }
  }

  const fallback = classes[0] || { name: 'Ranger', integerId: 0 };
  return {
    classId: 0,
    className: fallback.name,
    classInternalId: fallback.integerId ?? 0,
    ascendClassId: 0,
    ascendClassName: 'None',
    ascendancyInternalId: ''
  };
}

function radiusLabelFromNumber(radius) {
  const n = Number(radius);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n <= 1000) return 'Small';
  if (n <= 1300) return 'Medium';
  if (n <= 1650) return 'Large';
  return 'Very Large';
}

function resolveFlaskOrCharmSlot(item, usedSlots) {
  const cn = `${item.baseType || ''} ${item.typeLine || ''} ${item.name || ''}`;
  if (/咒符|Charm/i.test(cn)) {
    for (const slot of ['Charm 1', 'Charm 2', 'Charm 3']) {
      if (!usedSlots.has(slot)) return slot;
    }
    return null;
  }
  if (/生命药剂|Life Flask/i.test(cn)) {
    return usedSlots.has('Flask 1') ? (usedSlots.has('Flask 2') ? null : 'Flask 2') : 'Flask 1';
  }
  if (/魔力药剂|Mana Flask/i.test(cn)) {
    return usedSlots.has('Flask 2') ? (usedSlots.has('Flask 1') ? null : 'Flask 1') : 'Flask 2';
  }
  for (const slot of ['Flask 1', 'Flask 2']) {
    if (!usedSlots.has(slot)) return slot;
  }
  return null;
}

function buildEquipmentItemText(item, translator, stats) {
  const rarity = rarityToPob(item.rarity);
  const cnBase = item.baseType || item.typeLine || '';
  const cnName = item.name || '';
  const enUnique = rarity === 'UNIQUE' ? translator.translateUnique(cnName) : null;
  const enBase = translator.translateBase(cnBase, enUnique);

  if (!enBase) {
    stats.unknownBases.push(`${item.inventoryId || 'item'}: ${cnBase}${cnName ? ` (${cnName})` : ''}`);
  }

  const lines = [`Rarity: ${rarity}`];
  if (rarity === 'UNIQUE') {
    lines.push(enUnique || cnName || enBase || cnBase);
    lines.push(enBase || cnBase);
  } else if (rarity === 'RARE') {
    lines.push(cnName || 'Rare Item');
    lines.push(enBase || cnBase);
  } else {
    lines.push(enBase || cnBase);
  }

  const quality = extractQuality(item.properties);
  if (quality != null && quality > 0) {
    lines.push(`Quality: ${quality}`);
  }

  // Handle PoE2 Augment/Rune sockets and socketed runes/idols/soul cores.
  //
  // PoB expands "per Socket filled" modifiers from the Rune lines, so a rune whose
  // CN name has no translation must still be emitted as a FILLED socket. Writing
  // "None" (the old behaviour) told PoB the socket was empty and silently
  // under-counted chaos resistance / life / spirit on uniques like Morior Invictus.
  const socketed = Array.isArray(item.socketedItems) ? item.socketedItems : [];
  const augmentRunes = [];
  const socketedJewelMods = [];
  for (const sock of socketed) {
    if (!sock || sock.frameTypeId === 'Gem') continue;
    const isSocketedJewel =
      sock.frameTypeId !== 'Currency' &&
      sock.rarity != null &&
      ['RARE', 'MAGIC', 'UNIQUE'].includes(rarityToPob(sock.rarity));
    // Socketed jewel inside a corrupted/runed gear piece (e.g. Gloves with jewel socket)
    if (isSocketedJewel) {
      for (const grp of ['implicitMods', 'explicitMods', 'enchantMods', 'desecratedMods']) {
        for (const m of sock[grp] || []) {
          const txt = extractModText(m);
          if (txt) socketedJewelMods.push(txt);
        }
      }
      continue;
    }
    const runeCn = sock.baseType || sock.typeLine || sock.name || '';
    let runeEn = translator.translateRune(runeCn);
    if (!runeEn) {
      // Keep the socket filled for per-socket mods; the name is best-effort.
      stats.untranslatedRunes.push(runeCn || '(empty name)');
      runeEn = 'Unknown Idol';
    }
    augmentRunes.push(runeEn);
  }

  const declaredSockets = Array.isArray(item.sockets) ? item.sockets.length : 0;
  const runeSocketCount = Math.max(declaredSockets, augmentRunes.length);
  if (runeSocketCount > 0) {
    lines.push(`Sockets: ${Array(runeSocketCount).fill('S').join(' ')}`);
    for (let i = 0; i < runeSocketCount; i++) {
      lines.push(`Rune: ${augmentRunes[i] || 'None'}`);
    }
  }

  if (item.ilvl) {
    lines.push(`Item Level: ${item.ilvl}`);
  }

  // Translate mod groups (runeMods, enchantMods, implicitMods -> Implicits section; explicitMods, desecratedMods -> Explicits)
  const translateGroup = (arr, tagPrefix = '') => {
    const out = [];
    for (const raw of arr || []) {
      const txt = extractModText(raw);
      if (!txt) continue;
      stats.modsTotal++;
      const res = translator.translateMod(txt);
      const isCrafted = Boolean(raw && typeof raw === 'object' && raw.flags?.crafted);
      const isDesecrated = Boolean(raw && typeof raw === 'object' && raw.flags?.desecrated);
      const prefix = tagPrefix || (isDesecrated ? '{desecrated}' : isCrafted ? '{crafted}' : '');
      if (res.lines.length > 0) {
        stats.modsTranslated++;
        for (const l of res.lines) out.push(`${prefix}${l}`);
      } else if (res.untranslated.length === 0) {
        // Skipped benign flavour line (e.g. "由奥杜尔之热情铸造")
        stats.modsTranslated++;
      } else {
        for (const u of res.untranslated) {
          stats.untranslatedMods.push(`[${item.inventoryId || 'item'}] ${u}`);
        }
      }
    }
    return out;
  };

  // Emit runeMods directly ONLY if we did NOT emit recognized `Rune:` lines (avoid doubling rune stats!)
  const hasNamedRunes = augmentRunes.some((r) => r !== 'None');
  const runeModLines = hasNamedRunes ? [] : translateGroup(item.runeMods, '{rune}');
  const enchantModLines = translateGroup(item.enchantMods, '{crafted}');
  const implicitModLines = translateGroup(item.implicitMods, '');
  const explicitModLines = [
    ...translateGroup(item.explicitMods, ''),
    ...translateGroup(item.desecratedMods, '{desecrated}'),
    ...translateGroup(item.utilityMods, ''),
    ...translateGroup(socketedJewelMods, '')
  ];

  const allImplicits = [...runeModLines, ...enchantModLines, ...implicitModLines];
  lines.push(`Implicits: ${allImplicits.length}`);
  lines.push(...allImplicits);
  lines.push(...explicitModLines);

  if (item.corrupted) {
    lines.push('Corrupted');
  }
  return lines.join('\n');
}

function buildTreeJewelItemText(entry, jewelMeta, translator, stats) {
  const jewel = entry?.jewel || {};
  const rarity = rarityToPob(jewel.rarity);
  const cnBase = jewel.name || '';
  const cnName = jewel.display_name || '';
  const enUnique = rarity === 'UNIQUE' ? translator.translateUnique(cnName) : null;
  const enBase = translator.translateBase(cnBase, enUnique);

  if (!enBase) {
    stats.unknownBases.push(`TreeJewel(${entry?.socket_id || '?'}): ${cnBase}${cnName ? ` (${cnName})` : ''}`);
  }

  const lines = [`Rarity: ${rarity}`];
  if (rarity === 'UNIQUE') {
    lines.push(enUnique || cnName || enBase || cnBase);
    lines.push(enBase || cnBase);
  } else if (rarity === 'RARE') {
    lines.push(cnName || 'Rare Jewel');
    lines.push(enBase || cnBase);
  } else {
    lines.push(enBase || cnBase);
  }

  const radiusLabel = radiusLabelFromNumber(jewelMeta?.radius);
  if (radiusLabel) {
    lines.push(`Radius: ${radiusLabel}`);
  }
  if (jewel.level) {
    lines.push(`Item Level: ${jewel.level}`);
  }

  const explicitLines = [];
  for (const mod of jewel.mod_descriptions || []) {
    for (const val of mod?.values || []) {
      const txt = typeof val === 'string' ? val.trim() : extractModText(val);
      if (!txt) continue;
      stats.modsTotal++;
      const res = translator.translateMod(txt);
      if (res.lines.length > 0) {
        stats.modsTranslated++;
        explicitLines.push(...res.lines);
      } else if (res.untranslated.length === 0) {
        stats.modsTranslated++;
      } else {
        for (const u of res.untranslated) {
          stats.untranslatedMods.push(`[${entry?.socket_id || 'Jewel'}] ${u}`);
        }
      }
    }
  }

  lines.push('Implicits: 0');
  lines.push(...explicitLines);
  return lines.join('\n');
}

function buildSkillsXml(rawSkills, profile, translator, stats, keyDataSkills = [], mainSkillHint = null) {
  const groups = [];
  const normalizeSkill = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  // DPS hints from the helper APIs: GetRoleProfile.skillsDps first, then the
  // "关键数据" per-skill DPS (same internal names). Default attacks
  // (player_melee_*) are kept but cannot be matched to a socketed gem group.
  // Raw helper payloads use snake_case (total_dps, skills); the normalized
  // summary uses camelCase (totalDps, skillsDps) — accept both shapes.
  const profileSkills = Array.isArray(profile?.skillsDps)
    ? profile.skillsDps
    : Array.isArray(profile?.skills)
      ? profile.skills
      : [];
  const dpsOf = (x) => Number(x?.totalDps ?? x?.total_dps ?? 0) || 0;
  const dpsHints = [
    ...profileSkills.map((x) => ({
      rawName: String(x?.name || ''),
      name: normalizeSkill(x?.name),
      dps: dpsOf(x)
    })),
    ...(Array.isArray(keyDataSkills) ? keyDataSkills : []).map((x) => ({
      rawName: String(x?.name || ''),
      name: normalizeSkill(x?.name),
      dps: dpsOf(x)
    }))
  ].filter((x) => x.name);
  const matchableDpsSkills = dpsHints.filter((x) => !x.rawName.startsWith('player_melee_'));
  const topHint = [...matchableDpsSkills].sort((a, b) => b.dps - a.dps)[0] || null;

  for (const sk of rawSkills || []) {
    const activeCn = sk.baseType || sk.typeLine || sk.name || '';
    if (!activeCn) continue;
    const activeGem = translator.resolveGem(activeCn);
    if (!activeGem) {
      stats.skippedGems.push(activeCn);
      continue;
    }

    const level = extractGemLevel(sk.properties);
    const quality = extractQuality(sk.properties) ?? 0;
    const gemList = [
      {
        nameSpec: activeGem.name,
        gemId: activeGem.gameId || activeGem.internalId || null,
        skillId: activeGem.grantedEffectId || null,
        level,
        quality,
        enabled: true
      }
    ];
    stats.gems++;

    for (const sup of sk.socketedItems || []) {
      const supCn = sup.baseType || sup.typeLine || sup.name || '';
      if (!supCn) continue;
      const supGem = translator.resolveGem(supCn);
      if (!supGem) {
        stats.skippedGems.push(supCn);
        continue;
      }
      gemList.push({
        nameSpec: supGem.name,
        gemId: supGem.gameId || supGem.internalId || null,
        skillId: supGem.grantedEffectId || null,
        level: extractGemLevel(sup.properties),
        quality: extractQuality(sup.properties) ?? 0,
        enabled: true
      });
      stats.gems++;
    }

    // Score which skill group should be selected as mainSocketGroup
    const slug = activeGem.name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
    const isBuffOrAura =
      /barrier|aura|herald|wind dancer|arctic armour|withering presence|cast on|time of need|blasphemy|sigil/i.test(
        activeGem.name
      );
    let score = gemList.length * 10 + level;
    const dpsHit =
      matchableDpsSkills.find((p) => p.name === slug) ||
      matchableDpsSkills.find((p) => p.name && (p.name.includes(slug) || slug.includes(p.name)));
    if (dpsHit) {
      score += 800 + Math.min(200, Math.round(dpsHit.dps / 1000));
    }
    if (topHint && topHint.name === slug) score += 600;
    if (!isBuffOrAura && gemList.length >= 4) score += 100;
    if (isBuffOrAura) score -= 120;

    groups.push({ label: activeGem.name, gems: gemList, score });
  }

  let mainSocketGroup = 1;
  let bestScore = -Infinity;
  groups.forEach((g, idx) => {
    if (g.score > bestScore) {
      bestScore = g.score;
      mainSocketGroup = idx + 1;
    }
  });

  stats.skills = groups.length;
  stats.mainSkillName = groups[mainSocketGroup - 1]?.label || null;
  stats.dpsHints = dpsHints.map((h) => ({ name: h.rawName, dps: h.dps }));
  if (mainSkillHint) {
    // The build goal knows the intended main skill (e.g. 烈焰爆破). Prefer it over
    // the DPS heuristic: a weapon-set build can expose several skills and the
    // highest documented DPS is not always what the player is actually playing.
    const hintEn =
      (typeof translator.resolveGem === 'function' && translator.resolveGem(mainSkillHint)?.name) || String(mainSkillHint);
    const wantSlug = normalizeSkill(hintEn);
    const matched = groups.findIndex((g) => {
      const labelSlug = normalizeSkill(g.label);
      return labelSlug === wantSlug || (labelSlug && wantSlug && (labelSlug.includes(wantSlug) || wantSlug.includes(labelSlug)));
    });
    if (matched >= 0) {
      mainSocketGroup = matched + 1;
      stats.mainSkillName = groups[matched].label;
      stats.mainSkillSource = 'goal';
    } else {
      stats.mainSkillSource = 'heuristic';
      stats.mainSkillHintMissed = String(mainSkillHint);
    }
  } else {
    stats.mainSkillSource = 'heuristic';
  }

  const skillLines = [
    '\t<Skills sortGemsByDPSField="CombinedDPS" activeSkillSet="1" sortGemsByDPS="true" defaultGemQuality="0" defaultGemLevel="normalMaximum" showSupportGemTypes="ALL">',
    '\t\t<SkillSet id="1">'
  ];
  for (const g of groups) {
    skillLines.push(
      `\t\t\t<Skill mainActiveSkillCalcs="1" includeInFullDPS="false" label="${xmlAttr(g.label)}" enabled="true" mainActiveSkill="1">`
    );
    for (const gem of g.gems) {
      const attrs = [
        `level="${gem.level}"`,
        `quality="${gem.quality}"`,
        `enabled="${gem.enabled ? 'true' : 'false'}"`,
        `nameSpec="${xmlAttr(gem.nameSpec)}"`
      ];
      if (gem.gemId) attrs.push(`gemId="${xmlAttr(gem.gemId)}"`);
      if (gem.skillId) attrs.push(`skillId="${xmlAttr(gem.skillId)}"`);
      skillLines.push(`\t\t\t\t<Gem ${attrs.join(' ')}/>`);
    }
    skillLines.push('\t\t\t</Skill>');
  }
  skillLines.push('\t\t</SkillSet>');
  skillLines.push('\t</Skills>');

  return { xml: skillLines.join('\n'), mainSocketGroup, mainSkillName: stats.mainSkillName ?? null };
}

export function exportPoe2ToPobXml(cfg, { snapshot, characterName, mainSkill } = {}) {
  const snapshotId = resolvePoe2SnapshotId(cfg, snapshot || 'latest', { characterName });
  const rawDir = poe2RawDir(cfg, snapshotId);

  const roleInfo = readJson(path.join(rawDir, 'GetRoleInfo.json')) || {};
  const role = roleInfo.role || {};
  const equipmentsRaw = readJson(path.join(rawDir, 'GetEquipments.json')) || {};
  const skillsRaw = readJson(path.join(rawDir, 'GetSkills.json')) || {};
  const jewelsRaw = readJson(path.join(rawDir, 'GetJewels.json')) || {};
  const talentRaw = readJson(path.join(rawDir, 'GetTalentTree.json')) || {};
  const profileRaw = readJson(path.join(rawDir, 'GetRoleProfile.json')) || {};
  const keyDataRaw = readJson(path.join(rawDir, 'GetRoleKeyData.json')) || {};

  const charName = role.name || characterName || 'PoE2Character';
  const charLevel = Number(role.level) || 1;

  const tree = loadTree(cfg);
  const translator = loadPoe2Translator(cfg);
  const classMeta = resolveClassMeta(tree, role.class_name);

  const stats = {
    items: 0,
    treeJewels: 0,
    skills: 0,
    gems: 0,
    skippedGems: [],
    modsTotal: 0,
    modsTranslated: 0,
    untranslatedMods: [],
    untranslatedRunes: [],
    unknownBases: [],
    questStatsTranslated: 0
  };

  // --- 1. Items (Equipped + Tree Jewels) ---
  const itemsXml = [];
  const slotMappings = [];
  const usedSlots = new Set();
  let nextItemId = 1;

  for (const eq of equipmentsRaw.equipments || []) {
    const invId = String(eq.inventoryId || '');
    let pobSlot = INVENTORY_TO_POB2_SLOT[invId] || null;
    if (!pobSlot && invId === 'Flask') {
      pobSlot = resolveFlaskOrCharmSlot(eq, usedSlots);
    }
    if (!pobSlot) continue;

    const itemId = nextItemId++;
    const itemText = buildEquipmentItemText(eq, translator, stats);
    itemsXml.push(`\t\t<Item id="${itemId}">\n${xmlText(itemText)}\n\t\t</Item>`);
    slotMappings.push({ name: pobSlot, itemId });
    usedSlots.add(pobSlot);
    stats.items++;
  }

  // Tree jewels -> <Item id="..."> + <Socket nodeId="..." itemId="..."/>
  const tt = talentRaw.talent_tree || {};
  const jewelDataMap = tt.jewel_data || {};
  const jewelSlotsArr = Array.isArray(tree.jewelSlots) ? tree.jewelSlots : [];
  const treeSockets = [];

  for (const entry of parseJewelDataArray(jewelsRaw)) {
    const m = /(\d+)\s*$/.exec(String(entry?.socket_id || ''));
    const sockIdx = m ? Number(m[1]) : null;
    const nodeId = sockIdx != null && sockIdx < jewelSlotsArr.length ? jewelSlotsArr[sockIdx] : null;
    if (!nodeId) continue;

    const itemId = nextItemId++;
    const jewelMeta = jewelDataMap[String(sockIdx)] || null;
    const itemText = buildTreeJewelItemText(entry, jewelMeta, translator, stats);
    itemsXml.push(`\t\t<Item id="${itemId}">\n${xmlText(itemText)}\n\t\t</Item>`);
    treeSockets.push({ nodeId, itemId });
    stats.treeJewels++;
  }

  // --- 2. Passive Tree (<Spec>, <WeaponSet1/2>, <Sockets>, <Overrides>) ---
  const mainHashes = Array.isArray(tt.hashes) ? tt.hashes.map(Number).filter(Number.isFinite) : [];
  const set1Nodes = Array.isArray(tt.specialisations?.set1)
    ? tt.specialisations.set1.map(Number).filter(Number.isFinite)
    : [];
  const set2Nodes = Array.isArray(tt.specialisations?.set2)
    ? tt.specialisations.set2.map(Number).filter(Number.isFinite)
    : [];
  const allAllocated = Array.from(new Set([...mainHashes, ...set1Nodes, ...set2Nodes])).sort((a, b) => a - b);

  const strNodes = [];
  const dexNodes = [];
  const intNodes = [];
  for (const [nodeIdStr, ov] of Object.entries(tt.skill_overrides || {})) {
    const nid = Number(nodeIdStr);
    if (!Number.isFinite(nid) || !ov || typeof ov !== 'object') continue;
    if (Number(ov.grantedStrength) > 0 || /strength/i.test(String(ov.id || ''))) strNodes.push(nid);
    else if (Number(ov.grantedDexterity) > 0 || /dexterity/i.test(String(ov.id || ''))) dexNodes.push(nid);
    else if (Number(ov.grantedIntelligence) > 0 || /intelligence/i.test(String(ov.id || ''))) intNodes.push(nid);
  }
  strNodes.sort((a, b) => a - b);
  dexNodes.sort((a, b) => a - b);
  intNodes.sort((a, b) => a - b);

  const specChildren = [];
  if (set1Nodes.length > 0) {
    specChildren.push(`\t\t\t<WeaponSet1 nodes="${set1Nodes.join(',')}"/>`);
  }
  if (set2Nodes.length > 0) {
    specChildren.push(`\t\t\t<WeaponSet2 nodes="${set2Nodes.join(',')}"/>`);
  }
  if (treeSockets.length > 0) {
    specChildren.push('\t\t\t<Sockets>');
    for (const s of treeSockets) {
      specChildren.push(`\t\t\t\t<Socket nodeId="${s.nodeId}" itemId="${s.itemId}"/>`);
    }
    specChildren.push('\t\t\t</Sockets>');
  } else {
    specChildren.push('\t\t\t<Sockets/>');
  }
  if (strNodes.length > 0 || dexNodes.length > 0 || intNodes.length > 0) {
    specChildren.push('\t\t\t<Overrides>');
    specChildren.push(
      `\t\t\t\t<AttributeOverride strNodes="${strNodes.join(',')}" dexNodes="${dexNodes.join(',')}" intNodes="${intNodes.join(',')}"/>`
    );
    specChildren.push('\t\t\t</Overrides>');
  }

  // --- 3. Skills ---
  const skillsBuilt = buildSkillsXml(
    skillsRaw.skills || [],
    profileRaw.profile || profileRaw,
    translator,
    stats,
    Array.isArray(keyDataRaw?.data?.skills) ? keyDataRaw.data.skills : [],
    mainSkill || null
  );

  // --- 4. Campaign permanent quest_stats -> ConfigSet ---
  // PoE2 permanent campaign rewards (Life, Spirit, Elemental Resistances, etc.)
  // are reported in GetTalentTree.quest_stats. Note: PoB2 already grants base
  // campaign +100 Spirit / resists only if configured; keep translated quest
  // stats as a dedicated Config block (excluding raw kill counters like "59 个毁面首领").
  const questCustomLines = [];
  for (const qs of tt.quest_stats || []) {
    const clean = stripPoe2Markup(qs).trim();
    if (!clean || /^\d+\s*个/.test(clean)) continue;
    // Skip +100 Spirit if PoB2 already grants campaign base spirit? Keep all
    // real stat bonuses except base +100 Spirit which PoB2 adds by default for Act 1-6.
    if (/^\+100\s*精魂$/.test(clean)) continue;
    const res = translator.translateMod(qs);
    if (res.lines.length > 0) {
      questCustomLines.push(...res.lines);
      stats.questStatsTranslated += res.lines.length;
    }
  }

  const configChildren = [
    '\t\t\t<Input name="usePowerCharges" boolean="false"/>',
    '\t\t\t<Input name="useFrenzyCharges" boolean="false"/>',
    '\t\t\t<Input name="useEnduranceCharges" boolean="false"/>'
  ];
  if (questCustomLines.length > 0) {
    configChildren.push(
      `\t\t\t<CustomModifierBlock enabled="true" title="Campaign Quest Bonuses">${xmlText(questCustomLines.join('\n'))}</CustomModifierBlock>`
    );
  }

  // --- 5. Assemble Full PoB2 XML ---
  const xmlParts = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<PathOfBuilding2>',
    `\t<Build level="${charLevel}" targetVersion="0_1" className="${xmlAttr(classMeta.className)}" ascendClassName="${xmlAttr(classMeta.ascendClassName)}" mainSocketGroup="${skillsBuilt.mainSocketGroup}" viewMode="ITEMS"/>`,
    '\t<Tree activeSpec="1">',
    `\t\t<Spec title="Default" treeVersion="${xmlAttr(tree.version || '0_5')}" classId="${classMeta.classId}" ascendClassId="${classMeta.ascendClassId}" classInternalId="${classMeta.classInternalId}" ascendancyInternalId="${xmlAttr(classMeta.ascendancyInternalId)}" secondaryAscendClassId="0" nodes="${allAllocated.join(',')}">`,
    ...specChildren,
    '\t\t</Spec>',
    '\t</Tree>',
    skillsBuilt.xml,
    '\t<Items activeItemSet="1" useSecondWeaponSet="false">',
    ...itemsXml,
    '\t\t<ItemSet id="1" useSecondWeaponSet="false">',
    ...slotMappings.map((s) => `\t\t\t<Slot name="${xmlAttr(s.name)}" itemId="${s.itemId}"/>`),
    '\t\t</ItemSet>',
    '\t</Items>',
    '\t<Config activeConfigSet="1">',
    '\t\t<ConfigSet id="1" title="Default">',
    ...configChildren,
    '\t\t</ConfigSet>',
    '\t</Config>',
    `\t<Notes>Exported from PoE2 WeGame snapshot ${xmlAttr(snapshotId)} (${xmlAttr(charName)}, Lv.${charLevel} ${xmlAttr(classMeta.ascendClassName || classMeta.className)})</Notes>`,
    '</PathOfBuilding2>',
    ''
  ];

  const xmlContent = xmlParts.join('\n');
  const fileName = `${safeFileName(charName)}.xml`;
  const snapPobDir = path.join(poe2SnapshotDir(cfg, snapshotId), 'pob');
  const snapXmlPath = path.join(snapPobDir, fileName);
  const latestPobDir = path.join(poe2DataDir(cfg), 'pob');
  const latestXmlPath = path.join(latestPobDir, fileName);

  fs.mkdirSync(snapPobDir, { recursive: true });
  fs.writeFileSync(snapXmlPath, xmlContent, 'utf8');
  fs.mkdirSync(latestPobDir, { recursive: true });
  fs.writeFileSync(latestXmlPath, xmlContent, 'utf8');

  const translatedPct =
    stats.modsTotal > 0 ? Math.round((stats.modsTranslated / stats.modsTotal) * 1000) / 10 : 100;

  return {
    ok: true,
    game: 'poe2',
    snapshotId,
    characterName: charName,
    className: classMeta.className,
    ascendClassName: classMeta.ascendClassName,
    level: charLevel,
    treeVersion: tree.version || '0_5',
    mainSkill: stats.mainSkillName ?? null,
    mainSkillRequested: mainSkill || null,
    mainSkillSource: stats.mainSkillSource ?? null,
    path: snapXmlPath,
    publishedTo: latestXmlPath,
    translatedPct,
    warnings: [
      ...stats.unknownBases.map((b) => `未识别底材: ${b}`),
      ...stats.skippedGems.map((g) => `未识别宝石: ${g}`),
      ...stats.untranslatedRunes.map((r) => `未翻译符文（按已填充插槽计入）: ${r}`)
    ],
    stats
  };
}
