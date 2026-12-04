![poe-character-mcp](preview.svg)

# poe-character-mcp connection

This configuration-only bundle registers the local **poe-character-mcp** server with the
DSH MCP client. It adds no Host or Client code of its own. The server is a
**unified Tencent-CN character-data MCP** covering both games:

- **PoE1** (`poe.game.qq.com` pipeline, POESESSID in `session.txt`):
  character, equipment, inventory, stash tabs, passives, history, warehouse SQL.
- **PoE2** (public WeGame companion share-link API, no login):
  role, equipment, skills, tree jewels, talent tree, history. PoE2 has no
  public stash/bag API.
- Action tools: `fetch_snapshot` (both games), `report`, `pob_export`,
  `import_bundle`, `sync_translate` (PoE1).

Shared tools take `game: "poe1" | "poe2"`; PoE2-specific state is exposed in
`status.poe2`.

## Server project

`E:\worksrc\PathOfBuildingCommunity\_bdanalysis\poe-character-mcp`

PoE1 data: `_bdanalysis/poe1_cn` (snapshots, warehouse SQLite, translation cache).
PoE2 data: `_bdanalysis/poe2_cn` (WeGame snapshots + history).
The POESESSID stays in the pipeline `session.txt`; the server never returns it.
