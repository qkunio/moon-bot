# moon-bot 设计文档

> 状态：**设计阶段**。本目录描述目标系统；仓库里现有的代码（`src/`）是从 harness-bridge 继承的核心事件层，会按 [09-roadmap.md](09-roadmap.md) 重构。

| 文档 | 回答什么问题 |
|---|---|
| [01-product.md](01-product.md) | 做什么、给谁用、核心场景、不做什么 |
| [02-architecture.md](02-architecture.md) | 由哪些组件组成、怎么部署、怎么连通、技术选型 |
| [03-domain-model.md](03-domain-model.md) | 设备、Agent、任务、会话、交互这些概念怎么定义，各有哪些状态 |
| [04-permissions.md](04-permissions.md) | 三层权限怎么设计、授权请求怎么判定、审计怎么记 |
| [05-protocols.md](05-protocols.md) | App ↔ Hub、Hub ↔ Node 之间的接口和消息 |
| [06-kap-integration.md](06-kap-integration.md) | Node 怎么调用 Kimi Code 的 KAP，KAP 事件怎么翻译成统一事件 |
| [07-security.md](07-security.md) | 配对、凭证、威胁模型 |
| [08-ios-app.md](08-ios-app.md) | iOS App 的页面、交互、推送 |
| [09-roadmap.md](09-roadmap.md) | 分阶段计划、现有代码怎么重构、待验证事项 |
| [core-events.md](core-events.md) | 统一事件层规格（继承自 harness-bridge） |

## 一页总览

```mermaid
flowchart LR
  iOS["📱 iOS App<br/>唯一入口"] <-->|HTTPS + WSS<br/>APNs 推送| Hub["🧭 Hub（自托管）<br/>设备 · Agent · 权限 · 路由 · 历史"]
  Hub <-->|设备主动外连 WSS| N1["💻 Node @ 设备 A"]
  Hub <-->|设备主动外连 WSS| N2["🖥 Node @ 设备 B"]
  N1 <-->|127.0.0.1| K1["kimi web（KAP）<br/>N 个会话"]
  N2 <-->|127.0.0.1| K2["kimi web（KAP）<br/>N 个会话"]
```

- **只支持 Kimi Code**：每台设备用官方 CLI 的 `kimi login` 登录，使用的就是你的 Kimi Code 订阅。
- **单一入口**：所有操作都在 iOS App 里完成，包括建 agent、派任务、看进度、批准操作、管设备。
- **Agent 是一等公民**：可以自定义名字、职责、能用的设备和目录、模型、权限策略，一个 agent 可以在多台机器上工作。
