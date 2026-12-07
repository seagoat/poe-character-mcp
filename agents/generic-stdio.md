# 通用 MCP stdio 接入（任何客户端 / 自己实现 JSON-RPC）

`poe-character-mcp` 是一个标准 MCP stdio 服务器：客户端拉起子进程，用换行分隔的 JSON-RPC 2.0 消息
在 stdin/stdout 上通信。服务器**不依赖 DSH、不读 MCP 客户端状态**；暴露 **23 个工具 + 6 个资源**，
统一覆盖 **PoE1（国服网页数据流水线）与 PoE2（WeGame 伴侣 API 快照）** 两种角色数据。

- serverName（DSH 侧）：`poe_character` → 工具名 `mcp__poe_character__<tool>`
- 传输：stdio；stdout 只走协议，诊断信息全部写 stderr
- server 自报身份：`poe-character-mcp`（version 见 `node src/index.mjs --version`）

## 启动契约

```text
command : node
args    : ["E:/worksrc/PathOfBuildingCommunity/_bdanalysis/poe-character-mcp/src/index.mjs"]
cwd     : E:/worksrc/PathOfBuildingCommunity/_bdanalysis/poe-character-mcp   # 用来找 config.json
```

- **stdout 只走协议**（一帧一行），不要往 stdout 打印任何调试文本；日志都在 stderr。
- Windows 上 `node` 请写绝对路径或用 `C:\Program Files\nodejs\node.exe`，避免客户端 PATH 不同。
- 进程随 stdin EOF 退出；客户端断开后不应残留孤儿进程。
- 配置文件：项目根目录 `config.json`（见 `config.example.json`），可用环境变量覆盖。

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `POE1CN_ROOT` | 覆盖 PoE1 pipeline 根目录（默认取 `config.json` 的 `pipelineRoot`，即 `_bdanalysis/poe1_cn`） |
| `POE1CN_TREE_DIR` | 覆盖 PoE1 PoB 天赋树数据目录（`TreeData/3_30`） |
| `POE1CN_CSV_DIR` | 覆盖 PoeCharm 翻译 CSV 目录（翻译 fallback） |
| `POE1CN_CACHE_DIR` | 覆盖本地缓存目录（树/翻译 JSON 缓存） |
| `POE1CN_PS` | 覆盖执行 action 的 PowerShell 可执行文件（默认 `powershell.exe`） |
| `POE1CN_ALLOW_ACTIONS` | `0` = 禁用 5 个 action 工具（仍出现在 tools/list，调用返回 `isError`） |
| `POE1CN_ACTION_TIMEOUT_MS` | 单个 action 子进程超时（ms，默认 240000） |
| `POE1CN_MAX_ROWS` | 查询/列表类工具的行数上限（默认 500） |
| `POE2_ROOT` | 覆盖 PoE2 快照存储根目录（默认 `_bdanalysis/poe2_cn`） |
| `POE2_TREE_DIR` | 覆盖 PoE2 天赋树数据目录（PoB-PoE2 `TreeData/0_5`） |
| `POE2_SHARE_CODE` | 覆盖 WeGame 分享码（默认取 `config.json` 的 `poe2.shareCode`，轮换后写 `data/share_code.txt`） |
| `POE2_LEAGUE` | 覆盖 PoE2 赛季名 |
| `POE2_ENABLED` | `0` = 关闭 PoE2 功能（相关工具/资源返回明确错误） |

## 超时（强烈建议）

| 客户端字段 | 建议值 |
| --- | --- |
| `startupTimeoutMs` / `startup_timeout_sec` | `30000` / `30` |
| `toolCallTimeoutMs` / `tool_timeout_sec` | **`240000` / `240`** |

5 个 action 工具中，PoE1 的 fetch_snapshot / report / pob_export / import_bundle / sync_translate
会 shell 出 PowerShell 跑 `PoE1CN.ps1`，单次 30–120 s 属正常；PoE2 的 `fetch_snapshot(game="poe2")`
只调公开 WeGame 伴侣 API（约 2–4 s）。12 个只读工具都是本地毫秒级读取，不受影响。

## 最小 JSON-RPC 帧（用于自测 harness）

```jsonc
// → stdin（一帧一行；实际协议会自动协商 protocolVersion）
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"0.0.1"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"status","arguments":{}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"character","arguments":{"game":"poe2"}}}
{"jsonrpc":"2.0","id":5,"method":"resources/list","params":{}}
{"jsonrpc":"2.0","id":6,"method":"resources/read","params":{"uri":"poe1cn://status"}}
{"jsonrpc":"2.0","id":7,"method":"resources/read","params":{"uri":"poe2cn://snapshot/latest/summary"}}
```

工具成功结果是 `content: [{type:"text", text:"<JSON>"}]`；出错时 `content[0].text` 是可读错误消息且
`isError: true`。`tools/list` 返回 23 个工具，`resources/list` 返回 6 个资源。

## 工具与资源（17 / 6）

**只读（12）**：`status`、`snapshots_list`、`character`、`skills`、`items_search`、`item_get`、
`stash_tabs`、`stash_tab`、`passives`、`history`、`warehouse_query`、`translate_names`。

**action（5）**：`fetch_snapshot`、`report`、`pob_export`、`import_bundle`、`sync_translate`
（`POE1CN_ALLOW_ACTIONS=0` 时仍列出，但调用报 "Actions are disabled"）。

**资源（6）**：`poe1cn://status`、`poe1cn://snapshot/latest/summary`、`poe1cn://report/latest`、
`poe1cn://schema/warehouse`、`poe2cn://status`、`poe2cn://snapshot/latest/summary`。

## PoE1 / PoE2 语义

共享工具（`snapshots_list` / `character` / `skills` / `items_search` / `item_get` / `stash_tabs` /
`stash_tab` / `passives` / `history` / `warehouse_query` / `fetch_snapshot`）都接受
`game: "poe1" | "poe2"`，**默认 `poe1`**。

| 能力 | PoE1（网页数据，`poe.game.qq.com`） | PoE2（WeGame 伴侣 API） |
| --- | --- | --- |
| 快照来源 | 本地 pipeline 快照（`data/snapshots/`） | 本地 WeGame 快照（`poe2_cn/data/snapshots/`，分享码轮换） |
| 角色 | name/level/class/league/gold/装备/插槽宝石/天赋 | 角色等级/职业/赛季 + 装备 + 技能组 + 树珠宝 + 天赋节点 |
| 仓库 | ✅ `stash_tabs` / `stash_tab` | ❌ 无公开接口：`stash_*` 调用返回 `isError` |
| 树 | `passives`（PoB 3_30 节点名/属性 + 星团） | `passives` = talents（PoB-PoE2 0_5 解析，107 节点/双武器组） |
| `warehouse_query` | ✅ 只读 SQL（5 张表） | ❌ 暂无表：返回 `isError`，请用 `history` |
| `history` | 本地 JSONL（角色/物品） | 本地 JSONL（角色/物品） |
| `translate_names` | ✅ 中英名称 | ➖ 仅 PoE1 |
| `fetch_snapshot` | 40–90 s，需 `session.txt` 里的 POESESSID | 2–4 s，公开 API，无需登录 |

一个典型调用顺序：`status`（看 PoE1+PoE2 两侧状态）→ `snapshots_list {game}` → `character {game}` /
`skills {game}` → `items_search` / `stash_tab`（仅 PoE1）→ 需要历史时 `history`（PoE2）或
`warehouse_query`（PoE1）。

## DSH 配置片段

DSH 用 `@deepseek-ai/dsh-mcp-client` 拉起服务器，注册到 profile 的 `cordis.patch.yml`（或做成配置-only bundle）：

```yaml
- insert:
    - id: mcp-poe-character
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: poe_character
        transport: stdio
        command: 'C:\Program Files\nodejs\node.exe'
        args:
          - 'E:\worksrc\PathOfBuildingCommunity\_bdanalysis\poe-character-mcp\src\index.mjs'
        cwd: 'E:\worksrc\PathOfBuildingCommunity\_bdanalysis\poe-character-mcp'
        failOnStartupError: true
        toolCallTimeoutMs: 240000
        startupTimeoutMs: 30000
```

DSH 里的工具名是 `mcp__poe_character__<tool>`。更完整的 DSH 接入（配置-only bundle / plugin_manager）
见 `docs/INTEGRATION.md`。

## 自测

```powershell
cd E:\worksrc\PathOfBuildingCommunity\_bdanalysis\poe-character-mcp
node src/index.mjs --selftest      # 不走协议：配置/快照/仓库/树数据/翻译/PoE2 状态 JSON
node test/mcp-smoke.mjs            # 端到端：拉起 stdio，断言 17 工具 + 6 资源 + 错误路径
node test/unit.mjs                 # 直接 import src/*.mjs 的模块级单测（PoE1 + PoE2）
node src/index.mjs --fetch-poe2    # 可选：抓一次真实 PoE2 快照（公开 WeGame API，会写本地快照）
```
