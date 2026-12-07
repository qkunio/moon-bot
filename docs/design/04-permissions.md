# 04 · 权限

## 三层模型

```mermaid
flowchart TB
  A["① Owner 层（App 账号）<br/>谁能用这个 Hub"] --> B["② Agent 层（在 App 里设置）<br/>这个 agent 能去哪、能自主做到什么程度"]
  B --> C["③ 设备层（设备本地配置，最终否决）<br/>这台机器允许什么"]
```

| 层级 | 设置位置 | 管什么 | 被攻破时的影响 |
|---|---|---|---|
| ① Owner | Hub | 登录、设备配对、App 授权 | — |
| ② Agent | Hub（在 App 里编辑） | 设备和目录授权、模型、自动批准规则、禁止规则、并发 | 只能在设备层允许的范围内活动 |
| ③ 设备 | 设备本地的 `node.toml` | 允许的根目录、允许的 agent、绝对禁止的操作、并发上限 | **最后一道防线**，Hub 改不了 |

## 设备本地配置（示例）

```toml
# ~/.config/moon-bot/node.toml   （只有设备主人能改）
[device]
name = "家里的 Mac"
max_concurrent_sessions = 3

[allow]
roots = ["/Users/me/code", "/Users/me/work"]   # 任何 agent 都出不了这些目录
agents = ["*"]                                  # 或者列出允许的 agent id

[deny]   # 不管 Hub 怎么说，一律拒绝
commands = ["rm -rf /*", "sudo *", "shutdown*", "curl * | sh"]
paths = ["~/.ssh/**", "~/.kimi-code/credentials/**"]

[defaults]
permission_mode = "manual"   # 不允许 Hub 把会话设成 yolo
```

## Agent 策略

```ts
interface PermissionPolicy {
  /** 预设档位，设置下面的规则 */
  preset: "ask_everything" | "trusted_dev" | "read_only" | "custom";
  /** 自动批准：命中就直接批准，不来问你 */
  autoApprove: Rule[];
  /** 永远拒绝：命中就拒绝，也不来问你 */
  deny: Rule[];
  /** 其余情况：问你（默认），或者直接拒绝 */
  fallback: "ask_user" | "reject";
  /** 无人应答时多久自动拒绝 */
  askTimeoutMinutes: number;
}

interface Rule {
  id: string;
  tool?: string;          // KAP tool_name，如 "Bash"、"Edit"、"Write"
  action?: string;        // KAP action
  match?: string;         // 对 tool_input_display 做 glob 匹配，如 "npm test*"
  pathsUnder?: string[];  // 涉及的文件都在这些目录下
}
```

### 预设档位

| 档位 | 自动批准 | 要问你 | 拒绝 |
|---|---|---|---|
| **ask_everything**（新 agent 默认） | 只读操作（读文件、搜索） | 其他所有 | 设备层禁止的 |
| **trusted_dev** | 只读；在 worktree 内编辑；`npm test` / `pytest` / `git status/diff/add/commit` | `git push`、安装依赖、联网、worktree 外的写入 | 设备层禁止的 |
| **read_only** | 只读 | — | 所有写入和命令 |

## 判定流程

**原则：KAP 会话一律以 `permission_mode = manual` 运行。** 这样每个有风险的操作都会变成一个 KAP interaction，由 moon-bot 统一判定。好处是规则集中、可审计、可以在手机上处理。

```mermaid
flowchart TD
  I["KAP: interaction pending<br/>tool=Bash, display='npm install'"] --> D{"③ 设备层 deny？"}
  D -->|命中| R1["拒绝<br/>by=device_policy"]
  D -->|否| G{"在 Grant 目录内？"}
  G -->|否| R2["拒绝<br/>by=device_policy / agent_policy"]
  G -->|是| AD{"② Agent deny？"}
  AD -->|命中| R3["拒绝<br/>by=agent_policy"]
  AD -->|否| AA{"② Agent autoApprove？"}
  AA -->|命中| OK["批准<br/>by=agent_policy"]
  AA -->|否| F{"fallback"}
  F -->|ask_user| ASK["推送到 App<br/>🙋 等你处理"]
  F -->|reject| R4["拒绝"]
  ASK -->|你点批准 / 拒绝| U["by=user"]
  ASK -->|超时| R5["拒绝<br/>by=timeout"]
```

- 设备层规则**在 Node 上判定**：即使 Hub 被攻破、下发了"批准"，Node 也会拦下来。
- Agent 层规则在 Hub 上判定，Node 再按设备层复核一遍后执行。
- `question` 类型的交互（agent 问你问题）永远推送给你，不会自动回答。

## 开会话之前的检查

派任务时，在创建 KAP 会话之前依次检查：
1. 该 agent 有这台设备的 Grant；
2. `workspaceRoot` 在 Grant 的目录之内，且在设备 `allow.roots` 之内；
3. 设备允许该 agent（`allow.agents`）；
4. 没有超过设备和 agent 的并发上限；
5. Kimi 已登录（`/api/v1/auth` 返回 `models_ready`）。

任何一项不通过，任务就进入 `failed`，并说明原因。

## 审计

每一次判定都写进审计日志：

```
2026-12-07 14:03:12  agent=前端工程师  device=家里的Mac  session=session_…
  interaction=int_…  tool=Bash  display="npm install"
  decision=approved  by=user(iPhone)  rule=-
```

在 App 里可以按 agent、设备、时间筛选。

## 紧急停止

- **App**：一键"全部停止"，对所有活动会话执行 `:cancel { include_background: true }`。
- **设备**：本地运行 `moon-bot-node stop`，立即断开 Hub 并关闭 kimi web。
- **Agent**：停用某个 agent 后，它的所有会话都会被取消，新任务也会被拒绝。
