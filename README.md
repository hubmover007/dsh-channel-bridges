# dsh-channel-bridges

给 DeepSeek Harness（DSH）装上聊天通道：从**飞书**和**微信**直接与你的 DSH Agent 对话，支持交互卡片与跨通道审批。

一个包包含三个插件：

| 插件 | 作用 |
|---|---|
| `interaction-bridge` | 把 `ask_user_question` 提问与工具审批路由到飞书/微信（Web UI 原路径保留），支持飞书交互卡片按钮 |
| `feishu-bridge` | 飞书长连接通道：无需公网地址，通过飞书机器人对话，会话落在 `feishu-workspace` |
| `weixin-bridge` | 微信通道：基于腾讯官方 iLink bot 协议（与 @tencent-weixin/openclaw-weixin 同机制），会话落在 `weixin-workspace` |

## 特性

- **长连接模式**：飞书用 WebSocket 长连接接收事件，不需要公网地址、内网穿透或 Webhook
- **交互卡片**：`ask_user_question` 的选项渲染成飞书卡片按钮，点击即答；审批请求渲染成 ✅批准/❌拒绝 按钮
- **`/stop` 中断**：任务卡住时发 `/stop` 即时中断（与 Web 停止按钮同机制）
- 每个聊天对应独立 DSH 会话，上下文连续；复用 Web 端同款 agent preset 与工具集
- 群聊默认要求 @机器人；单聊默认全回复（均可配置）

## 安装

```sh
dsh plugin --profile web add github:<owner>/dsh-channel-bridges
```

安装后重启 `dsh web`。若只用一个通道，可在你的 `cordis.patch.yml` 里 disable 另一个：

```yaml
- id: weixin-bridge
  disabled: true
```

## 配置

### 飞书（二选一）

**A. 一键扫码创建**（1 分钟）：
```sh
node node_modules/dsh-channel-bridges/setup-feishu.mjs
```
扫码授权后自动创建应用并写入凭证。

**B. 手动创建**：见飞书开放平台，创建自建应用 → 开机器人能力 → 开 `im:message`、`im:message:send_as_bot` 权限 → 订阅 `im.message.receive_v1` + `card.action.trigger`（消息卡片回传交互）事件，订阅方式选**长连接** → 发布。

然后把凭证填入你的 `cordis.patch.yml`：
```yaml
- id: feishu-bridge
  config:
    appId: 'cli_xxx'
    appSecret: 'xxx'
    workspaceName: feishu-workspace
    groupRequireMention: true
    dmMode: open
```

### 微信

运行 `setup-weixin.mjs` 扫码登录（凭证写入 `$DSH_HOME/weixin-accounts.json`），重启生效。

## 命令（在飞书/微信聊天里）

| 命令 | 作用 |
|---|---|
| `/help` | 帮助 |
| `/new` | 当前聊天开启全新会话 |
| `/status` | 会话状态 |
| `/stop` | 中断当前任务 |

## 安全

机器人在本机以完整 DSH Agent 身份运行（同 Web UI 工具集与沙箱策略）。需要审批的操作在无 Web UI 应答时默认拒绝（fail-closed）。

## License

MIT
