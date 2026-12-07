# poe-character-mcp — 流放之路国服角色数据（PoE1 + PoE2）本地 MCP

把国服两个游戏的**角色事实数据**包装成一个本地 stdio MCP 服务：
- **PoE1**：`poe.game.qq.com` 网页数据流水线（`_bdanalysis/poe1_cn`）——角色/装备/背包/仓库/天赋/历史/仓库 SQL
- **PoE2**：WeGame 助手公开分享链接 API（`_bdanalysis/poe2_cn`）——角色/装备/技能/珠宝/天赋/历史；**PoE2 没有公开仓库 API**

注册进 DSH / Claude Code / Cursor / Codex 后，任何 agent、任何 session 都能用统一的一套工具查两个游戏的真实数据，
不用每次重新翻 JSON、记字段、写 SQL。做计算（PoB 导出/报告/词缀翻译）和查价（市集）的能力不在这里的定位内——
PoE1 的既有工具保持原样，查价继续走 `poe-trade-mcp`。

- 传输：MCP stdio（`node src/index.mjs`），stdout 只走协议，诊断走 stderr
- 服务名：`poe1cn`（历史名，现同时服务两个游戏）→ 工具名 `mcp__poe_character__<tool>`
- 规模：**23 个工具 + 6 个 resource**
- 数据：全本地、账号私有；只读工具不联网
- 入口：`E:\worksrc\PathOfBuildingCommunity\_bdanalysis\poe-character-mcp\src\index.mjs`

```text
poe.game.qq.com ──fetch(POESESSID)──► poe1_cn/data/snapshots/<id>/{raw,normalized}
                                            │
                                            ├─► data/warehouse/poe1cn.db   ← warehouse_query
                                            ├─► reports/*.html             ← report
                                            └─► pob/*.xml                  ← pob_export

WeGame 助手 API ──fetch(share_code)──► poe2_cn/data/snapshots/<id>/{raw,normalized}
                                            └─► data/history/*.jsonl       ← history

                          poe-character-mcp（本仓库, stdio MCP）
                                            │
                      DSH / Claude Code / Cursor / Codex / 任意 MCP 客户端
```

## 做什么 / 不做什么

**能做**
- PoE1：查最新/指定快照的角色档案、装备、仓库页与物品、天赋（116 点 + 珠宝 + 星团）、物品/角色历史、
  任意只读 SQL（warehouse 5 张表）、中英名称翻译；可选执行抓快照/报告/PoB/导入书签包/同步翻译。
- PoE2：查角色（等级/职业/联盟/时长）、装备（含镶嵌的珠宝/符文/咒符）、技能组、树上珠宝、天赋树
  （主树 + 武器组 + 进阶 + 属性点选择）、本地快照历史；一条命令/一次工具调用抓最新 WeGame 数据。

**不做**
- 不改游戏数据、不上传数据；只读工具不联网。
- **PoE2 不提供仓库/背包查询**：WeGame 助手和网页端都没有这个接口（网页端只有 `trade2` 市集），
  仓库只能在游戏内操作。PoE1 仓库照常可查。
- 不代理市集查价（PoE1/PoE2 走 `poe-trade-mcp`）；不做 DPS/计算（PoE1 的 `report`/`pob_export` 保持原样，
  但那是既有工具，不是本 MCP 的定位扩展）。

## 安装配置

前置：Node.js v24（Windows 上建议 `C:\Program Files\nodejs\node.exe`）。

```powershell
cd E:\worksrc\PathOfBuildingCommunity\_bdanalysis\poe-character-mcp
npm install                                   # 已装好可跳过
Copy-Item config.example.json config.json     # 首次运行（本机已有 config.json）
node src/index.mjs --selftest                 # 自检：PoE1 快照/仓库/树/翻译 + PoE2 快照/天赋树
node src/index.mjs --fetch-poe2               # 手动抓一份最新 PoE2 数据（可选）
```

`config.json` 字段：

| 字段 | 说明 | 默认/示例 |
| --- | --- | --- |
| `pipelineRoot` | PoE1 流水线根目录（读快照、跑 PowerShell 动作） | `E:/.../_bdanalysis/poe1_cn` |
| `treeDataDir` | PoE1 PoB 天赋树数据目录（3_30） | `D:/PoeCharm/.../TreeData/3_30` |
| `translationCsvDir` | PoeCharm 翻译 CSV 目录（翻译 fallback） | `D:/PoeCharm/Data/Translate/zh-rCN` |
| `cacheDir` | 本服务缓存目录（两个游戏的树/翻译缓存） | `cache` |
| `powershellExe` | 跑 PoE1 action 的 PowerShell | `powershell.exe` |
| `actionTimeoutMs` | 单个 action 子进程超时 | `240000` |
| `allowActions` | 是否启用 action 工具（含 PoE2 抓取） | `true` |
| `maxRows` | `warehouse_query` / 列表类工具的行数上限 | `500` |
| `htmlServerPort` | 报告页面的 loopback HTTP 端口（见“DSH 侧边栏渲染”一节） | `5862` |
| `poe2.enabled` | 是否启用 PoE2 数据（关掉后 PoE2 工具报错） | `true` |
| `poe2.root` | PoE2 快照/历史根目录 | `E:/.../_bdanalysis/poe2_cn` |
| `poe2.treeDataDir` | PoB-PoE2 天赋树数据目录（0_5/tree.json） | `E:/.../PathOfBuilding-PoE2/src/TreeData/0_5` |
| `poe2.shareCode` | WeGame 助手分享链接里的 share_code（人物链接固定） | 见 config.json |
| `poe2.characterName` / `poe2.league` | 仅用于展示/断言 | `黄瓜不` / `周年庆巅峰挑战` |
| `poe2.fetchDelayMs` / `poe2.timeoutMs` | 抓取请求间隔/超时 | `300` / `30000` |

环境变量覆盖：`POE1CN_ROOT`、`POE1CN_TREE_DIR`、`POE1CN_CACHE_DIR`、`POE1CN_ALLOW_ACTIONS=0`、
`POE2_ROOT`、`POE2_TREE_DIR`、`POE2_SHARE_CODE`、`POE2_LEAGUE`、`POE2_ENABLED=0`。

**PoE2 share_code 怎么来/失效怎么办**：WeGame 助手 → 角色分享链接（`...share_code=XXXX`，即"人物链接"，
固定不变）。API 每次抓取会回传一个新的 share_code，服务会自动写 `poe2_cn/data/share_code.txt` 并在下次优先使用；
如果哪天 WeGame 改了接口导致抓取失败，把新的分享链接 share_code 填到 `config.json` 的 `poe2.shareCode` 即可。

## 客户端接入

| 客户端 | 配置片段 |
| --- | --- |
| DSH | 见 [docs/INTEGRATION.md](docs/INTEGRATION.md)（配置-only bundle 或手工 `cordis.patch.yml`），超时 `toolCallTimeoutMs=240000` / `startupTimeoutMs=30000`。本机已安装 bundle `@local/poe-character-mcp-bundle`（行 `mcp-poe-character`），工具名 `mcp__poe_character__*` |
| Claude Code | [agents/claude-code.md](agents/claude-code.md)（`claude mcp add ...`，`MCP_TOOL_TIMEOUT=240000`） |
| Claude Desktop | [agents/claude-desktop.json](agents/claude-desktop.json) |
| Cursor | [agents/cursor-mcp.json](agents/cursor-mcp.json) |
| Codex | [agents/codex.md](agents/codex.md)（`~/.codex/config.toml`） |
| 其他 / 裸 JSON-RPC | [agents/generic-stdio.md](agents/generic-stdio.md) |

一句话版本：任何 MCP 客户端执行

```text
command: node
args:    ["E:/worksrc/PathOfBuildingCommunity/_bdanalysis/poe-character-mcp/src/index.mjs"]
cwd:     "E:/worksrc/PathOfBuildingCommunity/_bdanalysis/poe-character-mcp"
```

## 工具清单

完整参数与返回结构见 **[docs/TOOL-CONTRACT.md](docs/TOOL-CONTRACT.md)**。所有共享工具都接受
`game: "poe1" | "poe2"`（默认 `poe1`），响应里带 `game` 字段。

### 只读（14，毫秒级本地读取，不联网）

| 工具 | PoE1 | PoE2 |
| --- | --- | --- |
| `status` | 流水线/session/翻译/warehouse 状态 | `status.poe2`：share_code 掩码、最新快照、天赋树模块状态 |
| `snapshots_list` | 快照列表 + counts + `latestByCharacter` | WeGame 快照列表 + counts + `latestByCharacter` |
| `characters_list` | 账号全部角色（最新快照 `raw/characters.json`）+ 每角色 `latestSnapshotId`/`hasSnapshot` | 已配置分享码角色字典（主角色 + `poe2.shareCodes`），share code 只返回掩码 |
| `character` | 角色/装备/金币/计数/天赋摘要；可传 `characterName` 选角色通道 | 角色/联盟/装备/技能/珠宝/天赋摘要；可传 `characterName` 选分享码角色 |
| `skills` | 角色插槽宝石 | 完整技能组（gem sockets/tabs/等级/页面文本） |
| `items_search` | 装备/背包/仓库/树上物品搜索 | 装备/镶嵌物（珠宝/符文）/树上珠宝搜索 |
| `item_get` | 按 itemKey/文本取单件 | 同上（PoE2 物品） |
| `stash_tabs` | 仓库页清单（22 页） | **不支持**（无公开 API，明确报错） |
| `stash_tab` | 单页仓库明细 | **不支持** |
| `passives` | 天赋点/精通/树上珠宝/星团 | 天赋树：主树 107 点 + 武器组 23/24 + 进阶分组 + 属性点选择 |
| `history` | 物品流转（含 from/to 当时的仓库页坐标/尺寸） / 角色成长历史 | PoE2 快照间的角色/装备/天赋时间线 + 物品 appear/disappear |
| `warehouse_query` | 只读 SQL（5 张表；items 现在有 x/y/w/h 位置） | 暂未建表（明确报错，用 history） |
| `translate_names` | 国服名称→英文（基底/传奇/宝石） | 暂不支持（PoE2 名称仍是中文原文） |
| `stash_map` | 仓库/背包/装备的网格布局（格子坐标/尺寸/图标/页元数据），供前端渲染与游戏内定位 | **不支持**（PoE2 无仓库，明确报错） |

### action（5，会联网/改数据，慢）

| 工具 | 作用 | 耗时 |
| --- | --- | --- |
| `fetch_snapshot` | `game=poe1`：抓完整快照（POESESSID），可传 `characterName` 指定小号；`game=poe2`：抓指定分享码角色 | 40–70 s / 2–4 s |
| `report` | PoE1：重新生成 HTML 报告 | 20–30 s |
| `pob_export` | PoE1：生成 PoB XML/JSON，可传 `characterName` 选该角色最新快照 | 20–40 s |
| `import_bundle` | PoE1：导入浏览器 bookmarklet 导出包（自带 account/character/league，写入对应角色通道） | 秒级 |
| `sync_translate` | PoE1：刷新翻译目录（3 个条件 GET，通常 304） | 秒级 |

`POE1CN_ALLOW_ACTIONS=0` 时 action 工具**仍出现在 tools/list**，但调用返回 `isError`（含 `fetch_snapshot` 的 PoE2 分支）。

**多角色通道**：两套快照索引都有 `latestByCharacter`；`fetch_snapshot` / `pob_export` / `character` 传 `characterName` 即按角色取 `latest`，不会因为抓小号把主号的 `latest.txt` 顶掉。账号角色先用 `characters_list` 查。PoE2 多角色用 `config.json` 的 `poe2.shareCodes` 字典配置（主角色仍用 `poe2.shareCode`）。

### 补全侧表（2，本地读写）

云端 API 拿不到、但属于真实角色的事实（灵体清单、幻化守卫装备、移植/雇佣兵、自定义词缀），
按 `(game, characterName)` 存成侧表；抓新快照不会覆盖。

| 工具 | 作用 |
| --- | --- |
| `character_supplement_get` | 读侧表（`characterName` 省略时取最新快照的角色）；没有记录时返回 `empty:true`，不报错 |
| `character_supplement_set` | 部分更新：只改传入的 `entities` / `customMods` / `configInputs` |

`pob_export` 会把**灵体**写成 `<Build>` 内的 `<Spectre id="…"/>`，**customMods** 写成 `<ConfigSet>` 内的
`<CustomModifierBlock enabled="true" title="Supplements">`（正文保留真实换行，不能用 `&#10;`），**configInputs**
写成同级的 `<Input>`；管道目录与 PoB Builds 发布副本都会写。**幻化守卫装备**目前只存储、不写入（需要单独的
`<ItemSet>` + 技能 `skillMinionItemSet`，写错会静默毁构筑），返回里 `supplements.storedOnly` 会如实说明。
PoB v2.69.0 的解析器坑见 [`docs/POB-XML-PITFALLS.md`](docs/POB-XML-PITFALLS.md)。

### presentation（2，本地生成文件，快）

| 工具 | 作用 | 耗时 |
| --- | --- | --- |
| `render_stash_html` | 把当前 PoE1 快照的仓库/背包/装备渲染成自包含交互 HTML（格子、图标、大小、坐标、搜索、页切换），写入 `reports/stash-view-<id>.html` / `latest-stash.html` 并返回路径+loopback URL | 毫秒级 |
| `render_character_html` | PoE2 角色可视化（装备/技能/珠宝/天赋，含简化天赋树 SVG），写入 `reports/character-view-<id>.html` / `latest-character.html` 并返回 URL | 毫秒级 |

### Resources（6）

`poe1cn://status`、`poe1cn://snapshot/latest/summary`、`poe1cn://report/latest`（text/html）、
`poe1cn://schema/warehouse`、`poe2cn://status`、`poe2cn://snapshot/latest/summary`。

## 当前数据规模（2026-12-03）

**PoE1**（latest `20261203-001919`）：

| 指标 | 数量 |
| --- | --- |
| 快照 | 8 |
| 物品总数 | 988 |
| 仓库页 / 仓库物品 | 22 / 961 |
| 天赋点 / 树上珠宝 | 116 / 7 |
| warehouse 行（items/events） | 7891 / 34 |

**PoE2**（latest `20261203-113621-2`，角色 `黄瓜不` Lv98 `Gemling Legionnaire`）：

| 指标 | 数量 |
| --- | --- |
| 快照 | 7（含测试抓取累积） |
| 装备（含镶嵌物 15 条） | 15 件 / 36 条物品记录 |
| 技能组 / 树上珠宝 | 15 / 6 |
| 天赋点（主树 / 武器组1 / 武器组2） | 107 / 23 / 24 |
| 天赋树节点（PoB-PoE2 0_5） | 4914 |

测试断言这些数字时用 `POE1CN_EXPECT_*` / `POE2_EXPECT_*` 环境变量覆盖，或改脚本顶部 `EXPECTED` 表。
`render_character_html`（或 `node src/index.mjs --render-character`）生成 `reports/latest-character.html`：装备槽位卡 / 15 组技能 / 6 颗树上珠宝 / 107 点天赋的简化 SVG + 进阶/Notable 列表；PoE2 无仓库，页面会明确说明。URL 同样走 loopback 报告服务，可直接在 DSH 侧边栏浏览器渲染。

## 物品位置与可视化（PoE1）

现在是“可直接定位”的完整位置信息：

- 每个物品：`tabIndex` / `tabName`、`inventoryId`、`slot`、`x` / `y`（左上角格子，从 0 开始）、`w` / `h`（占几格）、`icon`（官方 CDN 图标）、`frameType`、`stackSize`、`locationText`（中文定位串，如 `仓库页「通货2」第 1 行第 2 列，占 1×1 格`）。
- 每个仓库页：`name` / `type` / `colour` / `quad` / `rows` / `cols`；普通页 12×12，四分区（quad）24×24；货币/精华/宝石等特殊页使用自己的布局坐标（`layoutType:"special"` + `bounds`），不会硬套 12×12。
- MCP 工具：`items_search` / `item_get` 直接带上述字段；`stash_map` 返回整套网格布局（22 页 + 背包 + 17 装备），既给 agent 查，也给网页前端画。
- 历史 SQLite：`items` 表新增 `x,y,w,h`，8 个快照 7891 行 100% 回填；可以查“上周这件东西在哪个仓库页第几行第几列、占几格”，例如：
  `SELECT tabName, x, y, w, h, typeLine FROM items WHERE snapshotId='20261203-001919' AND locationKind='stash' ORDER BY tabIndex, y, x LIMIT 20`
- 前端：`render_stash_html`（或 CLI `node src/index.mjs --render-stash`）生成 `poe1_cn/reports/latest-stash.html`：装备栏 / 背包 / 22 个仓库页的格子视图，真实大小、稀有度描边、图标、搜索、点击显示坐标与词缀；可直接在浏览器打开，也可以作为 MCP 产物被其他 agent 引用。
- 旧 HTML 报告（`reports/latest.html`）仍由流水线的 `report` 生成，MCP 通过 `report` 工具触发、`poe1cn://report/latest` resource 读取；新的可视化页面是 MCP 原生生成的，二者互补。

### DSH 侧边栏渲染

DSH 侧边栏对**本地文件**用 Document Preview 打开，`.html` 会显示源码（这是 DSH 的设计：browser tab 只接受 HTTP(S)，本地文件走文件预览）。所以页面要通过 loopback HTTP 打开：

1. MCP 调 `render_stash_html`，返回值里带 `url`（如 `http://127.0.0.1:5862/latest-stash.html`），或手动启动 `node src/index.mjs --serve-reports`（双击 `打开仓库可视化.bat` 也行）。
2. 在 DSH 里用 `sidebar_open` 指向该 URL（或直接对 agent 说“在侧边栏打开仓库可视化”），侧边栏 browser 标签就会渲染页面，而不是显示源码。
3. 页面刷新用侧边栏浏览器的刷新；重新渲染后也是同一 URL（`latest-stash.html`）。

## 安全

- **PoE1 的 POESESSID 只在 `pipelineRoot/session.txt` 里**，由服务器进程读取；任何工具都不会返回 cookie 值
  （`status.session` 只给布尔值）。不要把 `session.txt` 内容贴进对话/日志/issue/git。
- **PoE2 的 share_code 是公开分享码**（不是登录凭证），但仍只放在本地 `config.json` / `poe2_cn/data/share_code.txt`；
  工具输出只显示前 8 位掩码。
- 数据全在本地；只读工具不联网。`fetch_snapshot`（两个游戏）与 `sync_translate` 会访问官方 API，其余 action 只跑本地 PowerShell。
- `warehouse_query` 有只读守卫（单条 `SELECT`/`WITH ... SELECT`，拒绝注释与 `;`）。
- 不需要 action 能力时设 `POE1CN_ALLOW_ACTIONS=0`（PoE2 抓取也会被关闭，历史查询仍可用）。
- `.gitignore` 已排除 `config.json`、`cache/`、`*.log`；`session.txt` 不在本仓库内。

## 排错

| 现象 | 排查 |
| --- | --- |
| 启动失败 / 工具列表为空 | `node src/index.mjs --selftest` 看 JSON 里哪项 `ok:false`；常见是 `config.json` 缺失或 `pipelineRoot` 路径错 |
| `status.poe2.latest=null` | 还没抓过 PoE2：`node src/index.mjs --fetch-poe2` 或 MCP 调 `fetch_snapshot {game:"poe2"}` |
| PoE2 抓取报 share_code 错 | WeGame 分享链接过期/改版：把新的 share_code 填到 `config.json` 的 `poe2.shareCode`；也可先用 `poe2_cn/data/share_code.txt` 里的最新值 |
| `passives game=poe2` 没有名称 | `poe2.treeDataDir` 要指向 PoB-PoE2 的 `src/TreeData/0_5`（含 `tree.json`） |
| `stash_* game=poe2` 报错 | 预期行为：PoE2 没有公开仓库 API |
| action 工具超时 | 客户端单工具超时调到 240000 ms；确认 `powershellExe` 能执行（PoE1） |
| 改了 `src/` 不生效 | 结束旧的 `node ...src/index.mjs` 进程让客户端重连；DSH 不需要重启 web |
| DSH 里没出现 `mcp__poe_character__*` | 见 [docs/INTEGRATION.md](docs/INTEGRATION.md)：新会话才组装工具列表；手工 patch 需重启 dsh |

## 自测

```powershell
cd E:\worksrc\PathOfBuildingCommunity\_bdanalysis\poe-character-mcp
node test/unit.mjs          # 模块级单测：快照解析、物品搜索、warehouse 守卫、PoE2 本地快照
node test/characters-unit.mjs # C-11 多角色：characters_list / latestByCharacter / PoE2 shareCodes
node test/supplement-unit.mjs # 补全侧表 + PoB XML 合并（Build 内 Spectre / ConfigSet 内 CustomModifierBlock）
node test/mcp-smoke.mjs     # 端到端：用 @modelcontextprotocol/client 拉起服务，断言 23 工具 + 错误路径 + 6 resources
node test/tree-unit.mjs     # PoE1 tree.lua 解析 + 中英名称映射
node test/location-unit.mjs # PoE1 物品位置增强（w/h/icon/tab 网格）单测
node test/poe2-unit.mjs     # PoE2 WeGame 抓取 + 归一化 + 快照存储（真抓；网络失败会降级到本地快照）
node test/poe2-talent-unit.mjs  # PoE2 天赋树 tree.json 解析
node src/index.mjs --selftest
```

`test/mcp-smoke.mjs` 默认**不调用**任何 action（慢/联网/改真实数据），只在 `POE1CN_ALLOW_ACTIONS=0`
派生进程里验证它们存在且调用报错。当前基线：unit/smoke 断言数见各自文件头（会随数据更新同步）；
PoE2 抓取/归一化 49 条、PoE2 天赋树 57 条、PoE1 tree/翻译 57 条。

## 项目结构

```text
src/index.mjs        MCP 入口：stdio serve、CLI（--selftest/--fetch-poe2/--version/--help）
src/config.mjs       config.json + 环境变量 → 配置对象（含 poe2 段）
src/paths.mjs        PoE1 数据树：快照索引/latest/summary/raw/history/translate/report/pob 状态
src/data.mjs         PoE1 快照视图：角色/装备/搜索/单件/仓库页/天赋/历史/总状态
src/characters.mjs   账号角色清单（PoE1 account 全角色 / PoE2 shareCodes 字典）+ 角色通道
src/supplement.mjs   补全侧表存储 + PoB XML 合并（Spectre 入 Build / CustomModifierBlock 入 ConfigSet）
src/tools/supplement.mjs  character_supplement_get / set
src/warehouse.mjs    PoE1 SQLite warehouse 只读查询（SELECT 守卫、行数上限、schema，items 含 x/y/w/h）
src/location.mjs      PoE1 物品位置增强：raw w/h/icon/frameType + 页元数据 + stash_map
src/html/stash-view.mjs  自包含交互 HTML（仓库格子/背包/装备）生成器
src/html/character-view.mjs  PoE2 角色可视化 HTML（装备/技能/珠宝/天赋）
src/html/server.mjs  loopback 报告静态服务（DSH 侧边栏/浏览器渲染 .html）
src/poe2/view.mjs  PoE2 可视化数据构建（装备/技能/珠宝/天赋/SVG 图）
src/ps.mjs           PoE1 action 桥：拉起 PoE1CN.ps1 子进程、解码日志、解析结果字段
src/tree.mjs         PoB TreeData/3_30 的 tree.lua 解析 → 节点名/属性（缓存）
src/translate.mjs    中英名称映射（pipeline cache > PoeCharm CSV，缓存）
src/poe2/source.mjs  WeGame 助手 API 抓取（7 端点、share_code 轮换、掩码、重试）
src/poe2/normalize.mjs  PoE2 raw 合并成 summary + 扁平 items（装备/镶嵌物/树上珠宝）
src/poe2/store.mjs   PoE2 快照/索引/latest/历史 JSONL（原子写、item 事件 diff）
src/poe2/talent.mjs  PoB-PoE2 0_5/tree.json 解析 → 天赋节点名/属性/进阶/属性点选择
src/tools/local.mjs  14 个只读工具 + 6 个资源（PoE1/PoE2 game 路由）
src/tools/html.mjs   展示层工具 render_stash_html / render_character_html
src/tools/action.mjs 5 个 action 工具（fetch 支持两个游戏，其余 PoE1）
src/tools/util.mjs   工具返回形态与错误包装（throw → isError）
test/unit.mjs        模块级单测（含 PoE2 本地快照断言）
test/characters-unit.mjs  C-11 多角色/角色清单/通道解析（7 组）
test/supplement-unit.mjs  补全侧表存储 + PoB XML 合并结构（11 组）
test/mcp-smoke.mjs   端到端协议测试：23 工具 + 真实数量断言 + 错误路径 + resources
test/tree-unit.mjs   PoE1 tree.lua 解析/翻译模块单测
test/poe2-unit.mjs   PoE2 抓取/归一化/存储单测（真抓，失败降级）
test/poe2-talent-unit.mjs  PoE2 天赋树解析单测
agents/              各 MCP 客户端配置片段
docs/                工具契约（TOOL-CONTRACT.md）+ DSH 接入指南（INTEGRATION.md）
```
