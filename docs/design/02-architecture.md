# 02 · 架构

## 组件

```mermaid
flowchart TB
  subgraph Phone["iPhone"]
    APP["moon-bot iOS App<br/>SwiftUI"]
  end
  subgraph Server["自托管（VPS / 家里的常开机器）"]
    HUB["Hub<br/>Node.js + SQLite"]
    APNS[("APNs")]
  end
  subgraph DevA["设备 A"]
    NODEA["moon-bot Node"]
    KAPA["kimi web --json<br/>127.0.0.1:随机端口"]
    FSA[("代码仓库 / worktree")]
  end
  subgraph DevB["设备 B"]
    NODEB["moon-bot Node"]
    KAPB["kimi web --json"]
  end
  APP <-->|REST + WSS| HUB
  HUB -->|推送| APNS --> APP
  NODEA -->|出站 WSS，长连接| HUB
  NODEB -->|出站 WSS，长连接| HUB
  NODEA <-->|REST + WS，Bearer token| KAPA
  NODEB <--> KAPB
  KAPA --- FSA
```

| 组件 | 运行位置 | 职责 | 存储 |
|---|---|---|---|
| **iOS App** | iPhone | 唯一的用户入口：设备、Agent、任务、对话、授权、设置 | 本地缓存 |
| **Hub** | 自托管服务器 | 账号和配对、设备注册、Agent 定义、权限策略、任务路由、事件汇总和持久化、推送 | SQLite（单文件） |
| **Node** | 每台设备 | 守护 `kimi web`；执行 Hub 下发的指令；KAP 事件 → 统一事件；本地权限白名单；上报设备状态 | 本地配置 + 事件缓冲 |
| **kimi web（KAP）** | 每台设备 | Kimi Code 本身：会话、轮次、工具、worktree、子 agent | `~/.kimi-code` |

## 连通方式

**设备主动连 Hub**（出站 WebSocket），原因有三：
- KAP 默认只监听 `127.0.0.1`，不应该暴露到网络上；
- 设备通常在 NAT 后面，没有公网 IP；
- Hub 是唯一需要被外部访问的服务，只需要部署一个 HTTPS 入口。

Hub 的公网入口可以任选：带域名的 VPS、Cloudflare Tunnel、Tailscale Funnel。App 和所有 Node 都只认这一个地址。

断线时，Node 自动重连（指数退避），并带上最后确认的事件序号续传（见 [05-protocols.md](05-protocols.md)）。

## 技术选型

| 部分 | 选型 | 理由 |
|---|---|---|
| Node | TypeScript（Node.js ≥ 22），零或极少依赖 | Kimi Code 本身就需要 Node.js；直接复用现有的核心事件层 |
| Hub | TypeScript（Node.js ≥ 22）+ SQLite（`node:sqlite`） | 和 Node 共用类型；单文件部署，备份简单 |
| iOS | SwiftUI，iOS 17+，`URLSessionWebSocketTask`，APNs | 原生体验；推送是授权场景的刚需 |
| 共享协议 | JSON Schema 定义消息，生成 TS 类型和 Swift `Codable` | 三端（App、Hub、Node）的消息格式保持一致 |

## 仓库结构（目标）

```
moon-bot/
  packages/
    core/        统一事件、状态 fold、分类（来自现有 src/）
    kap/         KAP 客户端 + KAP → 统一事件的翻译
    protocol/    App↔Hub、Hub↔Node 消息定义（JSON Schema → TS / Swift）
    node/        设备守护进程（CLI：moon-bot-node）
    hub/         控制中心（HTTP + WS + SQLite + APNs）
  apps/
    ios/         SwiftUI App
  docs/design/   本目录
```

## 部署形态

| 形态 | 说明 |
|---|---|
| **最小** | Hub 和 Node 跑在同一台常开的机器上，iOS 通过 Tailscale 或 Cloudflare Tunnel 访问 |
| **常规** | Hub 放在 VPS 上，各台设备装 Node |
| **开发** | 全部跑在一台机器上，Node 连 `ws://127.0.0.1`，iOS 模拟器访问本机 |

## 为什么不直接让 App 连每台设备的 KAP

- 要给每台设备开端口或组网，而且 KAP 的 token 会离开设备；
- 权限策略、审计、推送、离线时排队这些事，都需要一个常在线的中心；
- 一个 agent 跨多台设备时，需要有一个地方来做调度和汇总。
