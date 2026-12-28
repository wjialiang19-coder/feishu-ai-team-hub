# 从零部署检查清单（Setup Checklist）

## 1. 环境准备
- [ ] 已安装 Node.js 18+ 与 `npm install -g cc-connect`（v1.5.5+）
- [ ] 已安装并登录本机 AI CLI（如 Antigravity `agy`、Codex CLI `codex`）
- [ ] 已安装 Python 3.9+（Windows 推荐带 `pythonw.exe` 无窗运行）
- [ ] 已注册免费的飞书个人/小团队账号与 Cloudflare 账号

## 2. 飞书机器人与群聊准备
- [ ] 创建 3 个飞书自建应用（机器人）：`Bot 1`（本机主笔）、`Bot 2`（本机复核）、`Cloud Bot`（云端 Muse）
- [ ] 为 `Cloud Bot` 开通应用身份权限：`im:message:send_as_bot`、`im:message.group_msg`、`im:chat.members:read` 并发布通过
- [ ] （若需不 `@` 也能接话）为 `Bot 1` 和 `Bot 2` 开通应用身份权限 `im:message.group_msg` 并发布通过
- [ ] 新建飞书项目群，把 3 个机器人全部拉入群，记录 `chat_id`（`oc_...`）

## 3. 部署 Cloudflare Worker（云端 MCP 桥接）
- [ ] 复制 `cloudflare-worker/wrangler.toml.example` 为 `wrangler.toml`
- [ ] 运行 `npx wrangler d1 create feishu-ai-team-db` 并填入 `database_id`
- [ ] 运行 `npx wrangler d1 execute feishu-ai-team-db --remote --file=./schema.sql`
- [ ] 生成强随机 `MUSE_TOKEN` 与 `RUNNER_TOKEN`，连同飞书凭证一起通过 `npx wrangler secret bulk` 上传
- [ ] 运行 `npx wrangler deploy`，验证 `GET /health` 返回 `{"ok": true}`

## 4. 配置本机 `cc-connect` 与 Card 2.0 正文镜像
- [ ] 复制 `local-bridge/config.toml.example` 到 `~/.cc-connect/config.toml`，填入 Bot 1 / Bot 2 的 `app_id` 与 `app_secret`
- [ ] 先启动一次 `cc-connect`，在群里分别由群主和云端机器人各发一条 `@` 消息，从 `~/.cc-connect/cc_connect.log` 中获取两个应用视角下各自的 `open_id`
- [ ] 将 `open_id` 准确填入 `admin_from` 与 `allow_from`（**严禁在开启免 `@` 时保留 `allow_from = "*"`**）
- [ ] 复制 `local-bridge/run_cc_connect_daemon.py` 到 `~/.cc-connect/`，并创建 `~/.cc-connect/mirror_config.local.json`
- [ ] 运行 `local-bridge/register_feishu_autostart.ps1` 注册开机自启，确认日志出现 `platform ready`
- [ ] 将 `local-bridge/AGENTS.md.example` 内容加入工作区 `AGENTS.md`

## 5. 接入云端 Meta Muse App 并验收
- [ ] 在 Muse 连接器中添加 Worker `/mcp` 地址和 `MUSE_TOKEN`
- [ ] 发送 `prompts/muse-onboarding-prompt.md` 引导词
- [ ] 验收 4 项核心能力：
  1. 云端机器人发消息 `@Bot1` / `@Bot2` 能秒级唤醒本机回复；
  2. 云端机器人调用 `feishu_read_group` 能读出本机 Card 2.0 完整正文（不是“请升级至最新版本客户端”）；
  3. 群主不 `@` 任何人说话时全员简短接茬，且无机器人互撞循环；
  4. 群主 `@某一人` 时只有被点名者回复，且实时展示动态进度卡片。
