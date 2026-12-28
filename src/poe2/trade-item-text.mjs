// Convert a Chinese PoE2 trade listing item into English Path of Building 2
// item text, ready for pob-calc-mcp's `pob_diff_item` / `pob_diff_bundles`
// whole-build simulation.
//
// Input is the normalized compact listing item emitted by poe-trade-mcp
// (`search`/`fetch` with includeMods=true): name/type/base/rarity/ilvl,
// properties (CN), explicitMods (CN) plus the implicit/crafted/fractured/
// enchant/rune channels and (optionally) sockets/socketedItems.
//
// Output format mirrors what PoB2 itself builds for trade items
// (PathOfBuilding-PoE2 src/Classes/TradeQueryRequests.lua + ItemClass:BuildRaw)
// and the <Item> blocks emitted by src/poe2/pob-export.mjs:
//
//   Rarity: RARE
//   <rare name (CN is accepted by PoB2)>
//   <English base type>
//   Armour: 389
//   Item Level: 71
//   Quality: 20
//   Sockets: S S
//   Rune: Perfect Iron Rune
//   Implicits: N
//   ...implicit / enchant / rune lines...
//   ...explicit (and {crafted}/{fractured}/{desecrated}) lines...
//   Corrupted
//
// The translation itself is delegated to src/poe2/translate.mjs so this file
// stays a pure formatter / channel router and never touches the snapshot
// exporter.
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config.mjs';
import { loadPoe2Translator, resolvePob2Root, stripPoe2Markup } from './translate.mjs';

const RARITIES = new Set(['NORMAL', 'MAGIC', 'RARE', 'UNIQUE', 'RELIC']);

// ---------------------------------------------------------------------------
// Small normalization helpers
// ---------------------------------------------------------------------------

function toPobRarity(raw, warnings) {
  if (typeof raw === 'number') {
    const byNumber = ['NORMAL', 'MAGIC', 'RARE', 'UNIQUE', 'RELIC'];
    if (byNumber[raw]) return byNumber[raw];
  }
  const up = String(raw ?? '').trim().toUpperCase();
  if (RARITIES.has(up)) return up;
  if (up === 'NONUNIQUE') return 'RARE';
  if (up) warnings.push(`unknown rarity "${raw}"; defaulted to RARE`);
  else warnings.push('missing item rarity; defaulted to RARE');
  return 'RARE';
}

function firstText(...values) {
  for (const value of values) {
    if (value == null) continue;
    const text = stripPoe2Markup(String(value)).trim();
    if (text) return text;
  }
  return '';
}

function firstNumber(value) {
  const text = String(value ?? '');
  const match = /[+-]?\d+(?:\.\d+)?/.exec(text);
  if (!match) return null;
  const num = Number(match[0]);
  return Number.isFinite(num) ? num : null;
}

function isTranslator(value) {
  return (
    value != null &&
    typeof value === 'object' &&
    typeof value.translateMod === 'function' &&
    typeof value.translateBase === 'function' &&
    typeof value.translateUnique === 'function' &&
    typeof value.translateRune === 'function'
  );
}

// PoB2 rune names are exact keys of data.itemMods.Runes (src/Data/ModRunes.lua).
// Validate translated rune names against the PoB2 install the exporter/translator
// already points at, so we never emit a Rune: line PoB would silently ignore.
const runeNameCache = new Map();

function loadPob2RuneNames(cfg) {
  if (!cfg) return null;
  let root = '';
  try {
    root = resolvePob2Root(cfg) || '';
  } catch {
    return null;
  }
  if (!root) return null;
  if (runeNameCache.has(root)) return runeNameCache.get(root);
  let names = null;
  try {
    const file = path.join(root, 'src', 'Data', 'ModRunes.lua');
    if (fs.existsSync(file)) {
      const text = fs.readFileSync(file, 'utf8');
      const found = new Set();
      for (const match of text.matchAll(/^\t\["([^"]+)"\]\s*=\s*\{/gm)) found.add(match[1]);
      if (found.size > 0) names = found;
    }
  } catch {
    names = null;
  }
  runeNameCache.set(root, names);
  return names;
}

// ---------------------------------------------------------------------------
// Mod entries and channels
// ---------------------------------------------------------------------------

function normalizeModEntry(entry) {
  if (entry == null) return null;
  if (typeof entry === 'string') {
    const text = entry.trim();
    return text ? { text, flags: {} } : null;
  }
  if (typeof entry === 'object') {
    const raw = entry.description ?? entry.text ?? entry.name ?? entry.line ?? '';
    const text = String(raw || '').trim();
    if (!text) return null;
    const flags = {};
    if (entry.flags && typeof entry.flags === 'object') {
      for (const [key, value] of Object.entries(entry.flags)) {
        if (value === true) flags[key] = true;
      }
    }
    return { text, flags };
  }
  return null;
}

function normalizeChannel(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const entry of list) {
    const normalized = normalizeModEntry(entry);
    if (normalized) out.push(normalized);
  }
  return out;
}

function modFingerprint(entry) {
  return stripPoe2Markup(entry.text).replace(/\s+/g, ' ').trim();
}

// `poe-trade-mcp` compact listings put `mods = [...implicitMods, ...explicitMods]`
// but also provide explicitMods. When a caller only has `mods` / `modsCn`, use
// those as explicit-like mods, removing entries already covered by the
// implicit/enchant/rune channels so a compact `mods` array does not duplicate
// the implicit line.
function subtractKnownMods(fallback, knownLists) {
  const counts = new Map();
  for (const list of knownLists) {
    for (const entry of list) {
      const key = modFingerprint(entry);
      if (!key) continue;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  const out = [];
  for (const entry of fallback) {
    const key = modFingerprint(entry);
    const left = counts.get(key) || 0;
    if (left > 0) {
      counts.set(key, left - 1);
      continue;
    }
    out.push(entry);
  }
  return out;
}

const CHANNEL_FLAGS = {
  crafted: '{crafted}',
  fractured: '{fractured}',
  desecrated: '{desecrated}',
  enchant: '{enchant}',
  rune: '{enchant}{rune}'
};

function flagsForChannel(channel, entry) {
  if (CHANNEL_FLAGS[channel]) return CHANNEL_FLAGS[channel];
  // explicit-like channels may still carry per-entry trade flags
  let prefix = '';
  for (const flag of ['crafted', 'fractured', 'desecrated', 'mutated', 'enchant', 'rune']) {
    if (entry.flags && entry.flags[flag] === true) prefix += `{${flag}}`;
  }
  return prefix;
}

// ---------------------------------------------------------------------------
// Sockets
// ---------------------------------------------------------------------------

// Accepts:
//   "S S" / "R-G-B R" / "S"        (PoB-style text from poe-trade-mcp compact)
//   ["S", "S"] / ["R-G-B", "R"]     (array form)
//   [{group, attr, sColour}]        (raw PoE1-shaped trade sockets)
//   [{group, type:"rune"}]          (raw PoE2 trade sockets)
// PoE2 has rune sockets only; every socket colour collapses to "S".
// Returns the socket count.
function countSockets(sockets) {
  let count = 0;
  const addString = (text) => {
    for (const ch of String(text)) {
      if (ch === '-' || ch === '|' || ch === ' ' || ch === '\t' || ch === ',') continue;
      if (/[A-Za-z]/.test(ch)) count++;
    }
  };
  if (typeof sockets === 'string') {
    const tokens = sockets.trim().split(/\s+/).filter(Boolean);
    for (const token of tokens) addString(token);
  } else if (Array.isArray(sockets)) {
    for (const socket of sockets) {
      if (socket == null) continue;
      if (typeof socket === 'string') addString(socket);
      else if (typeof socket === 'object') count++;
    }
  }
  return count;
}

function socketedRuneName(entry) {
  if (entry == null) return '';
  if (typeof entry === 'string') return stripPoe2Markup(entry).trim();
  if (typeof entry !== 'object') return '';
  if (entry.frameTypeId === 'Gem') return ''; // skill gems are not rune-socket fills
  const raw = entry.baseType || entry.typeLine || entry.name || '';
  return firstText(raw);
}

// ---------------------------------------------------------------------------
// Properties (trade listing -> PoB2 stat lines)
// ---------------------------------------------------------------------------

const PROPERTY_KEYS = new Map([
  ['护甲', 'armour'],
  ['护甲值', 'armour'],
  ['armour', 'armour'],
  ['energy shield', 'energyShield'],
  ['能量护盾', 'energyShield'],
  ['能量护盾值', 'energyShield'],
  ['闪避值', 'evasion'],
  ['闪避', 'evasion'],
  ['evasion rating', 'evasion'],
  ['evasion', 'evasion'],
  ['符文结界', 'ward'],
  ['结界', 'ward'],
  ['runic ward', 'ward'],
  ['ward', 'ward'],
  ['精魂', 'spirit'],
  ['spirit', 'spirit'],
  ['品质', 'quality'],
  ['quality', 'quality'],
  ['咒符位', 'charmSlots'],
  ['咒符插槽', 'charmSlots'],
  ['charm slots', 'charmSlots']
]);

// Trade properties PoB2 does not read from the item text because it derives them
// from the base type + local mods (or they are just structural/summary rows).
// Skipping these silently keeps warnings meaningful for genuinely unknown rows.
const KNOWN_IGNORED_PROPERTIES = new Set([
  // weapon damage / speed summary rows (PoB2 computes weapon damage from base + local mods)
  '物理伤害', '元素伤害', '混沌伤害', '火焰伤害', '冰霜伤害', '闪电伤害',
  '暴击率', '暴击几率', '暴击伤害', '暴击伤害加成', '每秒攻击次数', '武器范围', '装填时间',
  'physical damage', 'elemental damage', 'chaos damage', 'fire damage', 'cold damage', 'lightning damage',
  'critical hit chance', 'critical strike chance', 'critical hit damage', 'critical damage bonus',
  'attacks per second', 'weapon range', 'reload time',
  // block / requirement / stack summary rows
  '格挡几率', '格挡率', '格挡', 'chance to block', 'block chance', 'block',
  '需求等级', '等级', '力量', '敏捷', '智慧', '需求', 'requirements', 'level', 'strength', 'dexterity', 'intelligence',
  '堆叠数量', 'stack size',
  // item class rows (normally empty; listed in case a caller keeps a value)
  '头盔', '胸甲', '手套', '鞋子', '靴子', '腰带', '戒指', '项链', '护身符', '盾牌', '法器', '箭袋',
  '轻盾', '塔盾', '圆盾', '药剂', '护符', '珠宝', '地图', '武器', '副手', '魔杖', '法杖', '长杖', '短杖',
  '弓', '十字弓', '战弩', '匕首', '爪', '单手剑', '双手剑', '单手斧', '双手斧', '单手锤', '双手锤', '长矛', '战锤'
]);

function propertyValueText(prop) {
  if (!prop || typeof prop !== 'object') return '';
  const raw = prop.value ?? prop.values ?? prop.text ?? '';
  const flatten = (value) => {
    if (value == null) return '';
    if (typeof value === 'string' || typeof value === 'number') return String(value).trim();
    if (Array.isArray(value)) return value.map(flatten).filter(Boolean).join(' ').trim();
    if (typeof value === 'object') return flatten(value.value ?? value.text ?? value.description ?? '');
    return String(value).trim();
  };
  return flatten(raw);
}

function canonicalPropertyKey(rawName) {
  const cleaned = firstText(rawName).replace(/[:：]+$/, '').trim();
  if (!cleaned) return '';
  const lower = cleaned.toLowerCase();
  if (PROPERTY_KEYS.has(cleaned)) return PROPERTY_KEYS.get(cleaned);
  if (PROPERTY_KEYS.has(lower)) return PROPERTY_KEYS.get(lower);
  return '';
}

function parseProperties(properties, warnings) {
  const stats = {
    armour: null,
    evasion: null,
    energyShield: null,
    ward: null,
    spirit: null,
    quality: null,
    charmSlots: null
  };
  if (!Array.isArray(properties)) return stats;

  for (const prop of properties) {
    if (!prop || typeof prop !== 'object') continue;
    const rawName = firstText(prop.name ?? prop.type ?? '');
    const valueText = propertyValueText(prop);
    // Structural rows ("头盔"/"胸甲"/"戒指"/"护甲"/"闪避与能量护盾" ...) carry no value.
    if (!rawName || !valueText) continue;

    const key = canonicalPropertyKey(rawName);
    if (!key) {
      if (KNOWN_IGNORED_PROPERTIES.has(rawName) || KNOWN_IGNORED_PROPERTIES.has(rawName.toLowerCase())) {
        continue;
      }
      warnings.push(`property "${rawName}" (${valueText}) is not mapped to a PoB2 stat; skipped`);
      continue;
    }

    const num = firstNumber(valueText);
    if (num == null) {
      warnings.push(`property "${rawName}" value "${valueText}" has no numeric value; skipped`);
      continue;
    }

    if (key === 'quality') {
      const q = Math.round(num);
      if (q > 0) stats.quality = stats.quality == null ? q : Math.max(stats.quality, q);
    } else if (key === 'charmSlots') {
      stats.charmSlots = Math.max(0, Math.round(num));
    } else if (key === 'spirit') {
      stats.spirit = Math.round(num);
    } else {
      stats[key] = Math.round(num);
    }
  }
  return stats;
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------

/**
 * Convert a normalized CN PoE2 trade listing item into English PoB2 item text.
 *
 * @param {object} itemInput Normalized poe-trade-mcp compact listing item
 * @param {object|string|null} [cfgOrTranslator] MCP config (from loadConfig), an already
 *   loaded PoE2 translator bundle, or null/omitted to call loadConfig().
 * @returns {{
 *   itemText: string,
 *   baseEn: string|null,
 *   translatedMods: string[],
 *   untranslatedMods: string[],
 *   unknownBase: boolean,
 *   warnings: string[]
 * }}
 */
export function convertTradeItemToPobText(itemInput, cfgOrTranslator = null) {
  const item = itemInput && typeof itemInput === 'object' ? itemInput : {};
  const translator = isTranslator(cfgOrTranslator) ? cfgOrTranslator : null;
  const cfg = translator ? null : cfgOrTranslator || loadConfig();
  const tr = translator || loadPoe2Translator(cfg);
  const runeDataNames = translator ? null : loadPob2RuneNames(cfg);

  const warnings = [];
  const translatedMods = [];
  const untranslatedMods = [];

  const rarity = toPobRarity(item.rarity, warnings);

  // --- name / base ---------------------------------------------------------
  const cnBase = firstText(item.baseType, item.base, item.typeLine, item.type);
  const cnName = firstText(item.name);

  const enUnique = rarity === 'UNIQUE' || rarity === 'RELIC' ? tr.translateUnique(cnName) : null;
  let enBase = tr.translateBase(cnBase, enUnique);
  if (!enBase && !cnBase && enUnique) {
    // Some callers only pass the unique name; translateBase can still resolve the
    // base through the PoB2 unique table when enUnique is supplied.
    enBase = tr.translateBase('', enUnique);
  }
  const unknownBase = !enBase;
  if (unknownBase) {
    if (cnBase) warnings.push(`unknown base "${cnBase}"; PoB2 cannot resolve this item base — itemText will not parse until translated`);
    else warnings.push('item has no base/typeLine/baseType; PoB2 cannot resolve the item base');
  }
  if ((rarity === 'UNIQUE' || rarity === 'RELIC') && cnName && !enUnique) {
    warnings.push(`unique name "${cnName}" is not in the local unique name table; emitted as-is (PoB2 will use the base type and explicit mods only)`);
  }
  if (!cnName && (rarity === 'RARE' || rarity === 'UNIQUE' || rarity === 'RELIC')) {
    warnings.push('item has no name; using a placeholder name line');
  }

  // --- properties ----------------------------------------------------------
  const stats = parseProperties(item.properties, warnings);

  // --- sockets / runes -----------------------------------------------------
  const socketCountFromText = countSockets(item.sockets);
  const socketedRunes = [];
  for (const sock of Array.isArray(item.socketedItems) ? item.socketedItems : []) {
    const cnRune = socketedRuneName(sock);
    if (cnRune) socketedRunes.push(cnRune);
  }

  const resolvedRunes = [];
  let allRunesResolved = socketedRunes.length > 0;
  for (let i = 0; i < socketedRunes.length; i++) {
    const cnRune = socketedRunes[i];
    const enRune = tr.translateRune(cnRune);
    if (!enRune) {
      allRunesResolved = false;
      warnings.push(`unknown rune "${cnRune}" at socket ${i + 1}; ${item.runeMods?.length ? 'falling back to translated rune mod lines' : 'socket left unfilled'}`);
      resolvedRunes.push(null);
    } else if (runeDataNames && !runeDataNames.has(enRune)) {
      allRunesResolved = false;
      warnings.push(`rune "${cnRune}" -> "${enRune}" is not in PoB2's rune table; ${item.runeMods?.length ? 'falling back to translated rune mod lines' : 'socket left unfilled'}`);
      resolvedRunes.push(null);
    } else {
      resolvedRunes.push(enRune);
    }
  }
  const useRuneNames = allRunesResolved && resolvedRunes.length > 0;

  const socketCount = Math.max(socketCountFromText, socketedRunes.length);
  if (socketCount > 0 && socketCountFromText > 0 && socketedRunes.length > socketCountFromText) {
    warnings.push(`sockets count (${socketCountFromText}) is smaller than socketedItems (${socketedRunes.length}); using ${socketedRunes.length} sockets`);
  }

  // --- mod channels --------------------------------------------------------
  const implicit = normalizeChannel(item.implicitMods);
  const explicitField = normalizeChannel(item.explicitMods);
  const fractured = normalizeChannel(item.fracturedMods);
  const crafted = normalizeChannel(item.craftedMods);
  const enchant = normalizeChannel(item.enchantMods);
  const rune = normalizeChannel(item.runeMods);
  const desecrated = normalizeChannel(item.desecratedMods);
  const fallbackExplicit = normalizeChannel(item.modsCn ?? item.mods ?? []);
  let explicit = explicitField;
  if (explicit.length === 0 && fallbackExplicit.length > 0) {
    explicit = subtractKnownMods(fallbackExplicit, [implicit, enchant, rune, desecrated]);
  }

  const translateGroup = (entries, channel) => {
    const out = [];
    for (const entry of entries) {
      const result = tr.translateMod(entry.text);
      const prefix = flagsForChannel(channel, entry);
      if (result.lines.length > 0) {
        for (const line of result.lines) {
          out.push(prefix + line);
          translatedMods.push(line);
        }
      } else if (result.untranslated.length === 0) {
        // Benign flavour line (e.g. "由奥杜尔之热情铸造") or an empty entry: skip silently.
      } else {
        for (const line of result.untranslated) untranslatedMods.push(line);
      }
    }
    return out;
  };

  // Rune handling mirrors pob-export's buildEquipmentItemText:
  //   * named runes available -> emit Rune: lines, do NOT also translate runeMods
  //     (PoB2 expands the rune stats from its rune table; emitting both doubles stats)
  //   * no rune names -> emit runeMods directly as {enchant}{rune} mod lines (the
  //     same shape PoB2's own trade-item builder uses). With Sockets but no Rune:
  //     lines PoB2 tries to infer the rune combination from these stats, which
  //     also recovers Bonded mods; either way the stats are kept.
  const runeLines = [];
  let runeModLines = [];
  if (useRuneNames) {
    for (let i = 0; i < socketCount; i++) {
      runeLines.push(resolvedRunes[i] || 'None');
    }
  } else {
    runeModLines = translateGroup(rune, 'rune');
    if (rune.length > 0 && socketCount === 0) {
      warnings.push('runeMods are present but the listing has no sockets/socketedItems; rune mods are emitted as {enchant}{rune} lines, PoB may not count them for "per Socket filled" modifiers');
    }
  }

  const enchantLines = translateGroup(enchant, 'enchant');
  const implicitLines = translateGroup(implicit, 'implicit');
  const explicitLines = translateGroup(explicit, 'explicit');
  const fracturedLines = translateGroup(fractured, 'fractured');
  const craftedLines = translateGroup(crafted, 'crafted');
  const desecratedLines = translateGroup(desecrated, 'desecrated');

  if (untranslatedMods.length > 0) {
    warnings.push(`${untranslatedMods.length} mod line(s) could not be translated and were omitted from itemText; see untranslatedMods`);
  }

  // --- assemble ------------------------------------------------------------
  const lines = [`Rarity: ${rarity}`];
  if (rarity === 'UNIQUE' || rarity === 'RELIC') {
    lines.push(enUnique || cnName || enBase || cnBase || 'Unique Item');
    lines.push(enBase || cnBase || 'Unknown Base');
  } else if (rarity === 'RARE') {
    lines.push(cnName || 'Rare Item');
    lines.push(enBase || cnBase || 'Unknown Base');
  } else {
    // NORMAL / MAGIC: a single name line; include the English base so PoB2 can
    // match it (item text is sourced from CN, so magic affix names are omitted).
    lines.push(enBase || cnBase || 'Unknown Base');
  }

  if (stats.charmSlots != null && stats.charmSlots > 0) lines.push(`Charm Slots: ${stats.charmSlots}`);
  if (stats.spirit != null) lines.push(`Spirit: ${stats.spirit}`);
  if (stats.armour != null) lines.push(`Armour: ${stats.armour}`);
  if (stats.evasion != null) lines.push(`Evasion Rating: ${stats.evasion}`);
  if (stats.energyShield != null) lines.push(`Energy Shield: ${stats.energyShield}`);
  if (stats.ward != null) lines.push(`Runic Ward: ${stats.ward}`);

  const ilvl = Number(item.ilvl);
  if (Number.isFinite(ilvl) && ilvl > 0) lines.push(`Item Level: ${Math.trunc(ilvl)}`);
  if (stats.quality != null && stats.quality > 0) lines.push(`Quality: ${stats.quality}`);

  if (socketCount > 0) {
    lines.push(`Sockets: ${Array(socketCount).fill('S').join(' ')}`);
    for (const runeName of runeLines) lines.push(`Rune: ${runeName}`);
  }

  const allImplicits = [...runeModLines, ...enchantLines, ...implicitLines];
  lines.push(`Implicits: ${allImplicits.length}`);
  lines.push(...allImplicits);
  lines.push(...explicitLines, ...fracturedLines, ...craftedLines, ...desecratedLines);

  if (item.mirrored) lines.push('Mirrored');
  if (item.sanctified) lines.push('Sanctified');
  if (item.doubleCorrupted) lines.push('Twice Corrupted');
  else if (item.corrupted) lines.push('Corrupted');

  return {
    itemText: lines.join('\n'),
    baseEn: enBase || null,
    translatedMods,
    untranslatedMods,
    unknownBase,
    warnings
  };
}

export default { convertTradeItemToPobText };
