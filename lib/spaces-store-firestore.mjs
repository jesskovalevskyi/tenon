// Firestore storage for Tenon Spaces M0.1.
//
// Shares the Tenon workspace tree: workspaces/{wid}, slugs/{slug},
// workspaces/{wid}/members/{uid}, users/{uid}.workspace_ids, user_emails/{email}.
// Spaces-only auth state lives in spaces_sessions/ and spaces_oidc_states/ so it
// never collides with tenon or Workforce host-only sessions. Audit rows go to
// workspaces/{wid}/audit/{id} (outline §2, delivery plan M0.1).

import { HttpError, nowIso, sha256Hex } from './core.mjs';
import {
  normalizeWorkspaceCreate,
  normalizeWorkspaceRename,
  SPACES_ROLE_SET,
  userIdForGoogleSub,
  workspaceOut,
} from './spaces-core.mjs';

function normalizeUndefined(value) {
  if (value === undefined) return null;
  if (Array.isArray(value)) return value.map(normalizeUndefined);
  if (value instanceof Date) return value;
  if (value && typeof value === 'object') {
    if (typeof value.toDate === 'function') return value;
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = normalizeUndefined(v);
    return out;
  }
  return value;
}

let clientFactoryOverride = null;
export function setSpacesFirestoreClientFactory(fn) {
  clientFactoryOverride = fn;
}

export function resolveSpacesFirestoreDatabaseId(env = process.env) {
  const value = typeof env?.SPACES_FIRESTORE_DATABASE === 'string'
    ? env.SPACES_FIRESTORE_DATABASE.trim()
    : '';
  return value || '(default)';
}

async function loadClient({ projectId, databaseId }) {
  if (clientFactoryOverride) return clientFactoryOverride({ projectId, databaseId });
  const mod = await import('@google-cloud/firestore');
  const Firestore = mod.Firestore || mod.default;
  return new Firestore({ projectId, databaseId });
}

export function createFirestoreSpacesStore({
  client = null,
  projectId = null,
  databaseId = resolveSpacesFirestoreDatabaseId(),
  now = nowIso,
} = {}) {
  if (databaseId !== '(default)') {
    throw new Error(
      `SPACES_FIRESTORE_DATABASE must be (default) for the shared Tenon workspace tree; got ${databaseId}`
    );
  }
  let db = client;
  let paths;
  let col;
  let refFor;

  function setup() {
    if (!db) return;
    paths = {
      workspace: (wid) => `workspaces/${wid}`,
      slug: (slug) => `slugs/${slug}`,
      member: (wid, uid) => `workspaces/${wid}/members/${uid}`,
      audit: (wid, id) => `workspaces/${wid}/audit/${id}`,
      user: (uid) => `users/${uid}`,
      userEmail: (email) => `user_emails/${email}`,
      session: (idHash) => `spaces_sessions/${idHash}`,
      oidcState: (stateHash) => `spaces_oidc_states/${stateHash}`,
      ssoJti: (jti) => `spaces_sso_jti/${sha256Hex(jti)}`,
      rateLimit: (key) => `spaces_rate_limits/${sha256Hex(key)}`,
    };
    refFor = (path) => {
      const parts = path.split('/');
      const id = parts.pop();
      return db.collection(parts.join('/')).doc(id);
    };
    col = {
      workspaces: () => db.collection('workspaces'),
      users: () => db.collection('users'),
      audit: (wid) => db.collection(`workspaces/${wid}/audit`),
      oidcStates: () => db.collection('spaces_oidc_states'),
      ssoJtis: () => db.collection('spaces_sso_jti'),
      rateLimits: () => db.collection('spaces_rate_limits'),
    };
  }

  async function init() {
    if (!db) db = await loadClient({ projectId, databaseId });
    setup();
    await db.collection('workspaces').limit(1).get();
  }

  async function readDoc(tx, path) {
    const ref = refFor(path);
    const snap = tx ? await tx.get(ref) : await ref.get();
    if (!snap.exists) return null;
    return { id: snap.id, data: snap.data() };
  }

  async function workspaceById(id) {
    const raw = await readDoc(null, paths.workspace(id));
    if (!raw) return null;
    return workspaceOut({ id: raw.id, ...raw.data });
  }

  async function resolveWorkspace(ref) {
    if (!ref) return null;
    const slugRaw = await readDoc(null, paths.slug(String(ref)));
    const wid = slugRaw && slugRaw.data.workspace_id ? slugRaw.data.workspace_id : String(ref);
    return workspaceById(wid);
  }

  async function getSlug(ref) {
    if (!ref) return null;
    const raw = await readDoc(null, paths.slug(String(ref)));
    return raw ? { slug: String(ref), ...raw.data } : null;
  }

  function auditRow({
    id, workspaceId, actor, action, target, outcome = 'ok', ip = null, requestId = null, metadata = null, now: at,
  }) {
    return normalizeUndefined({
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
    });
  }

  async function createWorkspace({
    id, name, slug, actor = null, ownerUserId = null, now: at = now(), ip = null, requestId = null, auditId = null,
  }) {
    const norm = normalizeWorkspaceCreate({ name, slug });
    const rowId = auditId || `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const result = await db.runTransaction(async (tx) => {
      const slugRaw = await readDoc(tx, paths.slug(norm.slug));
      if (slugRaw) {
        throw new HttpError(409, `Workspace slug already exists: ${norm.slug}`, undefined, 'slug_taken');
      }
      const existing = await readDoc(tx, paths.workspace(id));
      if (existing) {
        throw new HttpError(409, `Workspace already exists: ${id}`, undefined, 'workspace_exists');
      }
      const userRaw = ownerUserId ? await readDoc(tx, paths.user(ownerUserId)) : null;
      const wsRow = {
        name: norm.name,
        slug: norm.slug,
        created_by: actor,
        created_at: at,
      };
      const audit = auditRow({
        id: rowId,
        workspaceId: id,
        actor,
        action: 'workspace.create',
        target: id,
        ip,
        requestId,
        metadata: { name: norm.name, slug: norm.slug },
        now: at,
      });
      tx.set(refFor(paths.workspace(id)), normalizeUndefined(wsRow));
      tx.set(refFor(paths.slug(norm.slug)), { workspace_id: id, created_at: at });
      if (ownerUserId) {
        tx.set(refFor(paths.member(id, ownerUserId)), {
          role: 'owner',
          created_at: at,
          user_id: ownerUserId,
          workspace_id: id,
        });
        if (userRaw) {
          const ids = Array.isArray(userRaw.data.workspace_ids) ? [...userRaw.data.workspace_ids] : [];
          if (!ids.includes(id)) tx.update(refFor(paths.user(ownerUserId)), { workspace_ids: [...ids, id] });
        }
      }
      tx.set(refFor(paths.audit(id, rowId)), audit);
      return { workspace: workspaceOut({ id, ...wsRow }, ownerUserId ? 'owner' : null), audit };
    });
    return result;
  }

  async function renameWorkspace(workspaceId, {
    name, slug, actor = null, now: at = now(), ip = null, requestId = null, auditId = null,
  }) {
    const norm = normalizeWorkspaceRename({ name, slug });
    const rowId = auditId || `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const result = await db.runTransaction(async (tx) => {
      const wsRaw = await readDoc(tx, paths.workspace(workspaceId));
      if (!wsRaw) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
      const current = { id: wsRaw.id, ...wsRaw.data };
      const oldSlug = current.slug;
      const targetSlugRaw = norm.slug !== oldSlug ? await readDoc(tx, paths.slug(norm.slug)) : null;
      const oldSlugRaw = oldSlug && oldSlug !== norm.slug ? await readDoc(tx, paths.slug(oldSlug)) : null;
      if (targetSlugRaw && targetSlugRaw.data.workspace_id !== workspaceId) {
        throw new HttpError(409, `Workspace slug already exists: ${norm.slug}`, undefined, 'slug_taken');
      }
      const audit = auditRow({
        id: rowId,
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
      if (norm.slug !== oldSlug) {
        if (oldSlugRaw && oldSlugRaw.data.workspace_id === workspaceId) {
          // Keep a redirect row so old links resolve to the new slug and no
          // other workspace can silently claim it.
          tx.set(refFor(paths.slug(oldSlug)), {
            ...oldSlugRaw.data,
            redirect_to: norm.slug,
          });
        }
        tx.set(refFor(paths.slug(norm.slug)), { workspace_id: workspaceId, created_at: at });
      }
      tx.update(refFor(paths.workspace(workspaceId)), { name: norm.name, slug: norm.slug });
      tx.set(refFor(paths.audit(workspaceId, rowId)), audit);
      return {
        workspace: workspaceOut({ ...current, name: norm.name, slug: norm.slug }),
        old_name: current.name,
        old_slug: oldSlug,
        audit,
      };
    });
    return result;
  }

  async function getMembership(workspaceId, userId) {
    const raw = await readDoc(null, paths.member(workspaceId, userId));
    if (!raw) return null;
    return { workspace_id: workspaceId, user_id: userId, ...raw.data };
  }

  async function addMember(workspaceId, userId, role, at = now()) {
    if (!SPACES_ROLE_SET.has(role)) throw new HttpError(400, `Invalid member role: ${role}`);
    return db.runTransaction(async (tx) => {
      const existing = await readDoc(tx, paths.member(workspaceId, userId));
      if (existing) return { workspace_id: workspaceId, user_id: userId, ...existing.data };
      const userRaw = await readDoc(tx, paths.user(userId));
      const row = { role, created_at: at, user_id: userId, workspace_id: workspaceId };
      tx.set(refFor(paths.member(workspaceId, userId)), row);
      if (userRaw) {
        const ids = Array.isArray(userRaw.data.workspace_ids) ? [...userRaw.data.workspace_ids] : [];
        if (!ids.includes(workspaceId)) {
          tx.update(refFor(paths.user(userId)), { workspace_ids: [...ids, workspaceId] });
        }
      }
      return row;
    });
  }

  async function listUserWorkspaces(userId) {
    const userRaw = await readDoc(null, paths.user(userId));
    if (!userRaw) return [];
    let ids = Array.isArray(userRaw.data.workspace_ids) ? [...userRaw.data.workspace_ids] : [];
    try {
      const snap = await db.collectionGroup('members').where('user_id', '==', userId).get();
      const missing = [];
      for (const d of snap.docs) {
        let wid = d.data && d.data.workspace_id;
        if (!wid && d.ref && d.ref.parent && d.ref.parent.parent) wid = d.ref.parent.parent.id;
        if (wid && !ids.includes(wid) && !missing.includes(wid)) missing.push(wid);
      }
      if (missing.length) {
        ids = [...ids, ...missing];
        await refFor(paths.user(userId)).update({ workspace_ids: ids });
      }
    } catch {
      // Collection-group index may not be deployed yet; the denormalized index is enough.
    }
    const out = [];
    for (const wid of ids) {
      const [memberRaw, wsRaw] = await Promise.all([
        readDoc(null, paths.member(wid, userId)),
        readDoc(null, paths.workspace(wid)),
      ]);
      if (!memberRaw || !wsRaw) continue;
      out.push({
        workspace_id: wid,
        role: memberRaw.data.role,
        created_at: memberRaw.data.created_at ?? null,
        workspace: workspaceOut({ id: wsRaw.id, ...wsRaw.data }),
      });
    }
    out.sort((a, b) => String(a.workspace.name || '').localeCompare(String(b.workspace.name || '')));
    return out;
  }

  async function getUser(userId) {
    const raw = await readDoc(null, paths.user(userId));
    return raw ? { id: raw.id, ...raw.data } : null;
  }

  async function getUserByEmail(email) {
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) return null;
    const lock = await readDoc(null, paths.userEmail(normalized));
    if (lock && lock.data.user_id) return getUser(lock.data.user_id);
    const snap = await db.collection('users').where('email', '==', normalized).limit(1).get();
    if (snap.empty) return null;
    const d = snap.docs[0];
    return { id: d.id, ...d.data() };
  }

  async function getUserByGoogleSub(googleSub) {
    const value = String(googleSub);
    const direct = await getUser(userIdForGoogleSub(value));
    if (direct && direct.google_sub === value) return direct;
    const snap = await db.collection('users').where('google_sub', '==', value).limit(1).get();
    if (snap.empty) return null;
    const d = snap.docs[0];
    return { id: d.id, ...d.data() };
  }

  async function upsertUser({ googleSub, email, name = null, now: at = now() }) {
    if (!googleSub) throw new HttpError(400, 'google_sub is required');
    const gsub = String(googleSub);
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) throw new HttpError(400, 'email is required');
    const candidateId = userIdForGoogleSub(gsub);
    return db.runTransaction(async (tx) => {
      async function findUserByField(field, value) {
        const snap = await tx.get(db.collection('users').where(field, '==', value).limit(1));
        if (snap.empty) return null;
        const d = snap.docs[0];
        return { id: d.id, data: d.data() };
      }
      let existing = await findUserByField('google_sub', gsub);
      if (!existing) {
        const candidate = await readDoc(tx, paths.user(candidateId));
        if (candidate) existing = { id: candidate.id, data: candidate.data };
      }
      const emailLock = await readDoc(tx, paths.userEmail(normalized));
      const emailOwnerId = emailLock?.data?.user_id ?? null;
      let emailOwner = null;
      if (emailOwnerId) emailOwner = await readDoc(tx, paths.user(emailOwnerId));
      let targetId = null;
      let targetData = null;
      if (existing) {
        targetId = existing.id;
        targetData = existing.data;
        if (emailOwnerId && emailOwnerId !== targetId) {
          throw new HttpError(409, 'Email already belongs to another user', undefined, 'email_taken');
        }
        if (targetData.google_sub && targetData.google_sub !== gsub) {
          throw new HttpError(409, 'Email already belongs to another user', undefined, 'email_taken');
        }
      } else if (emailOwner) {
        targetId = emailOwner.id;
        targetData = emailOwner.data;
        if (targetData.google_sub && targetData.google_sub !== gsub) {
          throw new HttpError(409, 'Email already belongs to another user', undefined, 'email_taken');
        }
      }
      const oldEmail = targetData?.email ? String(targetData.email).toLowerCase() : null;
      const oldLock = targetId && oldEmail && oldEmail !== normalized
        ? await readDoc(tx, paths.userEmail(oldEmail))
        : null;
      let row;
      if (targetId) {
        row = {
          ...targetData,
          google_sub: targetData.google_sub ?? gsub,
          email: normalized,
          name: name ?? targetData.name ?? null,
          last_login_at: at,
        };
        tx.set(refFor(paths.user(targetId)), normalizeUndefined(row));
      } else {
        targetId = candidateId;
        row = {
          google_sub: gsub,
          email: normalized,
          name: name ?? null,
          created_at: at,
          last_login_at: at,
          workspace_ids: [],
        };
        tx.set(refFor(paths.user(targetId)), normalizeUndefined(row));
      }
      tx.set(refFor(paths.userEmail(normalized)), { user_id: targetId, email: normalized, created_at: at });
      if (oldLock && oldLock.data.user_id === targetId) tx.delete(refFor(paths.userEmail(oldEmail)));
      return { id: targetId, ...row };
    });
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
    await refFor(paths.session(idHash)).set(row);
    return { id_hash: idHash, ...row };
  }

  async function getSession(idHash) {
    const raw = await readDoc(null, paths.session(idHash));
    return raw ? { id_hash: idHash, ...raw.data } : null;
  }

  async function revokeSession(idHash, { now: at = now() } = {}) {
    const raw = await readDoc(null, paths.session(idHash));
    if (!raw) return null;
    await refFor(paths.session(idHash)).update({ revoked_at: raw.data.revoked_at ?? at });
    return { id_hash: idHash, ...raw.data, revoked_at: raw.data.revoked_at ?? at };
  }

  async function touchSession(idHash, { now: at = now() } = {}) {
    const raw = await readDoc(null, paths.session(idHash));
    if (!raw) return;
    await refFor(paths.session(idHash)).update({ last_seen_at: at });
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
    await refFor(paths.oidcState(stateHash)).set(row);
    return { state_hash: stateHash, ...row };
  }

  async function consumeOidcState(stateHash, { now: at = now() } = {}) {
    return db.runTransaction(async (tx) => {
      const raw = await readDoc(tx, paths.oidcState(stateHash));
      if (!raw) return null;
      if (raw.data.used_at) return null;
      if (String(raw.data.expires_at) <= at) return null;
      tx.delete(refFor(paths.oidcState(stateHash)));
      return { state_hash: stateHash, ...raw.data };
    });
  }

  async function pruneOidcStates({ now: at = now(), limit = 200 } = {}) {
    const snap = await col.oidcStates().where('expires_at', '<=', at).limit(limit).get();
    if (snap.empty) return { removed: 0 };
    const batch = db.batch();
    for (const d of snap.docs) batch.delete(d.ref);
    await batch.commit();
    return { removed: snap.docs.length };
  }

  async function consumeSsoJti(jti, { expiresAt = null, now: at = now() } = {}) {
    const key = String(jti || '');
    if (!key) return false;
    const ref = refFor(paths.ssoJti(key));
    const expiry = expiresAt ? String(expiresAt) : at;
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists) {
        const existing = snap.data() || {};
        if (String(existing.expires_at || '') > at) return false;
      }
      tx.set(ref, { jti_hash: sha256Hex(key), expires_at: expiry });
      return true;
    });
  }

  async function pruneSsoJtis({ now: at = now(), limit = 200 } = {}) {
    const snap = await col.ssoJtis().where('expires_at', '<=', at).limit(limit).get();
    if (snap.empty) return { removed: 0 };
    const batch = db.batch();
    for (const d of snap.docs) batch.delete(d.ref);
    await batch.commit();
    return { removed: snap.docs.length };
  }

  // Shared fixed-window limiter in Firestore, keyed by sha256(identity). Both
  // Cloud Run instances contend on the same document inside a transaction.
  async function hitRateLimit({ key, windowMs, max, now: at = now() }) {
    const nowMs = Date.parse(at);
    const ref = refFor(paths.rateLimit(key));
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const d = snap.exists ? (snap.data() || {}) : null;
      let windowStart = d ? Number(d.window_start) : nowMs;
      let count = d ? Number(d.count || 0) : 0;
      if (!d || nowMs - windowStart >= windowMs) {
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
      tx.set(ref, {
        key_hash: sha256Hex(key),
        window_start: windowStart,
        count,
        expiresAt: new Date(windowStart + windowMs * 2),
      });
      return { allowed: true, retryAfter: 0, count };
    });
  }

  async function pruneRateLimits({ now: at = now(), limit = 500 } = {}) {
    const cutoff = new Date(at);
    const snap = await col.rateLimits().where('expiresAt', '<', cutoff).limit(limit).get();
    if (snap.empty) return 0;
    const batch = db.batch();
    for (const d of snap.docs) batch.delete(d.ref);
    await batch.commit();
    return snap.docs.length;
  }

  async function listAuditEvents(workspaceId, { limit = 100 } = {}) {
    const n = Math.min(Math.max(Math.floor(Number(limit) || 100), 1), 1000);
    const snap = await col.audit(workspaceId).orderBy('created_at', 'desc').limit(n).get();
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  }

  async function close() {}

  return {
    kind: 'firestore',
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
