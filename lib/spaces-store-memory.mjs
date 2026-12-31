// In-memory Spaces store for unit tests. Mirrors the Firestore/SQLite contract:
// workspaces/{wid}, slugs/{slug}, workspaces/{wid}/members/{uid},
// users/{uid}.workspace_ids, spaces_sessions, spaces_oidc_states and
// workspaces/{wid}/audit rows. No persistence.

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
  const invites = new Map(); // `${wid}\0${iid}` -> row
  const inviteLocks = new Map(); // `${wid}\0${sha256(email)}` -> row
  const serviceUsage = new Map(); // wid -> raw service-usage fixture (tests)
  const exportRecords = new Map(); // `${wid}\0${id}` -> row
  const workspaceAudit = new Map(); // wid -> tombstone row
  const workspaceKeys = new Map(); // id -> row

  const memberKey = (wid, uid) => `${wid}\u0000${uid}`;
  const inviteKey = (wid, iid) => `${wid}\u0000${iid}`;
  const inviteLockKey = (wid, emailHash) => `${wid}\u0000${emailHash}`;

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
      purging_at: null,
      purging_by: null,
      purge_id: null,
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
    assertWorkspaceRenameAllowed(current, norm.slug);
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

  function ownerCount(workspaceId) {
    let count = 0;
    for (const row of members.values()) {
      if (row.workspace_id === workspaceId && normalizeMembershipRole(row.role) === 'owner') count += 1;
    }
    return count;
  }

  async function listMembers(workspaceId) {
    const out = [];
    for (const row of members.values()) {
      if (row.workspace_id !== workspaceId) continue;
      const user = users.get(row.user_id);
      out.push({
        ...membershipRow(workspaceId, row.user_id, row),
        email: user ? user.email ?? null : null,
        name: user ? user.name ?? null : null,
      });
    }
    return out;
  }

  async function listInvites(workspaceId, { now: at = now() } = {}) {
    const out = [];
    for (const row of invites.values()) {
      if (row.workspace_id !== workspaceId) continue;
      if (row.accepted_at || row.revoked_at) continue;
      if (row.expired_at || inviteIsExpired(row, at)) continue;
      out.push({ ...row });
    }
    out.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))
      || String(b.id).localeCompare(String(a.id)));
    return out;
  }

  async function createInvite({
    workspaceId, id, email, role = 'member', invitedBy = null, now: at = now(), expiresAt = null,
    actor = null, ip = null, requestId = null, auditId = null,
  }) {
    const norm = normalizeInviteCreate({ email, role });
    const workspace = workspaces.get(workspaceId);
    if (!workspace) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
    if (workspace.archived_at) {
      throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
    }
    const existingUser = await getUserByEmail(norm.email);
    if (existingUser && members.get(memberKey(workspaceId, existingUser.id))) {
      throw new HttpError(
        409, 'Email is already a member of this workspace', undefined, 'already_member'
      );
    }
    const emailHash = sha256Hex(norm.email);
    const lockKey = inviteLockKey(workspaceId, emailHash);
    const existingLock = inviteLocks.get(lockKey);
    if (existingLock) {
      const existing = invites.get(inviteKey(workspaceId, existingLock.invite_id));
      const pending = existing && !existing.accepted_at && !existing.revoked_at && !existing.expired_at
        && !inviteIsExpired(existing, at);
      if (pending) {
        throw new HttpError(409, 'Pending invite already exists for email', undefined, 'invite_exists');
      }
      if (existing && !existing.accepted_at && !existing.revoked_at && !existing.expired_at) {
        invites.set(inviteKey(workspaceId, existing.id), {
          ...existing, expired_at: at, status: 'expired',
        });
      }
    }
    const expires = expiresAt || inviteExpiryFor(at);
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
    invites.set(inviteKey(workspaceId, id), row);
    inviteLocks.set(lockKey, {
      workspace_id: workspaceId, email_hash: emailHash, email: norm.email, invite_id: id, created_at: at,
    });
    const audit = addAuditRow({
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
    return { invite: { ...row }, audit };
  }

  async function revokeInvite(workspaceId, inviteId, {
    now: at = now(), actor = null, ip = null, requestId = null, auditId = null,
  }) {
    const key = inviteKey(workspaceId, inviteId);
    const row = invites.get(key);
    if (!row) throw new HttpError(404, 'Invite not found', undefined, 'not_found');
    if (row.accepted_at) {
      throw new HttpError(409, 'Invite was already accepted', undefined, 'invite_not_pending');
    }
    if (row.revoked_at) {
      return { invite: { ...row }, already_revoked: true, audit: null };
    }
    const next = { ...row, revoked_at: at, status: 'revoked' };
    invites.set(key, next);
    const emailHash = sha256Hex(row.email);
    const lockKey = inviteLockKey(workspaceId, emailHash);
    const lock = inviteLocks.get(lockKey);
    if (lock && lock.invite_id === inviteId) inviteLocks.delete(lockKey);
    const audit = addAuditRow({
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
    return { invite: { ...next }, already_revoked: false, audit };
  }

  async function listPendingInvitesByEmail(email, { now: at = now(), limit = 20 } = {}) {
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) return [];
    const out = [];
    for (const row of invites.values()) {
      if (row.email !== normalized) continue;
      if (row.status !== 'pending' || row.accepted_at || row.revoked_at) continue;
      if (row.expired_at || inviteIsExpired(row, at)) continue;
      out.push({ ...row });
      if (out.length >= limit) break;
    }
    out.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))
      || String(a.id).localeCompare(String(b.id)));
    return out.slice(0, limit);
  }

  async function claimInvite(workspaceId, inviteId, {
    userId, email, now: at = now(), ip = null, requestId = null, auditId = null,
  }) {
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) throw new HttpError(400, 'email is required', undefined, 'invalid_email');
    const workspace = workspaces.get(workspaceId);
    if (!workspace) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
    if (workspace.archived_at) {
      throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
    }
    if (workspace.purging_at) {
      throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
    }
    const key = inviteKey(workspaceId, inviteId);
    const invite = invites.get(key);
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
    const lockKey = inviteLockKey(workspaceId, emailHash);
    const lock = inviteLocks.get(lockKey);
    if (!lock || lock.invite_id !== inviteId) {
      throw new HttpError(409, 'Invite lock does not match this invite', undefined, 'invite_lock_mismatch');
    }
    const role = normalizeMembershipRole(invite.role);
    if (!role) {
      throw new HttpError(409, 'Invite role is not valid', undefined, 'invite_invalid_role');
    }
    const mKey = memberKey(workspaceId, userId);
    const existingMember = members.get(mKey) || null;
    let memberCreated = false;
    if (!existingMember) {
      members.set(mKey, {
        role,
        created_at: at,
        user_id: userId,
        workspace_id: workspaceId,
      });
      memberCreated = true;
    }
    const user = users.get(userId);
    if (user) {
      const ids = Array.isArray(user.workspace_ids) ? [...user.workspace_ids] : [];
      if (!ids.includes(workspaceId)) {
        ids.push(workspaceId);
        users.set(userId, { ...user, workspace_ids: ids });
      }
    }
    const nextInvite = {
      ...invite, accepted_at: at, accepted_by: userId, status: 'accepted',
    };
    invites.set(key, nextInvite);
    inviteLocks.delete(lockKey);
    const audit = addAuditRow({
      id: auditId || `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      workspaceId,
      actor: normalized,
      action: memberCreated ? 'member.add' : 'invite.claim',
      target: memberCreated ? userId : inviteId,
      ip,
      requestId,
      metadata: memberCreated
        ? { role, invite_id: inviteId, via: 'invite' }
        : { invite_id: inviteId, role: existingMember.role, member_existed: true },
      now: at,
    });
    return {
      invite: { ...nextInvite },
      member_created: memberCreated,
      role: memberCreated ? role : normalizeMembershipRole(existingMember.role),
      audit,
    };
  }

  async function setMemberRole(workspaceId, userId, {
    role, actorUserId = null, actor = null, now: at = now(), ip = null, requestId = null, auditId = null,
  }) {
    const nextRole = String(role || '').trim().toLowerCase();
    if (!SPACES_ROLE_SET.has(nextRole)) {
      throw new HttpError(400, 'Role must be owner, admin or member', undefined, 'invalid_role');
    }
    const workspace = workspaces.get(workspaceId);
    if (!workspace) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
    if (workspace.archived_at) {
      throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
    }
    const actorRow = actorUserId ? members.get(memberKey(workspaceId, actorUserId)) : null;
    const actorRole = actorRow ? normalizeMembershipRole(actorRow.role) : null;
    if (!actorRole) throw new HttpError(403, 'Forbidden', undefined, 'forbidden');
    const targetKey = memberKey(workspaceId, userId);
    const target = members.get(targetKey);
    if (!target) throw new HttpError(404, 'Member not found', undefined, 'not_found');
    const targetRole = normalizeMembershipRole(target.role);
    const owners = ownerCount(workspaceId);
    assertRoleChangeAllowed({ actorRole, targetRole, nextRole, ownerCount: owners });
    if (target.role === nextRole) {
      return { member: { ...target }, changed: false, audit: null };
    }
    const next = { ...target, role: nextRole };
    members.set(targetKey, next);
    const audit = addAuditRow({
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
    return { member: { ...next }, changed: true, audit };
  }

  async function removeMember(workspaceId, userId, {
    actorUserId = null, actor = null, now: at = now(), ip = null, requestId = null, auditId = null,
  }) {
    const workspace = workspaces.get(workspaceId);
    if (!workspace) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
    if (workspace.archived_at) {
      throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
    }
    const actorRow = actorUserId ? members.get(memberKey(workspaceId, actorUserId)) : null;
    const actorRole = actorRow ? normalizeMembershipRole(actorRow.role) : null;
    if (!actorRole) throw new HttpError(403, 'Forbidden', undefined, 'forbidden');
    const targetKey = memberKey(workspaceId, userId);
    const target = members.get(targetKey);
    if (!target) throw new HttpError(404, 'Member not found', undefined, 'not_found');
    const targetRole = normalizeMembershipRole(target.role);
    const owners = ownerCount(workspaceId);
    assertMemberRemovalAllowed({ actorRole, targetRole, ownerCount: owners });
    members.delete(targetKey);
    const user = users.get(userId);
    if (user) {
      const ids = Array.isArray(user.workspace_ids) ? user.workspace_ids.filter((id) => id !== workspaceId) : [];
      users.set(userId, { ...user, workspace_ids: ids });
    }
    let sessionsRevoked = 0;
    for (const [idHash, row] of sessions) {
      if (row.user_id === userId && !row.revoked_at) {
        sessions.set(idHash, { ...row, revoked_at: at });
        sessionsRevoked += 1;
      }
    }
    const userEmail = user && user.email ? String(user.email).toLowerCase() : null;
    let workspaceKeysRevoked = 0;
    for (const [keyId, row] of workspaceKeys) {
      if (row.workspace_id !== workspaceId || row.revoked_at) continue;
      const createdBy = row.created_by ? String(row.created_by).toLowerCase() : null;
      if (!createdBy) continue;
      if (createdBy !== String(userId).toLowerCase() && (!userEmail || createdBy !== userEmail)) continue;
      workspaceKeys.set(keyId, { ...row, revoked_at: at });
      workspaceKeysRevoked += 1;
    }
    const audit = addAuditRow({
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
        spaces_sessions_revoked: sessionsRevoked,
        tenon_sessions_revoked: 0,
        workforce_sessions_revoked: 0,
        api_keys_revoked: 0,
        workforce_api_keys_revoked: 0,
        workspace_keys_revoked: workspaceKeysRevoked,
      },
      now: at,
    });
    return {
      removed: true,
      user_id: userId,
      sessions_revoked: sessionsRevoked,
      spaces_sessions_revoked: sessionsRevoked,
      tenon_sessions_revoked: 0,
      workforce_sessions_revoked: 0,
      api_keys_revoked: 0,
      workforce_api_keys_revoked: 0,
      workspace_keys_revoked: workspaceKeysRevoked,
      audit,
    };
  }

  async function revokeSessionsForUser(userId, { now: at = now() } = {}) {
    let count = 0;
    for (const [idHash, row] of sessions) {
      if (row.user_id === userId && !row.revoked_at) {
        sessions.set(idHash, { ...row, revoked_at: at });
        count += 1;
      }
    }
    return count;
  }

  async function listUserWorkspaces(userId, { includeArchived = false } = {}) {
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
      if (!includeArchived && ws.archived_at) continue;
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

  async function archiveWorkspace(workspaceId, {
    actor = null, now: at = now(), ip = null, requestId = null, auditId = null,
  } = {}) {
    const ws = workspaces.get(workspaceId);
    if (!ws) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
    if (ws.archived_at) {
      throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
    }
    const baseAuditId = auditId || `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const pending = [...invites.values()].filter((row) => (
      row.workspace_id === workspaceId
      && row.status === 'pending'
      && !row.accepted_at
      && !row.revoked_at
      && !row.expired_at
      && !inviteIsExpired(row, at)
    ));
    workspaces.set(workspaceId, { ...ws, archived_at: at });
    pending.forEach((row, index) => {
      invites.set(inviteKey(workspaceId, row.id), { ...row, revoked_at: at, status: 'revoked' });
      const emailHash = sha256Hex(String(row.email || '').trim().toLowerCase());
      const lockKey = inviteLockKey(workspaceId, emailHash);
      const lock = inviteLocks.get(lockKey);
      if (lock && lock.invite_id === row.id) inviteLocks.delete(lockKey);
      addAuditRow({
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
    const audit = addAuditRow({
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
    return {
      workspace: workspaceOut({ id: workspaceId, ...workspaces.get(workspaceId) }),
      invites_revoked: pending.length,
      audit,
    };
  }

  async function restoreWorkspace(workspaceId, {
    actor = null, now: at = now(), ip = null, requestId = null, auditId = null,
  } = {}) {
    const ws = workspaces.get(workspaceId);
    if (!ws) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
    if (!ws.archived_at) {
      return {
        workspace: workspaceOut({ id: workspaceId, ...ws }),
        changed: false,
        audit: null,
      };
    }
    const baseAuditId = auditId || `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const previous = ws.archived_at;
    workspaces.set(workspaceId, { ...ws, archived_at: null });
    const audit = addAuditRow({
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
    return {
      workspace: workspaceOut({ id: workspaceId, ...workspaces.get(workspaceId) }),
      changed: true,
      audit,
    };
  }

  // --- M0.6: export records, purge tombstone, purging state -----------------

  async function createExportRecord(workspaceId, {
    id, actorUserId, actor = null, contentHash = null, counts = null, now: at = now(), expiresAt = null,
  }) {
    const row = {
      id,
      workspace_id: workspaceId,
      actor_user_id: actorUserId,
      actor,
      content_hash: contentHash,
      counts: counts === null ? null : clone(counts),
      created_at: at,
      expires_at: expiresAt || new Date(Date.parse(at) + 24 * 60 * 60 * 1000).toISOString(),
    };
    exportRecords.set(`${workspaceId}\u0000${id}`, row);
    return clone(row);
  }

  async function getLatestExportRecord(workspaceId, {
    actorUserId, now: at = now(), maxAgeMs = 24 * 60 * 60 * 1000,
  } = {}) {
    const cutoff = Date.parse(at) - maxAgeMs;
    const rows = [...exportRecords.values()]
      .filter((row) => row.workspace_id === workspaceId && row.actor_user_id === actorUserId)
      .filter((row) => {
        const ts = Date.parse(row.created_at || '');
        return Number.isFinite(ts) && ts >= cutoff;
      })
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return rows[0] ? clone(rows[0]) : null;
  }

  async function listExportRecords(workspaceId) {
    return [...exportRecords.values()]
      .filter((row) => row.workspace_id === workspaceId)
      .map(clone);
  }

  async function writeWorkspaceTombstone(workspaceId, data = {}) {
    const existing = workspaceAudit.get(workspaceId) || {};
    const row = { ...existing, workspace_id: workspaceId, ...clone(data) };
    workspaceAudit.set(workspaceId, row);
    return clone(row);
  }

  async function getWorkspaceTombstone(workspaceId) {
    const row = workspaceAudit.get(workspaceId);
    return row ? clone(row) : null;
  }

  async function markWorkspacePurging(workspaceId, { purgeId, actor = null, now: at = now() } = {}) {
    const ws = workspaces.get(workspaceId);
    if (!ws) return null;
    if (ws.purging_at) return clone({ id: workspaceId, ...ws });
    const next = { ...ws, purging_at: at, purging_by: actor, purge_id: purgeId };
    workspaces.set(workspaceId, next);
    return clone({ id: workspaceId, ...next });
  }

  async function beginPurge(workspaceId, {
    purgeId, actor = null, now: at = now(), sessionIdHash = null, maxReauthAgeMs = 5 * 60 * 1000,
  } = {}) {
    const ws = workspaces.get(workspaceId);
    if (!ws) return null;
    if (ws.purging_at) return { already_purging: true, workspace: clone({ id: workspaceId, ...ws }) };
    let sessionUpdated = null;
    if (sessionIdHash) {
      const session = sessions.get(sessionIdHash);
      const reauthAt = session && session.reauth_at ? Date.parse(session.reauth_at) : 0;
      if (!session || session.revoked_at || String(session.expires_at) <= at
          || !reauthAt || session.reauth_used_at || (Date.now() - reauthAt) > maxReauthAgeMs) {
        throw new HttpError(403, 'Re-authenticate with Google before purging', undefined, 'reauth_required');
      }
      sessions.set(sessionIdHash, { ...session, reauth_used_at: at });
      sessionUpdated = { id_hash: sessionIdHash, ...clone({ ...session, reauth_used_at: at }) };
    }
    const next = { ...ws, purging_at: at, purging_by: actor, purge_id: purgeId };
    workspaces.set(workspaceId, next);
    return {
      already_purging: false,
      session: sessionUpdated,
      workspace: clone({ id: workspaceId, ...next }),
    };
  }

  async function completePurge(workspaceId, { now: at = now() } = {}) {
    const ws = workspaces.get(workspaceId);
    const counts = {
      members: 0,
      invites: 0,
      invite_locks: 0,
      slugs: 0,
      audit_rows: 0,
      exports: 0,
      workspace_keys: 0,
      users_updated: 0,
    };
    for (const [key, row] of [...members]) {
      if (row.workspace_id === workspaceId) { members.delete(key); counts.members += 1; }
    }
    for (const [key, row] of [...invites]) {
      if (row.workspace_id === workspaceId) { invites.delete(key); counts.invites += 1; }
    }
    for (const [key, row] of [...inviteLocks]) {
      if (row.workspace_id === workspaceId) { inviteLocks.delete(key); counts.invite_locks += 1; }
    }
    for (const [slug, row] of [...slugs]) {
      if (row.workspace_id === workspaceId) { slugs.delete(slug); counts.slugs += 1; }
    }
    for (const [id, row] of [...audits]) {
      if (row.workspace_id === workspaceId) { audits.delete(id); counts.audit_rows += 1; }
    }
    for (const [key, row] of [...exportRecords]) {
      if (row.workspace_id === workspaceId) { exportRecords.delete(key); counts.exports += 1; }
    }
    for (const [key, row] of [...workspaceKeys]) {
      if (row.workspace_id === workspaceId) { workspaceKeys.delete(key); counts.workspace_keys += 1; }
    }
    for (const [uid, user] of [...users]) {
      const ids = Array.isArray(user.workspace_ids) ? user.workspace_ids : [];
      if (ids.includes(workspaceId)) {
        users.set(uid, { ...user, workspace_ids: ids.filter((id) => id !== workspaceId) });
        counts.users_updated += 1;
      }
    }
    serviceUsage.delete(workspaceId);
    if (ws) workspaces.delete(workspaceId);
    return { already_gone: !ws, workspace_deleted: Boolean(ws), deleted: counts };
  }

  async function getServiceUsage(workspaceId) {
    const raw = serviceUsage.get(workspaceId);
    if (raw) return clone(raw);
    return {
      tasks: null,
      workforce: null,
      context4: { goals: 0, employees: 0, total: 0, last_activity_at: null },
    };
  }

  // Test helper: seed the raw service-usage fixture (counts only).
  async function setServiceUsage(workspaceId, usage) {
    serviceUsage.set(workspaceId, clone(usage));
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

  // Reverse lookup for a user doc that lost its email field (PC-LIVE-02).
  async function getUserEmail(userId) {
    if (!userId) return null;
    for (const [email, lock] of userEmails) {
      if (lock && lock.user_id === userId) return email;
    }
    const row = users.get(userId);
    return row && row.email ? String(row.email).trim().toLowerCase() : null;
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
      reauth_at: null,
      reauth_used_at: null,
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

  async function markSessionReauth(idHash, { now: at = now() } = {}) {
    const row = sessions.get(idHash);
    if (!row || row.revoked_at) return null;
    if (String(row.expires_at) <= at) return null;
    const next = { ...row, reauth_at: at, reauth_used_at: null };
    sessions.set(idHash, next);
    return { id_hash: idHash, ...clone(next) };
  }

  async function consumeSessionReauth(idHash, { now: at = now() } = {}) {
    const row = sessions.get(idHash);
    if (!row || row.reauth_used_at || row.revoked_at) return null;
    const next = { ...row, reauth_used_at: at };
    sessions.set(idHash, next);
    return { id_hash: idHash, ...clone(next) };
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

  async function appendAuditEvent({
    id, workspaceId, actor = null, action, target = null, outcome = 'ok',
    ip = null, requestId = null, metadata = null, now: at = now(),
  }) {
    return addAuditRow({
      id, workspaceId, actor, action, target, outcome, ip, requestId, metadata, now: at,
    });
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

  // --- Unified workspace keys (Keys M0.1) ------------------------------------

  async function createWorkspaceKey({
    id, workspaceId, keyHash, prefix, label, scopes, createdBy = null, rotatedFrom = null, now: at = now(),
  }) {
    const row = {
      id,
      workspace_id: workspaceId,
      key_hash: keyHash,
      prefix,
      label,
      scopes: Array.isArray(scopes) ? [...scopes] : [],
      created_by: createdBy,
      created_at: at,
      last_used_at: null,
      revoked_at: null,
      rotated_from: rotatedFrom,
    };
    workspaceKeys.set(id, row);
    return clone(row);
  }

  async function listWorkspaceKeys(workspaceId) {
    return [...workspaceKeys.values()]
      .filter((row) => row.workspace_id === workspaceId)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))
        || String(b.id).localeCompare(String(a.id)))
      .map(clone);
  }

  async function getWorkspaceKey(workspaceId, keyId) {
    const row = workspaceKeys.get(keyId);
    if (!row || row.workspace_id !== workspaceId) return null;
    return clone(row);
  }

  async function revokeWorkspaceKey(workspaceId, keyId, { now: at = now() } = {}) {
    const row = workspaceKeys.get(keyId);
    if (!row || row.workspace_id !== workspaceId) {
      throw new HttpError(404, 'API key not found', undefined, 'not_found');
    }
    if (row.revoked_at) return { key: clone(row), already_revoked: true };
    const next = { ...row, revoked_at: at };
    workspaceKeys.set(keyId, next);
    return { key: clone(next), already_revoked: false };
  }

  async function rotateWorkspaceKey(workspaceId, keyId, {
    id, keyHash, prefix, createdBy = null, now: at = now(),
  }) {
    const oldRow = workspaceKeys.get(keyId);
    if (!oldRow || oldRow.workspace_id !== workspaceId) {
      throw new HttpError(404, 'API key not found', undefined, 'not_found');
    }
    const revokedOld = oldRow.revoked_at ? oldRow : { ...oldRow, revoked_at: at };
    workspaceKeys.set(keyId, revokedOld);
    const newRow = {
      id,
      workspace_id: workspaceId,
      key_hash: keyHash,
      prefix,
      label: oldRow.label,
      scopes: Array.isArray(oldRow.scopes) ? [...oldRow.scopes] : [],
      created_by: createdBy,
      created_at: at,
      last_used_at: null,
      revoked_at: null,
      rotated_from: oldRow.id,
    };
    workspaceKeys.set(id, newRow);
    return { old_key: clone(revokedOld), new_key: clone(newRow) };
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
    setServiceUsage,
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
    appendAuditEvent,
    listAuditEvents,
    createWorkspaceKey,
    listWorkspaceKeys,
    getWorkspaceKey,
    revokeWorkspaceKey,
    rotateWorkspaceKey,
  };
}
