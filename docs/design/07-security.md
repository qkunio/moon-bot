# 07 · 安全

## 资产与原则

| 资产 | 存放位置 | 原则 |
|---|---|---|
| Kimi 登录凭证（OAuth / API key） | 各设备的 `~/.kimi-code/credentials` | **永不离开设备**；moon-bot 不读取、不转发 |
| KAP bearer token | 设备上 Node 的内存中（来自 kimi web 的 stdout 或 `server.token`） | 只在本机 127.0.0.1 上使用；写日志前先脱敏 |
| 设备凭证 | 设备（`node.toml` 旁边，权限 0600）+ Hub（只存哈希） | 可以吊销、可以轮换 |
| App 凭证 | iOS Keychain + Hub（只存哈希） | 可以吊销；支持 Face ID 解锁 App |
| 代码和对话内容 | 设备（KAP 会话）+ Hub（事件历史） | Hub 只保存统一事件，不保存原始帧；保存期限可配置 |

## 配对

```mermaid
sequenceDiagram
  participant App
  participant Hub
  participant Node as 新设备 Node
  App->>Hub: 生成设备配对码（已登录）
  Hub-->>App: 一次性配对码 ABCD-1234，10 分钟内有效
  Note over App: 在 App 里显示配对码 / 安装命令
  Node->>Hub: moon-bot-node pair ABCD-1234 --hub https://hub.example.com
  Hub-->>Node: deviceId + 设备凭证（只显示这一次）
  Hub-->>App: 新设备"家里的 Mac"已上线
```

App 与 Hub 首次配对：Hub 首次启动时在终端打印一个二维码（包含 Hub 地址和一次性的 owner 配对码），用 iOS App 扫码完成配对。

## 传输

- App ↔ Hub、Node ↔ Hub 一律走 TLS（`https://` / `wss://`），只有本机开发模式允许 `ws://127.0.0.1`。
- Node 对 Hub 证书做常规校验；可选证书固定（pinning）。
- KAP 只监听 127.0.0.1，绝不加 `--host`，也绝不用 `--dangerous-bypass-auth`。

## 威胁模型（v1）

| 威胁 | 缓解 |
|---|---|
| Hub 被攻破 | 拿不到 Kimi 凭证和 KAP token；越不过设备层白名单（`allow.roots`、`deny`、强制 `manual`）；在设备上可以本地一键断开 |
| 设备凭证泄露 | 在 App 里吊销该设备；凭证绑定 deviceId；连接时的异常（IP、频率）告警 |
| 手机丢失 | App 凭证存在 Keychain，并要求 Face ID；可以在 Hub 端吊销 |
| Agent 越权（提示词注入导致执行危险命令） | 默认 `ask_everything`；设备层 `deny`；worktree 隔离；每次授权都有审计 |
| 恶意仓库内容诱导 agent | worktree 隔离 + 设备层路径白名单；敏感路径（`~/.ssh`、Kimi 凭证目录）默认拒绝访问 |
| 订阅额度被耗尽 | agent 和设备都有并发上限；App 显示用量；可以设置每日 token 预算（待 KAP 用量字段验证后实现） |

## 合规

- 只通过官方 CLI（`kimi`）和它的本地协议（KAP）调用 Kimi Code，使用的是用户自己的订阅。不抓取、不转售、不共享凭证。
- 使用前请阅读 Kimi Code 的服务条款，确认多设备同时使用符合订阅的约定。
