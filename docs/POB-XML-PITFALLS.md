# PoB XML parser pitfalls (v2.69.0)

Two silent-failure traps hit character supplements exported by this MCP. Both were
reproduced against the shipped PoB sources; neither produces an error dialog — the
supplement is simply ignored.

## A. `&#10;` is not decoded by PoB's XML reader

`PathOfBuilding/runtime/lua/xml.lua` (v2.69.0) only has five entities:

```lua
local entTbl = {["lt"] = "<", ["gt"] = ">", ["amp"] = "&", ["apos"] = "'", ["quot"] = '"'}
return (content:gsub("&(.-);", function (ent)
    return entTbl[ent] or ""
end))
```

Any other `&name;` is replaced by the empty string. So `<Input name="customMods" string="line1&#10;line2"/>`
becomes `line1line2` (or worse), and the old attribute-based custom-mod path silently does nothing.

**Correct form** — PoB's native custom-mod block, read by `src/Classes/ConfigTab.lua` (`node[1]` is the
body text; `title`/`enabled` are attributes). Put it inside a `<ConfigSet>` and use **real newlines**;
only escape `<`, `>`, `&` (and quotes in attributes):

```xml
<ConfigSet id="1" title="Default">
	<CustomModifierBlock enabled="true" title="Supplements">10% increased Damage
+5 to Level of all Skill Gems</CustomModifierBlock>
	<Input name="enemyLevel" number="85"/>
</ConfigSet>
```

Do **not** body-encode the newline as `&#10;`. PoB also accepts a top-level
`<CustomModifierBlock>` (ConfigTab.lua:890-904), but the canonical save format and our exporter put it
inside the active `<ConfigSet>`.

## B. `<Spectre>` must be inside `<Build>`, not `<PathOfBuilding>`

`PathOfBuilding/src/Modules/Build.lua`:

```lua
function buildMode:Load(xml, fileName)
    ...
    for _, child in ipairs(xml) do
        if child.elem == "Spectre" then
            if child.attrib.id and data.minions[child.attrib.id] then
                t_insert(self.spectreList, child.attrib.id)
            end
        ...
```

`buildMode:Load(xml)` receives the `<Build>` element, so a `<Spectre>` placed directly under
`<PathOfBuilding>` is never visited and is silently dropped. Correct layout:

```xml
<PathOfBuilding>
	<Build className="Witch" level="94">
		<Spectre id="Metadata/Monsters/PerfectForestWarrior"/>
		<Spectre id="Metadata/Monsters/DancingSword"/>
	</Build>
	...
</PathOfBuilding>
```

The ID must exist in PoB's minion data (`data.minions[id]`), otherwise the entry is filtered out by PoB.

## What this project does now

`src/supplement.mjs` `applySupplementToXml()`:

- removes any `<Spectre …/>` nodes (including legacy root-level ones) and rewrites the supplement's
  spectre list as direct children of the first `<Build>`; self-closing `<Build/>` is expanded;
- removes the legacy `<Input name="customMods">` and any existing `title="Supplements"` block, then
  writes a single `<CustomModifierBlock enabled="true" title="Supplements">` inside the first
  `<ConfigSet>` with raw newlines; self-closing `<ConfigSet/>` is expanded;
- escapes only XML-special characters in the block body (`&`, `<`, `>`); strings stay strings;
- is idempotent (merging twice yields byte-identical XML) and uses `merged !== original` to decide
  whether to write the file.

Tests: `node test/supplement-unit.mjs` covers placement, raw newlines, no `&#10;`, legacy repair,
replacement semantics, self-closing elements and idempotency.

## Verification method

PoB has no headless CLI on this machine, so verification is static against the shipped Lua sources plus
XML structural assertions in tests. The merge was additionally run against the real pipeline export
`_bdanalysis/poe1_cn/pob/叁翼丝瓜.xml`, then parsed with the .NET XML parser:
`PathOfBuilding/Build` had 2 `Spectre` children, `PathOfBuilding` had none, the `ConfigSet` child list was
`CustomModifierBlock, enemyIsBoss, enemyLevel`, and `CustomModifierBlock.InnerText` still contained the
literal newline (no `&#10;`). The second merge was byte-identical (idempotent).

The source references above are the authority for v2.69.0; the portable 2.68-era client ships the same
`lua/xml.lua` decoder. If PoB upgrades, re-check `runtime/lua/xml.lua`, `src/Modules/Build.lua`
(`buildMode:Load`) and `src/Classes/ConfigTab.lua` (`CustomModifierBlock`).
