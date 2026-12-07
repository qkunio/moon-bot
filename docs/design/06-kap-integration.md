# 06 · KAP 集成（Node ↔ Kimi Code）

> 依据：本机 Kimi Code **2.9.0** 的 `kimi web --json` 实测，以及它自带的 `GET /api/v1/kap.md`、`/openapi.json`、`/asyncapi.json`（KAP 协议 `1.0.0`）。这些文档是 Kimi Code 的内容，本仓库不收录原文；Node 运行时可以直接从本机服务读取。

## 1. 启动和连接

```
Node 启动
 ├─ 检查 `kimi --version`（要求 ≥ 2.7.0，KAP 1.0.0）
 ├─ 优先接入已在运行的 Kimi Desktop / kimi web（读 $KIMI_CODE_HOME/server/instances/*.json + server.token）
 └─ 否则自己启动：kimi web --json --port 0
      stdout 第一行：{"origin":"http://127.0.0.1:PORT","ws_url":"ws://…/api/v1/ws","token":"…","kimi_agent_protocol_version":"1.0.0"}
 ├─ GET /api/v1/meta   → capabilities（2.9.0 实测：websocket, tasks, session_wait, session_continue, interactions_list, agent_close, mcp, file_upload, fs_query, feedback）
 ├─ GET /api/v1/auth   → models_ready、managed_provider.status（判断 Kimi 是否已登录）
 ├─ GET /api/v1/models → 可用模型，含 support_efforts
 └─ 连接 ws_url（Bearer），收到 server ping 时回 pong（每 10 秒一次，20 秒无消息会被断开）
```

kimi web 意外退出时，Node 负责重启它，并把会话重新订阅回来（`subscribe` 后服务端会先补发一份 `turns` 快照）。

## 2. 控制映射

| moon-bot（Hub → Node） | KAP |
|---|---|
| `session.open` | `POST /api/v1/sessions` `{ workspace_id \| workspace_root, title, agent_config: { model, thinking, permission_mode: "manual", profile? }, worktree?: { source_branch } }`，随后 WS `subscribe { session_id }` |
| 首条 prompt（带职责简报） | `POST /sessions/{id}/prompts` `{ prompt_id, content: [{type:"text", text}] }` → `status: running \| queued` |
| `session.prompt`（空闲时） | 同上 |
| `session.prompt`（忙时，排队） | 同上；服务端原生排队（`queued`） |
| `session.steer` | `POST /sessions/{id}/steer` `{ prompt_id, content }`，在下一个安全点注入，可能开出一个延续轮次（continuation turn） |
| 撤回排队的 prompt | `POST /sessions/{id}/prompts/{prompt_id}:abort` |
| `session.cancel` | `POST /sessions/{id}:cancel` `{ include_background }` |
| `session.continue` | `POST /sessions/{id}:continue`（`40940` 表示不可继续） |
| `interaction.answer` | `POST /sessions/{id}/interactions/{iid}` `{ kind: "approval", decision }` 或 `{ kind: "question", answers }` |
| 历史 | `GET /sessions/{id}/agents/{agent_id}/turns?page_size=&before_ordinal=` |
| 文件改动 | `GET /sessions/{id}/file-history/changes` |
| 停止子任务 | WS `task_stop { task_id }` |

**错误码**（KAP 的 JSON 包装 `code`）：`40001` 参数错误 · `40401` 会话不存在 · `40901` 会话忙 · `40927` prompt_id 冲突 · `40931` 会话被其他进程锁定 · `40940` 不可继续。HTTP `401`/`403`/`429` 表示认证失败或限流。

## 3. 事件映射（KAP WS → 统一事件）

| KAP WS 帧 | 统一事件 |
|---|---|
| `turn` `turn.started` | `turn.started`（`turnId` = KAP `turn_id`） |
| `turn` `turn.ended`（`outcome: completed / interrupted / failed`，`error`） | `turn.ended`；`failed` 时把 `error.code` / `status_code` / `message` 归入 7 类错误；`turn.usage` → `usage` |
| `turn_updated`（`retry` 状态） | `retry` |
| `item` `item.started` `assistant_message` + `item_delta field=text` | `message`（增量，`messageId` = `item_id`） |
| `item` `reasoning` + `item_delta field=text` | `reasoning` |
| `item` `item.started` `tool_call` | `tool.started`（`name`、`kind` = 分类结果、`input`、`detail`） |
| `item_delta field=input_text` | （参数流式片段，不产生事件） |
| `item_updated set.stage = awaiting_approval` | 显示状态切到 🙋 waiting（交互帧随后到达） |
| `item_delta field=output` | `tool.progress` |
| `item` `item.ended` `tool_call`（`output` / `error`） | `tool.ended`（`ok = !error`） |
| `item_removed` | `other`（重试导致这一步被重启） |
| `interaction` `status: pending` | `permission.requested`（approval 或 question，含 `tool_name`、`action`、`tool_input_display`） |
| `interaction` `status: ended` | `permission.resolved`（`outcome`） |
| `agent`（`status`、`compacting`、`model`、`thinking`、`permission_mode`、`profile_revision`） | `config.changed`；`compacting` 的变化 → `compaction.started/ended` |
| `context`（`context_tokens` / `max_context_tokens`） | `usage`（`contextUsed` / `contextMax`） |
| `task`（`kind: shell / subagent`，`status`，`outcome`，`child_agent_id`） | `subagent.started/ended` 或后台任务事件 |
| `todo` / `goal` | `todo.updated` / `goal.updated`（moon-bot 扩展，给 App 展示） |
| `notice`（`level: warning / error`） | `error` 或 `other` |
| 其他帧 | `other` |

**归属**：`agent_id === "main"` 对应 `agentPath: []`，其他 `agent_id` 对应 `agentPath: [agent_id]`。子 agent 默认不订阅，App 展开查看时再订阅。

## 4. Agent 职责怎么传给 Kimi

KAP 2.9.0 的 `agent_config` 有 `model`、`thinking`、`permission_mode`、`plan_mode`、`swarm_mode`、`goal_objective`、`profile` 等字段，**没有单独的系统提示词字段**（`/meta` 里没有 `session_append_system_prompt` 能力）。两种方案：

| 方案 | 做法 | 优缺点 |
|---|---|---|
| **A. 开场简报**（v1 默认） | 每个新会话的第一条 prompt 前面加上 agent 的职责简报（Goal / Constraints / 可用目录） | 简单、可靠；但简报会占用上下文，压缩后可能被淡化 |
| **B. Kimi agent profile** | Node 把 agent 的职责写成 Kimi 自定义 agent 文件，同步到设备上 Kimi 的 agent 目录，开会话时用 `agent_config.profile` 选中 | 原生、持久；**待验证**：profile 文件的格式、目录位置，以及能否通过 KAP 选中 |

## 5. 已知限制与待验证

- [ ] `permission_mode: manual` 下，是否所有有风险的工具调用都会产生 interaction（包括 Edit / Write / Bash / 联网）
- [ ] `agent_config.profile` 的语义和 profile 文件格式（第 4 节方案 B）
- [ ] 同一个 Kimi 账号在多台设备上同时运行时，是否有并发限制、额度怎么计算
- [ ] `turn.usage` 的具体字段（用于用量面板）
- [ ] 接入已在运行的 Kimi Desktop 时会话的归属（Desktop 的 `wm_*` 托管工作区）
- [ ] `swarm_mode`（Kimi 原生的多 agent 模式）能否作为 M4 多 agent 协作的基础
