// In-memory Spaces store for unit tests. Mirrors the Firestore/SQLite contract:
// workspaces/{wid}, slugs/{slug}, workspaces/{wid}/members/{uid},
// users/{uid}.workspace_ids, spaces_sessions, spaces_oidc_states and
// workspaces/{wid}/audit rows. No persistence.

import { HttpError, nowIso } from './core.mjs';
import {
  isAdminRole,
  normalizeWorkspaceCreate,
  normalizeWorkspaceRename,
  SPACES_ROLE_SET,
  userIdForGoogleSub,
  workspaceOut,
} from './spaces-core.mjs';

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

export function createMemorySpacesStore({ now = nowIso } = {}) {
  const workspaces = new Map();
  const slugs = new Map();
  const members = new Map();
  const users = new Map();
  const userEmails = new Map();
  const sessions = new Map();
  const oidcStates = new Map();
  const audits = new Map(); // id -> row
  const ssoJtis = new Map(); // jti -> expires_at ISO
  const rateLimits = new Map(); // key -> { window_start, count }

  const memberKey = (wid, uid) => `${wid}\u0000${uid}`;

  function membershipRow(wid, uid, row) {
    return { workspace_id: wid, user_id: uid, ...row };
  }

  function addAuditRow({
    id, workspaceId, actor, action, target, outcome = 'ok', ip = null, requestId = null, metadata = null, now: at,
  }) {
    const row = {
      id,
      workspace_id: workspaceId,
      actor: actor ?? null,
      action,
      target: target ?? null,
      outcome,
      ip,
      request_id: requestId,
      metadata: metadata ?? null,
      created_at: at,
    };
    audits.set(id, row);
    return clone(row);
  }

  async function init() {}

  async function close() {}

  async function getWorkspaceById(id) {
    const row = workspaces.get(id);
    return row ? workspaceOut({ id, ...row }) : null;
  }

  async function resolveWorkspace(ref) {
    if (!ref) return null;
    const slugRow = slugs.get(String(ref));
    const wid = slugRow ? slugRow.workspace_id : String(ref);
    return getWorkspaceById(wid);
  }

  async function getSlug(ref) {
    const row = slugs.get(String(ref));
    return row ? { slug: String(ref), ...clone(row) } : null;
  }

  async function createWorkspace({
    id, name, slug, actor = null, ownerUserId = null, now: at = now(), ip = null, requestId = null, auditId = null,
  }) {
    const norm = normalizeWorkspaceCreate({ name, slug });
    if (slugs.has(norm.slug)) {
      throw new HttpError(409, `Workspace slug already exists: ${norm.slug}`, undefined, 'slug_taken');
    }
    if (workspaces.has(id)) {
      throw new HttpError(409, `Workspace already exists: ${id}`, undefined, 'workspace_exists');
    }
    const wsRow = {
      name: norm.name,
      slug: norm.slug,
      created_by: actor,
      created_at: at,
      archived_at: null,
    };
    workspaces.set(id, wsRow);
    slugs.set(norm.slug, { workspace_id: id, created_at: at });
    if (ownerUserId) {
      members.set(memberKey(id, ownerUserId), {
        role: 'owner',
        created_at: at,
        user_id: ownerUserId,
        workspace_id: id,
      });
      const user = users.get(ownerUserId);
      if (user) {
        const ids = Array.isArray(user.workspace_ids) ? [...user.workspace_ids] : [];
        if (!ids.includes(id)) {
          ids.push(id);
          users.set(ownerUserId, { ...user, workspace_ids: ids });
        }
      }
    }
    const audit = addAuditRow({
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
    return { workspace: workspaceOut({ id, ...wsRow }, ownerUserId ? 'owner' : null), audit };
  }

  async function renameWorkspace(workspaceId, {
    name, slug, actor = null, now: at = now(), ip = null, requestId = null, auditId = null,
  }) {
    const current = workspaces.get(workspaceId);
    if (!current) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
    const norm = normalizeWorkspaceRename({ name, slug });
    const oldSlug = current.slug;
    if (norm.slug !== oldSlug) {
      const target = slugs.get(norm.slug);
      if (target && target.workspace_id !== workspaceId) {
        throw new HttpError(409, `Workspace slug already exists: ${norm.slug}`, undefined, 'slug_taken');
      }
      const oldRow = slugs.get(oldSlug);
      if (oldRow && oldRow.workspace_id === workspaceId) {
        // Keep the old slug as a one-hop redirect to the new slug; a new
        // workspace cannot silently take it (create checks slugs first).
        slugs.set(oldSlug, { ...oldRow, redirect_to: norm.slug });
      }
      slugs.set(norm.slug, { workspace_id: workspaceId, created_at: at });
    }
    const next = { ...current, name: norm.name, slug: norm.slug };
    workspaces.set(workspaceId, next);
    const audit = addAuditRow({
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
    return { workspace: workspaceOut({ id: workspaceId, ...next }), old_name: current.name, old_slug: oldSlug, audit };
  }

  async function getMembership(workspaceId, userId) {
    const row = members.get(memberKey(workspaceId, userId));
    return row ? membershipRow(workspaceId, userId, row) : null;
  }

  async function addMember(workspaceId, userId, role, at = now()) {
    if (!SPACES_ROLE_SET.has(role)) throw new HttpError(400, `Invalid member role: ${role}`);
    const key = memberKey(workspaceId, userId);
    if (members.has(key)) return membershipRow(workspaceId, userId, members.get(key));
    const row = { role, created_at: at, user_id: userId, workspace_id: workspaceId };
    members.set(key, row);
    const user = users.get(userId);
    if (user) {
      const ids = Array.isArray(user.workspace_ids) ? [...user.workspace_ids] : [];
      if (!ids.includes(workspaceId)) {
        ids.push(workspaceId);
        users.set(userId, { ...user, workspace_ids: ids });
      }
    }
    return membershipRow(workspaceId, userId, row);
  }

  async function listUserWorkspaces(userId) {
    const user = users.get(userId);
    if (!user) return [];
    let ids = Array.isArray(user.workspace_ids) ? [...user.workspace_ids] : [];
    // Reconcile memberships written directly into the shared tree by another service.
    const missing = [];
    for (const row of members.values()) {
      if (row.user_id === userId && !ids.includes(row.workspace_id) && !missing.includes(row.workspace_id)) {
        missing.push(row.workspace_id);
      }
    }
    if (missing.length) {
      ids = [...ids, ...missing];
      users.set(userId, { ...user, workspace_ids: ids });
    }
    const out = [];
    for (const wid of ids) {
      const member = members.get(memberKey(wid, userId));
      const ws = workspaces.get(wid);
      if (!member || !ws) continue;
      out.push({
        workspace_id: wid,
        role: member.role,
        created_at: member.created_at ?? null,
        workspace: { id: wid, ...ws },
      });
    }
    out.sort((a, b) => String(a.workspace.name || '').localeCompare(String(b.workspace.name || '')));
    return out;
  }

  async function getUser(userId) {
    const row = users.get(userId);
    return row ? clone({ id: userId, ...row }) : null;
  }

  async function getUserByEmail(email) {
    const normalized = String(email || '').trim().toLowerCase();
    const lock = userEmails.get(normalized);
    if (!lock) return null;
    return getUser(lock.user_id);
  }

  async function getUserByGoogleSub(googleSub) {
    const value = String(googleSub);
    const direct = users.get(userIdForGoogleSub(value));
    if (direct && direct.google_sub === value) return clone({ id: userIdForGoogleSub(value), ...direct });
    for (const [id, row] of users) {
      if (row.google_sub === value) return clone({ id, ...row });
    }
    return null;
  }

  async function upsertUser({ googleSub, email, name = null, now: at = now() }) {
    if (!googleSub) throw new HttpError(400, 'google_sub is required');
    const gsub = String(googleSub);
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) throw new HttpError(400, 'email is required');
    let existingId = null;
    let existing = null;
    const directId = userIdForGoogleSub(gsub);
    if (users.has(directId)) {
      existingId = directId;
      existing = users.get(directId);
    }
    if (!existing) {
      for (const [id, row] of users) {
        if (row.google_sub === gsub) {
          existingId = id;
          existing = row;
          break;
        }
      }
    }
    if (!existing) {
      const emailLock = userEmails.get(normalized);
      if (emailLock && users.has(emailLock.user_id)) {
        const owner = users.get(emailLock.user_id);
        if (owner.google_sub && owner.google_sub !== gsub) {
          throw new HttpError(409, 'Email already belongs to another user', undefined, 'email_taken');
        }
        existingId = emailLock.user_id;
        existing = owner;
      }
    }
    if (existing) {
      const emailLock = userEmails.get(normalized);
      if (emailLock && emailLock.user_id !== existingId) {
        throw new HttpError(409, 'Email already belongs to another user', undefined, 'email_taken');
      }
      if (existing.google_sub && existing.google_sub !== gsub) {
        throw new HttpError(409, 'Email already belongs to another user', undefined, 'email_taken');
      }
      const oldEmail = existing.email ? String(existing.email).toLowerCase() : null;
      const row = {
        ...existing,
        google_sub: gsub,
        email: normalized,
        name: name ?? existing.name ?? null,
        last_login_at: at,
      };
      users.set(existingId, row);
      userEmails.set(normalized, { user_id: existingId, email: normalized, created_at: at });
      if (oldEmail && oldEmail !== normalized && userEmails.get(oldEmail)?.user_id === existingId) {
        userEmails.delete(oldEmail);
      }
      return clone({ id: existingId, ...row });
    }
    const id = directId;
    const row = {
      google_sub: gsub,
      email: normalized,
      name: name ?? null,
      created_at: at,
      last_login_at: at,
      workspace_ids: [],
    };
    users.set(id, row);
    userEmails.set(normalized, { user_id: id, email: normalized, created_at: at });
    return clone({ id, ...row });
  }

  async function createSession({ idHash, userId, csrfToken, createdAt, expiresAt }) {
    const row = {
      user_id: userId,
      csrf_token: csrfToken,
      created_at: createdAt,
      expires_at: expiresAt,
      revoked_at: null,
      last_seen_at: null,
    };
    sessions.set(idHash, row);
    return { id_hash: idHash, ...clone(row) };
  }

  async function getSession(idHash) {
    const row = sessions.get(idHash);
    return row ? { id_hash: idHash, ...clone(row) } : null;
  }

  async function revokeSession(idHash, { now: at = now() } = {}) {
    const row = sessions.get(idHash);
    if (!row) return null;
    const next = { ...row, revoked_at: row.revoked_at ?? at };
    sessions.set(idHash, next);
    return { id_hash: idHash, ...clone(next) };
  }

  async function touchSession(idHash, { now: at = now() } = {}) {
    const row = sessions.get(idHash);
    if (!row) return;
    sessions.set(idHash, { ...row, last_seen_at: at });
  }

  async function createOidcState({ stateHash, nonce, codeVerifier, redirectTo, bindingHash = null, createdAt, expiresAt }) {
    const row = {
      nonce,
      code_verifier: codeVerifier,
      binding_hash: bindingHash,
      redirect_to: redirectTo ?? '/',
      created_at: createdAt,
      expires_at: expiresAt,
      used_at: null,
    };
    oidcStates.set(stateHash, row);
    return { state_hash: stateHash, ...clone(row) };
  }

  async function consumeOidcState(stateHash, { now: at = now() } = {}) {
    const row = oidcStates.get(stateHash);
    if (!row || row.used_at || String(row.expires_at) <= at) return null;
    oidcStates.delete(stateHash);
    return { state_hash: stateHash, ...clone(row) };
  }

  async function pruneOidcStates({ now: at = now() } = {}) {
    let removed = 0;
    for (const [key, row] of oidcStates) {
      if (row.used_at || String(row.expires_at) <= at) {
        oidcStates.delete(key);
        removed += 1;
      }
    }
    return { removed };
  }

  async function consumeSsoJti(jti, { expiresAt = null, now: at = now() } = {}) {
    const key = String(jti || '');
    if (!key) return false;
    const existing = ssoJtis.get(key);
    if (existing && String(existing) > at) return false;
    if (existing) ssoJtis.delete(key);
    ssoJtis.set(key, expiresAt ? String(expiresAt) : at);
    return true;
  }

  async function pruneSsoJtis({ now: at = now() } = {}) {
    let removed = 0;
    for (const [key, expiresAt] of ssoJtis) {
      if (String(expiresAt) <= at) {
        ssoJtis.delete(key);
        removed += 1;
      }
    }
    return { removed };
  }

  // Shared fixed-window limiter contract (SQLite/Firestore are the real shared
  // stores; memory exists so unit tests exercise the same code path).
  async function hitRateLimit({ key, windowMs, max, now: at = now() }) {
    const nowMs = Date.parse(at);
    const row = rateLimits.get(key);
    let windowStart = row ? Number(row.window_start) : nowMs;
    let count = row ? Number(row.count || 0) : 0;
    if (!row || nowMs - windowStart >= windowMs) {
      windowStart = nowMs;
      count = 0;
    }
    if (count >= max) {
      return {
        allowed: false,
        retryAfter: Math.max(1, Math.ceil((windowStart + windowMs - nowMs) / 1000)),
        count,
      };
    }
    count += 1;
    rateLimits.set(key, { window_start: windowStart, count });
    return { allowed: true, retryAfter: 0, count };
  }

  async function listAuditEvents(workspaceId, { limit = 100 } = {}) {
    const n = Math.min(Math.max(Math.floor(Number(limit) || 100), 1), 1000);
    return [...audits.values()]
      .filter((row) => row.workspace_id === workspaceId)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))
        || String(b.id).localeCompare(String(a.id)))
      .slice(0, n)
      .map(clone);
  }

  return {
    kind: 'memory',
    init,
    close,
    resolveWorkspace,
    getSlug,
    getWorkspaceById,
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
    listAuditEvents,
  };
}
