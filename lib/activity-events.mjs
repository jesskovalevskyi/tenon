// Activity event contract + active-user metric core.
//
// One append-only event row/doc per meaningful action. Stored fields are exactly:
//   user_id, workspace_id, product, action, ts, day
// No email, name, IP, user-agent, token or request body is ever stored.
//
// The active-user metric counts distinct EXTERNAL user_id values with >=1 event in
// the trailing window. Internal identities come from lib/external-workspaces.mjs;
// the email list used there is never written into an event row.

import { HttpError } from './core.mjs';
import { INTERNAL_USER_IDS } from './external-workspaces.mjs';

export const ACTIVITY_EVENT_FIELDS = Object.freeze([
  'user_id', 'workspace_id', 'product', 'action', 'ts', 'day',
]);

export const ACTIVITY_PRODUCTS = Object.freeze([
  'tenon', 'workforce', 'spaces', 'context4',
]);

export const ACTIVITY_ACTIONS_BY_PRODUCT = Object.freeze({
  tenon: Object.freeze([
    'task_create',
    'task_update',
    'task_transition',
    'goal_create',
    'goal_update',
    'action_item_answer',
  ]),
  workforce: Object.freeze(['workforce_write']),
  spaces: Object.freeze(['spaces_write']),
  context4: Object.freeze(['context_load']),
});

export const ACTIVE_USERS_SOURCE = 'Tenon activity events';
export const ACTIVE_USERS_DEFAULT_DAYS = 30;
export const ACTIVE_USERS_MIN_DAYS = 1;
export const ACTIVE_USERS_MAX_DAYS = 90;
export const MAX_ACTIVITY_BATCH = 50;

const DAY_MS = 24 * 60 * 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV6_RE = /^[0-9a-f:]+$/i;
const JWT_RE = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const TOKEN_PREFIX_RE = /^(?:bearer|basic|token|sk_|pk_|tnn_|ya29\.|ghp_|xoxb-)/i;
const LONG_HEX_RE = /^[0-9a-f]{32,}$/i;
const OPAQUE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function invalid(message, field) {
  return new HttpError(400, message, { field }, 'invalid_activity_event');
}

// Rejects values shaped like PII or credentials: emails, names with spaces, IPs,
// JWTs, bearer/API tokens, and long hex token-like strings.
export function isPiiShaped(value) {
  if (typeof value !== 'string') return true;
  const text = value.trim();
  if (!text || text !== value) return true;
  if (text.includes('@')) return true;
  if (EMAIL_RE.test(text)) return true;
  if (/\s/.test(text)) return true;
  if (IPV4_RE.test(text)) return true;
  if (text.includes(':') && IPV6_RE.test(text) && /^[0-9a-f:]+$/i.test(text)) return true;
  if (JWT_RE.test(text)) return true;
  if (TOKEN_PREFIX_RE.test(text)) return true;
  if (LONG_HEX_RE.test(text)) return true;
  return false;
}

export function clampActiveUserDays(raw) {
  if (raw === undefined || raw === null || raw === '') return ACTIVE_USERS_DEFAULT_DAYS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return ACTIVE_USERS_DEFAULT_DAYS;
  const whole = Math.trunc(parsed);
  if (whole < ACTIVE_USERS_MIN_DAYS) return ACTIVE_USERS_MIN_DAYS;
  if (whole > ACTIVE_USERS_MAX_DAYS) return ACTIVE_USERS_MAX_DAYS;
  return whole;
}

export function activityWindow({ days = ACTIVE_USERS_DEFAULT_DAYS, now = new Date().toISOString() } = {}) {
  const clampedDays = clampActiveUserDays(days);
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) throw new HttpError(400, 'now must be a valid ISO timestamp');
  const nowIso = new Date(nowMs).toISOString();
  const startMs = nowMs - clampedDays * DAY_MS;
  return {
    days: clampedDays,
    nowMs,
    nowIso,
    startMs,
    windowStart: new Date(startMs).toISOString(),
  };
}

export function validateActivityEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalid('Activity event must be a JSON object', 'event');
  }
  const keys = Object.keys(raw);
  for (const key of keys) {
    if (!ACTIVITY_EVENT_FIELDS.includes(key)) {
      throw invalid(`Unknown activity event field: ${key}`, key);
    }
  }
  for (const field of ACTIVITY_EVENT_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(raw, field)) {
      throw invalid(`Missing activity event field: ${field}`, field);
    }
  }

  const userId = raw.user_id;
  if (typeof userId !== 'string' || !userId) throw invalid('user_id must be a non-empty string', 'user_id');
  if (isPiiShaped(userId)) throw invalid('user_id must be an opaque identifier, not PII', 'user_id');
  if (!OPAQUE_ID_RE.test(userId)) throw invalid('user_id must be an opaque identifier', 'user_id');

  let workspaceId = raw.workspace_id;
  if (workspaceId !== null) {
    if (typeof workspaceId !== 'string' || !workspaceId) {
      throw invalid('workspace_id must be a string or null', 'workspace_id');
    }
    if (isPiiShaped(workspaceId)) throw invalid('workspace_id must be an opaque identifier', 'workspace_id');
    if (!WORKSPACE_ID_RE.test(workspaceId)) throw invalid('workspace_id must be an opaque identifier', 'workspace_id');
  }

  const product = raw.product;
  if (typeof product !== 'string' || !ACTIVITY_PRODUCTS.includes(product)) {
    throw invalid(`product must be one of: ${ACTIVITY_PRODUCTS.join(', ')}`, 'product');
  }

  const action = raw.action;
  const allowedActions = ACTIVITY_ACTIONS_BY_PRODUCT[product] || [];
  if (typeof action !== 'string' || !allowedActions.includes(action)) {
    throw invalid(`action must be one of: ${allowedActions.join(', ')}`, 'action');
  }

  const tsRaw = raw.ts;
  if (typeof tsRaw !== 'string' || !tsRaw.trim()) {
    throw invalid('ts must be an ISO timestamp', 'ts');
  }
  const tsMs = Date.parse(tsRaw);
  if (!Number.isFinite(tsMs)) throw invalid('ts must be an ISO timestamp', 'ts');
  const ts = new Date(tsMs).toISOString();
  const expectedDay = ts.slice(0, 10);

  const day = raw.day;
  if (typeof day !== 'string' || !DAY_RE.test(day)) {
    throw invalid('day must be YYYY-MM-DD', 'day');
  }
  if (day !== expectedDay) {
    throw invalid('day must match the UTC date of ts', 'day');
  }

  return {
    user_id: userId,
    workspace_id: workspaceId,
    product,
    action,
    ts,
    day,
  };
}

export function validateActivityBatch(events) {
  if (!Array.isArray(events)) throw invalid('events must be an array', 'events');
  if (events.length === 0) throw invalid('At least one activity event is required', 'events');
  if (events.length > MAX_ACTIVITY_BATCH) {
    throw new HttpError(
      400,
      `At most ${MAX_ACTIVITY_BATCH} activity events per request`,
      { max: MAX_ACTIVITY_BATCH },
      'activity_batch_too_large'
    );
  }
  const out = [];
  for (let i = 0; i < events.length; i += 1) {
    try {
      out.push(validateActivityEvent(events[i]));
    } catch (err) {
      if (err instanceof HttpError) {
        const details = err.details && typeof err.details === 'object' ? { ...err.details } : {};
        details.index = i;
        throw new HttpError(err.status, err.message, details, err.code);
      }
      throw err;
    }
  }
  return out;
}

// events: iterable of stored rows ({ user_id, workspace_id, product, action, ts, day }).
// Returns the public metric payload; never includes user ids or PII.
export function computeActiveUsersMetric(events, {
  days = ACTIVE_USERS_DEFAULT_DAYS,
  now = new Date().toISOString(),
  internalIds = INTERNAL_USER_IDS,
} = {}) {
  const win = activityWindow({ days, now });
  const internal = new Set((internalIds || []).map(String));
  const activeUsers = new Set();
  const byWorkspace = new Map();
  const byProduct = new Map();

  for (const event of events || []) {
    if (!event) continue;
    const userId = event.user_id === undefined || event.user_id === null
      ? ''
      : String(event.user_id);
    if (!userId || internal.has(userId)) continue;
    const tsMs = Date.parse(event.ts);
    if (!Number.isFinite(tsMs)) continue;
    if (tsMs < win.startMs || tsMs > win.nowMs) continue;

    activeUsers.add(userId);

    const wsKey = event.workspace_id === undefined ? null : event.workspace_id;
    byWorkspace.set(wsKey, (byWorkspace.get(wsKey) || new Set()).add(userId));

    const product = event.product === undefined || event.product === null
      ? ''
      : String(event.product);
    byProduct.set(product, (byProduct.get(product) || new Set()).add(userId));
  }

  const workspaceRows = [...byWorkspace.entries()]
    .map(([workspaceId, set]) => ({ workspace_id: workspaceId, count: set.size }))
    .sort((a, b) => {
      const ak = a.workspace_id === null ? '' : String(a.workspace_id);
      const bk = b.workspace_id === null ? '' : String(b.workspace_id);
      return ak.localeCompare(bk);
    });

  const productRows = [...byProduct.entries()]
    .map(([product, set]) => ({ product, count: set.size }))
    .sort((a, b) => {
      const ai = ACTIVITY_PRODUCTS.indexOf(a.product);
      const bi = ACTIVITY_PRODUCTS.indexOf(b.product);
      if (ai !== bi) return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi);
      return a.product.localeCompare(b.product);
    });

  return {
    count: activeUsers.size,
    days: win.days,
    window_start: win.windowStart,
    computed_at: win.nowIso,
    as_of: win.nowIso,
    source: ACTIVE_USERS_SOURCE,
    by_workspace: workspaceRows,
    by_product: productRows,
  };
}
