import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * SQLite 存储。
 *
 * 用 Node 内置的 node:sqlite（Node 22.5+），不引入 better-sqlite3 这类需要编译的原生模块，
 * 部署时少一个坑。代价是启动会打一条 ExperimentalWarning，systemd 里已用
 * --disable-warning=ExperimentalWarning 关掉。
 *
 * 存储：用户、会话、审计，以及账号模式下按工作区保存的自动响应规则。
 * 报文、端口分配仍是运行态，不落库。
 */

/** 迁移脚本按顺序执行，靠 PRAGMA user_version 记录进度。 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id            TEXT PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL DEFAULT 'user',
    disabled      INTEGER NOT NULL DEFAULT 0,
    created_at    INTEGER NOT NULL,
    last_login_at INTEGER,
    max_sessions  INTEGER,
    max_ports     INTEGER
  );

  CREATE TABLE sessions (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    last_seen  INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ip         TEXT,
    user_agent TEXT
  );
  CREATE INDEX idx_sessions_user ON sessions(user_id);
  CREATE INDEX idx_sessions_expires ON sessions(expires_at);

  CREATE TABLE audit_log (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    ts      INTEGER NOT NULL,
    user_id TEXT,
    action  TEXT NOT NULL,
    detail  TEXT
  );
  CREATE INDEX idx_audit_ts ON audit_log(ts);
  `,
  `
  CREATE TABLE IF NOT EXISTS rules (
    workspace_id TEXT NOT NULL,
    protocol     TEXT NOT NULL,
    mode         TEXT NOT NULL,
    rules_json   TEXT NOT NULL,
    updated_at   INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, protocol)
  );
  `,
  `
  CREATE TABLE IF NOT EXISTS workspace_tokens (
    workspace_id TEXT PRIMARY KEY,
    path_token   TEXT NOT NULL UNIQUE,
    created_at   INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_workspace_tokens_token ON workspace_tokens(path_token);
  `,
  `
  CREATE TABLE IF NOT EXISTS notification_settings (
    user_id        TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    webhook_url    TEXT NOT NULL DEFAULT '',
    secret         TEXT,
    enabled        INTEGER NOT NULL DEFAULT 0,
    notify_online  INTEGER NOT NULL DEFAULT 0,
    notify_offline INTEGER NOT NULL DEFAULT 0,
    keyword        TEXT NOT NULL DEFAULT '',
    updated_at     INTEGER NOT NULL
  );
  `,
  `
  ALTER TABLE users ADD COLUMN totp_secret TEXT;
  ALTER TABLE users ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0;
  `,
  `
  CREATE TABLE IF NOT EXISTS event_history (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    seq       INTEGER NOT NULL,
    ts        INTEGER NOT NULL,
    protocol  TEXT NOT NULL,
    dir       TEXT NOT NULL,
    peer      TEXT NOT NULL DEFAULT '',
    conn_id   TEXT,
    topic     TEXT,
    note      TEXT,
    bytes     INTEGER NOT NULL DEFAULT 0,
    text      TEXT NOT NULL DEFAULT '',
    hex       TEXT NOT NULL DEFAULT '',
    truncated INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_history_user_ts ON event_history(user_id, ts DESC);
  CREATE INDEX IF NOT EXISTS idx_history_user_proto ON event_history(user_id, protocol, ts DESC);
  `,
  `
  CREATE TABLE IF NOT EXISTS scenarios (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    steps_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_scenarios_user ON scenarios(user_id, updated_at DESC);
  `,
  `
  ALTER TABLE notification_settings ADD COLUMN last_delivery_at INTEGER;
  ALTER TABLE notification_settings ADD COLUMN last_delivery_ok INTEGER;
  ALTER TABLE notification_settings ADD COLUMN last_delivery_status INTEGER;
  ALTER TABLE notification_settings ADD COLUMN last_delivery_error TEXT;
  `,
  `
  CREATE TABLE IF NOT EXISTS client_presets (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    request_json TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_client_presets_user ON client_presets(user_id, updated_at DESC);
  `,
  `
  CREATE TABLE IF NOT EXISTS api_tokens (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    token_hash   TEXT NOT NULL,
    prefix       TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    last_used_at INTEGER,
    expires_at   INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id, created_at DESC);
  `,
  `
  CREATE TABLE IF NOT EXISTS projects (
    id          TEXT PRIMARY KEY,
    owner_id    TEXT NOT NULL,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    is_default  INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner_id, updated_at DESC);

  CREATE TABLE IF NOT EXISTS project_targets (
    id           TEXT PRIMARY KEY,
    project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    side         TEXT NOT NULL,
    protocol     TEXT NOT NULL,
    request_json TEXT NOT NULL,
    agent_id     TEXT,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_project_targets_project ON project_targets(project_id, updated_at DESC);

  CREATE TABLE IF NOT EXISTS agents (
    id              TEXT PRIMARY KEY,
    project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    token_hash      TEXT NOT NULL,
    prefix          TEXT NOT NULL,
    created_at      INTEGER NOT NULL,
    last_seen_at    INTEGER,
    hostname        TEXT,
    version         TEXT,
    capabilities_json TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX IF NOT EXISTS idx_agents_project ON agents(project_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS compare_runs (
    id                  TEXT PRIMARY KEY,
    project_id          TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name                TEXT NOT NULL DEFAULT '',
    local_request_json  TEXT NOT NULL,
    remote_request_json TEXT NOT NULL,
    local_result_json   TEXT NOT NULL,
    remote_result_json  TEXT NOT NULL,
    diff_json           TEXT NOT NULL,
    created_by          TEXT,
    created_at          INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_compare_runs_project ON compare_runs(project_id, created_at DESC);
  `,
];

export function openDatabase(file: string): DatabaseSync {
  if (file !== ':memory:') {
    mkdirSync(dirname(file), { recursive: true });
  }
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  return db;
}

function migrate(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  const current = Number(row?.user_version ?? 0);

  for (let version = current; version < MIGRATIONS.length; version++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[version]!);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}
