# 03 · 领域模型

## 实体关系

```mermaid
erDiagram
  OWNER ||--o{ DEVICE : owns
  OWNER ||--o{ AGENT : defines
  DEVICE ||--o{ WORKSPACE : has
  AGENT ||--o{ GRANT : "is allowed"
  GRANT }o--|| DEVICE : on
  AGENT ||--o{ TASK : "is assigned"
  TASK ||--|| SESSION : "runs in"
  SESSION }o--|| DEVICE : on
  SESSION ||--o{ TURN : has
  TURN ||--o{ ITEM : contains
  SESSION ||--o{ INTERACTION : raises
  INTERACTION ||--o| DECISION : "resolved by"
```

## Device（设备）

```ts
interface Device {
  id: string;                 // dev_xxx，配对时由 Hub 分配
  name: string;               // "家里的 Mac"
  platform: "darwin" | "linux" | "win32";
  connection: "online" | "offline";
  health: "ok" | "kimi_missing" | "kimi_signed_out" | "kimi_outdated" | "degraded";
  kimiVersion?: string;       // 如 "2.9.0"
  kapCapabilities?: string[]; // /api/v1/meta 的 capabilities
  models?: ModelInfo[];       // /api/v1/models
  limits: { maxConcurrentSessions: number };
  lastSeenAt: number;
}
```

设备状态由 Node 上报，再结合心跳推算：
- **online**：连接正常，且 `health` 为 ok；
- **offline**：心跳超时（30 秒）；
- **health 异常**：在 App 里显示为黄色，并说明原因。例如"Kimi 未登录：请在该机器上运行 `kimi login`"。

## Workspace（工作区）

```ts
interface Workspace {
  deviceId: string;
  root: string;              // 绝对路径
  kapWorkspaceId?: string;   // KAP 的 wd_* / wm_*
  isGitRepo: boolean;
}
```

## Agent

```ts
interface Agent {
  id: string;                    // agt_xxx
  name: string;                  // "前端工程师"
  avatar?: string;               // emoji 或图片
  role: string;                  // 职责说明（会话的开场简报 / Kimi agent profile）
  model?: string;                // "kimi-code/kimi-for-coding"
  effort?: string;               // "low" | "high" | "max"
  grants: Grant[];               // 能去哪里
  policy: PermissionPolicy;      // 能做到什么程度（见 04）
  isolation: "worktree" | "in_place"; // 每个任务是否开独立的 git worktree
  maxConcurrentTasks: number;
  createdAt: number;
}

interface Grant {
  deviceId: string;
  roots: string[];               // 允许的目录；必须落在设备本地白名单之内
}
```

**Agent 和会话的关系**：Agent 是一个长期存在的"人设"，每个任务对应一个 KAP 会话。所以同一个 agent 可以同时在多台设备上、有多个会话。

## Task（任务）

```ts
interface Task {
  id: string;                    // tsk_xxx
  agentId: string;
  deviceId: string;
  workspaceRoot: string;
  title: string;
  status: TaskStatus;
  session?: SessionRef;          // { deviceId, kapSessionId }
  createdAt: number;
  endedAt?: number;
  summary?: TurnSummary;         // 最近一轮的总结（core-events）
}
```

### Task 状态机

```mermaid
stateDiagram-v2
  [*] --> pending : 派发
  pending --> starting : 设备在线
  pending --> pending : 设备离线（排队）
  starting --> running : KAP 会话已创建，prompt 已提交
  starting --> failed : 越权 / 设备拒绝 / Kimi 未登录
  running --> waiting : 出现 pending interaction
  waiting --> running : 已批准 / 已回答
  running --> idle : 本轮结束（completed）
  idle --> running : 追加指令
  running --> interrupted : 被打断
  running --> failed : 本轮失败（附带错误类别）
  idle --> closed : 关闭任务
  interrupted --> running : 继续（KAP :continue）
  failed --> running : 重试
  closed --> [*]
```

## Session / Turn / Item

直接对应 KAP 的同名概念，翻译到统一事件层（[core-events.md](core-events.md)）：

| moon-bot | KAP | 统一事件 |
|---|---|---|
| Session | session（`session_*`） | `session.*` |
| Turn | turn（`turn_id`、`outcome`、`error`、`usage`） | `turn.started` / `turn.ended` |
| Item | `assistant_message` · `reasoning` · `tool_call` · `notification` · `system` | `message` · `reasoning` · `tool.*` · … |
| 子 agent | `agent_id ≠ main`、`task.kind = subagent` | `agentPath = [agent_id]`、`subagent.*` |

## Interaction（交互）

```ts
interface Interaction {
  id: string;                    // KAP interaction_id
  session: SessionRef;
  agentId: string;
  kind: "approval" | "question";
  request: {
    toolName?: string;
    action?: string;
    display?: string;            // tool_input_display，例如 "npm install"
    questions?: Question[];
  };
  status: "pending" | "ended";
  decision?: Decision;
}

interface Decision {
  outcome: "approved" | "rejected" | "cancelled" | "answered" | "dismissed";
  by: "device_policy" | "agent_policy" | "user";
  ruleId?: string;               // 命中的规则
  at: number;
}
```

## 显示状态（给人看的）

在 Raft 的 5 种状态基础上，加了一个 **waiting（等你处理）**，因为手机端最重要的就是"哪个 agent 在等我"：

| 状态 | 含义 | 由什么推出 |
|---|---|---|
| ⚪ offline | 没有在跑 / 设备离线 | 没有活动会话，或设备离线 |
| 🟢 idle | 空闲 | 会话空闲 |
| 💭 thinking | 思考中 | 最近一个条目是 reasoning |
| 🔧 working | 干活中 | 最近一个条目是 message 或 tool_call |
| 🙋 waiting | 等你批准或回答 | 存在 pending interaction |
| 🔴 error | 出错 | 最近一轮失败，或 Kimi 未登录 / 设备异常 |

**Agent 级状态**是它所有活动会话里最紧急的那个，优先级为 waiting > error > working > thinking > idle > offline。
