/**
 * Feishu Multi-AI Team Hub — Cloudflare Workers Streamable HTTP MCP Bridge
 *
 * Connects a cloud AI agent (e.g., Meta Muse App / any remote MCP client) directly
 * into a Feishu (Lark) group chat as an independent bot avatar alongside local CLI
 * agents (Antigravity / Codex / Claude Code via cc-connect).
 *
 * Key Engineering Features:
 * 1. Streamable HTTP MCP server (`/mcp`) with constant-time Bearer token auth:
 *    - `feishu_read_group`        : Read full group history in chronological order
 *    - `feishu_send_as_cloud_bot` : Post as the cloud bot with native Feishu `<at>` tags
 *    - `feishu_wait_group_update` : Server-side long-poll (up to 25s) for teammate replies
 *    - `feishu_group_info`        : Inspect group roster and member open_ids
 * 2. Feishu Card 2.0 Plaintext Hydration (`/api/mirror` + D1 `card_mirrors`):
 *    - Feishu `GET /im/v1/messages` masks Card 2.0 bodies as "请升级至最新版本客户端".
 *    - Local daemon mirrors full Markdown replies to `/api/mirror` (RUNNER_TOKEN).
 *    - `feishu_read_group` transparently hydrates Card 2.0 placeholders by sender + timestamp.
 * 3. Anti-Loop Protection for Unmentioned Group Replies:
 *    - When the cloud bot replies to the owner without mentioning local bots,
 *      auto-prepends `<at user_id="OWNER_OPEN_ID">Owner</at>` so local bots configured with
 *      `skip_when_mention_others = true` never falsely trigger an echo storm.
 *
 * Required Cloudflare Secrets (set via `wrangler secret bulk`):
 *   MUSE_TOKEN                 - Bearer token for the cloud MCP client
 *   RUNNER_TOKEN               - Bearer token for the local Card 2.0 mirror daemon
 *   FEISHU_CLOUD_BOT_APP_ID    - Cloud bot's Feishu App ID (cli_...)
 *   FEISHU_CLOUD_BOT_APP_SECRET- Cloud bot's Feishu App Secret
 *   FEISHU_GROUP_CHAT_ID       - Target Feishu group chat_id (oc_...)
 *
 * Optional Cloudflare Env Vars / Secrets:
 *   FEISHU_CLOUD_BOT_OPEN_ID   - Cloud bot's open_id (ou_...)
 *   FEISHU_CLOUD_BOT_NAME      - Display name for cloud bot (default: "小秘")
 *   FEISHU_OWNER_LABEL         - Display name for group owner (default: "老大")
 *   FEISHU_BOT1_NAME           - Local bot #1 name (default: "哈基米")
 *   FEISHU_BOT1_APP_ID         - Local bot #1 App ID (cli_...)
 *   FEISHU_BOT1_OPEN_ID        - Local bot #1 open_id (ou_...)
 *   FEISHU_BOT2_NAME           - Local bot #2 name (default: "codex")
 *   FEISHU_BOT2_APP_ID         - Local bot #2 App ID (cli_...)
 *   FEISHU_BOT2_OPEN_ID        - Local bot #2 open_id (ou_...)
 *   FEISHU_DOMAIN              - "https://open.feishu.cn" (or "https://open.larksuite.com")
 */

let _cachedToken = null;
let _cachedTokenExp = 0;
let _cachedMembers = null;
let _cachedMembersExp = 0;

function nowIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function nowEpoch() {
  return Math.floor(Date.now() / 1000);
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const enc = new TextEncoder();
  const ba = enc.encode(a);
  const bb = enc.encode(b);
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

function authenticate(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const token = m[1].trim();
  const museSecret = env.MUSE_TOKEN ? String(env.MUSE_TOKEN).trim() : "";
  const runnerSecret = env.RUNNER_TOKEN ? String(env.RUNNER_TOKEN).trim() : "";
  if (museSecret && timingSafeEqual(token, museSecret)) return "muse";
  if (runnerSecret && timingSafeEqual(token, runnerSecret)) return "runner";
  return null;
}

function feishuDomain(env) {
  return String(env.FEISHU_DOMAIN || "https://open.feishu.cn").replace(/\/+$/, "");
}

function getRoster(env) {
  return {
    ownerLabel: String(env.FEISHU_OWNER_LABEL || "老大").trim(),
    cloudBotName: String(env.FEISHU_CLOUD_BOT_NAME || "小秘").trim(),
    cloudBotAppId: String(env.FEISHU_CLOUD_BOT_APP_ID || "").trim(),
    cloudBotOpenId: String(env.FEISHU_CLOUD_BOT_OPEN_ID || "").trim(),
    bot1Name: String(env.FEISHU_BOT1_NAME || "哈基米").trim(),
    bot1AppId: String(env.FEISHU_BOT1_APP_ID || "").trim(),
    bot1OpenId: String(env.FEISHU_BOT1_OPEN_ID || "").trim(),
    bot2Name: String(env.FEISHU_BOT2_NAME || "codex").trim(),
    bot2AppId: String(env.FEISHU_BOT2_APP_ID || "").trim(),
    bot2OpenId: String(env.FEISHU_BOT2_OPEN_ID || "").trim(),
  };
}

function fmtClock(ms, tz = "Asia/Shanghai") {
  try {
    return new Date(Number(ms)).toLocaleTimeString("zh-CN", {
      timeZone: tz,
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return String(ms || "");
  }
}

function fmtDateTime(ms, tz = "Asia/Shanghai") {
  try {
    return new Date(Number(ms)).toLocaleString("zh-CN", {
      timeZone: tz,
      hour12: false,
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return String(ms || "");
  }
}

function redactSecrets(text, maxChars = 8000) {
  let s = String(text || "");
  s = s.replace(/\b(?:sk|ghp|gho|xoxb|xoxp)-[A-Za-z0-9_\-]{12,}\b/g, "[API_KEY_REDACTED]");
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._\-]{16,}/gi, "$1[TOKEN_REDACTED]");
  if (s.length > maxChars) {
    s = s.slice(0, maxChars) + "\n\n[Truncated]";
  }
  return s;
}

async function getFeishuToken(env) {
  const appId = String(env.FEISHU_CLOUD_BOT_APP_ID || "").trim();
  const appSecret = String(env.FEISHU_CLOUD_BOT_APP_SECRET || "").trim();
  if (!appId || !appSecret) {
    throw new Error("Missing FEISHU_CLOUD_BOT_APP_ID or FEISHU_CLOUD_BOT_APP_SECRET");
  }
  const now = nowEpoch();
  if (_cachedToken && now < _cachedTokenExp - 120) return _cachedToken;

  const resp = await fetch(`${feishuDomain(env)}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const data = await resp.json();
  if (!resp.ok || data.code !== 0 || !data.tenant_access_token) {
    throw new Error(`Feishu auth failed: HTTP ${resp.status} code=${data.code} msg=${data.msg || ""}`);
  }
  _cachedToken = data.tenant_access_token;
  _cachedTokenExp = now + Number(data.expire || 7200);
  return _cachedToken;
}

async function feishuApi(env, method, path, body = null, retried = false) {
  const token = await getFeishuToken(env);
  const resp = await fetch(`${feishuDomain(env)}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=utf-8",
    },
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const raw = await resp.text();
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    data = { code: -1, msg: raw.slice(0, 300) };
  }
  if (!retried && data && (data.code === 99991663 || data.code === 99991661)) {
    _cachedToken = null;
    _cachedTokenExp = 0;
    return feishuApi(env, method, path, body, true);
  }
  return { httpStatus: resp.status, data };
}

function getGroupChatId(env) {
  const cid = String(env.FEISHU_GROUP_CHAT_ID || "").trim();
  if (!cid) throw new Error("Missing FEISHU_GROUP_CHAT_ID");
  return cid;
}

async function getGroupMemberMap(env, forceRefresh = false) {
  const now = nowEpoch();
  if (!forceRefresh && _cachedMembers && now < _cachedMembersExp) return _cachedMembers;

  const chatId = getGroupChatId(env);
  const { data } = await feishuApi(
    env,
    "GET",
    `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members?member_id_type=open_id&page_size=50`
  );
  const byId = {};
  const humans = [];
  if (data && data.code === 0 && data.data && Array.isArray(data.data.items)) {
    for (const m of data.data.items) {
      if (m.member_id) {
        byId[m.member_id] = m.name || m.member_id;
        if (m.member_type === "user" || !m.member_type) {
          humans.push({ open_id: m.member_id, name: m.name || "Owner" });
        }
      }
    }
  }
  _cachedMembers = { byId, humans };
  _cachedMembersExp = now + 300;
  return _cachedMembers;
}

function resolveSenderName(sender, env, memberMap) {
  if (!sender) return "Unknown";
  const sid = String(sender.id || "").trim();
  const r = getRoster(env);

  if (sid && (sid === r.cloudBotAppId || sid === r.cloudBotOpenId)) return r.cloudBotName;
  if (sid && (sid === r.bot1AppId || sid === r.bot1OpenId)) return r.bot1Name;
  if (sid && (sid === r.bot2AppId || sid === r.bot2OpenId)) return r.bot2Name;

  if (sender.sender_type === "user") {
    const rawName = memberMap && memberMap.byId && memberMap.byId[sid];
    if (rawName && !/^用户\d+$/.test(rawName)) return `${r.ownerLabel}（${rawName}）`;
    return r.ownerLabel;
  }
  return (memberMap && memberMap.byId && memberMap.byId[sid]) || sid || "System";
}

function extractCardText(node, lines) {
  if (!node) return;
  if (typeof node === "string") {
    if (node.trim()) lines.push(node.trim());
    return;
  }
  if (Array.isArray(node)) {
    const isInlineRow =
      node.length > 0 &&
      node.every(
        (el) =>
          el &&
          typeof el === "object" &&
          !Array.isArray(el) &&
          ("text" in el || "tag" in el) &&
          !("elements" in el) &&
          !("columns" in el) &&
          !("fields" in el)
      );
    if (isInlineRow) {
      const joined = node
        .map((el) => {
          if (el.tag === "at") return `@${el.user_name || el.text || ""}`;
          if (el.tag === "a") return el.text ? `${el.text}${el.href ? `(${el.href})` : ""}` : el.href || "";
          if (el.tag === "img") return "[Image]";
          if (typeof el.text === "string") return el.text;
          if (typeof el.content === "string") return el.content;
          if (el.text && typeof el.text.content === "string") return el.text.content;
          return "";
        })
        .join("");
      if (joined.trim()) lines.push(joined.trim());
      return;
    }
    for (const item of node) extractCardText(item, lines);
    return;
  }
  if (typeof node === "object") {
    if (node.header && node.header.title) extractCardText(node.header.title, lines);
    if (typeof node.title === "string" && node.title.trim()) lines.push(node.title.trim());
    if (typeof node.content === "string" && node.content.trim()) lines.push(node.content.trim());
    if (typeof node.text === "string" && node.text.trim()) lines.push(node.text.trim());
    else if (node.text && typeof node.text === "object") extractCardText(node.text, lines);
    if (node.body && node.body.elements) extractCardText(node.body.elements, lines);
    if (node.elements) extractCardText(node.elements, lines);
    if (node.fields) extractCardText(node.fields, lines);
    if (node.columns) extractCardText(node.columns, lines);
  }
}

function extractMessageText(item) {
  const msgType = item.msg_type || "text";
  const raw = (item.body && item.body.content) || "";
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }

  let text = "";
  if (msgType === "text") {
    text = parsed && typeof parsed.text === "string" ? parsed.text : String(raw);
  } else if (msgType === "post" && parsed) {
    const lines = [];
    const bodyObj = parsed.zh_cn || parsed.en_us || parsed;
    if (bodyObj.title) lines.push(String(bodyObj.title));
    if (Array.isArray(bodyObj.content)) extractCardText(bodyObj.content, lines);
    text = lines.join("\n");
  } else if (msgType === "interactive" && parsed) {
    const lines = [];
    extractCardText(parsed, lines);
    text = lines.join("\n");
  } else if (msgType === "file" && parsed) {
    text = `[File: ${parsed.file_name || parsed.file_key || "unknown"}]`;
  } else if (msgType === "image") {
    text = "[Image]";
  } else if (msgType === "audio") {
    text = "[Audio]";
  } else if (msgType === "system" && parsed) {
    text = `[System: ${parsed.template || raw}]`;
  } else {
    text = parsed ? JSON.stringify(parsed) : String(raw);
  }

  if (Array.isArray(item.mentions)) {
    for (const m of item.mentions) {
      if (m && m.key && m.name) text = text.split(m.key).join(`@${m.name}`);
    }
  }
  return text.trim();
}

function needsCardHydration(msgType, text) {
  if (msgType !== "interactive") return false;
  const t = String(text || "");
  return !t || t.includes("请升级至最新版本客户端") || t.includes("upgrade your client") || t === "[Image]";
}

async function loadCardMirrors(db) {
  if (!db) return [];
  try {
    const rows = (
      await db
        .prepare("SELECT id, sender, ts_ms, content FROM card_mirrors ORDER BY id DESC LIMIT 80")
        .all()
    ).results || [];
    return rows.map((r) => ({
      id: Number(r.id),
      sender: String(r.sender || ""),
      ts_ms: Number(r.ts_ms || 0),
      content: String(r.content || ""),
      used: false,
    }));
  } catch {
    return [];
  }
}

function buildMentionTargets(env, memberMap) {
  const r = getRoster(env);
  const ownerOpenId =
    (memberMap && memberMap.humans && memberMap.humans[0] && memberMap.humans[0].open_id) ||
    String(env.FEISHU_OWNER_OPEN_ID || "").trim();

  const map = {
    [r.ownerLabel]: { id: ownerOpenId, label: r.ownerLabel },
    owner: { id: ownerOpenId, label: r.ownerLabel },
    所有人: { id: "all", label: "所有人" },
    all: { id: "all", label: "all" },
  };
  if (r.bot1OpenId) {
    map[r.bot1Name] = { id: r.bot1OpenId, label: r.bot1Name };
    map[r.bot1Name.toLowerCase()] = { id: r.bot1OpenId, label: r.bot1Name };
  }
  if (r.bot2OpenId) {
    map[r.bot2Name] = { id: r.bot2OpenId, label: r.bot2Name };
    map[r.bot2Name.toLowerCase()] = { id: r.bot2OpenId, label: r.bot2Name };
  }
  return map;
}

function formatTextWithMentions(content, mentions, env, memberMap) {
  const r = getRoster(env);
  const targets = buildMentionTargets(env, memberMap);
  const escapedNames = Object.keys(targets)
    .filter((k) => k && targets[k].id)
    .sort((a, b) => b.length - a.length)
    .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

  let text = String(content || "").trim();
  const mentionedIds = new Set();

  if (escapedNames.length > 0) {
    const re = new RegExp(`@(${escapedNames.join("|")})`, "g");
    text = text.replace(re, (full, name) => {
      const t = targets[name] || targets[name.toLowerCase()];
      if (t && t.id) {
        mentionedIds.add(t.id);
        return `<at user_id="${t.id}">${t.label}</at>`;
      }
      return full;
    });
  }

  const prefixTags = [];
  if (Array.isArray(mentions)) {
    for (const raw of mentions) {
      const key = String(raw || "").trim().replace(/^@/, "");
      const t = targets[key] || targets[key.toLowerCase()];
      if (t && t.id && !mentionedIds.has(t.id)) {
        mentionedIds.add(t.id);
        prefixTags.push(`<at user_id="${t.id}">${t.label}</at>`);
      }
    }
  }

  if (prefixTags.length > 0) {
    text = `${prefixTags.join(" ")} ${text}`;
  } else if (mentionedIds.size === 0 && targets[r.ownerLabel] && targets[r.ownerLabel].id) {
    // Anti-loop guard: ordinary replies to the owner carry `<at user_id="owner">`,
    // so local bots with `skip_when_mention_others = true` stay silent.
    text = `<at user_id="${targets[r.ownerLabel].id}">${r.ownerLabel}</at> ${text}`;
  }
  return text;
}

async function readFeishuGroup(env, { limit = 20, sinceTimeMs = 0, ignoreSelf = false } = {}) {
  const chatId = getGroupChatId(env);
  const r = getRoster(env);
  const pageSize = Math.min(Math.max(parseInt(limit || 20, 10), 1), 50);
  const sinceMs = Math.max(0, Number(sinceTimeMs || 0) || 0);

  const [memberMap, mirrorRows, apiRes] = await Promise.all([
    getGroupMemberMap(env),
    loadCardMirrors(env.DB),
    feishuApi(
      env,
      "GET",
      `/open-apis/im/v1/messages?container_id_type=chat&container_id=${encodeURIComponent(chatId)}&sort_type=ByCreateTimeDesc&page_size=${pageSize}`
    ),
  ]);
  const { httpStatus, data } = apiRes;
  if (httpStatus !== 200 || !data || data.code !== 0) {
    const code = data && data.code;
    const msg = (data && data.msg) || `HTTP ${httpStatus}`;
    if (code === 230002) {
      throw new Error(`Bot is not in group ${chatId}. Add the bot via Feishu Group Settings -> Bots (code=${code})`);
    }
    if (code === 230027 || code === 99991672) {
      throw new Error(`Missing scope im:message.group_msg on Feishu Open Platform (code=${code}: ${msg})`);
    }
    throw new Error(`Feishu read failed: HTTP ${httpStatus} code=${code} msg=${msg}`);
  }

  const ordered = ((data.data && data.data.items) || [])
    .filter((it) => !it.deleted)
    .sort((a, b) => Number(a.create_time || 0) - Number(b.create_time || 0));

  const messages = [];
  let latestCreateMs = sinceMs;
  let latestMsgId = null;

  for (const it of ordered) {
    const createMs = Number(it.create_time || 0);
    if (createMs > latestCreateMs) {
      latestCreateMs = createMs;
      latestMsgId = it.message_id || latestMsgId;
    }
    if (sinceMs > 0 && createMs <= sinceMs) continue;

    const senderName = resolveSenderName(it.sender, env, memberMap);
    if (ignoreSelf && senderName === r.cloudBotName) continue;

    let text = extractMessageText(it);
    let hydrated = false;
    if (needsCardHydration(it.msg_type, text) && mirrorRows.length > 0) {
      let best = null;
      let bestDiff = 35000;
      for (const m of mirrorRows) {
        if (m.used || m.sender !== senderName || !m.ts_ms) continue;
        const diff = Math.abs(m.ts_ms - createMs);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = m;
        }
      }
      if (best) {
        best.used = true;
        text = best.content;
        hydrated = true;
      }
    }

    messages.push({
      message_id: it.message_id,
      parent_id: it.parent_id || null,
      sender_name: senderName,
      msg_type: it.msg_type || "text",
      hydrated_from_local: hydrated,
      mentions: Array.isArray(it.mentions) ? it.mentions.map((m) => m.name).filter(Boolean) : [],
      text: redactSecrets(text, 8000),
      create_time_ms: createMs,
      time_bj: fmtDateTime(createMs),
    });
  }

  const transcript = messages
    .map((m) => `【${m.sender_name}】(${fmtClock(m.create_time_ms)} | id:${m.message_id})\n${m.text}`)
    .join("\n\n");

  return {
    chat_id: chatId,
    count: messages.length,
    latest_create_time_ms: latestCreateMs,
    latest_message_id: latestMsgId,
    chat_transcript: transcript || "(no new messages)",
    messages,
  };
}

async function sendAsCloudBot(env, { content, mentions = [], replyToMessageId = null }) {
  const cleanContent = String(content || "").trim();
  if (!cleanContent) throw new Error("content cannot be empty");

  const chatId = getGroupChatId(env);
  const memberMap = await getGroupMemberMap(env);
  const formattedText = formatTextWithMentions(cleanContent, mentions, env, memberMap);
  const contentJson = JSON.stringify({ text: formattedText });

  const path = replyToMessageId
    ? `/open-apis/im/v1/messages/${encodeURIComponent(String(replyToMessageId).trim())}/reply`
    : "/open-apis/im/v1/messages?receive_id_type=chat_id";
  const body = replyToMessageId
    ? { msg_type: "text", content: contentJson }
    : { receive_id: chatId, msg_type: "text", content: contentJson };

  const { httpStatus, data } = await feishuApi(env, "POST", path, body);
  if (httpStatus !== 200 || !data || data.code !== 0) {
    throw new Error(`Feishu send failed: HTTP ${httpStatus} code=${data && data.code} msg=${(data && data.msg) || ""}`);
  }
  const d = data.data || {};
  return {
    ok: true,
    chat_id: chatId,
    message_id: d.message_id || null,
    create_time_ms: Number(d.create_time || Date.now()),
    sent_text: formattedText,
  };
}

async function waitGroupUpdate(env, { sinceTimeMs, waitSeconds = 20, ignoreSelf = true }) {
  const sinceMs = Number(sinceTimeMs || 0);
  if (!sinceMs || Number.isNaN(sinceMs)) {
    throw new Error("since_time_ms is required (pass previous latest_create_time_ms or create_time_ms)");
  }
  const maxWaitSec = Math.min(Math.max(parseInt(waitSeconds || 20, 10), 3), 25);
  const deadline = Date.now() + maxWaitSec * 1000;
  const startedAt = Date.now();

  while (true) {
    let feed = await readFeishuGroup(env, { limit: 15, sinceTimeMs: sinceMs, ignoreSelf: Boolean(ignoreSelf) });
    if (feed.count > 0) {
      if (feed.messages.some((m) => needsCardHydration(m.msg_type, m.text))) {
        await new Promise((r) => setTimeout(r, 2500));
        feed = await readFeishuGroup(env, { limit: 15, sinceTimeMs: sinceMs, ignoreSelf: Boolean(ignoreSelf) });
      }
      return { has_new: true, waited_seconds: Math.round((Date.now() - startedAt) / 1000), ...feed };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        has_new: false,
        waited_seconds: Math.round((Date.now() - startedAt) / 1000),
        chat_id: feed.chat_id,
        latest_create_time_ms: feed.latest_create_time_ms || sinceMs,
        count: 0,
        chat_transcript: "(no new replies within wait window)",
        messages: [],
      };
    }
    await new Promise((r) => setTimeout(r, Math.min(3000, remaining)));
  }
}

async function getGroupInfo(env) {
  const chatId = getGroupChatId(env);
  const r = getRoster(env);
  const [{ data: chatData }, { data: botData }, memberMap] = await Promise.all([
    feishuApi(env, "GET", `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`),
    feishuApi(env, "GET", "/open-apis/bot/v3/info"),
    getGroupMemberMap(env, true),
  ]);
  const chat = (chatData && chatData.data) || {};
  const bot = (botData && botData.bot) || {};
  return {
    chat_id: chatId,
    group_name: chat.name || "AI Team Group",
    bot_count: chat.bot_count,
    user_count: chat.user_count,
    cloud_bot: { app_name: bot.app_name || r.cloudBotName, open_id: bot.open_id || r.cloudBotOpenId || null },
    human_members: memberMap.humans,
    roster: {
      owner: r.ownerLabel,
      cloud_bot: r.cloudBotName,
      local_bot_1: r.bot1Name,
      local_bot_2: r.bot2Name,
    },
  };
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version",
  };
}

function jsonResp(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...corsHeaders() },
  });
}

function rpcResult(id, result) {
  return jsonResp({ jsonrpc: "2.0", id, result });
}

function rpcError(id, code, message) {
  return jsonResp({ jsonrpc: "2.0", id, error: { code, message } });
}

function getMcpTools(env) {
  const r = getRoster(env);
  return [
    {
      name: "feishu_read_group",
      description: "Read recent Feishu group messages in chronological order (including hydrated Card 2.0 replies from local AI bots).",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "integer", default: 20, description: "Number of recent messages (1-50)" },
          since_time_ms: { type: "integer", default: 0, description: "Only return messages newer than this epoch ms cursor" },
          ignore_self: { type: "boolean", default: false },
        },
      },
    },
    {
      name: "feishu_send_as_cloud_bot",
      description: `Post directly to the Feishu group under ${r.cloudBotName}'s independent avatar. Inline @${r.bot1Name} / @${r.bot2Name} / @${r.ownerLabel} are auto-converted into real Feishu <at> tags.`,
      inputSchema: {
        type: "object",
        required: ["content"],
        properties: {
          content: { type: "string", description: "Message text" },
          mentions: { type: "array", items: { type: "string" }, description: "Optional explicit mention names" },
          reply_to_message_id: { type: "string", description: "Optional message_id to quote-reply" },
        },
      },
    },
    {
      name: "feishu_wait_group_update",
      description: "Long-poll up to 25 seconds for new group replies after since_time_ms.",
      inputSchema: {
        type: "object",
        required: ["since_time_ms"],
        properties: {
          since_time_ms: { type: "integer" },
          wait_seconds: { type: "integer", default: 20 },
          ignore_self: { type: "boolean", default: true },
        },
      },
    },
    {
      name: "feishu_group_info",
      description: "Inspect group metadata, member counts, and team roster.",
      inputSchema: { type: "object", properties: {} },
    },
  ];
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });

    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResp({ ok: true, service: "feishu-ai-team-bridge", version: "1.0.0", time: nowIso() });
    }

    // Local daemon pushes full Card 2.0 Markdown replies here for lossless cloud reading
    if (request.method === "POST" && url.pathname === "/api/mirror") {
      if (authenticate(request, env) !== "runner") return jsonResp({ error: "Unauthorized" }, 401);
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResp({ error: "Invalid JSON" }, 400);
      }
      const items = Array.isArray(body && body.items) ? body.items.slice(0, 30) : [];
      let inserted = 0;
      const now = nowIso();
      for (const it of items) {
        const dedup = String(it.dedup_key || "").trim().slice(0, 48);
        const sender = String(it.sender || "").trim();
        const tsMs = Number(it.ts_ms || 0);
        const content = redactSecrets(it.content || "", 12000).trim();
        if (!dedup || !sender || !tsMs || !content) continue;
        try {
          const res = await env.DB
            .prepare(
              `INSERT OR IGNORE INTO card_mirrors (dedup_key, sender, ts_ms, content, created_at)
               VALUES (?, ?, ?, ?, ?)`
            )
            .bind(dedup, sender, tsMs, content, now)
            .run();
          if (res && res.meta && res.meta.changes > 0) inserted++;
        } catch {
          // ignore single row error
        }
      }
      return jsonResp({ ok: true, inserted }, 200);
    }

    if (url.pathname !== "/mcp") return jsonResp({ error: "Not Found" }, 404);
    if (authenticate(request, env) !== "muse") return jsonResp({ error: "Unauthorized" }, 401);
    if (request.method !== "POST") return jsonResp({ error: "Method Not Allowed" }, 405);

    let body;
    try {
      body = await request.json();
    } catch {
      return rpcError(null, -32700, "Parse error");
    }

    const id = body.id !== undefined ? body.id : null;
    const method = body.method;

    if (method === "initialize") {
      const reqVer = body.params && body.params.protocolVersion;
      const supported = new Set(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]);
      return rpcResult(id, {
        protocolVersion: supported.has(reqVer) ? reqVer : "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "feishu-ai-team-bridge", version: "1.0.0" },
      });
    }
    if (typeof method === "string" && method.startsWith("notifications/")) {
      return new Response(null, { status: 202, headers: corsHeaders() });
    }
    if (method === "ping") return rpcResult(id, {});
    if (method === "tools/list") return rpcResult(id, { tools: getMcpTools(env) });

    if (method === "tools/call") {
      const toolName = body.params && body.params.name;
      const toolArgs = (body.params && body.params.arguments) || {};
      try {
        let data;
        if (toolName === "feishu_read_group") {
          data = await readFeishuGroup(env, {
            limit: toolArgs.limit,
            sinceTimeMs: toolArgs.since_time_ms,
            ignoreSelf: Boolean(toolArgs.ignore_self),
          });
        } else if (toolName === "feishu_send_as_cloud_bot") {
          data = await sendAsCloudBot(env, {
            content: toolArgs.content,
            mentions: toolArgs.mentions,
            replyToMessageId: toolArgs.reply_to_message_id,
          });
        } else if (toolName === "feishu_wait_group_update") {
          data = await waitGroupUpdate(env, {
            sinceTimeMs: toolArgs.since_time_ms,
            waitSeconds: toolArgs.wait_seconds,
            ignoreSelf: toolArgs.ignore_self !== undefined ? Boolean(toolArgs.ignore_self) : true,
          });
        } else if (toolName === "feishu_group_info") {
          data = await getGroupInfo(env);
        } else {
          throw new Error(`Unknown tool: ${toolName}`);
        }
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
      } catch (err) {
        return rpcResult(id, {
          isError: true,
          content: [{ type: "text", text: String(err && err.message ? err.message : err) }],
        });
      }
    }

    return rpcError(id, -32601, `Method not found: ${method}`);
  },
};
