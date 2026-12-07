# 09 · 路线图

## 阶段

| 阶段 | 内容 | 完成标志 |
|---|---|---|
| **M0 · 重构 + KAP 客户端** | 仓库改为 monorepo；`packages/core` 承接现有代码；新增 `packages/kap`：启动或接入 kimi web、REST 客户端、WS 订阅、KAP → 统一事件；测试用临时 `KIMI_CODE_HOME` + 假的 OpenAI 服务 | 本机一个 KAP 会话完整跑通一轮：prompt / steer / cancel / interaction / 失败分类 |
| **M1 · Node + Hub（单机）** | `packages/node`：守护 kimi web、出站 WS、设备层白名单、事件缓冲续传；`packages/hub`：SQLite、设备 / Agent / 任务、权限判定、App REST + WS；提供一个 CLI 客户端代替 App 做验证 | 用 CLI 创建 agent → 派任务 → 收到授权请求 → 批准 → 完成，全程审计 |
| **M2 · iOS App MVP** | 4 个 Tab；对话页流式渲染；授权；APNs 推送（含通知上的批准按钮）；扫码配对 | 在手机上完成 M1 的整个流程 |
| **M3 · 多设备** | 设备配对码、多台 Node 同时在线、Agent 授权多台设备、离线排队、健康检查（Kimi 未登录 / 版本过旧） | 两台机器同时出现在 App 中，并各自执行任务 |
| **M4 · 多 Agent 协作** | 任务交接（agent A 的产出作为 agent B 的输入）、调度器（按设备负载和 agent 职责分配）、评估 Kimi `swarm_mode` / goals、用量面板 | 一个需求拆给多个 agent 并行完成，在 App 里能看到整条链路 |

## 现有代码怎么处理（M0）

| 现在 | 去向 |
|---|---|
| `src/types.ts`、`state.ts`、`classify.ts`、`jsonl.ts`、`session-base.ts` | → `packages/core`；扩展事件：`permission.requested/resolved`、`todo.updated`、`goal.updated`；显示状态增加 `waiting` |
| `src/adapters/mock.ts` | → `packages/core/testing`（给 Hub、Node 和 App 开发时模拟 agent 用） |
| `src/adapters/pi*.ts` | **删除**（Kimi 专属）；保留在 git 历史和 `harness-bridge` 标签里 |
| `test/fixtures/fake-openai.ts` | → 共享测试工具；KAP 的 live 测试同样把模型指向它 |
| `examples/` | 改写为基于 KAP 的示例 |
| `docs/spec.md` | 已迁至 `docs/design/core-events.md` |

重构前已打 `harness-bridge-v0.1` 标签，保留原来的多 harness 版本。

## 待验证事项（越早越好）

| # | 问题 | 影响 | 怎么验证 |
|---|---|---|---|
| 1 | `manual` 模式下所有风险操作都会产生 interaction 吗？ | 权限设计的根基 | M0：用假模型服务脚本化触发 Bash / Edit / Write / 联网，看是否都产生 interaction |
| 2 | `agent_config.profile` 能否承载 agent 职责 | 职责传递方案 A 还是 B | M0：读 Kimi 文档和源码，再实测 |
| 3 | 同一账号多台设备并发运行是否有限制 | 多设备体验、额度 | M3 前用真实账号做小规模测试（需要用户同意） |
| 4 | `turn.usage` 的字段 | 用量面板、预算 | M0 |
| 5 | 临时 `KIMI_CODE_HOME` + `KIMI_MODEL_*` 环境变量的方式在 2.9.0 的 KAP 下是否依然可用 | 免费的自动化测试 | M0 第一步 |
| 6 | iOS 后台时的实时性 | 推送策略 | M2 |

## 不在计划内（先记下来）

- Android / Web 客户端
- 多用户、团队、共享 agent
- 官方托管的 Hub
- 除 Kimi Code 以外的 agent
