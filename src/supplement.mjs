// Character supplements: the facts the CN/WeGame API cannot return.
//
// Spectres, Animate Guardian gear, grafts/mercenaries and hand-written mods are
// real parts of a build, but the cloud API does not expose them. This side table
// is keyed by (game, characterName) and is merged into the PoB XML at export
// time, so a new snapshot never overwrites or contradicts it.
//
// Merge scope is deliberate:
//   * spectres      -> <Spectre id=".."/> direct child of <Build>
//                       (PoB Modules/Build.lua buildMode:Load receives <Build>)
//   * customMods    -> <CustomModifierBlock enabled="true" title="Supplements">
//                       inside <ConfigSet>, body text with real newlines
//                       (PoB Classes/ConfigTab.lua; xml.lua cannot decode &#10;)
//   * configInputs  -> <Input name=".." number|string|boolean=".."/> inside <ConfigSet>
//   * Animate Guardian -> its own <ItemSet title="Animate Guardian"> plus
//     skillMinionItemSet on the Animate Guardian gem (same shape PoB's own
//     import creates, see Classes/ImportTab.lua GetOrCreateGuardianItemSet /
//     AssignGuardianItemSet). Verified against PoB 2.69: the gear changes the
//     calculated Minion.CombinedDPS by ~26% for a build whose AG carries
//     Crown of the Tyrant / Dying Breath.
//   * grafts / mercenary are stored and returned only: PoB has no equivalent.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { resolveSnapshot } from './data.mjs';
import { dataDir, readSummary, snapshotRawDir } from './paths.mjs';

export const SUPPLEMENT_SCHEMA = 1;
const MAX_SPECTRES = 10;
const AG_ITEM_SET_TITLE = 'Animate Guardian';

function slug(text) {
  return String(text).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 80);
}

export function supplementsDir(cfg, game = 'poe1') {
  return path.join(cfg.cacheDir, 'supplements', game);
}

export function supplementFile(cfg, game, characterName) {
  return path.join(supplementsDir(cfg, game), slug(characterName) + '.json');
}

// --- Revision log -----------------------------------------------------------
// The side table itself is a single live file per character (it is current state,
// not history). Manual facts still change between fetches (guardian gear swapped,
// spectres retuned), and the cloud payload cannot reconstruct them afterwards, so
// every save appends a revision line. This is what makes "when did the manual
// data change" answerable and keeps each snapshot's export reproducible.
export function supplementHistoryFile(cfg) {
  return path.join(dataDir(cfg), 'history', 'supplement.jsonl');
}

function supplementHash(supplement) {
  const { updatedAt, ...rest } = supplement || {};
  return crypto.createHash('sha256').update(JSON.stringify(rest)).digest('hex');
}

function readRevisionRows(cfg) {
  const file = supplementHistoryFile(cfg);
  if (!fs.existsSync(file)) return [];
  const rows = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object') rows.push(row);
    } catch {
      // ignore a torn tail line
    }
  }
  return rows;
}

/** Append a revision line unless it is byte-identical to the previous one. */
export function appendSupplementRevision(cfg, supplement) {
  const hash = supplementHash(supplement);
  try {
    const rows = readRevisionRows(cfg);
    const last = rows.length > 0 ? rows[rows.length - 1] : null;
    if (last && last.hash === hash) return { hash, appended: false, revisions: rows.length };
    const file = supplementHistoryFile(cfg);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const payload = { ...supplement, hash };
    fs.appendFileSync(file, JSON.stringify(payload) + '\n', 'utf8');
    return { hash, appended: true, revisions: rows.length + 1 };
  } catch (error) {
    return { hash, appended: false, error: error.message };
  }
}

export function readSupplementRevisions(cfg, { characterName, limit = 20 } = {}) {
  const wanted = characterName ? slug(characterName) : null;
  const rows = readRevisionRows(cfg).filter(
    (row) => !wanted || slug(row.characterName || '') === wanted
  );
  const capped = Math.max(1, Math.min(500, Number(limit) || 20));
  return rows.slice(-capped).reverse();
}

/**
 * Copy the current side table into a snapshot's raw dir so that snapshot is
 * self-contained: re-exporting it later uses the facts that were current when it
 * was captured, not today's.
 */
export function archiveSupplementForSnapshot(cfg, snapshotId, { game = 'poe1' } = {}) {
  try {
    const summary = readSummary(cfg, snapshotId);
    const characterName = summary && summary.character ? summary.character.name : null;
    if (!characterName) return { ok: false, error: 'character name unknown for ' + snapshotId };
    const file = supplementFile(cfg, game, characterName);
    if (!fs.existsSync(file)) return { ok: true, written: false, reason: 'no supplement stored' };
    const rawDir = snapshotRawDir(cfg, snapshotId);
    if (!fs.existsSync(rawDir)) {
      return { ok: false, error: 'raw dir missing (snapshot compressed?)' };
    }
    const supplement = JSON.parse(fs.readFileSync(file, 'utf8'));
    const hash = supplementHash(supplement);
    const target = path.join(rawDir, 'supplement.json');
    fs.writeFileSync(target, JSON.stringify({ ...supplement, hash }, null, 2) + '\n', 'utf8');
    return { ok: true, written: true, path: target, hash };
  } catch (error) {
    return { ok: false, error: error.message };
  }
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
  const weaponSetNotes =
    typeof input.weaponSetNotes === 'string' && input.weaponSetNotes.trim()
      ? input.weaponSetNotes.trim()
      : null;
  const spiritNotes =
    typeof input.spiritNotes === 'string' && input.spiritNotes.trim()
      ? input.spiritNotes.trim()
      : null;
  return {
    spectres,
    animateGuardian,
    grafts,
    mercenary: input.mercenary ?? null,
    ...(weaponSetNotes ? { weaponSetNotes } : {}),
    ...(spiritNotes ? { spiritNotes } : {})
  };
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
    configInputs: {},
    /** Extra node ids to allocate in <Spec nodes>: cluster-jewel passives whose
     *  dynamic PoB ids the pipeline cannot derive (see applyExtraTreeNodesToXml). */
    extraTreeNodes: []
  };
}

function normalizeExtraTreeNodes(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  for (const raw of input) {
    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0) continue;
    seen.add(id);
  }
  return [...seen].sort((a, b) => a - b);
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
      configInputs: normalizeConfigInputs(raw.configInputs),
      extraTreeNodes: normalizeExtraTreeNodes(raw.extraTreeNodes)
    };
  } catch {
    return emptySupplement(game, characterName);
  }
}

/**
 * Upsert. Only the provided sections change; the rest keeps its stored value.
 */
export function saveSupplement(cfg, { game = 'poe1', characterName, entities, customMods, configInputs, extraTreeNodes }) {
  if (!characterName) throw new Error('characterName is required (or omit it and pass a snapshot)');
  const existing = loadSupplement(cfg, { game, characterName });
  const next = {
    schema: SUPPLEMENT_SCHEMA,
    game,
    characterName,
    updatedAt: new Date().toISOString(),
    entities: entities === undefined ? existing.entities : normalizeEntities(entities),
    customMods: customMods === undefined ? existing.customMods : String(customMods ?? ''),
    configInputs: configInputs === undefined ? existing.configInputs : normalizeConfigInputs(configInputs),
    extraTreeNodes:
      extraTreeNodes === undefined ? existing.extraTreeNodes : normalizeExtraTreeNodes(extraTreeNodes)
  };
  fs.mkdirSync(supplementsDir(cfg, game), { recursive: true });
  fs.writeFileSync(supplementFile(cfg, game, characterName), JSON.stringify(next, null, 2) + '\n');
  appendSupplementRevision(cfg, next);
  return next;
}

function escapeAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Element content: PoB's runtime/lua/xml.lua only decodes lt/gt/amp/apos/quot
// and turns any other &entity; into an empty string. Never body-encode newlines
// as &#10;: write real newlines and only escape the five XML characters.
function escapeContent(value) {
  return String(value)
    .replace(/\r\n?/g, '\n')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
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

// Insert child lines under the first <Build> element. PoB's Build:Load(xml)
// (Modules/Build.lua:1144/1157) receives the <Build> element itself, so
// <Spectre> must be a child of <Build>, not of <PathOfBuilding>.
function insertBuildChildren(xml, childLines) {
  const open = /([ \t]*)<Build\b([^>]*?)(\/?)>/.exec(xml);
  if (!open) return { xml, skipped: 'spectres: <Build> not found' };
  const indent = open[1] || '';
  const inner = indent + '\t';
  const body = childLines.map((line) => inner + line).join('\n');
  if (open[3] === '/') {
    const replacement = indent + '<Build' + open[2] + '>\n' + body + '\n' + indent + '</Build>';
    return { xml: xml.slice(0, open.index) + replacement + xml.slice(open.index + open[0].length) };
  }
  const afterOpen = open.index + open[0].length;
  const closeMatch = /([ \t]*)<\/Build>/.exec(xml.slice(afterOpen));
  if (!closeMatch) return { xml, skipped: 'spectres: </Build> missing' };
  const closeIndex = afterOpen + closeMatch.index;
  return { xml: xml.slice(0, closeIndex) + body + '\n' + xml.slice(closeIndex) };
}

// Insert child lines into the first <ConfigSet>. PoB's ConfigTab:Load reads
// <CustomModifierBlock> children of a <ConfigSet>, with the block text as the
// element body (ConfigTab.lua:890-937). The legacy <Input name="customMods">
// attribute is still migrated by PoB but only if every newline survived; ours
// never do because PoB cannot decode &#10;.
function insertConfigSetChildren(xml, childLines) {
  const open = /([ \t]*)<ConfigSet\b([^>]*?)(\/?)>/.exec(xml);
  if (!open) return { xml, skipped: 'config inputs: <ConfigSet> not found' };
  const indent = open[1] || '';
  const inner = indent + '\t';
  const body = childLines.map((line) => inner + line).join('\n');
  if (open[3] === '/') {
    const replacement = indent + '<ConfigSet' + open[2] + '>\n' + body + '\n' + indent + '</ConfigSet>';
    return { xml: xml.slice(0, open.index) + replacement + xml.slice(open.index + open[0].length) };
  }
  const afterOpen = open.index + open[0].length;
  const closeMatch = /([ \t]*)<\/ConfigSet>/.exec(xml.slice(afterOpen));
  if (!closeMatch) return { xml, skipped: 'config inputs: </ConfigSet> missing' };
  const closeIndex = afterOpen + closeMatch.index;
  return { xml: xml.slice(0, closeIndex) + body + '\n' + xml.slice(closeIndex) };
}

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Allocate extra tree nodes.
 *
 * Cluster-jewel passives live at dynamic ids (`65536 + PoB's per-instance hash`)
 * that the CN character API cannot express, and PoB only derives them from data
 * the export pipeline does not carry. The side table therefore stores the exact
 * ids PoB wrote for this build (open the build in PoB, allocate the cluster
 * passives, save, diff `<Spec nodes>`), and this merge puts them back on export.
 *
 * Stale ids are harmless in isolation (PoB ignores unknown nodes) but they do
 * pin the build to the cluster layout that was current when the ids were taken:
 * clearing `extraTreeNodes` in the supplement is how you reset that.
 */
function applyExtraTreeNodesToXml(xml, ids) {
  if (!ids.length) return { xml, added: 0 };
  let added = 0;
  const patched = xml.replace(
    /(<Spec\b[^>]*?\bnodes=")([^"]*)(")/g,
    (match, head, list, tail) => {
      const current = new Set(list.split(',').filter(Boolean).map(Number));
      const before = current.size;
      for (const id of ids) current.add(id);
      if (current.size === before) return match;
      added = Math.max(added, current.size - before);
      return `${head}${[...current].sort((a, b) => a - b).join(',')}${tail}`;
    }
  );
  return { xml: patched, added };
}

/**
 * Remove a previously written Animate Guardian block so re-merging stays
 * idempotent: its <ItemSet>, the <Item> entries that set referenced, and the
 * skillMinionItemSet links on the gem.
 */
function stripAnimateGuardian(xml) {
  let out = xml;
  const referenced = new Set();
  out = out.replace(
    /[ \t]*<ItemSet\b[^>]*\btitle="Animate Guardian"[^>]*>([\s\S]*?)<\/ItemSet>\r?\n?/g,
    (_match, body) => {
      for (const slot of String(body).matchAll(/itemId="(\d+)"/g)) {
        if (slot[1] !== '0') referenced.add(slot[1]);
      }
      return '';
    }
  );
  for (const id of referenced) {
    out = out.replace(
      new RegExp('[ \\t]*<Item\\b[^>]*\\bid="' + id + '"[^>]*>[\\s\\S]*?</Item>\\r?\\n?', 'g'),
      ''
    );
  }
  out = out.replace(/(<Gem\b[^>]*nameSpec="Animate Guardian"[^>]*?)\s+skillMinionItemSet="\d+"/g, '$1');
  out = out.replace(
    /(<Gem\b[^>]*nameSpec="Animate Guardian"[^>]*?)\s+skillMinionItemSetCalcs="\d+"/g,
    '$1'
  );
  return out;
}

/**
 * Write Animate Guardian gear as a second <ItemSet> and link it from the
 * Animate Guardian gem.
 *
 * Shape (verified against PoB v2.69 sources):
 *   - ItemSet serialization: Classes/ItemsTab.lua (`<ItemSet id title
 *     useSecondWeaponSet>` with `<Slot name itemId itemPbURL>` children).
 *   - Gem linkage: Classes/SkillsTab.lua reads `skillMinionItemSet` and
 *     `skillMinionItemSetCalcs` off the <Gem> element; the in-game import
 *     (`Classes/ImportTab.lua` AssignGuardianItemSet) sets both.
 * A wrong id or slot name is silently ignored by PoB, so this only writes when
 * it finds the expected anchors and reports what it did.
 */
function applyAnimateGuardianToXml(xml, supplement) {
  let out = stripAnimateGuardian(xml);
  const entries = (supplement?.entities?.animateGuardian || []).filter((entry) => entry?.itemText);
  const applied = { items: 0, itemSet: null };
  if (!entries.length) return { xml: out, applied };

  const openMatch = /\n([ \t]*)<ItemSet\b/.exec(out);
  const closeItems = out.lastIndexOf('</Items>');
  if (!openMatch || closeItems < 0) {
    return { xml: out, applied, skipped: 'animate guardian: <Items>/<ItemSet> not found' };
  }
  // Indent from the existing ItemSet line so re-merging is byte-identical.
  const itemIndent = openMatch[1];
  const setIndent = itemIndent.slice(0, -1) || '\t';

  const takenItemIds = [...out.matchAll(/<Item id="(\d+)"/g)].map((match) => Number(match[1]));
  const takenSetIds = [...out.matchAll(/<ItemSet id="(\d+)"/g)].map((match) => Number(match[1]));
  let nextItemId = Math.max(0, ...takenItemIds) + 1;
  const itemSetId = Math.max(0, ...takenSetIds) + 1;

  const itemBlocks = [];
  const slotLines = [];
  for (const entry of entries) {
    const id = nextItemId++;
    const body = String(entry.itemText).replace(/\r\n?/g, '\n').replace(/\s+$/, '');
    itemBlocks.push(`${itemIndent}<Item id="${id}">\n${body}\n${itemIndent}</Item>\n`);
    if (entry.slot) {
      slotLines.push(`${itemIndent}\t<Slot name="${escapeAttr(entry.slot)}" itemId="${id}" itemPbURL=""/>`);
    }
  }
  if (!itemBlocks.length) return { xml: out, applied };

  const insertAt = openMatch.index + 1;
  out = out.slice(0, insertAt) + itemBlocks.join('') + out.slice(insertAt);

  const closeIdx = out.lastIndexOf('</Items>');
  const setXml =
    `${setIndent}<ItemSet id="${itemSetId}" title="${AG_ITEM_SET_TITLE}" useSecondWeaponSet="false">\n` +
    slotLines.join('\n') +
    `\n${setIndent}</ItemSet>\n`;
  out = out.slice(0, closeIdx) + setXml + setIndent + out.slice(closeIdx);

  const gemRe = /<Gem\b([^>]*nameSpec="Animate Guardian"[^>]*?)\/>/;
  if (!gemRe.test(out)) {
    return { xml: out, applied: { items: itemBlocks.length, itemSet: itemSetId }, skipped: 'animate guardian: gem not found' };
  }
  out = out.replace(
    gemRe,
    (_match, attrs) => `<Gem${attrs} skillMinionItemSet="${itemSetId}" skillMinionItemSetCalcs="${itemSetId}"/>`
  );

  return { xml: out, applied: { items: itemBlocks.length, itemSet: itemSetId } };
}

/**
 * Merge a supplement into PoB XML text.
 *
 * PoB v2.69.0 parser constraints (verified against the shipped sources):
 *   * runtime/lua/xml.lua decodes only lt/gt/amp/apos/quot and maps any other
 *     entity to "" -- so `&#10;` silently becomes an empty string. Custom mod
 *     text must be a <CustomModifierBlock> body with real newlines.
 *   * Modules/Build.lua buildMode:Load(xml) is called with <Build>, so Spectre
 *     entries must live inside <Build>...</Build>.
 *
 * @returns {{xml: string, applied: {spectres: number, spectresTotal: number, customMods: boolean, configInputs: number}, skipped: string[]}}
 */
export function applySupplementToXml(xml, supplement) {
  let out = String(xml);
  const applied = {
    spectres: 0,
    spectresTotal: 0,
    customMods: false,
    configInputs: 0,
    animateGuardian: { items: 0, itemSet: null },
    extraTreeNodes: 0
  };
  const skipped = [];

  // 1) Spectres: direct children of <Build>, must exist in PoB's minion data.
  //    The supplement is the source of truth for this character, so the list in
  //    the XML is rebuilt instead of merged (this also repairs XML written by
  //    older supplements that put <Spectre> under <PathOfBuilding>).
  const spectreIds = (supplement?.entities?.spectres || []).map((entry) => entry.id).filter(Boolean).slice(0, MAX_SPECTRES);
  const existingIds = [];
  for (const match of out.matchAll(/<Spectre\b[^>]*>/g)) {
    const idMatch = /\bid="([^"]*)"/.exec(match[0]);
    if (idMatch && idMatch[1]) existingIds.push(idMatch[1]);
  }
  if (spectreIds.length || existingIds.length) {
    out = out.replace(/[ \t]*<Spectre\b[^>]*\/>\r?\n?/g, '');
    if (spectreIds.length) {
      const placed = insertBuildChildren(out, spectreIds.map((id) => `<Spectre id="${escapeAttr(id)}"/>`));
      out = placed.xml;
      if (placed.skipped) skipped.push(placed.skipped);
      else {
        applied.spectres = spectreIds.length;
        applied.spectresTotal = spectreIds.length;
      }
    }
  }

  // 2) Config values: custom mods use <CustomModifierBlock> (not legacy Input),
  //    explicit config values stay as typed <Input> elements.
  const customMods = String(supplement?.customMods == null ? '' : supplement.customMods).replace(/\r\n?/g, '\n').trim();
  const configInputs = supplement?.configInputs || {};
  const blockLines = [];
  if (customMods) blockLines.push('<CustomModifierBlock enabled="true" title="Supplements">' + escapeContent(customMods) + '</CustomModifierBlock>');
  for (const [name, value] of Object.entries(configInputs)) {
    if (name === 'customMods') continue;
    blockLines.push(configInputLine(name, value, ''));
  }

  if (blockLines.length || customMods === '' || Object.keys(configInputs).length) {
    const configOpen = /([ \t]*)<ConfigSet\b[^>]*>/.test(out) || /([ \t]*)<ConfigSet\b[^>]*\/>/.test(out);
    if (!configOpen) {
      if (blockLines.length) skipped.push('config inputs: <ConfigSet> not found');
    } else {
      // Remove the block/inputs we are about to regenerate so re-merging is idempotent.
      out = out.replace(/[ \t]*<CustomModifierBlock\b[^>]*\btitle="Supplements"[^>]*>[\s\S]*?<\/CustomModifierBlock>\r?\n?/g, '');
      out = out.replace(/[ \t]*<Input name="customMods"[^>]*\/>\r?\n?/g, '');
      for (const name of Object.keys(configInputs)) {
        if (name === 'customMods') continue;
        out = out.replace(new RegExp('[ \\t]*<Input name="' + escapeRegex(name) + '"[^>]*\\/>\\r?\\n?', 'g'), '');
      }
      if (blockLines.length) {
        const placed = insertConfigSetChildren(out, blockLines);
        out = placed.xml;
        if (placed.skipped) skipped.push(placed.skipped);
        else {
          applied.customMods = Boolean(customMods);
          applied.configInputs = blockLines.length - (customMods ? 1 : 0);
        }
      }
    }
  }

  // 3) Animate Guardian: its own <ItemSet> plus a skillMinionItemSet link on
  //    the gem, so PoB actually calculates with the guardian's gear.
  const guardian = applyAnimateGuardianToXml(out, supplement);
  out = guardian.xml;
  applied.animateGuardian = guardian.applied;
  if (guardian.skipped) skipped.push(guardian.skipped);

  // 4) Extra tree nodes (cluster-jewel passives with PoB-assigned dynamic ids).
  const extra = applyExtraTreeNodesToXml(out, normalizeExtraTreeNodes(supplement?.extraTreeNodes));
  out = extra.xml;
  applied.extraTreeNodes = extra.added;

  return { xml: out, applied, skipped };
}

/**
 * Apply the stored supplement of a snapshot's character to an exported PoB file.
 *
 * @returns {{found: boolean, characterName: string|null, applied?: object, skipped?: string[], storedOnly?: object, reason?: string}}
 */
export function mergeIntoPobFile(cfg, { filePath, snapshot, game = 'poe1', characterName: explicitCharName = null }) {
  if (!filePath) return { found: false, characterName: null, reason: 'no export path' };
  const characterName = explicitCharName || (game === 'poe1' ? characterNameForSnapshot(cfg, snapshot) : null);
  if (!characterName) return { found: false, characterName: null, reason: 'snapshot has no character name' };

  const supplement = loadSupplement(cfg, { game, characterName });
  if (!supplement.updatedAt) {
    return { found: false, characterName, reason: 'no supplement saved for this character' };
  }

  const xml = fs.readFileSync(filePath, 'utf8');
  const { xml: merged, applied, skipped } = applySupplementToXml(xml, supplement);
  const changed = merged !== xml;
  if (changed) fs.writeFileSync(filePath, merged);

  const entities = supplement.entities || {};
  const storedOnly = {
    grafts: (entities.grafts || []).length,
    mercenary: entities.mercenary ? 1 : 0,
    reason:
      'grafts/mercenary have no PoB representation; Animate Guardian gear is written as its own <ItemSet> + skillMinionItemSet'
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
