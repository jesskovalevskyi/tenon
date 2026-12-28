// Spaces M0.1 — shared validation, roles and output shapes.
// Pure helpers; no store or HTTP here.

import {
  INVITE_TTL_MS,
  HttpError,
  WORKSPACE_NAME_MAX,
  WORKSPACE_SLUG_MAX,
  WORKSPACE_SLUG_RE,
  inviteExpiresAt,
  inviteIsExpired,
  sha256Hex,
} from './core.mjs';

export const SPACES_SERVICE = 'tenon-spaces';
export const SPACES_VERSION = '0.1.0';

// Workspace-level role vocabulary (outline §2, Q2). Legacy member docs with
// manager/viewer are not rewritten in M0 and must never be treated as admin.
export const SPACES_ROLES = ['owner', 'admin', 'member'];
export const SPACES_ROLE_SET = new Set(SPACES_ROLES);
export const SPACES_ADMIN_ROLES = new Set(['owner', 'admin']);

export function isAdminRole(role) {
  return SPACES_ADMIN_ROLES.has(String(role || ''));
}

export function isOwnerRole(role) {
  return String(role || '') === 'owner';
}

// Only an owner may grant or revoke the owner role; an admin may manage every
// role up to admin. Cipher F6/F7.
export function canGrantRole(actorRole, nextRole) {
  if (!isAdminRole(actorRole)) return false;
  if (nextRole === 'owner') return isOwnerRole(actorRole);
  return SPACES_ROLE_SET.has(nextRole);
}

export function canModifyTargetRole(actorRole, targetRole) {
  if (!isAdminRole(actorRole)) return false;
  if (targetRole === 'owner') return isOwnerRole(actorRole);
  return true;
}

// Shared authorization for member role changes/removals. Callers run this inside
// the same transaction that reads the owner count so two concurrent demotions
// cannot both pass (Cipher F7).
export function assertRoleChangeAllowed({ actorRole, targetRole, nextRole, ownerCount }) {
  if (!isAdminRole(actorRole)) {
    throw new HttpError(403, 'Only workspace owners or admins can change roles', undefined, 'forbidden');
  }
  if (!canModifyTargetRole(actorRole, targetRole)) {
    throw new HttpError(403, 'Only workspace owners can change an owner', undefined, 'forbidden');
  }
  if (!canGrantRole(actorRole, nextRole)) {
    throw new HttpError(403, 'Only workspace owners can grant the owner role', undefined, 'forbidden');
  }
  if (targetRole === 'owner' && nextRole !== 'owner' && ownerCount <= 1) {
    throw new HttpError(409, 'A workspace must keep at least one owner', undefined, 'last_owner');
  }
}

export function assertMemberRemovalAllowed({ actorRole, targetRole, ownerCount }) {
  if (!isAdminRole(actorRole)) {
    throw new HttpError(403, 'Only workspace owners or admins can remove members', undefined, 'forbidden');
  }
  if (!canModifyTargetRole(actorRole, targetRole)) {
    throw new HttpError(403, 'Only workspace owners can remove an owner', undefined, 'forbidden');
  }
  if (targetRole === 'owner' && ownerCount <= 1) {
    throw new HttpError(409, 'A workspace must keep at least one owner', undefined, 'last_owner');
  }
}

// Shared member docs still contain legacy Workforce roles. Cipher F8: fail closed.
// manager/viewer read as member only (never admin); unknown or missing roles grant
// no access at all. Docs are not rewritten in M0.
export function normalizeMembershipRole(role) {
  const value = String(role || '').trim().toLowerCase();
  if (value === 'owner' || value === 'admin' || value === 'member') return value;
  if (value === 'manager' || value === 'viewer') return 'member';
  return null;
}

export function userIdForGoogleSub(googleSub) {
  return `usr_${sha256Hex(String(googleSub)).slice(0, 12)}`;
}

export function normalizeWorkspaceName(raw) {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name) throw new HttpError(400, 'Workspace name is required', undefined, 'invalid_name');
  if (name.length > WORKSPACE_NAME_MAX) {
    throw new HttpError(
      400,
      `Workspace name is too long (max ${WORKSPACE_NAME_MAX} chars)`,
      undefined,
      'invalid_name',
    );
  }
  return name;
}

// Slugs are normalized by trimming and lowercasing, then validated against the
// shared slug rule. We do not silently rewrite spaces or underscores; invalid
// input is a 400 so the caller can show the field error.
export function normalizeWorkspaceSlug(raw) {
  const slug = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!slug) throw new HttpError(400, 'Workspace slug is required', undefined, 'invalid_slug');
  if (slug.length > WORKSPACE_SLUG_MAX) {
    throw new HttpError(
      400,
      `Workspace slug is too long (max ${WORKSPACE_SLUG_MAX} chars)`,
      undefined,
      'invalid_slug',
    );
  }
  if (!WORKSPACE_SLUG_RE.test(slug)) {
    throw new HttpError(
      400,
      'Workspace slug must match ^[a-z0-9][a-z0-9-]*$',
      undefined,
      'invalid_slug',
    );
  }
  return slug;
}

export function normalizeWorkspaceCreate(input = {}) {
  return {
    name: normalizeWorkspaceName(input.name),
    slug: normalizeWorkspaceSlug(input.slug),
  };
}

export function normalizeWorkspaceRename(input = {}) {
  return {
    name: normalizeWorkspaceName(input.name),
    slug: normalizeWorkspaceSlug(input.slug),
  };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Exact normalized email: trim + lowercase only. No Gmail dot/plus folding and no
// domain folding; claim matches the verified Google email byte-for-byte (Cipher F6).
export function normalizeInviteEmail(raw) {
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!email || email.length > 320 || !EMAIL_RE.test(email)) {
    throw new HttpError(400, 'A valid email is required', undefined, 'invalid_email');
  }
  return email;
}

export function normalizeInviteRole(raw) {
  const role = typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase() : 'member';
  if (!SPACES_ROLE_SET.has(role)) {
    throw new HttpError(400, 'Role must be owner, admin or member', undefined, 'invalid_role');
  }
  return role;
}

export function normalizeInviteCreate(input = {}) {
  return {
    email: normalizeInviteEmail(input.email),
    role: normalizeInviteRole(input.role),
  };
}

export function normalizeMemberRoleUpdate(input = {}) {
  const role = typeof input.role === 'string' ? input.role.trim().toLowerCase() : '';
  if (!SPACES_ROLE_SET.has(role)) {
    throw new HttpError(400, 'Role must be owner, admin or member', undefined, 'invalid_role');
  }
  return { role };
}

export function inviteExpiryFor(now = null) {
  return inviteExpiresAt(now || new Date().toISOString(), INVITE_TTL_MS);
}

export function inviteStatus(row, now = null) {
  if (!row) return null;
  if (row.accepted_at) return 'accepted';
  if (row.revoked_at) return 'revoked';
  if (row.expired_at) return 'expired';
  if (inviteIsExpired(row, now || new Date().toISOString())) return 'expired';
  return 'pending';
}

export function inviteOut(row, { now = null } = {}) {
  if (!row) return null;
  const status = inviteStatus(row, now);
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    email: row.email,
    role: normalizeMembershipRole(row.role) || row.role || null,
    status,
    expired: status === 'expired',
    invited_by: row.invited_by ?? null,
    created_at: row.created_at ?? null,
    expires_at: row.expires_at ?? null,
    expired_at: row.expired_at ?? null,
    accepted_at: row.accepted_at ?? null,
    accepted_by: row.accepted_by ?? null,
    revoked_at: row.revoked_at ?? null,
  };
}

export function memberOut(row, user = null) {
  if (!row) return null;
  const rawRole = row.role ?? null;
  const role = normalizeMembershipRole(rawRole);
  const out = {
    user_id: row.user_id,
    workspace_id: row.workspace_id,
    role,
    raw_role: rawRole,
    legacy_role: role !== rawRole,
    email: user ? user.email ?? null : null,
    name: user ? user.name ?? null : null,
    created_at: row.created_at ?? null,
  };
  return out;
}

export function workspaceOut(row, role = null) {
  if (!row) return null;
  const out = {
    id: row.id,
    name: row.name,
    slug: row.slug,
    created_by: row.created_by ?? null,
    created_at: row.created_at ?? null,
    archived_at: row.archived_at ?? null,
  };
  if (role) out.role = role;
  return out;
}

export function workspaceListItemOut(membership) {
  const ws = membership.workspace;
  return {
    id: ws.id,
    workspace_id: ws.id,
    name: ws.name,
    slug: ws.slug,
    role: normalizeMembershipRole(membership.role),
    created_at: ws.created_at ?? null,
    archived_at: ws.archived_at ?? null,
  };
}

export function isArchivedWorkspace(workspace) {
  return Boolean(workspace && workspace.archived_at);
}
