// Self-contained HTML viewer for a PoE2 character.
//
// Reads the map built by src/poe2/view.mjs (equipment / skills / tree jewels /
// allocated passive tree + simplified SVG preview) and writes:
//   reports/character-view-<snapshotId>.html
//   reports/latest-character.html            (copy for the loopback server)
//
// The page is fully server-rendered (readable without JavaScript); the small
// inline script only adds the search filter and the click-to-inspect detail
// panel. Item icons come from the Tencent CDN and degrade to a text placeholder
// when offline.
//
// PoE2 has no public stash/bag API, so the page has no stash grid: it shows
// the character sheet instead (a "no stash" notice is part of the layout).
import fs from 'node:fs';
import path from 'node:path';

import { statOrNull } from '../paths.mjs';
import { latestPoe2SnapshotId } from '../poe2/store.mjs';
import { buildPoe2Map, stripMarkup } from '../poe2/view.mjs';

const KIND_LABELS = {
  normal: '\u5929\u8d4b',
  notable: '\u5173\u952e\u70b9',
  keystone: '\u57fa\u77f3',
  jewel: '\u73e0\u5b9d\u63d2\u69fd',
  attribute: '\u5c5e\u6027',
  ascendancy: '\u8fdb\u9636',
  context: '\u76f8\u90bb'
};

const TITLE = '\u6d41\u653e\u4e4b\u8def 2 \u89d2\u8272\u53ef\u89c6\u5316';

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function rarityClass(rarity) {
  const text = String(rarity || '').toLowerCase();
  if (text === 'unique') return 'unique';
  if (text === 'rare') return 'rare';
  if (text === 'magic') return 'magic';
  if (text === 'normal') return 'normal';
  return 'other';
}

function fmtDate(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  const pad = (value) => String(value).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
    ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

function fmtNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '';
  return String(number).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function cleanList(list) {
  return (Array.isArray(list) ? list : []).map((line) => stripMarkup(line));
}

function aggregateNames(entries) {
  const order = [];
  const counts = new Map();
  for (const entry of entries) {
    const name = entry && (entry.name || entry.typeLine) ? String(entry.name || entry.typeLine) : '';
    if (!name) continue;
    if (!counts.has(name)) {
      counts.set(name, 0);
      order.push(name);
    }
    counts.set(name, counts.get(name) + 1);
  }
  return order.map((name) => (counts.get(name) > 1 ? name + ' \u00d7' + counts.get(name) : name));
}

function iconHtml(icon, fallback) {
  if (icon) {
    return '<img loading="lazy" src="' + esc(icon) + '" alt="" onerror="this.classList.add(\'missing\');this.removeAttribute(\'src\')"/>';
  }
  const text = String(fallback || '?').slice(0, 2);
  return '<span class="ph">' + esc(text) + '</span>';
}

function chipsHtml(pairs) {
  return pairs
    .filter((pair) => pair && pair[0] != null)
    .map((pair) => '<span class="chip"><b>' + esc(pair[0]) + '</b> ' + esc(pair[1] || '') + '</span>')
    .join('');
}

function socketBadges(item) {
  const pieces = [];
  const socketTypes = aggregateNames((item.sockets || []).map((type) => ({
    name: type === 'rune' ? '\u7b26\u6587\u63d2\u69fd' : type === 'jewel' ? '\u73e0\u5b9d\u63d2\u69fd' : String(type)
  })));
  for (const label of socketTypes) pieces.push('<span class="socket">' + esc(label) + '</span>');
  const socketed = aggregateNames(item.socketedItems || []);
  for (const label of socketed) pieces.push('<span class="socketed">' + esc(label) + '</span>');
  const granted = aggregateNames(item.grantedSkills || []);
  for (const label of granted) pieces.push('<span class="socketed granted">' + esc(label) + ' \u00b7 \u88c5\u5907\u8d4b\u4e88</span>');
  if (pieces.length === 0) return '';
  return '<div class="sockets">' + pieces.join('') + '</div>';
}

function renderEquipmentCard(item, index) {
  const rarity = rarityClass(item.rarity);
  const mods = cleanList(item.modsText);
  const shown = mods.slice(0, 4)
    .map((line) => '<li>' + esc(line) + '</li>')
    .join('');
  const more = mods.length > 4
    ? '<li class="more">\u2026\u5171 ' + mods.length + ' \u6761\u8bcd\u7f00\uff08\u70b9\u51fb\u67e5\u770b\uff09</li>'
    : '';
  const searchText = [
    item.slotLabel,
    item.name,
    item.typeLine,
    item.baseType,
    ...mods,
    ...(item.socketedItems || []).map((entry) => entry.name),
    ...(item.grantedSkills || []).map((entry) => entry.name)
  ].filter(Boolean).join(' ');
  return (
    '<article class="card item-card r-' + rarity + '" data-kind="equipment" data-idx="' + index +
    '" data-name="' + esc(searchText) + '" tabindex="0" role="button">' +
    '<span class="slot">' + esc(item.slotLabel || item.slot || '') + '</span>' +
    '<div class="icon">' + iconHtml(item.icon, item.name || item.typeLine) + '</div>' +
    '<div class="body">' +
    '<div class="name r-' + rarity + '">' + esc(item.name || item.typeLine || '') +
    (item.corrupted ? '<span class="corrupt">\u5df2\u8150\u5316</span>' : '') + '</div>' +
    '<div class="type">' + esc(item.typeLine || '') +
    (item.ilvl != null ? ' \u00b7 iLvl ' + item.ilvl : '') + '</div>' +
    socketBadges(item) +
    (mods.length > 0 ? '<ul class="mods">' + shown + more + '</ul>' : '') +
    '</div>' +
    '</article>'
  );
}

function inventoryLabel(inventoryId) {
  if (inventoryId === 'SkillSlots') return '\u6280\u80fd\u69fd';
  if (inventoryId === 'AscendancySkills') return '\u8fdb\u9636\u6280\u80fd';
  if (inventoryId == null) return '\u88c5\u5907\u8d4b\u4e88';
  return String(inventoryId);
}

function renderSkillCard(skill, index) {
  const supportNames = aggregateNames(skill.supports || []);
  const searchText = [
    skill.name,
    skill.typeLine,
    skill.inventoryId,
    ...supportNames,
    ...cleanList(skill.gemTabs.reduce((all, tab) => all.concat(tab.pages.reduce((lines, page) => lines.concat(page.stats), [])), []))
  ].filter(Boolean).join(' ');
  const socketBadgesHtml = (skill.gemSockets || [])
    .map((letter) => '<span class="gem-socket">' + esc(letter) + '</span>')
    .join('');
  const tabs = (skill.gemTabs || []).map((tab) => {
    const pages = (tab.pages || []).map((page) => (
      '<div class="page">' +
      (page.skillName ? '<div class="page-name">' + esc(page.skillName) + '</div>' : '') +
      (page.stats.length > 0
        ? '<ul class="stats">' + cleanList(page.stats).map((line) => '<li>' + esc(line) + '</li>').join('') + '</ul>'
        : '<div class="muted">\u65e0\u989d\u5916\u6570\u503c</div>') +
      '</div>'
    )).join('');
    return '<div class="tab"><div class="tab-name">' + esc(tab.name || '\u9875\u9762') + '</div>' + pages + '</div>';
  }).join('');
  const level = skill.level == null ? '' : '<span class="lvl">Lv' + skill.level + '</span>';
  const supportLine = supportNames.length > 0
    ? '<div class="supports"><span class="muted">\u8f85\u52a9\u5b9d\u77f3\uff1a</span>' +
      supportNames.slice(0, 6).map((name) => '<span class="pill">' + esc(name) + '</span>').join('') +
      (supportNames.length > 6 ? '<span class="muted">\u2026\u5171 ' + supportNames.length + ' \u9897</span>' : '') +
      '</div>'
    : '';
  return (
    '<article class="card skill-card" data-kind="skill" data-idx="' + index +
    '" data-name="' + esc(searchText) + '" tabindex="0" role="button">' +
    '<span class="slot">' + esc(inventoryLabel(skill.inventoryId)) + '</span>' +
    '<div class="icon">' + iconHtml(skill.icon, skill.name || skill.typeLine) + '</div>' +
    '<div class="body">' +
    '<div class="name">' + esc(skill.name || skill.typeLine || '') +
    (skill.support ? '<span class="badge b-support">\u8f85\u52a9</span>' : '') + level + '</div>' +
    '<div class="type">' + esc(skill.typeLine || '') + '</div>' +
    (socketBadgesHtml ? '<div class="sockets">' + socketBadgesHtml + '</div>' : '') +
    supportLine +
    (tabs ? '<details class="tabs"><summary>\u6280\u80fd\u9875\u9762\uff08' + skill.gemTabs.length + '\uff09</summary>' + tabs + '</details>' : '') +
    '</div>' +
    '</article>'
  );
}

function renderJewelCard(jewel, index) {
  const rarity = rarityClass(jewel.rarity);
  const mods = cleanList(jewel.modsText);
  const searchText = [jewel.name, jewel.typeLine, jewel.baseType, jewel.jewelType, ...mods].filter(Boolean).join(' ');
  return (
    '<article class="card jewel-card r-' + rarity + '" data-kind="jewel" data-idx="' + index +
    '" data-name="' + esc(searchText) + '" tabindex="0" role="button">' +
    '<span class="slot">' + esc('\u73e0\u5b9d\u63d2\u69fd ' + (jewel.socketIndex == null ? '?' : jewel.socketIndex)) + '</span>' +
    '<div class="icon">' + iconHtml(jewel.icon, jewel.name || jewel.baseType) + '</div>' +
    '<div class="body">' +
    '<div class="name r-' + rarity + '">' + esc(jewel.name || jewel.typeLine || '') + '</div>' +
    '<div class="type">' + esc(jewel.baseType || jewel.typeLine || '') +
    (jewel.ilvl != null ? ' \u00b7 iLvl ' + jewel.ilvl : '') +
    (jewel.jewelType ? ' \u00b7 ' + esc(jewel.jewelType) : '') + '</div>' +
    (mods.length > 0
      ? '<ul class="mods">' + mods.slice(0, 5).map((line) => '<li>' + esc(line) + '</li>').join('') +
        (mods.length > 5 ? '<li class="more">\u2026\u5171 ' + mods.length + ' \u6761</li>' : '') + '</ul>'
      : '') +
    '</div>' +
    '</article>'
  );
}

function talentRowKind(node) {
  if (node.ascendancyName) return 'ascendancy';
  if (node.isKeystone) return 'keystone';
  if (node.isNotable) return 'notable';
  if (node.isJewelSocket) return 'jewel';
  if (node.isAttribute) return 'attribute';
  return 'normal';
}

function renderTalentRow(node) {
  const kind = talentRowKind(node);
  const stats = cleanList(node.stats);
  const searchText = [node.name, ...stats].filter(Boolean).join(' ');
  return (
    '<div class="talent-row" data-kind="node" data-id="' + (node.id == null ? '' : node.id) +
    '" data-name="' + esc(searchText) + '" tabindex="0" role="button">' +
    '<span class="badge b-' + kind + '">' + esc(KIND_LABELS[kind] || KIND_LABELS.normal) + '</span>' +
    '<div class="talent-text">' +
    '<div class="talent-name">' + esc(node.name || '') + '</div>' +
    (stats.length > 0 ? '<div class="talent-stats">' + stats.map((line) => '<div>' + esc(line) + '</div>').join('') + '</div>' : '') +
    '</div>' +
    '</div>'
  );
}

function renderTalentRows(nodes) {
  if (!Array.isArray(nodes) || nodes.length === 0) return '<div class="muted">\u65e0</div>';
  return nodes.map(renderTalentRow).join('');
}

function legendHtml() {
  const entries = [
    ['#7f8c9b', '\u666e\u901a\u5929\u8d4b'],
    ['#c8a45c', '\u5173\u952e\u70b9 Notable'],
    ['#d06a5a', '\u57fa\u77f3 Keystone'],
    ['#2f8f88', '\u73e0\u5b9d\u63d2\u69fd'],
    ['#9b86b8', '\u5c5e\u6027\u70b9'],
    ['#a46bd6', '\u8fdb\u9636\u5929\u8d4b'],
    ['#d9a05b', '\u6b66\u5668\u7ec4 1 \u73af'],
    ['#5aa9cf', '\u6b66\u5668\u7ec4 2 \u73af'],
    ['#2b3540', '\u76f8\u90bb\u672a\u5206\u914d\u70b9']
  ];
  return entries
    .map((entry) => '<span class="legend-item"><i style="background:' + entry[0] + '"></i>' + esc(entry[1]) + '</span>')
    .join('');
}

// Cleaned node copy used by both the server-rendered rows and the JS payload.
function cleanTalentNode(node) {
  const output = {
    id: node.id == null ? null : node.id,
    name: node.name || '',
    stats: cleanList(node.stats),
    isNotable: node.isNotable === true,
    isKeystone: node.isKeystone === true,
    isJewelSocket: node.isJewelSocket === true,
    isAttribute: node.isAttribute === true
  };
  if (node.isAscendancyStart) output.isAscendancyStart = true;
  if (node.ascendancyName) output.ascendancyName = String(node.ascendancyName);
  if (node.chosenOption) {
    output.chosenOption = {
      id: node.chosenOption.id == null ? null : node.chosenOption.id,
      name: node.chosenOption.name || '',
      stats: cleanList(node.chosenOption.stats)
    };
  }
  if (Array.isArray(node.options) && node.options.length > 0) {
    output.options = node.options.map((option) => ({
      id: option && option.id != null ? option.id : null,
      name: option && option.name ? option.name : '',
      stats: cleanList(option && option.stats)
    }));
  }
  return output;
}

function cleanTalents(talents) {
  const byAscendancy = {};
  for (const name of Object.keys(talents.ascendancy.byAscendancy || {})) {
    byAscendancy[name] = (talents.ascendancy.byAscendancy[name] || []).map(cleanTalentNode);
  }
  return {
    available: talents.available === true,
    nodes: (talents.nodes || []).map(cleanTalentNode),
    weaponSet1: (talents.weaponSet1 || []).map(cleanTalentNode),
    weaponSet2: (talents.weaponSet2 || []).map(cleanTalentNode),
    ascendancy: {
      byAscendancy,
      count: (talents.ascendancy && talents.ascendancy.count) || 0
    }
  };
}

function equipmentPayload(map) {
  return map.equipment.map((item) => ({
    slot: item.slot,
    slotLabel: item.slotLabel,
    name: item.name,
    typeLine: item.typeLine,
    rarity: item.rarity,
    ilvl: item.ilvl,
    corrupted: item.corrupted,
    icon: item.icon,
    socketCount: item.socketCount,
    sockets: item.sockets,
    socketedItems: item.socketedItems,
    grantedSkills: item.grantedSkills,
    mods: cleanList(item.modsText)
  }));
}

function skillsPayload(map) {
  return map.skills.map((skill) => ({
    name: skill.name,
    typeLine: skill.typeLine,
    inventoryId: skill.inventoryId,
    support: skill.support,
    level: skill.level,
    icon: skill.icon,
    gemSockets: skill.gemSockets,
    supports: (skill.supports || []).map((entry) => ({ name: entry.name || entry.typeLine, icon: entry.icon || null })),
    gemTabs: (skill.gemTabs || []).map((tab) => ({
      name: tab.name,
      pages: (tab.pages || []).map((page) => ({
        skillName: page.skillName,
        stats: cleanList(page.stats)
      }))
    }))
  }));
}

function jewelsPayload(map) {
  return map.jewels.map((jewel) => ({
    socketId: jewel.socketId,
    socketIndex: jewel.socketIndex,
    socketName: jewel.socketName,
    name: jewel.name,
    typeLine: jewel.typeLine,
    baseType: jewel.baseType,
    rarity: jewel.rarity,
    ilvl: jewel.ilvl,
    jewelType: jewel.jewelType,
    radius: jewel.radius,
    icon: jewel.icon,
    mods: cleanList(jewel.modsText)
  }));
}

export async function renderPoe2Html(cfg, opts = {}) {
  const map = buildPoe2Map(cfg, opts || {});
  const snapshotId = map.snapshotId;
  const character = map.character || {};
  const counts = map.counts || {};
  const talents = cleanTalents(map.talents || {
    available: false,
    nodes: [],
    weaponSet1: [],
    weaponSet2: [],
    ascendancy: { byAscendancy: {}, count: 0 }
  });
  const equipment = equipmentPayload(map);
  const skills = skillsPayload(map);
  const jewels = jewelsPayload(map);
  const treeSvg = map.talents && map.talents.treeSvg ? map.talents.treeSvg : null;
  const graph = map.talentGraph || { available: false, counts: {} };
  const profile = map.profile || null;
  const requested = opts && opts.snapshot != null && opts.snapshot !== '' ? opts.snapshot : 'latest';
  // "latest" labelling follows the data, not the request string: rendering the
  // newest snapshot by its explicit id still shows the (latest) marker.
  let isLatest = requested === 'latest';
  if (!isLatest) {
    try {
      isLatest = String(snapshotId) === String(latestPoe2SnapshotId(cfg));
    } catch {
      isLatest = false;
    }
  }

  const warnings = (map.warnings || []).filter((warning) => !/share code/i.test(String(warning)));
  const warningHtml = warnings.length > 0
    ? '<p class="warn">\u6ce8\u610f\uff1a' + esc(warnings.join('\uff1b')) + '</p>'
    : '';

  const notables = talents.nodes.filter((node) => node.isNotable && !node.ascendancyName);
  const keystones = talents.nodes.filter((node) => node.isKeystone);
  const ascendancyEntries = Object.keys(talents.ascendancy.byAscendancy || {});

  const chips = [
    [counts.equipment, '\u4ef6\u88c5\u5907'],
    [counts.skills, '\u7ec4\u6280\u80fd'],
    [counts.jewels, '\u9897\u6811\u4e0a\u73e0\u5b9d'],
    [counts.talentNodes, '\u70b9\u4e3b\u6811\u5929\u8d4b'],
    [counts.weaponSet1 + ' / ' + counts.weaponSet2, '\u6b66\u5668\u7ec4\u5929\u8d4b'],
    [counts.ascendancyNodes, '\u70b9\u8fdb\u9636\u5929\u8d4b'],
    [counts.supports, '\u9897\u8f85\u52a9\u5b9d\u77f3']
  ];

  const equipmentHtml = equipment.map(renderEquipmentCard).join('');
  const skillsHtml = skills.map(renderSkillCard).join('');
  const jewelsHtml = jewels.map(renderJewelCard).join('');

  const ascendancyHtml = ascendancyEntries.length > 0
    ? ascendancyEntries.map((name) => (
      '<div class="group">' +
      '<h3>\u8fdb\u9636\u5929\u8d4b \u00b7 ' + esc(name) + '\uff08' + (talents.ascendancy.byAscendancy[name] || []).length + '\uff09</h3>' +
      renderTalentRows(talents.ascendancy.byAscendancy[name]) +
      '</div>'
    )).join('')
    : '<div class="muted">\u65e0\u8fdb\u9636\u5929\u8d4b\u6570\u636e</div>';

  const notablesHtml = renderTalentRows(notables);
  const keystonesHtml = keystones.length > 0
    ? '<div class="group"><h3>\u57fa\u77f3\u5929\u8d4b\uff08' + keystones.length + '\uff09</h3>' + renderTalentRows(keystones) + '</div>'
    : '';
  const weaponSetHtml =
    '<div class="group">' +
    '<h3>\u6b66\u5668\u7ec4 1 \u4e13\u5c5e\u5929\u8d4b\uff08' + talents.weaponSet1.length + '\uff09</h3>' +
    '<details><summary>' + (talents.weaponSet1.length > 6 ? '\u5c55\u5f00 ' + talents.weaponSet1.length + ' \u4e2a\u8282\u70b9' : '\u5c55\u5f00') + '</summary>' +
    renderTalentRows(talents.weaponSet1) + '</details>' +
    '</div>' +
    '<div class="group">' +
    '<h3>\u6b66\u5668\u7ec4 2 \u4e13\u5c5e\u5929\u8d4b\uff08' + talents.weaponSet2.length + '\uff09</h3>' +
    '<details><summary>' + (talents.weaponSet2.length > 6 ? '\u5c55\u5f00 ' + talents.weaponSet2.length + ' \u4e2a\u8282\u70b9' : '\u5c55\u5f00') + '</summary>' +
    renderTalentRows(talents.weaponSet2) + '</details>' +
    '</div>';

  const allTalentsHtml =
    '<div class="group">' +
    '<h3>\u5168\u90e8\u5df2\u5206\u914d\u5929\u8d4b\uff08' + talents.nodes.length + '\uff09</h3>' +
    '<details><summary>\u5c55\u5f00\u5168\u90e8</summary>' + renderTalentRows(talents.nodes) + '</details>' +
    '</div>';

  const treePanelHtml = treeSvg
    ? '<div class="tree-wrap">' + treeSvg + '</div>' +
      '<div class="legend">' + legendHtml() + '</div>' +
      '<p class="tree-note">\u7b80\u5316\u89c6\u56fe\uff1a\u4ec5\u7ed8\u5236\u5df2\u5206\u914d\u5929\u8d4b\uff08\u4e3b\u6811 + \u6b66\u5668\u7ec4\uff09\u4e0e\u5176\u76f8\u90bb\u672a\u5206\u914d\u8282\u70b9\uff0c' +
      '\u5171 ' + (graph.counts.allocated || 0) + ' \u4e2a\u5df2\u5206\u914d\u8282\u70b9\u3001' + (graph.counts.context || 0) + ' \u4e2a\u76f8\u90bb\u8282\u70b9\u3001' +
      (graph.counts.edges || 0) + ' \u6761\u8fde\u63a5\uff1b\u5b8c\u6574\u5929\u8d4b\u6811\u8bf7\u4f7f\u7528 Path of Building\u3002' +
      '\u5728\u6d4f\u89c8\u5668\u4e2d\u653e\u5927\u9875\u9762\u53ef\u67e5\u770b\u8282\u70b9\u7ec6\u8282\uff08\u60ac\u505c\u663e\u793a\u540d\u79f0\u4e0e\u8bcd\u7f00\uff09\u3002</p>'
    : '<div class="tree-wrap empty"><div class="muted">\u5929\u8d4b\u6811 SVG \u4e0d\u53ef\u7528' +
      (graph.reason ? '\uff1a' + esc(graph.reason) : '') + '</div></div>' +
      '<div class="legend">' + legendHtml() + '</div>';

  const profileHtml = profile && (profile.buildTitle || profile.buildSummary)
    ? '<section class="panel">' +
      '<h2>\u6784\u5efa\u7b80\u4ecb <span>' + esc(profile.timeBd || '') + '</span></h2>' +
      (profile.buildTitle ? '<p class="build-title">' + esc(profile.buildTitle) + '</p>' : '') +
      (profile.buildSummary ? '<p class="build-summary">' + esc(profile.buildSummary) + '</p>' : '') +
      (profile.skillsDps && profile.skillsDps.length > 0
        ? '<div class="dps">' + profile.skillsDps.map((skill) => (
          '<span class="chip"><b>' + esc(skill.name) + '</b> ' + esc(fmtNumber(skill.totalDps)) + ' DPS</span>'
        )).join('') + '</div>'
        : '') +
      (profile.totalTalentCount != null
        ? '<p class="muted">\u5b98\u65b9\u7edf\u8ba1\uff1a\u5df2\u5206\u914d ' + esc(profile.assignedTalentCount == null ? '?' : profile.assignedTalentCount) +
          ' / \u53ef\u5206\u914d ' + esc(profile.totalTalentCount) + ' \u5929\u8d4b\u70b9</p>'
        : '') +
      '</section>'
    : '';

  const payload = {
    snapshotId,
    generatedAt: map.generatedAt || null,
    account: map.account || null,
    character,
    counts,
    equipment,
    skills,
    jewels,
    talents,
    warnings
  };

  const headerMeta = [
    ['\u89d2\u8272', character.name],
    ['\u7b49\u7ea7', character.level == null ? null : 'Lv' + character.level],
    ['\u804c\u4e1a', character.className],
    ['\u8054\u76df', character.league],
    ['\u8d26\u53f7', map.account],
    ['\u4e0a\u6b21\u767b\u5f55', fmtDate(character.lastLoginTime)]
  ].filter((pair) => pair[1] != null && pair[1] !== '');

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(TITLE)} \u00b7 ${esc(character.name || '')} \u00b7 ${esc(snapshotId)}</title>
<style>
:root{
  --bg:#0f1216;--panel:#171b21;--panel2:#1e242c;--line:#2e3742;--text:#d7dde5;--muted:#8b97a6;
  --gold:#c8a45c;--unique:#af6025;--rare:#d6c45a;--magic:#8888ff;--normal:#c8c8c8;
  --ascendancy:#a46bd6;--jewel:#2f8f88;
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:13px/1.5 "Segoe UI","Microsoft YaHei",system-ui,sans-serif}
header{display:flex;flex-wrap:wrap;gap:10px 22px;align-items:center;justify-content:space-between;padding:12px 18px;border-bottom:1px solid var(--line);background:linear-gradient(180deg,#181e26,#12161b)}
h1{font-size:16px;margin:0;color:#e9eef5;font-weight:600}
h1 small{color:var(--muted);font-weight:400;margin-left:8px;font-size:12px}
h1 b{color:var(--gold)}
.meta{display:flex;flex-wrap:wrap;gap:6px 16px;font-size:12px;color:var(--muted)}
.meta b{color:var(--gold);font-weight:600}
main{display:flex;flex-direction:column;gap:14px;padding:14px 18px 90px;max-width:1720px;margin:0 auto}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.panel h2{font-size:13px;margin:0 0 10px;color:#e4eaf2;font-weight:600;display:flex;gap:8px;align-items:center}
.panel h2 span{color:var(--muted);font-size:11px;font-weight:400}
.panel h3{font-size:12px;margin:14px 0 6px;color:#cfd7e2;font-weight:600}
.notice{border-color:#5a4a23;background:#221d12;color:#e3cd94;font-size:12px}
.notice b{color:#f0d9a0}
.toolbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;position:sticky;top:0;z-index:30;background:rgba(15,18,22,.94);backdrop-filter:blur(4px);border-bottom:1px solid var(--line);padding:8px 18px}
.toolbar input[type=search]{background:#10151b;border:1px solid var(--line);border-radius:7px;color:var(--text);padding:7px 10px;min-width:300px;outline:none;font-size:12px}
.toolbar input[type=search]:focus{border-color:var(--gold)}
.toolbar .hint{color:var(--muted);font-size:11px}
.chips{display:flex;flex-wrap:wrap;gap:8px}
.chip{background:var(--panel2);border:1px solid var(--line);border-radius:999px;padding:4px 10px;font-size:12px;color:#c6cfda}
.chip b{color:var(--gold);font-weight:600;margin-right:3px}
.grid-cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));gap:10px}
.card{position:relative;display:flex;gap:10px;background:var(--panel2);border:1px solid var(--line);border-radius:9px;padding:10px;cursor:pointer;transition:border-color .12s,box-shadow .12s}
.card:hover,.card:focus{border-color:var(--gold);box-shadow:0 0 0 1px rgba(200,164,92,.35);outline:none}
.card .slot{position:absolute;top:6px;right:8px;font-size:10px;color:var(--muted);background:#121820;border:1px solid var(--line);border-radius:4px;padding:0 5px;line-height:16px}
.card .icon{width:64px;height:64px;flex:0 0 64px;display:flex;align-items:center;justify-content:center;background:#10151b;border:1px solid #232b34;border-radius:6px;overflow:hidden}
.card .icon img{width:100%;height:100%;object-fit:contain}
.card .icon img.missing{display:none}
.card .icon .ph{font-size:12px;color:#8b97a6;padding:2px;text-align:center;overflow:hidden}
.card .body{min-width:0;flex:1}
.card .name{font-weight:600;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding-right:52px}
.card .name .corrupt{color:#d05050;font-size:10px;margin-left:6px}
.card .name .lvl{color:var(--gold);font-size:11px;margin-left:6px;font-weight:400}
.card .type{color:var(--muted);font-size:11px;margin:1px 0 4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.card .mods{margin:4px 0 0;padding-left:14px;font-size:11px;color:#b9c3cf}
.card .mods li{margin:1px 0}
.card .mods li.more{list-style:none;margin-left:-14px;color:var(--muted)}
.card .sockets{display:flex;flex-wrap:wrap;gap:4px;margin:4px 0}
.socket{font-size:10px;color:#9fb2c6;border:1px solid #39424e;border-radius:4px;padding:0 4px;background:#141a21}
.socketed{font-size:10px;color:#c9b98a;border:1px solid #4a4030;border-radius:4px;padding:0 4px;background:#1c1a12}
.socketed.granted{color:#9fc9c4;border-color:#2f4a47;background:#121b1a}
.gem-socket{display:inline-flex;align-items:center;justify-content:center;width:17px;height:17px;border-radius:50%;border:1px solid #4b5663;background:#141a21;font-size:10px;color:#c0cbd8}
.supports{display:flex;flex-wrap:wrap;gap:4px;font-size:11px;margin:2px 0}
.pill{background:#1b2530;border:1px solid #334253;border-radius:999px;padding:0 6px;font-size:10px;color:#aec3d8}
.muted{color:var(--muted);font-size:11px}
.lvl{font-size:11px;color:var(--gold)}
details.tabs{margin-top:6px;font-size:11px}
details.tabs summary,details summary{cursor:pointer;color:#a9b7c6;font-size:11px}
details.tabs .tab{border-left:2px solid #2e3742;margin:6px 0 0;padding-left:8px}
details.tabs .tab-name{color:var(--gold);font-size:11px;margin-bottom:2px}
details.tabs .page{margin:3px 0}
details.tabs .page-name{color:#cfd7e2;font-size:11px}
details.tabs .stats{margin:2px 0;padding-left:14px;color:#b9c3cf}
.badge{display:inline-block;flex:0 0 auto;font-size:10px;border-radius:4px;padding:0 5px;line-height:16px;border:1px solid #39424e;color:#9fb2c6;background:#141a21;margin-right:7px;margin-top:2px}
.badge.b-notable{border-color:#6b5726;color:#d9bd7c;background:#221d12}
.badge.b-keystone{border-color:#6b3434;color:#e09a92;background:#241416}
.badge.b-jewel{border-color:#2f5c58;color:#8fd0c8;background:#12201f}
.badge.b-attribute{border-color:#4f3d63;color:#c7aee2;background:#1b1522}
.badge.b-ascendancy{border-color:#5a3f78;color:#d3b6f0;background:#1d1526}
.badge.b-support{border-color:#4b5663;color:#b9c3cf;background:#141a21;margin-left:6px}
.talent-layout{display:grid;grid-template-columns:minmax(320px,44%) minmax(0,1fr);gap:14px}
@media (max-width:1100px){.talent-layout{grid-template-columns:1fr}}
.tree-wrap{background:#0f1216;border:1px solid var(--line);border-radius:8px;padding:6px;overflow:hidden}
.tree-wrap.empty{display:flex;align-items:center;justify-content:center;min-height:200px}
.tree-svg{display:block;width:auto;height:auto;max-width:100%;max-height:76vh;margin:0 auto}
.talent-node{cursor:pointer}
.talent-node:hover{filter:brightness(1.35)}
.talent-row{display:flex;align-items:flex-start;border-bottom:1px solid #222a33;padding:5px 4px;cursor:pointer}
.talent-row:hover{background:#1c222a}
.talent-row:last-child{border-bottom:none}
.talent-text{min-width:0}
.talent-name{color:#dce3ec;font-size:12px}
.talent-stats{color:#9fb0c2;font-size:11px;margin-top:1px}
.group details{margin-bottom:4px}
.legend{display:flex;flex-wrap:wrap;gap:6px 12px;font-size:11px;color:var(--muted);margin-top:8px}
.legend-item{display:inline-flex;align-items:center;gap:5px}
.legend-item i{display:inline-block;width:10px;height:10px;border-radius:2px;border:1px solid #0b0e12}
.tree-note{color:var(--muted);font-size:11px;margin:8px 0 0}
.build-title{color:#e4eaf2;font-weight:600;margin:2px 0 4px}
.build-summary{color:#b9c3cf;margin:0 0 8px;font-size:12px;white-space:pre-wrap}
.dps{display:flex;flex-wrap:wrap;gap:8px}
.warn{margin:10px 0 0;color:#d9b36a;font-size:12px}
.detail{position:sticky;bottom:0;z-index:20;margin-top:2px;background:#10151b;border:1px solid var(--line);border-radius:8px;padding:9px 11px;min-height:42px;color:var(--muted);font-size:12px}
.detail b{color:var(--gold)}
.detail .d-title{color:#e4eaf2;font-weight:600;font-size:13px;margin-bottom:2px}
.detail .d-meta{color:var(--muted);font-size:11px;margin-bottom:4px}
.detail .d-line{color:#b9c3cf}
.detail .d-stats{margin:0;padding-left:14px;color:#b9c3cf}
.dim{opacity:.14}
footer{color:#5f6b79;font-size:11px;text-align:center;padding:0 18px 26px}
</style>
</head>
<body>
<header>
  <h1>${esc(TITLE)} <small>\u5feb\u7167 <b>${esc(snapshotId)}</b>${isLatest ? '\uff08\u6700\u65b0\uff09' : ''}\u00b7 ${esc(fmtDate(map.generatedAt))}\u751f\u6210</small></h1>
  <div class="meta">${headerMeta.map((pair) => '<span>' + esc(pair[0]) + ' <b>' + esc(pair[1]) + '</b></span>').join('')}</div>
</header>
<div class="toolbar">
  <input type="search" id="search" placeholder="\u641c\u7d22\uff1a\u88c5\u5907 / \u6280\u80fd / \u73e0\u5b9d / \u5929\u8d4b\uff08\u540d\u79f0\u6216\u8bcd\u7f00\uff09" autocomplete="off" />
  <span class="hint" id="search-hint"></span>
</div>
<main>
<section class="panel notice">
  <b>PoE2 \u6ca1\u6709\u516c\u5f00\u7684\u4ed3\u5e93 / \u80cc\u5305 API</b>\uff0c\u672c\u9875\u5c55\u793a\u89d2\u8272\u88c5\u5907\u3001\u6280\u80fd\u3001\u6811\u4e0a\u73e0\u5b9d\u4e0e\u5929\u8d4b\uff1b\u4e0d\u5305\u542b\u4ed3\u5e93\u4e0e\u80cc\u5305\u3002\u6570\u636e\u6765\u6e90\uff1aWeGame \u52a9\u624b\u516c\u5f00\u63a5\u53e3\u5feb\u7167\u3002
</section>
<section class="panel">
  <h2>\u6982\u89c8 <span>${esc(character.name || '')} \u00b7 Lv${esc(character.level == null ? '?' : character.level)}${character.className ? ' \u00b7 ' + esc(character.className) : ''}</span></h2>
  <div class="chips">${chipsHtml(chips)}</div>
  ${warningHtml}
</section>
${profileHtml}
<section class="panel">
  <h2>\u88c5\u5907 <span>${counts.equipment} \u4ef6\uff08\u542b\u7b26\u6587 / \u73e0\u5b9d\u63d2\u69fd\uff09</span></h2>
  <div class="grid-cards">${equipmentHtml}</div>
</section>
<section class="panel">
  <h2>\u6280\u80fd\u5b9d\u77f3\u7ec4 <span>${counts.skills} \u7ec4 \u00b7 ${counts.supports} \u9897\u8f85\u52a9\u5b9d\u77f3</span></h2>
  <div class="grid-cards">${skillsHtml}</div>
</section>
<section class="panel">
  <h2>\u6811\u4e0a\u73e0\u5b9d <span>${counts.jewels} \u9897\uff08PoE2 \u65e0\u4ed3\u5e93\uff0c\u4ec5\u5929\u8d4b\u6811\u63d2\u69fd\uff09</span></h2>
  <div class="grid-cards">${jewelsHtml}</div>
</section>
<section class="panel">
  <h2>\u5929\u8d4b <span>${counts.talentNodes} \u70b9\u4e3b\u6811 \u00b7 \u6b66\u5668\u7ec4 ${counts.weaponSet1}/${counts.weaponSet2} \u00b7 \u8fdb\u9636 ${counts.ascendancyNodes} \u70b9</span></h2>
  <div class="talent-layout">
    <div class="tree-col">${treePanelHtml}</div>
    <div class="talent-lists">
      ${ascendancyHtml}
      <div class="group"><h3>\u5173\u952e\u70b9 Notable\uff08${notables.length}\uff09</h3>${notablesHtml}</div>
      ${keystonesHtml}
      ${weaponSetHtml}
      ${allTalentsHtml}
    </div>
  </div>
</section>
<div class="detail" id="detail">\u70b9\u51fb\u88c5\u5907\u3001\u6280\u80fd\u3001\u73e0\u5b9d\u6216\u5929\u8d4b\u8282\u70b9\u67e5\u770b\u8be6\u60c5\uff1b\u4e0a\u65b9\u641c\u7d22\u6846\u53ef\u8fc7\u6ee4\u5168\u90e8\u533a\u5757\u3002</div>
</main>
<footer>\u6570\u636e\u6765\u6e90\uff1aWeGame \u52a9\u624b\u516c\u5f00\u63a5\u53e3 \u00b7 PoE2 \u65e0\u4ed3\u5e93 API \u00b7 \u5feb\u7167 ${esc(snapshotId)} \u00b7 ${esc(fmtDate(map.generatedAt))}\u751f\u6210</footer>
<script id="payload" type="application/json">${safeJson(payload)}</script>
<script>
(function(){
  var data = JSON.parse(document.getElementById('payload').textContent);
  var byId = function(id){ return document.getElementById(id); };
  var ESC = {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'};
  var esc = function(value){ return String(value == null ? '' : value).replace(/[&<>"']/g, function(ch){ return ESC[ch]; }); };
  var clean = function(value){ return String(value == null ? '' : value); };
  var lower = function(value){ return String(value == null ? '' : value).toLowerCase(); };
  var KIND_LABELS = {
    normal:'\\u5929\\u8d4b', notable:'\\u5173\\u952e\\u70b9', keystone:'\\u57fa\\u77f3',
    jewel:'\\u73e0\\u5b9d\\u63d2\\u69fd', attribute:'\\u5c5e\\u6027', ascendancy:'\\u8fdb\\u9636'
  };

  var nodesById = {};
  var collect = function(list){ (list || []).forEach(function(node){ if (node && node.id != null) nodesById[node.id] = node; }); };
  collect(data.talents.nodes);
  collect(data.talents.weaponSet1);
  collect(data.talents.weaponSet2);
  Object.keys(data.talents.ascendancy.byAscendancy || {}).forEach(function(name){ collect(data.talents.ascendancy.byAscendancy[name]); });

  var searchItems = Array.prototype.slice.call(document.querySelectorAll('[data-name]'));
  var searchInput = byId('search');
  var searchHint = byId('search-hint');
  var detail = byId('detail');

  function refreshSearch(){
    var query = lower(searchInput.value).trim();
    var matched = 0;
    for (var index = 0; index < searchItems.length; index += 1) {
      var element = searchItems[index];
      var hit = !query || lower(element.getAttribute('data-name')).indexOf(query) >= 0;
      if (hit) {
        matched += 1;
        element.classList.remove('dim');
      } else if (query) {
        element.classList.add('dim');
      } else {
        element.classList.remove('dim');
      }
    }
    searchHint.textContent = query ? ('\\u5339\\u914d ' + matched + ' \\u9879') : '';
  }

  function detailHtml(title, meta, lines){
    var html = '<div class="d-title">' + esc(title) + '</div>';
    if (meta) html += '<div class="d-meta">' + esc(meta) + '</div>';
    if (lines && lines.length > 0) {
      html += '<ul class="d-stats">';
      for (var index = 0; index < lines.length; index += 1) html += '<li>' + esc(lines[index]) + '</li>';
      html += '</ul>';
    }
    return html;
  }

  function showDetail(element){
    var kind = element.getAttribute('data-kind');
    var html = null;
    if (kind === 'equipment') {
      var item = data.equipment[Number(element.getAttribute('data-idx'))];
      if (item) {
        var meta = [item.slotLabel, item.typeLine, item.rarity, item.ilvl == null ? '' : ('iLvl ' + item.ilvl)].filter(Boolean).join(' \\u00b7 ');
        var extra = [];
        (item.sockets || []).forEach(function(type){ extra.push('\\u63d2\\u69fd\\uff1a' + (type === 'rune' ? '\\u7b26\\u6587' : type === 'jewel' ? '\\u73e0\\u5b9d' : type)); });
        (item.socketedItems || []).forEach(function(entry){ extra.push('\\u5b89\\u88c5\\uff1a' + (entry.name || entry.typeLine)); });
        (item.grantedSkills || []).forEach(function(entry){ extra.push('\\u88c5\\u5907\\u8d4b\\u4e88\\u6280\\u80fd\\uff1a' + (entry.name || entry.typeLine) + (entry.level == null ? '' : (' Lv' + entry.level))); });
        html = detailHtml(item.name || item.typeLine, meta, extra.concat(item.mods || []));
      }
    } else if (kind === 'skill') {
      var skill = data.skills[Number(element.getAttribute('data-idx'))];
      if (skill) {
        var skillMeta = [skill.inventoryId || '\\u88c5\\u5907\\u8d4b\\u4e88', skill.level == null ? '' : ('Lv' + skill.level), (skill.supports || []).length + ' \\u9897\\u8f85\\u52a9'].filter(Boolean).join(' \\u00b7 ');
        var skillLines = [];
        (skill.supports || []).forEach(function(entry){ skillLines.push('\\u8f85\\u52a9\\uff1a' + (entry.name || entry.typeLine)); });
        (skill.gemTabs || []).forEach(function(tab){
          (tab.pages || []).forEach(function(page){
            (page.stats || []).forEach(function(line){ skillLines.push(line); });
          });
        });
        html = detailHtml(skill.name || skill.typeLine, skillMeta, skillLines);
      }
    } else if (kind === 'jewel') {
      var jewel = data.jewels[Number(element.getAttribute('data-idx'))];
      if (jewel) {
        var jewelMeta = [jewel.baseType, jewel.rarity, jewel.jewelType, jewel.ilvl == null ? '' : ('iLvl ' + jewel.ilvl), '\\u63d2\\u69fd ' + jewel.socketIndex].filter(Boolean).join(' \\u00b7 ');
        html = detailHtml(jewel.name || jewel.typeLine, jewelMeta, jewel.mods || []);
      }
    } else if (kind === 'node') {
      var node = nodesById[element.getAttribute('data-id')];
      if (node) {
        var nodeKind = node.ascendancyName ? 'ascendancy' : node.isKeystone ? 'keystone' : node.isNotable ? 'notable' : node.isJewelSocket ? 'jewel' : node.isAttribute ? 'attribute' : 'normal';
        var nodeMeta = [(KIND_LABELS[nodeKind] || ''), node.ascendancyName || '', node.chosenOption ? ('\\u9009\u62e9\\uff1a' + node.chosenOption.name) : ''].filter(Boolean).join(' \\u00b7 ');
        html = detailHtml(node.name, nodeMeta, (node.stats || []).slice());
      }
    }
    if (html) detail.innerHTML = html;
  }

  document.addEventListener('click', function(event){
    var target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    var element = target.closest('[data-kind]');
    if (!element) return;
    showDetail(element);
  });
  document.addEventListener('keydown', function(event){
    if (event.key !== 'Enter' && event.key !== ' ') return;
    var target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    if (target.closest('details') || target.closest('summary')) return;
    var element = target.closest('[data-kind]');
    if (!element) return;
    event.preventDefault();
    showDetail(element);
  });
  if (searchInput) searchInput.addEventListener('input', refreshSearch);
})();
</script>
</body>
</html>`;

  const reportsDir = path.join(cfg.pipelineRoot, 'reports');
  fs.mkdirSync(reportsDir, { recursive: true });
  const fileName = 'character-view-' + snapshotId + '.html';
  const filePath = path.join(reportsDir, fileName);
  const tmpPath = filePath + '.tmp';
  fs.writeFileSync(tmpPath, html, 'utf8');
  fs.renameSync(tmpPath, filePath);
  const latestPath = path.join(reportsDir, 'latest-character.html');
  try {
    fs.copyFileSync(filePath, latestPath);
  } catch {
    // the latest copy is best effort, the snapshot-named file is authoritative
  }
  const stat = statOrNull(filePath);
  const result = {
    ok: true,
    snapshotId,
    path: filePath,
    latestPath,
    bytes: stat ? stat.size : Buffer.byteLength(html, 'utf8'),
    counts,
    character: {
      name: character.name || null,
      level: character.level == null ? null : character.level,
      className: character.className || null,
      league: character.league || null
    },
    talentGraph: graph.available === true
      ? {
        available: true,
        nodes: graph.nodes.length,
        edges: graph.edges.length,
        allocated: graph.counts.allocated,
        context: graph.counts.context
      }
      : { available: false, reason: graph.reason || null },
    warnings
  };
  // Serve the reports directory on loopback so the DSH sidebar browser (and a
  // normal browser) can render the page instead of showing its source.
  try {
    const server = await import('./server.mjs');
    const info = await server.ensureReportsServer(cfg);
    result.url = info.url + 'latest-character.html';
    result.snapshotUrl = info.url + fileName;
    result.urlBase = info.url;
    result.port = info.port;
  } catch (error) {
    result.url = null;
    result.serverError = error && error.message ? error.message : String(error);
    result.warnings = result.warnings.concat(['local HTML server unavailable: ' + result.serverError]);
  }
  return result;
}

export { esc as escapeHtml, rarityClass };
export default renderPoe2Html;
