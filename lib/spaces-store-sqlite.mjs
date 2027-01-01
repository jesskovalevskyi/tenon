// SQLite storage for Tenon Spaces M0.1 (standalone / tests). Mirrors the Firestore
// shared tree: workspaces, slugs, workspace_members, users.workspace_ids and
// workspaces/{wid}/audit rows, plus Spaces-only spaces_sessions/spaces_oidc_states.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HttpError, inviteIsExpired, nowIso, sha256Hex } from './core.mjs';
import {
  assertWorkspaceRenameAllowed,
  assertMemberRemovalAllowed,
  assertRoleChangeAllowed,
  inviteExpiryFor,
  normalizeInviteCreate,
  normalizeMembershipRole,
  normalizeWorkspaceCreate,
  normalizeWorkspaceRename,
  SPACES_ROLE_SET,
  userIdForGoogleSub,
  workspaceOut,
} from './spaces-core.mjs';

function parseJson(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function metadataOut(row) {
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    actor: row.actor,
    action: row.action,
    target: row.target,
    outcome: row.outcome,
    ip: row.ip,
    request_id: row.request_id,
    metadata: parseJson(row.metadata, null),
    created_at: row.created_at,
  };
}

function workspaceKeyFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    key_hash: row.key_hash,
    prefix: row.prefix,
    label: row.label,
    scopes: parseJson(row.scopes, []),
    created_by: row.created_by ?? null,
    created_at: row.created_at,
    last_used_at: row.last_used_at ?? null,
    revoked_at: row.revoked_at ?? null,
    rotated_from: row.rotated_from ?? null,
  };
}

function workspaceFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    created_by: row.created_by,
    created_at: row.created_at,
    archived_at: row.archived_at ?? null,
    purging_at: row.purging_at ?? null,
    purging_by: row.purging_by ?? null,
    purge_id: row.purge_id ?? null,
  };
}

export function createSqliteSpacesStore({ dbPath, now = nowIso } = {}) {
  const DB_PATH = dbPath || process.env.SPACES_DB || '/data/spaces.sqlite';
  const inMemory = DB_PATH === ':memory:';
  if (!inMemory) fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');

  function workspaceOwnerRows(workspaceId) {
    return db.prepare(
      `SELECT m.user_id AS user_id, u.email AS email
       FROM workspace_members m
       LEFT JOIN users u ON u.id = m.user_id
       WHERE m.workspace_id = ? AND m.role = 'owner'
       ORDER BY m.created_at ASC, m.user_id ASC`
    ).all(workspaceId).map((r) => ({ user_id: r.user_id, email: r.email ?? null }));
  }

  function setWorkspaceOwners(workspaceId, owners, now) {
    const list = Array.isArray(owners) ? owners : [];
    const ids = list.map((o) => o.user_id).filter(Boolean);
    const emails = list.map((o) => (o.email ? String(o.email).toLowerCase() : null));
    db.prepare(
      `UPDATE workspaces
       SET owner_user_id = ?, owner_user_ids = ?, owner_emails = ?, owner_backfilled_at = ?
       WHERE id = ?`
    ).run(ids[0] ?? null, JSON.stringify(ids), JSON.stringify(emails), now, workspaceId);
  }

  function syncWorkspaceOwners(workspaceId, now = nowIso()) {
    setWorkspaceOwners(workspaceId, workspaceOwnerRows(workspaceId), now);
  }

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
CREATE TABLE IF NOT EXISTS slugs (
  slug TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  created_at TEXT NOT NULL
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
  sso_sub TEXT,
  email TEXT UNIQUE,
  name TEXT,
  created_at TEXT,
  last_login_at TEXT,
  workspace_ids TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS user_emails (
  email TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at TEXT
);
CREATE TABLE IF NOT EXISTS spaces_sessions (
  id_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  last_seen_at TEXT
);
CREATE TABLE IF NOT EXISTS spaces_oidc_states (
  state_hash TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  binding_hash TEXT,
  redirect_to TEXT NOT NULL DEFAULT '/',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE TABLE IF NOT EXISTS audit (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  actor TEXT,
  action TEXT NOT NULL,
  target TEXT,
  outcome TEXT,
  ip TEXT,
  request_id TEXT,
  metadata TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS spaces_sso_jti (
  jti TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS spaces_rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS workspace_invites (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  email TEXT NOT NULL,
  role TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  invited_by TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  expired_at TEXT,
  accepted_at TEXT,
  accepted_by TEXT,
  revoked_at TEXT,
  PRIMARY KEY (workspace_id, id)
);
CREATE TABLE IF NOT EXISTS invite_locks (
  workspace_id TEXT NOT NULL,
  email_hash TEXT NOT NULL,
  invite_id TEXT NOT NULL,
  email TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, email_hash)
);
CREATE TABLE IF NOT EXISTS workspace_state (
  workspace_id TEXT NOT NULL,
  key TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at TEXT,
  PRIMARY KEY (workspace_id, key)
);
CREATE INDEX IF NOT EXISTS idx_spaces_audit_workspace ON audit(workspace_id, created_at);
CREATE INDEX IF NOT EXISTS idx_spaces_members_user ON workspace_members(user_id);
CREATE INDEX IF NOT EXISTS idx_spaces_invites_email ON workspace_invites(email, status);
`);
    // Older standalone databases (pre-Spaces) lack these columns.
    ensureColumn('workspaces', 'archived_at', 'TEXT');
    ensureColumn('users', 'workspace_ids', "TEXT NOT NULL DEFAULT '[]'");
    ensureColumn('users', 'sso_sub', 'TEXT');
    ensureColumn('slugs', 'redirect_to', 'TEXT');
    ensureColumn('workspaces', 'purging_at', 'TEXT');
    ensureColumn('workspaces', 'purging_by', 'TEXT');
    ensureColumn('workspaces', 'purge_id', 'TEXT');
    ensureColumn('workspaces', 'owner_user_id', 'TEXT');
    ensureColumn('workspaces', 'owner_user_ids', 'TEXT');
    ensureColumn('workspaces', 'owner_emails', 'TEXT');
    ensureColumn('workspaces', 'owner_backfilled_at', 'TEXT');
    ensureColumn('spaces_sessions', 'reauth_at', 'TEXT');
    ensureColumn('spaces_sessions', 'reauth_used_at', 'TEXT');
    ensureColumn('spaces_oidc_states', 'reauth', 'INTEGER NOT NULL DEFAULT 0');
    ensureColumn('spaces_oidc_states', 'session_hash', 'TEXT');
    db.exec(`
CREATE TABLE IF NOT EXISTS workspace_exports (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  actor TEXT,
  content_hash TEXT,
  counts TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_spaces_exports_workspace ON workspace_exports(workspace_id, created_at);
CREATE TABLE IF NOT EXISTS workspace_audit (
  workspace_id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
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
`);
  }

  function workspaceById(id) {
    return workspaceFromRow(db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id));
  }

  function resolveWorkspace(ref) {
    if (!ref) return null;
    const slugRow = db.prepare('SELECT workspace_id FROM slugs WHERE slug = ?').get(String(ref));
    const wid = slugRow ? slugRow.workspace_id : String(ref);
    return workspaceById(wid);
  }

  function getSlug(ref) {
    if (!ref) return null;
    const row = db.prepare('SELECT * FROM slugs WHERE slug = ?').get(String(ref));
    return row ? { ...row } : null;
  }

  function insertAudit({
    id, workspaceId, actor, action, target, outcome = 'ok', ip = null, requestId = null, metadata = null, now: at,
  }) {
    db.prepare(
      `INSERT INTO audit (id, workspace_id, actor, action, target, outcome, ip, request_id, metadata, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id, workspaceId, actor ?? null, action, target ?? null, outcome, ip, requestId,
      metadata === null || metadata === undefined ? null : JSON.stringify(metadata), at,
    );
    return metadataOut(db.prepare('SELECT * FROM audit WHERE id = ?').get(id));
  }

  function createWorkspace({
    id, name, slug, actor = null, ownerUserId = null, now: at = now(), ip = null, requestId = null, auditId = null,
  }) {
    const norm = normalizeWorkspaceCreate({ name, slug });
    db.exec('BEGIN IMMEDIATE');
    try {
      if (db.prepare('SELECT 1 AS x FROM slugs WHERE slug = ?').get(norm.slug)
        || db.prepare('SELECT 1 AS x FROM workspaces WHERE slug = ?').get(norm.slug)) {
        throw new HttpError(409, `Workspace slug already exists: ${norm.slug}`, undefined, 'slug_taken');
      }
      if (db.prepare('SELECT 1 AS x FROM workspaces WHERE id = ?').get(id)) {
        throw new HttpError(409, `Workspace already exists: ${id}`, undefined, 'workspace_exists');
      }
      db.prepare(
        'INSERT INTO workspaces (id, name, slug, created_by, created_at, archived_at) VALUES (?, ?, ?, ?, ?, NULL)'
      ).run(id, norm.name, norm.slug, actor, at);
      db.prepare('INSERT INTO slugs (slug, workspace_id, created_at) VALUES (?, ?, ?)')
        .run(norm.slug, id, at);
      if (ownerUserId) {
        db.prepare(
          `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
           VALUES (?, ?, 'owner', ?)`
        ).run(id, ownerUserId, at);
        syncWorkspaceOwners(id, at);
        const user = db.prepare('SELECT workspace_ids FROM users WHERE id = ?').get(ownerUserId);
        if (user) {
          const ids = parseJson(user.workspace_ids, []);
          if (!ids.includes(id)) {
            ids.push(id);
            db.prepare('UPDATE users SET workspace_ids = ? WHERE id = ?').run(JSON.stringify(ids), ownerUserId);
          }
        }
      }
      const audit = insertAudit({
        id: auditId || `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        workspaceId: id,
        actor,
        action: 'workspace.create',
        target: id,
        ip,
        requestId,
        metadata: { name: norm.name, slug: norm.slug },
        now: at,
      });
      db.exec('COMMIT');
      return {
        workspace: workspaceOut({ ...workspaceById(id) }, ownerUserId ? 'owner' : null),
        audit,
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      if (err && /UNIQUE constraint failed: workspaces\.slug/i.test(String(err.message || ''))) {
        throw new HttpError(409, `Workspace slug already exists: ${norm.slug}`, undefined, 'slug_taken');
      }
      throw err;
    }
  }

  function renameWorkspace(workspaceId, {
    name, slug, actor = null, now: at = now(), ip = null, requestId = null, auditId = null,
  }) {
    const norm = normalizeWorkspaceRename({ name, slug });
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = workspaceById(workspaceId);
      if (!current) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
      assertWorkspaceRenameAllowed(current, norm.slug);
      const oldSlug = current.slug;
      if (norm.slug !== oldSlug) {
        const target = db.prepare('SELECT workspace_id FROM slugs WHERE slug = ?').get(norm.slug);
        if (target && target.workspace_id !== workspaceId) {
          throw new HttpError(409, `Workspace slug already exists: ${norm.slug}`, undefined, 'slug_taken');
        }
        const taken = db.prepare('SELECT id FROM workspaces WHERE slug = ? AND id <> ?').get(norm.slug, workspaceId);
        if (taken) {
          throw new HttpError(409, `Workspace slug already exists: ${norm.slug}`, undefined, 'slug_taken');
        }
        const oldRow = db.prepare('SELECT workspace_id FROM slugs WHERE slug = ?').get(oldSlug);
        if (oldRow && oldRow.workspace_id === workspaceId) {
          // Keep a redirect row so old links resolve to the new slug and no
          // other workspace can silently claim it.
          db.prepare('UPDATE slugs SET redirect_to = ? WHERE slug = ?').run(norm.slug, oldSlug);
        }
        db.prepare('INSERT OR REPLACE INTO slugs (slug, workspace_id, created_at) VALUES (?, ?, ?)')
          .run(norm.slug, workspaceId, at);
      }
      db.prepare('UPDATE workspaces SET name = ?, slug = ? WHERE id = ?')
        .run(norm.name, norm.slug, workspaceId);
      const audit = insertAudit({
        id: auditId || `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        workspaceId,
        actor,
        action: 'workspace.rename',
        target: workspaceId,
        ip,
        requestId,
        metadata: {
          old_name: current.name,
          old_slug: oldSlug,
          new_name: norm.name,
          new_slug: norm.slug,
        },
        now: at,
      });
      db.exec('COMMIT');
      return {
        workspace: workspaceOut(workspaceById(workspaceId)),
        old_name: current.name,
        old_slug: oldSlug,
        audit,
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      if (err && /UNIQUE constraint failed: workspaces\.slug/i.test(String(err.message || ''))) {
        throw new HttpError(409, `Workspace slug already exists: ${norm.slug}`, undefined, 'slug_taken');
      }
      throw err;
    }
  }

  function archiveWorkspace(workspaceId, {
    actor = null, now: at = now(), ip = null, requestId = null, auditId = null,
  } = {}) {
    const baseAuditId = auditId || `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    db.exec('BEGIN IMMEDIATE');
    try {
      const ws = workspaceById(workspaceId);
      if (!ws) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
      if (ws.archived_at) {
        throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
      }
      const pending = db.prepare(
        `SELECT * FROM workspace_invites
         WHERE workspace_id = ? AND status = 'pending' AND accepted_at IS NULL AND revoked_at IS NULL
         ORDER BY created_at ASC, id ASC`
      ).all(workspaceId).filter((row) => !row.expired_at && !inviteIsExpired(row, at));
      db.prepare('UPDATE workspaces SET archived_at = ? WHERE id = ?').run(at, workspaceId);
      pending.forEach((row, index) => {
        db.prepare(
          "UPDATE workspace_invites SET revoked_at = ?, status = 'revoked' WHERE workspace_id = ? AND id = ?"
        ).run(at, workspaceId, row.id);
        const emailHash = sha256Hex(String(row.email || '').trim().toLowerCase());
        db.prepare(
          'DELETE FROM invite_locks WHERE workspace_id = ? AND email_hash = ? AND invite_id = ?'
        ).run(workspaceId, emailHash, row.id);
        insertAudit({
          id: `${baseAuditId}_r${index}`,
          workspaceId,
          actor,
          action: 'invite.revoke',
          target: row.id,
          ip,
          requestId,
          metadata: { email: row.email ?? null, role: row.role ?? null, via: 'archive' },
          now: at,
        });
      });
      const audit = insertAudit({
        id: baseAuditId,
        workspaceId,
        actor,
        action: 'workspace.archive',
        target: workspaceId,
        ip,
        requestId,
        metadata: { slug: ws.slug, invites_revoked: pending.length },
        now: at,
      });
      db.exec('COMMIT');
      return {
        workspace: workspaceOut(workspaceById(workspaceId)),
        invites_revoked: pending.length,
        audit,
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function restoreWorkspace(workspaceId, {
    actor = null, now: at = now(), ip = null, requestId = null, auditId = null,
  } = {}) {
    const baseAuditId = auditId || `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    db.exec('BEGIN IMMEDIATE');
    try {
      const ws = workspaceById(workspaceId);
      if (!ws) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
      if (!ws.archived_at) {
        db.exec('COMMIT');
        return { workspace: workspaceOut(ws), changed: false, audit: null };
      }
      const previous = ws.archived_at;
      db.prepare('UPDATE workspaces SET archived_at = NULL WHERE id = ?').run(workspaceId);
      const audit = insertAudit({
        id: baseAuditId,
        workspaceId,
        actor,
        action: 'workspace.restore',
        target: workspaceId,
        ip,
        requestId,
        metadata: { slug: ws.slug, archived_at: previous },
        now: at,
      });
      db.exec('COMMIT');
      return {
        workspace: workspaceOut(workspaceById(workspaceId)),
        changed: true,
        audit,
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function tableExists(name) {
    return Boolean(
      db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
    );
  }

  function tableColumns(name) {
    return db.prepare(`PRAGMA table_info(${name})`).all().map((c) => c.name);
  }

  function contextRefCount(table, workspaceId) {
    if (!tableExists(table)) return { count: 0, last: null };
    const cols = tableColumns(table);
    if (!cols.includes('workspace_id') || !cols.includes('context_ref')) return { count: 0, last: null };
    const updated = cols.includes('updated_at') ? 'updated_at' : null;
    const rows = db.prepare(
      `SELECT context_ref${updated ? `, ${updated}` : ''} FROM ${table}
       WHERE workspace_id = ? AND context_ref IS NOT NULL AND TRIM(context_ref) <> ''`
    ).all(workspaceId);
    let last = null;
    for (const row of rows) {
      if (updated && row[updated] && (!last || String(row[updated]) > String(last))) last = row[updated];
    }
    return { count: rows.length, last };
  }

  // --- M0.6: export records, purge tombstone, purging state -----------------

  function createExportRecord(workspaceId, {
    id, actorUserId, actor = null, contentHash = null, counts = null, now: at = now(), expiresAt = null,
  }) {
    const expires = expiresAt || new Date(Date.parse(at) + 24 * 60 * 60 * 1000).toISOString();
    db.prepare(
      `INSERT INTO workspace_exports (id, workspace_id, actor_user_id, actor, content_hash, counts, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, workspaceId, actorUserId, actor, contentHash, counts === null ? null : JSON.stringify(counts), at, expires);
    return { id, workspace_id: workspaceId, actor_user_id: actorUserId, actor, content_hash: contentHash, counts, created_at: at, expires_at: expires };
  }

  function getLatestExportRecord(workspaceId, {
    actorUserId, now: at = now(), maxAgeMs = 24 * 60 * 60 * 1000,
  } = {}) {
    const cutoff = Date.parse(at) - maxAgeMs;
    const rows = db.prepare(
      'SELECT * FROM workspace_exports WHERE workspace_id = ? AND actor_user_id = ? ORDER BY created_at DESC'
    ).all(workspaceId, actorUserId);
    const row = rows.find((r) => {
      const ts = Date.parse(r.created_at || '');
      return Number.isFinite(ts) && ts >= cutoff;
    });
    if (!row) return null;
    return {
      id: row.id,
      workspace_id: row.workspace_id,
      actor_user_id: row.actor_user_id,
      actor: row.actor,
      content_hash: row.content_hash,
      counts: parseJson(row.counts, null),
      created_at: row.created_at,
      expires_at: row.expires_at,
    };
  }

  function listExportRecords(workspaceId) {
    return db.prepare('SELECT * FROM workspace_exports WHERE workspace_id = ? ORDER BY created_at DESC')
      .all(workspaceId)
      .map((row) => ({
        id: row.id,
        workspace_id: row.workspace_id,
        actor_user_id: row.actor_user_id,
        actor: row.actor,
        content_hash: row.content_hash,
        counts: parseJson(row.counts, null),
        created_at: row.created_at,
        expires_at: row.expires_at,
      }));
  }

  function writeWorkspaceTombstone(workspaceId, data = {}) {
    const row = { workspace_id: workspaceId, ...data };
    const at = row.updated_at || row.created_at || row.started_at || now();
    db.prepare(
      `INSERT INTO workspace_audit (workspace_id, data, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(workspace_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
    ).run(workspaceId, JSON.stringify(row), at);
    return row;
  }

  function getWorkspaceTombstone(workspaceId) {
    const row = db.prepare('SELECT * FROM workspace_audit WHERE workspace_id = ?').get(workspaceId);
    if (!row) return null;
    return parseJson(row.data, null);
  }

  function markWorkspacePurging(workspaceId, { purgeId, actor = null, now: at = now() } = {}) {
    const current = workspaceById(workspaceId);
    if (!current) return null;
    if (current.purging_at) return current;
    db.prepare('UPDATE workspaces SET purging_at = ?, purging_by = ?, purge_id = ? WHERE id = ?')
      .run(at, actor, purgeId, workspaceId);
    return workspaceById(workspaceId);
  }

  function beginPurge(workspaceId, {
    purgeId, actor = null, now: at = now(), sessionIdHash = null, maxReauthAgeMs = 5 * 60 * 1000,
  } = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = workspaceById(workspaceId);
      if (!current) { db.exec('COMMIT'); return null; }
      if (current.purging_at) {
        db.exec('COMMIT');
        return { already_purging: true, workspace: current };
      }
      if (sessionIdHash) {
        const session = getSession(sessionIdHash);
        const reauthAt = session && session.reauth_at ? Date.parse(session.reauth_at) : 0;
        if (!session || session.revoked_at || String(session.expires_at) <= at
            || !reauthAt || session.reauth_used_at || (Date.now() - reauthAt) > maxReauthAgeMs) {
          throw new HttpError(403, 'Re-authenticate with Google before purging', undefined, 'reauth_required');
        }
        const info = db.prepare(
          'UPDATE spaces_sessions SET reauth_used_at = ? WHERE id_hash = ? AND reauth_used_at IS NULL'
        ).run(at, sessionIdHash);
        if (!info.changes) {
          throw new HttpError(403, 'Re-authenticate with Google before purging', undefined, 'reauth_required');
        }
      }
      db.prepare('UPDATE workspaces SET purging_at = ?, purging_by = ?, purge_id = ? WHERE id = ?')
        .run(at, actor, purgeId, workspaceId);
      db.exec('COMMIT');
      return {
        already_purging: false,
        session: sessionIdHash ? getSession(sessionIdHash) : null,
        workspace: workspaceById(workspaceId),
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function completePurge(workspaceId, { now: at = now() } = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const ws = workspaceById(workspaceId);
      const members = db.prepare('SELECT user_id FROM workspace_members WHERE workspace_id = ?').all(workspaceId);
      const counts = {
        members: members.length,
        invites: db.prepare('SELECT COUNT(*) AS n FROM workspace_invites WHERE workspace_id = ?').get(workspaceId).n,
        invite_locks: db.prepare('SELECT COUNT(*) AS n FROM invite_locks WHERE workspace_id = ?').get(workspaceId).n,
        slugs: db.prepare('SELECT COUNT(*) AS n FROM slugs WHERE workspace_id = ?').get(workspaceId).n,
        audit_rows: db.prepare('SELECT COUNT(*) AS n FROM audit WHERE workspace_id = ?').get(workspaceId).n,
        exports: db.prepare('SELECT COUNT(*) AS n FROM workspace_exports WHERE workspace_id = ?').get(workspaceId).n,
        workspace_keys: db.prepare('SELECT COUNT(*) AS n FROM workspace_keys WHERE workspace_id = ?').get(workspaceId).n,
        users_updated: 0,
      };
      for (const m of members) {
        const user = db.prepare('SELECT workspace_ids FROM users WHERE id = ?').get(m.user_id);
        if (!user) continue;
        const ids = parseJson(user.workspace_ids, []);
        if (ids.includes(workspaceId)) {
          db.prepare('UPDATE users SET workspace_ids = ? WHERE id = ?')
            .run(JSON.stringify(ids.filter((id) => id !== workspaceId)), m.user_id);
          counts.users_updated += 1;
        }
      }
      db.prepare('DELETE FROM workspace_members WHERE workspace_id = ?').run(workspaceId);
      db.prepare('DELETE FROM workspace_invites WHERE workspace_id = ?').run(workspaceId);
      db.prepare('DELETE FROM invite_locks WHERE workspace_id = ?').run(workspaceId);
      db.prepare('DELETE FROM slugs WHERE workspace_id = ?').run(workspaceId);
      db.prepare('DELETE FROM audit WHERE workspace_id = ?').run(workspaceId);
      db.prepare('DELETE FROM workspace_exports WHERE workspace_id = ?').run(workspaceId);
      db.prepare('DELETE FROM workspace_state WHERE workspace_id = ?').run(workspaceId);
      db.prepare('DELETE FROM workspace_keys WHERE workspace_id = ?').run(workspaceId);
      db.prepare('DELETE FROM workspaces WHERE id = ?').run(workspaceId);
      db.exec('COMMIT');
      return { already_gone: !ws, workspace_deleted: Boolean(ws), deleted: counts };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function getServiceUsage(workspaceId) {
    const summaryRow = db.prepare(
      'SELECT data FROM workspace_state WHERE workspace_id = ? AND key = ?'
    ).get(workspaceId, 'summary');
    const workforceRow = db.prepare(
      'SELECT data FROM workspace_state WHERE workspace_id = ? AND key = ?'
    ).get(workspaceId, 'workforce_summary');
    const summary = summaryRow ? parseJson(summaryRow.data, null) : null;
    const workforce = workforceRow ? parseJson(workforceRow.data, null) : null;
    const goalTable = tableExists('goals') ? 'goals' : null;
    const employeeTable = tableExists('employees')
      ? 'employees'
      : (tableExists('employee') ? 'employee' : null);
    const goals = goalTable ? contextRefCount(goalTable, workspaceId) : { count: 0, last: null };
    const employees = employeeTable ? contextRefCount(employeeTable, workspaceId) : { count: 0, last: null };
    let last = null;
    for (const candidate of [goals.last, employees.last]) {
      if (candidate && (!last || String(candidate) > String(last))) last = candidate;
    }
    return {
      tasks: summary ? {
        counts: summary.counts ?? null,
        updated_at: summary.updated_at ?? null,
        heartbeat_at: summary.heartbeat?.ran_at ?? summary.heartbeat_at ?? null,
      } : null,
      workforce: workforce ? {
        counts: workforce.counts ?? null,
        updated_at: workforce.updated_at ?? null,
        last_sync_at: workforce.last_sync_at ?? null,
      } : null,
      context4: {
        goals: goals.count,
        employees: employees.count,
        total: goals.count + employees.count,
        last_activity_at: last,
      },
    };
  }

  function getMembership(workspaceId, userId) {
    const row = db.prepare(
      'SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?'
    ).get(workspaceId, userId);
    if (!row) return null;
    return { ...row };
  }

  function addMember(workspaceId, userId, role, at = now()) {
    if (!SPACES_ROLE_SET.has(role)) throw new HttpError(400, `Invalid member role: ${role}`);
    const existing = getMembership(workspaceId, userId);
    if (existing) return existing;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        'INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)'
      ).run(workspaceId, userId, role, at);
      const user = db.prepare('SELECT workspace_ids FROM users WHERE id = ?').get(userId);
      if (user) {
        const ids = parseJson(user.workspace_ids, []);
        if (!ids.includes(workspaceId)) {
          ids.push(workspaceId);
          db.prepare('UPDATE users SET workspace_ids = ? WHERE id = ?').run(JSON.stringify(ids), userId);
        }
      }
      db.exec('COMMIT');
      return getMembership(workspaceId, userId);
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function ownerCount(workspaceId) {
    const row = db.prepare(
      "SELECT COUNT(*) AS c FROM workspace_members WHERE workspace_id = ? AND lower(role) = 'owner'"
    ).get(workspaceId);
    return Number(row?.c || 0);
  }

  function listMembers(workspaceId) {
    const rows = db.prepare(
      `SELECT m.workspace_id, m.user_id, m.role, m.created_at, u.email AS email, u.name AS name
       FROM workspace_members m
       LEFT JOIN users u ON u.id = m.user_id
       WHERE m.workspace_id = ?`
    ).all(workspaceId);
    return rows.map((row) => ({ ...row }));
  }

  function getInviteRow(workspaceId, inviteId) {
    const row = db.prepare(
      'SELECT * FROM workspace_invites WHERE workspace_id = ? AND id = ?'
    ).get(workspaceId, inviteId);
    return row ? { ...row } : null;
  }

  function listInvites(workspaceId, { now: at = now() } = {}) {
    const rows = db.prepare(
      `SELECT * FROM workspace_invites
       WHERE workspace_id = ? AND status = 'pending' AND accepted_at IS NULL AND revoked_at IS NULL
       ORDER BY created_at DESC, id DESC`
    ).all(workspaceId);
    return rows
      .filter((row) => !row.expired_at && !inviteIsExpired(row, at))
      .map((row) => ({ ...row }));
  }

  function createInvite({
    workspaceId, id, email, role = 'member', invitedBy = null, now: at = now(), expiresAt = null,
    actor = null, ip = null, requestId = null, auditId = null,
  }) {
    const norm = normalizeInviteCreate({ email, role });
    const expires = expiresAt || inviteExpiryFor(at);
    const emailHash = sha256Hex(norm.email);
    db.exec('BEGIN IMMEDIATE');
    try {
      const workspace = workspaceById(workspaceId);
      if (!workspace) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
      if (workspace.archived_at) {
        throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
      }
      const existingUser = getUserByEmail(norm.email);
      if (existingUser && getMembership(workspaceId, existingUser.id)) {
        throw new HttpError(
          409, 'Email is already a member of this workspace', undefined, 'already_member'
        );
      }
      const lock = db.prepare(
        'SELECT * FROM invite_locks WHERE workspace_id = ? AND email_hash = ?'
      ).get(workspaceId, emailHash);
      if (lock) {
        const existing = getInviteRow(workspaceId, lock.invite_id);
        const pending = existing && existing.status === 'pending' && !existing.accepted_at
          && !existing.revoked_at && !existing.expired_at && !inviteIsExpired(existing, at);
        if (pending) {
          throw new HttpError(409, 'Pending invite already exists for email', undefined, 'invite_exists');
        }
        if (existing && existing.status === 'pending' && !existing.accepted_at && !existing.revoked_at) {
          db.prepare(
            "UPDATE workspace_invites SET expired_at = ?, status = 'expired' WHERE workspace_id = ? AND id = ?"
          ).run(at, workspaceId, existing.id);
        }
      }
      db.prepare(
        `INSERT INTO workspace_invites
           (workspace_id, id, email, role, status, invited_by, created_at, expires_at, expired_at, accepted_at, accepted_by, revoked_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, NULL, NULL, NULL, NULL)`
      ).run(workspaceId, id, norm.email, norm.role, invitedBy, at, expires);
      db.prepare(
        `INSERT OR REPLACE INTO invite_locks (workspace_id, email_hash, invite_id, email, created_at)
         VALUES (?, ?, ?, ?, ?)`
      ).run(workspaceId, emailHash, id, norm.email, at);
      const audit = insertAudit({
        id: auditId || `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        workspaceId,
        actor,
        action: 'invite.create',
        target: id,
        ip,
        requestId,
        metadata: { email: norm.email, role: norm.role, expires_at: expires },
        now: at,
      });
      db.exec('COMMIT');
      return { invite: getInviteRow(workspaceId, id), audit };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function revokeInvite(workspaceId, inviteId, {
    now: at = now(), actor = null, ip = null, requestId = null, auditId = null,
  }) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = getInviteRow(workspaceId, inviteId);
      if (!row) throw new HttpError(404, 'Invite not found', undefined, 'not_found');
      if (row.accepted_at) {
        throw new HttpError(409, 'Invite was already accepted', undefined, 'invite_not_pending');
      }
      if (row.revoked_at) {
        db.exec('COMMIT');
        return { invite: row, already_revoked: true, audit: null };
      }
      db.prepare(
        "UPDATE workspace_invites SET revoked_at = ?, status = 'revoked' WHERE workspace_id = ? AND id = ?"
      ).run(at, workspaceId, inviteId);
      const emailHash = sha256Hex(row.email);
      db.prepare(
        'DELETE FROM invite_locks WHERE workspace_id = ? AND email_hash = ? AND invite_id = ?'
      ).run(workspaceId, emailHash, inviteId);
      const audit = insertAudit({
        id: auditId || `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        workspaceId,
        actor,
        action: 'invite.revoke',
        target: inviteId,
        ip,
        requestId,
        metadata: { email: row.email, role: row.role },
        now: at,
      });
      db.exec('COMMIT');
      return { invite: getInviteRow(workspaceId, inviteId), already_revoked: false, audit };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function listPendingInvitesByEmail(email, { now: at = now(), limit = 20 } = {}) {
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) return [];
    const rows = db.prepare(
      `SELECT * FROM workspace_invites
       WHERE email = ? AND status = 'pending' AND accepted_at IS NULL AND revoked_at IS NULL
       ORDER BY created_at ASC, id ASC`
    ).all(normalized);
    return rows
      .filter((row) => !row.expired_at && !inviteIsExpired(row, at))
      .slice(0, limit)
      .map((row) => ({ ...row }));
  }

  function claimInvite(workspaceId, inviteId, {
    userId, email, now: at = now(), ip = null, requestId = null, auditId = null,
  }) {
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) throw new HttpError(400, 'email is required', undefined, 'invalid_email');
    db.exec('BEGIN IMMEDIATE');
    try {
      const workspace = workspaceById(workspaceId);
      if (!workspace) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
      if (workspace.archived_at) {
        throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
      }
      if (workspace.purging_at) {
        throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
      }
      const invite = getInviteRow(workspaceId, inviteId);
      if (!invite) throw new HttpError(404, 'Invite not found', undefined, 'not_found');
      if (invite.status !== 'pending' || invite.accepted_at || invite.revoked_at) {
        throw new HttpError(409, 'Invite is not pending', undefined, 'invite_not_pending');
      }
      if (invite.expired_at || inviteIsExpired(invite, at)) {
        throw new HttpError(409, 'Invite has expired', undefined, 'invite_expired');
      }
      if (invite.email !== normalized) {
        throw new HttpError(403, 'Invite cannot be claimed by this email', undefined, 'invite_email_mismatch');
      }
      const emailHash = sha256Hex(normalized);
      const lock = db.prepare(
        'SELECT * FROM invite_locks WHERE workspace_id = ? AND email_hash = ?'
      ).get(workspaceId, emailHash);
      if (!lock || lock.invite_id !== inviteId) {
        throw new HttpError(409, 'Invite lock does not match this invite', undefined, 'invite_lock_mismatch');
      }
      const role = normalizeMembershipRole(invite.role);
      if (!role) {
        throw new HttpError(409, 'Invite role is not valid', undefined, 'invite_invalid_role');
      }
      const existing = getMembership(workspaceId, userId);
      let memberCreated = false;
      if (!existing) {
        db.prepare(
          'INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)'
        ).run(workspaceId, userId, role, at);
        memberCreated = true;
      }
      syncWorkspaceOwners(workspaceId, at);
      const user = db.prepare('SELECT workspace_ids FROM users WHERE id = ?').get(userId);
      if (user) {
        const ids = parseJson(user.workspace_ids, []);
        if (!ids.includes(workspaceId)) {
          ids.push(workspaceId);
          db.prepare('UPDATE users SET workspace_ids = ? WHERE id = ?').run(JSON.stringify(ids), userId);
        }
      }
      db.prepare(
        "UPDATE workspace_invites SET accepted_at = ?, accepted_by = ?, status = 'accepted' WHERE workspace_id = ? AND id = ?"
      ).run(at, userId, workspaceId, inviteId);
      db.prepare(
        'DELETE FROM invite_locks WHERE workspace_id = ? AND email_hash = ? AND invite_id = ?'
      ).run(workspaceId, emailHash, inviteId);
      const audit = insertAudit({
        id: auditId || `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        workspaceId,
        actor: normalized,
        action: memberCreated ? 'member.add' : 'invite.claim',
        target: memberCreated ? userId : inviteId,
        ip,
        requestId,
        metadata: memberCreated
          ? { role, invite_id: inviteId, via: 'invite' }
          : { invite_id: inviteId, role: existing.role, member_existed: true },
        now: at,
      });
      db.exec('COMMIT');
      return {
        invite: getInviteRow(workspaceId, inviteId),
        member_created: memberCreated,
        role: memberCreated ? role : normalizeMembershipRole(existing.role),
        audit,
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function setMemberRole(workspaceId, userId, {
    role, actorUserId = null, actor = null, now: at = now(), ip = null, requestId = null, auditId = null,
  }) {
    const nextRole = String(role || '').trim().toLowerCase();
    if (!SPACES_ROLE_SET.has(nextRole)) {
      throw new HttpError(400, 'Role must be owner, admin or member', undefined, 'invalid_role');
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const workspace = workspaceById(workspaceId);
      if (!workspace) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
      if (workspace.archived_at) {
        throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
      }
      const actorRow = actorUserId ? getMembership(workspaceId, actorUserId) : null;
      const actorRole = actorRow ? normalizeMembershipRole(actorRow.role) : null;
      if (!actorRole) throw new HttpError(403, 'Forbidden', undefined, 'forbidden');
      const target = getMembership(workspaceId, userId);
      if (!target) throw new HttpError(404, 'Member not found', undefined, 'not_found');
      const targetRole = normalizeMembershipRole(target.role);
      assertRoleChangeAllowed({
        actorRole, targetRole, nextRole, ownerCount: ownerCount(workspaceId),
      });
      if (target.role === nextRole) {
        db.exec('COMMIT');
        return { member: target, changed: false, audit: null };
      }
      db.prepare(
        'UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND user_id = ?'
      ).run(nextRole, workspaceId, userId);
      syncWorkspaceOwners(workspaceId, at);
      const audit = insertAudit({
        id: auditId || `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        workspaceId,
        actor,
        action: 'member.role',
        target: userId,
        ip,
        requestId,
        metadata: { old_role: target.role ?? null, new_role: nextRole },
        now: at,
      });
      db.exec('COMMIT');
      return { member: getMembership(workspaceId, userId), changed: true, audit };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function removeMember(workspaceId, userId, {
    actorUserId = null, actor = null, now: at = now(), ip = null, requestId = null, auditId = null,
  }) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const workspace = workspaceById(workspaceId);
      if (!workspace) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
      if (workspace.archived_at) {
        throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
      }
      const actorRow = actorUserId ? getMembership(workspaceId, actorUserId) : null;
      const actorRole = actorRow ? normalizeMembershipRole(actorRow.role) : null;
      if (!actorRole) throw new HttpError(403, 'Forbidden', undefined, 'forbidden');
      const target = getMembership(workspaceId, userId);
      if (!target) throw new HttpError(404, 'Member not found', undefined, 'not_found');
      const targetRole = normalizeMembershipRole(target.role);
      assertMemberRemovalAllowed({
        actorRole, targetRole, ownerCount: ownerCount(workspaceId),
      });
      db.prepare('DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
        .run(workspaceId, userId);
      syncWorkspaceOwners(workspaceId, at);
      const user = db.prepare('SELECT workspace_ids, email FROM users WHERE id = ?').get(userId);
      if (user) {
        const ids = parseJson(user.workspace_ids, []).filter((id) => id !== workspaceId);
        db.prepare('UPDATE users SET workspace_ids = ? WHERE id = ?').run(JSON.stringify(ids), userId);
      }
      // SEC-03 (F7/F12): revoke Spaces sessions in the same transaction as the member
      // delete, and also revoke tenon/Workforce sessions and workspace API keys the
      // removed user created when those shared tables exist in this database.
      const tableExists = (name) => Boolean(
        db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
      );
      const userEmail = user && user.email ? String(user.email).toLowerCase() : null;
      const revokeSessions = (table) => {
        if (!tableExists(table)) return 0;
        const res = db.prepare(
          `UPDATE ${table} SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`
        ).run(at, userId);
        return Number(res.changes || 0);
      };
      const revokeKeys = (table) => {
        if (!tableExists(table)) return 0;
        const rows = db.prepare(
          `SELECT id, created_by FROM ${table} WHERE workspace_id = ? AND revoked_at IS NULL`
        ).all(workspaceId);
        let count = 0;
        for (const row of rows) {
          const createdBy = row.created_by ? String(row.created_by).toLowerCase() : null;
          if (!createdBy) continue;
          if (createdBy !== String(userId).toLowerCase() && (!userEmail || createdBy !== userEmail)) continue;
          db.prepare(`UPDATE ${table} SET revoked_at = ? WHERE id = ?`).run(at, row.id);
          count += 1;
        }
        return count;
      };
      const spacesSessionsRevoked = revokeSessions('spaces_sessions');
      const tenonSessionsRevoked = revokeSessions('sessions');
      const workforceSessionsRevoked = revokeSessions('wf_sessions');
      const apiKeysRevoked = revokeKeys('api_keys');
      const workforceApiKeysRevoked = revokeKeys('workforce_api_keys');
      const workspaceKeysRevoked = revokeKeys('workspace_keys');
      const sessionsRevoked = spacesSessionsRevoked + tenonSessionsRevoked + workforceSessionsRevoked;
      const audit = insertAudit({
        id: auditId || `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        workspaceId,
        actor,
        action: 'member.remove',
        target: userId,
        ip,
        requestId,
        metadata: {
          old_role: target.role ?? null,
          sessions_revoked: sessionsRevoked,
          spaces_sessions_revoked: spacesSessionsRevoked,
          tenon_sessions_revoked: tenonSessionsRevoked,
          workforce_sessions_revoked: workforceSessionsRevoked,
          api_keys_revoked: apiKeysRevoked,
          workforce_api_keys_revoked: workforceApiKeysRevoked,
          workspace_keys_revoked: workspaceKeysRevoked,
        },
        now: at,
      });
      db.exec('COMMIT');
      return {
        removed: true,
        user_id: userId,
        sessions_revoked: sessionsRevoked,
        spaces_sessions_revoked: spacesSessionsRevoked,
        tenon_sessions_revoked: tenonSessionsRevoked,
        workforce_sessions_revoked: workforceSessionsRevoked,
        api_keys_revoked: apiKeysRevoked,
        workforce_api_keys_revoked: workforceApiKeysRevoked,
        workspace_keys_revoked: workspaceKeysRevoked,
        audit,
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function revokeSessionsForUser(userId, { now: at = now() } = {}) {
    const res = db.prepare(
      'UPDATE spaces_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL'
    ).run(at, userId);
    return Number(res.changes || 0);
  }

  function listUserWorkspaces(userId, { includeArchived = false } = {}) {
    const user = db.prepare('SELECT workspace_ids FROM users WHERE id = ?').get(userId);
    if (!user) return [];
    let ids = parseJson(user.workspace_ids, []);
    if (!Array.isArray(ids)) ids = [];
    const memberRows = db.prepare('SELECT workspace_id FROM workspace_members WHERE user_id = ?').all(userId);
    const missing = [];
    for (const row of memberRows) {
      if (!ids.includes(row.workspace_id) && !missing.includes(row.workspace_id)) missing.push(row.workspace_id);
    }
    if (missing.length) {
      ids = [...ids, ...missing];
      db.prepare('UPDATE users SET workspace_ids = ? WHERE id = ?').run(JSON.stringify(ids), userId);
    }
    const out = [];
    for (const wid of ids) {
      const member = getMembership(wid, userId);
      const ws = workspaceById(wid);
      if (!member || !ws) continue;
      if (!includeArchived && ws.archived_at) continue;
      out.push({
        workspace_id: wid,
        role: member.role,
        created_at: member.created_at ?? null,
        workspace: ws,
      });
    }
    out.sort((a, b) => String(a.workspace.name || '').localeCompare(String(b.workspace.name || '')));
    return out;
  }

  function getUser(userId) {
    const row = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!row) return null;
    return { ...row, workspace_ids: parseJson(row.workspace_ids, []) };
  }

  function getUserByEmail(email) {
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) return null;
    const lock = db.prepare('SELECT user_id FROM user_emails WHERE email = ?').get(normalized);
    if (lock) return getUser(lock.user_id);
    const row = db.prepare('SELECT id FROM users WHERE email = ?').get(normalized);
    return row ? getUser(row.id) : null;
  }

  // Reverse lookup for a user doc that lost its email field (PC-LIVE-02).
  function getUserEmail(userId) {
    if (!userId) return null;
    const lock = db.prepare(
      'SELECT email FROM user_emails WHERE user_id = ? ORDER BY created_at ASC LIMIT 1'
    ).get(userId);
    if (lock && lock.email) return String(lock.email).trim().toLowerCase();
    const row = db.prepare('SELECT email FROM users WHERE id = ?').get(userId);
    return row && row.email ? String(row.email).trim().toLowerCase() : null;
  }

  function getUserByGoogleSub(googleSub) {
    const value = String(googleSub);
    const direct = getUser(userIdForGoogleSub(value));
    if (direct && direct.google_sub === value) return direct;
    const row = db.prepare('SELECT id FROM users WHERE google_sub = ?').get(value);
    return row ? getUser(row.id) : null;
  }

  function upsertUser({ googleSub, email, name = null, now: at = now() }) {
    if (!googleSub) throw new HttpError(400, 'google_sub is required');
    const gsub = String(googleSub);
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) throw new HttpError(400, 'email is required');
    db.exec('BEGIN IMMEDIATE');
    try {
      let existing = db.prepare('SELECT * FROM users WHERE google_sub = ?').get(gsub) || null;
      const directId = userIdForGoogleSub(gsub);
      if (!existing) existing = db.prepare('SELECT * FROM users WHERE id = ?').get(directId) || null;
      if (!existing) {
        const emailRow = db.prepare('SELECT * FROM users WHERE email = ?').get(normalized) || null;
        if (emailRow) {
          if (emailRow.google_sub && emailRow.google_sub !== gsub) {
            throw new HttpError(409, 'Email already belongs to another user', undefined, 'email_taken');
          }
          existing = emailRow;
        }
      }
      if (existing) {
        const emailOwner = db.prepare('SELECT id FROM users WHERE email = ?').get(normalized);
        if (emailOwner && emailOwner.id !== existing.id) {
          throw new HttpError(409, 'Email already belongs to another user', undefined, 'email_taken');
        }
        if (existing.google_sub && existing.google_sub !== gsub) {
          throw new HttpError(409, 'Email already belongs to another user', undefined, 'email_taken');
        }
        const oldEmail = existing.email ? String(existing.email).toLowerCase() : null;
        db.prepare('UPDATE users SET google_sub = ?, email = ?, name = ?, last_login_at = ? WHERE id = ?')
          .run(gsub, normalized, name ?? existing.name ?? null, at, existing.id);
        db.prepare('INSERT OR REPLACE INTO user_emails (email, user_id, created_at) VALUES (?, ?, ?)')
          .run(normalized, existing.id, at);
        if (oldEmail && oldEmail !== normalized) {
          db.prepare('DELETE FROM user_emails WHERE email = ? AND user_id = ?').run(oldEmail, existing.id);
        }
        db.exec('COMMIT');
        return getUser(existing.id);
      }
      const id = directId;
      db.prepare(
        `INSERT INTO users (id, google_sub, sso_sub, email, name, created_at, last_login_at, workspace_ids)
         VALUES (?, ?, NULL, ?, ?, ?, ?, '[]')`
      ).run(id, gsub, normalized, name ?? null, at, at);
      db.prepare('INSERT OR REPLACE INTO user_emails (email, user_id, created_at) VALUES (?, ?, ?)')
        .run(normalized, id, at);
      db.exec('COMMIT');
      return getUser(id);
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      if (err && /UNIQUE constraint failed: users\.email/i.test(String(err.message || ''))) {
        throw new HttpError(409, 'Email already belongs to another user', undefined, 'email_taken');
      }
      throw err;
    }
  }

  function createSession({ idHash, userId, csrfToken, createdAt, expiresAt }) {
    db.prepare(
      `INSERT INTO spaces_sessions (id_hash, user_id, csrf_token, created_at, expires_at, revoked_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, NULL, NULL)`
    ).run(idHash, userId, csrfToken, createdAt, expiresAt);
    return getSession(idHash);
  }

  function getSession(idHash) {
    return db.prepare('SELECT * FROM spaces_sessions WHERE id_hash = ?').get(idHash) || null;
  }

  function revokeSession(idHash, { now: at = now() } = {}) {
    db.prepare('UPDATE spaces_sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL').run(at, idHash);
    return getSession(idHash);
  }

  function touchSession(idHash, { now: at = now() } = {}) {
    db.prepare('UPDATE spaces_sessions SET last_seen_at = ? WHERE id_hash = ?').run(at, idHash);
  }

  function markSessionReauth(idHash, { now: at = now() } = {}) {
    const row = getSession(idHash);
    if (!row || row.revoked_at) return null;
    if (String(row.expires_at) <= at) return null;
    db.prepare('UPDATE spaces_sessions SET reauth_at = ?, reauth_used_at = NULL WHERE id_hash = ?')
      .run(at, idHash);
    return getSession(idHash);
  }

  function consumeSessionReauth(idHash, { now: at = now() } = {}) {
    const info = db.prepare(
      'UPDATE spaces_sessions SET reauth_used_at = ? WHERE id_hash = ? AND reauth_used_at IS NULL AND revoked_at IS NULL'
    ).run(at, idHash);
    return info.changes ? getSession(idHash) : null;
  }

  function createOidcState({
    stateHash, nonce, codeVerifier, redirectTo, bindingHash = null, createdAt, expiresAt,
    reauth = false, sessionHash = null,
  }) {
    db.prepare(
      `INSERT INTO spaces_oidc_states (state_hash, nonce, code_verifier, binding_hash, redirect_to, created_at, expires_at, used_at, reauth, session_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
    ).run(stateHash, nonce, codeVerifier, bindingHash, redirectTo ?? '/', createdAt, expiresAt, reauth ? 1 : 0, sessionHash);
    return {
      state_hash: stateHash,
      nonce,
      code_verifier: codeVerifier,
      binding_hash: bindingHash,
      redirect_to: redirectTo ?? '/',
      created_at: createdAt,
      expires_at: expiresAt,
      used_at: null,
      reauth: Boolean(reauth),
      session_hash: sessionHash,
    };
  }

  function consumeOidcState(stateHash, { now: at = now() } = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT * FROM spaces_oidc_states WHERE state_hash = ?').get(stateHash);
      if (!row || row.used_at || String(row.expires_at) <= at) {
        db.exec('ROLLBACK');
        return null;
      }
      db.prepare('DELETE FROM spaces_oidc_states WHERE state_hash = ?').run(stateHash);
      db.exec('COMMIT');
      return { ...row };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function pruneOidcStates({ now: at = now() } = {}) {
    const res = db.prepare(
      'DELETE FROM spaces_oidc_states WHERE used_at IS NOT NULL OR expires_at <= ?'
    ).run(at);
    return { removed: Number(res.changes || 0) };
  }

  function consumeSsoJti(jti, { expiresAt = null, now: at = now() } = {}) {
    const key = String(jti || '');
    if (!key) return false;
    const expiry = expiresAt ? String(expiresAt) : at;
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT * FROM spaces_sso_jti WHERE jti = ?').get(key);
      if (row && String(row.expires_at) > at) {
        db.exec('COMMIT');
        return false;
      }
      db.prepare('INSERT OR REPLACE INTO spaces_sso_jti (jti, expires_at) VALUES (?, ?)').run(key, expiry);
      db.exec('COMMIT');
      return true;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function pruneSsoJtis({ now: at = now() } = {}) {
    const res = db.prepare('DELETE FROM spaces_sso_jti WHERE expires_at <= ?').run(at);
    return { removed: Number(res.changes || 0) };
  }

  // Shared fixed-window limiter: two Cloud Run instances hit the same SQLite
  // (on-prem) or Firestore (hosted) row, so the effective limit is not 2x.
  function hitRateLimit({ key, windowMs, max, now: at = now() }) {
    const nowMs = Date.parse(at);
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT * FROM spaces_rate_limits WHERE key = ?').get(key);
      let windowStart = row ? Number(row.window_start) : nowMs;
      let count = row ? Number(row.count || 0) : 0;
      if (!row || nowMs - windowStart >= windowMs) {
        windowStart = nowMs;
        count = 0;
      }
      if (count >= max) {
        db.exec('COMMIT');
        return {
          allowed: false,
          retryAfter: Math.max(1, Math.ceil((windowStart + windowMs - nowMs) / 1000)),
          count,
        };
      }
      if (!row || count === 0) {
        db.prepare(
          `INSERT INTO spaces_rate_limits (key, window_start, count) VALUES (?, ?, 1)
           ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start, count = excluded.count`
        ).run(key, windowStart);
      } else {
        db.prepare('UPDATE spaces_rate_limits SET count = ? WHERE key = ?').run(count + 1, key);
      }
      db.exec('COMMIT');
      return { allowed: true, retryAfter: 0, count: count + 1 };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function pruneRateLimits({ now: at = now(), olderThanMs = 10 * 60 * 1000 } = {}) {
    const cutoff = Date.parse(at) - olderThanMs;
    if (!Number.isFinite(cutoff)) return 0;
    const res = db.prepare('DELETE FROM spaces_rate_limits WHERE window_start < ?').run(cutoff);
    return Number(res.changes || 0);
  }

  function appendAuditEvent({
    id, workspaceId, actor = null, action, target = null, outcome = 'ok',
    ip = null, requestId = null, metadata = null, now: at = now(),
  }) {
    return insertAudit({
      id, workspaceId, actor, action, target, outcome, ip, requestId, metadata, now: at,
    });
  }

  function listAuditEvents(workspaceId, { limit = 100 } = {}) {
    const n = Math.min(Math.max(Math.floor(Number(limit) || 100), 1), 1000);
    const rows = db.prepare(
      'SELECT * FROM audit WHERE workspace_id = ? ORDER BY created_at DESC, id DESC LIMIT ?'
    ).all(workspaceId, n);
    return rows.map(metadataOut);
  }

  // --- Unified workspace keys (Keys M0.1) ------------------------------------

  function createWorkspaceKey({
    id, workspaceId, keyHash, prefix, label, scopes, createdBy = null, rotatedFrom = null, now: at = now(),
  }) {
    db.prepare(
      `INSERT INTO workspace_keys (id, workspace_id, key_hash, prefix, label, scopes, created_by, created_at, last_used_at, revoked_at, rotated_from)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`
    ).run(id, workspaceId, keyHash, prefix, label, JSON.stringify(scopes), createdBy, at, rotatedFrom);
    return workspaceKeyFromRow(db.prepare('SELECT * FROM workspace_keys WHERE id = ?').get(id));
  }

  function listWorkspaceKeys(workspaceId) {
    return db.prepare(
      'SELECT * FROM workspace_keys WHERE workspace_id = ? ORDER BY created_at DESC, id DESC'
    ).all(workspaceId).map(workspaceKeyFromRow);
  }

  function getWorkspaceKey(workspaceId, keyId) {
    const row = db.prepare(
      'SELECT * FROM workspace_keys WHERE id = ? AND workspace_id = ?'
    ).get(keyId, workspaceId);
    return workspaceKeyFromRow(row);
  }

  function revokeWorkspaceKey(workspaceId, keyId, { now: at = now() } = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare(
        'SELECT * FROM workspace_keys WHERE id = ? AND workspace_id = ?'
      ).get(keyId, workspaceId);
      if (!row) throw new HttpError(404, 'API key not found', undefined, 'not_found');
      let alreadyRevoked = true;
      if (!row.revoked_at) {
        db.prepare('UPDATE workspace_keys SET revoked_at = ? WHERE id = ? AND workspace_id = ?')
          .run(at, keyId, workspaceId);
        alreadyRevoked = false;
      }
      const key = workspaceKeyFromRow(
        db.prepare('SELECT * FROM workspace_keys WHERE id = ? AND workspace_id = ?').get(keyId, workspaceId)
      );
      db.exec('COMMIT');
      return { key, already_revoked: alreadyRevoked };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function rotateWorkspaceKey(workspaceId, keyId, {
    id, keyHash, prefix, createdBy = null, now: at = now(),
  }) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const oldRow = db.prepare(
        'SELECT * FROM workspace_keys WHERE id = ? AND workspace_id = ?'
      ).get(keyId, workspaceId);
      if (!oldRow) throw new HttpError(404, 'API key not found', undefined, 'not_found');
      if (!oldRow.revoked_at) {
        db.prepare('UPDATE workspace_keys SET revoked_at = ? WHERE id = ? AND workspace_id = ?')
          .run(at, keyId, workspaceId);
      }
      const oldKey = workspaceKeyFromRow(
        db.prepare('SELECT * FROM workspace_keys WHERE id = ? AND workspace_id = ?').get(keyId, workspaceId)
      );
      db.prepare(
        `INSERT INTO workspace_keys (id, workspace_id, key_hash, prefix, label, scopes, created_by, created_at, last_used_at, revoked_at, rotated_from)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`
      ).run(
        id, workspaceId, keyHash, prefix, oldKey.label, JSON.stringify(oldKey.scopes), createdBy, at, oldKey.id,
      );
      const newKey = workspaceKeyFromRow(
        db.prepare('SELECT * FROM workspace_keys WHERE id = ?').get(id)
      );
      db.exec('COMMIT');
      return { old_key: oldKey, new_key: newKey };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function close() {
    try { db.close(); } catch { /* ignore */ }
  }

  return {
    kind: 'sqlite',
    init,
    close,
    resolveWorkspace,
    getSlug,
    getWorkspaceById: workspaceById,
    createWorkspace,
    renameWorkspace,
    archiveWorkspace,
    restoreWorkspace,
    createExportRecord,
    getLatestExportRecord,
    listExportRecords,
    writeWorkspaceTombstone,
    getWorkspaceTombstone,
    markWorkspacePurging,
    beginPurge,
    completePurge,
    getServiceUsage,
    getMembership,
    addMember,
    listMembers,
    listInvites,
    createInvite,
    revokeInvite,
    listPendingInvitesByEmail,
    claimInvite,
    setMemberRole,
    removeMember,
    revokeSessionsForUser,
    listUserWorkspaces,
    getUser,
    getUserByEmail,
    getUserEmail,
    getUserByGoogleSub,
    upsertUser,
    createSession,
    getSession,
    revokeSession,
    touchSession,
    markSessionReauth,
    consumeSessionReauth,
    createOidcState,
    consumeOidcState,
    pruneOidcStates,
    consumeSsoJti,
    pruneSsoJtis,
    hitRateLimit,
    pruneRateLimits,
    appendAuditEvent,
    listAuditEvents,
    createWorkspaceKey,
    listWorkspaceKeys,
    getWorkspaceKey,
    revokeWorkspaceKey,
    rotateWorkspaceKey,
  };
}
