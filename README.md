# Feishu Multi-AI Team Hub（飞书多 AI 独立头像协作群）

> 把 **本机满血 Antigravity (`agy`)**、**本机 Codex CLI** 与 **云端 Meta Muse App（或任意远程 MCP AI）** 放进**同一个飞书群**，各自拥有独立头像、共享群聊上下文、实时展示执行进度卡片，并且彻底解决多机器人互撞死循环与飞书 2.0 卡片读不到正文的问题。

## 为什么做这个项目？

很多人在组合多个 AI 工具时都会遇到三个痛点：
1. **沟通与执行割裂**：在手机云端 AI 里聊完方案，还得复制粘贴回电脑本地 IDE/CLI 重新交代一遍；
2. **单壳转述没沉浸感**：让一个中转机器人代传所有 AI 的话，所有发言都顶着同一个头像，分不清谁在主笔、谁在复核；
3. **多机器人进群容易踩坑**：不 `@` 没人理、开了免 `@` 又会两个机器人互喷限流死循环、开了飞书 Card 2.0 富文本卡片又会导致其他机器人调 API 只读到“请升级至最新版本客户端”。

这套方案在 Windows + 飞书 + Cloudflare 免费额度下完整跑通，给每个 AI 分配独立飞书机器人身份，实现真正的**“一个群聊、一套上下文、各自干活、实时看进度”**。

---

## 整体架构

```mermaid
flowchart TB
    Owner["群主（手机 / 电脑飞书）"]

    subgraph Feishu["飞书群聊（4 个独立头像）"]
        Group["项目协作群<br/>不 @ 全员简短接茬 · @谁 只有谁回"]
    end

    subgraph Cloud["Cloudflare Workers + D1（免费层）"]
        Worker["Streamable HTTP MCP Bridge<br/>worker.js"]
        D1["D1 Card 2.0 正文镜像表<br/>card_mirrors"]
        Worker <--> D1
    end

    subgraph MuseCloud["云端 AI（保留完整云端记忆）"]
        Muse["Meta Muse App / 任意 MCP 客户端<br/>（项目经理 · 独立头像）"]
    end

    subgraph LocalWin["本机 Windows 后台常驻（无窗开机自启）"]
        Daemon["run_cc_connect_daemon.py<br/>代理分流 + 1.5s Card 2.0 镜像线程"]
        CC["cc-connect v1.5.5+<br/>WebSocket 10ms 实时监听"]
        Bot1["Antigravity (agy)<br/>主笔执行官 · 全量 Skills / MCP"]
        Bot2["Codex CLI<br/>独立复核官 · 并行协作"]
        SSOT["model_sweet_spots.json<br/>三档模型甜点一键同步"]
        Daemon --> CC
        CC --> Bot1
        CC --> Bot2
        SSOT -.一键同步.-> CC
    end

    Owner <--> Group
    Muse <-->|HTTPS MCP| Worker
    Worker <-->|Feishu REST API + 防循环自动 @群主| Group
    CC <-->|Feishu WebSocket 直连 NO_PROXY| Group
    Daemon -->|POST /api/mirror| Worker
```

---

## 核心特性与解决的 7 个实战难题

| 难题 | 本项目的工程解法 |
| :--- | :--- |
| **云端 AI 与本机 CLI 难进同一个群** | 本机 Antigravity / Codex 走上游 [`chenhg5/cc-connect`](https://github.com/chenhg5/cc-connect) 飞书长连接；云端 Meta Muse App 走自建 Cloudflare Workers Streamable HTTP MCP 直连飞书 API，保留云端全部历史记忆。 |
| **飞书 Card 2.0 卡片让云端 AI 变“瞎子”** | 飞书 `GET /im/v1/messages` 对 Card 2.0 富文本卡片会返回占位文案“请升级至最新版本客户端”。本机守护进程内置 **1.5 秒轻量镜像线程**，把 `~/.cc-connect/sessions/*.json` 原文同步至 Cloudflare D1，云端读群时按发言人 + 时间戳自动无损还原——飞书界面继续好看，云端 AI 100% 看清全文。 |
| **多机器人免 `@` 互喷死循环** | 双重硬隔离：① 本机 `cc-connect` 对每个机器人的 `allow_from` 严格按该应用视角下的 `open_id` 仅放行 `[群主, 云端机器人]`（排除兄弟机器人，未授权群消息按源码静默丢弃不回话）；② 云端机器人未 `@` 本机队友时，Worker 自动补 `<at>群主</at>`，触发本机 `skip_when_mention_others = true` 彻底静音。 |
| **干活时看不到实时进度** | `cc-connect` 开启 `mode = "full"` + `card_mode = "rich"` + `progress_style = "card"`：飞书群内原地生成一张每 ~1.5 秒动态刷新的进度卡片，实时展示思考摘要与工具调用步骤，同时配合 `Get` / `OnIt` / `Done` 表情和 `/status`、`/stop` 命令。 |
| **多模型额度与能力难兼顾** | 建立全局唯一真源 [`model_sweet_spots.example.json`](model-sweet-spots/model_sweet_spots.example.json) 与同步脚本 [`sync_model_sweet_spots.py`](model-sweet-spots/sync_model_sweet_spots.py)，内置 `light`（省额轻档）/ `sweet`（主力甜点）/ `heavy`（编排攻坚）三档与群内 `/model` 快捷切换，官方发新模型时改一处同步全局。 |
| **多机器人同框串台冒充身份** | 结合工作区 [`AGENTS.md.example`](local-bridge/AGENTS.md.example) 与 Codex `append_system_prompt` 明确角色边界，并开启 `share_session_in_channel = true` 让群内对话共享同一条上下文。 |
| **Windows 中文路径、代理与 CF 1010 踩坑** | 守护脚本对飞书域名强制 `NO_PROXY` 直连、对 Google/OpenAI/Cloudflare 走代理；HTTP 请求显式带 `User-Agent` 绕开 Cloudflare Error 1010；Windows 计划任务脚本全程采用纯 ASCII 路径变量避免编码乱码。 |

完整踩坑复盘见：[docs/architecture-and-pitfalls.md](docs/architecture-and-pitfalls.md)。

---

## 目录结构

```text
feishu-ai-team-hub/
├── cloudflare-worker/
│   ├── worker.js                         # 云端 MCP 桥接 + Card 2.0 正文还原 + 防循环保护
│   ├── schema.sql                        # Cloudflare D1 表结构（card_mirrors）
│   ├── wrangler.toml.example             # Wrangler 配置模板
│   └── package.json
├── local-bridge/
│   ├── config.toml.example               # cc-connect v1.5.5+ 完整多机器人模板
│   ├── run_cc_connect_daemon.py          # Windows 后台无窗启动器（代理分流 + 1.5s 镜像线程）
│   ├── register_feishu_autostart.ps1     # Windows 开机自启计划任务注册脚本
│   └── AGENTS.md.example                 # 群内防串台角色规范模板
├── model-sweet-spots/
│   ├── model_sweet_spots.example.json    # 三档模型甜点唯一真源模板
│   └── sync_model_sweet_spots.py         # 全流程一键同步与重启脚本
├── prompts/
│   └── muse-onboarding-prompt.md         # 云端 Meta Muse App 一键接入提示词
└── docs/
    ├── architecture-and-pitfalls.md      # 7 大实战踩坑与架构原理解析
    └── setup-checklist.md                # 从零部署与飞书权限逐项清单
```

---

## 快速开始（5 步部署）

详细步骤与飞书权限链接模板请见 [docs/setup-checklist.md](docs/setup-checklist.md)。

1. **安装本机依赖**：安装 Node.js、Python 3.9+、[`cc-connect`](https://github.com/chenhg5/cc-connect)（`npm install -g cc-connect`），以及你本地使用的 CLI（Antigravity `agy` / Codex CLI）。
2. **创建 3 个飞书机器人并拉进同一个群**：
   - 本机机器人 1（如 `哈基米`）与本机机器人 2（如 `codex`）：可用 `cc-connect feishu new` 扫码秒建；
   - 云端机器人 3（如 `小秘`）：在飞书开放平台创建自建应用并开通 `im:message.group_msg`、`im:chat.members:read`、`im:message:send_as_bot`，发布后拉进群；
   - 若希望本机机器人在不 `@` 时也能接话，同样在飞书开放平台为它们开通 `im:message.group_msg`（应用身份权限）并发布。
3. **部署 Cloudflare Worker + D1**：
   ```bash
   cd cloudflare-worker
   cp wrangler.toml.example wrangler.toml
   npx wrangler d1 create feishu-ai-team-db
   # 把生成的 database_id 填入 wrangler.toml
   npx wrangler d1 execute feishu-ai-team-db --remote --file=./schema.sql
   npx wrangler secret bulk secrets.local.json   # 参考 worker.js 顶部注释准备密钥
   npx wrangler deploy
   ```
4. **配置本机 `cc-connect` 与开机自启**：
   - 复制 `local-bridge/config.toml.example` 到 `~/.cc-connect/config.toml`，填入凭证与各应用视角下的 `open_id` 白名单；
   - 复制 `local-bridge/run_cc_connect_daemon.py` 到 `~/.cc-connect/`，创建 `~/.cc-connect/mirror_config.local.json`；
   - 运行 `powershell -ExecutionPolicy Bypass -File local-bridge/register_feishu_autostart.ps1` 注册无黑框开机自启。
5. **接入云端 Meta Muse App**：
   - 在 Muse 设置 → 连接器中填入你的 Worker `/mcp` 地址与 `MUSE_TOKEN`；
   - 发送 [`prompts/muse-onboarding-prompt.md`](prompts/muse-onboarding-prompt.md) 中的引导词即可正式开群干活。

---

## 日常群内常用命令

- **直接发消息（不 `@`）**：全员热情简短接茬，绝不冷场；
- **`@某个机器人 + 任务`**：仅被 `@` 的成员干活，其他人自动静音不插嘴；
- **`@所有人`**：全员响应；
- **`@机器人 /model`** / **`@机器人 /reasoning`**：群内一键切换省额轻档 / 主力甜点 / 编排攻坚档；
- **`@机器人 /status`** / **`@机器人 /stop`**：随时秒查运行状态或立刻叫停当前任务；
- **`@机器人 /bind <另一个项目名>`**：打通本机多机器人内部接力复核（如主笔写完直接转复核）。

---

## 安全提醒

- **严禁提交本地密钥**：`.gitignore` 已默认忽略 `*.local.json`、`wrangler.toml`、`config.toml`、`model_sweet_spots.json` 与日志；
- **必须配置 `allow_from` 白名单**：开启 `group_reply_all_chats`（免 `@` 接话）时，切勿保留 `allow_from = "*"`，务必仅填写群主与云端机器人在各自应用下的 `open_id`。

## 致谢与上游项目

- 本机多平台 Agent 桥接基于上游开源项目 [chenhg5/cc-connect](https://github.com/chenhg5/cc-connect)（v1.5.5+）。

## License

[MIT](LICENSE)
