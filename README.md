# moon-bot

**一个 iOS App，统一管理你所有设备上的 Kimi Code Agents。**

每台机器运行官方的 Kimi Code（通过本地 KAP 服务），使用的就是你自己的 Kimi Code 订阅。moon-bot 提供单一入口，用来创建自定义 agent、分配设备和目录、设置职责与三层权限、查看实时状态，以及在手机上批准有风险的操作。

> A single iOS entry point to manage all your devices and custom Kimi Code agents via local KAP servers and a self-hosted Hub.

> **当前状态：设计阶段**。本仓库由 `harness-bridge` 更名重构而来（原多 harness 原型保留在标签 [`harness-bridge-v0.1`](https://github.com/qkunio/moon-bot/tree/harness-bridge-v0.1)）。现已完成全套架构与协议设计文档，即将按 [路线图](docs/design/09-roadmap.md) 从 M0 开始实现。

## 架构总览

```mermaid
flowchart LR
  iOS["📱 iOS App<br/>唯一入口"] <-->|HTTPS + WSS<br/>APNs 推送| Hub["🧭 Hub（自托管）<br/>设备 · Agent · 权限 · 路由 · 历史"]
  Hub <-->|设备主动外连 WSS| N1["💻 Node @ 设备 A"]
  Hub <-->|设备主动外连 WSS| N2["🖥 Node @ 设备 B"]
  N1 <-->|127.0.0.1| K1["kimi web（KAP）<br/>N 个会话"]
  N2 <-->|127.0.0.1| K2["kimi web（KAP）<br/>N 个会话"]
```

- **Kimi 专属**：直接使用 Kimi Code 2.7+ 的 KAP 协议（`kimi web --json`），充分利用原生 git worktree 隔离、steer 插话、`:wait`、授权交互、子 agent 与后台任务。
- **凭证不出设备**：每台设备各自运行 `kimi login`，OAuth / API key 与 KAP token 只留在本机；Node 主动建立出站 WebSocket 连接 Hub，无需暴露本地端口。
- **三层权限与最终否决**：Owner 层（App 账号）→ Agent 层（自动批准 / 拒绝 / 询问策略）→ 设备层（本地 `node.toml` 白名单，Hub 无法绕过）。
- **单一入口的个人 Agent 体验**：自定义 agent 名字、职责、可用设备与目录、模型、权限档位；所有任务都归拢到 6 种显示状态（`offline` / `idle` / `thinking` / `working` / `waiting` / `error`）与每轮一条总结。

## 设计文档

完整设计在 [`docs/design/`](docs/design/README.md)：

| 文档 | 内容 |
|---|---|
| [01-product.md](docs/design/01-product.md) | 产品定位、核心场景、原则与 v1 边界 |
| [02-architecture.md](docs/design/02-architecture.md) | 组件划分、出站连通、技术选型与目标 monorepo 结构 |
| [03-domain-model.md](docs/design/03-domain-model.md) | Device / Workspace / Agent / Task / Interaction 与状态机 |
| [04-permissions.md](docs/design/04-permissions.md) | 三层权限模型、设备本地配置、判定流程、审计与紧急停止 |
| [05-protocols.md](docs/design/05-protocols.md) | Hub ↔ Node 与 App ↔ Hub 协议（REST / WSS / APNs / 断线续传） |
| [06-kap-integration.md](docs/design/06-kap-integration.md) | Kimi Code 2.9.0 KAP 集成细节与事件映射 |
| [07-security.md](docs/design/07-security.md) | 配对流程、凭证隔离、威胁模型与合规说明 |
| [08-ios-app.md](docs/design/08-ios-app.md) | iOS App（SwiftUI）4 个 Tab、交互、推送与本地状态 |
| [09-roadmap.md](docs/design/09-roadmap.md) | M0–M4 路线图、现有代码迁移方案与待验证项 |
| [core-events.md](docs/design/core-events.md) | 统一事件层规格（将迁入 `packages/core`） |

## 仓库现状（M0 重构前）

在进入 M0 代码重构之前，`src/` 保留了继承自 `harness-bridge-v0.1` 的统一事件层、状态 fold 和 mock 适配器，仍可直接运行测试：

```bash
npm install
npm run typecheck
npm run test:unit
node examples/parallel.ts
```

M0 阶段会将 `src/` 中的核心事件与状态层拆为 `packages/core`，删除 Pi 适配器，并新增 `packages/kap`。

## License

MIT
