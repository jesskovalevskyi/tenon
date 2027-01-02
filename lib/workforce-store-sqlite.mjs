// SQLite storage for Tenon Workforce M0. One database file; every tenant row carries
// workspace_id. Auth tables mirror Tenon's SQLite shape so SSO/workspace semantics match.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HttpError, nowIso, newId, sha256Hex } from './core.mjs';
import {
  DEFAULT_WORKFORCE_WORKSPACE_ID,
  DEFAULT_WORKFORCE_WORKSPACE_SLUG,
  MEMBER_ROLE_SET,
  orgOut,
  assertWorkforceWorkspaceSlugAllowed,
} from './workforce-core.mjs';
import { createWorkforceRepo } from './workforce-repo.mjs';
import { validatePublicSlug } from './workforce-public.mjs';
import {
  assertCrewMoveQuiesced,
  buildCrewMoveFailureAuditRow,
  buildCrewCopySummary,
  computeCrewMoveStayedStats,
  hasOrgData,
  planCrewMove,
  planCrewCopy,
  runCrewMoveTestHook,
} from './workforce-transfer.mjs';

const COLLECTIONS = {
  team: {
    columns: [
      'id', 'name', 'slug', 'parent_team_id', 'lead_employee_id', 'charter', 'created_at', 'updated_at',
      'copied_from_workspace_id', 'copied_from_team_id',
    ],
    json: [],
  },
  position: {
    columns: [
      'id', 'team_id', 'title', 'role_key', 'reports_to_position_id', 'status', 'default_spec',
      'created_at', 'updated_at', 'copied_from_workspace_id', 'copied_from_position_id',
    ],
    json: ['default_spec'],
  },
  employee: {
    columns: [
      'id', 'display_name', 'title', 'role_key', 'team_id', 'position_id', 'agent_handle',
      'state', 'desired_state', 'reported_state', 'sync_state', 'last_synced_at',
      'reports_to_employee_id', 'program', 'model', 'tools', 'budget_monthly_usd',
      'budget_used_usd', 'context_ref', 'instructions', 'runtime', 'shared_agent_id',
      'shared_agent_version', 'source', 'hired_at', 'activated_at', 'paused_at',
      'terminated_at', 'termination_reason', 'offboard_checklist', 'created_by',
      'created_at', 'updated_at', 'copied_from_workspace_id', 'copied_from_employee_id',
      'source_agent_handle',
    ],
    json: ['tools', 'runtime', 'offboard_checklist'],
  },
  reporting_edge: {
    columns: [
      'id', 'employee_id', 'manager_employee_id', 'kind', 'effective_from', 'effective_to', 'reason',
      'created_at', 'copied_from_workspace_id', 'copied_from_edge_id',
    ],
    json: [],
  },
  contract: {
    columns: ['id', 'employee_id', 'type', 'terms_ref', 'start_date', 'end_date', 'status', 'created_at', 'updated_at'],
    json: [],
  },
  employee_event: {
    columns: ['id', 'employee_id', 'type', 'actor', 'data', 'created_at'],
    json: ['data'],
  },
  sync_change: {
    columns: ['id', 'entity', 'entity_id', 'op', 'payload', 'version', 'created_at', 'acked_at', 'acked_by'],
    json: ['payload'],
  },
  workforce_usage: {
    columns: ['id', 'employee_id', 'period_start', 'period_end', 'cost_usd', 'tokens', 'source', 'note', 'recorded_at'],
    json: ['tokens'],
  },
  workforce_sync_reports: {
    columns: ['id', 'data', 'created_at'],
    json: ['data'],
  },
};

// Collection name used by the repository -> SQL table name.
const TABLE = {
  teams: 'team',
  positions: 'position',
  employees: 'employee',
  reporting_edges: 'reporting_edge',
  contracts: 'contract',
  employee_events: 'employee_event',
  sync_changes: 'sync_change',
  usage: 'workforce_usage',
  sync_reports: 'workforce_sync_reports',
};

function parseJsonValue(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function toDbValue(value, isJson) {
  if (value === undefined) return null;
  if (isJson) return JSON.stringify(value ?? null);
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

function fromRow(table, row) {
  const def = COLLECTIONS[table];
  const out = {};
  for (const col of def.columns) {
    const raw = row[col];
    out[col] = def.json.includes(col) ? parseJsonValue(raw, col === 'tools' ? [] : {}) : raw;
  }
  return out;
}

export function createSqliteWorkforceStore({ dbPath, now = nowIso } = {}) {
  const DB_PATH = dbPath || process.env.WORKFORCE_DB || '/data/workforce.sqlite';
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  function ensureColumn(table, column, definition) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  function init() {
    db.exec(`
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  created_by TEXT,
  created_at TEXT NOT NULL,
  archived_at TEXT
);
CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  google_sub TEXT UNIQUE,
  sso_sub TEXT UNIQUE,
  email TEXT UNIQUE,
  name TEXT,
  created_at TEXT,
  last_login_at TEXT
);
CREATE TABLE IF NOT EXISTS wf_sessions (
  id_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  last_seen_at TEXT
);
CREATE TABLE IF NOT EXISTS wf_oidc_states (
  state_hash TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  binding_hash TEXT,
  redirect_to TEXT NOT NULL DEFAULT '/',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

CREATE TABLE IF NOT EXISTS org (
  workspace_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  timezone TEXT NOT NULL,
  currency TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  copied_from_workspace_id TEXT,
  copied_from_org_name TEXT
);
CREATE TABLE IF NOT EXISTS team (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  parent_team_id TEXT,
  lead_employee_id TEXT,
  charter TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  copied_from_workspace_id TEXT,
  copied_from_team_id TEXT,
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, slug)
);
CREATE TABLE IF NOT EXISTS position (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  team_id TEXT,
  title TEXT NOT NULL,
  role_key TEXT,
  reports_to_position_id TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  default_spec TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  copied_from_workspace_id TEXT,
  copied_from_position_id TEXT,
  PRIMARY KEY (workspace_id, id)
);
CREATE TABLE IF NOT EXISTS employee (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  title TEXT,
  role_key TEXT,
  team_id TEXT,
  position_id TEXT,
  agent_handle TEXT,
  state TEXT NOT NULL DEFAULT 'draft',
  desired_state TEXT NOT NULL DEFAULT 'draft',
  reported_state TEXT,
  sync_state TEXT NOT NULL DEFAULT 'in_sync',
  last_synced_at TEXT,
  reports_to_employee_id TEXT,
  program TEXT,
  model TEXT,
  tools TEXT NOT NULL DEFAULT '[]',
  budget_monthly_usd REAL,
  budget_used_usd REAL,
  context_ref TEXT,
  instructions TEXT,
  runtime TEXT NOT NULL DEFAULT '{}',
  shared_agent_id TEXT,
  shared_agent_version TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  hired_at TEXT,
  activated_at TEXT,
  paused_at TEXT,
  terminated_at TEXT,
  termination_reason TEXT,
  offboard_checklist TEXT NOT NULL DEFAULT '{}',
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  copied_from_workspace_id TEXT,
  copied_from_employee_id TEXT,
  source_agent_handle TEXT,
  PRIMARY KEY (workspace_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_employee_agent_handle
  ON employee(workspace_id, agent_handle) WHERE agent_handle IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_employee_position_occupant
  ON employee(workspace_id, position_id)
  WHERE position_id IS NOT NULL AND state NOT IN ('terminated', 'archived');
CREATE INDEX IF NOT EXISTS idx_employee_team ON employee(workspace_id, team_id);
CREATE TABLE IF NOT EXISTS reporting_edge (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  manager_employee_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'line',
  effective_from TEXT,
  effective_to TEXT,
  reason TEXT,
  created_at TEXT NOT NULL,
  copied_from_workspace_id TEXT,
  copied_from_edge_id TEXT,
  PRIMARY KEY (workspace_id, id)
);
CREATE TABLE IF NOT EXISTS contract (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'engagement',
  terms_ref TEXT,
  start_date TEXT,
  end_date TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);
CREATE TABLE IF NOT EXISTS employee_event (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  employee_id TEXT,
  type TEXT NOT NULL,
  actor TEXT,
  data TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);
CREATE TABLE IF NOT EXISTS sync_change (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT,
  op TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  version INTEGER,
  created_at TEXT NOT NULL,
  acked_at TEXT,
  acked_by TEXT,
  PRIMARY KEY (workspace_id, id)
);
CREATE TABLE IF NOT EXISTS summary (
  workspace_id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS public_orgs (
  slug TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  published INTEGER NOT NULL DEFAULT 1,
  published_by TEXT,
  published_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workforce_api_keys (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  prefix TEXT NOT NULL,
  label TEXT,
  scopes TEXT NOT NULL DEFAULT '["workforce:read"]',
  created_by TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_wf_api_keys_prefix ON workforce_api_keys(prefix);
CREATE INDEX IF NOT EXISTS idx_wf_api_keys_workspace ON workforce_api_keys(workspace_id);
CREATE TABLE IF NOT EXISTS workspace_keys (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  prefix TEXT NOT NULL,
  label TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '[]',
  created_by TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT,
  rotated_from TEXT
);
CREATE INDEX IF NOT EXISTS idx_workspace_keys_prefix ON workspace_keys(prefix);
CREATE INDEX IF NOT EXISTS idx_workspace_keys_workspace ON workspace_keys(workspace_id, created_at);
CREATE TABLE IF NOT EXISTS audit (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  actor TEXT,
  action TEXT NOT NULL,
  target TEXT,
  tool TEXT,
  outcome TEXT,
  ip TEXT,
  request_id TEXT,
  args_digest TEXT,
  client_id TEXT,
  client_name TEXT,
  metadata TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wf_audit_workspace ON audit(workspace_id, created_at);
CREATE TABLE IF NOT EXISTS workforce_oauth_clients (
  client_id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workforce_oauth_codes (
  code_hash TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workforce_oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workforce_rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS workforce_webhooks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  url TEXT NOT NULL,
  events TEXT NOT NULL DEFAULT '["*"]',
  description TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wf_webhooks_workspace ON workforce_webhooks(workspace_id);
CREATE TABLE IF NOT EXISTS workforce_webhook_deliveries (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  webhook_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_status INTEGER,
  last_error TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_wf_webhook_deliveries_due ON workforce_webhook_deliveries(status, next_attempt_at);
CREATE TABLE IF NOT EXISTS workforce_usage (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  cost_usd REAL NOT NULL,
  tokens TEXT NOT NULL DEFAULT '{}',
  source TEXT,
  note TEXT,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);
CREATE TABLE IF NOT EXISTS workforce_sync_reports (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);
CREATE TABLE IF NOT EXISTS workforce_sync_state (
  workspace_id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workforce_transfers (
  workspace_id TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  digest TEXT NOT NULL,
  result TEXT NOT NULL,
  actor TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, key_hash)
);
CREATE TABLE IF NOT EXISTS workforce_move_lock (
  workspace_id TEXT PRIMARY KEY,
  lock_id TEXT NOT NULL,
  actor TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workforce_purge_audit (
  purge_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  actor TEXT,
  actor_email TEXT,
  request_id TEXT,
  already_gone INTEGER NOT NULL DEFAULT 0,
  counts TEXT,
  created_at TEXT NOT NULL
);
`);
    // Existing databases created before SSO subjects were split from google_sub.
    const userColumns = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
    if (!userColumns.includes('sso_sub')) {
      db.exec('ALTER TABLE users ADD COLUMN sso_sub TEXT');
    }
    const apiKeyColumns = db.prepare('PRAGMA table_info(workforce_api_keys)').all().map((c) => c.name);
    if (!apiKeyColumns.includes('scopes')) {
      db.exec(`ALTER TABLE workforce_api_keys ADD COLUMN scopes TEXT NOT NULL DEFAULT '["workforce:read"]'`);
    }
    const auditColumns = db.prepare('PRAGMA table_info(audit)').all().map((c) => c.name);
    if (!auditColumns.includes('client_id')) db.exec('ALTER TABLE audit ADD COLUMN client_id TEXT');
    if (!auditColumns.includes('client_name')) db.exec('ALTER TABLE audit ADD COLUMN client_name TEXT');
    // M0.2: copied employees store budget_used_usd = null, so the column must be nullable.
    // Rebuild the table once for databases created before this change.
    const employeeCols = db.prepare('PRAGMA table_info(employee)').all();
    const budgetCol = employeeCols.find((c) => c.name === 'budget_used_usd');
    if (budgetCol && Number(budgetCol.notnull) === 1) {
      const existingNames = new Set(employeeCols.map((c) => c.name));
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(`
CREATE TABLE employee_new (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  title TEXT,
  role_key TEXT,
  team_id TEXT,
  position_id TEXT,
  agent_handle TEXT,
  state TEXT NOT NULL DEFAULT 'draft',
  desired_state TEXT NOT NULL DEFAULT 'draft',
  reported_state TEXT,
  sync_state TEXT NOT NULL DEFAULT 'in_sync',
  last_synced_at TEXT,
  reports_to_employee_id TEXT,
  program TEXT,
  model TEXT,
  tools TEXT NOT NULL DEFAULT '[]',
  budget_monthly_usd REAL,
  budget_used_usd REAL,
  context_ref TEXT,
  instructions TEXT,
  runtime TEXT NOT NULL DEFAULT '{}',
  shared_agent_id TEXT,
  shared_agent_version TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  hired_at TEXT,
  activated_at TEXT,
  paused_at TEXT,
  terminated_at TEXT,
  termination_reason TEXT,
  offboard_checklist TEXT NOT NULL DEFAULT '{}',
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  copied_from_workspace_id TEXT,
  copied_from_employee_id TEXT,
  source_agent_handle TEXT,
  PRIMARY KEY (workspace_id, id)
);
`);
        const newNames = db.prepare('PRAGMA table_info(employee_new)').all().map((c) => c.name);
        const shared = newNames.filter((name) => existingNames.has(name));
        const list = shared.join(', ');
        db.exec(`INSERT INTO employee_new (${list}) SELECT ${list} FROM employee`);
        db.exec('DROP TABLE employee');
        db.exec('ALTER TABLE employee_new RENAME TO employee');
        db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_employee_agent_handle ON employee(workspace_id, agent_handle) WHERE agent_handle IS NOT NULL;');
        db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_employee_position_occupant ON employee(workspace_id, position_id) WHERE position_id IS NOT NULL AND state NOT IN ('terminated', 'archived');");
        db.exec('CREATE INDEX IF NOT EXISTS idx_employee_team ON employee(workspace_id, team_id);');
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw err;
      }
    }
    ensureColumn('org', 'copied_from_workspace_id', 'TEXT');
    ensureColumn('org', 'copied_from_org_name', 'TEXT');
    ensureColumn('workspaces', 'archived_at', 'TEXT');
    ensureColumn('team', 'copied_from_workspace_id', 'TEXT');
    ensureColumn('team', 'copied_from_team_id', 'TEXT');
    ensureColumn('position', 'copied_from_workspace_id', 'TEXT');
    ensureColumn('position', 'copied_from_position_id', 'TEXT');
    ensureColumn('employee', 'copied_from_workspace_id', 'TEXT');
    ensureColumn('employee', 'copied_from_employee_id', 'TEXT');
    ensureColumn('employee', 'source_agent_handle', 'TEXT');
    ensureColumn('reporting_edge', 'copied_from_workspace_id', 'TEXT');
    ensureColumn('reporting_edge', 'copied_from_edge_id', 'TEXT');
    ensureColumn('audit', 'metadata', 'TEXT');
    ensureColumn('workspaces', 'purging_at', 'TEXT');
    ensureColumn('workspaces', 'purging_by', 'TEXT');
    ensureColumn('workspaces', 'purge_id', 'TEXT');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_sso_sub ON users(sso_sub) WHERE sso_sub IS NOT NULL;');
  }

  function sqlForPut(table) {
    const def = COLLECTIONS[table];
    const cols = ['workspace_id', ...def.columns];
    const placeholders = cols.map(() => '?').join(', ');
    const updates = cols.filter((c) => c !== 'workspace_id' && c !== 'id')
      .map((c) => `${c} = excluded.${c}`).join(', ');
    return `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})
            ON CONFLICT(workspace_id, id) DO UPDATE SET ${updates}`;
  }

  // --- Crew move lock (SEC-01, threat model F5) ------------------------------
  // Synchronous SQLite check-then-write is atomic in this single-connection process.
  // The lock row is written before the transfer transaction and removed after it
  // commits or rolls back; every mutation checks it and rejects 409 move_in_progress.
  const MOVE_LOCK_TTL_MS = 15 * 60 * 1000;

  function moveLockActive(row, at = nowIso()) {
    if (!row) return false;
    const expires = row.expires_at ? Date.parse(row.expires_at) : 0;
    const nowMs = Date.parse(at);
    return Number.isFinite(expires) && Number.isFinite(nowMs) && expires > nowMs;
  }

  function moveInProgressError(workspaceId) {
    return new HttpError(
      409,
      'Workspace move is in progress; writes are paused',
      { workspace_id: workspaceId },
      'move_in_progress',
    );
  }

  function getMoveLock(workspaceId, { now: at = nowIso() } = {}) {
    const row = db.prepare('SELECT * FROM workforce_move_lock WHERE workspace_id = ?').get(workspaceId);
    if (!row || !moveLockActive(row, at)) return null;
    return {
      lock_id: row.lock_id,
      workspace_id: row.workspace_id,
      actor: row.actor ?? null,
      created_at: row.created_at,
      expires_at: row.expires_at,
    };
  }

  function acquireMoveLock({
    workspaceId, actor = null, now: at = nowIso(), ttlMs = MOVE_LOCK_TTL_MS,
  }) {
    const lockId = newId('mvl');
    const expiresAt = new Date(Date.parse(at) + ttlMs).toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.prepare('SELECT * FROM workforce_move_lock WHERE workspace_id = ?').get(workspaceId);
      if (existing && moveLockActive(existing, at)) throw moveInProgressError(workspaceId);
      db.prepare(
        `INSERT INTO workforce_move_lock (workspace_id, lock_id, actor, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET
           lock_id = excluded.lock_id, actor = excluded.actor,
           created_at = excluded.created_at, expires_at = excluded.expires_at`
      ).run(workspaceId, lockId, actor ?? null, at, expiresAt);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return { lock_id: lockId, workspace_id: workspaceId, created_at: at, expires_at: expiresAt };
  }

  function releaseMoveLock({ workspaceId, lockId = null, now: at = nowIso() } = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.prepare('SELECT * FROM workforce_move_lock WHERE workspace_id = ?').get(workspaceId);
      if (!existing) {
        db.exec('COMMIT');
        return;
      }
      if (lockId && existing.lock_id !== lockId) {
        db.exec('COMMIT');
        return;
      }
      db.prepare('DELETE FROM workforce_move_lock WHERE workspace_id = ?').run(workspaceId);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function makeAdapter(workspaceId) {
    function assertWritable() {
      const existing = db.prepare('SELECT * FROM workforce_move_lock WHERE workspace_id = ?').get(workspaceId);
      if (existing && moveLockActive(existing)) throw moveInProgressError(workspaceId);
    }

    function put(collection, id, row) {
      assertWritable();
      const table = TABLE[collection];
      if (!table) throw new Error(`Unknown collection: ${collection}`);
      const def = COLLECTIONS[table];
      const values = [workspaceId];
      for (const col of def.columns) {
        const value = col === 'id' ? id : row[col];
        values.push(toDbValue(value, def.json.includes(col)));
      }
      try {
        db.prepare(sqlForPut(table)).run(...values);
      } catch (err) {
        const msg = String(err?.message || '');
        if (msg.includes('UNIQUE constraint failed') && msg.includes('employee.agent_handle')) {
          throw new HttpError(409, `agent_handle already in use: ${row.agent_handle}`, undefined, 'agent_handle_taken');
        }
        if (msg.includes('UNIQUE constraint failed') && msg.includes('team.slug')) {
          throw new HttpError(409, `Team slug already exists: ${row.slug}`, undefined, 'slug_taken');
        }
        if (msg.includes('UNIQUE constraint failed') && msg.includes('employee.position_id')) {
          throw new HttpError(409, 'Position already has an employee');
        }
        throw err;
      }
    }

    function get(collection, id) {
      const table = TABLE[collection];
      const row = db.prepare(`SELECT * FROM ${table} WHERE workspace_id = ? AND id = ?`).get(workspaceId, id);
      return row ? fromRow(table, row) : null;
    }

    function list(collection) {
      const table = TABLE[collection];
      const rows = db.prepare(`SELECT * FROM ${table} WHERE workspace_id = ?`).all(workspaceId);
      return rows.map((r) => fromRow(table, r));
    }

    function remove(collection, id) {
      assertWritable();
      const table = TABLE[collection];
      db.prepare(`DELETE FROM ${table} WHERE workspace_id = ? AND id = ?`).run(workspaceId, id);
    }

    function getSingleton(name) {
      if (name === 'org') {
        const row = db.prepare('SELECT * FROM org WHERE workspace_id = ?').get(workspaceId);
        return row ? {
          name: row.name,
          timezone: row.timezone,
          currency: row.currency,
          created_at: row.created_at,
          updated_at: row.updated_at,
          copied_from_workspace_id: row.copied_from_workspace_id ?? null,
          copied_from_org_name: row.copied_from_org_name ?? null,
        } : null;
      }
      if (name === 'summary') {
        const row = db.prepare('SELECT data FROM summary WHERE workspace_id = ?').get(workspaceId);
        return row ? parseJsonValue(row.data, null) : null;
      }
      if (name === 'sync') {
        const row = db.prepare('SELECT data FROM workforce_sync_state WHERE workspace_id = ?').get(workspaceId);
        return row ? parseJsonValue(row.data, null) : null;
      }
      throw new Error(`Unknown singleton: ${name}`);
    }

    function setSingleton(name, value) {
      if (name === 'org') {
        db.prepare(`INSERT INTO org (workspace_id, name, timezone, currency, created_at, updated_at, copied_from_workspace_id, copied_from_org_name)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(workspace_id) DO UPDATE SET
                      name = excluded.name, timezone = excluded.timezone,
                      currency = excluded.currency, updated_at = excluded.updated_at,
                      copied_from_workspace_id = excluded.copied_from_workspace_id,
                      copied_from_org_name = excluded.copied_from_org_name`)
          .run(
            workspaceId, value.name, value.timezone, value.currency, value.created_at, value.updated_at,
            value.copied_from_workspace_id ?? null, value.copied_from_org_name ?? null,
          );
        return;
      }
      if (name === 'summary') {
        db.prepare(`INSERT INTO summary (workspace_id, data, version, updated_at)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(workspace_id) DO UPDATE SET
                      data = excluded.data, version = excluded.version, updated_at = excluded.updated_at`)
          .run(workspaceId, JSON.stringify(value), Number(value.version || 0), value.updated_at || now());
        return;
      }
      if (name === 'sync') {
        db.prepare(`INSERT INTO workforce_sync_state (workspace_id, data, updated_at)
                    VALUES (?, ?, ?)
                    ON CONFLICT(workspace_id) DO UPDATE SET
                      data = excluded.data, updated_at = excluded.updated_at`)
          .run(workspaceId, JSON.stringify(value), value.updated_at || now());
        return;
      }
      throw new Error(`Unknown singleton: ${name}`);
    }

    function replaceAll(data) {
      assertWritable();
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const collection of Object.keys(TABLE)) {
          const table = TABLE[collection];
          db.prepare(`DELETE FROM ${table} WHERE workspace_id = ?`).run(workspaceId);
        }
        setSingleton('org', data.org);
        for (const collection of Object.keys(TABLE)) {
          for (const row of data[collection] || []) put(collection, row.id, row);
        }
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw err;
      }
    }

    return { kind: 'sqlite', list, get, put, remove, getSingleton, setSingleton, replaceAll, assertWritable };
  }

  function resolveWorkspace(ref) {
    if (!ref) return null;
    return db.prepare('SELECT * FROM workspaces WHERE id = ? OR slug = ?').get(ref, ref) || null;
  }

  function ensureDefaultWorkspace() {
    const existing = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(DEFAULT_WORKFORCE_WORKSPACE_ID);
    if (existing) return existing;
    // A workspace may already hold the reserved default slug under another id.
    const bySlug = db.prepare('SELECT * FROM workspaces WHERE slug = ?').get(DEFAULT_WORKFORCE_WORKSPACE_SLUG);
    if (bySlug) return bySlug;
    const now = nowIso();
    db.prepare('INSERT INTO workspaces (id, name, slug, created_by, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(DEFAULT_WORKFORCE_WORKSPACE_ID, 'Default', DEFAULT_WORKFORCE_WORKSPACE_SLUG, 'system', now);
    return resolveWorkspace(DEFAULT_WORKFORCE_WORKSPACE_ID);
  }

  function createWorkspace({
    id, name, slug, createdBy = 'cli', ownerUserId = null, now = nowIso(), allowReservedSlug = false,
  }) {
    assertWorkforceWorkspaceSlugAllowed(slug, { allowReservedSlug });
    db.exec('BEGIN IMMEDIATE');
    try {
      if (db.prepare('SELECT 1 AS x FROM workspaces WHERE slug = ?').get(slug)) {
        throw new HttpError(409, `Workspace slug already exists: ${slug}`, undefined, 'slug_taken');
      }
      if (db.prepare('SELECT 1 AS x FROM workspaces WHERE id = ?').get(id)) {
        throw new HttpError(409, `Workspace already exists: ${id}`, undefined, 'workspace_exists');
      }
      db.prepare('INSERT INTO workspaces (id, name, slug, created_by, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, name, slug, createdBy, now);
      if (ownerUserId) {
        db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
                    VALUES (?, ?, 'owner', ?)`).run(id, ownerUserId, now);
      }
      db.exec('COMMIT');
      return { workspace: resolveWorkspace(id) };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function getUser(userId) {
    return db.prepare('SELECT * FROM users WHERE id = ?').get(userId) || null;
  }

  function getUserByGoogleSub(googleSub) {
    return db.prepare('SELECT * FROM users WHERE google_sub = ?').get(googleSub) || null;
  }

  function getUserByEmail(email) {
    const normalized = String(email || '').trim().toLowerCase();
    return db.prepare('SELECT * FROM users WHERE email = ?').get(normalized) || null;
  }

  function getUserBySsoSub(ssoSub) {
    return db.prepare('SELECT * FROM users WHERE sso_sub = ?').get(String(ssoSub)) || null;
  }

  function upsertUser({ googleSub = null, ssoSub = null, email, name = null, now = nowIso() }) {
    const gsub = googleSub ? String(googleSub) : null;
    const ssub = ssoSub ? String(ssoSub) : null;
    if (!gsub && !ssub) throw new HttpError(400, 'google_sub or sso_sub is required');
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) throw new HttpError(400, 'email is required');
    db.exec('BEGIN IMMEDIATE');
    try {
      let existing = null;
      if (gsub) existing = db.prepare('SELECT * FROM users WHERE google_sub = ?').get(gsub) || null;
      if (!existing && ssub) existing = db.prepare('SELECT * FROM users WHERE sso_sub = ?').get(ssub) || null;
      const emailOwner = db.prepare('SELECT * FROM users WHERE email = ?').get(normalized) || null;

      if (existing) {
        if (emailOwner && emailOwner.id !== existing.id) {
          throw new HttpError(409, 'Email already belongs to another user', undefined, 'email_taken');
        }
        if (gsub && existing.google_sub && existing.google_sub !== gsub) {
          throw new HttpError(409, 'Email already belongs to another user', undefined, 'email_taken');
        }
        if (ssub && existing.sso_sub && existing.sso_sub !== ssub) {
          throw new HttpError(409, 'SSO subject already belongs to another user', undefined, 'sso_taken');
        }
        const nextGoogleSub = existing.google_sub ?? gsub ?? null;
        const nextSsoSub = existing.sso_sub ?? ssub ?? null;
        db.prepare('UPDATE users SET google_sub = ?, sso_sub = ?, email = ?, name = ?, last_login_at = ? WHERE id = ?')
          .run(nextGoogleSub, nextSsoSub, normalized, name ?? existing.name ?? null, now, existing.id);
        db.exec('COMMIT');
        return getUser(existing.id);
      }

      if (emailOwner) {
        if (gsub && emailOwner.google_sub && emailOwner.google_sub !== gsub) {
          throw new HttpError(409, 'Email already belongs to another user', undefined, 'email_taken');
        }
        if (ssub && emailOwner.sso_sub && emailOwner.sso_sub !== ssub) {
          throw new HttpError(409, 'SSO subject already belongs to another user', undefined, 'sso_taken');
        }
        const nextGoogleSub = emailOwner.google_sub ?? gsub ?? null;
        const nextSsoSub = emailOwner.sso_sub ?? ssub ?? null;
        db.prepare('UPDATE users SET google_sub = ?, sso_sub = ?, email = ?, name = ?, last_login_at = ? WHERE id = ?')
          .run(nextGoogleSub, nextSsoSub, normalized, name ?? emailOwner.name ?? null, now, emailOwner.id);
        db.exec('COMMIT');
        return getUser(emailOwner.id);
      }

      const id = gsub
        ? `usr_${sha256Hex(gsub).slice(0, 12)}`
        : `usr_${sha256Hex(`sso:${ssub}`).slice(0, 12)}`;
      const idOwner = getUser(id);
      if (idOwner) {
        const nextGoogleSub = idOwner.google_sub ?? gsub ?? null;
        const nextSsoSub = idOwner.sso_sub ?? ssub ?? null;
        db.prepare('UPDATE users SET google_sub = ?, sso_sub = ?, email = ?, name = ?, last_login_at = ? WHERE id = ?')
          .run(nextGoogleSub, nextSsoSub, normalized, name ?? idOwner.name ?? null, now, id);
        db.exec('COMMIT');
        return getUser(id);
      }
      db.prepare('INSERT INTO users (id, google_sub, sso_sub, email, name, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, gsub, ssub, normalized, name ?? null, now, now);
      db.exec('COMMIT');
      return getUser(id);
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function getMembership(workspaceId, userId) {
    return db.prepare('SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .get(workspaceId, userId) || null;
  }

  function addMember(workspaceId, userId, role, now = nowIso()) {
    if (!MEMBER_ROLE_SET.has(role)) throw new HttpError(400, `Invalid member role: ${role}`);
    const existing = getMembership(workspaceId, userId);
    if (existing) return existing;
    db.prepare('INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)')
      .run(workspaceId, userId, role, now);
    return getMembership(workspaceId, userId);
  }

  function listUserWorkspaces(userId) {
    const rows = db.prepare(
      `SELECT wm.workspace_id, wm.role, wm.created_at AS member_created_at,
              w.id AS w_id, w.name AS w_name, w.slug AS w_slug,
              w.created_by AS w_created_by, w.created_at AS w_created_at
       FROM workspace_members wm
       JOIN workspaces w ON w.id = wm.workspace_id
       WHERE wm.user_id = ?
       ORDER BY w.name ASC, w.id ASC`
    ).all(userId);
    return rows.map((r) => ({
      workspace_id: r.workspace_id,
      role: r.role,
      created_at: r.member_created_at,
      workspace: {
        id: r.w_id,
        name: r.w_name,
        slug: r.w_slug,
        created_by: r.w_created_by,
        created_at: r.w_created_at,
      },
    }));
  }

  function createSession({ idHash, userId, csrfToken, createdAt, expiresAt }) {
    db.prepare(`INSERT INTO wf_sessions (id_hash, user_id, csrf_token, created_at, expires_at, revoked_at, last_seen_at)
                VALUES (?, ?, ?, ?, ?, NULL, NULL)`)
      .run(idHash, userId, csrfToken, createdAt, expiresAt);
    return getSession(idHash);
  }

  function getSession(idHash) {
    return db.prepare('SELECT * FROM wf_sessions WHERE id_hash = ?').get(idHash) || null;
  }

  function revokeSession(idHash, { now = nowIso() } = {}) {
    db.prepare('UPDATE wf_sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL').run(now, idHash);
    return getSession(idHash);
  }

  function touchSession(idHash, { now = nowIso() } = {}) {
    db.prepare('UPDATE wf_sessions SET last_seen_at = ? WHERE id_hash = ?').run(now, idHash);
  }

  function createOidcState({ stateHash, nonce, codeVerifier, redirectTo, bindingHash = null, createdAt, expiresAt }) {
    db.prepare(`INSERT INTO wf_oidc_states (state_hash, nonce, code_verifier, binding_hash, redirect_to, created_at, expires_at, used_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`)
      .run(stateHash, nonce, codeVerifier, bindingHash, redirectTo ?? '/', createdAt, expiresAt);
  }

  function consumeOidcState(stateHash, { now = nowIso() } = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT * FROM wf_oidc_states WHERE state_hash = ?').get(stateHash);
      if (!row || row.used_at || row.expires_at <= now) {
        db.exec('ROLLBACK');
        return null;
      }
      db.prepare('DELETE FROM wf_oidc_states WHERE state_hash = ?').run(stateHash);
      db.exec('COMMIT');
      return { ...row };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function pruneOidcStates({ now = nowIso() } = {}) {
    const res = db.prepare('DELETE FROM wf_oidc_states WHERE used_at IS NOT NULL OR expires_at <= ?').run(now);
    return { removed: Number(res.changes || 0) };
  }

  function publicOrgRow(row) {
    if (!row) return null;
    return {
      slug: row.slug,
      workspace_id: row.workspace_id,
      name: row.name,
      published: Boolean(row.published),
      published_by: row.published_by ?? null,
      published_at: row.published_at,
      updated_at: row.updated_at,
    };
  }

  function getPublication(workspaceId) {
    const row = db.prepare('SELECT * FROM public_orgs WHERE workspace_id = ? AND published = 1').get(workspaceId);
    return publicOrgRow(row);
  }

  function getPublicOrgBySlug(slug) {
    const row = db.prepare('SELECT * FROM public_orgs WHERE slug = ? AND published = 1').get(slug);
    return publicOrgRow(row);
  }

  function listPublicOrgs() {
    return db.prepare('SELECT * FROM public_orgs WHERE published = 1 ORDER BY name COLLATE NOCASE, slug').all()
      .map(publicOrgRow);
  }

  function publishPublicOrg({ slug: rawSlug, workspaceId, name, actor = null, now = nowIso() }) {
    const slug = validatePublicSlug(rawSlug);
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.prepare('SELECT * FROM public_orgs WHERE slug = ?').get(slug);
      if (existing && existing.workspace_id !== workspaceId) {
        throw new HttpError(409, `Public slug already taken: ${slug}`, undefined, 'slug_taken');
      }
      db.prepare('DELETE FROM public_orgs WHERE workspace_id = ?').run(workspaceId);
      db.prepare(`INSERT INTO public_orgs (slug, workspace_id, name, published, published_by, published_at, updated_at)
                  VALUES (?, ?, ?, 1, ?, ?, ?)`).run(slug, workspaceId, name, actor, now, now);
      db.exec('COMMIT');
      return getPublicOrgBySlug(slug);
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function unpublishPublicOrg(workspaceId) {
    db.prepare('DELETE FROM public_orgs WHERE workspace_id = ?').run(workspaceId);
    return { ok: true };
  }

  // --- Workspace API keys / audit (keyed MCP) --------------------------------

  function apiKeyRow(row) {
    if (!row) return null;
    return { ...row, scopes: parseJsonValue(row.scopes, ['workforce:read']) };
  }

  function createApiKey({
    id, workspaceId, keyHash, prefix, label, scopes = ['workforce:read'], createdBy = null, now = nowIso(),
  }) {
    db.prepare(
      `INSERT INTO workforce_api_keys (id, workspace_id, key_hash, prefix, label, scopes, created_by, created_at, last_used_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`
    ).run(id, workspaceId, keyHash, prefix, label, JSON.stringify(scopes), createdBy, now);
    return apiKeyRow(db.prepare('SELECT * FROM workforce_api_keys WHERE id = ?').get(id));
  }

  function findApiKeysByPrefix(prefix) {
    return db.prepare('SELECT * FROM workforce_api_keys WHERE prefix = ?').all(prefix).map(apiKeyRow);
  }

  function listApiKeys(workspaceId) {
    return db.prepare('SELECT * FROM workforce_api_keys WHERE workspace_id = ? ORDER BY created_at DESC').all(workspaceId).map(apiKeyRow);
  }

  function revokeApiKey(workspaceId, keyId, { now = nowIso() } = {}) {
    const row = db.prepare('SELECT * FROM workforce_api_keys WHERE id = ? AND workspace_id = ?').get(keyId, workspaceId);
    if (!row) throw new HttpError(404, 'API key not found');
    if (!row.revoked_at) {
      db.prepare('UPDATE workforce_api_keys SET revoked_at = ? WHERE id = ? AND workspace_id = ?').run(now, keyId, workspaceId);
    }
    return apiKeyRow(db.prepare('SELECT * FROM workforce_api_keys WHERE id = ? AND workspace_id = ?').get(keyId, workspaceId));
  }

  function touchApiKey(keyId, { now = nowIso() } = {}) {
    db.prepare('UPDATE workforce_api_keys SET last_used_at = ? WHERE id = ?').run(now, keyId);
    return apiKeyRow(db.prepare('SELECT * FROM workforce_api_keys WHERE id = ?').get(keyId));
  }

  // Keys M0.2: unified workspace_keys read path (Spaces is the only writer).
  function workspaceKeyRow(row) {
    if (!row) return null;
    let scopes = [];
    if (Array.isArray(row.scopes)) {
      scopes = row.scopes.filter((s) => typeof s === 'string');
    } else if (typeof row.scopes === 'string') {
      try {
        const parsed = JSON.parse(row.scopes);
        scopes = Array.isArray(parsed) ? parsed.filter((s) => typeof s === 'string') : [];
      } catch {
        scopes = [];
      }
    }
    return { ...row, scopes };
  }

  function findWorkspaceKeysByPrefix(prefix) {
    return db.prepare('SELECT * FROM workspace_keys WHERE prefix = ?').all(prefix).map(workspaceKeyRow);
  }

  function touchWorkspaceKey(keyId, { now = nowIso() } = {}) {
    db.prepare('UPDATE workspace_keys SET last_used_at = ? WHERE id = ?').run(now, keyId);
    return workspaceKeyRow(db.prepare('SELECT * FROM workspace_keys WHERE id = ?').get(keyId)) || null;
  }

  function createAuditEvent({
    id, workspaceId, actor = null, action, target = null, tool = null, outcome = null,
    ip = null, requestId = null, argsDigest = null, clientId = null, clientName = null,
    metadata = null, now = nowIso(),
  }) {
    db.prepare(
      `INSERT INTO audit (id, workspace_id, actor, action, target, tool, outcome, ip, request_id, args_digest, client_id, client_name, metadata, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id, workspaceId, actor, action, target, tool, outcome, ip, requestId, argsDigest,
      clientId, clientName, metadata === null ? null : JSON.stringify(metadata), now,
    );
    return {
      id, workspace_id: workspaceId, actor, action, target, tool, outcome,
      ip, request_id: requestId, args_digest: argsDigest,
      client_id: clientId, client_name: clientName, metadata, created_at: now,
    };
  }

  function listAuditEvents(workspaceId, { limit = 100 } = {}) {
    const rows = db.prepare(
      'SELECT * FROM audit WHERE workspace_id = ? ORDER BY created_at DESC, id DESC LIMIT ?'
    ).all(workspaceId, limit);
    return rows.map((row) => ({
      ...row,
      metadata: row.metadata ? parseJsonValue(row.metadata, null) : null,
    }));
  }

  // --- OAuth clients / codes / tokens (authenticated MCP) ---------------------

  function saveOauthClient({ clientId, data, expiresAt, now = nowIso() }) {
    db.prepare(
      `INSERT INTO workforce_oauth_clients (client_id, data, created_at, expires_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(client_id) DO UPDATE SET data = excluded.data, expires_at = excluded.expires_at`
    ).run(clientId, JSON.stringify(data), now, expiresAt);
    return { client_id: clientId, ...data };
  }

  function getOauthClient(clientId, { now = nowIso() } = {}) {
    const row = db.prepare('SELECT * FROM workforce_oauth_clients WHERE client_id = ?').get(clientId);
    if (!row || row.expires_at <= now) return null;
    return { client_id: row.client_id, ...parseJsonValue(row.data, {}) };
  }

  function saveOauthCode({ codeHash, data, expiresAt, now = nowIso() }) {
    db.prepare(
      `INSERT INTO workforce_oauth_codes (code_hash, data, created_at, expires_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(code_hash) DO UPDATE SET data = excluded.data, expires_at = excluded.expires_at`
    ).run(codeHash, JSON.stringify(data), now, expiresAt);
  }

  function getOauthCode(codeHash, { now = nowIso() } = {}) {
    const row = db.prepare('SELECT * FROM workforce_oauth_codes WHERE code_hash = ?').get(codeHash);
    if (!row || row.expires_at <= now) return null;
    return parseJsonValue(row.data, null);
  }

  function deleteOauthCode(codeHash) {
    db.prepare('DELETE FROM workforce_oauth_codes WHERE code_hash = ?').run(codeHash);
  }

  function saveOauthToken({ tokenHash, data, expiresAt, now = nowIso() }) {
    db.prepare(
      `INSERT INTO workforce_oauth_tokens (token_hash, data, created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(token_hash) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at, expires_at = excluded.expires_at`
    ).run(tokenHash, JSON.stringify(data), now, now, expiresAt);
  }

  function getOauthToken(tokenHash, { now = nowIso() } = {}) {
    const row = db.prepare('SELECT * FROM workforce_oauth_tokens WHERE token_hash = ?').get(tokenHash);
    if (!row || row.expires_at <= now) return null;
    return parseJsonValue(row.data, null);
  }

  function deleteOauthToken(tokenHash) {
    db.prepare('DELETE FROM workforce_oauth_tokens WHERE token_hash = ?').run(tokenHash);
  }

  // Atomically consume a one-time authorization code. Only the caller that
  // deletes the row gets the payload; concurrent replays get null.
  function consumeOauthCode(codeHash, { now = nowIso() } = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT * FROM workforce_oauth_codes WHERE code_hash = ?').get(codeHash);
      if (!row || row.expires_at <= now) {
        db.exec('COMMIT');
        return null;
      }
      db.prepare('DELETE FROM workforce_oauth_codes WHERE code_hash = ?').run(codeHash);
      db.exec('COMMIT');
      return parseJsonValue(row.data, null);
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  // Atomically consume a refresh token. The row is replaced with a tombstone
  // (same expiry) so a later replay can be detected and revoke the session
  // family. Returns { status: 'ok'|'reused'|'missing', data }.
  function consumeOauthRefreshToken(tokenHash, { now = nowIso() } = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT * FROM workforce_oauth_tokens WHERE token_hash = ?').get(tokenHash);
      if (!row || row.expires_at <= now) {
        db.exec('COMMIT');
        return { status: 'missing', data: null };
      }
      const data = parseJsonValue(row.data, null);
      if (data && data.kind === 'refresh') {
        const tombstone = {
          kind: 'consumed_refresh',
          client_id: data.client_id ?? null,
          session_id: data.session_id ?? null,
          consumed_at: now,
        };
        db.prepare('UPDATE workforce_oauth_tokens SET data = ?, updated_at = ? WHERE token_hash = ?')
          .run(JSON.stringify(tombstone), now, tokenHash);
        db.exec('COMMIT');
        return { status: 'ok', data };
      }
      db.exec('COMMIT');
      if (data && data.kind === 'consumed_refresh') return { status: 'reused', data };
      return { status: 'missing', data: null };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  // Revoke every token in a session family (access, refresh and tombstones).
  function deleteOauthTokensBySession(sessionId) {
    if (!sessionId) return 0;
    let removed = 0;
    const rows = db.prepare('SELECT token_hash, data FROM workforce_oauth_tokens').all();
    const del = db.prepare('DELETE FROM workforce_oauth_tokens WHERE token_hash = ?');
    for (const row of rows) {
      const data = parseJsonValue(row.data, null);
      if (data && data.session_id === sessionId) {
        del.run(row.token_hash);
        removed += 1;
      }
    }
    return removed;
  }

  // --- Shared fixed-window rate limits ---------------------------------------

  function hitRateLimit({ key, windowMs, max, now = nowIso() }) {
    const nowMs = Date.parse(now);
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT * FROM workforce_rate_limits WHERE key = ?').get(key);
      let windowStart = row ? Number(row.window_start) : nowMs;
      let count = row ? Number(row.count || 0) : 0;
      if (!row || nowMs - windowStart >= windowMs) {
        windowStart = nowMs;
        count = 0;
      }
      if (count >= max) {
        db.exec('COMMIT');
        return { allowed: false, retryAfter: Math.max(1, Math.ceil((windowStart + windowMs - nowMs) / 1000)), count };
      }
      if (!row || count === 0) {
        db.prepare(
          `INSERT INTO workforce_rate_limits (key, window_start, count) VALUES (?, ?, 1)
           ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start, count = excluded.count`
        ).run(key, windowStart);
      } else {
        db.prepare('UPDATE workforce_rate_limits SET count = ? WHERE key = ?').run(count + 1, key);
      }
      db.exec('COMMIT');
      return { allowed: true, retryAfter: 0, count: count + 1 };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function peekRateLimit({ key, windowMs, max, now = nowIso() }) {
    const nowMs = Date.parse(now);
    const row = db.prepare('SELECT * FROM workforce_rate_limits WHERE key = ?').get(key);
    if (!row) return { allowed: true, retryAfter: 0, count: 0 };
    const windowStart = Number(row.window_start);
    if (nowMs - windowStart >= windowMs) return { allowed: true, retryAfter: 0, count: 0 };
    const count = Number(row.count || 0);
    if (count >= max) {
      return { allowed: false, retryAfter: Math.max(1, Math.ceil((windowStart + windowMs - nowMs) / 1000)), count };
    }
    return { allowed: true, retryAfter: 0, count };
  }

  function pruneRateLimits({ now = nowIso(), olderThanMs = 10 * 60 * 1000 } = {}) {
    const cutoff = Date.parse(now) - olderThanMs;
    if (!Number.isFinite(cutoff)) return 0;
    const res = db.prepare('DELETE FROM workforce_rate_limits WHERE window_start < ?').run(cutoff);
    return Number(res.changes || 0);
  }

  // --- M0.6: workspace purge (Spaces service call) -------------------------

  function tableExists(name) {
    return Boolean(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  }

  function columnsOf(table) {
    return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  }

  const PURGE_TABLES = [
    ['org', 'org'],
    ['team', 'teams'],
    ['position', 'positions'],
    ['employee', 'employees'],
    ['reporting_edge', 'reporting_edges'],
    ['contract', 'contracts'],
    ['employee_event', 'employee_events'],
    ['sync_change', 'sync_changes'],
    ['summary', 'summary'],
    ['public_orgs', 'public_orgs'],
    ['workforce_api_keys', 'api_keys'],
    ['workforce_webhooks', 'webhooks'],
    ['workforce_webhook_deliveries', 'webhook_deliveries'],
    ['workforce_usage', 'usage'],
    ['workforce_sync_reports', 'sync_reports'],
    ['workforce_sync_state', 'sync'],
    ['workforce_transfers', 'transfers'],
    ['workforce_move_lock', 'move_lock'],
    ['audit', 'audit'],
  ];

  function purgeWorkspace(workspaceId, {
    purgeId, actor = null, actorEmail = null, requestId = null, now: at = now(), dryRun = false,
  } = {}) {
    if (!purgeId) throw new HttpError(400, 'purge_id is required', undefined, 'invalid_request');
    const existingAudit = db.prepare('SELECT * FROM workforce_purge_audit WHERE purge_id = ?').get(purgeId);
    if (existingAudit && existingAudit.workspace_id !== workspaceId) {
      // SEC-01: purge ids are scoped to one workspace.
      throw new HttpError(
        409,
        'purge_id is already used for another workspace',
        { purge_id: purgeId, workspace_id: workspaceId },
        'purge_id_conflict',
      );
    }
    if (existingAudit) {
      // Re-query to confirm zero rows remain before reporting already_gone.
      let stillRemaining = 0;
      for (const [table] of PURGE_TABLES) {
        if (!tableExists(table)) continue;
        const cols = columnsOf(table);
        if (!cols.includes('workspace_id')) continue;
        stillRemaining += db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(workspaceId).n;
      }
      if (stillRemaining === 0) {
      return {
        ok: true,
        workspace_id: workspaceId,
        purge_id: purgeId,
        already_gone: true,
        remaining: 0,
        deleted: zeroCounts(),
        shared_agents_unlisted: 0,
        audit: {
          id: existingAudit.purge_id,
          workspace_id: existingAudit.workspace_id,
          actor: existingAudit.actor,
          actor_email: existingAudit.actor_email,
          created_at: existingAudit.created_at,
        },
      };
      }
    }

    const counts = zeroCounts();
    const rows = {};
    for (const [table, key] of PURGE_TABLES) {
      if (!tableExists(table)) { counts[key] = 0; continue; }
      const cols = columnsOf(table);
      if (!cols.includes('workspace_id')) { counts[key] = 0; continue; }
      const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(workspaceId);
      rows[key] = row.n;
      counts[key] = row.n;
    }

    const memberIds = tableExists('workspace_members')
      ? db.prepare('SELECT user_id FROM workspace_members WHERE workspace_id = ?').all(workspaceId).map((r) => r.user_id)
      : [];
    let oauthTokens = 0;
    if (tableExists('workforce_oauth_tokens') && memberIds.length) {
      const sessionIds = new Set();
      if (tableExists('wf_sessions')) {
        for (const uid of memberIds) {
          for (const row of db.prepare('SELECT id_hash FROM wf_sessions WHERE user_id = ?').all(uid)) {
            sessionIds.add(row.id_hash);
          }
        }
      }
      const tokens = db.prepare('SELECT token_hash, data FROM workforce_oauth_tokens').all();
      for (const token of tokens) {
        const data = parseJsonValue(token.data, null);
        if (data && sessionIds.has(data.session_id)) oauthTokens += 1;
      }
    }
    counts.oauth_tokens = oauthTokens;

    let sharedAgents = 0;
    if (tableExists('shared_agents')) {
      const cols = columnsOf('shared_agents');
      if (cols.includes('owner_workspace_id')) {
        const row = db.prepare('SELECT COUNT(*) AS n FROM shared_agents WHERE owner_workspace_id = ?').get(workspaceId);
        sharedAgents = row.n;
        counts.shared_agents_unlisted = sharedAgents;
      }
    }
    const remaining = Object.entries(counts)
      .filter(([key]) => key !== 'shared_agents_unlisted')
      .reduce((sum, [, value]) => sum + Number(value || 0), 0);
    const alreadyGone = remaining === 0;

    if (dryRun) {
      return {
        ok: true,
        workspace_id: workspaceId,
        purge_id: purgeId,
        already_gone: alreadyGone,
        remaining: alreadyGone ? 0 : 1,
        deleted: counts,
        shared_agents_unlisted: sharedAgents,
        audit: null,
        dry_run: true,
      };
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      // SEC-02: revoke/delete workspace API keys first.
      if (tableExists('workforce_api_keys')) {
        db.prepare('DELETE FROM workforce_api_keys WHERE workspace_id = ?').run(workspaceId);
      }
      for (const [table] of PURGE_TABLES) {
        if (!tableExists(table)) continue;
        const cols = columnsOf(table);
        if (!cols.includes('workspace_id')) continue;
        db.prepare(`DELETE FROM ${table} WHERE workspace_id = ?`).run(workspaceId);
      }
      if (tableExists('workforce_oauth_tokens') && memberIds.length) {
        const sessionIds = new Set();
        if (tableExists('wf_sessions')) {
          for (const uid of memberIds) {
            for (const row of db.prepare('SELECT id_hash FROM wf_sessions WHERE user_id = ?').all(uid)) {
              sessionIds.add(row.id_hash);
            }
          }
        }
        for (const token of db.prepare('SELECT token_hash, data FROM workforce_oauth_tokens').all()) {
          const data = parseJsonValue(token.data, null);
          if (data && sessionIds.has(data.session_id)) {
            db.prepare('DELETE FROM workforce_oauth_tokens WHERE token_hash = ?').run(token.token_hash);
          }
        }
      }
      if (tableExists('shared_agents')) {
        const cols = columnsOf('shared_agents');
        if (cols.includes('owner_workspace_id')) {
          if (!cols.includes('listed')) db.exec('ALTER TABLE shared_agents ADD COLUMN listed INTEGER DEFAULT 1');
          if (!cols.includes('unlisted_at')) db.exec('ALTER TABLE shared_agents ADD COLUMN unlisted_at TEXT');
          if (!cols.includes('unlisted_by_purge_id')) db.exec('ALTER TABLE shared_agents ADD COLUMN unlisted_by_purge_id TEXT');
          db.prepare(
            'UPDATE shared_agents SET listed = 0, unlisted_at = ?, unlisted_by_purge_id = ? WHERE owner_workspace_id = ?'
          ).run(at, purgeId, workspaceId);
        }
      }
      db.prepare(
        `INSERT OR REPLACE INTO workforce_purge_audit (purge_id, workspace_id, actor, actor_email, request_id, already_gone, counts, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(purgeId, workspaceId, actor, actorEmail, requestId, alreadyGone ? 1 : 0, JSON.stringify(counts), at);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    // SEC-02: post-delete recount.
    let remainingAfter = 0;
    for (const [table] of PURGE_TABLES) {
      if (!tableExists(table)) continue;
      const cols = columnsOf(table);
      if (!cols.includes('workspace_id')) continue;
      remainingAfter += db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(workspaceId).n;
    }
    return {
      ok: true,
      workspace_id: workspaceId,
      purge_id: purgeId,
      already_gone: alreadyGone,
      remaining: remainingAfter,
      deleted: counts,
      shared_agents_unlisted: sharedAgents,
      audit: { id: purgeId, workspace_id: workspaceId, actor, actor_email: actorEmail, created_at: at },
    };
  }

  function zeroCounts() {
    return {
      org: 0, teams: 0, positions: 0, employees: 0, reporting_edges: 0, contracts: 0,
      employee_events: 0, sync_changes: 0, usage: 0, sync_reports: 0, summary: 0, sync: 0,
      move_lock: 0, transfers: 0, unique: 0, api_keys: 0, oauth_tokens: 0, public_orgs: 0,
      webhooks: 0, webhook_deliveries: 0, audit: 0, shared_agents_unlisted: 0,
    };
  }

  function listWorkspaceIds() {
    return db.prepare('SELECT id FROM workspaces ORDER BY id ASC').all().map((r) => r.id);
  }

  // --- Webhooks --------------------------------------------------------------

  function webhookRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      workspace_id: row.workspace_id,
      url: row.url,
      events: parseJsonValue(row.events, ['*']),
      description: row.description ?? null,
      active: Boolean(row.active),
      created_by: row.created_by ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  function createWebhook({ id, workspaceId, url, events = ['*'], description = null, active = true, createdBy = null, now = nowIso() }) {
    db.prepare(
      `INSERT INTO workforce_webhooks (id, workspace_id, url, events, description, active, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, workspaceId, url, JSON.stringify(events), description, active ? 1 : 0, createdBy, now, now);
    return webhookRow(db.prepare('SELECT * FROM workforce_webhooks WHERE id = ?').get(id));
  }

  function listWebhooks(workspaceId) {
    return db.prepare('SELECT * FROM workforce_webhooks WHERE workspace_id = ? ORDER BY created_at DESC, id DESC').all(workspaceId)
      .map(webhookRow);
  }

  function getWebhook(workspaceId, id) {
    return webhookRow(db.prepare('SELECT * FROM workforce_webhooks WHERE workspace_id = ? AND id = ?').get(workspaceId, id));
  }

  function deleteWebhook(workspaceId, id) {
    const res = db.prepare('DELETE FROM workforce_webhooks WHERE workspace_id = ? AND id = ?').run(workspaceId, id);
    return { deleted: Number(res.changes || 0) > 0, id };
  }

  function deliveryRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      workspace_id: row.workspace_id,
      webhook_id: row.webhook_id,
      event_id: row.event_id,
      event_type: row.event_type,
      payload: parseJsonValue(row.payload, {}),
      status: row.status,
      attempts: Number(row.attempts || 0),
      next_attempt_at: row.next_attempt_at ?? null,
      last_status: row.last_status ?? null,
      last_error: row.last_error ?? null,
      created_at: row.created_at,
      delivered_at: row.delivered_at ?? null,
    };
  }

  function createWebhookDelivery({
    id, workspaceId, webhookId, eventId, eventType, payload, status = 'pending',
    nextAttemptAt = null, now = nowIso(),
  }) {
    db.prepare(
      `INSERT INTO workforce_webhook_deliveries
       (id, workspace_id, webhook_id, event_id, event_type, payload, status, attempts, next_attempt_at, last_status, last_error, created_at, delivered_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, NULL, ?, NULL)`
    ).run(id, workspaceId, webhookId, eventId, eventType, JSON.stringify(payload), status, nextAttemptAt, now);
    return deliveryRow(db.prepare('SELECT * FROM workforce_webhook_deliveries WHERE id = ?').get(id));
  }

  function updateWebhookDelivery(id, patch = {}) {
    const current = deliveryRow(db.prepare('SELECT * FROM workforce_webhook_deliveries WHERE id = ?').get(id));
    if (!current) return null;
    const next = { ...current, ...patch };
    db.prepare(
      `UPDATE workforce_webhook_deliveries
       SET status = ?, attempts = ?, next_attempt_at = ?, last_status = ?, last_error = ?, delivered_at = ?
       WHERE id = ?`
    ).run(
      next.status,
      Number(next.attempts || 0),
      next.next_attempt_at ?? null,
      next.last_status ?? null,
      next.last_error ?? null,
      next.delivered_at ?? null,
      id,
    );
    return deliveryRow(db.prepare('SELECT * FROM workforce_webhook_deliveries WHERE id = ?').get(id));
  }

  function listDueWebhookDeliveries({ now = nowIso(), limit = 50, perWorkspaceLimit = 10 } = {}) {
    // Fair selection BEFORE the global limit: rank due rows per workspace and
    // only expose the first `perWorkspaceLimit` of each, then order by rank so
    // the global window is round-robin across tenants. One workspace with a
    // large backlog can no longer fill the window and starve other tenants.
    const perWorkspace = Math.max(1, Number(perWorkspaceLimit) || 1);
    return db.prepare(
      `SELECT * FROM (
         SELECT d.*, ROW_NUMBER() OVER (
           PARTITION BY d.workspace_id
           ORDER BY d.next_attempt_at ASC, d.created_at ASC, d.id ASC
         ) AS rn
         FROM workforce_webhook_deliveries d
         WHERE d.status IN ('pending', 'retry')
           AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= ?)
       )
       WHERE rn <= ?
       ORDER BY rn ASC, next_attempt_at ASC, created_at ASC, id ASC
       LIMIT ?`
    ).all(now, perWorkspace, limit).map(deliveryRow);
  }

  function listWebhookDeliveries(workspaceId, { webhookId = null, limit = 100 } = {}) {
    const rows = webhookId
      ? db.prepare('SELECT * FROM workforce_webhook_deliveries WHERE workspace_id = ? AND webhook_id = ? ORDER BY created_at DESC LIMIT ?').all(workspaceId, webhookId, limit)
      : db.prepare('SELECT * FROM workforce_webhook_deliveries WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?').all(workspaceId, limit);
    return rows.map(deliveryRow);
  }

  function countPendingWebhookDeliveries(workspaceId) {
    const row = db.prepare(
      `SELECT COUNT(*) AS c FROM workforce_webhook_deliveries
       WHERE workspace_id = ? AND status IN ('pending', 'retry')`
    ).get(workspaceId);
    return Number(row?.c || 0);
  }

  // --- Task link by agent_handle ---------------------------------------------

  function listTasksByOwner(workspaceId, agentHandle) {
    if (!agentHandle) return { tasks: [], action_items: [] };
    const tasksPath = process.env.TASKS_DB || '/data/tasks.sqlite';
    let taskDb = null;
    let closeAfter = false;
    try {
      if (tasksPath === DB_PATH) {
        taskDb = db;
      } else if (fs.existsSync(tasksPath)) {
        taskDb = new DatabaseSync(tasksPath);
        closeAfter = true;
      } else {
        return { tasks: [], action_items: [] };
      }
      const table = taskDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tasks'").get();
      if (!table) return { tasks: [], action_items: [] };
      const tasks = taskDb.prepare(
        `SELECT * FROM tasks WHERE workspace_id = ? AND owner_agent = ? ORDER BY updated_at DESC, id DESC LIMIT 200`
      ).all(workspaceId, agentHandle);
      const items = taskDb.prepare(
        `SELECT ai.* FROM action_items ai JOIN tasks t ON t.id = ai.task_id
         WHERE t.workspace_id = ? AND t.owner_agent = ? ORDER BY ai.created_at DESC, ai.id DESC LIMIT 200`
      ).all(workspaceId, agentHandle);
      return { tasks, action_items: items };
    } catch {
      return { tasks: [], action_items: [] };
    } finally {
      if (closeAfter) {
        try { taskDb.close(); } catch { /* ignore */ }
      }
    }
  }

  function forWorkspace(workspaceId = DEFAULT_WORKFORCE_WORKSPACE_ID) {
    return createWorkforceRepo(makeAdapter(workspaceId), { workspaceId });
  }

  // Raw org read used by crew copy: unlike forWorkspace().getOrg() this never creates
  // a default org in a workspace that has none.
  function readOrgDataSync(workspaceId) {
    const adapter = makeAdapter(workspaceId);
    return {
      org: adapter.getSingleton('org'),
      teams: adapter.list('teams'),
      positions: adapter.list('positions'),
      employees: adapter.list('employees'),
      reporting_edges: adapter.list('reporting_edges'),
      contracts: adapter.list('contracts'),
      employee_events: adapter.list('employee_events'),
      sync_changes: adapter.list('sync_changes'),
      summary: adapter.getSingleton('summary'),
    };
  }

  async function readOrgData(workspaceId) {
    return readOrgDataSync(workspaceId);
  }

  // Tasks, goals, action items and shared agents stay in the source workspace on a
  // move. Read them from the task service's SQLite file (TASKS_DB) when present;
  // missing files/tables are zero counts, never an error.
  function readMoveTaskStats(workspaceId, movedEmployees) {
    const empty = computeCrewMoveStayedStats({ movedEmployees });
    const tasksPath = process.env.TASKS_DB || '/data/tasks.sqlite';
    let taskDb = null;
    let closeAfter = false;
    try {
      if (tasksPath === DB_PATH) {
        taskDb = db;
      } else if (fs.existsSync(tasksPath)) {
        taskDb = new DatabaseSync(tasksPath);
        closeAfter = true;
      } else {
        return empty;
      }
      const tableExists = (name) => Boolean(
        taskDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
      );
      const columnsOf = (table) => taskDb.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
      const tasks = tableExists('tasks')
        ? taskDb.prepare('SELECT * FROM tasks WHERE workspace_id = ?').all(workspaceId)
        : [];
      const goals = tableExists('goals')
        ? taskDb.prepare('SELECT * FROM goals WHERE workspace_id = ?').all(workspaceId)
        : [];
      let actionItems = [];
      if (tableExists('action_items')) {
        const cols = columnsOf('action_items');
        if (cols.includes('workspace_id')) {
          actionItems = taskDb.prepare('SELECT * FROM action_items WHERE workspace_id = ?').all(workspaceId);
        } else {
          actionItems = taskDb.prepare(
            `SELECT ai.* FROM action_items ai JOIN tasks t ON t.id = ai.task_id
             WHERE t.workspace_id = ?`
          ).all(workspaceId);
        }
      }
      let sharedAgents = null;
      if (tableExists('shared_agents')) {
        const cols = columnsOf('shared_agents');
        if (cols.includes('owner_workspace_id')) {
          sharedAgents = taskDb.prepare(
            'SELECT * FROM shared_agents WHERE owner_workspace_id = ?'
          ).all(workspaceId);
        }
      }
      return computeCrewMoveStayedStats({
        tasks,
        goals,
        actionItems,
        sharedAgents,
        movedEmployees,
      });
    } catch {
      return empty;
    } finally {
      if (closeAfter) {
        try { taskDb.close(); } catch { /* ignore */ }
      }
    }
  }

  function previewCrewMove({
    fromWorkspaceId,
    toWorkspaceId,
    actor = null,
    now: at = nowIso(),
  }) {
    const target = readOrgDataSync(toWorkspaceId);
    if (hasOrgData(target)) {
      throw new HttpError(409, 'Target workspace already has a Workforce org', undefined, 'target_has_org');
    }
    const source = readOrgDataSync(fromWorkspaceId);
    if (!source.org) {
      throw new HttpError(404, 'Source workspace has no Workforce org', undefined, 'source_no_org');
    }
    const plan = planCrewMove({
      source,
      fromWorkspaceId,
      toWorkspaceId,
      actor,
      now: at,
    });
    const stats = readMoveTaskStats(fromWorkspaceId, plan.employees);
    return { plan, ...stats };
  }

  // Crew move in one SQLite transaction: read source, verify target empty and source
  // quiesced, import into B with the same ids, verify, delete A's Workforce docs,
  // write both audit rows and the idempotency record. Any error rolls everything back
  // so A is left intact. A move lock on A is held around the transaction (SEC-01)
  // and the actor's membership/role and archived flags are re-read inside it.
  async function moveCrewAtomic({
    fromWorkspaceId,
    toWorkspaceId,
    actor = null,
    actorUserId = null,
    actorEmail = null,
    idempotencyKeyHash,
    digest,
    ip = null,
    requestId = null,
    now: at = nowIso(),
  }) {
    const lock = acquireMoveLock({
      workspaceId: fromWorkspaceId,
      actor: actorEmail || actorUserId || actor,
      now: at,
    });
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        const fromWs = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(fromWorkspaceId);
        const toWs = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(toWorkspaceId);
        if (!fromWs || !toWs) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
        if (fromWs.archived_at || toWs.archived_at) {
          throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
        }
        if (actorUserId) {
          const fromMember = db.prepare(
            'SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?'
          ).get(fromWorkspaceId, actorUserId);
          const toMember = db.prepare(
            'SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?'
          ).get(toWorkspaceId, actorUserId);
          if (!fromMember || !toMember) throw new HttpError(404, 'Not found', undefined, 'not_found');
          const isAdmin = (m) => ['owner', 'admin'].includes(String(m.role || '').toLowerCase());
          if (!isAdmin(fromMember) || !isAdmin(toMember)) {
            throw new HttpError(403, 'Caller must be owner or admin in both workspaces', undefined, 'forbidden');
          }
        }
        const existing = db.prepare(
          'SELECT * FROM workforce_transfers WHERE workspace_id = ? AND key_hash = ?'
        ).get(toWorkspaceId, idempotencyKeyHash);
        if (existing) {
          if (existing.digest !== digest) {
            throw new HttpError(409, 'Idempotency key was used with a different request', undefined, 'idempotency_conflict');
          }
          const stored = parseJsonValue(existing.result, {});
          db.exec('COMMIT');
          return { ...stored, replayed: true };
        }

        const target = readOrgDataSync(toWorkspaceId);
        if (hasOrgData(target)) {
          throw new HttpError(409, 'Target workspace already has a Workforce org', undefined, 'target_has_org');
        }
        const source = readOrgDataSync(fromWorkspaceId);
        if (!source.org) {
          throw new HttpError(404, 'Source workspace has no Workforce org', undefined, 'source_no_org');
        }
        const plan = planCrewMove({
          source,
          fromWorkspaceId,
          toWorkspaceId,
          actor,
          now: at,
        });
        assertCrewMoveQuiesced(plan.blockers);
        const stats = readMoveTaskStats(fromWorkspaceId, plan.employees);

        const adapter = makeAdapter(toWorkspaceId);
        adapter.setSingleton('org', plan.org);
        for (const row of plan.teams) adapter.put('teams', row.id, row);
        for (const row of plan.positions) adapter.put('positions', row.id, row);
        for (const row of plan.employees) adapter.put('employees', row.id, row);
        for (const row of plan.reporting_edges) adapter.put('reporting_edges', row.id, row);
        for (const row of plan.contracts) adapter.put('contracts', row.id, row);
        for (const row of plan.employee_events) adapter.put('employee_events', row.id, row);
        for (const row of plan.sync_changes) adapter.put('sync_changes', row.id, row);
        adapter.setSingleton('summary', plan.summary);

        // Failure injection point for tests: after import, before deleting A.
        const hookResult = runCrewMoveTestHook('after_import', {
          fromWorkspaceId,
          toWorkspaceId,
          counts: plan.counts,
        });
        if (hookResult && typeof hookResult.then === 'function') await hookResult;

        // Delete A's Workforce docs only after the import is verified (planCrewMove
        // verified ids/handles) and present in B.
        for (const table of [
          'org', 'team', 'position', 'employee', 'reporting_edge', 'contract',
          'employee_event', 'sync_change', 'summary',
        ]) {
          db.prepare(`DELETE FROM ${table} WHERE workspace_id = ?`).run(fromWorkspaceId);
        }

        const transferId = newId('xfer');
        const auditSourceId = newId('aud');
        const auditTargetId = newId('aud');
        const metadata = {
          transfer_id: transferId,
          from_workspace_id: fromWorkspaceId,
          to_workspace_id: toWorkspaceId,
          mode: 'move',
          counts: plan.counts,
          stayed: stats.stayed,
          dangling_task_refs: stats.dangling_task_refs,
          idempotency_key_hash: idempotencyKeyHash,
        };
        const auditActor = actorEmail || actorUserId || actor || null;
        db.prepare(
          `INSERT INTO audit (id, workspace_id, actor, action, target, tool, outcome, ip, request_id, args_digest, client_id, client_name, metadata, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          auditSourceId, fromWorkspaceId, auditActor, 'crew.move', toWorkspaceId, 'spaces', 'ok',
          ip, requestId, digest, null, null, JSON.stringify(metadata), at,
        );
        db.prepare(
          `INSERT INTO audit (id, workspace_id, actor, action, target, tool, outcome, ip, request_id, args_digest, client_id, client_name, metadata, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          auditTargetId, toWorkspaceId, auditActor, 'crew.move', fromWorkspaceId, 'spaces', 'ok',
          ip, requestId, digest, null, null, JSON.stringify(metadata), at,
        );

        const result = {
          ok: true,
          dry_run: false,
          mode: 'move',
          transfer_id: transferId,
          replayed: false,
          from_workspace_id: fromWorkspaceId,
          to_workspace_id: toWorkspaceId,
          name: plan.org.name,
          org: orgOut(plan.org),
          counts: plan.counts,
          employees: { total: plan.employees.length, moved: plan.employees.length },
          summary: { version: plan.summary.version, counts: plan.summary.counts },
          stayed: stats.stayed,
          dangling_task_refs: stats.dangling_task_refs,
          audit: {
            source: { id: auditSourceId, workspace_id: fromWorkspaceId },
            target: { id: auditTargetId, workspace_id: toWorkspaceId },
          },
          idempotency_key_hash: idempotencyKeyHash,
        };
        db.prepare(
          `INSERT INTO workforce_transfers (workspace_id, key_hash, digest, result, actor, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).run(
          toWorkspaceId, idempotencyKeyHash, digest, JSON.stringify(result),
          auditActor, at,
        );
        db.exec('COMMIT');
        return result;
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw err;
      }
    } finally {
      try {
        releaseMoveLock({ workspaceId: fromWorkspaceId, lockId: lock.lock_id, now: at });
      } catch (err) {
        console.error('[workforce] failed to release crew move lock:', err && err.message ? err.message : String(err));
      }
    }
  }

  // Best-effort crew.move outcome=error rows in both workspaces after a rolled-back
  // move transaction (SEC-02). Never throws: the caller rethrows the original error.
  function recordCrewMoveFailure({
    fromWorkspaceId,
    toWorkspaceId,
    actor = null,
    actorUserId = null,
    actorEmail = null,
    errorCode = null,
    errorStatus = null,
    blockers = null,
    counts = null,
    digest = null,
    ip = null,
    requestId = null,
    now: at = nowIso(),
  }) {
    const auditActor = actorEmail || actorUserId || actor || null;
    const metadata = {
      mode: 'move',
      error_code: errorCode || 'move_failed',
      error_status: errorStatus ?? null,
      blocker_count: Array.isArray(blockers) ? blockers.length : null,
      counts: counts || null,
      from_workspace_id: fromWorkspaceId,
      to_workspace_id: toWorkspaceId,
    };
    const written = [];
    for (const [workspaceId, target] of [[fromWorkspaceId, toWorkspaceId], [toWorkspaceId, fromWorkspaceId]]) {
      try {
        const id = newId('aud');
        const row = buildCrewMoveFailureAuditRow({
          id,
          workspaceId,
          actor: auditActor,
          target,
          digest,
          metadata,
          ip,
          requestId,
          now: at,
        });
        db.prepare(
          `INSERT INTO audit (id, workspace_id, actor, action, target, tool, outcome, ip, request_id, args_digest, client_id, client_name, metadata, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          row.id, row.workspace_id, row.actor, row.action, row.target, row.tool, row.outcome,
          row.ip, row.request_id, row.args_digest, row.client_id, row.client_name,
          JSON.stringify(row.metadata), row.created_at,
        );
        written.push({ id, workspace_id: workspaceId });
      } catch (err) {
        console.error(
          '[workforce] failed to write crew.move failure audit:',
          err && err.message ? err.message : String(err),
        );
      }
    }
    return { written };
  }

  // Crew copy in one SQLite transaction. The whole source read, target emptiness check,
  // new-id write set, summary rebuild, both audit rows and the idempotency record commit
  // together or roll back together.
  function copyCrewAtomic({
    fromWorkspaceId,
    toWorkspaceId,
    name = null,
    actor = null,
    actorUserId = null,
    actorEmail = null,
    idempotencyKeyHash,
    digest,
    ip = null,
    requestId = null,
    skipSourceAudit = false,
    now: at = nowIso(),
  }) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.prepare(
        'SELECT * FROM workforce_transfers WHERE workspace_id = ? AND key_hash = ?'
      ).get(toWorkspaceId, idempotencyKeyHash);
      if (existing) {
        if (existing.digest !== digest) {
          throw new HttpError(409, 'Idempotency key was used with a different request', undefined, 'idempotency_conflict');
        }
        const stored = parseJsonValue(existing.result, {});
        db.exec('COMMIT');
        return { ...stored, replayed: true };
      }

      const target = readOrgDataSync(toWorkspaceId);
      if (hasOrgData(target)) {
        throw new HttpError(409, 'Target workspace already has a Workforce org', undefined, 'target_has_org');
      }
      const source = readOrgDataSync(fromWorkspaceId);
      if (!source.org) {
        throw new HttpError(404, 'Source workspace has no Workforce org', undefined, 'source_no_org');
      }

      const plan = planCrewCopy({
        source,
        fromWorkspaceId,
        toWorkspaceId,
        name,
        actor,
        now: at,
      });
      const summary = buildCrewCopySummary({ workspaceId: toWorkspaceId, plan, now: at });
      const adapter = makeAdapter(toWorkspaceId);
      adapter.setSingleton('org', plan.org);
      for (const row of plan.teams) adapter.put('teams', row.id, row);
      for (const row of plan.positions) adapter.put('positions', row.id, row);
      for (const row of plan.employees) adapter.put('employees', row.id, row);
      for (const row of plan.reporting_edges) adapter.put('reporting_edges', row.id, row);
      adapter.setSingleton('summary', summary);

      const transferId = newId('xfer');
      const auditSourceId = skipSourceAudit ? null : newId('aud');
      const auditTargetId = newId('aud');
      const metadata = {
        transfer_id: transferId,
        from_workspace_id: fromWorkspaceId,
        to_workspace_id: toWorkspaceId,
        mode: 'copy',
        counts: plan.counts,
        idempotency_key_hash: idempotencyKeyHash,
      };
      const auditActor = actorEmail || actorUserId || actor || null;
      if (!skipSourceAudit) {
        createAuditEvent({
          id: auditSourceId,
          workspaceId: fromWorkspaceId,
          actor: auditActor,
          action: 'crew.copy',
          target: toWorkspaceId,
          tool: 'spaces',
          outcome: 'ok',
          ip,
          requestId,
          argsDigest: digest,
          metadata,
          now: at,
        });
      }
      createAuditEvent({
        id: auditTargetId,
        workspaceId: toWorkspaceId,
        actor: auditActor,
        action: 'crew.copy',
        target: fromWorkspaceId,
        tool: 'spaces',
        outcome: 'ok',
        ip,
        requestId,
        argsDigest: digest,
        metadata,
        now: at,
      });

      const result = {
        ok: true,
        dry_run: false,
        mode: 'copy',
        transfer_id: transferId,
        replayed: false,
        from_workspace_id: fromWorkspaceId,
        to_workspace_id: toWorkspaceId,
        name: plan.org.name,
        org: orgOut(plan.org),
        counts: plan.counts,
        employees: { total: plan.employees.length, draft: plan.employees.length },
        summary: { version: summary.version, counts: summary.counts },
        audit: {
          source: auditSourceId ? { id: auditSourceId, workspace_id: fromWorkspaceId } : null,
          target: { id: auditTargetId, workspace_id: toWorkspaceId },
        },
        idempotency_key_hash: idempotencyKeyHash,
      };
      db.prepare(
        `INSERT INTO workforce_transfers (workspace_id, key_hash, digest, result, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(
        toWorkspaceId, idempotencyKeyHash, digest, JSON.stringify(result),
        auditActor, at,
      );
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  return {
    kind: 'sqlite',
    db,
    init,
    close: () => db.close(),
    resolveWorkspace,
    ensureDefaultWorkspace,
    createWorkspace,
    getUser,
    getUserByGoogleSub,
    getUserBySsoSub,
    getUserByEmail,
    upsertUser,
    getMembership,
    addMember,
    listUserWorkspaces,
    createSession,
    getSession,
    revokeSession,
    touchSession,
    createOidcState,
    consumeOidcState,
    pruneOidcStates,
    getPublication,
    getPublicOrgBySlug,
    listPublicOrgs,
    publishPublicOrg,
    unpublishPublicOrg,
    createApiKey,
    findApiKeysByPrefix,
    listApiKeys,
    revokeApiKey,
    touchApiKey,
    findWorkspaceKeysByPrefix,
    touchWorkspaceKey,
    createAuditEvent,
    listAuditEvents,
    saveOauthClient,
    getOauthClient,
    saveOauthCode,
    getOauthCode,
    deleteOauthCode,
    consumeOauthCode,
    saveOauthToken,
    getOauthToken,
    deleteOauthToken,
    consumeOauthRefreshToken,
    deleteOauthTokensBySession,
    hitRateLimit,
    peekRateLimit,
    pruneRateLimits,
    listWorkspaceIds,
    purgeWorkspace,
    createWebhook,
    listWebhooks,
    getWebhook,
    deleteWebhook,
    createWebhookDelivery,
    updateWebhookDelivery,
    listDueWebhookDeliveries,
    listWebhookDeliveries,
    countPendingWebhookDeliveries,
    listTasksByOwner,
    forWorkspace,
    readOrgData,
    previewCrewMove,
    moveCrewAtomic,
    copyCrewAtomic,
    recordCrewMoveFailure,
    acquireMoveLock,
    releaseMoveLock,
    getMoveLock,
  };
}
