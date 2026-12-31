// Unit tests for lib/invite-email.mjs — mocked Resend client, no network,
// no real key. Covers payload/headers, success, non-2xx, network/timeout,
// skipped without key, HTML escaping, audit rows and webhook signatures.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  RESEND_API_URL,
  DEFAULT_RESEND_FROM,
  buildInviteEmail,
  createInviteEmailer,
  deliverInviteEmail,
  escapeHtml,
  verifyResendWebhookSignature,
} from '../lib/invite-email.mjs';

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function recordingLogger() {
  const lines = [];
  return {
    lines,
    info: (msg) => lines.push(`info:${msg}`),
    warn: (msg) => lines.push(`warn:${msg}`),
  };
}

test('buildInviteEmail escapes workspace name and link in HTML', () => {
  const { subject, html, text } = buildInviteEmail({
    workspaceName: 'Acme <script>alert("x")</script> & Co',
    inviteLink: 'https://spaces.tenon.page/login?redirect_to=%2Fw%2Fa%2Fmembers&x="><b>',
    expiresAt: '2027-01-14T00:00:00.000Z',
  });
  assert.match(subject, /Acme/);
  assert.ok(!html.includes('<script>'), 'raw script tag must be escaped');
  assert.ok(html.includes('&lt;script&gt;'), 'workspace name is HTML-escaped');
  assert.ok(html.includes('&amp;'), 'ampersand is escaped');
  assert.ok(html.includes('&quot;'), 'quotes are escaped');
  assert.ok(!html.includes('"><b>'), 'link is escaped');
  assert.ok(text.includes('2027-01-14T00:00:00.000Z'));
  assert.ok(text.includes('https://spaces.tenon.page/login'));
});

test('escapeHtml handles all five characters', () => {
  assert.equal(escapeHtml(`<a href="x" title='y'>&</a>`), '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
});

test('sendInviteEmail posts payload with bearer key and default from', async () => {
  const calls = [];
  const logger = recordingLogger();
  const emailer = createInviteEmailer({
    apiKey: 're_test_key',
    logger,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return jsonResponse({ id: 're_msg_1' });
    },
  });
  const result = await emailer.sendInviteEmail({
    to: 'invitee@example.com',
    workspaceName: 'Acme',
    inviteLink: 'https://spaces.tenon.page/login?redirect_to=%2Fw%2Facme%2Fmembers',
    expiresAt: '2027-01-14T00:00:00.000Z',
    workspaceId: 'ws_1',
    inviteId: 'inv_1',
  });
  assert.equal(result.status, 'sent');
  assert.equal(result.providerId, 're_msg_1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, RESEND_API_URL);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.authorization, 'Bearer re_test_key');
  assert.equal(calls[0].init.headers['content-type'], 'application/json');
  assert.ok(calls[0].init.signal, 'timeout signal is passed');
  const payload = JSON.parse(calls[0].init.body);
  assert.equal(payload.from, DEFAULT_RESEND_FROM);
  assert.deepEqual(payload.to, ['invitee@example.com']);
  assert.equal(payload.subject, "You're invited to Acme on Tenon");
  assert.ok(payload.html.includes('https://spaces.tenon.page/login'));
  assert.ok(payload.text.includes('2027-01-14T00:00:00.000Z'));
  assert.deepEqual(payload.tags, [
    { name: 'workspace_id', value: 'ws_1' },
    { name: 'invite_id', value: 'inv_1' },
  ]);
  assert.ok(logger.lines.some((l) => l.includes('[invite-email] sent')));
  assert.ok(!logger.lines.join('\n').includes('re_test_key'), 'API key never logged');
});

test('sendInviteEmail honors RESEND_FROM and reads RESEND_API_KEY at call time', async () => {
  const prevKey = process.env.RESEND_API_KEY;
  const prevFrom = process.env.RESEND_FROM;
  process.env.RESEND_API_KEY = 're_env_key';
  process.env.RESEND_FROM = 'Custom <custom@example.com>';
  try {
    let seen = null;
    const emailer = createInviteEmailer({
      logger: recordingLogger(),
      fetchImpl: async (url, init) => {
        seen = { auth: init.headers.authorization, body: JSON.parse(init.body) };
        return jsonResponse({ id: 're_msg_2' });
      },
    });
    const result = await emailer.sendInviteEmail({
      to: 'invitee@example.com',
      workspaceName: 'Acme',
      inviteLink: 'https://tenon.page/',
    });
    assert.equal(result.status, 'sent');
    assert.equal(seen.auth, 'Bearer re_env_key');
    assert.equal(seen.body.from, 'Custom <custom@example.com>');
  } finally {
    if (prevKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = prevKey;
    if (prevFrom === undefined) delete process.env.RESEND_FROM;
    else process.env.RESEND_FROM = prevFrom;
  }
});

test('sendInviteEmail returns failed on non-2xx without leaking body', async () => {
  const logger = recordingLogger();
  const emailer = createInviteEmailer({
    apiKey: 're_test_key',
    logger,
    fetchImpl: async () => jsonResponse({ name: 'validation_error', message: 'Invalid from address' }, 422),
  });
  const result = await emailer.sendInviteEmail({
    to: 'invitee@example.com',
    workspaceName: 'Acme',
    inviteLink: 'https://tenon.page/',
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.statusCode, 422);
  assert.equal(result.code, 'validation_error');
  assert.equal(result.error, 'Invalid from address');
  assert.ok(logger.lines.some((l) => l.includes('failed: status=422')));
  assert.ok(!logger.lines.join('\n').includes('re_test_key'));
});

test('sendInviteEmail returns failed on network throw', async () => {
  const logger = recordingLogger();
  const emailer = createInviteEmailer({
    apiKey: 're_test_key',
    logger,
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); },
  });
  const result = await emailer.sendInviteEmail({
    to: 'invitee@example.com',
    workspaceName: 'Acme',
    inviteLink: 'https://tenon.page/',
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'network_error');
  assert.match(result.error, /ECONNREFUSED/);
});

test('sendInviteEmail returns failed with code timeout when aborted', async () => {
  const emailer = createInviteEmailer({
    apiKey: 're_test_key',
    timeoutMs: 20,
    logger: recordingLogger(),
    fetchImpl: (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        reject(err);
      });
    }),
  });
  const result = await emailer.sendInviteEmail({
    to: 'invitee@example.com',
    workspaceName: 'Acme',
    inviteLink: 'https://tenon.page/',
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'timeout');
});

test('sendInviteEmail skips without API key and never calls fetch', async () => {
  const prev = process.env.RESEND_API_KEY;
  delete process.env.RESEND_API_KEY;
  try {
    let called = false;
    const logger = recordingLogger();
    const emailer = createInviteEmailer({
      logger,
      fetchImpl: async () => { called = true; return jsonResponse({ id: 'x' }); },
    });
    const result = await emailer.sendInviteEmail({
      to: 'invitee@example.com',
      workspaceName: 'Acme',
      inviteLink: 'https://tenon.page/',
    });
    assert.equal(result.status, 'skipped');
    assert.equal(called, false);
    assert.ok(logger.lines.includes('info:[invite-email] skipped: RESEND_API_KEY not set'));
  } finally {
    if (prev !== undefined) process.env.RESEND_API_KEY = prev;
  }
});

test('deliverInviteEmail appends invite.email_sent and invite.email_failed audits', async () => {
  const rows = [];
  const store = { async appendAuditEvent(row) { rows.push(row); return row; } };
  const invite = { id: 'inv_1', email: 'invitee@example.com', expires_at: '2027-01-14T00:00:00.000Z' };
  const okEmailer = createInviteEmailer({
    apiKey: 're_test_key',
    logger: recordingLogger(),
    fetchImpl: async () => jsonResponse({ id: 're_msg_9' }),
  });
  const ok = await deliverInviteEmail({
    emailer: okEmailer,
    store,
    workspaceId: 'ws_1',
    workspaceName: 'Acme',
    invite,
    inviteLink: 'https://tenon.page/',
    actor: 'owner@example.com',
  });
  assert.equal(ok.status, 'sent');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'invite.email_sent');
  assert.equal(rows[0].outcome, 'ok');
  assert.deepEqual(rows[0].metadata, { provider: 'resend', provider_id: 're_msg_9', invite_id: 'inv_1' });
  assert.ok(!JSON.stringify(rows[0]).includes('invitee@example.com'), 'no recipient email in audit');

  const failEmailer = createInviteEmailer({
    apiKey: 're_test_key',
    logger: recordingLogger(),
    fetchImpl: async () => jsonResponse({ name: 'rate_limit_exceeded', message: 'slow down' }, 429),
  });
  const failed = await deliverInviteEmail({
    emailer: failEmailer,
    store,
    workspaceId: 'ws_1',
    workspaceName: 'Acme',
    invite,
    inviteLink: 'https://tenon.page/',
  });
  assert.equal(failed.status, 'failed');
  assert.equal(rows.length, 2);
  assert.equal(rows[1].action, 'invite.email_failed');
  assert.equal(rows[1].outcome, 'error');
  assert.equal(rows[1].metadata.status, 429);
  assert.equal(rows[1].metadata.code, 'rate_limit_exceeded');
  assert.equal(rows[1].metadata.invite_id, 'inv_1');
  assert.ok(!JSON.stringify(rows[1]).includes('invitee@example.com'));
});

test('deliverInviteEmail never throws when emailer throws', async () => {
  const rows = [];
  const store = { async appendAuditEvent(row) { rows.push(row); return row; } };
  const emailer = { async sendInviteEmail() { throw new Error('boom'); } };
  const result = await deliverInviteEmail({
    emailer,
    store,
    workspaceId: 'ws_1',
    workspaceName: 'Acme',
    invite: { id: 'inv_1', email: 'invitee@example.com' },
    inviteLink: 'https://tenon.page/',
    logger: recordingLogger(),
  });
  assert.equal(result.status, 'failed');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'invite.email_failed');
});

// --- webhook signature ------------------------------------------------------

const SECRET_RAW = Buffer.from('test-webhook-secret-0123456789abcdef').toString('base64');
const SECRET = `whsec_${SECRET_RAW}`;

function sign({ id = 'msg_1', timestamp, body, secret = SECRET }) {
  const key = Buffer.from(String(secret).replace(/^whsec_/, ''), 'base64');
  return crypto.createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64');
}

test('verifyResendWebhookSignature accepts a valid v1 signature', () => {
  const id = 'msg_1';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ type: 'email.bounced', data: { email_id: 're_1' } });
  const signature = `v1,${sign({ id, timestamp, body })}`;
  const verdict = verifyResendWebhookSignature({
    secret: SECRET, id, timestamp, signature, rawBody: body,
  });
  assert.deepEqual(verdict, { ok: true });
});

test('verifyResendWebhookSignature accepts multiple v1 entries and Buffer body', () => {
  const id = 'msg_2';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = Buffer.from(JSON.stringify({ type: 'email.failed' }));
  const good = sign({ id, timestamp, body: body.toString('utf8') });
  const signature = `v1,bm90LXRoZS1yaWdodC1vbmU= v1,${good}`;
  const verdict = verifyResendWebhookSignature({
    secret: SECRET, id, timestamp, signature, rawBody: body,
  });
  assert.deepEqual(verdict, { ok: true });
});

test('verifyResendWebhookSignature rejects invalid, tampered and stale signatures', () => {
  const id = 'msg_3';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = '{"type":"email.bounced"}';
  const bad = verifyResendWebhookSignature({
    secret: SECRET, id, timestamp, signature: 'v1,AAAA', rawBody: body,
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'signature_mismatch');

  const tampered = verifyResendWebhookSignature({
    secret: SECRET, id, timestamp, signature: `v1,${sign({ id, timestamp, body })}`,
    rawBody: '{"type":"email.delivered"}',
  });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.reason, 'signature_mismatch');

  const staleTs = String(Math.floor(Date.now() / 1000) - 600);
  const stale = verifyResendWebhookSignature({
    secret: SECRET, id, timestamp: staleTs, signature: `v1,${sign({ id, timestamp: staleTs, body })}`,
    rawBody: body,
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'timestamp_out_of_range');
});

test('verifyResendWebhookSignature reports unset secret and missing headers', () => {
  const unset = verifyResendWebhookSignature({
    secret: '', id: 'msg', timestamp: '1', signature: 'v1,abc', rawBody: '{}',
  });
  assert.equal(unset.ok, false);
  assert.equal(unset.reason, 'secret_unset');
  const missing = verifyResendWebhookSignature({
    secret: SECRET, id: '', timestamp: '', signature: '', rawBody: '{}',
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'missing_headers');
});
