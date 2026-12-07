# poe-character-mcp · Tool Contract v1.2

> v1.2 (2026-12-04): C-11 multi-character channels — `characters_list`, per-character
> `latestByCharacter`, `characterName` on `fetch_snapshot`/`pob_export`/`character`,
> PoE2 `shareCodes` dictionary. Existing tool names/fields stay backward compatible.

Local stdio MCP server exposing Tencent-CN Path of Exile character data to any
MCP client (DSH, Claude Code/Desktop, Cursor, Codex, custom agents). One server
covers **PoE1** and **PoE2**; shared tools take `game: "poe1" | "poe2"`
(default `poe1`) and echo `game` in the response.

- Server name for DSH: `poe_character` → tool names `mcp__poe_character__<tool>`
- Project: `E:/worksrc/PathOfBuildingCommunity/_bdanalysis/poe-character-mcp`
- PoE1 data: `E:/worksrc/PathOfBuildingCommunity/_bdanalysis/poe1_cn` (pipeline, POESESSID in `session.txt`)
- PoE2 data: `E:/worksrc/PathOfBuildingCommunity/_bdanalysis/poe2_cn` (public WeGame companion share-link API)
- Transport: stdio; stdout is protocol only, diagnostics go to stderr.
- Root config: `config.json` next to `package.json` (see `config.example.json`);
  env overrides: `POE1CN_ROOT`, `POE1CN_TREE_DIR`, `POE1CN_CSV_DIR`, `POE1CN_CACHE_DIR`,
  `POE1CN_ALLOW_ACTIONS=0`, `POE2_ROOT`, `POE2_TREE_DIR`, `POE2_SHARE_CODE`,
  `POE2_LEAGUE`, `POE2_ENABLED=0`.
- Read tools never touch the network. PoE1 action tools shell out to
  `powershell -NoProfile -ExecutionPolicy Bypass -File <pipelineRoot>/PoE1CN.ps1 <verb>`
  and may take 30–120 s (configure `toolCallTimeoutMs` in the MCP client). The
  PoE2 fetch is a 7-request WeGame API call (~2–4 s).
- PoE1: account-private, never log `session.txt` contents. PoE2: the share code
  is a public share link token, masked in every tool output; it rotates and is
  persisted in `poe2_cn/data/share_code.txt`.

## Common concepts

- `snapshot`: `"latest"` (default) or a snapshot id. PoE1 ids look like
  `20261202-124925`; PoE2 ids are local fetch timestamps like `20261203-110559`.
- `itemKey`: item instance id used by the pipeline (PoE1 64-hex id; PoE2 the
  WeGame item `id`).
- `kind` (item location): PoE1 `equipment | inventory | stash | tree`; PoE2
  `equipment | socketed | tree` (socketed = jewels/runes socketed into gear).
- Errors: tools throw; MCP clients see an `isError` result with a readable message.
- Row limits: default 50, max `maxRows` (config, default 500).
- The service name `poe_character` serves both games. Tool names are
  unchanged for backwards compatibility.
- **Multi-character channels (C-11)**: both games keep a
  `latestByCharacter: { "<characterName>": "<snapshotId>" }` map in their index.
  `snapshot:"latest"` + `characterName` resolves that character's channel;
  `latest.txt` stays on the primary character (PoE1 `config.characterName`,
  PoE2 `poe2.characterName`), so fetching an alt does not move the global pointer
  used by report/appraisal/diagnostics. Use `characters_list` to discover names.

## Tools (23)

### 1. `status`
No params. Returns PoE1 status `{server, pipelineRoot, actionsEnabled, snapshots (number), latest, latestByCharacter, session, translate, warehouse, report, pob, treeDataDir, treeDataPresent, games:["poe1","poe2"], poe2}`.
- `poe2`: `{enabled, root, treeDataDir, shareCode (masked), shareCodes:[{characterName,primary,shareCode,latestSnapshotId}], latestByCharacter, shareCodeFilePresent, modules:{store,talent}, latest:{snapshotId,generatedAt,character,counts}|null, talentTree:{ok,nodeCount,...}, error}`.
- `session`: `{hasPoesessid, hasPoetoken, expiresAt?, hoursLeft?, note}` (never the cookie value).

### 2. `snapshots_list`
`{game?, limit? = 20}` → `{game, count, total, snapshots: [{snapshotId, startedAt, finishedAt, ok, characterName?, accountName?, league?, counts, errors}], latestByCharacter}` (newest first). PoE2 entries also carry `shareCodeMasked`/`previousSnapshotId`.

### 3. `character`
`{game?, snapshot?, characterName?, includeItems?: boolean = false}`.
- `characterName` selects that character's channel when `snapshot` is omitted/`"latest"`; when an explicit snapshot id is passed it wins.
- PoE1 → `{game:"poe1", characterName, snapshotId, generatedAt, character, inventory:{gold,...}, counts, equipment, gems, passives:{nodeCount,masteryEffectCount,treeJewelCount}, warnings}`.
- PoE2 → `{game:"poe2", snapshotId, generatedAt, account, character:{name,level,className,league,...}, counts, equipment, skills (summarized), jewels, talents:{nodeCount, weaponSet1Count, weaponSet2Count, ascendancy, available, nodes}, profile, warnings}`.
With `includeItems=true`, equipment entries include `modsText`.

### 4. `skills`
`{game?, snapshot?, limit?}`.
- PoE1 → socketed gems of the character (same list as `character.gems`).
- PoE2 → full skill groups from the latest WeGame snapshot: `{game, snapshotId, count, skills:[{itemKey,name,typeLine,support,gemSockets,gemTabs,level,...}]}`.

### 5. `items_search`
`{game?, text?, regex?, kind?, tab?, rarity?, minIlvl?, maxIlvl?, snapshot?, limit?}` →
`{game, snapshotId, total, count, items:[{itemKey, locationKind, slot, tabIndex?, tabName?, x?, y?, w?, h?, icon?, rarity, name, typeLine, baseType, ilvl, corrupted, links, sockets, stackSize, modsText, matchedLines?}]}`.
- PoE1: searches equipment/inventory/stash/tree; `tab` supports stash tab name/index.
- PoE2: searches equipment/socketed/tree jewels; `tab` is ignored (no stash).
- `text` is a case-insensitive substring across name/typeLine/baseType/mod lines; `regex:true` treats it as a JS regex.

### 6. `item_get`
`{game?, itemKey?, text?, snapshot?}` → `{game, snapshotId, item:{...normalized fields..., x, y, w, h, icon, tabIndex, tabName, locationText, modsText, rawPath/rawIndex/raw? (PoE1)}}`.
`text` must resolve to exactly one item. PoE2 returns the normalized WeGame item.

### 7. `stash_tabs` (PoE1 only)
`{game?, snapshot?}` → `{game:"poe1", snapshotId, numTabs, metadataCount, stashItems, tabs:[{index,name|null,type,hidden,quad,itemCount,hasRawFile,colour}]}`.
- `game:"poe2"` → `isError`: PoE2 has no public stash/bag API (WeGame companion and website expose none).
Missing metadata tabs (17/18/19/21) are 1st-gen-incompatible empty tabs; `name=null` is expected.

### 8. `stash_tab` (PoE1 only)
`{game?, tab, snapshot?, limit? = 200}` → `{game:"poe1", snapshotId, tab, total, count, items}`. `game:"poe2"` → `isError`.

### 9. `passives`
`{game?, snapshot?, resolveNames? = true}`.
- PoE1 → allocated passive nodes resolved from local PoB `TreeData/3_30/tree.lua`: `{game:"poe1", snapshotId, nodeCount, hashes, hashesEx, ascendancy, masteryEffects, jewels, cluster, otherJewelData, nodes, rawPassivesAvailable, warnings}`.
- PoE2 → talent tree from local PoB-PoE2 `TreeData/0_5/tree.json`: `{game:"poe2", snapshotId, nodeCount, weaponSet1Count, weaponSet2Count, hashes, specialisations, skillOverrides, jewelData, questStats, nodes:[{id,name,stats,isNotable,isKeystone,isJewelSocket,isAttribute,ascendancyName?,chosenOption?}], weaponSet1, weaponSet2, ascendancy:{nodes,byAscendancy}, jewels, available, warnings}`.
Attribute-choice nodes are resolved via the snapshot `skill_overrides` (e.g. 1200 → 智慧 +5 Intelligence).

### 10. `history`
`{game?, itemKey?, name?, typeLine?, limit? = 100}`.
- PoE1 item filter → `{kind:"item", total, count, filters, events:[{..., from, to, fromLocation, toLocation}]}`; no filter → `{kind:"character", total, count, rows}` (level/gear timeline, newest first).
- `fromLocation` / `toLocation` (PoE1 only) resolve the item's real position at the event snapshot and its previous snapshot: `{kind, tabIndex?, tabName?, inventoryId?, slot?, x?, y?, w?, h?, icon?, locationText}` (`null` when the item/snapshot cannot be located). This answers "where did it move from/to" down to the stash cell.
- PoE2 item filter → `{game:"poe2", kind:"item", total, count, filters, events}` (appear/disappear/move between WeGame snapshots, no coordinates model); no filter → `{kind:"character", total, count, rows}`.

### 11. `warehouse_query` (PoE1 only)
`{game?, sql, limit? = 200}` → `{columns, rows, returned, total, truncated, maxRows}`.
- Read-only: a single `SELECT` / `WITH ... SELECT`; comments and internal `;` are rejected.
- Tables: `snapshots, characters, items, events, prices`.
- `game:"poe2"` → `isError` (PoE2 history is JSONL for now; use `history`).

### 12. `translate_names` (PoE1)
`{texts: string[]}` → `{results:[{input, en|null, kind}], unresolved, meta}`. CN→EN names (bases/uniques/gems) from the PoE1 translation cache; does not translate mod lines.

### 13. `fetch_snapshot` *(action)*
`{game?, characterName?, noStash?}`.
- `characterName`: PoE1 selects the pipeline character for this snapshot (`-CharacterName`); PoE2 selects one configured share-code role. Omitted = pipeline/global default (primary).
- `game:"poe1"` (default): `{ok, exitCode, timedOut, durationMs, snapshotId, counts, character, warnings, logTail}` — runs the PoE1 pipeline (POESESSID), 40–90 s. Index entry records `characterName/accountName/league` and updates `latestByCharacter`; `latest.txt` only moves for the primary character.
- `game:"poe2"`: `{game:"poe2", ok, snapshotId, characterName, counts, character, shareCodeUsed (masked), shareCodeReturned (masked), previousSnapshotId, durationMs, warnings}` — 7 WeGame API requests, 2–4 s, writes `poe2_cn/data/snapshots/<id>/`. Each share-code role gets its own `latestByCharacter` channel; rotated codes are persisted per character.
Both are disabled when `allowActions=false` / `POE1CN_ALLOW_ACTIONS=0`.

### 14. `report` *(action, PoE1)*
`{snapshot?, open?}` → regenerates the self-contained HTML report; `{ok, path, ...}` (20–30 s).

### 15. `pob_export` *(action, PoE1)*
`{snapshot?, characterName?, format?: "xml"|"json", open?}` → generates a PoB build file, publishes it into the PoB Builds folder when configured; `{ok, path, snapshotId, characterName, format, translatedPct, publishedTo, warnings, supplements, ...}` (20–40 s).
- `characterName` resolves the `latestByCharacter` channel when `snapshot` is omitted/`"latest"`; the resolved snapshot id is passed explicitly to the pipeline and returned.
- `supplements` reports the merge of the character side table: `{found, characterName, applied:{spectres, spectresTotal, customMods, configInputs}, skipped?, storedOnly:{animateGuardian, grafts, mercenary, reason}}`. Spectres become `<Spectre id="…"/>` **children of `<Build>`**; custom mods become a `<CustomModifierBlock enabled="true" title="Supplements">` **child of `<ConfigSet>`** with real newlines in its body; explicit config inputs stay typed `<Input>` children of `<ConfigSet>`. Both the pipeline copy and the published copy in the PoB Builds folder are merged. Animate Guardian gear is stored but **not** written yet (needs its own `<ItemSet title="Animate Guardian">` plus `skillMinionItemSet` on the gem). PoB parser pitfalls: see [`POB-XML-PITFALLS.md`](POB-XML-PITFALLS.md).

### 16. `import_bundle` *(action, PoE1)*
`{path}` → imports a browser-bookmarklet JSON bundle (`poe1cn-browser-export-*.json`) as a new PoE1 snapshot. Long-term first-class path: the bundle already carries `accountName / character / league`; the pipeline records them in the manifest + index entry and files the snapshot under that character's `latestByCharacter` channel (primary `latest.txt` is unchanged when importing an alt).
- Response adds `snapshotId, characterName, league, counts, latestByCharacter` (character/league parsed from the pipeline result, index used as fallback).

### 17. `sync_translate` *(action, PoE1, network)*
`{force?, offline?}` → refresh the PoE1 translation catalog (3 conditional GETs, normally 304).

### 18. `stash_map` (PoE1 only)
`{game?, snapshot?, tab?, includeEmpty?: boolean = true}` → `{game:"poe1", snapshotId, generatedAt, account, character, tabs:[{index,name,type,colour,colourHex,quad,rows,cols,layoutType:"grid"|"special",bounds:{rows,cols},itemCount,items:[{itemKey,x,y,w,h,icon,frameType,rarity,name,typeLine,stackSize,tabIndex,tabName,modsText,locationText}]}], equipment:[{slot,slotLabel,itemKey,name,typeLine,rarity,icon,...,locationText}], inventory:{rows,cols,extraColumns,gold,items:[...]}, counts:{tabs,tabsReturned,stashItems,equipment,inventoryItems}, rawStatus, warnings}`.
- Grid layout for a front-end: normal/premium tabs are 12×12, quad tabs 24×24; special tabs (currency/essence/fragment/gem/unique/...) keep their own layout coordinates and are marked `layoutType:"special"` with `bounds` (do not clip them to 12×12).
- `tab` filters by index or name substring; `includeEmpty=false` drops empty tabs. `game:"poe2"` → `isError` (no PoE2 stash API).

### 19. `render_stash_html` (PoE1, presentation)
`{game?, snapshot?, tab?, includeEmpty?: boolean = true, open?: boolean = false}` → writes a self-contained interactive HTML page (`reports/stash-view-<snapshot>.html` and `reports/latest-stash.html`) and returns `{ok, snapshotId, path, latestPath, bytes, counts:{tabs,stashItems,bagItems,equipment,quadTabs}, url, urlBase, port, warnings}`.
- The page shows equipment slots, the inventory bag and every stash tab as a real grid with item footprints (w×h), rarity colours, icons, tab metadata, search and click-to-inspect coordinates/mods.
- `url` is a loopback address (default `http://127.0.0.1:5862/latest-stash.html`) served from `<pipelineRoot>/reports`; use it with the DSH sidebar browser (`sidebar_open` with that URL) or a normal browser. DSH's file preview shows `.html` as source by design, so a URL is required for rendering.
- `open=true` launches the default browser; `game:"poe2"` → `isError`. Does not touch the network.

### 20. `render_character_html` (PoE2, presentation)
`{game?: "poe2"|"poe1", snapshot?, open?: boolean = false}` → renders the PoE2 character from the latest WeGame snapshot into a self-contained interactive HTML page (`reports/character-view-<snapshot>.html` and `reports/latest-character.html`) and returns `{ok, snapshotId, path, latestPath, bytes, counts:{equipment,skills,jewels,talentNodes,weaponSet1,weaponSet2,ascendancyNodes,socketedItems,grantedSkills,supports,graphNodes,graphEdges}, character, talentGraph, warnings, url, urlBase, port}`.
- Sections: equipment slot cards (icons/rarity/mods/socketed jewels+rune badges), 15 skill groups (gem sockets, levels, support gems, expandable gem tab pages), 6 passive-tree jewels, a simplified allocated-talent SVG (allocated nodes + one-hop context, notable/keystone/ascendancy/weapon-set colouring) plus grouped lists, and a clear note that PoE2 has no public stash API.
- `url` is a loopback address served from `<pipelineRoot>/reports` (same server as `render_stash_html`), suitable for the DSH sidebar browser. `game:"poe1"` → `isError` (use `render_stash_html`).
### 21. `character_supplement_get` (local, both games)
`{game?, characterName?, snapshot?}` → reads the side table of facts the cloud API cannot return.
- Keyed by `(game, characterName)`; `characterName` defaults to the character in `snapshot` (default: latest snapshot).
- Returns `{schema, game, characterName, updatedAt, entities:{spectres:[{id,name?}], animateGuardian:[{slot,itemText?}], grafts[], mercenary}, customMods, configInputs, file, empty}`.
- `empty: true` when nothing has been saved yet (an empty table is not an error).

### 22. `character_supplement_set` (local, both games)
`{game?, characterName?, snapshot?, entities?, customMods?, configInputs?}` → partial upsert; omitted sections keep their stored value.
- `entities.spectres` are PoB minion ids (`Metadata/Monsters/...`); the id must exist in PoB's spectre data or PoB drops the entry. They are written as `<Spectre>` children of `<Build>` (not `<PathOfBuilding>`).
- `customMods` is free-form PoB modifier text (one per line), written as the body of `<CustomModifierBlock enabled="true" title="Supplements">` inside `<ConfigSet>`; real newlines are kept (never `&#10;`, which PoB cannot decode). `configInputs` are typed `string`/`number`/`boolean` `<Input>`s.
- Storage: `<cacheDir>/supplements/<game>/<character>.json`. Snapshots never touch it. See [`POB-XML-PITFALLS.md`](POB-XML-PITFALLS.md).

### 23. `characters_list` (local, both games)
`{game?}` → `{game:"poe1"|"poe2", accountName, characters:[{name, level, class, league, lastLoginTime, latestSnapshotId, hasSnapshot, primary?, shareCodeMasked?}], count, latestSnapshotId, latestByCharacter, source}`.
- PoE1: all characters on the account from the newest snapshot's `raw/characters.json` (account-wide) plus any per-character index channels; does not require network.
- PoE2: every configured share-code role — primary (`poe2.characterName` + `poe2.shareCode`/`share_code.txt`) plus `poe2.shareCodes` dictionary entries (`{ "<characterName>": "<shareCode>" }`). Full share codes are never returned (masked only). Each role's latest snapshot comes from `latestByCharacter`.
- Use a returned `name` as `characterName` in `fetch_snapshot`, `pob_export` and `character`.

## Resources (6)

- `poe1cn://status` — PoE1 pipeline status JSON.
- `poe1cn://snapshot/latest/summary` — latest PoE1 `normalized/summary.json`.
- `poe1cn://report/latest` — latest PoE1 report HTML (text/html) when present.
- `poe1cn://schema/warehouse` — PoE1 warehouse tables/columns JSON.
- `poe2cn://status` — PoE2 store/talent status JSON.
- `poe2cn://snapshot/latest/summary` — latest PoE2 normalized summary JSON.

## PoE2 semantics and limits

- **Data source**: public WeGame companion API
  `https://www.wegame.com.cn/api/v1/wegame.pallas.poe2.Profile/<Endpoint>?share_code=...&from_src=poe2_helper&area=0&openid=&role_id=`;
  endpoints `GetRoleInfo, GetSkills, GetEquipments, GetJewels, GetTalentTree, GetRoleProfile, GetRoleSummary`.
  No login, no POESESSID; the share code comes from the WeGame character share link
  ("人物链接") and is stable, though the API returns a rotated code on each fetch.
- **Store**: `poe2_cn/data/snapshots/<YYYYMMDD-HHmmss>/raw/*.json` + `normalized/{summary,items}.json`,
  index (`snapshots` + `latestByCharacter`)/latest/history JSONL. Items flatten to 15 equipment + 15 socketed + 6 tree jewels
  (counts depend on the character/league).
- **Multi-role share codes**: configure `poe2.shareCodes = { "<characterName>": "<shareCode>" }` in `config.json`
  (or `POE2_SHARE_CODES` JSON env). `fetch_snapshot {game:"poe2", characterName}` fetches that role;
  `characters_list {game:"poe2"}` lists the dictionary; each role has its own `latestByCharacter` channel.
  Rotated codes are stored under `poe2_cn/data/share_codes/<character>.txt`; the primary uses `data/share_code.txt`.
- **No stash/bag**: `stash_tabs`/`stash_tab` with `game:"poe2"` always error; there is no
  public PoE2 stash API anywhere (the website only has the trade2 market).
- **No PoE2 warehouse SQL** yet: use `history` for local changes.
- **Talent names** come from the local PoB-PoE2 `TreeData/0_5/tree.json`
  (4914 nodes, 431 ascendancy nodes, 8 classes); without it, `passives` PoE2 still
  returns hashes but no names, with a warning.
- **PoE2 item names/stats stay Chinese** (same as the game/API); no CN→EN mod translation yet.
- Reference data (2026-12-03): character `黄瓜不` Lv98 `Gemling Legionnaire`,
  league `周年庆巅峰挑战`, 107 tree points + 23/24 weapon-set points.

## CLI flags (non-MCP usage)

- `node src/index.mjs` — serve MCP over stdio.
- `--selftest` — print JSON checks (PoE1 config/data/snapshot/warehouse/tree/translate + PoE2 store/talent), exit 0/1.
- `--render-stash` — render one PoE1 snapshot now (prints JSON incl. `path` and loopback `url`).
- `--render-character` — render one PoE2 snapshot now (prints JSON incl. `path` and loopback `url`).
- `--serve-reports` — start the loopback report server (default port from `htmlServerPort`, 5862) and keep it running for the DSH sidebar browser; `<pipelineRoot>/reports` only.
- `--fetch-poe2` — fetch one PoE2 snapshot now (prints `{ok, snapshotId, counts, character}`, writes `poe2_cn`).
- `--version`, `--help`.
