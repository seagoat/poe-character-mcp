// PoE2 character map builder for the HTML viewer.
//
// Turns one normalized WeGame snapshot (see src/poe2/store.mjs and
// src/poe2/normalize.mjs) plus the PoB-PoE2 tree data into a plain JSON view
// model that a self-contained HTML page (src/html/character-view.mjs) can
// render:
//
//   buildPoe2Map(cfg, { snapshot }) -> {
//     ok, snapshotId, generatedAt, account,
//     character { name, level, className, league, lastLoginTime, ... },
//     counts { equipment, skills, jewels, talentNodes, weaponSet1, weaponSet2,
//              ascendancyNodes, ... },
//     equipment [ { slot, slotLabel, itemKey, name, typeLine, rarity, icon,
//                   ilvl, corrupted, links, socketCount, sockets,
//                   socketedItems [{ name, typeLine, rarity, icon }],
//                   grantedSkills, modsText } ],
//     skills [ { itemKey, name, typeLine, support, level, gemSockets,
//                gemTabs [{ name, pages [{ skillName, stats }] }],
//                statsText, supports [{ name, typeLine, icon }], icon } ],
//     jewels [ { socketId, socketIndex, socketName, name, typeLine, baseType,
//                rarity, ilvl, modsText, jewelType, radius, icon, nodeId } ],
//     talents { available, version, nodes [...], weaponSet1 [...],
//               weaponSet2 [...], ascendancy { byAscendancy, classes,
//               count }, treeSvg },
//     talentGraph { available, frame, viewBox, width, height, counts,
//                   nodes, edges },
//     profile, warnings
//   }
//
// Data sources (all read-only):
//   - normalized/summary.json + normalized/items.json via readPoe2Snapshot()
//   - raw/GetEquipments.json and raw/GetSkills.json for the icon URLs and the
//     gems/runes socketed into an item (the normalized summary keeps only the
//     counts; icons and socketed names are display-only additions).
//   - <cfg.poe2.treeDataDir>/tree.json for the passive-tree geometry. Only the
//     fields the SVG preview needs are projected (groups x/y, orbit constants,
//     node positions + connections); the full 4914-node tree is not embedded.
//
// The SVG preview is deliberately simplified: it draws the allocated nodes
// (main tree + weapon set 1/2 + tree jewel sockets) and their immediate
// unallocated neighbours, not the whole passive tree. Missing tree data never
// throws: buildPoe2Map returns an empty graph plus a warning instead.
import fs from 'node:fs';

import { poe2RawDir, readPoe2Snapshot } from './store.mjs';
import { resolveTalents, treeSourcePath } from './talent.mjs';

// PoE2 inventory ids -> Chinese slot labels. Flasks share one id in the API
// (five flask slots on the character sheet), so they all read "药剂".
export const SLOT_LABELS = {
  Weapon: '\u6b66\u5668 1',
  Weapon2: '\u6b66\u5668 2',
  Helm: '\u5934\u76d4',
  BodyArmour: '\u80f8\u7532',
  Gloves: '\u624b\u5957',
  Boots: '\u978b\u5b50',
  Belt: '\u8170\u5e26',
  Amulet: '\u9879\u94fe',
  Ring: '\u6212\u6307 1',
  Ring2: '\u6212\u6307 2',
  Flask: '\u836f\u5242',
  Offhand: '\u526f\u624b'
};

const SLOT_ORDER = ['Weapon', 'Weapon2', 'Helm', 'BodyArmour', 'Gloves', 'Boots', 'Belt', 'Amulet', 'Ring', 'Ring2', 'Offhand', 'Flask'];

const FLASK_LABEL = '\u836f\u5242';

// Node footprint inside the SVG (tree units). The tree orbit spacing is about
// 40-160 units, so these radii make nodes readable without hiding the layout.
const NODE_RADIUS = {
  context: 40,
  normal: 100,
  attribute: 110,
  jewel: 160,
  notable: 200,
  keystone: 240,
  ascendancy: 180
};

const NODE_FILL = {
  context: '#2b3540',
  normal: '#7f8c9b',
  attribute: '#9b86b8',
  jewel: '#2f8f88',
  notable: '#c8a45c',
  keystone: '#d06a5a',
  ascendancy: '#a46bd6'
};

const NODE_STROKE = {
  context: 'none',
  normal: '#11161c',
  attribute: '#11161c',
  jewel: '#bff3ee',
  notable: '#f0d9a0',
  keystone: '#ffd9d0',
  ascendancy: '#e7c9ff'
};

const EDGE_STYLE = {
  context: { color: '#2a323b', width: 18 },
  main: { color: '#4a5765', width: 28 },
  cross: { color: '#4a5765', width: 28 },
  weaponSet1: { color: '#a8753f', width: 28 },
  weaponSet2: { color: '#3f7da8', width: 28 },
  ascendancy: { color: '#6b4b8f', width: 34 }
};

// Weapon-set membership rings drawn around the node.
const SET_RING = {
  weaponSet1: '#d9a05b',
  weaponSet2: '#5aa9cf'
};

const GRAPH_PADDING = 420;
const GRAPH_DISPLAY_WIDTH = 900;
const GRAPH_MAX_CONTEXT = 800;

const TALENT_NODE_SORT = { context: 0, normal: 1, attribute: 1, jewel: 2, notable: 3, keystone: 4, ascendancy: 5 };

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function errorMessage(error) {
  return error && error.message ? String(error.message) : String(error);
}

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// PoE2 mods keep API rich-text markers such as "[Resistances|fire resistance]".
// Strip them for display/search while keeping the raw modsText in the map.
export function stripMarkup(value) {
  return String(value == null ? '' : value)
    .replace(/\[[^\]|]*\|([^\]]*)\]/g, '$1')
    .replace(/\[([^\]]*)\]/g, '$1');
}

function stringList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) if (typeof entry === 'string') out.push(entry);
  return out;
}

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function readJsonIfPresent(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function displayName(entry) {
  if (!entry || typeof entry !== 'object') return '';
  const name = typeof entry.name === 'string' ? entry.name.trim() : '';
  if (name) return name;
  const typeLine = typeof entry.typeLine === 'string' ? entry.typeLine.trim() : '';
  if (typeLine) return typeLine;
  const baseType = typeof entry.baseType === 'string' ? entry.baseType.trim() : '';
  return baseType;
}

function joinStatsText(gemTabs, limit) {
  const lines = [];
  const seen = new Set();
  for (const tab of gemTabs || []) {
    for (const page of tab.pages || []) {
      for (const stat of page.stats || []) {
        const text = typeof stat === 'string' ? stat.trim() : '';
        if (!text || seen.has(text)) continue;
        seen.add(text);
        lines.push(text);
      }
    }
  }
  const text = lines.join('\n');
  return limit && text.length > limit ? text.slice(0, limit) + '...' : text;
}

// ---------------------------------------------------------------------------
// raw payload enrichment (icons + socketed runes/gems/supports)
// ---------------------------------------------------------------------------

function readRawEnrichment(cfg, snapshotId, warnings) {
  const enrichment = {
    available: false,
    equipmentById: new Map(),
    skillsById: new Map(),
    skillsByName: new Map()
  };
  const dir = poe2RawDir(cfg, snapshotId);
  const equipmentRaw = readJsonIfPresent(dir + '/GetEquipments.json');
  const skillsRaw = readJsonIfPresent(dir + '/GetSkills.json');
  if (equipmentRaw && Array.isArray(equipmentRaw.equipments)) {
    for (const item of equipmentRaw.equipments) {
      if (!item || !item.id) continue;
      enrichment.equipmentById.set(String(item.id), item);
    }
    enrichment.available = true;
  }
  if (skillsRaw && Array.isArray(skillsRaw.skills)) {
    for (const skill of skillsRaw.skills) {
      if (!skill || typeof skill !== 'object') continue;
      if (skill.id) enrichment.skillsById.set(String(skill.id), skill);
      const name = displayName(skill);
      if (name && !enrichment.skillsByName.has(name)) enrichment.skillsByName.set(name, skill);
    }
    enrichment.available = true;
  }
  if (!equipmentRaw) warnings.push('raw GetEquipments payload is missing; equipment icons and socketed runes are not available');
  if (!skillsRaw) warnings.push('raw GetSkills payload is missing; skill icons and support gems are not available');
  return enrichment;
}

function socketedRows(rawItems) {
  const rows = [];
  if (!Array.isArray(rawItems)) return rows;
  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object') continue;
    const row = {
      name: displayName(entry),
      typeLine: typeof entry.typeLine === 'string' && entry.typeLine ? entry.typeLine : displayName(entry),
      baseType: typeof entry.baseType === 'string' ? entry.baseType : '',
      rarity: typeof entry.rarity === 'string' ? entry.rarity : null,
      icon: typeof entry.icon === 'string' && entry.icon ? entry.icon : null,
      frameTypeId: typeof entry.frameTypeId === 'string' ? entry.frameTypeId : null
    };
    if (!row.name && !row.typeLine) continue;
    rows.push(row);
  }
  return rows;
}

function mapEquipment(summaryEquipment, enrichment, warnings) {
  const items = [];
  for (const row of summaryEquipment) {
    if (!row || !row.itemKey) continue;
    const slot = row.slot ? String(row.slot) : null;
    const raw = enrichment.equipmentById.get(String(row.itemKey)) || null;
    const rawSockets = raw && Array.isArray(raw.sockets)
      ? raw.sockets.map((socket) => (socket && socket.type ? String(socket.type) : null)).filter(Boolean)
      : [];
    const socketedItems = raw ? socketedRows(raw.socketedItems) : [];
    const expectedSocketed = numberOrNull(row.socketedCount);
    // The raw payload can list one extra granted gem without an item id next
    // to the real socketed runes/jewels; only a shortfall means missing data.
    if (expectedSocketed != null && socketedItems.length < expectedSocketed) {
      warnings.push('equipment ' + (slot || '?') + ': raw payload lists ' + socketedItems.length +
        ' socketed item(s), the normalized snapshot expected ' + expectedSocketed);
    }
    items.push({
      slot,
      slotLabel: slot ? SLOT_LABELS[slot] || slot : '',
      itemKey: String(row.itemKey),
      name: row.name || row.typeLine || '',
      typeLine: row.typeLine || row.baseType || '',
      baseType: row.baseType || '',
      rarity: row.rarity || null,
      icon: raw && typeof raw.icon === 'string' && raw.icon ? raw.icon : null,
      ilvl: numberOrNull(row.ilvl),
      corrupted: row.corrupted === true,
      // PoE2 has no socket links; the field keeps the shared item vocabulary.
      links: 0,
      socketCount: numberOrNull(row.socketCount) != null
        ? numberOrNull(row.socketCount)
        : rawSockets.length,
      sockets: rawSockets,
      socketedItems,
      grantedSkills: Array.isArray(row.grantedSkills) ? row.grantedSkills.map((skill) => ({
        name: skill.name || '',
        typeLine: skill.typeLine || '',
        support: skill.support === true,
        level: numberOrNull(skill.level),
        gemSockets: stringList(skill.gemSockets)
      })) : [],
      modsText: stringList(row.modsText)
    });
  }
  const orderOf = (item) => {
    const index = SLOT_ORDER.indexOf(item.slot);
    return index < 0 ? SLOT_ORDER.length : index;
  };
  // Array.prototype.sort is stable in Node, so the five flasks keep their raw
  // payload order while the slots themselves follow the sheet layout.
  items.sort((left, right) => orderOf(left) - orderOf(right));
  return items;
}

function mapSkills(summarySkills, enrichment) {
  const skills = [];
  for (const row of summarySkills) {
    if (!row) continue;
    const name = row.name || row.typeLine || '';
    let raw = null;
    if (row.itemKey) raw = enrichment.skillsById.get(String(row.itemKey)) || null;
    if (!raw && name) raw = enrichment.skillsByName.get(name) || null;
    const gemTabs = Array.isArray(row.gemTabs) ? row.gemTabs.map((tab) => ({
      name: tab && tab.name ? String(tab.name) : '',
      pages: Array.isArray(tab && tab.pages) ? tab.pages.map((page) => ({
        skillName: page && page.skillName ? String(page.skillName) : '',
        stats: stringList(page && page.stats)
      })) : []
    })) : [];
    skills.push({
      itemKey: row.itemKey == null ? null : String(row.itemKey),
      name,
      typeLine: row.typeLine || '',
      baseType: row.baseType || '',
      support: row.support === true,
      level: numberOrNull(row.level),
      gemSockets: stringList(row.gemSockets),
      gemTabs,
      statsText: joinStatsText(gemTabs, 6000),
      icon: raw && typeof raw.icon === 'string' && raw.icon ? raw.icon : null,
      supports: raw ? socketedRows(raw.socketedItems) : [],
      inventoryId: row.inventoryId || null
    });
  }
  return skills;
}

// ---------------------------------------------------------------------------
// passive tree geometry
// ---------------------------------------------------------------------------

// Projection of tree.json: group centres, orbit constants and node placement
// data (plus connection ids). Cached per (source path, size, mtime) so
// repeated builds in one process parse the 2 MB tree only once.
let geometryCache = null;

export function loadTreeGeometry(cfg) {
  const source = treeSourcePath(cfg);
  const stat = fs.statSync(source);
  if (
    geometryCache &&
    geometryCache.source === source &&
    geometryCache.size === stat.size &&
    Math.abs(geometryCache.mtimeMs - stat.mtimeMs) < 0.5
  ) {
    return geometryCache;
  }
  const parsed = JSON.parse(fs.readFileSync(source, 'utf8'));
  const rawGroups = Array.isArray(parsed.groups) ? parsed.groups : [];
  const groups = rawGroups.map((group) => ({
    x: Number(group && group.x) || 0,
    y: Number(group && group.y) || 0
  }));
  const constantsRaw = parsed.constants && typeof parsed.constants === 'object' ? parsed.constants : {};
  const constants = {
    orbitAnglesByOrbit: Array.isArray(constantsRaw.orbitAnglesByOrbit) ? constantsRaw.orbitAnglesByOrbit : [],
    orbitRadii: Array.isArray(constantsRaw.orbitRadii) ? constantsRaw.orbitRadii : []
  };
  const nodes = new Map();
  const rawNodes = parsed.nodes && typeof parsed.nodes === 'object' ? parsed.nodes : {};
  for (const key of Object.keys(rawNodes)) {
    const id = Number(key);
    if (!Number.isFinite(id)) continue;
    const raw = rawNodes[key] && typeof rawNodes[key] === 'object' ? rawNodes[key] : {};
    nodes.set(id, {
      id,
      group: numberOrNull(raw.group),
      orbit: numberOrNull(raw.orbit) || 0,
      orbitIndex: numberOrNull(raw.orbitIndex) || 0,
      name: typeof raw.name === 'string' ? raw.name : '',
      isNotable: raw.isNotable === true,
      isKeystone: raw.isKeystone === true,
      isJewelSocket: raw.isJewelSocket === true,
      isAttribute: raw.isAttribute === true,
      connections: Array.isArray(raw.connections)
        ? raw.connections.map((connection) => numberOrNull(connection && connection.id)).filter((value) => value != null)
        : []
    });
  }
  const geometry = {
    source,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    groups,
    constants,
    nodes
  };
  geometryCache = geometry;
  return geometry;
}

// PoB/PoE2 passive tree placement: group centre + orbit radius at the angle
// listed in constants.orbitAnglesByOrbit[orbit][orbitIndex]. Orbit 0 sits at
// the group centre.
export function treeNodePoint(geometry, node) {
  if (!geometry || !node || node.group == null) return null;
  const group = geometry.groups[node.group];
  if (!group) return null;
  if (!node.orbit) return { x: group.x, y: group.y };
  const angles = geometry.constants.orbitAnglesByOrbit[node.orbit];
  const radius = geometry.constants.orbitRadii[node.orbit];
  if (!Array.isArray(angles) || !Number.isFinite(radius)) return { x: group.x, y: group.y };
  const angle = angles[node.orbitIndex];
  if (!Number.isFinite(angle)) return { x: group.x, y: group.y };
  return { x: group.x + Math.cos(angle) * radius, y: group.y + Math.sin(angle) * radius };
}

function graphKindOf(node) {
  if (node && node.ascendancyName) return 'ascendancy';
  if (node && node.isKeystone) return 'keystone';
  if (node && node.isNotable) return 'notable';
  if (node && node.isJewelSocket) return 'jewel';
  if (node && node.isAttribute) return 'attribute';
  return 'normal';
}

function emptyGraph(reason) {
  return {
    available: false,
    reason,
    frame: null,
    viewBox: null,
    width: 0,
    height: 0,
    counts: { allocated: 0, context: 0, edges: 0, ascendancy: 0, notable: 0, jewelSockets: 0 },
    nodes: [],
    edges: []
  };
}

function edgeKindBetween(left, right) {
  if (left.node.ascendancyName || right.node.ascendancyName) return 'ascendancy';
  if (left.sets.has('main') && right.sets.has('main')) return 'main';
  if (left.sets.has('weaponSet1') && right.sets.has('weaponSet1')) return 'weaponSet1';
  if (left.sets.has('weaponSet2') && right.sets.has('weaponSet2')) return 'weaponSet2';
  return 'cross';
}

function buildTalentGraph(cfg, resolved, warnings) {
  if (!resolved || resolved.available !== true) {
    const reason = resolved && resolved.error ? String(resolved.error) : 'PoE2 passive tree data is not available';
    return emptyGraph(reason);
  }
  let geometry;
  try {
    geometry = loadTreeGeometry(cfg);
  } catch (error) {
    const reason = 'PoE2 tree geometry unavailable: ' + errorMessage(error);
    warnings.push(reason);
    return emptyGraph(reason);
  }

  const assigned = new Map();
  const assign = (list, setName) => {
    for (const node of list || []) {
      const id = numberOrNull(node && node.id);
      if (id == null) continue;
      let entry = assigned.get(id);
      if (!entry) {
        entry = { node, sets: new Set() };
        assigned.set(id, entry);
      }
      entry.sets.add(setName);
    }
  };
  assign(resolved.nodes, 'main');
  assign(resolved.weaponSet1, 'weaponSet1');
  assign(resolved.weaponSet2, 'weaponSet2');

  // Tree jewel sockets are not allocation points in the same way: they are
  // fixed sockets carrying a jewel. Make sure every socketed jewel shows up.
  const jewelInfo = new Map();
  for (const entry of resolved.jewelData || []) {
    const nodeId = numberOrNull(entry && entry.nodeId);
    if (nodeId == null) continue;
    jewelInfo.set(nodeId, entry);
    if (assigned.has(nodeId)) continue;
    const treeNode = geometry.nodes.get(nodeId);
    if (!treeNode) continue;
    assigned.set(nodeId, {
      node: {
        id: nodeId,
        name: treeNode.name || '\u73e0\u5b9d\u63d2\u69fd',
        stats: [],
        isJewelSocket: true,
        isNotable: false,
        isKeystone: false,
        isAttribute: false
      },
      sets: new Set(['jewel'])
    });
  }

  const nodes = [];
  const positions = new Map();
  for (const [id, entry] of assigned) {
    const treeNode = geometry.nodes.get(id);
    const point = treeNodePoint(geometry, treeNode);
    if (!point) {
      warnings.push('talentGraph: node ' + id + ' has no passive-tree position');
      continue;
    }
    positions.set(id, point);
    const kind = graphKindOf(entry.node);
    const jewel = jewelInfo.get(id) || null;
    nodes.push({
      id,
      name: entry.node.name || (treeNode ? treeNode.name : '') || '',
      stats: stringList(entry.node.stats),
      kind,
      sets: [...entry.sets],
      allocated: entry.sets.has('main') || entry.sets.has('weaponSet1') || entry.sets.has('weaponSet2'),
      ascendancyName: entry.node.ascendancyName || null,
      x: point.x,
      y: point.y,
      jewel: jewel
        ? {
          socketIndex: numberOrNull(jewel.socketIndex),
          socketId: jewel.socketId || null,
          jewelType: jewel.type || null,
          jewelName: jewel.jewel && jewel.jewel.name ? String(jewel.jewel.name) : null
        }
        : null
    });
  }

  const edges = [];
  const edgeSeen = new Set();
  function addEdge(fromId, toId, kind) {
    const key = fromId < toId ? fromId + ':' + toId : toId + ':' + fromId;
    if (edgeSeen.has(key)) return;
    const from = positions.get(fromId);
    const to = positions.get(toId);
    if (!from || !to) return;
    edgeSeen.add(key);
    edges.push({ from: fromId, to: toId, kind, x1: from.x, y1: from.y, x2: to.x, y2: to.y });
  }

  const contextIds = [];
  const contextSeen = new Set();
  for (const [id, entry] of assigned) {
    const treeNode = geometry.nodes.get(id);
    if (!treeNode) continue;
    for (const connectionId of treeNode.connections) {
      const target = assigned.get(connectionId);
      if (target) {
        addEdge(id, connectionId, edgeKindBetween(entry, target));
        continue;
      }
      if (contextSeen.has(connectionId)) continue;
      const contextTree = geometry.nodes.get(connectionId);
      if (!contextTree) continue;
      const point = treeNodePoint(geometry, contextTree);
      if (!point) continue;
      contextSeen.add(connectionId);
      contextIds.push(connectionId);
      positions.set(connectionId, point);
      nodes.push({
        id: connectionId,
        name: contextTree.name || '',
        stats: [],
        kind: 'context',
        sets: [],
        allocated: false,
        ascendancyName: null,
        x: point.x,
        y: point.y,
        jewel: null
      });
      addEdge(id, connectionId, 'context');
    }
  }
  if (contextIds.length > GRAPH_MAX_CONTEXT) {
    warnings.push('talentGraph: ' + contextIds.length + ' neighbour nodes found; the preview will be crowded');
  }

  if (nodes.length === 0) {
    const reason = 'no allocated passive-tree node could be placed on the tree';
    warnings.push('talentGraph: ' + reason);
    return emptyGraph(reason);
  }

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
  const frame = {
    x: Math.round(minX - GRAPH_PADDING),
    y: Math.round(minY - GRAPH_PADDING),
    w: Math.max(1, Math.round(maxX - minX + GRAPH_PADDING * 2)),
    h: Math.max(1, Math.round(maxY - minY + GRAPH_PADDING * 2))
  };
  const displayWidth = GRAPH_DISPLAY_WIDTH;
  const displayHeight = Math.max(1, Math.round((displayWidth * frame.h) / frame.w));

  nodes.sort((left, right) => (TALENT_NODE_SORT[left.kind] || 0) - (TALENT_NODE_SORT[right.kind] || 0) || left.id - right.id);

  return {
    available: true,
    reason: null,
    frame,
    viewBox: frame.x + ' ' + frame.y + ' ' + frame.w + ' ' + frame.h,
    width: displayWidth,
    height: displayHeight,
    counts: {
      allocated: nodes.filter((node) => node.allocated).length,
      context: nodes.filter((node) => node.kind === 'context').length,
      edges: edges.length,
      ascendancy: nodes.filter((node) => node.kind === 'ascendancy').length,
      notable: nodes.filter((node) => node.kind === 'notable').length,
      jewelSockets: nodes.filter((node) => node.kind === 'jewel').length
    },
    nodes,
    edges
  };
}

function circleShape(x, y, radius, fill, stroke, strokeWidth) {
  return '<circle cx="' + x.toFixed(2) + '" cy="' + y.toFixed(2) + '" r="' + radius +
    '" fill="' + fill + '" stroke="' + stroke + '" stroke-width="' + strokeWidth + '"/>';
}

function graphNodeShape(node) {
  const radius = NODE_RADIUS[node.kind] || NODE_RADIUS.normal;
  const fill = NODE_FILL[node.kind] || NODE_FILL.normal;
  const stroke = NODE_STROKE[node.kind] || NODE_STROKE.normal;
  const strokeWidth = node.kind === 'context' ? 0 : 16;
  const shapes = [];
  if (node.kind === 'jewel') {
    shapes.push(
      '<rect x="' + (node.x - radius).toFixed(2) + '" y="' + (node.y - radius).toFixed(2) +
      '" width="' + (radius * 2).toFixed(2) + '" height="' + (radius * 2).toFixed(2) +
      '" transform="rotate(45 ' + node.x.toFixed(2) + ' ' + node.y.toFixed(2) + ')"' +
      ' fill="' + fill + '" stroke="' + stroke + '" stroke-width="' + strokeWidth + '"/>'
    );
  } else {
    shapes.push(circleShape(node.x, node.y, radius, fill, stroke, strokeWidth));
  }
  for (const setName of ['weaponSet1', 'weaponSet2']) {
    if (!node.sets.includes(setName)) continue;
    shapes.push(
      '<circle cx="' + node.x.toFixed(2) + '" cy="' + node.y.toFixed(2) + '" r="' + (radius + 55).toFixed(2) +
      '" fill="none" stroke="' + SET_RING[setName] + '" stroke-width="30" stroke-dasharray="90 60"/>'
    );
  }
  return shapes.join('');
}

function graphNodeTitle(node) {
  const lines = [node.name || ''];
  if (node.jewel && node.jewel.jewelName) lines.push('\u73e0\u5b9d: ' + node.jewel.jewelName);
  for (const stat of node.stats || []) lines.push(stripMarkup(stat));
  if (node.sets.includes('weaponSet1')) lines.push('\u6b66\u5668\u7ec4 1');
  if (node.sets.includes('weaponSet2')) lines.push('\u6b66\u5668\u7ec4 2');
  return lines.filter(Boolean).join('\n');
}

// Render the simplified passive-tree preview as inline SVG. Returns null when
// the graph is unavailable (the page then shows a note instead).
export function renderTalentSvg(graph) {
  if (!graph || !graph.available || !graph.nodes || graph.nodes.length === 0) return null;
  const parts = [];
  parts.push(
    '<svg class="tree-svg" viewBox="' + graph.viewBox + '" width="' + graph.width + '" height="' + graph.height +
    '" preserveAspectRatio="xMidYMid meet" role="img" aria-label="PoE2 passive tree (simplified)">'
  );
  parts.push(
    '<rect x="' + graph.frame.x + '" y="' + graph.frame.y + '" width="' + graph.frame.w + '" height="' + graph.frame.h +
    '" fill="#0f1216"/>'
  );
  parts.push('<g class="tree-edges">');
  for (const edge of graph.edges) {
    const style = EDGE_STYLE[edge.kind] || EDGE_STYLE.main;
    parts.push(
      '<line x1="' + edge.x1.toFixed(2) + '" y1="' + edge.y1.toFixed(2) + '" x2="' + edge.x2.toFixed(2) +
      '" y2="' + edge.y2.toFixed(2) + '" stroke="' + style.color + '" stroke-width="' + style.width + '" stroke-linecap="round"/>'
    );
  }
  parts.push('</g>');
  parts.push('<g class="tree-nodes">');
  for (const node of graph.nodes) {
    const searchText = (node.name || '') + ' ' + (node.stats || []).map(stripMarkup).join(' ');
    const attributes = [
      'class="talent-node' + (node.kind === 'context' ? ' is-context' : '') + '"',
      'data-kind="node"',
      'data-talent-kind="' + node.kind + '"',
      'data-id="' + node.id + '"',
      node.allocated ? 'data-name="' + esc(searchText.trim()) + '"' : '',
      node.allocated ? 'data-sets="' + esc(node.sets.join(',')) + '"' : ''
    ].filter(Boolean).join(' ');
    parts.push('<' + 'g ' + attributes + '>');
    parts.push('<title>' + esc(graphNodeTitle(node)) + '</title>');
    parts.push(graphNodeShape(node));
    parts.push('</g>');
  }
  parts.push('</g>');
  parts.push('</svg>');
  return parts.join('');
}

// ---------------------------------------------------------------------------
// talent node projection
// ---------------------------------------------------------------------------

function mapTalentNode(node) {
  const mapped = {
    id: numberOrNull(node && node.id),
    name: node && node.name ? String(node.name) : '',
    stats: stringList(node && node.stats),
    isNotable: node && node.isNotable === true,
    isKeystone: node && node.isKeystone === true,
    isJewelSocket: node && node.isJewelSocket === true,
    isAttribute: node && node.isAttribute === true
  };
  if (node && node.isAscendancyStart) mapped.isAscendancyStart = true;
  if (node && node.ascendancyName) mapped.ascendancyName = String(node.ascendancyName);
  if (node && node.classesStart) mapped.classesStart = stringList(node.classesStart);
  if (node && Array.isArray(node.options) && node.options.length > 0) {
    mapped.options = node.options.map((option) => ({
      id: option && option.id != null ? option.id : null,
      name: option && option.name ? String(option.name) : '',
      stats: stringList(option && option.stats)
    }));
  }
  if (node && node.chosenOption) {
    mapped.chosenOption = {
      id: node.chosenOption.id != null ? node.chosenOption.id : null,
      name: node.chosenOption.name ? String(node.chosenOption.name) : '',
      stats: stringList(node.chosenOption.stats)
    };
  }
  return mapped;
}

function mapTalents(resolved, warnings) {
  const nodes = (resolved.nodes || []).map(mapTalentNode);
  const weaponSet1 = (resolved.weaponSet1 || []).map(mapTalentNode);
  const weaponSet2 = (resolved.weaponSet2 || []).map(mapTalentNode);
  const byAscendancy = {};
  const ascendancy = resolved.ascendancy || {};
  for (const name of Object.keys(ascendancy.byAscendancy || {})) {
    byAscendancy[name] = (ascendancy.byAscendancy[name] || []).map(mapTalentNode);
  }
  const ascendancyNodes = (ascendancy.nodes || []).length;
  if (resolved.available === true && nodes.length === 0) {
    warnings.push('passive tree resolved zero allocated nodes');
  }
  if ((resolved.unknown || []).length > 0) {
    warnings.push((resolved.unknown || []).length + ' allocated talent node id(s) are not in the local tree data');
  }
  return {
    available: resolved.available === true,
    version: resolved.version || null,
    ms: resolved.ms == null ? null : resolved.ms,
    nodes,
    weaponSet1,
    weaponSet2,
    ascendancy: {
      byAscendancy,
      classes: ascendancy.classes || {},
      count: ascendancyNodes
    },
    treeSvg: null
  };
}

// ---------------------------------------------------------------------------
// public map builder
// ---------------------------------------------------------------------------

export function buildPoe2Map(cfg, opts = {}) {
  const warnings = [];
  const requested = opts && opts.snapshot != null && opts.snapshot !== '' ? opts.snapshot : 'latest';
  const snapshot = readPoe2Snapshot(cfg, requested);
  const summary = snapshot.summary || {};
  const snapshotId = snapshot.snapshotId;

  for (const warning of Array.isArray(summary.warnings) ? summary.warnings : []) {
    warnings.push('snapshot: ' + String(warning));
  }

  const enrichment = readRawEnrichment(cfg, snapshotId, warnings);
  const equipment = mapEquipment(Array.isArray(summary.equipment) ? summary.equipment : [], enrichment, warnings);
  const skills = mapSkills(Array.isArray(summary.skills) ? summary.skills : [], enrichment);

  const rawTalents = summary.talents && typeof summary.talents === 'object' ? summary.talents : {};
  const resolved = resolveTalents(cfg, {
    hashes: rawTalents.hashes,
    specialisations: rawTalents.specialisations,
    skillOverrides: rawTalents.skillOverrides,
    jewelData: rawTalents.jewelData,
    jewels: summary.jewels
  });
  for (const warning of resolved.warnings || []) warnings.push('talents: ' + String(warning));
  if (resolved.available !== true) {
    warnings.push('PoE2 passive tree data is unavailable, the talent section is empty: ' + (resolved.error || 'unknown error'));
  }

  const jewels = mapJewels(Array.isArray(summary.jewels) ? summary.jewels : [], resolved);
  const talents = mapTalents(resolved, warnings);
  const talentGraph = buildTalentGraph(cfg, resolved, warnings);
  const treeSvg = renderTalentSvg(talentGraph);
  talents.treeSvg = treeSvg;
  if (!treeSvg) warnings.push('talent tree preview SVG was not generated' + (talentGraph.reason ? ': ' + talentGraph.reason : ''));

  const characterRaw = summary.character && typeof summary.character === 'object' ? summary.character : {};
  const character = {
    name: characterRaw.name || null,
    level: numberOrNull(characterRaw.level),
    className: characterRaw.className || null,
    league: characterRaw.league || null,
    lastLoginTime: characterRaw.lastLoginTime || null,
    createdTime: characterRaw.createdTime || null,
    classId: characterRaw.classId == null ? null : characterRaw.classId,
    phrase: characterRaw.phrase || ''
  };

  const counts = {
    equipment: equipment.length,
    skills: skills.length,
    jewels: jewels.length,
    talentNodes: talents.nodes.length,
    weaponSet1: talents.weaponSet1.length,
    weaponSet2: talents.weaponSet2.length,
    ascendancyNodes: talents.ascendancy.count,
    // Runes/jewels socketed into equipment (item-granted skill gems excluded,
    // matching summary.counts.socketedItems from the normalizer).
    socketedItems: equipment.reduce((total, item) => total + item.socketedItems.filter((entry) => entry.frameTypeId !== 'Gem').length, 0),
    grantedSkills: equipment.reduce((total, item) => total + item.grantedSkills.length, 0),
    supports: skills.reduce((total, skill) => total + skill.supports.length, 0),
    graphNodes: talentGraph.nodes.length,
    graphEdges: talentGraph.edges.length
  };

  return {
    ok: true,
    snapshotId,
    generatedAt: new Date().toISOString(),
    account: summary.account && summary.account.name ? String(summary.account.name) : null,
    character,
    counts,
    equipment,
    skills,
    jewels,
    talents,
    talentGraph,
    profile: summary.profile && typeof summary.profile === 'object' ? {
      buildTitle: summary.profile.buildTitle || '',
      buildSummary: summary.profile.buildSummary || '',
      timeBd: summary.profile.timeBd || '',
      totalTalentCount: numberOrNull(summary.profile.totalTalentCount),
      assignedTalentCount: numberOrNull(summary.profile.assignedTalentCount),
      skillsDps: Array.isArray(summary.profile.skillsDps) ? summary.profile.skillsDps.map((skill) => ({
        name: skill && skill.name ? String(skill.name) : '',
        totalDps: numberOrNull(skill && skill.totalDps)
      })) : []
    } : null,
    warnings
  };
}

function mapJewels(summaryJewels, resolved) {
  const bySocket = new Map();
  for (const entry of (resolved && resolved.jewelData) || []) {
    const index = numberOrNull(entry && entry.socketIndex);
    if (index == null) continue;
    bySocket.set(index, entry);
  }
  const jewels = [];
  for (const row of summaryJewels) {
    if (!row || !row.socketId) continue;
    const socketIndex = numberOrNull(row.socketIndex);
    const socketEntry = socketIndex == null ? null : bySocket.get(socketIndex) || null;
    const rawJewel = row.jewel && typeof row.jewel === 'object' ? row.jewel : {};
    jewels.push({
      socketId: String(row.socketId),
      socketIndex,
      socketName: row.socketName ? String(row.socketName) : null,
      name: row.name || '',
      typeLine: row.typeLine || '',
      baseType: row.baseType || '',
      rarity: row.rarity || null,
      ilvl: numberOrNull(row.ilvl),
      modsText: stringList(row.modsText),
      jewelType: row.jewelType ? String(row.jewelType) : (socketEntry && socketEntry.type ? String(socketEntry.type) : null),
      radius: numberOrNull(row.radius),
      icon: typeof rawJewel.icon === 'string' && rawJewel.icon ? rawJewel.icon : null,
      nodeId: socketEntry && socketEntry.nodeId != null ? numberOrNull(socketEntry.nodeId) : null
    });
  }
  jewels.sort((left, right) => (left.socketIndex == null ? 999 : left.socketIndex) - (right.socketIndex == null ? 999 : right.socketIndex));
  return jewels;
}

export default buildPoe2Map;
