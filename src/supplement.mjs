// Character supplements: the facts the CN/WeGame API cannot return.
//
// Spectres, Animate Guardian gear, grafts/mercenaries and hand-written mods are
// real parts of a build, but the cloud API does not expose them. This side table
// is keyed by (game, characterName) and is merged into the PoB XML at export
// time, so a new snapshot never overwrites or contradicts it.
//
// Merge scope is deliberate:
//   * spectres      → <Spectre id=".."/>          (PoB Build.lua:1157)
//   * customMods    → <Input name="customMods"/>  (PoB ConfigTab.lua:928 legacy path)
//   * configInputs  → <Input name=".." number|string|boolean=".."/>
//   * Animate Guardian / grafts / mercenary are stored and returned, but not
//     written into the XML yet: AG needs a separate <ItemSet title="Animate
//     Guardian"> plus skillMinionItemSet on the gem, and writing that wrong
//     silently breaks the build. See storedOnly in the export result.
import fs from 'node:fs';
import path from 'node:path';
import { resolveSnapshot } from './data.mjs';

export const SUPPLEMENT_SCHEMA = 1;
const MAX_SPECTRES = 10;

function slug(text) {
  return String(text).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 80);
}

export function supplementsDir(cfg, game = 'poe1') {
  return path.join(cfg.cacheDir, 'supplements', game);
}

export function supplementFile(cfg, game, characterName) {
  return path.join(supplementsDir(cfg, game), slug(characterName) + '.json');
}

function emptyEntities() {
  return { spectres: [], animateGuardian: [], grafts: [], mercenary: null };
}

export function normalizeEntities(input = {}) {
  const spectres = Array.isArray(input.spectres)
    ? input.spectres
        .map((entry) => (typeof entry === 'string' ? { id: entry } : { id: entry?.id, name: entry?.name ?? null }))
        .filter((entry) => entry.id)
        .slice(0, MAX_SPECTRES)
    : [];
  const animateGuardian = Array.isArray(input.animateGuardian)
    ? input.animateGuardian
        .map((entry) => ({ slot: entry?.slot ?? null, itemText: entry?.itemText ?? null, name: entry?.name ?? null }))
        .filter((entry) => entry.slot || entry.itemText)
    : [];
  const grafts = Array.isArray(input.grafts) ? input.grafts : [];
  return { spectres, animateGuardian, grafts, mercenary: input.mercenary ?? null };
}

function normalizeConfigInputs(input = {}) {
  const out = {};
  for (const [key, value] of Object.entries(input || {})) {
    if (value === null || value === undefined) continue;
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
      out[key] = value;
    }
  }
  return out;
}

export function emptySupplement(game = 'poe1', characterName = null) {
  return {
    schema: SUPPLEMENT_SCHEMA,
    game,
    characterName,
    updatedAt: null,
    entities: emptyEntities(),
    customMods: '',
    configInputs: {}
  };
}

/** Character name of a snapshot (default: latest). */
export function characterNameForSnapshot(cfg, snapshot) {
  const snap = resolveSnapshot(cfg, snapshot, { locations: false });
  const character = (snap.summary && snap.summary.character) || {};
  return character.name || null;
}

export function loadSupplement(cfg, { game = 'poe1', characterName }) {
  if (!characterName) throw new Error('characterName is required');
  const file = supplementFile(cfg, game, characterName);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      ...emptySupplement(game, characterName),
      ...raw,
      game,
      characterName,
      entities: normalizeEntities(raw.entities),
      customMods: typeof raw.customMods === 'string' ? raw.customMods : '',
      configInputs: normalizeConfigInputs(raw.configInputs)
    };
  } catch {
    return emptySupplement(game, characterName);
  }
}

/**
 * Upsert. Only the provided sections change; the rest keeps its stored value.
 */
export function saveSupplement(cfg, { game = 'poe1', characterName, entities, customMods, configInputs }) {
  if (!characterName) throw new Error('characterName is required (or omit it and pass a snapshot)');
  const existing = loadSupplement(cfg, { game, characterName });
  const next = {
    schema: SUPPLEMENT_SCHEMA,
    game,
    characterName,
    updatedAt: new Date().toISOString(),
    entities: entities === undefined ? existing.entities : normalizeEntities(entities),
    customMods: customMods === undefined ? existing.customMods : String(customMods ?? ''),
    configInputs: configInputs === undefined ? existing.configInputs : normalizeConfigInputs(configInputs)
  };
  fs.mkdirSync(supplementsDir(cfg, game), { recursive: true });
  fs.writeFileSync(supplementFile(cfg, game, characterName), JSON.stringify(next, null, 2) + '\n');
  return next;
}

function escapeAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    // PoB reads customMods as a multi-line string from an attribute.
    .replace(/\r?\n/g, '&#10;');
}

function configInputLine(name, value, indent) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return `${indent}<Input name="${escapeAttr(name)}" number="${value}"/>`;
  }
  if (typeof value === 'boolean') {
    return `${indent}<Input name="${escapeAttr(name)}" boolean="${value ? 'true' : 'false'}"/>`;
  }
  return `${indent}<Input name="${escapeAttr(name)}" string="${escapeAttr(value)}"/>`;
}

/**
 * Merge a supplement into PoB XML text.
 *
 * @returns {{xml: string, applied: {spectres: number, customMods: boolean, configInputs: number}, skipped: string[]}}
 */
export function applySupplementToXml(xml, supplement) {
  let out = String(xml);
  const applied = { spectres: 0, customMods: false, configInputs: 0 };
  const skipped = [];

  // 1) Spectres: direct children of <PathOfBuilding>, must exist in PoB's minion data.
  const spectreIds = (supplement?.entities?.spectres || []).map((entry) => entry.id).filter(Boolean);
  if (spectreIds.length) {
    const existing = new Set([...out.matchAll(/<Spectre id="([^"]*)"/g)].map((match) => match[1]));
    const fresh = spectreIds.filter((id) => !existing.has(id));
    if (fresh.length) {
      const lines = fresh.map((id) => `\t<Spectre id="${escapeAttr(id)}"/>`).join('\n');
      if (/<PathOfBuilding>\r?\n/.test(out)) {
        out = out.replace(/<PathOfBuilding>\r?\n/, (match) => `${match}${lines}\n`);
        applied.spectres = fresh.length;
      } else {
        skipped.push('spectres: <PathOfBuilding> not found');
      }
    }
  }

  // 2) Config inputs (custom mods + explicit config values).
  const inputs = [];
  const names = [];
  const customMods = String(supplement?.customMods || '').trim();
  if (customMods) {
    inputs.push(configInputLine('customMods', customMods, ''));
    names.push('customMods');
    applied.customMods = true;
  }
  for (const [name, value] of Object.entries(supplement?.configInputs || {})) {
    inputs.push(configInputLine(name, value, ''));
    names.push(name);
    applied.configInputs += 1;
  }

  if (inputs.length) {
    // Re-merging must not duplicate an input: drop the ones we are setting.
    for (const name of names) {
      const pattern = new RegExp(`[ \\t]*<Input name="${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*/>\\r?\\n?`, 'g');
      out = out.replace(pattern, '');
    }
    const selfClosing = /([ \t]*)<ConfigSet([^>]*)\/>/;
    const expanded = /([ \t]*)<ConfigSet([^>]*)>([\s\S]*?)<\/ConfigSet>/;
    if (selfClosing.test(out)) {
      out = out.replace(selfClosing, (match, indent, attrs) => {
        const inner = indent + '\t';
        const body = inputs.map((line) => inner + line).join('\n');
        return `${indent}<ConfigSet${attrs}>\n${body}\n${indent}</ConfigSet>`;
      });
    } else if (expanded.test(out)) {
      out = out.replace(expanded, (match, indent, attrs, body) => {
        const inner = indent + '\t';
        const extra = inputs.map((line) => inner + line).join('\n');
        const trimmed = body.replace(/\s*$/, '');
        return `${indent}<ConfigSet${attrs}>${trimmed}\n${extra}\n${indent}</ConfigSet>`;
      });
    } else {
      skipped.push('config inputs: <ConfigSet> not found');
    }
  }

  return { xml: out, applied, skipped };
}

/**
 * Apply the stored supplement of a snapshot's character to an exported PoB file.
 *
 * @returns {{found: boolean, characterName: string|null, applied?: object, skipped?: string[], storedOnly?: object, reason?: string}}
 */
export function mergeIntoPobFile(cfg, { filePath, snapshot, game = 'poe1' }) {
  if (!filePath) return { found: false, characterName: null, reason: 'no export path' };
  const characterName = characterNameForSnapshot(cfg, snapshot);
  if (!characterName) return { found: false, characterName: null, reason: 'snapshot has no character name' };

  const supplement = loadSupplement(cfg, { game, characterName });
  if (!supplement.updatedAt) {
    return { found: false, characterName, reason: 'no supplement saved for this character' };
  }

  const xml = fs.readFileSync(filePath, 'utf8');
  const { xml: merged, applied, skipped } = applySupplementToXml(xml, supplement);
  const changed = applied.spectres > 0 || applied.customMods || applied.configInputs > 0;
  if (changed) fs.writeFileSync(filePath, merged);

  const entities = supplement.entities || {};
  const storedOnly = {
    animateGuardian: (entities.animateGuardian || []).length,
    grafts: (entities.grafts || []).length,
    mercenary: entities.mercenary ? 1 : 0,
    reason: 'not written into the XML yet (AG needs its own <ItemSet> + skillMinionItemSet)'
  };

  return {
    found: true,
    characterName,
    filePath,
    applied,
    skipped: skipped.length ? skipped : undefined,
    storedOnly
  };
}
