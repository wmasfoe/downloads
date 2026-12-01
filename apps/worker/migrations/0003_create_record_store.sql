-- D1 Migration: 下载中心的记录驱动数据模型
-- 运行方式: pnpm db:migrate（等价于 wrangler d1 migrations apply inkpoint-download-analytics --remote）
--
-- 为什么需要这张表结构：此前版本清单靠「R2 releases.json → GitHub API → 内置快照」三层猜测，
-- 只有单仓库单应用能工作。改成发布记录驱动后，事实来源是本库里的 releases/release_assets，
-- GitHub 降级为可选镜像源，多应用才可能共存。
--
-- 时间字段统一存 ISO 8601 字符串（SQLite 的 datetime('now') 是 `YYYY-MM-DD HH:MM:SS`，
-- 与既有 downloads.timestamp 的格式不一致，混用会让排序在跨格式时出错），由应用层生成。

CREATE TABLE IF NOT EXISTS apps (
  id           TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  homepage_url TEXT,
  repository   TEXT,
  created_at   TEXT NOT NULL
);

-- 发布令牌只存 sha256：库被读取时无法还原出可用凭证。
CREATE TABLE IF NOT EXISTS api_tokens (
  id           TEXT PRIMARY KEY,
  app_id       TEXT NOT NULL REFERENCES apps(id),
  name         TEXT,
  token_hash   TEXT NOT NULL UNIQUE,
  scopes       TEXT NOT NULL DEFAULT 'publish',
  created_at   TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at   TEXT
);

CREATE INDEX IF NOT EXISTS idx_api_tokens_app ON api_tokens (app_id, revoked_at);

CREATE TABLE IF NOT EXISTS releases (
  id                TEXT PRIMARY KEY,
  app_id            TEXT NOT NULL REFERENCES apps(id),
  version           TEXT NOT NULL,
  category          TEXT NOT NULL DEFAULT 'desktop',
  channel           TEXT NOT NULL DEFAULT 'stable',
  status            TEXT NOT NULL DEFAULT 'draft',
  tag_name          TEXT,
  release_notes_url TEXT,
  notes             TEXT,
  created_at        TEXT NOT NULL,
  published_at      TEXT,
  UNIQUE (app_id, version, category, channel)
);

CREATE INDEX IF NOT EXISTS idx_releases_app_status
  ON releases (app_id, status, category, published_at);

CREATE TABLE IF NOT EXISTS release_assets (
  release_id   TEXT NOT NULL REFERENCES releases(id),
  file_name    TEXT NOT NULL,
  object_key   TEXT NOT NULL,
  platform     TEXT NOT NULL,
  arch         TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes   INTEGER NOT NULL DEFAULT 0,
  sha256       TEXT,
  is_primary   INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (release_id, file_name)
);

CREATE INDEX IF NOT EXISTS idx_release_assets_object ON release_assets (object_key);
