// Firestore storage for Tenon Spaces M0.1.
//
// Shares the Tenon workspace tree: workspaces/{wid}, slugs/{slug},
// workspaces/{wid}/members/{uid}, users/{uid}.workspace_ids, user_emails/{email}.
// Spaces-only auth state lives in spaces_sessions/ and spaces_oidc_states/ so it
// never collides with tenon or Workforce host-only sessions. Audit rows go to
// workspaces/{wid}/audit/{id} (outline §2, delivery plan M0.1).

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
      invite: (wid, iid) => `workspaces/${wid}/invites/${iid}`,
      inviteLock: (wid, emailHash) => `workspaces/${wid}/invite_locks/${emailHash}`,
      audit: (wid, id) => `workspaces/${wid}/audit/${id}`,
      exportRecord: (wid, id) => `workspaces/${wid}/exports/${id}`,
      workspaceAudit: (wid) => `workspace_audit/${wid}`,
      stateSummary: (wid) => `workspaces/${wid}/state/summary`,
      workforceSummary: (wid) => `workspaces/${wid}/state/workforce_summary`,
      user: (uid) => `users/${uid}`,
      userEmail: (email) => `user_emails/${email}`,
      workspaceKey: (id) => `workspace_keys/${id}`,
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
      members: (wid) => db.collection(`workspaces/${wid}/members`),
      invites: (wid) => db.collection(`workspaces/${wid}/invites`),
      audit: (wid) => db.collection(`workspaces/${wid}/audit`),
      exports: (wid) => db.collection(`workspaces/${wid}/exports`),
      inviteLocks: (wid) => db.collection(`workspaces/${wid}/invite_locks`),
      workspaceAudit: () => db.collection('workspace_audit'),
      goals: (wid) => db.collection(`workspaces/${wid}/goals`),
      employees: (wid) => db.collection(`workspaces/${wid}/employees`),
      sessions: () => db.collection('spaces_sessions'),
      tenonSessions: () => db.collection('sessions'),
      wfSessions: () => db.collection('wf_sessions'),
      apiKeys: () => db.collection('api_keys'),
      wfApiKeys: () => db.collection('workforce_api_keys'),
      workspaceKeys: () => db.collection('workspace_keys'),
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

  async function queryDocs(tx, query) {
    const snap = tx ? await tx.get(query) : await query.get();
    return snap.docs.map((d) => ({ id: d.id, data: d.data(), ref: d.ref }));
  }

  function ownerFieldsFromList(owners, now) {
    const list = Array.isArray(owners) ? owners : [];
    const ids = list.map((o) => o.user_id).filter(Boolean);
    const emails = list.map((o) => (o.email ? String(o.email).toLowerCase() : null));
    return {
      owner_user_id: ids[0] ?? null,
      owner_user_ids: ids,
      owner_emails: emails,
      owner_backfilled_at: now,
    };
  }

  async function ownerListWithEmailsTx(tx, ownerDocs, now) {
    const owners = [];
    const seen = new Set();
    for (const d of ownerDocs) {
      const uid = d.data?.user_id || d.id;
      if (!uid || seen.has(uid)) continue;
      seen.add(uid);
      const userRaw = await readDoc(tx, paths.user(uid));
      owners.push({ user_id: uid, email: userRaw?.data?.email ?? null });
    }
    return owners;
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
        owner_user_id: ownerUserId ?? null,
        owner_user_ids: ownerUserId ? [ownerUserId] : [],
        owner_emails: [ownerUserId && userRaw?.data?.email ? String(userRaw.data.email).toLowerCase() : null].filter((e) => e !== null),
        owner_backfilled_at: at,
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
      assertWorkspaceRenameAllowed(current, norm.slug);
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

  async function archiveWorkspace(workspaceId, {
    actor = null, now: at = now(), ip = null, requestId = null, auditId = null,
  } = {}) {
    const baseAuditId = auditId || `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    return db.runTransaction(async (tx) => {
      const wsRaw = await readDoc(tx, paths.workspace(workspaceId));
      if (!wsRaw) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
      if (wsRaw.data.archived_at) {
        throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
      }
      const invitesSnap = await tx.get(col.invites(workspaceId));
      const pending = invitesSnap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .filter((row) => (
          row.status === 'pending'
          && !row.accepted_at
          && !row.revoked_at
          && !row.expired_at
          && !inviteIsExpired(row, at)
        ));
      const locks = [];
      for (const row of pending) {
        const emailHash = sha256Hex(String(row.email || '').trim().toLowerCase());
        locks.push({ emailHash, raw: await readDoc(tx, paths.inviteLock(workspaceId, emailHash)) });
      }
      tx.update(refFor(paths.workspace(workspaceId)), { archived_at: at });
      pending.forEach((row, index) => {
        tx.update(refFor(paths.invite(workspaceId, row.id)), { revoked_at: at, status: 'revoked' });
        const lock = locks[index];
        if (lock && lock.raw && lock.raw.data.invite_id === row.id) {
          tx.delete(refFor(paths.inviteLock(workspaceId, lock.emailHash)));
        }
        tx.set(refFor(paths.audit(workspaceId, `${baseAuditId}_r${index}`)), auditRow({
          id: `${baseAuditId}_r${index}`,
          workspaceId,
          actor,
          action: 'invite.revoke',
          target: row.id,
          ip,
          requestId,
          metadata: { email: row.email ?? null, role: row.role ?? null, via: 'archive' },
          now: at,
        }));
      });
      const audit = auditRow({
        id: baseAuditId,
        workspaceId,
        actor,
        action: 'workspace.archive',
        target: workspaceId,
        ip,
        requestId,
        metadata: { slug: wsRaw.data.slug ?? null, invites_revoked: pending.length },
        now: at,
      });
      tx.set(refFor(paths.audit(workspaceId, baseAuditId)), audit);
      return {
        workspace: workspaceOut({ id: workspaceId, ...wsRaw.data, archived_at: at }),
        invites_revoked: pending.length,
        audit,
      };
    });
  }

  async function restoreWorkspace(workspaceId, {
    actor = null, now: at = now(), ip = null, requestId = null, auditId = null,
  } = {}) {
    const baseAuditId = auditId || `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    return db.runTransaction(async (tx) => {
      const wsRaw = await readDoc(tx, paths.workspace(workspaceId));
      if (!wsRaw) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
      if (!wsRaw.data.archived_at) {
        return { workspace: workspaceOut({ id: workspaceId, ...wsRaw.data }), changed: false, audit: null };
      }
      const previous = wsRaw.data.archived_at;
      tx.update(refFor(paths.workspace(workspaceId)), { archived_at: null });
      const audit = auditRow({
        id: baseAuditId,
        workspaceId,
        actor,
        action: 'workspace.restore',
        target: workspaceId,
        ip,
        requestId,
        metadata: { slug: wsRaw.data.slug ?? null, archived_at: previous },
        now: at,
      });
      tx.set(refFor(paths.audit(workspaceId, baseAuditId)), audit);
      return {
        workspace: workspaceOut({ id: workspaceId, ...wsRaw.data, archived_at: null }),
        changed: true,
        audit,
      };
    });
  }

  // --- M0.6: export records, purge tombstone, purging state -----------------

  async function createExportRecord(workspaceId, {
    id, actorUserId, actor = null, contentHash = null, counts = null, now: at = now(), expiresAt = null,
  }) {
    const row = normalizeUndefined({
      id,
      workspace_id: workspaceId,
      actor_user_id: actorUserId,
      actor,
      content_hash: contentHash,
      counts,
      created_at: at,
      expires_at: expiresAt || new Date(Date.parse(at) + 24 * 60 * 60 * 1000).toISOString(),
    });
    await refFor(paths.exportRecord(workspaceId, id)).set(row);
    return row;
  }

  async function getLatestExportRecord(workspaceId, {
    actorUserId, now: at = now(), maxAgeMs = 24 * 60 * 60 * 1000,
  } = {}) {
    const snap = await col.exports(workspaceId).get();
    const cutoff = Date.parse(at) - maxAgeMs;
    const rows = snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((row) => row.actor_user_id === actorUserId)
      .filter((row) => {
        const ts = Date.parse(row.created_at || '');
        return Number.isFinite(ts) && ts >= cutoff;
      })
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return rows[0] || null;
  }

  async function listExportRecords(workspaceId) {
    const snap = await col.exports(workspaceId).get();
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  }

  async function writeWorkspaceTombstone(workspaceId, data = {}) {
    const row = normalizeUndefined({
      workspace_id: workspaceId,
      ...data,
    });
    await refFor(paths.workspaceAudit(workspaceId)).set(row);
    return row;
  }

  async function getWorkspaceTombstone(workspaceId) {
    const raw = await readDoc(null, paths.workspaceAudit(workspaceId));
    return raw ? { ...raw.data, workspace_id: raw.id } : null;
  }

  async function markWorkspacePurging(workspaceId, {
    purgeId, actor = null, now: at = now(),
  } = {}) {
    return db.runTransaction(async (tx) => {
      const raw = await readDoc(tx, paths.workspace(workspaceId));
      if (!raw) return null;
      if (raw.data.purging_at) {
        return { id: workspaceId, ...raw.data };
      }
      tx.update(refFor(paths.workspace(workspaceId)), {
        purging_at: at,
        purging_by: actor,
        purge_id: purgeId,
      });
      return { id: workspaceId, ...raw.data, purging_at: at, purging_by: actor, purge_id: purgeId };
    });
  }

  // SEC-03: consume the single-use re-auth and mark the workspace purging in
  // the same transaction. Concurrent purges with the same session conflict on
  // the session document; the loser sees reauth_used_at and gets 403.
  async function beginPurge(workspaceId, {
    purgeId, actor = null, now: at = now(), sessionIdHash = null, maxReauthAgeMs = 5 * 60 * 1000,
  } = {}) {
    return db.runTransaction(async (tx) => {
      const wsRaw = await readDoc(tx, paths.workspace(workspaceId));
      if (!wsRaw) return null;
      if (wsRaw.data.purging_at) {
        return { already_purging: true, workspace: { id: workspaceId, ...wsRaw.data } };
      }
      let sessionUpdated = null;
      if (sessionIdHash) {
        const sessionRaw = await readDoc(tx, paths.session(sessionIdHash));
        if (!sessionRaw) throw new HttpError(403, 'Re-authenticate with Google before purging', undefined, 'reauth_required');
        const session = sessionRaw.data;
        if (session.revoked_at || String(session.expires_at) <= at) {
          throw new HttpError(403, 'Re-authenticate with Google before purging', undefined, 'reauth_required');
        }
        const reauthAt = session.reauth_at ? Date.parse(session.reauth_at) : 0;
        if (!reauthAt || session.reauth_used_at || (Date.now() - reauthAt) > maxReauthAgeMs) {
          throw new HttpError(403, 'Re-authenticate with Google before purging', undefined, 'reauth_required');
        }
        sessionUpdated = { id_hash: sessionIdHash, ...session, reauth_used_at: at };
        tx.update(refFor(paths.session(sessionIdHash)), { reauth_used_at: at });
      }
      tx.update(refFor(paths.workspace(workspaceId)), {
        purging_at: at,
        purging_by: actor,
        purge_id: purgeId,
      });
      return {
        already_purging: false,
        session: sessionUpdated,
        workspace: {
          id: workspaceId, ...wsRaw.data, purging_at: at, purging_by: actor, purge_id: purgeId,
        },
      };
    });
  }

  async function deletePurgeBatch(refs, size = 400) {
    for (let i = 0; i < refs.length; i += size) {
      try {
        const batch = db.batch();
        for (const ref of refs.slice(i, i + size)) batch.delete(ref);
        await batch.commit();
      } catch (err) {
        throw new HttpError(
          503,
          'Purge cleanup failed; retry the purge',
          { retryable: true, cause: err && err.message ? err.message : 'batch_delete_failed' },
          'purge_retryable',
        );
      }
    }
  }

  // Delete the Spaces-owned registry and membership rows in one transaction.
  // The workspace document is deleted last. Slugs include old-slug redirect rows
  // (any slug doc whose workspace_id points at this workspace).
  async function completePurge(workspaceId, { now: at = now() } = {}) {
    // SEC-06: audit/export rows can exceed Firestore's 500-write transaction
    // limit. Delete them in batches outside the transaction; the transaction
    // stays to registry/members/invites/locks/slugs/user-index.
    const auditSnap = await col.audit(workspaceId).get();
    const exportsSnap = await col.exports(workspaceId).get();
    const auditCount = auditSnap.docs.length;
    const exportCount = exportsSnap.docs.length;
    await deletePurgeBatch([
      ...auditSnap.docs.map((d) => d.ref),
      ...exportsSnap.docs.map((d) => d.ref),
    ]);
    return db.runTransaction(async (tx) => {
      const wsRaw = await readDoc(tx, paths.workspace(workspaceId));
      const membersSnap = await tx.get(col.members(workspaceId));
      const invitesSnap = await tx.get(col.invites(workspaceId));
      const locksSnap = await tx.get(col.inviteLocks(workspaceId));
      const slugsSnap = await tx.get(db.collection('slugs').where('workspace_id', '==', workspaceId));
      const keysSnap = await tx.get(col.workspaceKeys().where('workspace_id', '==', workspaceId));

      const memberIds = [...new Set(membersSnap.docs.map((d) => d.id).filter(Boolean))];
      const users = [];
      for (const uid of memberIds) {
        const raw = await readDoc(tx, paths.user(uid));
        if (raw) users.push({ uid, raw });
      }
      const counts = {
        members: membersSnap.docs.length,
        invites: invitesSnap.docs.length,
        invite_locks: locksSnap.docs.length,
        slugs: slugsSnap.docs.length,
        audit_rows: auditCount,
        exports: exportCount,
        workspace_keys: keysSnap.docs.length,
        users_updated: 0,
      };
      for (const { uid, raw } of users) {
        const ids = Array.isArray(raw.data.workspace_ids) ? raw.data.workspace_ids : [];
        if (ids.includes(workspaceId)) {
          tx.update(refFor(paths.user(uid)), { workspace_ids: ids.filter((id) => id !== workspaceId) });
          counts.users_updated += 1;
        }
      }
      for (const d of membersSnap.docs) tx.delete(d.ref);
      for (const d of invitesSnap.docs) tx.delete(d.ref);
      for (const d of locksSnap.docs) tx.delete(d.ref);
      for (const d of slugsSnap.docs) tx.delete(d.ref);
      for (const d of keysSnap.docs) tx.delete(d.ref);
      if (wsRaw) tx.delete(refFor(paths.workspace(workspaceId)));
      return {
        already_gone: !wsRaw,
        workspace_deleted: Boolean(wsRaw),
        deleted: counts,
      };
    });
  }

  async function getServiceUsage(workspaceId) {
    const [summaryRaw, workforceRaw, goalsSnap, employeesSnap] = await Promise.all([
      readDoc(null, paths.stateSummary(workspaceId)),
      readDoc(null, paths.workforceSummary(workspaceId)),
      col.goals(workspaceId).get(),
      col.employees(workspaceId).get(),
    ]);
    let goals = 0;
    let employees = 0;
    let last = null;
    const bump = (value) => {
      if (!value) return;
      const iso = typeof value === 'string'
        ? value
        : (value instanceof Date ? value.toISOString() : (value.toDate ? value.toDate().toISOString() : null));
      if (iso && (!last || iso > last)) last = iso;
    };
    for (const doc of goalsSnap.docs) {
      const data = doc.data() || {};
      if (typeof data.context_ref === 'string' && data.context_ref.trim()) {
        goals += 1;
        bump(data.updated_at || data.created_at);
      }
    }
    for (const doc of employeesSnap.docs) {
      const data = doc.data() || {};
      if (typeof data.context_ref === 'string' && data.context_ref.trim()) {
        employees += 1;
        bump(data.updated_at || data.created_at);
      }
    }
    const tasksData = summaryRaw ? summaryRaw.data : null;
    const wfData = workforceRaw ? workforceRaw.data : null;
    return {
      tasks: tasksData ? {
        counts: tasksData.counts ?? null,
        updated_at: tasksData.updated_at ?? null,
        heartbeat_at: tasksData.heartbeat?.ran_at ?? null,
      } : null,
      workforce: wfData ? {
        counts: wfData.counts ?? null,
        updated_at: wfData.updated_at ?? null,
        last_sync_at: wfData.last_sync_at ?? null,
      } : null,
      context4: {
        goals,
        employees,
        total: goals + employees,
        last_activity_at: last,
      },
    };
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

  async function listMembers(workspaceId) {
    const snap = await col.members(workspaceId).get();
    const rows = snap.docs.map((d) => ({
      workspace_id: workspaceId, user_id: d.id, ...d.data(),
    }));
    const ids = [...new Set(rows.map((r) => r.user_id).filter(Boolean))];
    const users = await Promise.all(ids.map((uid) => getUser(uid)));
    const byId = new Map();
    users.forEach((u, i) => { if (u) byId.set(ids[i], u); });
    return rows.map((row) => {
      const user = byId.get(row.user_id);
      return { ...row, email: user ? user.email ?? null : null, name: user ? user.name ?? null : null };
    });
  }

  async function listInvites(workspaceId, { now: at = now() } = {}) {
    const snap = await col.invites(workspaceId).get();
    return snap.docs
      .map((d) => ({ id: d.id, workspace_id: workspaceId, ...d.data() }))
      .filter((row) => row.status === 'pending' && !row.accepted_at && !row.revoked_at)
      .filter((row) => !row.expired_at && !inviteIsExpired(row, at))
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))
        || String(b.id).localeCompare(String(a.id)));
  }

  async function createInvite({
    workspaceId, id, email, role = 'member', invitedBy = null, now: at = now(), expiresAt = null,
    actor = null, ip = null, requestId = null, auditId = null,
  }) {
    const norm = normalizeInviteCreate({ email, role });
    const expires = expiresAt || inviteExpiryFor(at);
    const emailHash = sha256Hex(norm.email);
    const rowId = auditId || `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    return db.runTransaction(async (tx) => {
      const wsRaw = await readDoc(tx, paths.workspace(workspaceId));
      if (!wsRaw) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
      if (wsRaw.data.archived_at) {
        throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
      }
      const emailOwnerRaw = await readDoc(tx, paths.userEmail(norm.email));
      let existingUserId = emailOwnerRaw?.data?.user_id ?? null;
      if (!existingUserId) {
        const userSnap = await tx.get(
          db.collection('users').where('email', '==', norm.email).limit(1)
        );
        if (!userSnap.empty) existingUserId = userSnap.docs[0].id;
      }
      if (existingUserId) {
        const memberRaw = await readDoc(tx, paths.member(workspaceId, existingUserId));
        if (memberRaw) {
          throw new HttpError(
            409, 'Email is already a member of this workspace', undefined, 'already_member'
          );
        }
      }
      const lockRaw = await readDoc(tx, paths.inviteLock(workspaceId, emailHash));
      let existingRaw = null;
      if (lockRaw && lockRaw.data.invite_id) {
        existingRaw = await readDoc(tx, paths.invite(workspaceId, lockRaw.data.invite_id));
      }
      if (existingRaw) {
        const existing = { id: existingRaw.id, ...existingRaw.data };
        const pending = existing.status === 'pending' && !existing.accepted_at && !existing.revoked_at
          && !existing.expired_at && !inviteIsExpired(existing, at);
        if (pending) {
          throw new HttpError(409, 'Pending invite already exists for email', undefined, 'invite_exists');
        }
        if (existing.status === 'pending' && !existing.accepted_at && !existing.revoked_at) {
          tx.update(refFor(paths.invite(workspaceId, existing.id)), {
            expired_at: at, status: 'expired',
          });
        }
      }
      const row = {
        id,
        workspace_id: workspaceId,
        email: norm.email,
        role: norm.role,
        status: 'pending',
        invited_by: invitedBy,
        created_at: at,
        expires_at: expires,
        expired_at: null,
        accepted_at: null,
        accepted_by: null,
        revoked_at: null,
      };
      tx.set(refFor(paths.invite(workspaceId, id)), normalizeUndefined(row));
      tx.set(refFor(paths.inviteLock(workspaceId, emailHash)), {
        workspace_id: workspaceId, email_hash: emailHash, email: norm.email, invite_id: id, created_at: at,
      });
      const audit = auditRow({
        id: rowId,
        workspaceId,
        actor,
        action: 'invite.create',
        target: id,
        ip,
        requestId,
        metadata: { email: norm.email, role: norm.role, expires_at: expires },
        now: at,
      });
      tx.set(refFor(paths.audit(workspaceId, rowId)), audit);
      return { invite: row, audit };
    });
  }

  async function revokeInvite(workspaceId, inviteId, {
    now: at = now(), actor = null, ip = null, requestId = null, auditId = null,
  }) {
    const rowId = auditId || `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    return db.runTransaction(async (tx) => {
      const inviteRaw = await readDoc(tx, paths.invite(workspaceId, inviteId));
      if (!inviteRaw) throw new HttpError(404, 'Invite not found', undefined, 'not_found');
      const invite = { id: inviteRaw.id, ...inviteRaw.data };
      if (invite.accepted_at) {
        throw new HttpError(409, 'Invite was already accepted', undefined, 'invite_not_pending');
      }
      if (invite.revoked_at) {
        return { invite, already_revoked: true, audit: null };
      }
      const emailHash = sha256Hex(String(invite.email || '').trim().toLowerCase());
      const lockRaw = await readDoc(tx, paths.inviteLock(workspaceId, emailHash));
      tx.update(refFor(paths.invite(workspaceId, inviteId)), { revoked_at: at, status: 'revoked' });
      if (lockRaw && lockRaw.data.invite_id === inviteId) {
        tx.delete(refFor(paths.inviteLock(workspaceId, emailHash)));
      }
      const audit = auditRow({
        id: rowId,
        workspaceId,
        actor,
        action: 'invite.revoke',
        target: inviteId,
        ip,
        requestId,
        metadata: { email: invite.email ?? null, role: invite.role ?? null },
        now: at,
      });
      tx.set(refFor(paths.audit(workspaceId, rowId)), audit);
      return { invite: { ...invite, revoked_at: at, status: 'revoked' }, already_revoked: false, audit };
    });
  }

  async function listPendingInvitesByEmail(email, { now: at = now(), limit = 20 } = {}) {
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) return [];
    const snap = await db.collectionGroup('invites')
      .where('email', '==', normalized)
      .where('status', '==', 'pending')
      .limit(100)
      .get();
    return snap.docs
      .map((d) => {
        const wid = d.data().workspace_id || d.ref.parent?.parent?.id || null;
        return { ...d.data(), id: d.id, workspace_id: wid };
      })
      .filter((inv) => inv.workspace_id && !inv.accepted_at && !inv.revoked_at && !inv.expired_at)
      .filter((inv) => !inviteIsExpired(inv, at))
      .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))
        || String(a.id).localeCompare(String(b.id)))
      .slice(0, limit);
  }

  async function claimInvite(workspaceId, inviteId, {
    userId, email, now: at = now(), ip = null, requestId = null, auditId = null,
  }) {
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) throw new HttpError(400, 'email is required', undefined, 'invalid_email');
    const rowId = auditId || `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    return db.runTransaction(async (tx) => {
      const wsRaw = await readDoc(tx, paths.workspace(workspaceId));
      if (!wsRaw) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
      if (wsRaw.data.archived_at) {
        throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
      }
      if (wsRaw.data.purging_at) {
        throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
      }
      const inviteRaw = await readDoc(tx, paths.invite(workspaceId, inviteId));
      if (!inviteRaw) throw new HttpError(404, 'Invite not found', undefined, 'not_found');
      const invite = { id: inviteRaw.id, ...inviteRaw.data };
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
      const lockRaw = await readDoc(tx, paths.inviteLock(workspaceId, emailHash));
      if (!lockRaw || lockRaw.data.invite_id !== inviteId) {
        throw new HttpError(409, 'Invite lock does not match this invite', undefined, 'invite_lock_mismatch');
      }
      const role = normalizeMembershipRole(invite.role);
      if (!role) {
        throw new HttpError(409, 'Invite role is not valid', undefined, 'invite_invalid_role');
      }
      const memberRaw = await readDoc(tx, paths.member(workspaceId, userId));
      const userRaw = await readDoc(tx, paths.user(userId));
      let ownerFields = null;
      if (role === 'owner') {
        const ownerDocs = await queryDocs(tx, col.members(workspaceId).where('role', '==', 'owner'));
        const owners = await ownerListWithEmailsTx(tx, ownerDocs, at);
        if (!owners.some((o) => o.user_id === userId)) {
          owners.push({ user_id: userId, email: userRaw?.data?.email ? String(userRaw.data.email).toLowerCase() : null });
        }
        ownerFields = ownerFieldsFromList(owners, at);
      }
      let memberCreated = false;
      if (!memberRaw) {
        tx.set(refFor(paths.member(workspaceId, userId)), {
          role, created_at: at, user_id: userId, workspace_id: workspaceId,
        });
        memberCreated = true;
      }
      if (userRaw) {
        const ids = Array.isArray(userRaw.data.workspace_ids) ? [...userRaw.data.workspace_ids] : [];
        if (!ids.includes(workspaceId)) {
          tx.update(refFor(paths.user(userId)), { workspace_ids: [...ids, workspaceId] });
        }
      }
      tx.update(refFor(paths.invite(workspaceId, inviteId)), {
        accepted_at: at, accepted_by: userId, status: 'accepted',
      });
      tx.delete(refFor(paths.inviteLock(workspaceId, emailHash)));
      if (ownerFields) tx.update(refFor(paths.workspace(workspaceId)), ownerFields);
      const audit = auditRow({
        id: rowId,
        workspaceId,
        actor: normalized,
        action: memberCreated ? 'member.add' : 'invite.claim',
        target: memberCreated ? userId : inviteId,
        ip,
        requestId,
        metadata: memberCreated
          ? { role, invite_id: inviteId, via: 'invite' }
          : { invite_id: inviteId, role: memberRaw.data.role ?? null, member_existed: true },
        now: at,
      });
      tx.set(refFor(paths.audit(workspaceId, rowId)), audit);
      return {
        invite: { ...invite, accepted_at: at, accepted_by: userId, status: 'accepted' },
        member_created: memberCreated,
        role: memberCreated ? role : normalizeMembershipRole(memberRaw.data.role),
        audit,
      };
    });
  }

  async function setMemberRole(workspaceId, userId, {
    role, actorUserId = null, actor = null, now: at = now(), ip = null, requestId = null, auditId = null,
  }) {
    const nextRole = String(role || '').trim().toLowerCase();
    if (!SPACES_ROLE_SET.has(nextRole)) {
      throw new HttpError(400, 'Role must be owner, admin or member', undefined, 'invalid_role');
    }
    const rowId = auditId || `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    return db.runTransaction(async (tx) => {
      const wsRaw = await readDoc(tx, paths.workspace(workspaceId));
      if (!wsRaw) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
      if (wsRaw.data.archived_at) {
        throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
      }
      const actorRaw = actorUserId ? await readDoc(tx, paths.member(workspaceId, actorUserId)) : null;
      const actorRole = actorRaw ? normalizeMembershipRole(actorRaw.data.role) : null;
      if (!actorRole) throw new HttpError(403, 'Forbidden', undefined, 'forbidden');
      const targetRaw = await readDoc(tx, paths.member(workspaceId, userId));
      if (!targetRaw) throw new HttpError(404, 'Member not found', undefined, 'not_found');
      const ownersSnap = await tx.get(col.members(workspaceId).where('role', '==', 'owner'));
      const ownerDocs = ownersSnap.docs.map((d) => ({ id: d.id, data: d.data() }));
      const owners = ownerDocs.filter((d) => normalizeMembershipRole(d.data.role) === 'owner').length;
      const targetRole = normalizeMembershipRole(targetRaw.data.role);
      assertRoleChangeAllowed({ actorRole, targetRole, nextRole, ownerCount: owners });
      if (targetRaw.data.role === nextRole) {
        return {
          member: { workspace_id: workspaceId, user_id: userId, ...targetRaw.data },
          changed: false,
          audit: null,
        };
      }
      let nextOwners = (await ownerListWithEmailsTx(tx, ownerDocs, at))
        .filter((o) => o.user_id !== userId);
      if (nextRole === 'owner') {
        const userRaw = await readDoc(tx, paths.user(userId));
        nextOwners.push({ user_id: userId, email: userRaw?.data?.email ? String(userRaw.data.email).toLowerCase() : null });
      }
      const ownerFields = ownerFieldsFromList(nextOwners, at);
      tx.update(refFor(paths.member(workspaceId, userId)), { role: nextRole });
      tx.update(refFor(paths.workspace(workspaceId)), ownerFields);
      const audit = auditRow({
        id: rowId,
        workspaceId,
        actor,
        action: 'member.role',
        target: userId,
        ip,
        requestId,
        metadata: { old_role: targetRaw.data.role ?? null, new_role: nextRole },
        now: at,
      });
      tx.set(refFor(paths.audit(workspaceId, rowId)), audit);
      return {
        member: { workspace_id: workspaceId, user_id: userId, ...targetRaw.data, role: nextRole },
        changed: true,
        audit,
      };
    });
  }

  async function removeMember(workspaceId, userId, {
    actorUserId = null, actor = null, now: at = now(), ip = null, requestId = null, auditId = null,
  }) {
    const rowId = auditId || `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const result = await db.runTransaction(async (tx) => {
      const wsRaw = await readDoc(tx, paths.workspace(workspaceId));
      if (!wsRaw) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
      if (wsRaw.data.archived_at) {
        throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
      }
      const actorRaw = actorUserId ? await readDoc(tx, paths.member(workspaceId, actorUserId)) : null;
      const actorRole = actorRaw ? normalizeMembershipRole(actorRaw.data.role) : null;
      if (!actorRole) throw new HttpError(403, 'Forbidden', undefined, 'forbidden');
      const targetRaw = await readDoc(tx, paths.member(workspaceId, userId));
      if (!targetRaw) throw new HttpError(404, 'Member not found', undefined, 'not_found');
      const ownersSnap = await tx.get(col.members(workspaceId).where('role', '==', 'owner'));
      const ownerDocs = ownersSnap.docs.map((d) => ({ id: d.id, data: d.data() }));
      const owners = ownerDocs.filter((d) => normalizeMembershipRole(d.data.role) === 'owner').length;
      const targetRole = normalizeMembershipRole(targetRaw.data.role);
      assertMemberRemovalAllowed({ actorRole, targetRole, ownerCount: owners });
      let ownerFields = null;
      if (targetRole === 'owner') {
        const remaining = ownerDocs.filter((d) => (d.data?.user_id || d.id) !== userId);
        const nextOwners = await ownerListWithEmailsTx(tx, remaining, at);
        ownerFields = ownerFieldsFromList(nextOwners, at);
      }
      const userRaw = await readDoc(tx, paths.user(userId));
      const userEmail = userRaw && userRaw.data && userRaw.data.email
        ? String(userRaw.data.email).toLowerCase()
        : null;

      // SEC-03 (F7/F12): offboarding revokes every session and every workspace API key
      // the removed user created in this workspace, in the same transaction as the
      // member delete. Spaces is the single writer for members, so tenon's legacy
      // revocation no longer runs; revoke tenon/Workforce/Spaces rows here.
      const [spacesSessions, tenonSessions, wfSessions, tenonKeys, wfKeys, unifiedKeys] = await Promise.all([
        queryDocs(tx, col.sessions().where('user_id', '==', userId)),
        queryDocs(tx, col.tenonSessions().where('user_id', '==', userId)),
        queryDocs(tx, col.wfSessions().where('user_id', '==', userId)),
        queryDocs(tx, col.apiKeys().where('workspace_id', '==', workspaceId)),
        queryDocs(tx, col.wfApiKeys().where('workspace_id', '==', workspaceId)),
        queryDocs(tx, col.workspaceKeys().where('workspace_id', '==', workspaceId)),
      ]);
      const keyMatches = (d) => {
        const createdBy = d.data && d.data.created_by ? String(d.data.created_by).toLowerCase() : null;
        return Boolean(createdBy) && (
          createdBy === String(userId).toLowerCase() || (userEmail && createdBy === userEmail)
        );
      };
      const activeSpaces = spacesSessions.filter((d) => !(d.data || {}).revoked_at);
      const activeTenon = tenonSessions.filter((d) => !(d.data || {}).revoked_at);
      const activeWf = wfSessions.filter((d) => !(d.data || {}).revoked_at);
      const activeTenonKeys = tenonKeys.filter((d) => !(d.data || {}).revoked_at && keyMatches(d));
      const activeWfKeys = wfKeys.filter((d) => !(d.data || {}).revoked_at && keyMatches(d));
      const activeUnifiedKeys = unifiedKeys.filter((d) => !(d.data || {}).revoked_at && keyMatches(d));

      tx.delete(refFor(paths.member(workspaceId, userId)));
      if (ownerFields) tx.update(refFor(paths.workspace(workspaceId)), ownerFields);
      if (userRaw) {
        const ids = Array.isArray(userRaw.data.workspace_ids)
          ? userRaw.data.workspace_ids.filter((id) => id !== workspaceId)
          : [];
        tx.update(refFor(paths.user(userId)), { workspace_ids: ids });
      }
      for (const d of activeSpaces) tx.update(d.ref, { revoked_at: at });
      for (const d of activeTenon) tx.update(d.ref, { revoked_at: at });
      for (const d of activeWf) tx.update(d.ref, { revoked_at: at });
      for (const d of activeTenonKeys) tx.update(d.ref, { revoked_at: at });
      for (const d of activeWfKeys) tx.update(d.ref, { revoked_at: at });
      for (const d of activeUnifiedKeys) tx.update(d.ref, { revoked_at: at });
      const sessionsRevoked = activeSpaces.length + activeTenon.length + activeWf.length;
      const audit = auditRow({
        id: rowId,
        workspaceId,
        actor,
        action: 'member.remove',
        target: userId,
        ip,
        requestId,
        metadata: {
          old_role: targetRaw.data.role ?? null,
          sessions_revoked: sessionsRevoked,
          spaces_sessions_revoked: activeSpaces.length,
          tenon_sessions_revoked: activeTenon.length,
          workforce_sessions_revoked: activeWf.length,
          api_keys_revoked: activeTenonKeys.length,
          workforce_api_keys_revoked: activeWfKeys.length,
          workspace_keys_revoked: activeUnifiedKeys.length,
        },
        now: at,
      });
      tx.set(refFor(paths.audit(workspaceId, rowId)), audit);
      return {
        removed: true,
        user_id: userId,
        sessions_revoked: sessionsRevoked,
        spaces_sessions_revoked: activeSpaces.length,
        tenon_sessions_revoked: activeTenon.length,
        workforce_sessions_revoked: activeWf.length,
        api_keys_revoked: activeTenonKeys.length,
        workforce_api_keys_revoked: activeWfKeys.length,
        workspace_keys_revoked: activeUnifiedKeys.length,
        audit,
      };
    });
    return result;
  }

  async function revokeSessionsForUser(userId, { now: at = now() } = {}) {
    const snap = await col.sessions().where('user_id', '==', userId).limit(500).get();
    const active = snap.docs.filter((d) => !(d.data() || {}).revoked_at);
    if (!active.length) return 0;
    const batch = db.batch();
    for (const d of active) batch.update(d.ref, { revoked_at: at });
    await batch.commit();
    return active.length;
  }

  async function listUserWorkspaces(userId, { includeArchived = false } = {}) {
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
      if (!includeArchived && wsRaw.data.archived_at) continue;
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

  // Reverse lookup for a user doc that lost its email field (PC-LIVE-02).
  async function getUserEmail(userId) {
    if (!userId) return null;
    const snap = await db.collection('user_emails').where('user_id', '==', String(userId)).limit(1).get();
    if (!snap.empty) {
      const d = snap.docs[0];
      const email = (d.data && d.data.email) || d.id;
      if (email) return String(email).trim().toLowerCase();
    }
    const user = await getUser(userId);
    return user && user.email ? String(user.email).trim().toLowerCase() : null;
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
      reauth_at: null,
      reauth_used_at: null,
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

  async function markSessionReauth(idHash, { now: at = now() } = {}) {
    return db.runTransaction(async (tx) => {
      const raw = await readDoc(tx, paths.session(idHash));
      if (!raw || raw.data.revoked_at) return null;
      if (String(raw.data.expires_at) <= at) return null;
      tx.update(refFor(paths.session(idHash)), { reauth_at: at, reauth_used_at: null });
      return { id_hash: idHash, ...raw.data, reauth_at: at, reauth_used_at: null };
    });
  }

  async function consumeSessionReauth(idHash, { now: at = now() } = {}) {
    return db.runTransaction(async (tx) => {
      const raw = await readDoc(tx, paths.session(idHash));
      if (!raw) return null;
      if (raw.data.reauth_used_at || raw.data.revoked_at) return null;
      tx.update(refFor(paths.session(idHash)), { reauth_used_at: at });
      return { id_hash: idHash, ...raw.data, reauth_used_at: at };
    });
  }

  async function createOidcState({
    stateHash, nonce, codeVerifier, redirectTo, bindingHash = null, createdAt, expiresAt,
    reauth = false, sessionHash = null,
  }) {
    const row = {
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

  async function appendAuditEvent({
    id, workspaceId, actor = null, action, target = null, outcome = 'ok',
    ip = null, requestId = null, metadata = null, now: at = now(),
  }) {
    const row = auditRow({
      id, workspaceId, actor, action, target, outcome, ip, requestId, metadata, now: at,
    });
    await refFor(paths.audit(workspaceId, id)).set(row);
    return row;
  }

  async function listAuditEvents(workspaceId, { limit = 100 } = {}) {
    const n = Math.min(Math.max(Math.floor(Number(limit) || 100), 1), 1000);
    const snap = await col.audit(workspaceId).orderBy('created_at', 'desc').limit(n).get();
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  }

  // --- Unified workspace keys (Keys M0.1) ------------------------------------

  function workspaceKeyFromDoc(doc) {
    if (!doc) return null;
    const data = doc.data || {};
    return {
      id: doc.id,
      workspace_id: data.workspace_id ?? null,
      key_hash: data.key_hash ?? null,
      prefix: data.prefix ?? null,
      label: data.label ?? null,
      scopes: Array.isArray(data.scopes) ? data.scopes.filter((s) => typeof s === 'string') : [],
      created_by: data.created_by ?? null,
      created_at: data.created_at ?? null,
      last_used_at: data.last_used_at ?? null,
      revoked_at: data.revoked_at ?? null,
      rotated_from: data.rotated_from ?? null,
    };
  }

  async function createWorkspaceKey({
    id, workspaceId, keyHash, prefix, label, scopes, createdBy = null, rotatedFrom = null, now: at = now(),
  }) {
    const row = normalizeUndefined({
      workspace_id: workspaceId,
      key_hash: keyHash,
      prefix,
      label,
      scopes: Array.isArray(scopes) ? scopes : [],
      created_by: createdBy,
      created_at: at,
      last_used_at: null,
      revoked_at: null,
      rotated_from: rotatedFrom,
    });
    await refFor(paths.workspaceKey(id)).set(row);
    return { id, ...row };
  }

  async function listWorkspaceKeys(workspaceId) {
    const docs = await queryDocs(
      null,
      col.workspaceKeys().where('workspace_id', '==', workspaceId).orderBy('created_at', 'desc'),
    );
    return docs.map((d) => workspaceKeyFromDoc(d));
  }

  async function getWorkspaceKey(workspaceId, keyId) {
    const raw = await readDoc(null, paths.workspaceKey(keyId));
    if (!raw || raw.data.workspace_id !== workspaceId) return null;
    return workspaceKeyFromDoc(raw);
  }

  async function revokeWorkspaceKey(workspaceId, keyId, { now: at = now() } = {}) {
    return db.runTransaction(async (tx) => {
      const raw = await readDoc(tx, paths.workspaceKey(keyId));
      if (!raw || raw.data.workspace_id !== workspaceId) {
        throw new HttpError(404, 'API key not found', undefined, 'not_found');
      }
      if (raw.data.revoked_at) {
        return { key: workspaceKeyFromDoc(raw), already_revoked: true };
      }
      tx.update(refFor(paths.workspaceKey(keyId)), { revoked_at: at });
      return {
        key: workspaceKeyFromDoc({ id: raw.id, data: { ...raw.data, revoked_at: at } }),
        already_revoked: false,
      };
    });
  }

  async function rotateWorkspaceKey(workspaceId, keyId, {
    id, keyHash, prefix, createdBy = null, now: at = now(),
  }) {
    return db.runTransaction(async (tx) => {
      const raw = await readDoc(tx, paths.workspaceKey(keyId));
      if (!raw || raw.data.workspace_id !== workspaceId) {
        throw new HttpError(404, 'API key not found', undefined, 'not_found');
      }
      const oldKey = workspaceKeyFromDoc(raw);
      const revokedAt = raw.data.revoked_at || at;
      if (!raw.data.revoked_at) {
        tx.update(refFor(paths.workspaceKey(keyId)), { revoked_at: at });
      }
      const newRow = normalizeUndefined({
        workspace_id: workspaceId,
        key_hash: keyHash,
        prefix,
        label: oldKey.label,
        scopes: oldKey.scopes,
        created_by: createdBy,
        created_at: at,
        last_used_at: null,
        revoked_at: null,
        rotated_from: oldKey.id,
      });
      tx.set(refFor(paths.workspaceKey(id)), newRow);
      return {
        old_key: { ...oldKey, revoked_at: revokedAt },
        new_key: { id, ...newRow },
      };
    });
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
