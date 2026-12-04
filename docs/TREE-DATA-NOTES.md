# TREE-DATA-NOTES

Notes on how `src/tree.mjs` reads the Path of Building passive tree and how
`src/translate.mjs` builds the CN -> EN name maps. Nothing here reaches the
network; only Node.js built-ins (`node:fs`, `node:path`, `node:crypto`,
`node:url`) are used.

## 1. Source data (verified 2026-12-02)

| item | value |
| --- | --- |
| Passive tree Lua | `D:\PoeCharm\PathOfBuildingCommunity-Portable\TreeData\3_30\tree.lua` |
| File size / lines | 2,189,604 bytes / 93,977 lines (CRLF, pure ASCII) |
| `tree` field | `"Default"`, resolved version folder `3_30` |
| Tree nodes | 3,468 (`["nodes"]` at line 13,593 .. 93,970) |
| Node stats lines | 5,069 (1027 notables, 57 keystones, 60 jewel sockets, 353 masteries) |
| Mastery effect entries | 1,837 extra effect records on 315 mastery nodes |
| Groups | 876 total = 869 positional groups + 7 keyed groups with large explicit ids |
| Classes / ascendancies | 7 classes, 21 class ascendancies + 16 alternate ascendancies = 37 |
| Nodes with `ascendancyName` | 565 (values are PoB ascendancy ids, not always the display name) |
| Snapshot used by tests | `20261202-124925` (116 allocated node hashes, 17 equipment, 7 tree jewels) |
| Translation cache | `<pipelineRoot>\data\translate\cache\{base,unique,gem}.txt` (`textmap-1`, LF, no BOM) |
| PoeCharm CSV fallback | `D:\PoeCharm\Data\Translate\zh-rCN\*.txt.csv` (UTF-8, CRLF, no header, `EN,CN`) |

### Top-level sections in `tree.lua`

```
alternate_ascendancies   line 7
classes                  line 229
constants                line 544   (skipped)
groups                   line 579
jewelSlots               line 13,527 (skipped)
max_x max_y min_x min_y  line 13,589 (skipped)
nodes                    line 13,593
points                   line 93,971 (skipped)
tree                     line 93,975 (skipped)
```

`src/tree.mjs` reads only `alternate_ascendancies`, `classes`, `groups` and
`nodes`; the other values are skipped token-wise without being materialised.

### Lua features that actually occur in the file

- keyed tables `["name"] = ...` and numeric keys `[10016] = {...}`
- positional arrays (`stats`, `in`, `out`, `orbits`, class list, ...)
- 198 backslash-newline string continuations (flavour text)
- only 4 escaped characters besides continuations: `\"`
- booleans (`isNotable`, `isKeystone`, ...), no `nil`, no long strings, no
  semicolons/hex/exponents of consequence (the parser supports them anyway)

`groups` is *not* a plain array: after the 869 positional groups the file has
7 entries keyed by large ids (`[25519]`, `[37841]`, `[44472]`, `[50933]`,
`[56600]`, `[60495]`, `[63033]`). Nodes reference these via `node.group`, e.g.
node 52435 `Indomitable Resolve` has `group = 25519`. Therefore `loadTree()`
returns `groups` as a `Map<number, group>` keyed by the exact integer a node's
`group` field uses. Every `node.group` from the real tree resolves (3,066
nodes checked, 0 dangling).

## 2. `src/tree.mjs`

### Parser

`LuaTableParser` + `parseLuaSections(text, keys)` implement a tolerant Lua
table-subset parser:

- tables in array / keyed / mixed form
- double- and single-quoted strings with Lua escapes: `\" \\ \n \r \t \a \b
  \f \v`, backslash-newline continuation (yields a newline, Lua semantics),
  `\z`, `\ddd`, `\xHH`, `\u{XXXX}`
- long-bracket strings and comments (`[[...]]`, `[==[...]==]`)
- line comments `-- ...`
- decimal and (negative) hex numbers, `true`/`false`/`nil`
- errors carry the source line: `Lua parse error near line N: ...`

`parseLuaTable(text)` is exported for tests/ad-hoc inspection and parses a
whole Lua table. `parseLuaSections` is what `loadTree()` uses.

### Projection

`loadTree(cfg, {refresh?})` returns:

```
{
  version: "3_30",
  source: "<absolute path to tree.lua>",
  nodes: Map<number, node>,
  groups: Map<number, {id, x, y, orbits, nodes, background?, backgroundHalf?, isProxy?}>,
  classes: [ {name, base_str, base_dex, base_int, ascendancies: [{id, name, flavourText, ...}]} ],
  ascendancies: [ {id, name, class, alternate} ],
  counts: {nodes, stats, notables, keystones, jewelSockets, masteries, groups, classes, ascendancies},
  loadedFromCache: boolean,
  cachePath, loadedAt, ms
}
```

`node` is introspectable, JSON-safe and contains exactly the contract fields
plus mastery effect data:

```
{id, name, stats: string[], isNotable, isKeystone, isJewelSocket, isMastery,
 group, orbit, orbitIndex, ascendancyName?, masteryEffects?}
```

- `masteryEffects` is only present on mastery nodes:
  `[{effect: number, stats: string[]}]`. The snapshot gives allocated mastery
  selections as `{nodeHash: effectId}`, so the passives tool can resolve the
  selected effect's English stats with this field.
- `ascendancyName` is the PoB id (e.g. `Raider`). In the 3_30 data the
  display name can differ (Raider's display name is `Warden`), but nodes use
  ids, and `ascendancies[]` carries both id and name.
- `group` of `null`/`0` never happens for real nodes; `group` values may be
  large keyed ids (see above), not just 1..869.

`resolveNodes(cfg, ids)` -> array in input order; unknown ids become
`{id, missing: true}` (plus `error` when the tree file itself cannot be read).
It never throws: a missing/invalid `tree.lua` only yields missing entries.

`treeStatus(cfg)` -> `{ok, version, source, nodeCount, cached, loadedAt, ms}`;
returns `ok:false` with `error` instead of throwing.

### Cache

- Path: `<cacheDir>/tree-3_30.json` (`cacheDir` resolved like `config.mjs`:
  absolute kept, relative resolved against the project root; `cache/` is
  gitignored).
- Fingerprint: `format + version + resolved source path + source size +
  source mtimeMs`. Any mismatch (or a `JSON.parse`/format failure) triggers a
  full re-parse; the cache is rewritten atomically (`.tmp-<pid>` + rename).
- Measured on this machine: cold parse ≈ 180-210 ms (budget 5 s), cache hit
  ≈ 10-15 ms (budget 300 ms), cache file 1,098,309 bytes.
- Cache write failures are ignored (read-only cache dirs still work).

## 3. `src/translate.mjs`

### Sources and precedence

1. Pipeline table cache (higher priority):
   `<pipelineRoot>\data\translate\cache\base.txt|unique.txt|gem.txt`.
   Format is `textmap-1`: one `CN=EN` line per entry (LF, no BOM, no header).
   Backslashes in EN values are doubled by the writer and are unescaped here.
   If any key is not representable with `=`, that whole file becomes
   `CN<TAB>EN`; the reader detects this and switches parser.
2. PoeCharm CSV fallback (fills gaps only):
   `Items_Armour/Weapons/Accessories/Jewels/Flasks.txt.csv`,
   `Uniques.txt.csv`, `Items_Gems.txt.csv`, `Gems_data.txt.csv`.
   Two columns, no header: `EN,CN` (quoted when needed, CRLF, optional BOM).

`loadNameMaps(cfg, {refresh?})` merges them into three `Map<string,string>`
(`base`, `unique`, `gem`) and caches the result as
`<cacheDir>/translate-names.json` (fingerprint = every candidate source file's
path + size + mtime, including files that are currently missing). Measured:
cold build ≈ 70-95 ms, cache hit ≈ 13-22 ms, cache file 298,553 bytes.

Map sizes after normalisation: `base=3982`, `unique=1879`, `gem=2506`. The
pipeline cache files themselves contain more *lines* (3987/1885/2775) because
the pipeline stores both normalised and raw aliases; folding full-width and
half-width keys onto one normalised key merges those aliases (they carry the
same translation).

### Normalisation and lookup rules

`normalizeCn(text)`: NFKC + collapse whitespace + trim (converts full-width
`（）：，` to ASCII, handles full-width/half-width mixes).

Gem keys are stored in several forms so callers can pass the in-game name:
exact normalised key, suffix-stripped key (both `(辅)` = support and
`(强辅)` = awakened support, in either width), and a trailing-space form such
as `永恒祝福 （辅）` (normalisation trims inside the suffix strip).

`translateText(maps, text)` -> `{input, en, kind}`:

1. if the input ends with a gem support suffix, gem map first (so
   `虚空操纵（辅）` -> `Void Manipulation`, kind `gem`);
2. unique map;
3. base map;
4. gem map (plain gem names such as `钢铁之肤`).

Ordering note: the pipeline's base map also contains unique item names
(1,503 shared keys), so unique is checked before base to keep
`kind`/translations correct for unique names. Pure base names still report
`kind:"base"`. A name that is genuinely both a base and a unique resolves as
`unique` (ambiguity is inherent in the source CSVs).

`translateTexts(cfg, texts)` -> `{results, unresolved, meta}` where
`unresolved` is the list of input strings with no translation and `meta`
carries `counts`, `sources`, `loadedAt`, `loadedFromCache`, `ms`,
`translated`, `total`.

`translateStatus(cfg)` -> `{ok, counts, sources, loadedAt, cached, ...}`;
never throws.

### Verified examples (real snapshot 20261202-124925)

- 24/24 equipment + tree-jewel base types translate, all `kind:"base"`
  (17 equipment items + 7 tree jewels; includes `蛛丝之袍` -> `Spidersilk Robe`,
  `苍白之凝珠宝` -> `Hypnotic Eye Jewel`).
- 27/27 gems socketed in the character's gear translate, all `kind:"gem"`
  (`虚空操纵（辅）` -> `Void Manipulation`, `永恒祝福 （辅）` ->
  `Eternal Blessing`, `特拉特斯之虚空刀雨` -> `Bladefall of Trarthus`).
- Foulborn unique `秽生血誓` -> `{en: null, kind: null}` (it is not in the
  CSVs, so this is the expected unresolved result, no exception).

### Known translation gaps / limitations

- `提高暴击几率（辅）` (Increased Critical Strikes) is **unresolved**: the
  PoeCharm CSV names the gem `提高暴击（辅）`, which does not strip to a known
  key. This is a source-data naming mismatch, not a parser bug; other
  suffix-only gaps behave the same way.
- Foulborn uniques are deliberately unresolved (no CN -> EN entry exists).
- Only names are translated. Mod lines and stat descriptions are handled by the
  pipeline/other modules, not here.
- Gem suffix stripping only knows the support (`辅`) and awakened-support
  (`强辅`) suffixes; unknown parenthesised suffixes are not stripped.
- Both modules are read-only apart from their own JSON cache files under
  `<cacheDir>`; nothing outside the project is written.

## 4. Verification

```
cd E:\worksrc\PathOfBuildingCommunity\_bdanalysis\poe-character-mcp
node test/tree-unit.mjs
```

Covers: cold parse + cache hit, node/group/class/ascendancy counts, parser
escape/continuation/error-line cases, `resolveNodes` with unknown ids and a
missing tree directory, real snapshot 5-node name+stats resolution, cold/hit
budgets for both caches, translate 24/24 bases, 27/27 socketed gems, Foulborn
null, gem suffix handling, and ASCII-only sources.

Expected tail (this machine):

```
SUMMARY
  checks        : 57 total, 57 passed, 0 failed
  tree          : nodes=3468 groups=876 classes=7 ascendancies=37 stats=5069
  perf.tree     : cold parse=210.9 ms, cache hit=13.2 ms
  perf.translate: cold build=72.7 ms, cache hit=13.5 ms
  result        : PASS (exit 0)
```

### Task-text deviations worth knowing

- The task description said "tree node count > 30000"; the real PoB 3_30
  `tree.lua` contains 3,468 node tables (a PoE passive tree has ~3.5k nodes,
  not 30k). The parser reads every node in the file; the unit test asserts
  `> 3000` and records the actual 3,468.
- Because of alias folding (see map sizes above), merged map sizes are slightly
  lower than the pipeline's raw line counts; no distinct CN spelling is lost.
