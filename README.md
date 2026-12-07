# harness-bridge

**一个极简、零依赖的 coding agent harness 抽象层。**
不同的 agent（Pi、Claude Code、Codex……）用同一套会话 API、同一套事件词汇、同一套推算出来的状态。

> A tiny, zero-dependency abstraction layer for coding-agent harnesses: one session API, one event vocabulary, derived states. First real adapter: [Pi](https://github.com/earendil-works/pi) over `pi --mode rpc`.

```
输入  4 个指令      open · send(now|next) · interrupt · close
输出  11 种核心事件 + 8 种可选扩展
状态  会话 5 种 · 一轮结局 4 种 · 错误 7 类 · 工具调用 4 态
界面  5 种显示状态（offline / idle / thinking / working / error）+ 每轮一条总结
```

设计参考了 [botiverse/oar](https://github.com/botiverse/oar) 和 [Raft](https://github.com/botiverse/raft-source)：OAR 有 34 种事件的完整契约，Raft 把它压缩成 5 种状态给界面用。本项目取两者的交集，尽量做得简单。完整规格见 [docs/spec.md](docs/spec.md)。

## 为什么需要它

每个 harness 的协议都不一样：

| | 原生输出 | 翻译之后 |
|---|---|---|
| Pi | `{"type":"tool_execution_start","toolName":"bash",...}` | `tool.started kind=run_command` |
| Claude Code | `{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash"}]}}` | `tool.started kind=run_command` |
| Codex | `{"method":"item/started","item":{"type":"commandExecution"}}` | `tool.started kind=run_command` |

上层，比如多 agent 调度器或仪表盘，只需要和翻译之后的这一层打交道。

## 快速开始

需要 Node.js ≥ 22.18（直接运行 `.ts` 文件，无需构建）。

```bash
git clone https://github.com/qkunio/harness-bridge && cd harness-bridge
npm install          # 只装 typescript 和 @types/node（开发依赖），运行时零依赖
npm test             # 31 个测试；装了 pi 才会跑 live 测试，否则跳过
node examples/snake.ts      # 贪吃蛇示例：脚本化 mock agent
node examples/parallel.ts   # 三个 agent 并行 + 实时状态面板
```

使用真实的 Pi（需要先在 Pi 里登录任意一个 provider）：

```bash
npm i -g @earendil-works/pi-coding-agent
node examples/snake.ts --harness pi --model anthropic/claude-sonnet-4-5
```

## 用法

```ts
import { createPiAdapter, run, statusLine, summaryLine } from "harness-bridge";

const pi = createPiAdapter();                       // 换成 createMockAdapter() 也是同一套 API
const session = await pi.open({ cwd: "./snake", model: "anthropic/claude-sonnet-4-5" });

session.on((e) => {
  if (e.type === "tool.started") console.log(e.kind, e.detail);   // run_command "npm test"
  console.log(statusLine(session.view()));                         // 🔧 working · Running: npm test
});

const { outcome, text } = await run(session, "做一个贪吃蛇，写完跑一下检查");
// outcome: { kind: "completed" }   text: 最后一句回复

await session.send("顺便加个计分板", "now");    // 正在干活：插话；空闲：开新的一轮
await session.send("然后写 README", "next");     // 排队：这一轮结束后自动开始
await session.interrupt();                       // 打断当前这一轮

console.log(summaryLine(session.view().summaries.at(-1)!));
// ✅ completed · 48s · 3 run_command, 3 edit_file · "完成了！"
await session.close();
```

### 事件（11 种核心）

| 事件 | 含义 |
|---|---|
| `session.started` / `session.ended` | 会话开始 / 结束（closed 或 crashed） |
| `turn.started` / `turn.ended` | 一轮开始 / 结束（completed、interrupted、failed、unknown） |
| `reasoning` | 思考 |
| `message` | 回复文字（增量） |
| `tool.started` / `tool.ended` | 工具调用：原名 `name` + 归一类别 `kind`（8 种）+ 结果、退出码、耗时 |
| `usage` | 会话累计 token、上下文占用 |
| `error` | 错误，分为 7 类：auth、rate_limit、overloaded、input_too_large、model、crashed、unknown |
| `other` | 翻译不了的原生记录（原文保留在 `native`） |

可选扩展：`tool.progress`、`compaction.*`、`retry`、`subagent.*`、`permission.requested`、`config.changed`。

### 状态全部由事件推算

```ts
session.state();   // "starting" | "idle" | "busy" | "closed" | "dead"
session.view();    // { status, detail, turn, tools, summaries, usage, lastError, model, ... }
foldEvents(events) // 纯函数：同一串事件，在哪儿 fold 都得到同样的视图（可回放）
```

## 适配器

| Harness | 状态 | 接入方式 |
|---|---|---|
| **mock** | ✅ | 进程内脚本化 agent，用来开发和测试上层 |
| **pi** | ✅ live 测试通过（Pi 1.8.0） | `pi --mode rpc`，JSONL over stdio |
| claude | 计划中 | `claude -p --input-format stream-json --output-format stream-json` |
| codex | 计划中 | `codex app-server`（JSON-RPC） |
| agy | 计划中 | `agy acp`（ACP） |

Pi 适配器的要点：
- 一轮等于 `agent_start … agent_settled`。`agent_settled` 是 Pi 自己发出的"不会再自动继续"的信号。
- 忙的时候 `send(now)` 走原生的 `steer`；`send(next)` 由适配器暂存，等这一轮结束后作为新的一轮发出，所以每个输入都对应独立的一轮和独立的总结。
- 一轮结束时调用一次 `get_session_stats` 拿上下文占用，拿不到就不填，不会去估算。
- 命令退出码非 0 时，Pi 会标成 `isError`。这里统一记为 `ok=true`，同时带上 `exitCode`：命令确实执行完了，退出码只是它的结果。

### 写一个新的适配器

继承 `BaseSession`，实现 `send`、`interrupt`、`close`，再用 `this.emit(...)` 发出统一事件，序号、监听器、视图和 `waitForIdle` 都由基类处理。可以参考 [`src/adapters/mock.ts`](src/adapters/mock.ts)（约 200 行）和 [`src/adapters/pi.ts`](src/adapters/pi.ts)。

## 测试

```
test/unit/   classify · jsonl · state(fold) · mock · pi-projection（回放一段真实录制的 Pi RPC 记录）
test/live/   真实的 pi 二进制 + 本地假的 OpenAI 兼容服务（test/fixtures/fake-openai.ts）
             不需要 API key，也不需要外网：工具调用、失败分类、打断、排队、续接、拒绝选项
```

重新录制 Pi 的原始记录：`node scripts/probe-pi.ts > test/fixtures/pi-tool-round.jsonl`

## 目录结构

```
src/types.ts            抽象层本身（类型即规格）
src/state.ts            fold：事件 → SessionView / TurnSummary / 状态行
src/session-base.ts     适配器基类 + run() 辅助函数
src/classify.ts         工具名 → 8 类，错误信息 → 7 类
src/jsonl.ts            严格的 JSONL 分行（只认 LF）
src/adapters/mock.ts    脚本化 mock
src/adapters/pi.ts      Pi RPC 会话
src/adapters/pi-projection.ts  Pi 记录 → 事件（纯函数）
```

## License

MIT
