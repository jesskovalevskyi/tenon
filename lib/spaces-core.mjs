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

// --- Unified workspace keys (Keys M0.1) --------------------------------------
// One workspace credential, service-namespaced scopes. Spaces is the single
// writer of the top-level workspace_keys store; services read it.
export const WORKSPACE_KEY_SCOPES = [
  'tasks:read',
  'tasks:write',
  'workforce:read',
  'workforce:sync',
  'flows:read',
  'flows:write',
  'reports:read',
  'reports:write',
  'spaces:read',
  'spaces:write',
];
export const WORKSPACE_KEY_SCOPE_SET = new Set(WORKSPACE_KEY_SCOPES);
// Keys M0 offers tasks + workforce scopes; flows/reports scopes gate the tenon
// Flows and work-log report routes (WL-1/WL-5, KEYS-M0-01); spaces:read/write are
// defined but not offered until Keys M1 (no keyed Spaces API yet).
export const WORKSPACE_KEY_DEFAULT_SCOPES = ['tasks:read', 'workforce:read'];
export const WORKSPACE_KEY_SCOPE_REQUIRES = {
  'tasks:write': 'tasks:read',
  'workforce:sync': 'workforce:read',
  'flows:write': 'flows:read',
  'reports:write': 'reports:read',
  'spaces:write': 'spaces:read',
};

export function normalizeWorkspaceKeyLabel(raw) {
  const label = typeof raw === 'string' ? raw.trim() : '';
  if (!label) {
    throw new HttpError(400, 'label is required (1-100 chars)', undefined, 'invalid_label');
  }
  if (label.length > 100) {
    throw new HttpError(400, 'label is too long (max 100 chars)', undefined, 'invalid_label');
  }
  return label;
}

export function normalizeStoredKeyScopes(scopes) {
  if (Array.isArray(scopes)) return scopes.filter((s) => typeof s === 'string');
  if (typeof scopes === 'string') {
    try {
      const parsed = JSON.parse(scopes);
      return Array.isArray(parsed) ? parsed.filter((s) => typeof s === 'string') : [];
    } catch {
      return [];
    }
  }
  return [];
}

export function normalizeWorkspaceKeyScopes(scopes) {
  let input;
  if (scopes === undefined || scopes === null) input = [...WORKSPACE_KEY_DEFAULT_SCOPES];
  else if (!Array.isArray(scopes)) {
    throw new HttpError(400, 'scopes must be an array of strings', undefined, 'invalid_scopes');
  } else input = scopes;
  if (input.length === 0) {
    throw new HttpError(400, 'At least one scope is required', undefined, 'invalid_scopes');
  }
  const out = [];
  for (const raw of input) {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new HttpError(400, 'scopes must contain non-empty strings', undefined, 'invalid_scopes');
    }
    const scope = raw.trim();
    if (!WORKSPACE_KEY_SCOPE_SET.has(scope)) {
      throw new HttpError(400, `Unsupported scope: ${scope}`, undefined, 'unsupported_scope');
    }
    if (!out.includes(scope)) out.push(scope);
  }
  for (const scope of out) {
    const required = WORKSPACE_KEY_SCOPE_REQUIRES[scope];
    if (required && !out.includes(required)) {
      throw new HttpError(
        400,
        `${scope} requires ${required}`,
        { scope, requires: required },
        'scope_requires',
      );
    }
  }
  return WORKSPACE_KEY_SCOPES.filter((s) => out.includes(s));
}

// Metadata only. Never includes key_hash or plaintext.
export function workspaceKeyOut(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    prefix: row.prefix ?? null,
    label: row.label ?? null,
    scopes: normalizeStoredKeyScopes(row.scopes),
    created_by: row.created_by ?? null,
    created_at: row.created_at ?? null,
    last_used_at: row.last_used_at ?? null,
    revoked_at: row.revoked_at ?? null,
    rotated_from: row.rotated_from ?? null,
    status: row.revoked_at ? 'revoked' : 'active',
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
    purging_at: row.purging_at ?? null,
    purging: Boolean(row.purging_at),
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

export function isPurgingWorkspace(workspace) {
  return Boolean(workspace && workspace.purging_at);
}

// Workspaces that the purge route must never delete, even if a caller is owner.
// wf_default/default is the shared Workforce fixture workspace; main is the
// operator/main workspace. Spaces purge is for tenant workspaces only.
export const PROTECTED_WORKSPACE_IDS = new Set(['ws_default', 'wf_default', 'main', 'ws_main']);
export const PROTECTED_WORKSPACE_SLUGS = new Set(['default', 'main', 'public']);

export function isProtectedWorkspace(workspace) {
  if (!workspace) return false;
  return PROTECTED_WORKSPACE_IDS.has(String(workspace.id || ''))
    || PROTECTED_WORKSPACE_SLUGS.has(String(workspace.slug || '').toLowerCase());
}

// Reserve the protected slugs (default, main, public) for operator/admin
// tooling. Normal users must not be able to claim them through the HTTP
// workspace-create flow (Cipher F3).
export function assertWorkspaceSlugAvailable(slug) {
  const normalized = String(slug || '').trim().toLowerCase();
  if (PROTECTED_WORKSPACE_SLUGS.has(normalized)) {
    throw new HttpError(409, `Workspace slug is reserved: ${normalized}`, undefined, 'slug_reserved');
  }
  return normalized;
}

// A protected workspace keeps its slug forever (rename would remove purge
// protection and break slug-pinned resolution), and no other workspace may
// rename itself onto a protected slug (Cipher F7/F3).
export function assertWorkspaceRenameAllowed(workspace, nextSlug) {
  const next = String(nextSlug || '').trim().toLowerCase();
  const current = String(workspace && workspace.slug ? workspace.slug : '').trim().toLowerCase();
  if (next === current) return next;
  if (isProtectedWorkspace(workspace) || PROTECTED_WORKSPACE_SLUGS.has(next)) {
    throw new HttpError(409, 'Workspace slug is reserved', undefined, 'slug_reserved');
  }
  return next;
}

// Minimal public projection for the public preview endpoint: no created_by,
// timestamps or purge state (Cipher F5).
export function publicWorkspaceOut(row) {
  if (!row) return null;
  return { id: row.id, name: row.name, slug: row.slug };
}

// Purge confirmation accepts confirm_slug (canonical) or confirm/slug aliases,
// from the query string or a JSON body.
export function normalizePurgeConfirm(input = {}, workspace) {
  const raw = input.confirm_slug ?? input.confirm ?? input.slug;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new HttpError(400, 'Type the workspace slug to confirm', undefined, 'confirm_slug_required');
  }
  const typed = raw.trim().toLowerCase();
  if (!workspace || typed !== workspace.slug) {
    throw new HttpError(400, 'Typed slug does not match this workspace', undefined, 'slug_mismatch');
  }
  return typed;
}

export function normalizeDeleteNow(value) {
  if (value === true) return true;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    return v === '1' || v === 'true' || v === 'yes';
  }
  return false;
}

// Archive is a destructive-looking action: the caller types the workspace slug.
// Accept confirm_slug (canonical), plus slug/confirm aliases used by forms.
export function normalizeArchiveConfirm(input = {}, workspace) {
  const raw = input.confirm_slug ?? input.slug ?? input.confirm;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new HttpError(400, 'Type the workspace slug to confirm', undefined, 'confirm_slug_required');
  }
  const typed = raw.trim().toLowerCase();
  if (!workspace || typed !== workspace.slug) {
    throw new HttpError(400, 'Typed slug does not match this workspace', undefined, 'slug_mismatch');
  }
  return typed;
}

// --- Service-usage registry (M0.4) -----------------------------------------

const SERVICE_NAMES = {
  tasks: 'Tasks',
  workforce: 'Workforce',
  context4: 'Context4',
  workflows: 'Workflows',
  boxwith: 'BoxWith',
};

function isoOrNull(value) {
  if (!value) return null;
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value.toDate === 'function') {
    const d = value.toDate();
    return d instanceof Date ? d.toISOString() : null;
  }
  return null;
}

function latestIso(...values) {
  let best = null;
  for (const value of values) {
    const iso = isoOrNull(value);
    if (iso && (!best || iso > best)) best = iso;
  }
  return best;
}

// Counts only: keep numeric fields (and nested numeric maps such as by_state);
// drop names, rosters, alerts and anything else that is not a count.
function numericMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value;
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      const nested = {};
      for (const [nestedKey, nestedValue] of Object.entries(value)) {
        if (typeof nestedValue === 'number' && Number.isFinite(nestedValue)) nested[nestedKey] = nestedValue;
      }
      if (Object.keys(nested).length) out[key] = nested;
    }
  }
  return out;
}

export function buildServiceCards({ workspace, usage = {}, urls = {} } = {}) {
  const slug = workspace?.slug || '';
  const tenonBase = String(urls.tenon || 'https://tenon.page').replace(/\/+$/, '');
  const workforceBase = String(urls.workforce || 'https://crew.tenon.page').replace(/\/+$/, '');
  const context4Base = String(urls.context4 || 'https://context4.tenon.page').replace(/\/+$/, '');

  const tasksRaw = usage.tasks || null;
  const tasksCounts = {
    tasks: 0,
    goals: 0,
    open_action_items: 0,
    queue: 0,
    ...numericMap(tasksRaw?.counts),
  };
  const tasksUsed = Boolean(tasksRaw)
    || (tasksCounts.tasks || 0) > 0
    || (tasksCounts.goals || 0) > 0
    || (tasksCounts.open_action_items || 0) > 0;

  const workforceRaw = usage.workforce || null;
  const workforceCounts = {
    employees: 0,
    teams: 0,
    positions: 0,
    reporting_edges: 0,
    ...numericMap(workforceRaw?.counts),
  };
  const workforceUsed = Boolean(workforceRaw)
    || (workforceCounts.employees || 0) > 0
    || (workforceCounts.teams || 0) > 0;

  const context = usage.context4 || {};
  const contextGoals = Number.isFinite(Number(context.goals)) ? Number(context.goals) : 0;
  const contextEmployees = Number.isFinite(Number(context.employees)) ? Number(context.employees) : 0;
  const contextTotal = contextGoals + contextEmployees;

  const linkFor = (path) => (slug ? `${path}/w/${encodeURIComponent(slug)}/` : null);

  return [
    {
      service: 'tasks',
      name: SERVICE_NAMES.tasks,
      status: tasksUsed ? 'used' : 'not_used',
      used: tasksUsed,
      counts: tasksCounts,
      last_activity_at: latestIso(tasksRaw?.updated_at, tasksRaw?.heartbeat_at),
      link_url: linkFor(tenonBase),
      note: null,
    },
    {
      service: 'workforce',
      name: SERVICE_NAMES.workforce,
      status: workforceUsed ? 'used' : 'not_used',
      used: workforceUsed,
      counts: workforceCounts,
      last_activity_at: latestIso(workforceRaw?.updated_at, workforceRaw?.last_sync_at),
      link_url: linkFor(workforceBase),
      note: null,
    },
    {
      service: 'context4',
      name: SERVICE_NAMES.context4,
      status: 'referenced_only',
      used: contextTotal > 0,
      counts: { goals: contextGoals, employees: contextEmployees, total: contextTotal },
      last_activity_at: isoOrNull(context.last_activity_at),
      link_url: context4Base,
      note: 'referenced only',
    },
    {
      service: 'workflows',
      name: SERVICE_NAMES.workflows,
      status: 'not_used',
      used: false,
      counts: null,
      last_activity_at: null,
      link_url: null,
      note: 'not used',
    },
    {
      service: 'boxwith',
      name: SERVICE_NAMES.boxwith,
      status: 'not_used',
      used: false,
      counts: null,
      last_activity_at: null,
      link_url: null,
      note: 'not used',
    },
  ];
}
