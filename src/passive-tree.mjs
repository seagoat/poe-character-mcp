// Passive tree geometry for the panel: node positions + adjacency, for both games.
//
// The DSH panel already receives tree-scan recommendations (node id, nameCn, path,
// deltas) from pob-calc-mcp, but there was no way to *see* where those nodes are.
// This module turns the locally installed PoB tree data into a compact node/edge map
// (world coordinates, ~3.5k nodes for PoE1 / ~4.9k for PoE2), so the UI can draw an
// SVG tree and highlight the recommended nodes.
//
// Positions follow PoB exactly (Classes/PassiveTree.lua):
//   angle  = orbitAnglesByOrbit[orbit][orbitIndex]
//   radius = orbitRadii[orbit]
//   x = group.x + sin(angle) * radius
//   y = group.y - cos(angle) * radius
// Conventions differ per game:
//   - PoE1: tree.lua carries `constants.skillsPerOrbit` / `orbitRadii`; node.group is
//     the same id the groups table uses.
//   - PoE2: tree.json groups are keyed 0-based while node.group is 1-based, and the
//     GGG export has no orbit constants — they are derived the way PoB's own
//     passivetree_ggg exporter does it (max orbitIndex per orbit, rounded up to a
//     multiple of 12 except the centre orbit).
import fs from 'node:fs';
import path from 'node:path';
import { loadTree, treeVersion, treeSourcePath } from './tree.mjs';

export const PASSIVE_TREE_MAP_FORMAT = 1;

// PoB2's baseTree constants (PathOfBuilding-PoE2/src/Export/Scripts/passivetree_ggg.lua).
const POE2_ORBIT_RADII = [0, 82, 162, 335, 493, 662, 846, 251, 1080, 1322];

const mapCache = new Map();
let cachedTreeVersion = new Map();

function anglesFor(count) {
  let degrees;
  if (count === 16) {
    degrees = [0, 30, 45, 60, 90, 120, 135, 150, 180, 210, 225, 240, 270, 300, 315, 330];
  } else if (count === 40) {
    degrees = [
      0, 10, 20, 30, 40, 45, 50, 60, 70, 80, 90, 100, 110, 120, 130, 135, 140, 150,
      160, 170, 180, 190, 200, 210, 220, 225, 230, 240, 250, 260, 270, 280, 290, 300,
      310, 315, 320, 330, 340, 350
    ];
  } else {
    degrees = [];
    for (let i = 0; i <= count; i++) degrees.push((360 * i) / count);
  }
  return degrees.map((value) => (value * Math.PI) / 180);
}

function anglesByOrbit(skillsPerOrbit) {
  const angles = [];
  for (const count of skillsPerOrbit) angles.push(anglesFor(count || 1));
  return angles;
}

function positionFor(group, orbit, orbitIndex, angles, radii) {
  const angleTable = angles[orbit];
  const angle = angleTable ? angleTable[orbitIndex] ?? 0 : 0;
  const radius = radii[orbit] ?? 0;
  return { x: group.x + Math.sin(angle) * radius, y: group.y - Math.cos(angle) * radius };
}

function readNumberArrayFromLua(text, key) {
  const match = text.match(new RegExp('\\["' + key + '"\\]\\s*=\\s*\\{([^}]*)\\}'));
  if (!match) return null;
  const values = match[1]
    .split(',')
    .map((chunk) => Number(chunk.trim().replace(/"/g, '')))
    .filter((value) => Number.isFinite(value));
  return values.length ? values : null;
}

function finishMap(game, version, nodes, edges, bounds) {
  return {
    format: PASSIVE_TREE_MAP_FORMAT,
    game,
    treeVersion: version,
    nodes,
    edges,
    bounds
  };
}

function computeBounds(nodes) {
  if (!nodes.length) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    if (node.x < minX) minX = node.x;
    if (node.x > maxX) maxX = node.x;
    if (node.y < minY) minY = node.y;
    if (node.y > maxY) maxY = node.y;
  }
  return { minX, minY, maxX, maxY };
}

function buildPoe1(cfg) {
  const payload = loadTree(cfg);
  const version = payload.version || treeVersion(cfg);
  const source = treeSourcePath(cfg);
  let text = '';
  try {
    text = fs.readFileSync(source, 'utf8');
  } catch {
    text = '';
  }
  const skillsPerOrbit = readNumberArrayFromLua(text, 'skillsPerOrbit') || [1, 6, 16, 16, 40, 72, 72];
  const orbitRadii = readNumberArrayFromLua(text, 'orbitRadii') || [0, 82, 162, 335, 493, 662, 846];
  const angles = anglesByOrbit(skillsPerOrbit);
  const nodes = [];
  const positionById = new Map();
  for (const node of payload.nodes.values()) {
    const group = payload.groups.get(node.group) ?? payload.groups.get(String(node.group));
    if (!group || node.orbit == null || node.orbitIndex == null) continue;
    if (typeof group.x !== 'number' || typeof group.y !== 'number') continue;
    const position = positionFor(group, node.orbit, node.orbitIndex, angles, orbitRadii);
    const kind = node.isKeystone ? 'keystone' : node.isNotable ? 'notable' : node.isJewelSocket ? 'jewel' : node.isMastery ? 'mastery' : 'normal';
    nodes.push({
      id: node.id,
      x: Math.round(position.x * 10) / 10,
      y: Math.round(position.y * 10) / 10,
      name: node.name || '',
      kind,
      ascendancy: node.ascendancyName || null
    });
    positionById.set(node.id, true);
  }
  const edgeSet = new Set();
  const edges = [];
  for (const node of payload.nodes.values()) {
    if (!positionById.has(node.id)) continue;
    for (const other of node.connections || []) {
      if (!positionById.has(other) || other === node.id) continue;
      const key = node.id < other ? node.id + ':' + other : other + ':' + node.id;
      if (edgeSet.has(key)) continue;
      edgeSet.add(key);
      edges.push([Math.min(node.id, other), Math.max(node.id, other)]);
    }
  }
  return finishMap('poe1', version, nodes, edges, computeBounds(nodes));
}

function buildPoe2(cfg) {
  const dir = cfg && cfg.poe2 && cfg.poe2.treeDataDir ? String(cfg.poe2.treeDataDir) : '';
  const file = dir ? path.join(dir, 'tree.json') : '';
  const data = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  if (!data) throw new Error('PoE2 tree.json not found (configure poe2.treeDataDir)');
  const version = path.basename(dir);
  const groups = data.groups || {};
  // GGG exports groups 0-based while node.group is 1-based.
  const groupFor = (nodeGroup) => groups[String(Number(nodeGroup) - 1)] || null;

  const maxIndexPerOrbit = new Map();
  for (const node of Object.values(data.nodes || {})) {
    const orbit = Number(node.orbit) || 0;
    const index = Number(node.orbitIndex) || 0;
    maxIndexPerOrbit.set(orbit, Math.max(maxIndexPerOrbit.get(orbit) ?? 0, index));
  }
  const skillsPerOrbit = [];
  for (let orbit = 0; orbit <= 9; orbit++) {
    const maxIndex = maxIndexPerOrbit.get(orbit);
    if (maxIndex == null) {
      skillsPerOrbit[orbit] = 1;
      continue;
    }
    skillsPerOrbit[orbit] = orbit === 0 ? Math.max(maxIndex, 1) : Math.ceil(maxIndex / 12) * 12;
  }
  const angles = anglesByOrbit(skillsPerOrbit);

  const nodes = [];
  const positionById = new Map();
  for (const [idText, node] of Object.entries(data.nodes || {})) {
    const id = Number(idText);
    const group = groupFor(node.group);
    if (!group || typeof group.x !== 'number' || typeof group.y !== 'number') continue;
    const position = positionFor(group, Number(node.orbit) || 0, Number(node.orbitIndex) || 0, angles, POE2_ORBIT_RADII);
    const isNotable = /Notable/i.test(String(node.icon || '')) || /Notable/i.test(String((node.nodeOverlay && node.nodeOverlay.alloc) || ''));
    const kind = node.ascendancyName ? 'ascendancy' : node.isKeystone ? 'keystone' : isNotable ? 'notable' : node.isJewelSocket ? 'jewel' : 'normal';
    nodes.push({
      id,
      x: Math.round(position.x * 10) / 10,
      y: Math.round(position.y * 10) / 10,
      name: node.name || '',
      kind,
      ascendancy: node.ascendancyName || null
    });
    positionById.set(id, true);
  }
  const edges = [];
  const edgeSet = new Set();
  for (const [idText, node] of Object.entries(data.nodes || {})) {
    const id = Number(idText);
    if (!positionById.has(id)) continue;
    for (const connection of node.connections || []) {
      const other = Number(connection && connection.id);
      if (!Number.isFinite(other) || !positionById.has(other) || other === id) continue;
      const key = Math.min(id, other) + ':' + Math.max(id, other);
      if (edgeSet.has(key)) continue;
      edgeSet.add(key);
      edges.push([Math.min(id, other), Math.max(id, other)]);
    }
  }
  return finishMap('poe2', version, nodes, edges, computeBounds(nodes));
}

/** Cached per tree version: the geometry only changes when PoB's tree data changes. */
export function buildPassiveTreeMap(cfg, game) {
  const normalizedGame = game === 'poe2' ? 'poe2' : 'poe1';
  const version =
    normalizedGame === 'poe1'
      ? treeVersion(cfg)
      : cfg && cfg.poe2 && cfg.poe2.treeDataDir
        ? path.basename(String(cfg.poe2.treeDataDir))
        : 'unknown';
  const key = normalizedGame + ':' + version;
  const cached = mapCache.get(key);
  if (cached && cachedTreeVersion.get(normalizedGame) === version) return cached;
  const map = normalizedGame === 'poe1' ? buildPoe1(cfg) : buildPoe2(cfg);
  mapCache.set(key, map);
  cachedTreeVersion.set(normalizedGame, version);
  return map;
}
