// SQLite storage for Tenon Spaces M0.1 (standalone / tests). Mirrors the Firestore
// shared tree: workspaces, slugs, workspace_members, users.workspace_ids and
// workspaces/{wid}/audit rows, plus Spaces-only spaces_sessions/spaces_oidc_states.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HttpError, nowIso } from './core.mjs';
import {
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

function workspaceFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    created_by: row.created_by,
    created_at: row.created_at,
    archived_at: row.archived_at ?? null,
  };
}

export function createSqliteSpacesStore({ dbPath, now = nowIso } = {}) {
  const DB_PATH = dbPath || process.env.SPACES_DB || '/data/spaces.sqlite';
  const inMemory = DB_PATH === ':memory:';
  if (!inMemory) fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL;');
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
CREATE INDEX IF NOT EXISTS idx_spaces_audit_workspace ON audit(workspace_id, created_at);
CREATE INDEX IF NOT EXISTS idx_spaces_members_user ON workspace_members(user_id);
`);
    // Older standalone databases (pre-Spaces) lack these columns.
    ensureColumn('workspaces', 'archived_at', 'TEXT');
    ensureColumn('users', 'workspace_ids', "TEXT NOT NULL DEFAULT '[]'");
    ensureColumn('users', 'sso_sub', 'TEXT');
    ensureColumn('slugs', 'redirect_to', 'TEXT');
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

  function listUserWorkspaces(userId) {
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
    return getUser(db.prepare('SELECT id FROM users WHERE email = ?').get(normalized)?.id);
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

  function createOidcState({ stateHash, nonce, codeVerifier, redirectTo, bindingHash = null, createdAt, expiresAt }) {
    db.prepare(
      `INSERT INTO spaces_oidc_states (state_hash, nonce, code_verifier, binding_hash, redirect_to, created_at, expires_at, used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`
    ).run(stateHash, nonce, codeVerifier, bindingHash, redirectTo ?? '/', createdAt, expiresAt);
    return {
      state_hash: stateHash,
      nonce,
      code_verifier: codeVerifier,
      binding_hash: bindingHash,
      redirect_to: redirectTo ?? '/',
      created_at: createdAt,
      expires_at: expiresAt,
      used_at: null,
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

  function listAuditEvents(workspaceId, { limit = 100 } = {}) {
    const n = Math.min(Math.max(Math.floor(Number(limit) || 100), 1), 1000);
    const rows = db.prepare(
      'SELECT * FROM audit WHERE workspace_id = ? ORDER BY created_at DESC, id DESC LIMIT ?'
    ).all(workspaceId, n);
    return rows.map(metadataOut);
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
    getMembership,
    addMember,
    listUserWorkspaces,
    getUser,
    getUserByEmail,
    getUserByGoogleSub,
    upsertUser,
    createSession,
    getSession,
    revokeSession,
    touchSession,
    createOidcState,
    consumeOidcState,
    pruneOidcStates,
    consumeSsoJti,
    pruneSsoJtis,
    hitRateLimit,
    pruneRateLimits,
    listAuditEvents,
  };
}
