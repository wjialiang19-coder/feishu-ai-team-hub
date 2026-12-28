-- Cloudflare D1 schema for Feishu Card 2.0 plaintext mirror
-- Apply with:
--   npx wrangler d1 execute feishu-ai-team-db --remote --file=./schema.sql

CREATE TABLE IF NOT EXISTS card_mirrors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dedup_key TEXT UNIQUE NOT NULL,
    sender TEXT NOT NULL,
    ts_ms INTEGER NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_card_mirrors_sender_ts
    ON card_mirrors(sender, ts_ms DESC);
