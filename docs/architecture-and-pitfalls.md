# 架构原理解析与 7 大实战避坑复盘

本文档记录从零搭建这套「本机多 AI + 云端 Meta Muse 同群独立头像协作系统」过程中真实踩过并彻底解决的 7 个关键工程坑，供复用和二次开发参考。

---

## 坑 1：飞书 Card 2.0 卡片在 REST API 里只返回“请升级至最新版本客户端”

- **现象**：`cc-connect` 为了让表格、代码块、状态脚注渲染美观，默认向飞书发送 `msg_type = "interactive"`（Schema 2.0 卡片）。此时云端机器人调用 `GET /open-apis/im/v1/messages` 拉取群历史时，飞书返回的 body 是：
  ```json
  {"elements":[[{"tag":"img","image_key":"..."},{"tag":"text","text":"请升级至最新版本客户端，以查看内容"}]]}
  ```
  导致云端 AI 完全看不见本机 AI 回复的正文。
- **解法（Card 2.0 Plaintext Hydration）**：
  1. `cc-connect` 每轮对话结束都会把完整未截断的 Markdown 原文写入 `~/.cc-connect/sessions/<project>_*.json`（时间戳与飞书消息创建时间偏差通常 < 1 秒）；
  2. 本机守护脚本 `run_cc_connect_daemon.py` 内置 1.5 秒轻量后台线程，仅检测文件 `mtime` 变化，将新增的 `assistant` 原文去重后推送至 Cloudflare Worker `POST /api/mirror` 存入 D1 `card_mirrors`；
  3. 云端 `feishu_read_group` 检测到 `interactive` 占位文案时，按 `(sender, |ts_ms - create_time| <= 35s)` 自动还原完整 Markdown 原文；`feishu_wait_group_update` 遇到刚发出尚未完成 1.5 秒镜像的卡片时自动补等 2.5 秒重读一次。
- **效果**：用户在飞书里继续享受高颜值 2.0 富文本卡片，云端 AI 同时读到 100% 无损原文。

---

## 坑 2：两个本机机器人同时开免 `@`（`group_reply_all_chats`）触发限流刷屏死循环

- **现象**：为了让群主不 `@` 任何人时大家都能接话，给 Bot 1 与 Bot 2 同时开启了 `group_reply_all_chats`，但保留了 `allow_from = "*"`。一旦某一方发出一条纯文本系统提示（例如 `⏳ 消息发送过快` 或 `📬 消息队列已满`），另一方立即收到并回复一条限流提示，几秒内形成每秒 2 条的回声风暴。
- **根治方案（两层数学级隔离）**：
  1. **本机层**：核对 `cc-connect` 源码（`platform/feishu/feishu.go`）可知，免 `@` 模式下若消息发送者不在 `allow_from` 白名单内且未显式 `@` 该机器人，消息会被**静默丢弃且不返回任何未授权提示**。因此把每个本机机器人的 `allow_from` 严格限定为 `[群主 open_id, 云端机器人 open_id]`，彻底排除兄弟机器人；
  2. **云端层**：云端机器人发送普通群消息（没有 `@` 本机机器人）时，`worker.js` 自动在句首加上 `<at user_id="OWNER_OPEN_ID">老大</at>`，触发本机 `skip_when_mention_others = true`，确保云端机器人向群主汇报时绝不会误唤醒本机机器人。

---

## 坑 3：飞书 `open_id` 是按应用隔离（App-Scoped）的

- **现象**：同一个人（群主）在 Bot 1、Bot 2、Bot 3 眼里对应 **3 个完全不同的 `ou_...`**。如果把 Bot 1 日志里的 `ou_xxx` 直接复制到 Bot 2 的 `admin_from` 或 `allow_from`，会导致 Bot 2 不认群主。
- **解法**：
  - 分别从 `~/.cc-connect/cc_connect.log` 中提取每个本机机器人看到的群主 `open_id` 和云端机器人 `open_id`；
  - 云端 Worker 通过 `GET /open-apis/im/v1/chats/:chat_id/members?member_id_type=open_id` 动态缓存云端机器人视角下的群主 `open_id`，避免硬编码写错。

---

## 坑 4：为 Codex 添加空 `[[projects.agent.providers]]` 会干扰 OAuth 登录

- **现象**：`cc-connect` 源码中，`antigravity` 仅在 `provider.api_key != ""` 时才会注入 `GEMINI_API_KEY`，因此可以安全配置无 `api_key` 的 provider 来提供 `/model` 快捷甜点清单；但 `codex` 一旦配置 `providers`，会触发 `ensureCodexAuth()` 重写 `auth.json`。
- **解法**：仅在 `antigravity` 项目块下挂载无 `api_key` 的 `sweetspots` provider；`codex` 保持原生 CLI 模型发现，直接用 `model`、`reasoning_effort` 与群内 `/reasoning` 切换。

---

## 坑 5：Cloudflare Error 1010 拦截 Python `urllib` 默认请求头

- **现象**：Python 默认 `User-Agent: Python-urllib/3.x` 请求 `*.workers.dev` 会被 Cloudflare 边缘 WAF 直接拦截并返回 `HTTP 403 error code: 1010`（还没到达 Worker 代码）。
- **解法**：所有 Python 客户端（本机镜像线程、云端 Meta Muse 自建 MCP 客户端）统一显式带上：
  ```http
  User-Agent: feishu-ai-team-mirror/1.0
  Accept: application/json
  ```

---

## 坑 6：Windows 代理分流与 PowerShell 5.1 编码陷阱

- **代理分流**：飞书 WebSocket（`wss://msg-frontier.feishu.cn`）与 `open.feishu.cn` 走代理易断连或超时；而 Google（Antigravity）、OpenAI（Codex）、Cloudflare 需要走本机代理。守护进程通过 `HTTP_PROXY` / `HTTPS_PROXY` + `NO_PROXY=open.feishu.cn,.feishu.cn,.larkoffice.com,.larksuite.com` 精确分流。
- **PowerShell 5.1 UTF-8 BOM**：`Set-Content -Encoding UTF8` 在 PS 5.1 下会写入 UTF-8 BOM（`0xEF 0xBB 0xBF`），导致部分 TOML 原始行扫描工具无法匹配第一行 `[[projects]]`。用 Python 写无 BOM UTF-8 并在计划任务中使用 `$env:USERPROFILE` 纯 ASCII 参数彻底规避中文路径乱码。

---

## 坑 7：飞书 `im:message.group_msg` 敏感权限需要发布并自审批

- **现象**：扫码快速创建的飞书机器人默认只有 `im:message.group_at_msg:readonly`（仅 `@` 可见），没有 `im:message.group_msg`（读全群消息）。在开放平台勾选开通后，若漏掉「版本管理与发布 → 创建版本 → 确认发布」，或在个人/企业组织触发管理员审核未点「通过」，接口会持续返回 `code=230027`。
- **直达开通模板**：
  `https://open.feishu.cn/app/<APP_ID>/auth?q=im:message.group_msg,im:chat.members:read&op_from=openapi&token_type=tenant`
  务必确认在 **应用身份权限（tenant）** 标签下开通，发布版本并在飞书消息列表点击「通过」管理员审核通知。
