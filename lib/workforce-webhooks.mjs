// Tenon Workforce M1 — webhook signing, URL validation and event helpers.
// Pure functions only: no HTTP, no store access.

import crypto from 'node:crypto';
import { HttpError } from './core.mjs';
import { WEBHOOK_EVENT_SET } from './workforce-sync.mjs';

export const WEBHOOK_SIGNATURE_HEADER = 'x-tenon-signature';
export const WEBHOOK_EVENT_HEADER = 'x-tenon-event';
export const WEBHOOK_DELIVERY_HEADER = 'x-tenon-delivery';
export const WEBHOOK_TIMESTAMP_HEADER = 'x-tenon-timestamp';
export const WEBHOOK_MAX_ATTEMPTS = 5;

function isLoopbackHost(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

export function normalizeWebhookUrl(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, 'url is required and must be a non-empty string');
  }
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new HttpError(400, 'url must be a valid URL');
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
    throw new HttpError(400, 'url must use https (http is allowed only for loopback)');
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, 'url must not contain credentials');
  }
  return parsed.toString();
}

export function normalizeWebhookEvents(value) {
  if (value === undefined || value === null || value === '') return ['*'];
  const list = Array.isArray(value) ? value : [value];
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string' || !raw.trim()) throw new HttpError(400, 'events must contain non-empty strings');
    const event = raw.trim();
    if (event !== '*' && !WEBHOOK_EVENT_SET.has(event)) {
      throw new HttpError(400, `Unsupported webhook event: ${event}`);
    }
    if (!out.includes(event)) out.push(event);
  }
  return out.length ? out : ['*'];
}

export function normalizeWebhookDescription(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new HttpError(400, 'description must be a string');
  return value.trim().slice(0, 200) || null;
}

// The signing secret is derived from a server-side master secret and the webhook
// id, so no per-webhook secret is stored in a document.
export function deriveWebhookSecret(webhookId, masterSecret) {
  if (!masterSecret) throw new Error('webhook master secret is not configured');
  return crypto.createHmac('sha256', masterSecret).update(`webhook:${webhookId}`).digest('base64url');
}

export function webhookEventAllowed(webhook, eventType) {
  const events = Array.isArray(webhook?.events) ? webhook.events : ['*'];
  return events.includes('*') || events.includes(eventType);
}

export function signWebhookPayload({ secret, timestamp, body }) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const sig = crypto.createHmac('sha256', secret).update(`${timestamp}.${raw}`).digest('hex');
  return `t=${timestamp},v1=${sig}`;
}

export function verifyWebhookSignature({ secret, header, body, nowMs = Date.now(), toleranceSeconds = 300 }) {
  if (typeof header !== 'string' || !header) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => {
    const idx = p.indexOf('=');
    return idx < 0 ? [p.trim(), ''] : [p.slice(0, idx).trim(), p.slice(idx + 1).trim()];
  }));
  if (!parts.t || !parts.v1) return false;
  const ts = Number(parts.t);
  if (!Number.isFinite(ts)) return false;
  if (Math.abs(Math.floor(nowMs / 1000) - ts) > toleranceSeconds) return false;
  const expected = crypto.createHmac('sha256', secret)
    .update(`${parts.t}.${typeof body === 'string' ? body : JSON.stringify(body)}`)
    .digest('hex');
  const a = Buffer.from(parts.v1, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function webhookBackoffMs(attempts, baseMs = 1000) {
  const n = Math.max(0, Number(attempts) || 0);
  return Math.min(baseMs * (2 ** n), 15 * 60 * 1000);
}

export function buildWebhookEvent({ eventId, eventType, workspaceId, data = {}, now }) {
  return {
    event_id: eventId,
    event_type: eventType,
    workspace_id: workspaceId,
    created_at: now,
    data,
  };
}
