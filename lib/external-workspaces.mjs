// External workspace metric core: unique external owners with at least one live
// workspace, plus the cached metrics/external_workspaces document helpers.
//
// Internal identities are pinned here from the production user_emails index
// (2026-12-30): Slava usr_a412a356bcd9, Ivanna usr_2bbb3bb24e55. Email is a
// lowercased safety net.

export const INTERNAL_USER_IDS = Object.freeze([
  'usr_a412a356bcd9', // viacheslav@kovalevskyi.com
  'usr_2bbb3bb24e55', // ivanna.sak@gmail.com
]);

export const INTERNAL_EMAILS = Object.freeze([
  'viacheslav@kovalevskyi.com',
  'ivanna.sak@gmail.com',
]);

export const EXTERNAL_WORKSPACES_METRIC_KEY = 'external_workspaces';
export const EXTERNAL_WORKSPACES_STALE_MS = 2 * 60 * 60 * 1000; // 2 hours
export const EXTERNAL_WORKSPACES_LIMIT = 100;

const INTERNAL_ID_SET = new Set(INTERNAL_USER_IDS);
const INTERNAL_EMAIL_SET = new Set(INTERNAL_EMAILS.map((e) => e.toLowerCase()));

export function isInternalOwner(userId, email) {
  if (userId && INTERNAL_ID_SET.has(String(userId))) return true;
  if (email && INTERNAL_EMAIL_SET.has(String(email).trim().toLowerCase())) return true;
  return false;
}

export function workspaceIsLive(ws) {
  if (!ws) return false;
  return !ws.archived_at && !ws.purging_at;
}

// entries: [{ id, live, owners: [{ user_id, email }] }]
export function computeExternalWorkspacesMetric(entries, { now = new Date().toISOString() } = {}) {
  const externalUserIds = new Set();
  const liveWorkspaceIds = new Set();
  let missingOwner = 0;
  let internalExcluded = 0;

  for (const entry of entries || []) {
    if (!entry || !entry.live) continue;
    const owners = Array.isArray(entry.owners) ? entry.owners : [];
    if (owners.length === 0) {
      missingOwner += 1;
      continue;
    }
    let hasExternal = false;
    for (const owner of owners) {
      const uid = owner && owner.user_id ? String(owner.user_id) : null;
      if (!uid) continue;
      const email = owner.email ? String(owner.email).trim().toLowerCase() : null;
      if (isInternalOwner(uid, email)) continue;
      externalUserIds.add(uid);
      hasExternal = true;
    }
    if (hasExternal) liveWorkspaceIds.add(entry.id);
    else internalExcluded += 1;
  }

  return {
    count: externalUserIds.size,
    live_workspaces: liveWorkspaceIds.size,
    computed_at: now,
    missing_owner: missingOwner,
    internal_excluded: internalExcluded,
  };
}

export function metricFields(doc) {
  if (!doc) return null;
  return {
    count: Number(doc.count || 0),
    live_workspaces: Number(doc.live_workspaces || 0),
    computed_at: doc.computed_at || null,
    missing_owner: Number(doc.missing_owner || 0),
    internal_excluded: Number(doc.internal_excluded || 0),
  };
}

export function metricIsStale(doc, { nowMs = Date.now(), staleMs = EXTERNAL_WORKSPACES_STALE_MS } = {}) {
  if (!doc) return true;
  if (doc.stale === true) return true;
  const computed = Date.parse(doc.computed_at || '');
  if (!Number.isFinite(computed)) return true;
  return nowMs - computed > staleMs;
}

export function parseOwnerArrays(row) {
  const parse = (value) => {
    if (Array.isArray(value)) return value;
    if (typeof value !== 'string' || !value) return [];
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
  const ids = parse(row.owner_user_ids);
  const emails = parse(row.owner_emails);
  if (ids.length > 0) {
    return ids.map((id, index) => ({ user_id: id, email: emails[index] ?? null }));
  }
  if (row.owner_user_id) {
    return [{ user_id: row.owner_user_id, email: row.owner_email ?? emails[0] ?? null }];
  }
  return [];
}
