// Schema migrations, applied in order at startup and recorded in
// `schema_migrations`. Never edit a migration that has shipped: add a new one.

export interface Migration {
  id: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    id: '0001_init',
    sql: `
CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  locale        TEXT,
  created_at    INTEGER NOT NULL
);

-- Only a SHA-256 digest of the session token is stored: reading the database
-- is not enough to take over a session.
CREATE TABLE sessions (
  token_hash   TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE notebooks (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  emoji      TEXT,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL
);

CREATE TABLE notebook_members (
  notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  joined_at   INTEGER NOT NULL,
  PRIMARY KEY (notebook_id, user_id)
);
CREATE INDEX notebook_members_user ON notebook_members(user_id);

CREATE TABLE invites (
  token_hash  TEXT PRIMARY KEY,
  notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
  created_by  TEXT NOT NULL REFERENCES users(id),
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  used_by     TEXT REFERENCES users(id),
  used_at     INTEGER
);

CREATE TABLE memories (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  id          TEXT NOT NULL UNIQUE,
  notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
  author_id   TEXT NOT NULL REFERENCES users(id),
  kind        TEXT NOT NULL,
  title       TEXT NOT NULL DEFAULT '',
  body        TEXT NOT NULL DEFAULT '',
  occurred_on TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX memories_timeline ON memories(notebook_id, occurred_on DESC, seq DESC);

CREATE TABLE memory_tags (
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  tag       TEXT NOT NULL COLLATE NOCASE,
  PRIMARY KEY (memory_id, tag)
);
CREATE INDEX memory_tags_tag ON memory_tags(tag);

CREATE TABLE media (
  id              TEXT PRIMARY KEY,
  memory_id       TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL CHECK (kind IN ('photo', 'audio')),
  source          TEXT NOT NULL CHECK (source IN ('upload', 'immich')),
  mime            TEXT NOT NULL,
  ext             TEXT NOT NULL,
  bytes           INTEGER NOT NULL,
  width           INTEGER,
  height          INTEGER,
  duration_ms     INTEGER,
  immich_asset_id TEXT,
  immich_base_url TEXT,
  taken_at        TEXT,
  position        INTEGER NOT NULL,
  created_by      TEXT NOT NULL REFERENCES users(id),
  created_at      INTEGER NOT NULL
);
CREATE INDEX media_memory ON media(memory_id, position);

-- Full-text index over title, body and tags, kept in sync by the application
-- (rowid = memories.seq).
CREATE VIRTUAL TABLE memories_fts USING fts5(
  title, body, tags,
  tokenize = 'unicode61 remove_diacritics 2'
);

-- One Immich connection per user. The API key is stored encrypted
-- (AES-256-GCM with APP_SECRET_KEY).
CREATE TABLE immich_connections (
  user_id     TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  base_url    TEXT NOT NULL,
  api_key_enc TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);
`,
  },
  {
    // Videos join photos and audio. SQLite cannot alter a CHECK constraint, so
    // the table is rebuilt with its rows. `has_thumb` tells whether the item has
    // thumb and preview images: always for a photo, for a video only when the
    // client sent a poster frame.
    id: '0002_media_video',
    sql: `
CREATE TABLE media_new (
  id              TEXT PRIMARY KEY,
  memory_id       TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL CHECK (kind IN ('photo', 'audio', 'video')),
  source          TEXT NOT NULL CHECK (source IN ('upload', 'immich')),
  mime            TEXT NOT NULL,
  ext             TEXT NOT NULL,
  bytes           INTEGER NOT NULL,
  width           INTEGER,
  height          INTEGER,
  duration_ms     INTEGER,
  immich_asset_id TEXT,
  immich_base_url TEXT,
  taken_at        TEXT,
  position        INTEGER NOT NULL,
  created_by      TEXT NOT NULL REFERENCES users(id),
  created_at      INTEGER NOT NULL,
  has_thumb       INTEGER NOT NULL DEFAULT 0
);
INSERT INTO media_new (id, memory_id, kind, source, mime, ext, bytes, width, height, duration_ms,
  immich_asset_id, immich_base_url, taken_at, position, created_by, created_at, has_thumb)
SELECT id, memory_id, kind, source, mime, ext, bytes, width, height, duration_ms,
  immich_asset_id, immich_base_url, taken_at, position, created_by, created_at, kind = 'photo'
FROM media;
DROP TABLE media;
ALTER TABLE media_new RENAME TO media;
CREATE INDEX media_memory ON media(memory_id, position);
`,
  },
  {
    // Devices that receive a push notification when another member adds a
    // memory. A token is a device's: registering it again from another account
    // moves it there. The locale is the language its notifications use.
    id: '0003_push_tokens',
    sql: `
CREATE TABLE push_tokens (
  token      TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform   TEXT NOT NULL CHECK (platform IN ('android')),
  locale     TEXT CHECK (locale IN ('fr', 'en')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX push_tokens_user ON push_tokens(user_id);
`,
  },
  {
    // Public links to one memory, opened without an account. One link per
    // memory: a new one replaces it. The token is stored twice: as a SHA-256
    // digest to look it up, and encrypted with APP_SECRET_KEY so that members
    // can copy the link again; reading the database alone opens nothing.
    id: '0004_memory_shares',
    sql: `
CREATE TABLE memory_shares (
  memory_id  TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  token_enc  TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER
);
`,
  },
  {
    // The look of a notebook, chosen by any member. Not constrained here: the
    // list of themes grows with the client, and an unknown value reads as paper.
    id: '0005_notebook_theme',
    sql: `
ALTER TABLE notebooks ADD COLUMN theme TEXT NOT NULL DEFAULT 'paper';
`,
  },
];
