// Normalize one PoE2 WeGame companion bundle into the local snapshot
// vocabulary used by the MCP server.
//
// Read-only and dependency free: no network, no filesystem, no third-party
// modules. The output mirrors the PoE1 pipeline shapes
// (normalized/{summary,items}.json, see src/paths.mjs) so the shared tool
// helpers can render both games the same way.
//
// Shapes:
//   summary = {schema, game, generatedAt, fetchedAt, source, account,
//              character, counts, equipment, skills, jewels, talents, profile,
//              warnings}
//   items[] = one flat row per real item id:
//     - 'equipment' : equipped items (slot = API inventoryId)
//     - 'socketed'  : runes / jewels socketed into equipment (parentItemKey +
//                     socketIndex)
//     - 'tree'      : passive-tree jewels parsed out of GetJewels
//                     (socketId = PassiveJewel_N, socketIndex = N)
//   summary.talents.jewelData keeps the raw GetTalentTree.jewel_data object
//   (keys are socket indexes as strings) because src/poe2/talent.mjs maps it
//   onto the local PoE2 tree data.
//
// modsText keeps the API rich-text markers ("[Resistances|fire resistance]")
// verbatim: callers may translate or strip them later.

// Mod groups that belong in the flat modsText list. implicitMods /
// explicitMods entries are objects ({description}), runeMods / enchantMods /
// utilityMods / desecratedMods entries are usually plain strings; both are
// accepted by textOfMod().
const MOD_GROUPS = ['implicitMods', 'explicitMods', 'runeMods', 'enchantMods', 'utilityMods', 'desecratedMods'];

// The one skill property whose value carries the gem level ("20(max)").
// Written as an escape pair so this source file stays pure ASCII.
const LEVEL_PROPERTY_NAMES = ['\u7b49\u7ea7', 'Level'];

const RARITY_BY_NUMBER = ['Normal', 'Magic', 'Rare', 'Unique'];

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function toNumber(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function epochIso(value) {
  const seconds = toNumber(value);
  if (seconds == null || seconds <= 0) return null;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function textOfMod(value) {
  if (typeof value === 'string') {
    const text = value.trim();
    return text || null;
  }
  const object = asObject(value);
  if (!object) return null;
  for (const key of ['description', 'text', 'name']) {
    const text = typeof object[key] === 'string' ? object[key].trim() : '';
    if (text) return text;
  }
  return null;
}

function collectMods(source) {
  const lines = [];
  const seen = new Set();
  for (const group of MOD_GROUPS) {
    for (const mod of asArray(source && source[group])) {
      const line = textOfMod(mod);
      if (!line || seen.has(line)) continue;
      seen.add(line);
      lines.push(line);
    }
  }
  return lines;
}

function itemRarity(value) {
  if (typeof value === 'string' && value) return value;
  const index = toNumber(value);
  return index != null && RARITY_BY_NUMBER[index] ? RARITY_BY_NUMBER[index] : null;
}

function stackSize(source) {
  const value = toNumber(source && source.stackSize);
  return value == null ? 1 : value;
}

function socketIndexFromId(socketId) {
  const match = /(\d+)\s*$/.exec(String(socketId || ''));
  return match ? Number(match[1]) : null;
}

function extractGemQuality(properties) {
  for (const prop of asArray(properties)) {
    const name = String((prop && prop.name) || '');
    if (!/quality/i.test(name)) continue;
    const values = asArray(prop.values);
    const text = values.length ? String(values[0][0] ?? '') : '';
    const match = text.match(/(\d+)/);
    if (match) return Number(match[1]);
  }
  return null;
}

function skillLevel(properties) {
  for (const property of asArray(properties)) {
    const name = property && property.name ? String(property.name) : '';
    if (!LEVEL_PROPERTY_NAMES.includes(name)) continue;
    const first = asArray(property.values)[0];
    if (!Array.isArray(first) || first.length === 0) continue;
    const match = /(\d+)/.exec(String(first[0]));
    if (match) return Number(match[1]);
  }
  return null;
}

function equipmentRow(source) {
  const slot = source && source.inventoryId ? String(source.inventoryId) : null;
  return {
    itemKey: String(source.id),
    locationKind: 'equipment',
    slot,
    inventoryId: slot,
    socketId: null,
    parentItemKey: null,
    socketIndex: null,
    rarity: itemRarity(source.rarity),
    name: source.name || source.typeLine || source.baseType || '',
    typeLine: source.typeLine || source.baseType || '',
    baseType: source.baseType || '',
    ilvl: toNumber(source.ilvl),
    corrupted: source.corrupted === true,
    links: 0,
    sockets: null,
    socketCount: asArray(source.sockets).length,
    socketedCount: asArray(source.socketedItems).length,
    icon: typeof source.icon === 'string' && source.icon ? source.icon : null,
    // Skills granted by the item show up in socketedItems without an item id
    // (e.g. a weapon's inherent skill gem). They are not socketed items, so
    // they are kept here instead of being faked into the flat item list.
    grantedSkills: [],
    stackSize: stackSize(source),
    modsText: collectMods(source)
  };
}

function isGrantedSkill(source) {
  if (!source) return false;
  return source.frameTypeId === 'Gem' || (Array.isArray(source.gemSockets) && Array.isArray(source.gemTabs));
}

function grantedSkillRow(source) {
  return {
    icon: typeof source.icon === 'string' && source.icon ? source.icon : null,
    name: source.name || source.typeLine || '',
    typeLine: source.typeLine || '',
    baseType: source.baseType || '',
    support: source.support === true,
    level: skillLevel(source.properties),
    gemSockets: asArray(source.gemSockets).map((socket) => String(socket))
  };
}

function socketedRow(source, parent, index) {
  const nestedSocket = toNumber(source && source.socket);
  return {
    itemKey: String(source.id),
    locationKind: 'socketed',
    slot: parent && parent.inventoryId ? String(parent.inventoryId) : null,
    inventoryId: parent && parent.inventoryId ? String(parent.inventoryId) : null,
    socketId: null,
    parentItemKey: parent && parent.id ? String(parent.id) : null,
    socketIndex: nestedSocket == null ? index : nestedSocket,
    rarity: itemRarity(source.rarity),
    name: source.name || source.typeLine || source.baseType || '',
    typeLine: source.typeLine || source.baseType || '',
    baseType: source.baseType || '',
    ilvl: toNumber(source.ilvl),
    corrupted: source.corrupted === true,
    links: 0,
    sockets: null,
    socketCount: 0,
    stackSize: stackSize(source),
    modsText: collectMods(source)
  };
}

function jewelMods(jewel) {
  const lines = [];
  for (const mod of asArray(jewel && jewel.mod_descriptions)) {
    for (const value of asArray(mod && mod.values)) {
      const line = typeof value === 'string' ? value.trim() : textOfMod(value);
      if (line) lines.push(line);
    }
  }
  return lines;
}

function treeJewelRow(entry) {
  const jewel = asObject(entry && entry.jewel) || {};
  const socketId = entry && entry.socket_id ? String(entry.socket_id) : null;
  const displayName = jewel.display_name || jewel.name || '';
  return {
    itemKey: String(jewel.id),
    locationKind: 'tree',
    slot: null,
    inventoryId: null,
    socketId,
    parentItemKey: null,
    socketIndex: socketIndexFromId(socketId),
    rarity: itemRarity(jewel.rarity),
    icon: typeof jewel.icon === 'string' && jewel.icon ? jewel.icon : null,
    name: displayName,
    typeLine: displayName,
    baseType: jewel.name || '',
    ilvl: toNumber(jewel.level),
    corrupted: false,
    links: 0,
    sockets: null,
    socketCount: 0,
    stackSize: 1,
    modsText: jewelMods(jewel)
  };
}

function jewelSummary(entry, item) {
  const raw = asObject(entry && entry.jewel) || null;
  return {
    socketId: item.socketId,
    // Alias kept for src/poe2/talent.mjs, which reads the raw GetJewels shape
    // ({socket_id, socket_name, jewel}) straight from summary.jewels.
    socket_id: item.socketId,
    socketIndex: item.socketIndex,
    socketName: entry && entry.socket_name ? String(entry.socket_name) : null,
    socket_name: entry && entry.socket_name ? String(entry.socket_name) : null,
    jewel: raw,
    icon: item.icon ?? (raw && typeof raw.icon === 'string' ? raw.icon : null),
    itemKey: item.itemKey,
    name: item.name,
    typeLine: item.typeLine,
    baseType: item.baseType,
    rarity: item.rarity,
    ilvl: item.ilvl,
    modsText: item.modsText
  };
}

function skillSummary(source) {
  const gemTabs = asArray(source.gemTabs).map((tab) => ({
    name: tab && tab.name ? String(tab.name) : '',
    pages: asArray(tab && tab.pages).map((page) => ({
      skillName: page && page.skillName ? String(page.skillName) : '',
      stats: asArray(page && page.stats).map((stat) => String(stat))
    }))
  }));
  // Supports are socketed items on the skill entry; they belong to this main skill.
  const supports = asArray(source.socketedItems)
    .filter((item) => item && item.id && item.support === true)
    .map((item) => ({
      name: item.name || item.typeLine || '',
      typeLine: item.typeLine || item.name || '',
      icon:
        (typeof item.icon === 'string' && item.icon) ||
        (typeof item.gemSkill === 'string' && item.gemSkill) ||
        null,
      support: true,
      level: skillLevel(item.properties),
      quality: extractGemQuality(item.properties)
    }));
  const gemSockets = asArray(source.gemSockets).map((socket) => String(socket));
  return {
    // Some skills are granted by an equipped item instead of a socketed gem
    // and carry no item id in GetSkills; keep the skill but leave itemKey null.
    itemKey: source.id ? String(source.id) : null,
    icon:
      (typeof source.icon === 'string' && source.icon) ||
      (typeof source.gemSkill === 'string' && source.gemSkill) ||
      null,
    name: source.name || source.typeLine || '',
    typeLine: source.typeLine || '',
    baseType: source.baseType || '',
    support: source.support === true,
    level: skillLevel(source.properties),
    quality: extractGemQuality(source.properties),
    gemSockets,
    gemTabs,
    inventoryId: source.inventoryId ? String(source.inventoryId) : null,
    groupId: source.id ? String(source.id) : null,
    socketIndex: null,
    colour: null,
    groupColours: gemSockets,
    linkSize: gemSockets.length || null,
    supports
  };
}

// GetJewels.jewel_data is a *stringified* JSON array (the only endpoint that
// double-encodes its payload); parse it once here.
function parseJewelSockets(rawJewels, warnings) {
  const container = asObject(rawJewels) || {};
  const value = container.jewel_data;
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    if (!value.trim()) return [];
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      warnings.push('GetJewels.jewel_data could not be parsed as JSON: ' + error.message);
      return [];
    }
  }
  if (value == null) warnings.push('GetJewels returned no jewel_data (no passive-tree jewels)');
  else warnings.push('GetJewels.jewel_data has an unexpected type (' + typeof value + ')');
  return [];
}

function firstLeague(equipmentSources) {
  for (const source of equipmentSources) {
    if (source && typeof source.league === 'string' && source.league) return source.league;
  }
  return null;
}

function talentBlock(rawTree) {
  const tree = asObject(rawTree) || {};
  const hashes = asArray(tree.hashes).map(Number).filter(Number.isFinite);
  const specialisations = asObject(tree.specialisations) || {};
  const jewelData = asObject(tree.jewel_data) || {};
  return {
    hashes,
    specialisations: {
      set1: asArray(specialisations.set1).map(Number).filter(Number.isFinite),
      set2: asArray(specialisations.set2).map(Number).filter(Number.isFinite)
    },
    jewelData,
    skillOverrides: asObject(tree.skill_overrides) || {},
    questStats: asArray(tree.quest_stats).map((stat) => String(stat))
  };
}

function profileBlock(rawProfile, rawSummary) {
  const profile = asObject(rawProfile) || {};
  const roleSummary = asObject(rawSummary) || {};
  const skillsDps = asArray(profile.skills)
    .map((skill) => ({
      name: skill && skill.name ? String(skill.name) : '',
      totalDps: toNumber(skill && skill.total_dps)
    }))
    .filter((skill) => skill.name);
  return {
    totalTalentCount: toNumber(profile.total_talent_count),
    assignedTalentCount: toNumber(profile.assigned_talent_count),
    skillsDps,
    buildTitle: roleSummary.summary_title ? String(roleSummary.summary_title) : '',
    buildSummary: roleSummary.summary_content ? String(roleSummary.summary_content) : '',
    timeBd: roleSummary.time_bd ? String(roleSummary.time_bd) : ''
  };
}

export function normalizePoe2(bundle) {
  if (!bundle || typeof bundle !== 'object') {
    throw new Error('normalizePoe2(bundle): bundle is required');
  }
  const raw = asObject(bundle.raw) || {};
  const role = asObject(bundle.role) || asObject(raw.GetRoleInfo && raw.GetRoleInfo.role) || {};
  const warnings = asArray(bundle.warnings).filter(Boolean).map((warning) => String(warning));

  if (!role.name) warnings.push('GetRoleInfo did not return a role block; character fields are empty');

  // --- equipment + the items socketed into it -----------------------------
  const equipmentSources = asArray(raw.GetEquipments && raw.GetEquipments.equipments);
  if (equipmentSources.length === 0) warnings.push('GetEquipments returned no equipped items');
  const equipment = [];
  const socketed = [];
  for (const source of equipmentSources) {
    if (!source || !source.id) {
      warnings.push('GetEquipments: dropped an entry without an item id');
      continue;
    }
    const parent = equipmentRow(source);
    equipment.push(parent);
    asArray(source.socketedItems).forEach((nested, index) => {
      if (!nested || !nested.id) {
        if (isGrantedSkill(nested)) {
          parent.grantedSkills.push(grantedSkillRow(nested));
          return;
        }
        warnings.push('GetEquipments: dropped a socketed entry without an item id (' + (parent.slot || '?') + ')');
        return;
      }
      socketed.push(socketedRow(nested, source, index));
    });
  }

  // --- passive-tree jewels (GetJewels, double-encoded payload) ------------
  const jewelEntries = parseJewelSockets(raw.GetJewels, warnings);
  const treeJewels = [];
  const jewels = [];
  for (const entry of jewelEntries) {
    const jewel = asObject(entry && entry.jewel);
    if (!jewel || !jewel.id) {
      warnings.push('GetJewels: dropped a socket entry without an item id');
      continue;
    }
    const item = treeJewelRow(entry);
    treeJewels.push(item);
    jewels.push(jewelSummary(entry, item));
  }

  // --- skills -------------------------------------------------------------
  const skills = asArray(raw.GetSkills && raw.GetSkills.skills).map(skillSummary);
  if (skills.length === 0) warnings.push('GetSkills returned no skills');

  // --- talents ------------------------------------------------------------
  const talents = talentBlock(raw.GetTalentTree && raw.GetTalentTree.talent_tree);
  if (talents.hashes.length === 0) warnings.push('GetTalentTree returned no allocated talent hashes');

  // Annotate tree jewels with the socket type kept in GetTalentTree.jewel_data
  // (JewelInt / JewelDiamond / JewelTimeless / ...) so callers do not need to
  // join the two endpoints themselves.
  for (const jewel of jewels) {
    const slot = jewel.socketIndex == null ? null : talents.jewelData[String(jewel.socketIndex)];
    if (slot && slot.type) jewel.jewelType = String(slot.type);
    if (slot && slot.radius != null) jewel.radius = toNumber(slot.radius);
  }

  // --- season wealth (divine/exalted orbs) --------------------------------
  // PoE2 has no stash API; the companion API's season currency totals are the
  // closest equivalent to PoE1 liquid wealth.
  const currencyRaw = asObject(bundle.currency) || asObject(raw.GetSeasonCurrencySummary);
  const wealth = currencyRaw
    ? {
        divine: toNumber(currencyRaw.divine != null ? currencyRaw.divine : currencyRaw.total_divine_count),
        exalted: toNumber(currencyRaw.exalted != null ? currencyRaw.exalted : currencyRaw.total_exalted_count),
        yesterdayDivine: toNumber(
          currencyRaw.yesterdayDivine != null ? currencyRaw.yesterdayDivine : currencyRaw.yesterday_divine_count
        ),
        yesterdayExalted: toNumber(
          currencyRaw.yesterdayExalted != null ? currencyRaw.yesterdayExalted : currencyRaw.yesterday_exalted_count
        ),
        source: 'GetSeasonCurrencySummary'
      }
    : null;

  // --- helper page key stats (life/mana/evasion/resists/spirit/DPS) --------
  // Produced by source.fetchPoe2Bundle from the POST GetRoleKeyData endpoint;
  // old snapshots simply have no keyData block.
  const keyData = asObject(bundle.keyData);

  // --- role / counts ------------------------------------------------------
  const profile = profileBlock(raw.GetRoleProfile, raw.GetRoleSummary);
  const counts = {
    equipment: equipment.length,
    skills: skills.length,
    treeJewels: treeJewels.length,
    talentNodes: talents.hashes.length,
    weaponSet1Nodes: talents.specialisations.set1.length,
    weaponSet2Nodes: talents.specialisations.set2.length,
    socketedItems: socketed.length,
    totalItems: equipment.length + socketed.length + treeJewels.length
  };

  const character = {
    name: role.name || null,
    level: toNumber(role.level),
    className: role.class_name || null,
    classId: role.class_id == null ? null : role.class_id,
    league: firstLeague(equipmentSources),
    leagueId: role.league_id ? String(role.league_id) : null,
    lastLoginTime: epochIso(role.last_login_time),
    createdTime: epochIso(role.created_time),
    totalGameDuration: toNumber(role.total_game_duration),
    seasonGameDuration: toNumber(role.season_game_duration),
    phrase: role.phrase || ''
  };

  const items = [...equipment, ...socketed, ...treeJewels];

  const summary = {
    schema: 1,
    game: 'poe2',
    generatedAt: new Date().toISOString(),
    fetchedAt: bundle.fetchedAt ? String(bundle.fetchedAt) : null,
    source: {
      kind: 'wegame-poe2-helper',
      api: 'wegame.pallas.poe2.Profile'
    },
    account: { name: role.account_name || null },
    character,
    counts,
    equipment,
    skills,
    jewels,
    talents,
    profile,
    wealth,
    keyData,
    warnings
  };

  return { summary, items };
}
