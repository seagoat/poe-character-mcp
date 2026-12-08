// PoE2 CN -> EN translator for Path of Building 2 XML export.
//
// Combines three local cached sources (zero network needed during export):
//   1. PoeCharm2 zh-rCN CSVs (<poe2Root>/data/translate/zh-rCN/*.csv):
//      official PoB2 EN <-> Tencent CN base types, uniques, gems, and passive names.
//   2. Official trade2 static catalog alignment (poe-trade-mcp CN static.json
//      aligned 1:1 by exact `id` with GGG EN en-static.json): runes, soul cores,
//      idols, catalysts, and currencies.
//   3. Official trade2 stats catalog alignment (poe-trade-mcp CN stats.json
//      aligned 1:1 by exact `stat.id` with GGG EN en-stats.json): ~7,700 PoE2
//      mod templates compiled into number-capturing regexes.
//   4. Local PathOfBuilding-PoE2 `src/Data/Gems.lua` index: resolves exact
//      PoB2 `gemId` (gameId), `skillId` (grantedEffectId), and `nameSpec`.
import fs from 'node:fs';
import path from 'node:path';
import { poe2Root } from './store.mjs';

const DEFAULT_CN_CATALOG_DIR = 'E:/worksrc/poe-trade-mcp/cache/catalog/poe2';
const DEFAULT_POB2_ROOT = 'E:/worksrc/PathOfBuildingCommunity/PathOfBuilding-PoE2';

const BASE_CSV_FILES = [
  'Items_Weapons.txt.csv',
  'Items_Armour.txt.csv',
  'Items_Accessories.txt.csv',
  'Items_Flasks.txt.csv',
  'Items_Jewels.txt.csv'
];
const UNIQUE_CSV_FILES = ['Uniques.txt.csv', ...BASE_CSV_FILES];
const GEM_CSV_FILES = ['Items_Gems.txt.csv', 'Gems_data.txt.csv'];

const ROMAN_TIERS = ['I', 'II', 'III', 'IV', 'V'];

let cachedBundle = null;

function normalizeKey(text) {
  if (text == null) return '';
  let s = String(text);
  try {
    s = s.normalize('NFKC');
  } catch {
    // ignore
  }
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * Strip WeGame PoE2 rich-text markup `[Tag|DisplayText]` -> `DisplayText`.
 * Also handles single-token `[DisplayText]` -> `DisplayText`.
 */
export function stripPoe2Markup(text) {
  if (!text) return '';
  return String(text)
    .replace(/\[[^\]|]+\|([^\]]+)\]/g, '$1')
    .replace(/\[([^\]]+)\]/g, '$1');
}

function splitCsvLine(line) {
  const fields = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === ',') {
      fields.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  fields.push(cur);
  if (fields.length < 2) return null;
  const en = fields[0].trim();
  const cn = fields[1].trim();
  if (!en || !cn) return null;
  return [en, cn];
}

function loadCsvCnToEn(filePath, targetMap) {
  if (!fs.existsSync(filePath)) return 0;
  let text = fs.readFileSync(filePath, 'utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let added = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const pair = splitCsvLine(rawLine);
    if (!pair) continue;
    const [en, cn] = pair;
    const key = normalizeKey(cn);
    if (key && !targetMap.has(key)) {
      targetMap.set(key, en);
      added++;
    }
  }
  return added;
}

function loadPob2GemsLua(pob2Root) {
  const byName = new Map();
  const byNameLower = new Map();
  const gemsPath = path.join(pob2Root, 'src', 'Data', 'Gems.lua');
  if (!fs.existsSync(gemsPath)) return { byName, byNameLower };

  const text = fs.readFileSync(gemsPath, 'utf8');
  const entryRe = /\["([^"]+)"\]\s*=\s*\{([\s\S]*?)^\t\},/gm;
  let m;
  while ((m = entryRe.exec(text)) !== null) {
    const internalId = m[1];
    const body = m[2];
    const nameMatch = /\bname\s*=\s*"([^"]+)"/.exec(body);
    if (!nameMatch) continue;
    const name = nameMatch[1];
    const gameId = /\bgameId\s*=\s*"([^"]+)"/.exec(body)?.[1] ?? internalId;
    const grantedEffectId = /\bgrantedEffectId\s*=\s*"([^"]+)"/.exec(body)?.[1] ?? null;
    const variantId = /\bvariantId\s*=\s*"([^"]+)"/.exec(body)?.[1] ?? null;
    const isSupport = /\bsupport\s*=\s*true/.test(body);
    const rec = { internalId, name, gameId, grantedEffectId, variantId, isSupport };
    if (!byName.has(name)) byName.set(name, rec);
    const low = name.toLowerCase();
    if (!byNameLower.has(low)) byNameLower.set(low, rec);
  }
  return { byName, byNameLower };
}

function loadPob2UniqueBases(pob2Root) {
  // Map Unique EN name -> PoB2 canonical BaseType name (helps when CN trade base name differs slightly)
  const uniqueToBase = new Map();
  const uniquesDir = path.join(pob2Root, 'src', 'Data', 'Uniques');
  if (!fs.existsSync(uniquesDir)) return uniqueToBase;
  for (const file of fs.readdirSync(uniquesDir)) {
    if (!file.endsWith('.lua')) continue;
    const txt = fs.readFileSync(path.join(uniquesDir, file), 'utf8');
    const blockRe = /\[\[([\s\S]*?)\]\]/g;
    let m;
    while ((m = blockRe.exec(txt)) !== null) {
      const lines = m[1]
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length >= 2 && !lines[0].startsWith('Rarity:')) {
        const uName = lines[0];
        const bName = lines[1];
        if (uName && bName && !uniqueToBase.has(uName.toLowerCase())) {
          uniqueToBase.set(uName.toLowerCase(), bName);
        }
      }
    }
  }
  return uniqueToBase;
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Normalize a CN mod string for template matching:
 * - Strip PoE2 rich-text `[Tag|Text]`
 * - Normalize whitespace and full-width punctuation
 * - Collapse range separators `至` / ` - ` / `–` between numbers into ` - `
 */
function normalizeCnModForMatch(text) {
  let s = stripPoe2Markup(text);
  s = normalizeKey(s);
  s = s.replace(/：/g, ':').replace(/，/g, ',').replace(/。/g, '.');
  // Normalize numeric ranges: "1 - 39", "1-39", "1 至 39", "1 到 39" -> "1 - 39"
  s = s.replace(/(\d+(?:\.\d+)?)\s*(?:至|到|–|-)\s*(\d+(?:\.\d+)?)/g, '$1 - $2');
  // Collapse whitespace around numbers and %
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

/**
 * Build a regex from a CN stat template (where `#` marks numbers, e.g.
 * `火焰抗性 #%` or `攻击附加 # 至 # 基础闪电伤害`).
 */
function compileModTemplate(cnRaw, enRaw, groupPriority) {
  const cnClean = normalizeCnModForMatch(cnRaw)
    // In trade2 stats.json, `# 至 #` or `# - #` represents a damage range
    .replace(/#\s*(?:至|到|–|-)\s*#/g, '# - #');
  const enClean = String(enRaw || '').trim();
  if (!cnClean || !enClean) return null;

  // Count `#` placeholders; both sides must match placeholder count (or 0)
  const cnHashes = (cnClean.match(/#/g) || []).length;
  const enHashes = (enClean.match(/#/g) || []).length;
  if (cnHashes !== enHashes) return null;

  // Build regex: allow optional `+`/`-` right before `#` if template doesn't already have `+`/`-`,
  // and tolerate optional whitespace around placeholders/percent/punctuation.
  let pattern = '';
  let idx = 0;
  for (let i = 0; i < cnClean.length; i++) {
    const ch = cnClean[i];
    if (ch === '#') {
      const prev = cnClean[i - 1] || '';
      const hasExplicitSign = prev === '+' || prev === '-';
      pattern += hasExplicitSign ? '(\\d+(?:\\.\\d+)?)' : '([+-]?\\d+(?:\\.\\d+)?)';
      idx++;
    } else if (ch === ' ') {
      pattern += '\\s*';
    } else {
      pattern += escapeRegex(ch);
    }
  }

  let regex;
  try {
    regex = new RegExp(`^${pattern}$`, 'i');
  } catch {
    return null;
  }

  // Extract CJK signature characters for fast bucket lookup
  const cjk = (cnClean.match(/[\u4e00-\u9fff]/g) || []).join('');
  const bucketKey = cjk.slice(0, 2) || cnClean.slice(0, 3).toLowerCase();

  return {
    cnClean,
    enTemplate: enClean,
    regex,
    placeholders: idx,
    priority: groupPriority,
    cjkLen: cjk.length,
    bucketKey
  };
}

function applyEnTemplate(enTemplate, captures) {
  let ci = 0;
  let result = enTemplate.replace(/#/g, () => {
    const val = captures[ci++] ?? '';
    return val;
  });
  // Clean double signs like `++15%` or `+-7%`
  result = result.replace(/\+\+/g, '+').replace(/\+-/g, '-').replace(/-\+/g, '-');
  // Fix "reduced" / "increased" sign artifacts if needed
  return result;
}

const STAT_GROUP_PRIORITY = {
  explicit: 1,
  implicit: 2,
  rune: 3,
  enchant: 4,
  desecrated: 5,
  crafted: 6,
  fractured: 7,
  sanctum: 8,
  skill: 9,
  pseudo: 99
};

// High-value fallback patterns for PoE2 CN mod lines whose exact phrasing in
// WeGame differs slightly from trade2/data/stats.json.
const FALLBACK_MOD_RULES = [
  // Campaign quest stats & common short forms
  [/^([+-]?\d+(?:\.\d+)?)\s*生命上限$/, (_, v) => `${v.startsWith('+') || v.startsWith('-') ? v : '+' + v} to maximum Life`],
  [/^([+-]?\d+(?:\.\d+)?)\s*魔力上限$/, (_, v) => `${v.startsWith('+') || v.startsWith('-') ? v : '+' + v} to maximum Mana`],
  [/^([+-]?\d+(?:\.\d+)?)\s*能量护盾上限$/, (_, v) => `${v.startsWith('+') || v.startsWith('-') ? v : '+' + v} to maximum Energy Shield`],
  [/^([+-]?\d+(?:\.\d+)?)\s*精魂$/, (_, v) => `${v.startsWith('+') || v.startsWith('-') ? v : '+' + v} to Spirit`],
  [/^([+-]?\d+(?:\.\d+)?)\s*点?闪避值$/, (_, v) => `${v.startsWith('+') || v.startsWith('-') ? v : '+' + v} to Evasion Rating`],
  [/^([+-]?\d+(?:\.\d+)?)\s*点?护甲$/, (_, v) => `${v.startsWith('+') || v.startsWith('-') ? v : '+' + v} to Armour`],
  [/^([+-]?\d+(?:\.\d+)?)\s*力量$/, (_, v) => `${v.startsWith('+') || v.startsWith('-') ? v : '+' + v} to Strength`],
  [/^([+-]?\d+(?:\.\d+)?)\s*敏捷$/, (_, v) => `${v.startsWith('+') || v.startsWith('-') ? v : '+' + v} to Dexterity`],
  [/^([+-]?\d+(?:\.\d+)?)\s*智慧$/, (_, v) => `${v.startsWith('+') || v.startsWith('-') ? v : '+' + v} to Intelligence`],
  [/^火焰抗性\s*([+-]?\d+)%$/, (_, v) => `${v}% to Fire Resistance`],
  [/^冰霜抗性\s*([+-]?\d+)%$/, (_, v) => `${v}% to Cold Resistance`],
  [/^闪电抗性\s*([+-]?\d+)%$/, (_, v) => `${v}% to Lightning Resistance`],
  [/^混沌抗性\s*([+-]?\d+)%$/, (_, v) => `${v}% to Chaos Resistance`],
  [/^所有元素抗性\s*([+-]?\d+)%$/, (_, v) => `${v}% to all Elemental Resistances`],
  [/^生命上限提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased maximum Life`],
  [/^魔力上限提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased maximum Mana`],
  [/^护甲提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Armour`],
  [/^闪避值?提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Evasion Rating`],
  [/^护甲与闪避提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Armour and Evasion`],
  [/^护甲、闪避和能量护盾提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Armour, Evasion and Energy Shield`],
  [/^全局护甲[,，]闪避与能量护盾提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Global Defences`],
  [/^移动速度提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Movement Speed`],
  [/^施法速度提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Cast Speed`],
  [/^攻击速度提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Attack Speed`],
  [/^火焰伤害提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Fire Damage`],
  [/^冰霜伤害提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Cold Damage`],
  [/^闪电伤害提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Lightning Damage`],
  [/^法术伤害提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Spell Damage`],
  [/^暴击率提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Critical Hit Chance`],
  [/^([+-]?\d+(?:\.\d+)?)%\s*暴击伤害加成$/, (_, v) => `${v}% to Critical Damage Bonus`],
  [/^法术暴击伤害加成提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Critical Spell Damage Bonus`],
  [/^魔力再生率提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Mana Regeneration Rate`],
  [/^生命再生率提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Life Regeneration rate`],
  [/^冷却回复速度提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Cooldown Recovery Rate`],
  [/^效果区域提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Area of Effect`],
  [/^所有法术技能等级\s*\+(\d+)$/, (_, v) => `+${v} to Level of all Spell Skills`],
  [/^所有火焰法术技能等级\s*\+(\d+)$/, (_, v) => `+${v} to Level of all Fire Spell Skills`],
  [/^所有冰霜法术技能等级\s*\+(\d+)$/, (_, v) => `+${v} to Level of all Cold Spell Skills`],
  [/^所有闪电法术技能等级\s*\+(\d+)$/, (_, v) => `+${v} to Level of all Lightning Spell Skills`],
  [/^所有新星技能宝石等级提高\s*\+(\d+)$/, (_, v) => `+${v} to Level of all Nova Skill Gems`],
  [/^所有技能品质\s*\+(\d+)%$/, (_, v) => `+${v}% to Quality of all Skills`],
  [/^获得相当于伤害\s*(\d+(?:\.\d+)?)%\s*的额外火焰伤害$/, (_, v) => `Gain ${v}% of Damage as Extra Fire Damage`],
  [/^获得相当于伤害\s*(\d+(?:\.\d+)?)%\s*的额外冰霜伤害$/, (_, v) => `Gain ${v}% of Damage as Extra Cold Damage`],
  [/^获得相当于伤害\s*(\d+(?:\.\d+)?)%\s*的额外闪电伤害$/, (_, v) => `Gain ${v}% of Damage as Extra Lightning Damage`],
  [/^获得相当于伤害\s*(\d+(?:\.\d+)?)%\s*的额外混沌伤害$/, (_, v) => `Gain ${v}% of Damage as Extra Chaos Damage`],
  [/^攻击附加\s*(\d+)\s*-\s*(\d+)\s*基础闪电伤害$/, (_, a, b) => `Adds ${a} to ${b} Lightning Damage to Attacks`],
  [/^攻击附加\s*(\d+)\s*-\s*(\d+)\s*基础冰霜伤害$/, (_, a, b) => `Adds ${a} to ${b} Cold Damage to Attacks`],
  [/^攻击附加\s*(\d+)\s*-\s*(\d+)\s*基础火焰伤害$/, (_, a, b) => `Adds ${a} to ${b} Fire Damage to Attacks`],
  [/^攻击附加\s*(\d+)\s*-\s*(\d+)\s*基础物理伤害$/, (_, a, b) => `Adds ${a} to ${b} Physical Damage to Attacks`],
  [/^攻击附加\s*(\d+)\s*-\s*(\d+)\s*基础混沌伤害$/, (_, a, b) => `Adds ${a} to ${b} Chaos Damage to Attacks`],
  [/^点燃强度提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Magnitude of Ignite you inflict`],
  [/^易燃强度提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Magnitude of Flammability you inflict`],
  [/^伤害型异常状态生效速度加快\s*(\d+(?:\.\d+)?)%$/, (_, v) => `Damaging Ailments deal damage ${v}% faster`],
  [/^能量护盾充能时间提前\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% faster start of Energy Shield Recharge`],
  [/^生命在击败敌人时恢复\s*(\d+(?:\.\d+)?)%$/, (_, v) => `Recover ${v}% of Life on Kill`],
  [/^造成异常状态的几率提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Chance to inflict Ailments`],
  [/^装备身体护甲的护甲提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Armour from Equipped Body Armour`],
  [/^来自你身体护甲的闪避值提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Evasion from Equipped Body Armour`],
  [/^每个镶嵌的插槽使混沌抗性\s*\+(\d+)%$/, (_, v) => `+${v}% to Chaos Resistance per Socketed Rune or Soul Core`],
  [/^每个镶嵌的插槽使精魂\s*\+(\d+)$/, (_, v) => `+${v} to Spirit per Socketed Rune or Soul Core`],
  [/^每个镶嵌的插槽每秒再生\s*(\d+(?:\.\d+)?)\s*生命$/, (_, v) => `Regenerate ${v} Life per second per Socketed Rune or Soul Core`],
  [/^每\s*1\s*点精魂提供\s*\+(\d+)\s*点护甲$/, (_, v) => `+${v} to Armour per 1 Spirit`],
  [/^\+(\d+)%\s*的护甲同样作用于混沌伤害$/, (_, v) => `${v}% of Armour also applies to Chaos Damage`],
  [/^药剂的生命回复提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Life Recovery from Flasks`],
  [/^获得的咒符充能提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Charm Charges gained`],
  [/^咒符栏\s*\+(\d+)$/, (_, v) => `+${v} Charm Slot`],
  [/^具有\s*(\d+)\s*个咒符位$/, (_, v) => `Has ${v} Charm Slots`],
  [/^前缀效果提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Effect of Prefix Modifiers`],
  [/^后缀效果提高\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% increased Effect of Suffix Modifiers`],
  [/^回复量降低\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% reduced Amount Recovered`],
  [/^偏转阻止的伤害\s*([+-]?\d+(?:\.\d+)?)%$/, (_, v) => `${v}% to amount of Deflected Damage Prevented`],
  [/^敌人被点燃的持续时间降低\s*(\d+(?:\.\d+)?)%$/, (_, v) => `${v}% reduced Ignite Duration on Enemies`],
  [/^可以免疫冻结$/, () => 'Grants Immunity to Freeze'],
  [/^可以免疫点燃$/, () => 'Grants Immunity to Ignite'],
  [/^可以免疫感电$/, () => 'Grants Immunity to Shock'],
  [/^可以免疫中毒$/, () => 'Grants Immunity to Poison'],
  [/^可以免疫流血$/, () => 'Grants Immunity to Bleeding'],
  [
    /^赞颂以(阿曼娜姆|库勒马克|古加尔|特克罗|乌拉曼)之名亵渎的\s*(\d+)\s*个灵魂$/,
    (_, who, n) => {
      const map = { 阿曼娜姆: 'Amanamu', 库勒马克: 'Kulemak', 古加尔: 'Kurgal', 特克罗: 'Tecrod', 乌拉曼: 'Ulaman' };
      return `Glorifying the defilement of ${n} souls in tribute to ${map[who] || who}`;
    }
  ],
  [/^范围内的天赋被深渊抑制$/, () => 'Passives in radius are Conquered by the Abyssals'],
  [/^渎灵会使物品不稳定\.?$/, () => 'Desecrating renders items unstable'],
  [/^史实$/, () => 'Historic']
];

export function resolvePoe2TranslateDir(cfg) {
  return path.join(poe2Root(cfg), 'data', 'translate');
}

export function resolvePob2Root(cfg) {
  const fromCfg = cfg?.poe2?.pob2Root || process.env.POB2_ROOT || process.env.POB2_DIR;
  if (fromCfg && fs.existsSync(fromCfg)) return path.resolve(fromCfg);
  if (cfg?.poe2?.treeDataDir) {
    // <PoB2>/src/TreeData/0_5 -> <PoB2>
    const guess = path.resolve(cfg.poe2.treeDataDir, '..', '..', '..');
    if (fs.existsSync(path.join(guess, 'src', 'Data', 'Gems.lua'))) return guess;
  }
  return DEFAULT_POB2_ROOT;
}

export function loadPoe2Translator(cfg, { forceReload = false } = {}) {
  const translateDir = resolvePoe2TranslateDir(cfg);
  const pob2Root = resolvePob2Root(cfg);
  const cacheKey = `${translateDir}|${pob2Root}`;
  if (!forceReload && cachedBundle && cachedBundle.cacheKey === cacheKey) {
    return cachedBundle;
  }

  const csvDir = path.join(translateDir, 'zh-rCN');
  const cnCatalogDir =
    process.env.POE2_TRADE_CATALOG_DIR ||
    (fs.existsSync(DEFAULT_CN_CATALOG_DIR) ? DEFAULT_CN_CATALOG_DIR : translateDir);

  const bases = new Map();
  const uniques = new Map();
  const gems = new Map();
  const runes = new Map();
  const notables = new Map();

  // 1. PoeCharm2 zh-rCN CSVs
  for (const file of BASE_CSV_FILES) loadCsvCnToEn(path.join(csvDir, file), bases);
  for (const file of UNIQUE_CSV_FILES) loadCsvCnToEn(path.join(csvDir, file), uniques);
  for (const file of GEM_CSV_FILES) loadCsvCnToEn(path.join(csvDir, file), gems);
  loadCsvCnToEn(path.join(csvDir, 'tree_dn.csv'), notables);
  loadCsvCnToEn(path.join(csvDir, 'passiveTree.csv'), notables);
  loadCsvCnToEn(path.join(csvDir, 'Unsorted.csv'), runes);

  // Common PoE2 short jewel base names (WeGame GetJewels uses 蓝玉/翡翠/红玉/宝钻/永恒珠宝)
  const shortJewels = [
    ['蓝玉', 'Sapphire'],
    ['翡翠', 'Emerald'],
    ['红玉', 'Ruby'],
    ['宝钻', 'Diamond'],
    ['永恒珠宝', 'Timeless Jewel'],
    ['时间遗失蓝玉', 'Time-Lost Sapphire'],
    ['时间遗失翡翠', 'Time-Lost Emerald'],
    ['时间遗失红玉', 'Time-Lost Ruby'],
    ['时间遗失宝钻', 'Time-Lost Diamond']
  ];
  for (const [cn, en] of shortJewels) {
    if (!bases.has(cn)) bases.set(cn, en);
  }

  // 2. Align CN/EN static.json by exact id (runes, soul cores, idols, currencies)
  const enStaticPath = path.join(translateDir, 'en-static.json');
  const cnStaticPath = path.join(cnCatalogDir, 'static.json');
  if (fs.existsSync(enStaticPath) && fs.existsSync(cnStaticPath)) {
    try {
      const enStatic = JSON.parse(fs.readFileSync(enStaticPath, 'utf8'));
      const cnStaticRaw = JSON.parse(fs.readFileSync(cnStaticPath, 'utf8'));
      const enGroups = enStatic.result || enStatic.data?.result || [];
      const cnGroups = cnStaticRaw.data?.result || cnStaticRaw.result || [];
      const enById = new Map();
      for (const g of enGroups) {
        for (const e of g.entries || []) {
          if (e.id && e.text) enById.set(e.id, e.text);
        }
      }
      for (const g of cnGroups) {
        for (const e of g.entries || []) {
          if (e.id && e.text && enById.has(e.id)) {
            const k = normalizeKey(e.text);
            if (!runes.has(k)) runes.set(k, enById.get(e.id));
            if (!bases.has(k)) bases.set(k, enById.get(e.id));
          }
        }
      }
    } catch {
      // non-fatal
    }
  }

  // 2b. Align exact-count item categories (jewel, flask) from en-items.json / cn items.json
  const enItemsPath = path.join(translateDir, 'en-items.json');
  const cnItemsPath = path.join(cnCatalogDir, 'items.json');
  if (fs.existsSync(enItemsPath) && fs.existsSync(cnItemsPath)) {
    try {
      const enItems = JSON.parse(fs.readFileSync(enItemsPath, 'utf8'));
      const cnItemsRaw = JSON.parse(fs.readFileSync(cnItemsPath, 'utf8'));
      const enGroups = enItems.result || enItems.data?.result || [];
      const cnGroups = cnItemsRaw.data?.result || cnItemsRaw.result || [];
      for (const cg of cnGroups) {
        const eg = enGroups.find((g) => g.id === cg.id);
        if (!eg) continue;
        // Only index-align when exact counts match (jewel, flask, non-unique accessory)
        if ((cg.entries || []).length === (eg.entries || []).length) {
          for (let i = 0; i < cg.entries.length; i++) {
            const ce = cg.entries[i];
            const ee = eg.entries[i];
            if (ce?.type && ee?.type && !bases.has(normalizeKey(ce.type))) {
              bases.set(normalizeKey(ce.type), ee.type);
            }
            if (ce?.name && ee?.name && !uniques.has(normalizeKey(ce.name))) {
              uniques.set(normalizeKey(ce.name), ee.name);
            }
          }
        } else {
          // For categories like accessory where non-unique counts match
          const cBase = (cg.entries || []).filter((e) => !e.flags?.unique);
          const eBase = (eg.entries || []).filter((e) => !e.flags?.unique);
          if (cBase.length === eBase.length && cBase.length > 0) {
            for (let i = 0; i < cBase.length; i++) {
              if (cBase[i]?.type && eBase[i]?.type && !bases.has(normalizeKey(cBase[i].type))) {
                bases.set(normalizeKey(cBase[i].type), eBase[i].type);
              }
            }
          }
        }
      }
    } catch {
      // non-fatal
    }
  }

  // 3. Align CN/EN stats.json by exact stat.id -> compiled mod templates
  const modBuckets = new Map();
  const exactMods = new Map();
  let statTemplatesCount = 0;
  const enStatsPath = path.join(translateDir, 'en-stats.json');
  const cnStatsPath = path.join(cnCatalogDir, 'stats.json');
  if (fs.existsSync(enStatsPath) && fs.existsSync(cnStatsPath)) {
    try {
      const enStats = JSON.parse(fs.readFileSync(enStatsPath, 'utf8'));
      const cnStatsRaw = JSON.parse(fs.readFileSync(cnStatsPath, 'utf8'));
      const enGroups = enStats.result || enStats.data?.result || [];
      const cnGroups = cnStatsRaw.data?.result || cnStatsRaw.result || [];
      const enById = new Map();
      for (const g of enGroups) {
        for (const e of g.entries || []) {
          if (e.id && e.text) enById.set(e.id, e.text);
        }
      }
      const seenPatterns = new Set();
      for (const g of cnGroups) {
        const prio = STAT_GROUP_PRIORITY[g.id] ?? 20;
        if (g.id === 'pseudo') continue;
        for (const e of g.entries || []) {
          if (!e.id || !e.text || !enById.has(e.id)) continue;
          const enText = enById.get(e.id);
          const cnClean = normalizeCnModForMatch(e.text);
          if (!cnClean) continue;
          if (!cnClean.includes('#')) {
            if (!exactMods.has(cnClean)) exactMods.set(cnClean, enText);
            continue;
          }
          const dedup = `${cnClean}=>${enText}`;
          if (seenPatterns.has(dedup)) continue;
          seenPatterns.add(dedup);
          const tpl = compileModTemplate(e.text, enText, prio);
          if (!tpl) continue;
          statTemplatesCount++;
          let bucket = modBuckets.get(tpl.bucketKey);
          if (!bucket) {
            bucket = [];
            modBuckets.set(tpl.bucketKey, bucket);
          }
          bucket.push(tpl);
        }
      }
      // Sort each bucket: lower priority number first, then longer CJK specificity first
      for (const bucket of modBuckets.values()) {
        bucket.sort((a, b) => a.priority - b.priority || b.cjkLen - a.cjkLen);
      }
    } catch {
      // non-fatal
    }
  }

  // 4. Local PoB2 Gems.lua + Uniques base validation index
  const pob2Gems = loadPob2GemsLua(pob2Root);
  const uniqueToBase = loadPob2UniqueBases(pob2Root);

  function translateBase(cnName, enUniqueName = null) {
    if (enUniqueName && uniqueToBase.has(enUniqueName.toLowerCase())) {
      return uniqueToBase.get(enUniqueName.toLowerCase());
    }
    const key = normalizeKey(cnName);
    if (!key) return null;
    if (bases.has(key)) return bases.get(key);
    // Strip PoE2 magic prefix/suffix words if baseType is embedded at the end
    for (const [cn, en] of bases.entries()) {
      if (cn.length >= 2 && key.endsWith(cn)) return en;
    }
    return null;
  }

  function translateUnique(cnName) {
    const key = normalizeKey(cnName);
    if (!key) return null;
    return uniques.get(key) ?? null;
  }

  // PoE2 idols ("雕像") and some soul cores are newer than the PoECharm catalogs;
  // without a translation the exporter used to write "Rune: None", which PoB counts
  // as an EMPTY socket and therefore under-counts "per Socket filled" mods.
  const IDOL_ANIMALS = new Map([
    ['\u72d0', 'Fox'],
    ['\u72d0\u72f8', 'Fox'],
    ['\u9ed1\u8c79', 'Panther'],
    ['\u72e1\u5154', 'Rabbit'],
    ['\u5154', 'Rabbit'],
    ['\u72fc', 'Wolf'],
    ['\u718a', 'Bear'],
    ['\u9e70', 'Eagle'],
    ['\u86c7', 'Serpent'],
    ['\u72ee', 'Lion'],
    ['\u9e7f', 'Deer'],
    ['\u91ce\u732a', 'Boar'],
    ['\u86ee\u725b', 'Ox']
  ]);
  const RUNE_ALIASES = new Map([
    ['\u9ed1\u8c79\u96d5\u50cf', 'Panther Idol']
  ]);

  function translateRune(cnName) {
    const key = normalizeKey(cnName);
    if (!key) return null;
    const direct = runes.get(key) ?? bases.get(key);
    if (direct) return direct;
    if (RUNE_ALIASES.has(key)) return RUNE_ALIASES.get(key);
    // "<animal>雕像" -> "<Animal> Idol"
    const idol = key.match(/^(.+?)\u96d5\u50cf$/);
    if (idol) {
      const animal = IDOL_ANIMALS.get(idol[1]);
      if (animal) return animal + ' Idol';
    }
    return null;
  }

  function resolveGem(cnName) {
    const key = normalizeKey(cnName);
    if (!key) return null;

    // Try exact CSV match first
    const candidates = [];
    if (gems.has(key)) candidates.push(gems.get(key));

    // Handle tiered support gems like "快速攻击 III" or "冷却回复 II"
    const tierMatch = key.match(/^(.+?)\s+(I{1,3}|IV|V)$/);
    if (tierMatch) {
      const baseCn = tierMatch[1].trim();
      const tier = tierMatch[2];
      const baseEn = gems.get(baseCn);
      if (baseEn) {
        const cleanEn = baseEn.replace(/\s+(I{1,3}|IV|V)$/, '').replace(/\s+Support$/i, '').trim();
        candidates.push(`${cleanEn} ${tier}`, `${baseEn} ${tier}`, cleanEn, baseEn);
      }
    }

    // Try stripping "Support" / adding " I"
    for (const c of [...candidates]) {
      const stripped = c.replace(/\s+Support$/i, '').trim();
      if (stripped !== c) candidates.push(stripped);
      if (!/\s+(I{1,3}|IV|V)$/.test(stripped)) {
        candidates.push(`${stripped} I`);
      }
    }

    // Validate against PoB2 Gems.lua
    for (const c of candidates) {
      const exact = pob2Gems.byName.get(c) || pob2Gems.byNameLower.get(c.toLowerCase());
      if (exact) return exact;
    }

    // Return best-effort EN name if CSV had it even without Gems.lua hit
    if (candidates.length > 0) {
      return {
        internalId: null,
        name: candidates[0],
        gameId: null,
        grantedEffectId: null,
        variantId: null,
        isSupport: Boolean(tierMatch)
      };
    }
    return null;
  }

  function translateSingleLine(rawLine) {
    if (!rawLine || typeof rawLine !== 'string') return null;
    const trimmed = rawLine.trim();
    if (!trimmed) return null;

    // Already pure ASCII English? Return as-is
    if (!/[\u4e00-\u9fff]/.test(trimmed)) {
      return { en: trimmed, matched: true };
    }

    // Special case 1: Amulet Anoint `配置 [DeliriumAnoint_Paragon|典范]`
    const anointKeyMatch = trimmed.match(/\[DeliriumAnoint_([^\]|]+)\|([^\]]+)\]/);
    if (anointKeyMatch) {
      const cnNotable = normalizeKey(anointKeyMatch[2]);
      const enNotable = notables.get(cnNotable) || anointKeyMatch[1].replace(/_/g, ' ');
      return { en: `Allocates ${enNotable}`, matched: true };
    }
    const plainAnoint = trimmed.match(/^配置\s+(.+)$/);
    if (plainAnoint) {
      const cnNotable = normalizeKey(stripPoe2Markup(plainAnoint[1]));
      const enNotable = notables.get(cnNotable);
      if (enNotable) return { en: `Allocates ${enNotable}`, matched: true };
    }

    // Special case 2: Shaman Bonded prefix `[ShamanOnlyMods|羁绊]： ...`
    const bondedMatch = trimmed.match(/^(?:\[ShamanOnlyMods\|羁绊\]|羁绊)\s*[:：]\s*(.+)$/);
    if (bondedMatch) {
      const inner = translateSingleLine(bondedMatch[1]);
      if (inner && inner.matched) {
        return { en: `Bonded: ${inner.en}`, matched: true };
      }
      return { en: null, matched: false };
    }

    // Special case 3: Crafted / forged flavour line "由奥杜尔之热情铸造" -> skip cleanly (handled via Rune/Idol)
    if (/^由.+铸造$/.test(stripPoe2Markup(trimmed).trim())) {
      return { en: null, matched: true, skippedFlavour: true };
    }

    const cnNorm = normalizeCnModForMatch(trimmed);

    // 1. Exact non-numeric match from stats.json
    if (exactMods.has(cnNorm)) {
      return { en: exactMods.get(cnNorm), matched: true };
    }

    // 2. Bucketed regex template match from stats.json (7,686 templates)
    const cjk = (cnNorm.match(/[\u4e00-\u9fff]/g) || []).join('');
    const bucketKey = cjk.slice(0, 2) || cnNorm.slice(0, 3).toLowerCase();
    const bucket = modBuckets.get(bucketKey);
    if (bucket) {
      for (const tpl of bucket) {
        const m = tpl.regex.exec(cnNorm);
        if (m) {
          return { en: applyEnTemplate(tpl.enTemplate, m.slice(1)), matched: true };
        }
      }
    }

    // 3. Curated PoE2 fallback rules
    for (const [rx, fn] of FALLBACK_MOD_RULES) {
      const m = rx.exec(cnNorm);
      if (m) {
        return { en: fn(...m), matched: true };
      }
    }

    return { en: null, matched: false, original: cnNorm };
  }

  function translateMod(rawModText) {
    const lines = String(rawModText || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const out = [];
    const untranslated = [];
    for (const line of lines) {
      const res = translateSingleLine(line);
      if (!res) continue;
      if (res.skippedFlavour) continue;
      if (res.matched && res.en) {
        out.push(res.en);
      } else {
        untranslated.push(res.original || stripPoe2Markup(line));
      }
    }
    return { lines: out, untranslated };
  }

  cachedBundle = {
    cacheKey,
    counts: {
      bases: bases.size,
      uniques: uniques.size,
      gems: gems.size,
      runes: runes.size,
      notables: notables.size,
      statTemplates: statTemplatesCount,
      exactMods: exactMods.size,
      pob2Gems: pob2Gems.byName.size
    },
    translateBase,
    translateUnique,
    translateRune,
    resolveGem,
    translateMod,
    ROMAN_TIERS
  };
  return cachedBundle;
}
