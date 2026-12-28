// Spaces M0.1 — shared validation, roles and output shapes.
// Pure helpers; no store or HTTP here.

import {
  HttpError,
  WORKSPACE_NAME_MAX,
  WORKSPACE_SLUG_MAX,
  WORKSPACE_SLUG_RE,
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
