# 统一事件层规格（core-events）

> 继承自 harness-bridge v0.1（标签 `harness-bridge-v0.1`）。在 moon-bot 中作为 `packages/core`，KAP 的映射见 [06-kap-integration.md](06-kap-integration.md)，moon-bot 扩展事件见 [05-protocols.md](05-protocols.md)。

本文是 `src/types.ts` 的说明，代码与本文冲突时以代码为准。

设计参考了 [botiverse/oar](https://github.com/botiverse/oar)（34 种事件的完整契约）和 [Raft](https://github.com/botiverse/raft-source) 的界面压缩层（5 种状态、9 类日志条目），取其交集、往简单里压。

## 0. 四条原则

1. **只记 harness 说过的**：没报告的字段就是 `undefined`，不猜也不补。
2. **原文永远保留**：投影出的事件带 `native`；每一行原始输入输出都在 `session.raw()` 里。
3. **状态靠推算**：`SessionView` 是对事件流的 fold（`src/state.ts`），本身是纯函数。
4. **能力先声明**：做不到的选项在 `open()` 时直接抛 `UnsupportedOptionError`，不悄悄忽略。

## 1. 五个概念

```
Harness   一种 agent 程序（pi / claude / codex …）
 └─ Session   一次会话（有 id，可续接）
     └─ Turn     一轮：收到输入 → 干活 → 结束
         └─ Item    message（回复）· reasoning（思考）· tool call（工具）
     └─ Usage    累计 token 与上下文占用
```

`agentPath` 标明是谁说的：`[]` 表示主 agent，`["sub-1"]` 表示某个子 agent。只有主 agent 的事件会驱动显示状态。

## 2. 输入

| 指令 | 签名 | 说明 |
|---|---|---|
| open | `adapter.open(OpenOptions) → Session` | `cwd` 必填；可选 `model`、`effort`、`systemPrompt`、`mcpServers`、`env`、`resume` |
| send | `session.send(text, "now" \| "next") → Ack` | `now`：空闲时开新的一轮，忙时插话（harness 不支持插话就降级为排队）；`next`：由适配器暂存，当前这一轮结束后作为新的一轮发出 |
| interrupt | `session.interrupt() → InterruptAck` | 打断当前这一轮 |
| close | `session.close()` | 关闭会话，清理进程 |

```ts
type Ack = { ok: true; inputId: string; delivered: "now" | "queued" }
         | { ok: false; code: "busy" | "no_active_turn" | "unsupported" | "closed" | "refused"; reason: string };
```

## 3. 输出：事件

信封：`seq`（从 1 开始递增）· `at` · `sessionId` · `agentPath` · `turnId?` · `native?`

### 核心事件（11 种）

| 事件 | 字段 |
|---|---|
| `session.started` | model? |
| `session.ended` | reason: closed / crashed，exitCode?，signal? |
| `turn.started` | inputId?，input? |
| `turn.ended` | outcome: completed / interrupted / failed(error) / unknown |
| `reasoning` | text? |
| `message` | text（增量），messageId? |
| `tool.started` | callId，name（原名），kind（归一后的类别），input?，detail? |
| `tool.ended` | callId，ok?，output?，exitCode?，durationMs? |
| `usage` | 会话累计的 input / output / cacheRead / cacheWrite，以及 contextUsed / contextMax |
| `error` | class（7 类），message |
| `other` | nativeType：翻译不了的记录 |

### 可选扩展（8 种）

`tool.progress` · `compaction.started` / `compaction.ended` · `retry` · `subagent.started` / `subagent.ended` · `permission.requested` · `config.changed`

### 工具类别（8 种）

`run_command` · `read_file` · `edit_file` · `search` · `web` · `subagent` · `mcp` · `other`

> 规则：命令执行完了就算 `ok=true`，退出码另放在 `exitCode` 里。退出码非 0 不算 problem。

### 错误类别（7 种，按"上层该怎么处理"分组）

| 类别 | 上层通常怎么处理 |
|---|---|
| auth | 重新登录 |
| rate_limit | 等待后重试 |
| overloaded | 稍后重试 |
| input_too_large | 压缩上下文或新开会话 |
| model | 换模型 |
| crashed | 重启会话 |
| unknown | 人工查看 |

## 4. 状态（全部推算得出）

- **Session**：`starting → idle ⇄ busy → closed | dead`
- **Turn 结局**：`completed | interrupted | failed | unknown`
- **ToolCall**：`running → succeeded | failed | orphaned`。orphaned 指这一轮结束时工具还没报告结束。
- **显示状态**（Raft 风格）：`offline · idle · thinking · working · error`，外加一行说明 `detail`。
- **TurnSummary**（每轮一条）：结局、耗时、各类工具次数（`actions`）、`problems`、`orphaned`、最后一句回复、本轮用量。

## 5. 能力声明

```ts
interface Capabilities {
  process: "persistent" | "per_turn";
  midTurnInput: "steer" | "queue";
  resume: boolean;
  readyAt: "spawn" | "first_event";
  usageBasis: "cumulative" | "per_turn" | "per_response";
  subagents: boolean; compaction: boolean; images: boolean; permissionRequests: boolean;
  refusedOptions: Partial<Record<keyof OpenOptions, string>>;
}
```

## 6. Pi 映射（`src/adapters/pi*.ts`）

| Pi RPC | harness-bridge |
|---|---|
| `get_state` 应答 | `session.started`（sessionId、model） |
| `prompt` 被接受 + `agent_start` | `turn.started` |
| `message_update.text_delta` | `message`（messageId = 第几条 assistant 消息） |
| `message_update.thinking_delta` | `reasoning` |
| `tool_execution_start` / `_update` / `_end` | `tool.started` / `tool.progress` / `tool.ended`（`exitCode` 取自 `structuredContent.exit_code`） |
| assistant `message_end.usage` | `usage`（累计） |
| assistant `stopReason: "error"` | `error`，本轮结局为 failed |
| `agent_settled` | 先查 `get_session_stats` 发出带上下文的 `usage`，再发 `turn.ended`（`aborted` → interrupted） |
| `compaction_*` / `auto_retry_*` | `compaction.*` / `retry` |
| `send(now)`，忙时 | `steer` |
| `send(next)`，忙时 | 适配器暂存，`agent_settled` 后作为新的 `prompt` 发出 |
| `interrupt()` | `abort` |
| 进程意外退出 | `turn.ended(unknown)` + `session.ended(crashed)` |
| `extension_ui_request`（对话框） | 自动以 `cancelled` 回复，确保 Pi 不会卡住 |
