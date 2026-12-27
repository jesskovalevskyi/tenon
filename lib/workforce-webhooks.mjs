// Tenon Workforce M1 — webhook signing, URL validation and event helpers.
// Pure functions only: no HTTP, no store access.

import crypto from 'node:crypto';
import net from 'node:net';
import dns from 'node:dns/promises';
import { HttpError } from './core.mjs';
import { WEBHOOK_EVENT_SET } from './workforce-sync.mjs';

export const WEBHOOK_SIGNATURE_HEADER = 'x-tenon-signature';
export const WEBHOOK_EVENT_HEADER = 'x-tenon-event';
export const WEBHOOK_DELIVERY_HEADER = 'x-tenon-delivery';
export const WEBHOOK_TIMESTAMP_HEADER = 'x-tenon-timestamp';
export const WEBHOOK_MAX_ATTEMPTS = 5;

function normalizeHostname(hostname) {
  return String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

function isLoopbackHost(hostname) {
  const host = normalizeHostname(hostname);
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0:0:0:0:0:0:0:1';
}

function ipv4Octets(ip) {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

function isBlockedIPv4(ip) {
  const o = ipv4Octets(ip);
  if (!o) return true;
  const [a, b, c] = o;
  if (a === 0) return true; // "this network"
  if (a === 10) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast and reserved (incl. broadcast)
  return false;
}

function expandIPv6(ip) {
  let value = String(ip || '').toLowerCase().replace(/%.*$/, '');
  if (value.includes('.')) {
    // Embedded IPv4 tail, e.g. ::ffff:127.0.0.1
    const lastColon = value.lastIndexOf(':');
    const v4 = value.slice(lastColon + 1);
    const o = ipv4Octets(v4);
    if (!o) return null;
    const hi = ((o[0] << 8) | o[1]).toString(16);
    const lo = ((o[2] << 8) | o[3]).toString(16);
    value = `${value.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const parts = value.split('::');
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(':') : [];
  const tail = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (missing < 0) return null;
  const groups = [...head, ...Array(parts.length === 2 ? missing : 0).fill('0'), ...tail];
  if (groups.length !== 8) return null;
  const nums = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    nums.push(parseInt(g, 16));
  }
  return nums;
}

function isBlockedIPv6(ip) {
  const g = expandIPv6(ip);
  if (!g) return true;
  const allZero = g.every((n) => n === 0);
  if (allZero) return true; // ::
  if (g.slice(0, 7).every((n) => n === 0) && g[7] === 1) return true; // ::1
  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96)
  if (g.slice(0, 5).every((n) => n === 0) && (g[5] === 0xffff || g[5] === 0)) {
    const v4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    return isBlockedIPv4(v4);
  }
  // IPv4-translated (::ffff:0:0:0/96, RFC 2765). The IPv4 address sits in the
  // last 32 bits after the 0:0:0:0:ffff:0 prefix.
  if (g.slice(0, 4).every((n) => n === 0) && g[4] === 0xffff && g[5] === 0) {
    const v4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    return isBlockedIPv4(v4);
  }
  // NAT64 (64:ff9b::/96)
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((n) => n === 0)) {
    const v4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    return isBlockedIPv4(v4);
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  if (g[0] === 0x2001 && g[1] === 0x0000) return true; // Teredo / ORCHID
  if (g[0] === 0x2002) return true; // 6to4 (embeds an IPv4 address; deprecated)
  return false;
}

// True for loopback, private, link-local, CGNAT, multicast and reserved
// addresses. Used both at registration and again after DNS resolution at
// delivery time.
export function isBlockedAddress(address) {
  const value = String(address || '').trim();
  if (net.isIPv4(value)) return isBlockedIPv4(value);
  if (net.isIPv6(value)) return isBlockedIPv6(value);
  return true;
}

function isLocalOnlyName(hostname) {
  const host = normalizeHostname(hostname);
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.internal') || host.endsWith('.local') || host.endsWith('.localdomain')
    || host.endsWith('.home.arpa')) return true;
  if (!host.includes('.') && !net.isIP(host)) return true; // single-label internal host
  return false;
}

// Throws unless the URL is safe to hand to the delivery worker. When
// allowLoopback is false (the default and the hosted/production mode), no
// loopback/private target is accepted and only https is allowed. Loopback http
// is available only for local development (WORKFORCE_DEV_INSECURE=1).
export function normalizeWebhookUrl(value, { allowLoopback = false } = {}) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, 'url is required and must be a non-empty string');
  }
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new HttpError(400, 'url must be a valid URL');
  }
  const host = normalizeHostname(parsed.hostname);
  const loopbackLiteral = isLoopbackHost(host);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && allowLoopback && loopbackLiteral)) {
    throw new HttpError(400, 'url must use https (http is allowed only for loopback in development)');
  }
  if (isLocalOnlyName(host)) {
    if (!(allowLoopback && loopbackLiteral)) {
      throw new HttpError(400, 'url must not target a loopback, private or internal host');
    }
  }
  if (net.isIP(host) && isBlockedAddress(host) && !(allowLoopback && loopbackLiteral)) {
    throw new HttpError(400, 'url must not target a loopback, private or internal address');
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, 'url must not contain credentials');
  }
  return parsed.toString();
}

// Resolve the hostname and reject any address that lands on a loopback,
// private, link-local, CGNAT, multicast or reserved target. Called immediately
// before every delivery attempt. Returns the pinned address ({ address, family })
// that the caller must connect to, so a second DNS answer cannot rebind the
// connection (DNS rebinding TOCTOU). Combined with redirect: 'manual' this
// blocks direct SSRF, redirect-based SSRF and DNS rebinding.
export async function assertWebhookTargetAllowed(value, { allowLoopback = false, lookup = dns.lookup } = {}) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('blocked_target: invalid url');
  }
  const host = normalizeHostname(parsed.hostname);
  const loopbackAllowed = allowLoopback && isLoopbackHost(host);
  if (isLocalOnlyName(host) && !loopbackAllowed) {
    throw new Error('blocked_target: internal hostname');
  }
  if (net.isIP(host)) {
    if (isBlockedAddress(host) && !loopbackAllowed) {
      throw new Error(`blocked_target: ${host}`);
    }
    return { address: host, family: net.isIP(host) };
  }
  let addresses;
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error('blocked_target: dns lookup failed');
  }
  const list = Array.isArray(addresses) ? addresses : [addresses];
  if (list.length === 0) throw new Error('blocked_target: dns lookup returned no addresses');
  let pinned = null;
  for (const entry of list) {
    const address = typeof entry === 'string' ? entry : entry?.address;
    if (!address) throw new Error('blocked_target: dns lookup returned no address');
    if (isBlockedAddress(address) && !(loopbackAllowed && isLoopbackHost(address))) {
      throw new Error(`blocked_target: ${address}`);
    }
    if (!pinned) pinned = address;
  }
  return { address: pinned, family: net.isIP(pinned) };
}

// A `lookup` implementation for node:http / node:https that always returns the
// already-validated address. Passing this to the request makes the connection
// use exactly the IP that assertWebhookTargetAllowed checked.
export function pinnedLookup(address) {
  const family = net.isIP(address) || 4;
  return (hostname, options, callback) => {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    if (options && options.all) callback(null, [{ address, family }]);
    else callback(null, address, family);
  };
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
