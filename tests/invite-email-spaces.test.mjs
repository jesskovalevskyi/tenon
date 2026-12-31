// Route tests for invite emails on Spaces (JSON API + HTML form) and the
// Resend bounce webhook. Uses the real SQLite store with a mocked Resend fetch;
// no network, no real key.
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signSpacesServiceToken } from '../lib/spaces-sso.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'invite-email-spaces-'));
const DB_PATH = path.join(tmpDir, 'spaces.sqlite');
const SSO_KEY = 'test-invite-email-sso-key-0123456789abcdef0123456789';
const SESSION_SECRET = 'test-invite-email-session-secret-0123456789abcdef0123456789';

process.env.SPACES_DB = DB_PATH;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.SPACES_STORE = 'sqlite';
process.env.SPACES_AUTH = 'tenon-sso';
process.env.SPACES_SSO_KEY = SSO_KEY;
process.env.SPACES_SESSION_SECRET = SESSION_SECRET;
process.env.SPACES_PUBLIC_URL = 'http://127.0.0.1';
process.env.SPACES_LOGIN_LIMIT = '10000';
process.env.SPACES_API_LIMIT = '10000';
process.env.SPACES_WRITE_LIMIT = '10000';
process.env.RESEND_API_KEY = 're_spaces_test_key';
delete process.env.RESEND_FROM;
delete process.env.RESEND_WEBHOOK_SECRET;
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;

const { server, store, inviteEmailEnabled } = await import('../spaces/server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
const realFetch = globalThis.fetch.bind(globalThis);

// Mocked Resend client: intercept only api.resend.com, delegate everything else.
let resendCalls = [];
let resendResponder = async () => new Response(JSON.stringify({ id: 're_spaces_1' }), {
  status: 200, headers: { 'content-type': 'application/json' },
});
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input?.url;
  if (url === 'https://api.resend.com/emails') {
    resendCalls.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });
    return resendResponder(input, init);
  }
  return realFetch(input, init);
};

after(async () => {
  globalThis.fetch = realFetch;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { await store.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  resendCalls = [];
  resendResponder = async () => new Response(JSON.stringify({ id: 're_spaces_1' }), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
  process.env.RESEND_API_KEY = 're_spaces_test_key';
  delete process.env.RESEND_WEBHOOK_SECRET;
});

async function req(method, pathname, { cookie = null, headers = {}, body = undefined } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let payload = body;
  if (body !== undefined && typeof body !== 'string') {
    h['content-type'] = h['content-type'] ?? 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await realFetch(base + pathname, { method, headers: h, body: payload, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return {
    status: res.status,
    headers: res.headers,
    text,
    json,
    location: res.headers.get('location'),
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean),
  };
}

function cookieFrom(res, name) {
  const raw = res.setCookies.find((c) => c.startsWith(`${name}=`));
  return raw ? raw.split(';')[0] : null;
}

async function ssoLogin(sub, email, name = null) {
  const token = signSpacesServiceToken({ sub, email, name }, SSO_KEY);
  const res = await req('POST', '/auth/sso', {
    headers: { origin: 'https://tenon.page', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
  });
  assert.equal(res.status, 303, res.text);
  const cookie = cookieFrom(res, '__Host-spaces_session');
  assert.ok(cookie, 'SSO must set __Host-spaces_session');
  const session = await req('GET', '/api/session', { cookie });
  assert.equal(session.status, 200, session.text);
  return { cookie, csrf: session.json.csrf_token };
}

async function makeWorkspace({ id, slug, ownerSub, ownerEmail }) {
  const owner = await store.upsertUser({ googleSub: ownerSub, email: ownerEmail, name: 'Owner' });
  await store.createWorkspace({
    id,
    name: 'Email Co',
    slug,
    actor: ownerEmail,
    ownerUserId: owner.id,
    auditId: `aud_${id}`,
  });
  return owner;
}

const owner = await makeWorkspace({
  id: 'ws_email', slug: 'emailws', ownerSub: 'sub_email_owner', ownerEmail: 'owner@example.com',
});
const login = await ssoLogin('sub_email_owner', 'owner@example.com', 'Owner');

function auditRows() {
  return store.listAuditEvents('ws_email', { limit: 200 });
}

test('invite email flag is exported from spaces server', () => {
  assert.equal(inviteEmailEnabled, true);
});

test('JSON invite create sends email with sign-in link and audits invite.email_sent', async () => {
  const res = await req('POST', '/api/workspaces/ws_email/invites', {
    cookie: login.cookie,
    headers: { 'x-csrf-token': login.csrf },
    body: { email: 'json-invitee@example.com', role: 'member' },
  });
  assert.equal(res.status, 201, res.text);
  const invite = res.json.invite;
  assert.equal(invite.email, 'json-invitee@example.com');

  assert.equal(resendCalls.length, 1);
  const call = resendCalls[0];
  assert.equal(call.init.headers.authorization, 'Bearer re_spaces_test_key');
  assert.equal(call.body.from, 'Tenon <invites@tenon.page>');
  assert.deepEqual(call.body.to, ['json-invitee@example.com']);
  assert.equal(call.body.subject, "You're invited to Email Co on Tenon");
  const expectedLink = `${process.env.SPACES_PUBLIC_URL}/login?redirect_to=${encodeURIComponent('/w/emailws/members')}`;
  assert.ok(call.body.text.includes(expectedLink), 'text has sign-in link');
  assert.ok(call.body.html.includes(expectedLink.replaceAll('&', '&amp;')), 'html has sign-in link');
  assert.ok(call.body.text.includes(invite.expires_at), 'body has expiry');

  const rows = auditRows();
  const sent = rows.find((r) => r.action === 'invite.email_sent' && r.target === invite.id);
  assert.ok(sent, 'invite.email_sent audit row exists');
  assert.equal(sent.outcome, 'ok');
  assert.equal(sent.metadata.provider, 'resend');
  assert.equal(sent.metadata.provider_id, 're_spaces_1');
  assert.equal(sent.metadata.invite_id, invite.id);
  assert.ok(!JSON.stringify(sent).includes('json-invitee@example.com'), 'audit has no recipient email');
});

test('HTML form invite create sends email and redirects', async () => {
  const res = await req('POST', '/w/emailws/members/invites', {
    cookie: login.cookie,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      email: 'form-invitee@example.com', role: 'member', _csrf: login.csrf,
    }).toString(),
  });
  assert.equal(res.status, 303, res.text);
  assert.match(res.location, /\/w\/emailws\/members\?flash=invite_created/);
  assert.equal(resendCalls.length, 1);
  assert.deepEqual(resendCalls[0].body.to, ['form-invitee@example.com']);
  const expectedLink = `${process.env.SPACES_PUBLIC_URL}/login?redirect_to=${encodeURIComponent('/w/emailws/members')}`;
  assert.ok(resendCalls[0].body.text.includes(expectedLink));

  const invite = (await store.listInvites('ws_email')).find((i) => i.email === 'form-invitee@example.com');
  assert.ok(invite);
  const sent = auditRows().find((r) => r.action === 'invite.email_sent' && r.target === invite.id);
  assert.ok(sent);
  assert.equal(sent.metadata.provider_id, 're_spaces_1');
});

test('members page with invite email enabled shows emailed copy, flash and copy-link', async () => {
  const page = await req('GET', '/w/emailws/members?flash=invite_created', { cookie: login.cookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<p class="form-note">We will email the invitee a sign-in link\. You can still copy this link and send it yourself\.<\/p>/);
  assert.doesNotMatch(page.text, /No email is sent\./);
  assert.match(page.text, /<div class="banner ok" role="status">Invite created\. We emailed the sign-in link to the invitee; you can also copy it below\.<\/div>/);
  assert.match(page.text, /data-copy-link="http:\/\/127\.0\.0\.1\/login\?redirect_to=%2Fw%2Femailws%2Fmembers">Copy invite link<\/button>/);
});

test('send failure still creates the invite, keeps copy-link and audits invite.email_failed', async () => {
  resendResponder = async () => new Response(JSON.stringify({ name: 'server_error', message: 'upstream down' }), {
    status: 500, headers: { 'content-type': 'application/json' },
  });
  const res = await req('POST', '/api/workspaces/ws_email/invites', {
    cookie: login.cookie,
    headers: { 'x-csrf-token': login.csrf },
    body: { email: 'failure-invitee@example.com', role: 'member' },
  });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.invite.email, 'failure-invitee@example.com');
  assert.equal(resendCalls.length, 1);

  const rows = auditRows();
  const failed = rows.find((r) => r.action === 'invite.email_failed' && r.target === res.json.invite.id);
  assert.ok(failed, 'invite.email_failed audit row exists');
  assert.equal(failed.outcome, 'error');
  assert.equal(failed.metadata.provider, 'resend');
  assert.equal(failed.metadata.status, 500);
  assert.equal(failed.metadata.code, 'server_error');
  assert.equal(failed.metadata.invite_id, res.json.invite.id);
  assert.ok(!JSON.stringify(failed).includes('failure-invitee@example.com'));

  // Copy-link fallback still renders on the members page.
  const page = await req('GET', '/w/emailws/members', { cookie: login.cookie });
  assert.equal(page.status, 200, page.text);
  const expectedLink = `${process.env.SPACES_PUBLIC_URL}/login?redirect_to=${encodeURIComponent('/w/emailws/members')}`;
  assert.ok(page.text.includes(expectedLink) || page.text.includes(expectedLink.replaceAll('&', '&amp;')));
});

test('no RESEND_API_KEY skips sending and leaves invite creation unchanged', async () => {
  delete process.env.RESEND_API_KEY;
  const res = await req('POST', '/api/workspaces/ws_email/invites', {
    cookie: login.cookie,
    headers: { 'x-csrf-token': login.csrf },
    body: { email: 'nokey-invitee@example.com', role: 'member' },
  });
  assert.equal(res.status, 201, res.text);
  assert.equal(resendCalls.length, 0, 'no fetch attempted without key');
  const inviteId = res.json.invite.id;
  const rows = auditRows().filter((r) => r.target === inviteId
    && (r.action === 'invite.email_sent' || r.action === 'invite.email_failed'));
  assert.equal(rows.length, 0, 'no email audit rows when skipped');
});

// --- webhook ---------------------------------------------------------------

const WEBHOOK_SECRET_RAW = Buffer.from('spaces-webhook-secret-0123456789abcdef').toString('base64');
const WEBHOOK_SECRET = `whsec_${WEBHOOK_SECRET_RAW}`;

function signedWebhook({ event, id = 'msg_wh_1', timestamp = String(Math.floor(Date.now() / 1000)), secret = WEBHOOK_SECRET }) {
  const body = JSON.stringify(event);
  const key = Buffer.from(String(secret).replace(/^whsec_/, ''), 'base64');
  const signature = crypto.createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64');
  return { body, headers: { 'svix-id': id, 'svix-timestamp': timestamp, 'svix-signature': `v1,${signature}`, 'content-type': 'application/json' } };
}

test('resend webhook verifies signature, logs bounce and appends audit when workspace resolves', async () => {
  process.env.RESEND_WEBHOOK_SECRET = WEBHOOK_SECRET;
  const event = {
    type: 'email.bounced',
    data: {
      email_id: 're_bounce_1',
      to: ['bounce-invitee@example.com'],
      tags: [
        { name: 'workspace_id', value: 'ws_email' },
        { name: 'invite_id', value: 'inv_bounce_1' },
      ],
    },
  };
  const { body, headers } = signedWebhook({ event });
  const res = await req('POST', '/api/webhooks/resend', { headers, body });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.received, true);
  const row = auditRows().find((r) => r.action === 'invite.email_bounced');
  assert.ok(row, 'invite.email_bounced audit row exists');
  assert.equal(row.outcome, 'error');
  assert.equal(row.metadata.provider_id, 're_bounce_1');
  assert.equal(row.metadata.event, 'email.bounced');
  assert.ok(!JSON.stringify(row).includes('bounce-invitee@example.com'), 'no recipient email in audit');
});

test('resend webhook rejects invalid signature, stale timestamp and unset secret', async () => {
  const event = { type: 'email.failed', data: { email_id: 're_x' } };
  process.env.RESEND_WEBHOOK_SECRET = WEBHOOK_SECRET;
  const bad = signedWebhook({ event });
  bad.headers['svix-signature'] = 'v1,AAAA';
  const badRes = await req('POST', '/api/webhooks/resend', { headers: bad.headers, body: bad.body });
  assert.equal(badRes.status, 401, badRes.text);

  const staleTs = String(Math.floor(Date.now() / 1000) - 600);
  const stale = signedWebhook({ event, timestamp: staleTs });
  const staleRes = await req('POST', '/api/webhooks/resend', { headers: stale.headers, body: stale.body });
  assert.equal(staleRes.status, 400, staleRes.text);

  delete process.env.RESEND_WEBHOOK_SECRET;
  const unset = signedWebhook({ event });
  const unsetRes = await req('POST', '/api/webhooks/resend', { headers: unset.headers, body: unset.body });
  assert.equal(unsetRes.status, 503, unsetRes.text);
});
