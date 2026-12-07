# Claude Code 接入 poe-character-mcp

服务器是可执行脚本，任意 MCP stdio 客户端都能拉起；下面两种方式选一种。

## 方式 A：一行命令注册（推荐）

```powershell
# 只读：先注册为"不可执行 action"的安全模式
claude mcp add --scope user poe_character --env POE1CN_ALLOW_ACTIONS=0 -- node E:/worksrc/PathOfBuildingCommunity/_bdanalysis/poe-character-mcp/src/index.mjs
```

需要 action 工具（fetch_snapshot / report / pob_export / import_bundle / sync_translate）时去掉 `--env POE1CN_ALLOW_ACTIONS=0`。
确认注册：`claude mcp list`；在会话里用 `/mcp` 查看连接状态。

## 方式 B：项目级 `.mcp.json`

放在项目根目录（会被团队共享，注意不要写入任何 cookie）：

```json
{
  "mcpServers": {
    "poe_character": {
      "command": "node",
      "args": [
        "E:/worksrc/PathOfBuildingCommunity/_bdanalysis/poe-character-mcp/src/index.mjs"
      ],
      "env": {
        "POE1CN_ALLOW_ACTIONS": "0"
      }
    }
  }
}
```

## 超时（关键）

| 变量 | 建议值 | 作用 |
| --- | --- | --- |
| `MCP_TIMEOUT` | `30000` | 启动握手超时（ms），对应 `startupTimeoutMs` |
| `MCP_TOOL_TIMEOUT` | `240000` | 单次工具调用超时（ms），对应 `toolCallTimeoutMs` |

action 工具会 shell 出 `powershell -NoProfile -ExecutionPolicy Bypass -File <pipelineRoot>/PoE1CN.ps1 <verb>`，
拉取快照 / 生成报告 / 导出 PoB 通常 20–120 s，偶发 240 s。只读工具都是本地毫秒级读取，不受影响。

```powershell
$env:MCP_TIMEOUT = "30000"
$env:MCP_TOOL_TIMEOUT = "240000"
claude
```

## 工具

23 个工具（14 只读 + 5 action + 2 补全侧表 + 2 展示/HTML，两个游戏共享 `game` 参数），名字形如 `mcp__poe_character__status`。完整参数见 `docs/TOOL-CONTRACT.md`，
推荐让 agent 先调 `status` 看快照/仓库/翻译状态，再按需 `items_search` / `stash_tab` / `warehouse_query`。

`resource` 也有 6 个：`poe1cn://status`、`poe1cn://snapshot/latest/summary`、`poe1cn://report/latest`、`poe1cn://schema/warehouse`、`poe2cn://status`、`poe2cn://snapshot/latest/summary`。

## 验证

```powershell
cd E:\worksrc\PathOfBuildingCommunity\_bdanalysis\poe-character-mcp
node test/mcp-smoke.mjs   # 端到端：与 DSH 相同的 MCP client 拉起服务并逐个断言
```
