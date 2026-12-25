// Hosted-mode attachment HTTP surface: authenticated upload/read/delete, limits,
// UI thumbnails + lightbox, upload form, and workspace isolation.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE, generateApiKey } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-attachments-hosted-'));
const fake = createFakeOidc();

process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.TENON_ATTACHMENTS_DIR = path.join(tmpDir, 'attachments');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://tenon.test';
delete process.env.TENON_ALLOWED_EMAILS;

const { setOidcProviderFactory } = await import('../lib/oidc.mjs');
setOidcProviderFactory(async () => fake.provider);

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function pngBuffer(width = 120, height = 80) {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function pngBlob(width, height, name = 'shot.png') {
  return [new Blob([pngBuffer(width, height)], { type: 'image/png' }), name];
}

const T0 = '2026-12-25T10:00:00.000Z';

async function req(method, pathname, { cookie, headers = {}, json, form, body } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let payload;
  if (json !== undefined) {
    h['content-type'] = 'application/json';
    payload = JSON.stringify(json);
  } else if (form !== undefined) {
    payload = form;
  } else if (body !== undefined) {
    payload = body;
  }
  const res = await fetch(base + pathname, { method, headers: h, body: payload, redirect: 'manual' });
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString('utf8');
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* not json */ }
  return {
    status: res.status,
    headers: res.headers,
    text,
    buffer: buf,
    json: parsed,
    location: res.headers.get('location'),
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean),
  };
}

function cookiePairFrom(res) {
  const raw = res.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  return raw ? raw.split(';')[0] : null;
}

async function login(email, sub, redirectTo) {
  const start = await req('GET', `/auth/google/start?redirect_to=${encodeURIComponent(redirectTo)}`);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  fake.setClaimsForState(state, {
    sub, email, email_verified: true, name: email.split('@')[0],
  });
  const res = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    cookie: rawOidc.split(';')[0],
  });
  return { res, cookie: cookiePairFrom(res) };
}

await store.createWorkspace({
  id: 'ws_acme', name: 'Acme', slug: 'acme', ownerEmail: 'alice@example.com',
  createdBy: 'cli', now: T0,
});
await store.createWorkspace({
  id: 'ws_beta', name: 'Beta', slug: 'beta', ownerEmail: 'bob@example.com',
  createdBy: 'cli', now: T0,
});

const ws = store.forWorkspace('ws_acme');
await ws.createGoal({
  id: 'g1', title: 'Goal 1', outcome: 'Outcome', status_note: null, next_steps: null,
  state: 'active', owner_agent: null, target_date: null, actor: 'seed', now: T0,
});
await ws.createTask({
  id: 'tsk_1',
  fields: {
    title: 'Seed task', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: 'g1', owner_agent: null, next_check_at: T0, condition: null, timeout_at: null,
    needs_by: null, links: '[]', last_checked_at: null, created_by: 'seed',
  },
  actor: 'seed', now: T0,
});
await ws.createActionItem('tsk_1', {
  id: 'act_1', headline: 'Approve App Store listing', question: 'Does this listing look right?',
  context: null, options: '[]', kind: 'info', recommendation: null, needs_by: null,
  if_missed: null, amount: null, links: '[]', dedupeKey: null, queue_task_id: null,
  source: 'seed', actor: 'seed', now: T0,
});

const aliceKeyGen = generateApiKey();
await store.createApiKey({
  id: 'key_alice', workspaceId: 'ws_acme', keyHash: aliceKeyGen.keyHash,
  prefix: aliceKeyGen.prefix, label: 'alice-cli', createdBy: 'alice@example.com', now: T0,
});
const aliceKey = aliceKeyGen.key;
const bobKeyGen = generateApiKey();
await store.createApiKey({
  id: 'key_bob', workspaceId: 'ws_beta', keyHash: bobKeyGen.keyHash,
  prefix: bobKeyGen.prefix, label: 'bob-cli', createdBy: 'bob@example.com', now: T0,
});
const bobKey = bobKeyGen.key;

let aliceCookie;
let uploadedId;

test('hosted API requires auth for attachment uploads and reads', async () => {
  const fd = new FormData();
  fd.append('attachments', ...pngBlob(10, 10));
  const anonUpload = await req('POST', '/api/action-items/act_1/attachments', { body: fd });
  assert.equal(anonUpload.status, 401);

  const anonRead = await req('GET', '/api/attachments/att_nope');
  assert.equal(anonRead.status, 401);

  const anonUi = await req('GET', '/attachments/att_nope');
  assert.equal(anonUi.status, 401);
});

test('bearer upload validates type and size, stores metadata and serves the bytes privately', async () => {
  const bad = new FormData();
  bad.append('attachments', new Blob(['<html>nope</html>'], { type: 'image/png' }), 'fake.png');
  const badRes = await req('POST', '/api/action-items/act_1/attachments', {
    headers: { authorization: `Bearer ${aliceKey}` }, body: bad,
  });
  assert.equal(badRes.status, 415, badRes.text);
  assert.equal(badRes.json.code, 'unsupported_attachment_type');

  const bigBuf = Buffer.alloc(5 * 1024 * 1024 + 1);
  pngBuffer().copy(bigBuf, 0);
  const big = new FormData();
  big.append('attachments', new Blob([bigBuf], { type: 'image/png' }), 'big.png');
  const bigRes = await req('POST', '/api/action-items/act_1/attachments', {
    headers: { authorization: `Bearer ${aliceKey}` }, body: big,
  });
  assert.equal(bigRes.status, 413, bigRes.text);
  assert.equal(bigRes.json.code, 'attachment_too_large');

  const fd = new FormData();
  fd.append('attachments', ...pngBlob(320, 180, 'listing.png'));
  fd.append('attachment_alt', 'App Store listing screenshot');
  const upload = await req('POST', '/api/action-items/act_1/attachments', {
    headers: { authorization: `Bearer ${aliceKey}` }, body: fd,
  });
  assert.equal(upload.status, 201, upload.text);
  const att = upload.json.attachment;
  assert.ok(att.id.startsWith('att_'));
  assert.equal(att.content_type, 'image/png');
  assert.equal(att.width, 320);
  assert.equal(att.height, 180);
  assert.equal(att.alt, 'App Store listing screenshot');
  assert.equal(att.size, 33);
  assert.equal(upload.json.action_item.attachments.length, 1);
  uploadedId = att.id;

  const items = await req('GET', '/api/tasks/tsk_1/action-items', {
    headers: { authorization: `Bearer ${aliceKey}` },
  });
  assert.equal(items.status, 200);
  const listed = items.json.action_items.find((i) => i.id === 'act_1');
  assert.equal(listed.attachments.length, 1);
  assert.equal(listed.attachments[0].id, att.id);

  const bytes = await req('GET', `/api/attachments/${att.id}`, {
    headers: { authorization: `Bearer ${aliceKey}` },
  });
  assert.equal(bytes.status, 200);
  assert.equal(bytes.headers.get('content-type'), 'image/png');
  assert.equal(bytes.headers.get('cache-control'), 'private, max-age=300');
  assert.equal(bytes.headers.get('x-content-type-options'), 'nosniff');
  assert.match(bytes.headers.get('content-security-policy') || '', /default-src 'none'/);
  assert.deepEqual(bytes.buffer, pngBuffer(320, 180));

  const head = await req('HEAD', `/api/attachments/${att.id}`, {
    headers: { authorization: `Bearer ${aliceKey}` },
  });
  assert.equal(head.status, 200);
  assert.equal(head.buffer.length, 0);
});

test('session UI serves attachments to members only and rejects other workspaces', async () => {
  const { res, cookie } = await login('alice@example.com', 'sub_alice', '/w/acme/');
  assert.equal(res.status, 303, res.text);
  aliceCookie = cookie;
  assert.ok(aliceCookie);

  const ui = await req('GET', `/attachments/${uploadedId}`, { cookie: aliceCookie });
  assert.equal(ui.status, 200);
  assert.equal(ui.headers.get('content-type'), 'image/png');
  assert.deepEqual(ui.buffer, pngBuffer(320, 180));

  const { cookie: bobCookie } = await login('bob@example.com', 'sub_bob', '/w/beta/');
  assert.ok(bobCookie);
  const bobRead = await req('GET', `/attachments/${uploadedId}`, { cookie: bobCookie });
  assert.equal(bobRead.status, 404);

  const bobApi = await req('GET', `/api/attachments/${uploadedId}`, {
    headers: { authorization: `Bearer ${bobKey}` },
  });
  assert.equal(bobApi.status, 404);
});

test('queue card and goal page render thumbnails, lightbox and the upload form', async () => {
  const queue = await req('GET', '/w/acme/decisions', { cookie: aliceCookie });
  assert.equal(queue.status, 200);
  assert.match(queue.text, /class="att-strip"/);
  assert.match(queue.text, new RegExp(`/attachments/${uploadedId}`));
  assert.match(queue.text, /data-attachment-open/);
  assert.match(queue.text, /id="attachment-lightbox"/);
  assert.match(queue.text, /Open image 1 of 1: App Store listing screenshot/);
  assert.match(queue.text, /App Store listing screenshot/);

  const goal = await req('GET', '/w/acme/goals/g1', { cookie: aliceCookie });
  assert.equal(goal.status, 200);
  assert.match(goal.text, /data-att-upload/);
  assert.match(goal.text, /enctype="multipart\/form-data"/);
  assert.match(goal.text, /name="attachments"/);
  assert.match(goal.text, /id="attachment-lightbox"/);
});

test('goal-page Add task form uploads images with the new action item', async () => {
  const goal = await req('GET', '/w/acme/goals/g1', { cookie: aliceCookie });
  const csrf = /name="_csrf" value="([^"]+)"/.exec(goal.text)?.[1];
  assert.ok(csrf, 'goal page must carry a CSRF token');

  const fd = new FormData();
  fd.append('_csrf', csrf);
  fd.append('title', 'Review listing');
  fd.append('headline', 'Approve new screenshots');
  fd.append('question', 'Do these screenshots match the app?');
  fd.append('kind', 'info');
  fd.append('attachments', ...pngBlob(200, 400, 'screen1.png'));
  fd.append('attachment_alt', 'Home screen with today view');
  const res = await req('POST', '/w/acme/goals/g1/tasks', { cookie: aliceCookie, body: fd });
  assert.equal(res.status, 303, res.text);
  assert.match(res.location || '', /\/w\/acme\/goals\/g1\?flash=task_created/);

  const tasks = await req('GET', '/api/tasks?goal_id=g1', {
    headers: { authorization: `Bearer ${aliceKey}` },
  });
  assert.equal(tasks.status, 200);
  const task = tasks.json.tasks.find((t) => t.title === 'Review listing');
  assert.ok(task, 'task created from the form');
  const items = await req('GET', `/api/tasks/${task.id}/action-items`, {
    headers: { authorization: `Bearer ${aliceKey}` },
  });
  assert.equal(items.status, 200);
  const item = items.json.action_items.find((i) => i.headline === 'Approve new screenshots');
  assert.ok(item);
  assert.equal(item.attachments.length, 1);
  assert.equal(item.attachments[0].alt, 'Home screen with today view');
  assert.equal(item.attachments[0].width, 200);
  assert.equal(item.attachments[0].height, 400);

  const queue = await req('GET', '/w/acme/decisions', { cookie: aliceCookie });
  assert.match(queue.text, new RegExp(`/attachments/${item.attachments[0].id}`));
});

test('the sixth image is accepted and a seventh is rejected', async () => {
  const fd = new FormData();
  for (let i = 0; i < 5; i += 1) {
    fd.append('attachments', ...pngBlob(10, 10, `extra${i}.png`));
  }
  const six = await req('POST', '/api/action-items/act_1/attachments', {
    headers: { authorization: `Bearer ${aliceKey}` }, body: fd,
  });
  assert.equal(six.status, 201, six.text);
  assert.equal(six.json.action_item.attachments.length, 6);

  const seventh = new FormData();
  seventh.append('attachments', ...pngBlob(10, 10, 'seventh.png'));
  const tooMany = await req('POST', '/api/action-items/act_1/attachments', {
    headers: { authorization: `Bearer ${aliceKey}` }, body: seventh,
  });
  assert.equal(tooMany.status, 400, tooMany.text);
  assert.equal(tooMany.json.code, 'too_many_attachments');
});

test('DELETE removes the attachment and its object', async () => {
  const del = await req('DELETE', `/api/action-items/act_1/attachments/${uploadedId}`, {
    headers: { authorization: `Bearer ${aliceKey}` },
  });
  assert.equal(del.status, 200, del.text);
  assert.equal(del.json.removed, true);
  assert.equal(del.json.action_item.attachments.length, 5);
  assert.ok(!del.json.action_item.attachments.some((a) => a.id === uploadedId));

  const gone = await req('GET', `/api/attachments/${uploadedId}`, {
    headers: { authorization: `Bearer ${aliceKey}` },
  });
  assert.equal(gone.status, 404);
  const uiGone = await req('GET', `/attachments/${uploadedId}`, { cookie: aliceCookie });
  assert.equal(uiGone.status, 404);
});
