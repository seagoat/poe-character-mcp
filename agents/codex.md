# Codex CLI 接入 poe-character-mcp

PoE1 + PoE2 统一角色数据 MCP（stdio）：20 个工具（含 render_stash_html / render_character_html 可视化）+ 6 个资源；DSH 侧 serverName 为 `poe_character`。

## 方式 A：命令行注册

```powershell
codex mcp add poe_character -- node E:/worksrc/PathOfBuildingCommunity/_bdanalysis/poe-character-mcp/src/index.mjs
```

带环境变量（只读模式，禁用 5 个 action 工具）：

```powershell
codex mcp add poe_character --env POE1CN_ALLOW_ACTIONS=0 -- node E:/worksrc/PathOfBuildingCommunity/_bdanalysis/poe-character-mcp/src/index.mjs
```

## 方式 B：编辑 `~/.codex/config.toml`

```toml
[mcp_servers.poe_character]
command = "node"
args = ["E:/worksrc/PathOfBuildingCommunity/_bdanalysis/poe-character-mcp/src/index.mjs"]
startup_timeout_sec = 30
tool_timeout_sec = 240

[mcp_servers.poe_character.env]
# 需要 action 工具时删掉这一行（或在 shell 里显式 export POE1CN_ALLOW_ACTIONS=1）
POE1CN_ALLOW_ACTIONS = "0"
```

字段对应关系：`startup_timeout_sec` ↔ `startupTimeoutMs=30000`，`tool_timeout_sec` ↔
`toolCallTimeoutMs=240000`。**fetch_snapshot / report / pob_export / import_bundle / sync_translate
是 action 工具，PoE1 单次 30–120 s；fetch_snapshot(game="poe2") 走公开 WeGame API 约 2–4 s**——
超时给足；12 个只读工具不受影响。

## 工具与资源（17 / 6）

- 只读（12）：`status`、`snapshots_list`、`character`、`skills`、`items_search`、`item_get`、
  `stash_tabs`、`stash_tab`、`passives`、`history`、`warehouse_query`、`translate_names`。
- action（5）：`fetch_snapshot`、`report`、`pob_export`、`import_bundle`、`sync_translate`；
  `POE1CN_ALLOW_ACTIONS=0` 时仍列出，但调用返回 `isError`（"Actions are disabled"）。
- 6 个 resource：`poe1cn://status`、`poe1cn://snapshot/latest/summary`、`poe1cn://report/latest`、
  `poe1cn://schema/warehouse`、`poe2cn://status`、`poe2cn://snapshot/latest/summary`。
- 参数与返回结构：`docs/TOOL-CONTRACT.md`。

## PoE1 / PoE2

- 共享工具都接受 `game: "poe1" | "poe2"`（默认 `poe1`）。
- PoE1：网页数据快照，有仓库/`warehouse_query`/中英翻译；`fetch_snapshot` 需要 pipeline 的 POESESSID。
- PoE2：WeGame 伴侣 API 快照，无 stash/背包（`stash_*` 报错）、`warehouse_query` 暂不支持、
  `passives` 返回 talent 节点；`fetch_snapshot(game="poe2")` 是公开 API 快速抓取（2–4 s）。

## 验证

```powershell
cd E:\worksrc\PathOfBuildingCommunity\_bdanalysis\poe-character-mcp
node src/index.mjs --selftest   # 非 MCP 自检：配置/快照/仓库/树数据/翻译/PoE2 状态
node test/mcp-smoke.mjs         # 端到端协议测试（17 工具 + 6 资源 + 错误路径）
node test/unit.mjs              # 模块级单测（PoE1 + PoE2）
```
