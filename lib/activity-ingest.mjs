// Shared client for posting opaque activity events to Tenon's ingest endpoint.
//
// Contract (slice 1): POST <tenon>/api/service/activity-events
//   Authorization: Bearer <service token>
//   body: { "event": { user_id, workspace_id, product, action, ts, day } }
//
// Design rules:
// - Fail-open: every error is swallowed and logged without the token or body.
// - Bounded: a timeout aborts the request so a slow ingest never piles up sockets.
// - No PII: only an opaque user_id/workspace_id leave the process; callers pass
//   the already-opaque ids (usr_..., ws_...), never emails or names.

const OPAQUE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const LONG_HEX_RE = /^[0-9a-f]{32,}$/i;
const TOKEN_PREFIX_RE = /^(?:bearer|basic|token|sk_|pk_|tnn_|ya29\.|ghp_|xoxb-)/i;

export const ACTIVITY_INGEST_PATH = '/api/service/activity-events';
export const ACTIVITY_INGEST_TIMEOUT_MS = 2000;

export function isOpaqueUserId(value) {
  if (typeof value !== 'string' || !value) return false;
  if (value.includes('@') || /\s/.test(value)) return false;
  if (TOKEN_PREFIX_RE.test(value)) return false;
  if (LONG_HEX_RE.test(value)) return false;
  return OPAQUE_ID_RE.test(value);
}

export function isOpaqueWorkspaceId(value) {
  if (value === null || value === undefined) return true;
  if (typeof value !== 'string' || !value) return false;
  if (value.includes('@') || /\s/.test(value)) return false;
  if (LONG_HEX_RE.test(value)) return false;
  return WORKSPACE_ID_RE.test(value);
}

export function buildActivityEvent({
  userId, workspaceId = null, product, action, now = new Date().toISOString(),
}) {
  if (!isOpaqueUserId(userId)) return null;
  const ws = workspaceId === undefined || workspaceId === '' ? null : workspaceId;
  if (!isOpaqueWorkspaceId(ws)) return null;
  if (!product || !action) return null;
  const tsMs = Date.parse(now);
  if (!Number.isFinite(tsMs)) return null;
  const ts = new Date(tsMs).toISOString();
  return {
    user_id: userId,
    workspace_id: ws,
    product,
    action,
    ts,
    day: ts.slice(0, 10),
  };
}

export function createActivityEmitter({
  url = '',
  token = '',
  product,
  action,
  fetchImpl = globalThis.fetch,
  timeoutMs = ACTIVITY_INGEST_TIMEOUT_MS,
  logger = console,
  now = () => new Date().toISOString(),
} = {}) {
  const ingestUrl = String(url || '').trim();
  const serviceToken = String(token || '').trim();

  return function emitActivity(userId, workspaceId = null) {
    try {
      if (!ingestUrl || !serviceToken || typeof fetchImpl !== 'function') {
        return Promise.resolve(false);
      }
      const event = buildActivityEvent({
        userId, workspaceId, product, action, now: now(),
      });
      if (!event) return Promise.resolve(false);

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      const request = Promise.resolve()
        .then(() => fetchImpl(ingestUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${serviceToken}`,
          },
          body: JSON.stringify({ event }),
          signal: controller.signal,
        }))
        .then(async (res) => {
          try { await res.arrayBuffer(); } catch { /* ignore body */ }
          return Boolean(res && res.ok);
        })
        .catch((err) => {
          const name = err && err.name ? err.name : 'Error';
          if (logger && typeof logger.warn === 'function') {
            logger.warn(`[activity] ingest failed (${name})`);
          }
          return false;
        })
        .finally(() => clearTimeout(timer));

      return request;
    } catch (err) {
      const name = err && err.name ? err.name : 'Error';
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`[activity] ingest failed (${name})`);
      }
      return Promise.resolve(false);
    }
  };
}
