// Invite emails via the Resend HTTP API (no npm dependencies).
//
// Zero-side-effect module: reads RESEND_API_KEY / RESEND_FROM at call time so
// tests can inject a mock fetch and operators can rotate secrets without a
// code change. Sending never throws into a route; callers get a result object.
//
// Env:
//   RESEND_API_KEY       — Resend API key. Absent => skipped (no fetch).
//   RESEND_FROM          — From header (default `Tenon <invites@tenon.page>`).
//   RESEND_WEBHOOK_SECRET — Svix signing secret (`whsec_...`) for bounces.
import crypto from 'node:crypto';

export const RESEND_API_URL = 'https://api.resend.com/emails';
export const DEFAULT_RESEND_FROM = 'Tenon <invites@tenon.page>';
export const DEFAULT_TIMEOUT_MS = 5000;
export const DEFAULT_WEBHOOK_TOLERANCE_MS = 5 * 60 * 1000;
export const INVITE_TTL_DAYS = 14;

export function isInviteEmailEnabled(env = process.env) {
  return Boolean(env && typeof env.RESEND_API_KEY === 'string' && env.RESEND_API_KEY.trim());
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function singleLine(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

export function buildInviteEmail({ workspaceName, inviteLink, expiresAt = null } = {}) {
  const ws = singleLine(workspaceName) || 'a workspace';
  const link = String(inviteLink ?? '').trim();
  const subject = `You're invited to ${ws} on Tenon`;
  const expiryText = expiresAt
    ? `This invite expires on ${singleLine(expiresAt)}.`
    : `This invite expires in ${INVITE_TTL_DAYS} days.`;
  const text = [
    `You're invited to join ${ws} on Tenon.`,
    '',
    'Sign in to accept the invite:',
    link,
    '',
    expiryText,
    '',
    'If you were not expecting this invite, you can ignore this email.',
  ].join('\n');
  const safeWs = escapeHtml(ws);
  const safeLink = escapeHtml(link);
  const safeExpiry = escapeHtml(expiryText);
  const html = `<!doctype html>
<html lang="en">
  <body style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1f2328;line-height:1.5">
    <h1 style="font-size:20px">You're invited to ${safeWs} on Tenon</h1>
    <p>Sign in to accept the invite:</p>
    <p><a href="${safeLink}">${safeLink}</a></p>
    <p>${safeExpiry}</p>
    <p style="color:#57606a;font-size:13px">If you were not expecting this invite, you can ignore this email.</p>
  </body>
</html>`;
  return { subject, html, text };
}

function emit(logger, level, message) {
  if (!logger) return;
  const fn = typeof logger[level] === 'function'
    ? logger[level].bind(logger)
    : (typeof logger.log === 'function' ? logger.log.bind(logger) : null);
  if (fn) fn(message);
}

// Factory with injectable deps. `apiKey`/`from` undefined => read env at call time.
export function createInviteEmailer({
  apiKey,
  from,
  fetchImpl,
  logger = console,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  async function sendInviteEmail({ to, workspaceName, inviteLink, expiresAt = null, workspaceId = null, inviteId = null } = {}) {
    const key = apiKey !== undefined ? apiKey : process.env.RESEND_API_KEY;
    if (!key || !String(key).trim()) {
      emit(logger, 'info', '[invite-email] skipped: RESEND_API_KEY not set');
      return { status: 'skipped', reason: 'no_api_key' };
    }
    const recipient = String(to ?? '').trim();
    if (!recipient) {
      emit(logger, 'warn', '[invite-email] failed: code=missing_recipient');
      return { status: 'failed', provider: 'resend', statusCode: null, code: 'missing_recipient', error: 'recipient email missing' };
    }
    const sender = from || process.env.RESEND_FROM || DEFAULT_RESEND_FROM;
    const fetchFn = fetchImpl || globalThis.fetch;
    if (typeof fetchFn !== 'function') {
      emit(logger, 'warn', '[invite-email] failed: code=fetch_unavailable');
      return { status: 'failed', provider: 'resend', statusCode: null, code: 'fetch_unavailable', error: 'fetch is not available' };
    }
    const { subject, html, text } = buildInviteEmail({ workspaceName, inviteLink, expiresAt });
    const payload = {
      from: sender,
      to: [recipient],
      subject,
      html,
      text,
    };
    // Non-sensitive tags let the bounce webhook resolve the workspace/invite.
    const tags = [];
    if (workspaceId) tags.push({ name: 'workspace_id', value: String(workspaceId) });
    if (inviteId) tags.push({ name: 'invite_id', value: String(inviteId) });
    if (tags.length) payload.tags = tags;

    try {
      const res = await fetchFn(RESEND_API_URL, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${String(key).trim()}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      let data = null;
      try { data = await res.json(); } catch { /* non-JSON provider response */ }
      if (!res.ok) {
        const code = String((data && (data.name || data.code)) || `http_${res.status}`);
        const message = data && typeof data.message === 'string'
          ? data.message.slice(0, 200)
          : `HTTP ${res.status}`;
        emit(logger, 'warn', `[invite-email] failed: status=${res.status} code=${code}`);
        return {
          status: 'failed',
          provider: 'resend',
          statusCode: res.status,
          code,
          error: message,
        };
      }
      const providerId = data && typeof data.id === 'string' ? data.id : null;
      emit(logger, 'info', `[invite-email] sent: provider=resend provider_id=${providerId || 'unknown'}`);
      return { status: 'sent', provider: 'resend', providerId, statusCode: res.status };
    } catch (err) {
      const isTimeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
      const code = isTimeout ? 'timeout' : 'network_error';
      const error = isTimeout
        ? `timeout after ${timeoutMs}ms`
        : String((err && err.message) || err).slice(0, 200);
      emit(logger, 'warn', `[invite-email] failed: code=${code}`);
      return { status: 'failed', provider: 'resend', statusCode: null, code, error };
    }
  }

  return { sendInviteEmail };
}

// Send for a created invite and record the audit row. Never throws.
export async function deliverInviteEmail({
  emailer,
  store,
  workspaceId,
  workspaceName,
  invite,
  inviteLink,
  actor = null,
  ip = null,
  requestId = null,
  auditId = null,
  logger = console,
  now = () => new Date().toISOString(),
} = {}) {
  if (!invite || !invite.email) return { status: 'skipped', reason: 'no_invite' };
  let result;
  try {
    result = await emailer.sendInviteEmail({
      to: invite.email,
      workspaceName,
      inviteLink,
      expiresAt: invite.expires_at || null,
      workspaceId,
      inviteId: invite.id || null,
    });
  } catch (err) {
    result = {
      status: 'failed',
      provider: 'resend',
      statusCode: null,
      code: 'exception',
      error: String((err && err.message) || err).slice(0, 200),
    };
  }
  if (result.status !== 'sent' && result.status !== 'failed') return result;
  const sent = result.status === 'sent';
  const metadata = sent
    ? {
      provider: 'resend',
      provider_id: result.providerId || null,
      invite_id: invite.id || null,
    }
    : {
      provider: 'resend',
      status: result.statusCode ?? null,
      code: result.code || null,
      error: result.error || null,
      invite_id: invite.id || null,
    };
  try {
    await store.appendAuditEvent({
      id: auditId || `aud_${crypto.randomBytes(8).toString('hex')}`,
      workspaceId,
      actor,
      action: sent ? 'invite.email_sent' : 'invite.email_failed',
      target: invite.id || null,
      outcome: sent ? 'ok' : 'error',
      ip,
      requestId,
      metadata,
      now: now(),
    });
  } catch (err) {
    emit(logger, 'warn', `[invite-email] audit append failed: ${(err && err.message) || err}`);
  }
  return result;
}

// --- Resend/Svix webhook signature -----------------------------------------
//
// Signature is HMAC-SHA256 over `${svix-id}.${svix-timestamp}.${rawBody}`,
// base64-encoded, with the secret after `whsec_` base64-decoded. The header
// carries one or more space-separated `v1,<base64>` entries.
export function verifyResendWebhookSignature({
  secret,
  id,
  timestamp,
  signature,
  rawBody,
  now = Date.now(),
  toleranceMs = DEFAULT_WEBHOOK_TOLERANCE_MS,
} = {}) {
  if (!secret || !String(secret).trim()) return { ok: false, reason: 'secret_unset' };
  const sid = String(id ?? '').trim();
  const ts = String(timestamp ?? '').trim();
  const sigHeader = String(signature ?? '').trim();
  if (!sid || !ts || !sigHeader) return { ok: false, reason: 'missing_headers' };
  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum)) return { ok: false, reason: 'invalid_timestamp' };
  const nowMs = typeof now === 'function' ? now() : Number(now);
  if (!Number.isFinite(nowMs) || Math.abs(nowMs - tsNum * 1000) > toleranceMs) {
    return { ok: false, reason: 'timestamp_out_of_range' };
  }
  let secretBytes;
  try {
    const raw = String(secret).trim();
    const encoded = raw.startsWith('whsec_') ? raw.slice('whsec_'.length) : raw;
    secretBytes = Buffer.from(encoded, 'base64');
  } catch {
    return { ok: false, reason: 'invalid_secret' };
  }
  if (!secretBytes || secretBytes.length === 0) return { ok: false, reason: 'invalid_secret' };
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');
  const signed = Buffer.concat([
    Buffer.from(`${sid}.${ts}.`, 'utf8'),
    bodyBuf,
  ]);
  const expectedB64 = crypto.createHmac('sha256', secretBytes).update(signed).digest('base64');
  const expectedBuf = Buffer.from(expectedB64, 'utf8');
  const candidates = sigHeader.split(/\s+/)
    .map((part) => {
      const idx = part.indexOf(',');
      if (idx === -1) return null;
      const version = part.slice(0, idx).trim();
      const value = part.slice(idx + 1).trim();
      if (version !== 'v1' || !value) return null;
      return value;
    })
    .filter(Boolean);
  let matched = false;
  for (const candidate of candidates) {
    const buf = Buffer.from(candidate, 'utf8');
    if (buf.length === expectedBuf.length && crypto.timingSafeEqual(buf, expectedBuf)) {
      matched = true;
    }
  }
  if (!matched) return { ok: false, reason: 'signature_mismatch' };
  return { ok: true };
}
