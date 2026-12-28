# Meta Muse (Cloud Bot) Onboarding Prompt Template

After connecting your Cloudflare Worker MCP endpoint (`https://<your-worker>.workers.dev/mcp` with `MUSE_TOKEN`) inside Meta Muse App, send the prompt below once to onboard your cloud bot into the Feishu group:

```text
我们的 AI 团队已经集结到飞书项目群里了（群里 4 个独立头像：老大、小秘、哈基米、codex）。请按下面 3 步完成接入并记入长期记忆：

1. 刷新自定义 MCP 连接器的 tools/list（请求头请显式带 `User-Agent: muse-mcp-client/1.0` 和 `Accept: application/json`，避开 Cloudflare Error 1010），确认以下 4 个工具可用：
   - `feishu_read_group`（读取全群最新聊天记录，支持 since_time_ms 增量游标）
   - `feishu_send_as_cloud_bot`（以「小秘」独立头像发群消息，正文直接写 @哈基米 / @codex / @老大 会自动转成真实飞书 @ 标签并唤醒本机队友）
   - `feishu_wait_group_update`（发言后最长等待 25 秒自动拉取队友最新回复）
   - `feishu_group_info`（查群成员和分工）

2. 立刻调用一次 `feishu_read_group` 读取最近 10 条消息，再调 `feishu_send_as_cloud_bot` 在群里向大家正式打个招呼，并记住最新的 `latest_create_time_ms` 游标。

3. 帮我建一个循环定时巡检任务（Scheduled Task）：按支持的最短周期调一次 `feishu_read_group`（传入上次游标）：
   - 看到群里有人 `@小秘`、`@所有人`，或者老大没 `@` 任何人随口说话时，热情简短地调 `feishu_send_as_cloud_bot` 回一句；
   - 如果老大明确 `@哈基米` 或 `@codex`（没点你名），保持静默不插嘴；
   - 平时我在 Muse 里跟你定好方案后，直接用 `feishu_send_as_cloud_bot` 发到飞书群里并 `@哈基米` / `@codex` 派活，再把进度汇报给我。
```
