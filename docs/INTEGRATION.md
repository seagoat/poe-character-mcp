# poe-character-mcp × DSH 接入指南

本文件说明如何把 `poe-character-mcp`（本地 stdio MCP）接进 DeepSeek Harness（DSH）。
两种方式任选其一：

1. **配置-only bundle**（推荐，可回滚、可分享）：写一个 bundle 包，用 `plugin_manager install_bundle` 安装；
2. **手工改 profile 的 `cordis.patch.yml`**：直接往现有 profile 里追加一段 `insert`，重启 dsh 生效。

> 无论哪种方式，MCP 服务器本身都不需要改：它就是一个 `node src/index.mjs` 的 stdio 子进程。
> 本仓库的 `src/` 与 bundle 解耦；bundle 只是「告诉 DSH 怎么拉起它」。

---

## 0. 前置条件

| 项 | 值 |
| --- | --- |
| Node | `C:\Program Files\nodejs\node.exe`（v24，建议在配置里写绝对路径） |
| 服务器入口 | `E:\worksrc\PathOfBuildingCommunity\_bdanalysis\poe-character-mcp\src\index.mjs` |
| 工作目录 cwd | `E:\worksrc\PathOfBuildingCommunity\_bdanalysis\poe-character-mcp`（用于读 `config.json`） |
| DSH client 插件 | `@deepseek-ai/dsh-mcp-client`（随 DSH 发布，无需另行安装） |
| 注册后服务名 | `poe_character` → 工具名 `mcp__poe_character__<tool>` |
| 自测 | `cd _bdanalysis\poe-character-mcp; node src/index.mjs --selftest`、`node test/mcp-smoke.mjs` |

`config.json` 不存在时先复制 `config.example.json` 为 `config.json`，确认 `pipelineRoot` 指向真实的
`_bdanalysis/poe1_cn`。凭证（POESESSID）来自 pipeline 的 `session.txt`，**不要**写进 bundle 或 DSH 配置。

---

## 方式一：配置-only bundle（plugin_manager 安装）

bundle 是一个**不含任何 JS 入口**的 npm 包，只声明一个 patch 文件；DSH 的 loader 读取
`dsh.bundle.patch` 后把 `dsh-mcp-client` 那一行插进 profile。

### 目录结构

```text
dsh-bundle-poe-character-mcp/            ← 在工作区任意位置建这个目录（绝对路径安装）
├─ package.json
├─ cordis.patch.yml
├─ locale/
│  ├─ en.json
│  └─ zh.json
├─ docs/
│  └─ DETAIL.md                   ← 可选，插件详情页正文（离线下纯 Markdown）
└─ icon.svg                        ← 可选，插件管理页图标
```

### `package.json`

```json
{
  "name": "@local/poe-character-mcp",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "description": "Connect the local poe-character-mcp server (PoE1 + PoE2 CN character data) to DSH",
  "exports": {
    "./locale/*.json": "./locale/*.json"
  },
  "files": [
    "cordis.patch.yml",
    "locale/*.json",
    "docs"
  ],
  "dsh": {
    "bundle": {
      "patch": "./cordis.patch.yml"
    }
  }
}
```

> 配置-only bundle **不需要** `main` / `index.js` / `dsh.client`；`name` 必须全局唯一且带 scope
> （`@local/...` 不会被 npm 注册表占用）。

### `cordis.patch.yml`

```yaml
# poe-character-mcp: PoE1 国服角色数据（快照/装备/仓库/天赋/历史/warehouse SQL/动作）
# 项目：E:\worksrc\PathOfBuildingCommunity\_bdanalysis\poe-character-mcp
# 工具名：mcp__poe_character__{status,snapshots_list,character,items_search,item_get,
#         stash_tabs,stash_tab,passives,history,warehouse_query,translate_names,
#         fetch_snapshot,report,pob_export,import_bundle,sync_translate}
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
        # fetch_snapshot/report/pob_export 会跑 PowerShell 流水线，30-120s 正常；
        # 给足 240s。只读工具毫秒级返回，不受影响。
        toolCallTimeoutMs: 240000
        startupTimeoutMs: 30000
```

### `locale/en.json` 与 `locale/zh.json`

```json
{
  "meta": {
    "title": "PoE1 CN data (poe-character-mcp)",
    "description": "Local MCP server for Path of Exile 1 Tencent-CN character data: snapshots, equipment, stash, passives, history, warehouse SQL, plus fetch/report/PoB actions.",
    "detail": "docs/DETAIL.md"
  }
}
```

```json
{
  "meta": {
    "title": "PoE1 国服角色数据（poe-character-mcp）",
    "description": "本地 MCP：快照、装备、仓库、天赋、历史、warehouse SQL，以及抓取快照/生成报告/导出 PoB 等动作工具。",
    "detail": "docs/DETAIL.md"
  }
}
```

DSH 的 locale 文件名是 `en.json` / `zh.json`（另有 `de/es/fr/ja/pt/ru`），`detail` 指向包内 Markdown。

### 安装与验证（由负责 DSH 配置的人执行）

```text
plugin_manager action=install_bundle
  target=<dsh-bundle-poe-character-mcp 的绝对路径>
```

安装成功返回 `application: applied` 后：

1. **新开一个会话**（工具列表在会话启动时组装），确认出现 `mcp__poe_character__*` 工具；
2. 调 `mcp__poe_character__status`，应返回 `snapshots/latest/session/warehouse` 等字段；
3. 若需要回滚：`plugin_manager action=remove_bundle target=@local/poe-character-mcp`。

> 本任务只产出 bundle 结构文档，**不安装**、不改 profile。
> 本机现状（由 Lead 安装并生效）：bundle `@local/poe-character-mcp-bundle` → 行 `mcp-poe-character`（enabled，
> application applied），工具名 `mcp__poe_character__*`。下文结构与该 bundle 等价，可用于重装/迁移。

---

## 方式二：手工写 profile 的 `cordis.patch.yml`

适用于本机已有一个常驻 profile（例如 web profile：`C:\Users\Brian\.dsh\profiles\web\`）。

### 步骤

1. 打开 `C:\Users\Brian\.dsh\profiles\web\cordis.patch.yml`；
2. 在**顶层数组**里追加一段 `insert`（与已有 `mcp-poe-trade` / `mcp-obsidian` 同级）：

```yaml
# ── PoE1 国服角色数据 MCP（poe-character-mcp）───────────────────────────────
# 本地 stdio MCP：快照/装备/仓库/天赋/历史/warehouse SQL + 抓取/报告/PoB。
# 项目：E:\worksrc\PathOfBuildingCommunity\_bdanalysis\poe-character-mcp
# 自测：node test/mcp-smoke.mjs
# 工具名：mcp__poe_character__*  修改本段后需重启 dsh web 生效。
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

3. **重启正在跑该 profile 的 dsh 进程**（`dsh web` / `dsh tui`）。改 `cordis.patch.yml` 必须重启
   loader 才会重新 compose；新开浏览器页面不算重启。
4. 验证合并结果：`dsh --profile web --dump-config`，确认输出里出现 `mcp-poe-character` 与 `serverName: poe_character`。
5. 新开会话，调 `mcp__poe_character__status`。

### 与方式一的对比

| | 配置-only bundle | 手工 patch |
| --- | --- | --- |
| 安装入口 | `plugin_manager install_bundle` | 直接编辑 YAML |
| 回滚 | `remove_bundle` | 删掉 YAML 段 |
| 需要重启 dsh | 不重启（下个会话生效） | **需要重启** |
| 适合 | 分发/多 profile/可回滚 | 本机一次性接入 |

---

## 常见问题

- **工具没出现**：确认是新会话；确认 `plugin_manager` 安装结果为 `applied`；确认 `command` 路径存在
  （`Test-Path 'C:\Program Files\nodejs\node.exe'`）。
- **启动即失败**：先手动跑 `node E:\...\poe-character-mcp\src\index.mjs --selftest`，看 stderr 报的是
  `pipelineRoot` 找不到还是 `config.json` 不存在；修好后再重连。
- **action 工具超时**：`toolCallTimeoutMs` 调到 240000；只读工具不受影响。若只需只读，可在 bundle 的
  `env` 里加 `POE1CN_ALLOW_ACTIONS: '0'`（action 工具仍在列表中，但调用返回 isError）。
- **改完 `src/` 不生效**：结束旧的 `node ...poe-character-mcp\src\index.mjs` 子进程，让 MCP client 重连即可；
  无需重启 dsh web。
- **安全**：`session.txt` 里的 POESESSID 只由服务器进程读取，DSH 配置、bundle、locale、日志里都不要出现；
  不要把 `session.txt` 提交到 git（`.gitignore` 已覆盖）。
