// Self-contained HTML viewer for the PoE1 stash / bag / equipment layout.
// It reads the location-enriched snapshot (src/location.mjs) and renders an
// offline-capable interactive page: rarity-coloured tiles, real item sizes,
// tab navigation, search and in-game position labels (row/column/size).
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config.mjs';
import { statOrNull } from '../paths.mjs';

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function rarityClass(rarity) {
  const text = String(rarity || '').toLowerCase();
  if (text === 'unique') return 'unique';
  if (text === 'rare') return 'rare';
  if (text === 'magic') return 'magic';
  if (text === 'gem') return 'gem';
  if (text === 'currency') return 'currency';
  if (text === 'divinationcard') return 'divination';
  if (text === 'normal') return 'normal';
  return 'other';
}

function renderItemListHtml(items) {
  return items
    .map((item) => {
      const title = [
        item.name,
        item.typeLine,
        item.locationText,
        item.modsText ? item.modsText.join('\n') : ''
      ]
        .filter(Boolean)
        .join('\n');
      const inner = item.icon
        ? '<img loading="lazy" src="' + esc(item.icon) + '" alt="" onerror="this.classList.add(\'missing\');this.removeAttribute(\'src\')" />'
        : '<span class="ph">' + esc((item.name || item.typeLine || '?').slice(0, 2)) + '</span>';
      return (
        '<button class="tile ' + rarityClass(item.rarity) + '" title="' + esc(title) + '"' +
        ' data-key="' + esc(item.itemKey || '') + '"' +
        ' style="left:' + (Number(item.x) || 0) + 'px;top:' + (Number(item.y) || 0) + 'px;width:' + (Number(item.w) || 1) + 'px;height:' + (Number(item.h) || 1) + 'px"' +
        ' data-name="' + esc((item.name || '') + ' ' + (item.typeLine || '') + ' ' + (item.modsText || []).join(' ')) + '"' +
        ' data-loc="' + esc(item.locationText || '') + '">' +
        inner +
        '</button>'
      );
    })
    .join('');
}

function buildEquipmentHtml(equipment) {
  const order = ['Weapon', 'Weapon2', 'Helm', 'BodyArmour', 'Gloves', 'Boots', 'Belt', 'Amulet', 'Ring', 'Ring2', 'Flask'];
  const sorted = [...(equipment || [])].sort((a, b) => {
    const ia = order.indexOf(a.slot);
    const ib = order.indexOf(b.slot);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  return sorted
    .map((item) => {
      const title = [item.name, item.typeLine, item.slotLabel || item.slot, item.modsText ? item.modsText.join('\n') : ''].filter(Boolean).join('\n');
      const inner = item.icon
        ? '<img loading="lazy" src="' + esc(item.icon) + '" alt="" onerror="this.classList.add(\'missing\');this.removeAttribute(\'src\')" />'
        : '<span class="ph">' + esc((item.name || item.typeLine || '?').slice(0, 2)) + '</span>';
      return (
        '<div class="equip-slot">' +
        '<span class="slot-label">' + esc(item.slotLabel || item.slot || '') + '</span>' +
        '<button class="tile equip ' + rarityClass(item.rarity) + '" title="' + esc(title) + '" style="width:100%;height:100%;position:static">' + inner + '</button>' +
        '<span class="slot-name">' + esc(item.name || item.typeLine || '') + '</span>' +
        '</div>'
      );
    })
    .join('');
}

const SLOT_LABELS = { Weapon: '武器', Weapon2: '武器 2', Helm: '头盔', BodyArmour: '胸甲', Gloves: '手套', Boots: '鞋子', Belt: '腰带', Amulet: '项链', Ring: '戒指', Ring2: '戒指 2', Flask: '药剂' };
function slotLabel(slot) { return SLOT_LABELS[slot] || slot || ''; }

export async function renderStashHtml(cfg, opts = {}) {
  const loc = await import('../location.mjs');
  const map = await loc.buildStashMap(cfg, opts);
  const snapshotId = map.snapshotId;
  const tabs = Array.isArray(map.tabs) ? map.tabs : [];
  const equipment = Array.isArray(map.equipment) ? map.equipment : [];
  const inventory = map.inventory || { rows: 12, cols: 5, items: [] };
  const character = map.character || {};
  const counts = {
    tabs: tabs.length,
    stashItems: tabs.reduce((sum, tab) => sum + (tab.items ? tab.items.length : 0), 0),
    bagItems: inventory.items ? inventory.items.length : 0,
    equipment: equipment.length,
    quadTabs: tabs.filter((tab) => tab.quad).length
  };

  const cellConfig = tabs.map((tab) => ({ index: tab.index, rows: tab.rows || 12, cols: tab.cols || 12, quad: Boolean(tab.quad) }));
  const payload = {
    snapshotId,
    generatedAt: map.generatedAt || null,
    account: map.account || null,
    character: {
      name: character.name || null,
      level: character.level || null,
      className: character.className || character.class || null,
      league: character.league || null
    },
    counts,
    tabs: tabs.map((tab) => ({
      index: tab.index,
      name: tab.name == null ? null : tab.name,
      type: tab.type || null,
      colour: tab.colourHex || (typeof tab.colour === 'string' ? tab.colour : null),
      quad: Boolean(tab.quad),
      layoutType: tab.layoutType || 'grid',
      rows: tab.layoutType === 'special' && tab.bounds ? tab.bounds.rows : (tab.rows || 12),
      cols: tab.layoutType === 'special' && tab.bounds ? tab.bounds.cols : (tab.cols || 12),
      itemCount: tab.items ? tab.items.length : 0,
      items: (tab.items || []).map((item) => ({
        itemKey: item.itemKey,
        name: item.name || '',
        typeLine: item.typeLine || '',
        rarity: item.rarity || '',
        x: Number(item.x) || 0,
        y: Number(item.y) || 0,
        w: Number(item.w) || 1,
        h: Number(item.h) || 1,
        icon: item.icon || null,
        stackSize: item.stackSize || 1,
        locationText: item.locationText || '',
        modsText: item.modsText || []
      }))
    })),
    equipment: equipment.map((item) => ({
      slot: item.slot || '',
      slotLabel: slotLabel(item.slot),
      name: item.name || '',
      typeLine: item.typeLine || '',
      rarity: item.rarity || '',
      icon: item.icon || null,
      modsText: item.modsText || []
    })),
    inventory: {
      rows: inventory.rows || 5,
      cols: inventory.cols || 12,
      items: (inventory.items || []).map((item) => ({
        itemKey: item.itemKey,
        name: item.name || '',
        typeLine: item.typeLine || '',
        rarity: item.rarity || '',
        x: Number(item.x) || 0,
        y: Number(item.y) || 0,
        w: Number(item.w) || 1,
        h: Number(item.h) || 1,
        icon: item.icon || null,
        stackSize: item.stackSize || 1,
        locationText: item.locationText || '',
        modsText: item.modsText || []
      }))
    },
    warnings: map.warnings || []
  };

  const title = 'PoE1 \u4ed3\u5e93\u53ef\u89c6\u5316 \u00b7 ' + (character.name || '') + ' \u00b7 ' + snapshotId;
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(title)}</title>
<style>
:root{
  --bg:#0f1216;--panel:#171b21;--panel2:#1e242c;--line:#2e3742;--text:#d7dde5;--muted:#8b97a6;
  --gold:#c8a45c;--unique:#af6025;--rare:#d6c45a;--magic:#8888ff;--gem:#1ba29b;--currency:#c9a54a;
  --normal:#c8c8c8;--divination:#6a8fe0;
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:13px/1.45 "Segoe UI","Microsoft YaHei",system-ui,sans-serif}
header{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;padding:12px 18px;border-bottom:1px solid var(--line);background:linear-gradient(180deg,#181e26,#12161b)}
h1{font-size:16px;margin:0;color:#e9eef5;font-weight:600}
h1 small{color:var(--muted);font-weight:400;margin-left:8px}
.meta{color:var(--muted);display:flex;gap:14px;flex-wrap:wrap;font-size:12px}
.meta b{color:var(--gold);font-weight:600}
main{display:grid;grid-template-columns:280px minmax(0,1fr);gap:14px;padding:14px 18px 32px}
@media (max-width:980px){main{grid-template-columns:1fr}}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px}
.panel h2{font-size:13px;margin:0 0 10px;color:#e4eaf2;font-weight:600;display:flex;justify-content:space-between;align-items:center}
.panel h2 span{color:var(--muted);font-size:11px;font-weight:400}
.equip-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.equip-slot{background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:6px;display:flex;flex-direction:column;gap:4px;min-height:86px}
.slot-label{font-size:10px;color:var(--muted);text-transform:uppercase;letter-spacing:.4px}
.slot-name{font-size:11px;color:#cfd7e2;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tile{position:absolute;display:flex;align-items:center;justify-content:center;padding:1px;border:1px solid #39424e;border-radius:4px;background:#141920;cursor:pointer;overflow:hidden;transition:box-shadow .12s,border-color .12s}
.tile:hover{box-shadow:0 0 0 1px var(--gold);z-index:5}
.tile img{width:100%;height:100%;object-fit:contain;pointer-events:none}
.tile img.missing{display:none}
.tile .ph{font-size:10px;color:#9aa6b4;overflow:hidden}
.tile.unique{border-color:var(--unique);background:rgba(175,96,37,.16)}
.tile.rare{border-color:var(--rare);background:rgba(214,196,90,.13)}
.tile.magic{border-color:var(--magic);background:rgba(136,136,255,.12)}
.tile.gem{border-color:var(--gem);background:rgba(27,162,155,.14)}
.tile.currency{border-color:var(--currency);background:rgba(201,165,74,.13)}
.tile.divination{border-color:var(--divination);background:rgba(106,143,224,.14)}
.tile.normal{border-color:#6d7887}
.tile.equip{position:static;height:52px!important;width:100%!important}
.tab-nav{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 10px}
.tab-btn{border:1px solid var(--line);background:var(--panel2);color:#cbd4df;border-radius:7px;padding:5px 9px;cursor:pointer;font-size:12px;display:flex;align-items:center;gap:6px}
.tab-btn .dot{width:8px;height:8px;border-radius:50%;background:#56606d;border:1px solid #0b0e12}
.tab-btn.active{border-color:var(--gold);color:#f2dfb4;background:#232015}
.tab-btn .cnt{color:var(--muted);font-size:11px}
.grid-wrap{overflow:auto;padding:2px}
.corner{position:sticky;left:0;top:0;z-index:9;background:var(--panel);width:32px;height:26px;display:flex;align-items:center;justify-content:center;color:var(--muted);font-size:10px;border:1px solid var(--line);border-radius:5px}
.grid-head{display:flex;gap:2px;margin-left:34px;position:sticky;top:0;z-index:8;background:var(--panel)}
.grid-head span{width:var(--cell);min-width:var(--cell);text-align:center;font-size:10px;color:var(--muted)}
.grid-rows{display:flex;gap:2px;margin-top:2px}
.grid-rows .rownums{display:flex;flex-direction:column;gap:2px;position:sticky;left:0;z-index:7;background:var(--panel)}
.rownums span{height:var(--cell);display:flex;align-items:center;justify-content:center;font-size:10px;color:var(--muted)}
.grid{position:relative;display:grid;gap:2px;background:transparent}
.cell{background:#151a21;border:1px solid #232b34;border-radius:3px}
.cell.big{background:#171d25}
.grid-items{position:absolute;inset:0;display:grid;gap:2px}
.grid-items .tile{font-size:10px}
.legend{display:flex;gap:10px;flex-wrap:wrap;font-size:11px;color:var(--muted);margin-top:8px}
.legend i{display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:4px}
.toolbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px}
.toolbar input[type=search]{background:#10151b;border:1px solid var(--line);border-radius:7px;color:var(--text);padding:7px 10px;min-width:260px;outline:none}
.toolbar input[type=search]:focus{border-color:var(--gold)}
.toolbar .hint{color:var(--muted);font-size:11px}
.detail{position:sticky;bottom:0;margin-top:10px;background:#10151b;border:1px solid var(--line);border-radius:8px;padding:9px 11px;min-height:46px;color:var(--muted);font-size:12px;white-space:pre-wrap}
.detail b{color:var(--gold)}
.warn{margin:10px 0 0;color:#d9b36a;font-size:12px}
</style>
</head>
<body>
<header>
  <h1>流放之路 1 仓库可视化 <small id="meta-snap"></small></h1>
  <div class="meta" id="meta"></div>
</header>
<main>
  <section class="panel">
    <h2>装备 <span id="equip-count"></span></h2>
    <div class="equip-grid" id="equipment"></div>
    <p class="warn" id="warnings" style="display:none"></p>
  </section>
  <section class="panel">
    <h2>仓库与背包 <span id="grid-stats"></span></h2>
    <div class="toolbar">
      <input type="search" id="search" placeholder="搜索物品：名称 / 类型 / 词缀" autocomplete="off" />
      <span class="hint" id="search-hint"></span>
    </div>
    <div class="tab-nav" id="tabnav"></div>
    <div class="grid-wrap" id="gridwrap"></div>
    <div class="detail" id="detail">点击物品查看定位；坐标格式：第 Y 行、第 X 列（从 1 开始），尺寸 W×H 格。</div>
  </section>
</main>
<script id="payload" type="application/json">${safeJson(payload)}</script>
<script>
(function(){
  const data = JSON.parse(document.getElementById('payload').textContent);
  const byId = (id) => document.getElementById(id);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const rarityClass = (r) => {
    const t = String(r || '').toLowerCase();
    return ['unique','rare','magic','gem','currency','divination','normal'].includes(t) ? t : 'other';
  };
  byId('meta-snap').textContent = data.snapshotId + (data.generatedAt ? ' · ' + data.generatedAt : '');
  const c = data.character || {};
  byId('meta').innerHTML =
    (c.name ? '<span>角色 <b>' + esc(c.name) + '</b></span>' : '') +
    (c.level ? '<span>等级 <b>' + esc(c.level) + '</b></span>' : '') +
    (c.className ? '<span>' + esc(c.className) + '</span>' : '') +
    (c.league ? '<span>' + esc(c.league) + '</span>' : '') +
    '<span>快照 <b>' + esc(data.snapshotId) + '</b></span>';
  byId('equip-count').textContent = data.counts.equipment + ' 件';
  byId('equipment').innerHTML = (data.equipment || []).map((it) => {
    const title = [it.name, it.typeLine, it.slotLabel].filter(Boolean).join('\\n');
    const inner = it.icon ? '<img loading="lazy" src="' + esc(it.icon) + '" alt="" onerror="this.classList.add('missing');this.removeAttribute('src')" />' : '<span class="ph">' + esc((it.name || it.typeLine || '?').slice(0,2)) + '</span>';
    return '<div class="equip-slot"><span class="slot-label">' + esc(it.slotLabel || it.slot) + '</span>' +
      '<button class="tile equip ' + rarityClass(it.rarity) + '" title="' + esc(title) + '">' + inner + '</button>' +
      '<span class="slot-name">' + esc(it.name || it.typeLine || '') + '</span></div>';
  }).join('');

  const tabs = data.tabs || [];
  const cellFor = (tab) => (tab.layoutType === 'special' ? 18 : (tab.quad ? 26 : 38));
  let active = null;
  let search = '';
  const searchInput = byId('search');
  const nav = byId('tabnav');
  const gridWrap = byId('gridwrap');
  const detail = byId('detail');

  function tabMatches(tab, q) {
    if (!q) return true;
    const text = [tab.name || '', tab.type || '', ...(tab.items || []).map((i) => [i.name, i.typeLine, i.locationText, ...(i.modsText || [])].join(' '))].join(' ').toLowerCase();
    return text.includes(q);
  }
  function renderNav() {
    nav.innerHTML = tabs.map((tab) => {
      const count = tab.items.length;
      const match = search ? tabMatches(tab, search) : true;
      const colour = tab.colour ? 'style="background:#' + String(tab.colour).replace(/^#/, '') + '"' : '';
      return '<button class="tab-btn' + (active && active.index === tab.index ? ' active' : '') + '" data-tab="' + tab.index + '">' +
        '<span class="dot" ' + colour + '></span>' +
        (tab.name == null ? '页 ' + (tab.index + 1) : esc(tab.name)) +
        ' <span class="cnt">' + count + (search && !match ? ' · 无匹配' : '') + '</span></button>';
    }).join('');
    nav.querySelectorAll('button[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => { const idx = Number(btn.getAttribute('data-tab')); active = tabs.find((t) => t.index === idx) || null; renderNav(); renderGrid(); });
    });
  }
  function renderGrid() {
    if (!active) { gridWrap.innerHTML = '<div style="color:#8b97a6;padding:16px">没有可显示的仓库页</div>'; return; }
    const cell = cellFor(active);
    const cols = active.cols || 12, rows = active.rows || 12;
    const gridStyle = '--cell:' + cell + 'px;grid-template-columns:repeat(' + cols + ', ' + cell + 'px);grid-template-rows:repeat(' + rows + ', ' + cell + 'px);width:' + (cols * cell + (cols - 1) * 2) + 'px';
    let html = '<div class="grid-head"><span></span>';
    for (let x = 1; x <= cols; x++) html += '<span>' + x + '</span>';
    html += '</div><div class="grid-rows"><div class="rownums">';
    for (let y = 1; y <= rows; y++) html += '<span>' + y + '</span>';
    html += '</div><div class="grid" style="' + gridStyle + '">';
    for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) html += '<div class="cell"></div>';
    html += '<div class="grid-items" id="griditems"></div></div></div>';
    gridWrap.innerHTML = html;
    const box = byId('griditems');
    box.style.gridTemplateColumns = 'repeat(' + cols + ', ' + cell + 'px)';
    box.style.gridTemplateRows = 'repeat(' + rows + ', ' + cell + 'px)';
    for (const item of active.items) {
      const el = document.createElement('button');
      el.className = 'tile ' + rarityClass(item.rarity);
      el.style.gridColumn = (item.x + 1) + ' / span ' + item.w;
      el.style.gridRow = (item.y + 1) + ' / span ' + item.h;
      el.style.position = 'relative';
      el.title = [item.name, item.typeLine, item.locationText].filter(Boolean).join('\\n');
      el.innerHTML = item.icon
        ? '<img loading="lazy" src="' + esc(item.icon) + '" alt="" onerror="this.classList.add('missing');this.removeAttribute('src')" />'
        : '<span class="ph">' + esc((item.name || item.typeLine || '?').slice(0, 2)) + '</span>';
      el.addEventListener('click', () => {
        const mods = (item.modsText || []).map((m) => '<div>' + esc(m) + '</div>').join('');
        detail.innerHTML = '<b>' + esc(item.name || item.typeLine || '物品') + '</b> · ' + esc(item.rarity || '') +
          '\\n' + esc(item.locationText || '') +
          (item.modsText && item.modsText.length ? '\\n' + esc(item.modsText.join('\\n')) : '');
      });
      if (search && !((item.name || '') + ' ' + (item.typeLine || '') + ' ' + (item.modsText || []).join(' ')).toLowerCase().includes(search)) {
        el.style.opacity = '.18';
      }
      box.appendChild(el);
    }
  }
  function refreshSearch() {
    search = searchInput.value.trim().toLowerCase();
    const matches = search ? tabs.filter((t) => tabMatches(t, search)).length : tabs.length;
    byId('search-hint').textContent = search ? ('匹配 ' + matches + ' 个仓库页') : '';
    if (active && search && !tabMatches(active, search)) {
      const first = tabs.find((t) => tabMatches(t, search));
      if (first) active = first;
    }
    renderNav(); renderGrid();
  }
  searchInput.addEventListener('input', refreshSearch);
  const first = tabs.find((t) => t.items.length > 0) || tabs[0] || null;
  active = first;
  renderNav(); renderGrid();
  if (data.warnings && data.warnings.length) {
    const box = byId('warnings');
    box.style.display = 'block';
    box.textContent = '注意：' + data.warnings.join('；');
  }
  byId('grid-stats').textContent = tabs.length + ' 页 · 仓库 ' + data.counts.stashItems + ' 件 · 背包 ' + data.counts.bagItems + ' 件';
})();
</script>
</body>
</html>`;

  const reportsDir = path.join(cfg.pipelineRoot, 'reports');
  fs.mkdirSync(reportsDir, { recursive: true });
  const fileName = 'stash-view-' + snapshotId + '.html';
  const filePath = path.join(reportsDir, fileName);
  const tmpPath = filePath + '.tmp';
  fs.writeFileSync(tmpPath, html, 'utf8');
  fs.renameSync(tmpPath, filePath);
  const latestPath = path.join(reportsDir, 'latest-stash.html');
  try {
    fs.copyFileSync(filePath, latestPath);
  } catch {
    // latest copy is best-effort
  }
  const stat = statOrNull(filePath);
  const result = {
    ok: true,
    snapshotId,
    path: filePath,
    latestPath,
    bytes: stat ? stat.size : Buffer.byteLength(html, 'utf8'),
    counts,
    warnings: map.warnings || []
  };
  // Serve the reports directory on loopback so the DSH sidebar browser (and a
  // normal browser) can render the page instead of showing its source.
  try {
    const server = await import('./server.mjs');
    const info = await server.ensureReportsServer(cfg);
    result.url = info.url + 'latest-stash.html';
    result.urlBase = info.url;
    result.port = info.port;
  } catch (error) {
    result.url = null;
    result.serverError = error && error.message ? error.message : String(error);
    result.warnings = result.warnings.concat(['local HTML server unavailable: ' + result.serverError]);
  }
  return result;
}
