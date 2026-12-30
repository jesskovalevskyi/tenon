// Structured logging for failed requests.
//
// One JSON line per request whose response status is >= 400. The line is
// emitted from a `finish`/`close` listener so it always reflects the final
// status and never fires twice. Fields are intentionally limited: no email,
// body, query string, IP or user-agent.

import { randomUUID } from 'node:crypto';

const DEFAULT_ERROR_CODES = {
  400: 'bad_request',
  401: 'unauthorized',
  402: 'payment_required',
  403: 'forbidden',
  404: 'not_found',
  405: 'method_not_allowed',
  406: 'not_acceptable',
  408: 'request_timeout',
  409: 'conflict',
  410: 'gone',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  422: 'unprocessable_entity',
  429: 'rate_limited',
  500: 'internal_error',
  501: 'not_implemented',
  502: 'bad_gateway',
  503: 'service_unavailable',
  504: 'gateway_timeout',
};

export function defaultErrorCode(status) {
  const n = Number(status);
  if (Number.isFinite(n) && DEFAULT_ERROR_CODES[n]) return DEFAULT_ERROR_CODES[n];
  if (Number.isFinite(n) && n >= 500) return 'internal_error';
  if (Number.isFinite(n) && n >= 400) return `http_${n}`;
  return 'ok';
}

// Token-bearing path segments (invite/accept/API-key links) must never reach
// the log. Redact the segment following a known token marker to `:token`.
const TOKEN_MARKERS = new Set([
  'invite', 'invites', 'accept', 'accept-invite', 'accept_invite',
  'api-key', 'api-keys', 'api_key', 'api_keys', 'key', 'keys',
  'token', 'tokens', 'reset', 'verify',
]);

function redactTokenSegments(pathname) {
  const parts = pathname.split('/');
  for (let i = 1; i < parts.length; i++) {
    if (!parts[i]) continue;
    const marker = parts[i - 1].toLowerCase();
    if (TOKEN_MARKERS.has(marker) && parts[i] !== ':token') parts[i] = ':token';
  }
  return parts.join('/');
}

function requestPath(req) {
  const raw = String(req && req.url ? req.url : '/');
  let end = raw.length;
  const q = raw.indexOf('?');
  if (q !== -1) end = Math.min(end, q);
  const h = raw.indexOf('#');
  if (h !== -1) end = Math.min(end, h);
  const pathname = raw.slice(0, end);
  return redactTokenSegments(pathname || '/');
}

function newRequestId() {
  return `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

export function startRequestLog(req, res, { requestId = null } = {}) {
  const startedAt = process.hrtime.bigint();
  const state = {
    requestId: requestId || req.tenonRequestId || newRequestId(),
    workspace: null,
    errorCode: null,
    done: false,
  };
  res.tenonRequestLog = state;

  const emit = () => {
    if (state.done) return;
    state.done = true;
    try {
      const status = Number(res.statusCode) || 0;
      if (status < 400) return;
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      const line = {
        severity: status >= 500 ? 'ERROR' : 'WARNING',
        event: 'request_failed',
        method: req.method || 'GET',
        path: requestPath(req),
        status,
        error_code: state.errorCode || defaultErrorCode(status),
        request_id: state.requestId,
        workspace: state.workspace,
        duration_ms: Math.round(durationMs),
      };
      const json = JSON.stringify(line);
      if (status >= 500) console.error(json);
      else console.log(json);
    } catch {
      // Logging is best-effort and must never break the response.
    }
  };

  res.once('finish', emit);
  res.once('close', emit);
  return state;
}

export function setRequestErrorCode(res, code) {
  const state = res && res.tenonRequestLog;
  if (!state) return;
  if (typeof code === 'string' && code) state.errorCode = code;
}

export function setRequestWorkspace(res, workspace) {
  const state = res && res.tenonRequestLog;
  if (!state) return;
  if (typeof workspace === 'string') {
    state.workspace = workspace || null;
    return;
  }
  if (workspace && typeof workspace.slug === 'string') {
    state.workspace = workspace.slug;
  }
}
