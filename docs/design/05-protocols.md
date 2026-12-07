# 05 · 协议

两条链路：**App ↔ Hub** 和 **Hub ↔ Node**。Node ↔ KAP 见 [06-kap-integration.md](06-kap-integration.md)。

所有消息都用 JSON Schema 定义，放在 `packages/protocol/`，再生成 TypeScript 类型和 Swift `Codable`。

## 1. Hub ↔ Node

一条由 Node 主动发起的 WSS 长连接：`wss://hub.example.com/v1/node`。

### 连接与认证

```jsonc
// Node → Hub（连接后的第一条消息）
{ "type": "hello", "deviceId": "dev_…", "token": "<设备凭证>", "node": "0.1.0",
  "kimi": { "version": "2.9.0", "auth": "authenticated", "capabilities": ["websocket","tasks","session_wait", "…"] },
  "resume": { "lastAckedSeq": 18342 } }

// Hub → Node
{ "type": "welcome", "hubTime": 1796613159866, "replayFrom": 18343 }
```

### 消息格式

```jsonc
// 请求（Hub → Node 或 Node → Hub）
{ "type": "req", "id": "r_123", "method": "session.open", "params": { … } }
// 应答
{ "type": "res", "id": "r_123", "ok": true, "result": { … } }
{ "type": "res", "id": "r_123", "ok": false, "error": { "code": "denied_by_device", "message": "…" } }
// 事件（Node → Hub），带递增序号，Hub 定期确认
{ "type": "evt", "seq": 18343, "event": { … } }
{ "type": "ack", "seq": 18343 }
```

### Hub → Node 的方法

| 方法 | 参数 | 对应的 KAP 调用 |
|---|---|---|
| `device.refresh` | — | `GET /meta`、`/auth`、`/models`、`/workspaces` |
| `session.open` | agent 快照（role、model、effort、isolation）、workspaceRoot、title | `POST /sessions`（workspace、agent_config、worktree） |
| `session.attach` | kapSessionId | 订阅一个已有会话（包括在电脑上直接用 `kimi` 开的） |
| `session.prompt` | sessionRef、text、promptId | `POST /sessions/{id}/prompts` |
| `session.steer` | sessionRef、text | `POST /sessions/{id}/steer` |
| `session.cancel` | sessionRef、includeBackground | `POST /sessions/{id}:cancel` |
| `session.continue` | sessionRef | `POST /sessions/{id}:continue` |
| `session.close` | sessionRef、archive? | 取消订阅；可选 `:archive` |
| `interaction.answer` | sessionRef、interactionId、decision | `POST /sessions/{id}/interactions/{iid}`（先过设备层复核） |
| `history.turns` | sessionRef、beforeOrdinal、pageSize | `GET /sessions/{id}/agents/{agent}/turns` |
| `files.changes` | sessionRef、turnId | `GET /sessions/{id}/file-history/changes` |
| `node.stop_all` | — | 对所有会话执行 `:cancel`，包括后台任务 |

### Node → Hub 的事件

```jsonc
{ "type": "evt", "seq": 18343, "event": {
    "kind": "session",                 // 或 device / interaction
    "session": { "deviceId": "dev_…", "kapSessionId": "session_…" },
    "body": { "type": "tool.started", "callId": "…", "name": "Bash", "kind": "run_command", "detail": "npm test" },
    "agentPath": [], "turnId": "…", "at": 1796613159866
}}
```

- `body` 就是统一事件（[core-events.md](core-events.md)），另外加上 moon-bot 的扩展事件：`permission.requested` / `permission.resolved`、`todo.updated`、`goal.updated`、`task.*`（KAP 的后台任务）。
- 默认不带 KAP 原文，避免流量太大。需要排查时，可以请求 Node 回传原始帧（`debug.raw`）。

### 断线与续传

- Node 把事件缓冲在本地（环形缓冲区，默认 10 MB）。重连时，Hub 在 `welcome.replayFrom` 里告诉 Node 从哪一条开始重发。
- 缓冲溢出时，Hub 改为通过 KAP 订阅时的 `turns` 快照（`session.attach`）重新同步会话状态。
- 设备离线期间派的任务进入 `pending`，设备上线后自动下发。

## 2. App ↔ Hub

### REST（`https://hub.example.com/v1/…`）

| 资源 | 接口 |
|---|---|
| 配对 | `POST /pair/app`（扫码换取 App 凭证）、`POST /devices/pairing-codes`（生成设备配对码） |
| 设备 | `GET /devices`、`GET /devices/{id}`、`PATCH /devices/{id}`、`DELETE /devices/{id}` |
| Agent | `GET/POST /agents`、`GET/PATCH/DELETE /agents/{id}`、`POST /agents/{id}:disable` |
| 任务 | `GET /tasks?agent=&device=&status=`、`POST /tasks`、`GET /tasks/{id}`、`POST /tasks/{id}:prompt`、`:steer`、`:cancel`、`:continue`、`:close` |
| 历史 | `GET /tasks/{id}/turns?before=` |
| 交互 | `GET /interactions?status=pending`、`POST /interactions/{id}`（批准 / 拒绝 / 回答） |
| 审计 | `GET /audit?agent=&device=&since=` |
| 推送 | `POST /push/register`（APNs device token） |
| 全局 | `POST /stop-all` |

### 实时：`wss://hub.example.com/v1/app`

App 在前台时保持连接，按需订阅：

```jsonc
{ "type": "subscribe", "topics": ["overview", "task:tsk_123"] }
```

| topic | 推送内容 |
|---|---|
| `overview` | 所有 agent 和设备的显示状态变化（首页状态面板用） |
| `task:<id>` | 该任务的完整统一事件流（对话页用） |
| `interactions` | 新的待处理授权 |

### 推送（APNs）

App 在后台时不保持 WebSocket，由 Hub 通过 APNs 推送：
- 🙋 **需要你处理**：授权或问题。支持在通知上直接点"批准"或"拒绝"（Actionable Notification）。
- ✅ / ❌ **任务完成或失败**：附一行总结。
- ⚠️ **设备异常**：离线超过阈值、Kimi 未登录。
