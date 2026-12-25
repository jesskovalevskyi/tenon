// Hosted UI + API: action-item image attachments (SQLite store, local disk storage).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE, generateApiKey } from '../lib/auth.mjs';
import { makePng, makeJpeg, makeWebp, makeSvg, makeGif } from './helpers/attachment-fixtures.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-attachments-sqlite-'));
const attachmentsDir = path.join(tmpDir, 'attachments');
const fake = createFakeOidc();

process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.TENON_ATTACHMENTS_DIR = attachmentsDir;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://tenon.test';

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

async function req(method, pathname, { cookie, headers = {}, form, json, multipart } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let body;
  if (json !== undefined) {
    h['content-type'] = 'application/json';
    body = JSON.stringify(json);
  } else if (form !== undefined) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  } else if (multipart !== undefined) {
    body = multipart;
  }
  const res = await fetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString('utf8');
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* html or binary */ }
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
  if (!raw) return null;
  return raw.split(';')[0];
}

function csrfFrom(html) {
  const m = /name="_csrf" value="([^"]+)"/.exec(html);
  assert.ok(m, 'expected hidden _csrf field');
  return m[1];
}

async function login(email, { sub, name } = {}) {
  const start = await req('GET', '/auth/google/start?redirect_to=%2F');
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  assert.ok(rawOidc, 'start must set the OIDC binding cookie');
  fake.setClaimsForState(state, {
    sub: sub || `sub_${email}`,
    email,
    email_verified: true,
    name: name || email.split('@')[0],
  });
  const cb = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    headers: { cookie: rawOidc.split(';')[0] },
  });
  assert.equal(cb.status, 303, cb.text);
  const cookie = cookiePairFrom(cb);
  assert.ok(cookie, `login cookie for ${email}`);
  return cookie;
}

function formWithFiles(fields, files) {
  const fd = new FormData();
  for (const [key, value] of Object.entries(fields)) fd.append(key, String(value));
  for (const f of files) {
    fd.append('attachments', new File([f.buffer], f.name, { type: f.type || 'application/octet-stream' }));
  }
  for (const f of files) fd.append('attachment_alt', f.alt || '');
  return fd;
}

const now = new Date().toISOString();
await store.createWorkspace({
  id: 'ws_ui', name: 'UI Co', slug: 'ui', ownerEmail: 'alice@example.com', createdBy: 'cli', now,
});
await store.createWorkspace({
  id: 'ws_other', name: 'Other', slug: 'other', ownerEmail: 'carol@example.com', createdBy: 'cli', now,
});
await store.createInvite('ws_ui', {
  id: 'inv_bob', email: 'bob@example.com', role: 'member', invitedBy: 'alice@example.com', now,
});
const ws = store.forWorkspace('ws_ui');
await ws.createGoal({
  id: 'goal_ui', title: 'Ship the UI', outcome: 'People attach screenshots',
  status_note: null, next_steps: null, state: 'active', owner_agent: 'agent', target_date: null,
  actor: 'seed', now,
});
await ws.createGoal({
  id: 'goal_other', title: 'Other goal', outcome: 'Another outcome',
  status_note: null, next_steps: null, state: 'active', owner_agent: 'agent', target_date: null,
  actor: 'seed', now,
});

const keyUi = generateApiKey();
await store.createApiKey({
  id: 'key_ui', workspaceId: 'ws_ui', keyHash: keyUi.keyHash, prefix: keyUi.prefix,
  label: 'ui-agent', createdBy: 'alice@example.com', now,
});
const keyOther = generateApiKey();
await store.createApiKey({
  id: 'key_other', workspaceId: 'ws_other', keyHash: keyOther.keyHash, prefix: keyOther.prefix,
  label: 'other-agent', createdBy: 'carol@example.com', now,
});
const apiAuth = { authorization: `Bearer ${keyUi.key}` };
const otherAuth = { authorization: `Bearer ${keyOther.key}` };

const aliceCookie = await login('alice@example.com', { sub: 'sub_alice', name: 'Alice' });
const bobCookie = await login('bob@example.com', { sub: 'sub_bob', name: 'Bob' });
const carolCookie = await login('carol@example.com', { sub: 'sub_carol', name: 'Carol' });

async function api(method, pathname, opts = {}) {
  if (opts && typeof opts === 'object' && ('json' in opts || 'multipart' in opts || 'headers' in opts)) {
    return req(method, pathname, {
      json: opts.json,
      multipart: opts.multipart,
      headers: { ...apiAuth, ...(opts.headers || {}) },
    });
  }
  if (opts === undefined || Object.keys(opts).length === 0) {
    return req(method, pathname, { headers: apiAuth });
  }
  return req(method, pathname, { json: opts, headers: apiAuth });
}

test('Add task form: multipart upload UI, lightbox, refresh guards and client script', async () => {
  const page = await req('GET', '/w/ui/goals/goal_ui', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /enctype="multipart\/form-data"/);
  assert.match(page.text, /data-att-upload/);
  assert.match(page.text, /name="attachments"/);
  assert.match(page.text, /accept="image\/jpeg,image\/png,image\/webp"/);
  assert.match(page.text, /multiple/);
  assert.match(page.text, /0 of 6/);
  assert.match(page.text, /Up to 6 images · JPEG, PNG or WebP · 5 MB each/);
  assert.match(page.text, /data-att-choose/);
  assert.match(page.text, /id="attachments-input"[^>]*class="sr-only"/);
  assert.match(page.text, /id="attachment-lightbox"/);
  assert.match(page.text, /aria-label="Close"/);
  assert.match(page.text, /\/assets\/tenon-ui\.js/);
  // Refresh guard treats an open lightbox and a file selection as busy.
  assert.match(page.text, /#attachment-lightbox\[open\]/);
  assert.match(page.text, /input\[type="file"\]/);

  const js = await req('GET', '/assets/tenon-ui.js');
  assert.equal(js.status, 200);
  // The served client script must parse; a template-literal escaping bug here
  // would kill the upload widget, lightbox and pre-existing handlers.
  assert.doesNotThrow(() => new vm.Script(js.text), 'served tenon-ui.js must parse');
  assert.match(page.headers.get('content-security-policy') || '', /img-src 'self' data: blob:/);
  assert.match(js.text, /data-att-upload/);
  assert.match(js.text, /attachment-lightbox/);
  assert.match(js.text, /ArrowLeft/);
  assert.match(js.text, /ArrowRight/);
});

test('UI multipart form creates an action item with attachments; metadata, files and strip render', async () => {
  const goalPage = await req('GET', '/w/ui/goals/goal_ui', { cookie: aliceCookie });
  const csrf = csrfFrom(goalPage.text);
  const png = makePng(320, 200);
  const jpeg = makeJpeg(640, 480);
  const fd = formWithFiles({
    _csrf: csrf,
    title: 'Ship listing',
    outcome: 'Listing approved',
    acceptance: 'Screenshots match',
    headline: 'Approve App Store listing',
    question: 'Do these five screenshots match what we agreed?',
    kind: 'decision',
    options: 'Yes\nNo',
    recommendation: 'Yes',
  }, [
    { name: 'listing.png', type: 'image/png', buffer: png, alt: 'Listing screenshot' },
    { name: 'settings.jpg', type: 'image/jpeg', buffer: jpeg, alt: '' },
  ]);

  const posted = await req('POST', '/w/ui/goals/goal_ui/tasks', {
    cookie: aliceCookie,
    multipart: fd,
  });
  assert.equal(posted.status, 303, posted.text);
  assert.match(posted.location, /flash=task_created/);
  const taskId = new URL(posted.location, base).searchParams.get('task');
  assert.match(taskId, /^tsk_/);

  const taskRes = await api('GET', `/api/tasks/${taskId}`);
  assert.equal(taskRes.status, 200, taskRes.text);
  const item = taskRes.json.action_items.find((i) => i.status === 'open');
  assert.ok(item, 'expected an open action item');
  assert.equal(item.headline, 'Approve App Store listing');
  assert.equal(item.attachments.length, 2);
  const [a1, a2] = item.attachments;
  assert.match(a1.id, /^att_/);
  assert.equal(a1.alt, 'Listing screenshot');
  assert.equal(a1.width, 320);
  assert.equal(a1.height, 200);
  assert.equal(a1.content_type, 'image/png');
  assert.equal(a1.size, png.length);
  assert.equal(a1.object, `workspaces/ws_ui/action-items/${item.id}/${a1.id}.png`);
  assert.equal(a2.alt, '');
  assert.equal(a2.width, 640);
  assert.equal(a2.height, 480);
  assert.equal(a2.content_type, 'image/jpeg');
  assert.equal(a2.object, `workspaces/ws_ui/action-items/${item.id}/${a2.id}.jpg`);
  // Objects landed on local disk under the configured directory.
  assert.deepEqual(fs.readFileSync(path.join(attachmentsDir, a1.object)), png);
  assert.deepEqual(fs.readFileSync(path.join(attachmentsDir, a2.object)), jpeg);

  // Goal page inline item renders the strip with alt text and the fallback.
  const goalAfter = await req('GET', '/w/ui/goals/goal_ui', { cookie: aliceCookie });
  assert.equal(goalAfter.status, 200);
  assert.match(goalAfter.text, /data-attachment-strip/);
  assert.match(goalAfter.text, /Open image 1 of 2: Listing screenshot/);
  assert.match(goalAfter.text, /Open image 2 of 2: Image 2 of 2 for Approve App Store listing/);
  const stripMatch = /data-attachments="([^"]+)"/.exec(goalAfter.text);
  assert.ok(stripMatch, 'strip must carry the attachment data');
  const stripData = JSON.parse(stripMatch[1].replaceAll('&quot;', '"').replaceAll('&amp;', '&'));
  assert.equal(stripData.length, 2);
  assert.equal(stripData[0].src, `/attachments/${a1.id}`);
  assert.equal(stripData[1].alt, 'Image 2 of 2 for Approve App Store listing');

  // Queue card on the Decisions tab renders the same strip.
  const decisions = await req('GET', '/w/ui/decisions', { cookie: aliceCookie });
  assert.equal(decisions.status, 200);
  assert.match(decisions.text, /Open image 1 of 2: Listing screenshot/);
  assert.match(decisions.text, /id="attachment-lightbox"/);

  // UI read route: session + membership, streaming headers, bytes.
  const img = await req('GET', `/attachments/${a1.id}`, { cookie: aliceCookie });
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.equal(img.headers.get('cache-control'), 'private, max-age=300');
  assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
  assert.match(img.headers.get('content-security-policy'), /default-src 'none'; sandbox/);
  assert.equal(img.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.ok(img.headers.get('etag'));
  assert.deepEqual(img.buffer, png);
  const head = await req('HEAD', `/attachments/${a1.id}`, { cookie: aliceCookie });
  assert.equal(head.status, 200);
  assert.equal(head.buffer.length, 0);
  const cached = await req('GET', `/attachments/${a1.id}`, {
    cookie: aliceCookie,
    headers: { 'if-none-match': img.headers.get('etag') },
  });
  assert.equal(cached.status, 304);

  // Member can read; anonymous is 401; another workspace is 404.
  assert.equal((await req('GET', `/attachments/${a1.id}`, { cookie: bobCookie })).status, 200);
  assert.equal((await req('GET', `/attachments/${a1.id}`)).status, 401);
  assert.equal((await req('GET', `/attachments/${a1.id}`, { cookie: carolCookie })).status, 404);

  // API read route: bearer key + workspace match.
  const apiImg = await api('GET', `/api/attachments/${a1.id}`);
  assert.equal(apiImg.status, 200);
  assert.equal(apiImg.headers.get('content-type'), 'image/png');
  assert.deepEqual(apiImg.buffer, png);
  assert.equal((await req('GET', `/api/attachments/${a1.id}`)).status, 401);
  assert.equal((await req('GET', `/api/attachments/${a1.id}`, { headers: otherAuth })).status, 404);
});

test('server-side validation rejects bad uploads, keeps typed text, and creates no task', async () => {
  const before = await api('GET', '/api/tasks');
  const countBefore = before.json.count;

  const csrf = csrfFrom((await req('GET', '/w/ui/goals/goal_ui', { cookie: aliceCookie })).text);
  const baseFields = {
    _csrf: csrf,
    title: 'Keep my text',
    headline: 'Bad upload',
    question: 'Does it reject?',
    kind: 'info',
  };

  async function postFiles(files) {
    const fd = formWithFiles(baseFields, files);
    return req('POST', '/w/ui/goals/goal_ui/tasks', { cookie: aliceCookie, multipart: fd });
  }

  const svg = await postFiles([{ name: 'x.svg', type: 'image/svg+xml', buffer: makeSvg(), alt: '' }]);
  assert.equal(svg.status, 400);
  assert.match(svg.text, /isn&#39;t a supported image|isn't a supported image/);
  assert.match(svg.text, /Your text is kept/);
  assert.match(svg.text, /value="Keep my text"/);

  const gif = await postFiles([{ name: 'x.gif', type: 'image/gif', buffer: makeGif(), alt: '' }]);
  assert.equal(gif.status, 400);
  assert.match(gif.text, /supported image/);

  const big = Buffer.concat([makePng(), Buffer.alloc(5 * 1024 * 1024)]);
  const tooBig = await postFiles([{ name: 'screenshot.png', type: 'image/png', buffer: big, alt: '' }]);
  assert.equal(tooBig.status, 400);
  assert.match(tooBig.text, /screenshot\.png is 5\.0 MB\. Images must be 5 MB or smaller\./);

  const seven = Array.from({ length: 7 }, (_, i) => ({
    name: `img${i}.png`, type: 'image/png', buffer: makePng(10 + i, 10), alt: '',
  }));
  const tooMany = await postFiles(seven);
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.text, /up to 6 images\. 1 weren&#39;t added|up to 6 images\. 1 weren't added/);

  // Files without a Blocked section cannot be attached.
  const noBlockedFd = formWithFiles({ _csrf: csrf, title: 'No blocked' }, [
    { name: 'a.png', type: 'image/png', buffer: makePng(), alt: '' },
  ]);
  const noBlocked = await req('POST', '/w/ui/goals/goal_ui/tasks', {
    cookie: aliceCookie, multipart: noBlockedFd,
  });
  assert.equal(noBlocked.status, 400);
  assert.match(noBlocked.text, /Add a headline and question/);

  const after = await api('GET', '/api/tasks');
  assert.equal(after.json.count, countBefore);
});

test('API upload, limits, count tile, alt and remove removes the object', async () => {
  const taskRes = await api('POST', '/api/tasks', {
    title: 'Six images task', goal_id: 'goal_ui', next_check_at: new Date().toISOString(),
  });
  assert.equal(taskRes.status, 201, taskRes.text);
  const task = taskRes.json.task;
  const itemRes = await api('POST', `/api/tasks/${task.id}/action-items`, {
    headline: 'Six images',
    question: 'Which one?',
    kind: 'info',
  });
  assert.equal(itemRes.status, 201, itemRes.text);
  const item = itemRes.json.action_item;

  function upload(files, extraFields = {}) {
    const fd = new FormData();
    for (const [k, v] of Object.entries(extraFields)) fd.append(k, String(v));
    for (const f of files) {
      fd.append('file', new File([f.buffer], f.name, { type: f.type || 'application/octet-stream' }));
    }
    return api('POST', `/api/action-items/${item.id}/attachments`, { multipart: fd });
  }

  const first = await upload([{ name: 'one.webp', type: 'image/webp', buffer: makeWebp(400, 300) }], { alt: 'API image' });
  assert.equal(first.status, 201, first.text);
  assert.equal(first.json.attachment.alt, 'API image');
  assert.equal(first.json.attachment.width, 400);
  assert.equal(first.json.attachment.height, 300);
  assert.equal(first.json.attachment.content_type, 'image/webp');
  assert.match(first.json.attachment.object, new RegExp(`^workspaces/ws_ui/action-items/${item.id}/att_.+\\.webp$`));
  assert.equal(first.json.action_item.attachments.length, 1);

  const ids = [first.json.attachment.id];
  for (let i = 0; i < 4; i += 1) {
    const r = await upload([{ name: `p${i}.png`, type: 'image/png', buffer: makePng(100 + i, 80) }]);
    assert.equal(r.status, 201, r.text);
    ids.push(r.json.attachment.id);
  }
  // Fetch the task to inspect metadata.
  const taskAfter = await api('GET', `/api/tasks/${task.id}`);
  const itemAfter = taskAfter.json.action_items.find((i) => i.id === item.id);
  assert.equal(itemAfter.attachments.length, 5);

  // Queue card shows 3 tiles + count tile for 5 images.
  const decisions = await req('GET', '/w/ui/decisions', { cookie: aliceCookie });
  assert.match(decisions.text, /Open all 5 images, starting at image 4/);
  assert.match(decisions.text, /\+\s*<span class="sr-only">2 more images<\/span>|\+2/);
  assert.match(decisions.text, /<span aria-hidden="true">\+2<\/span>/);

  // 6th succeeds; 7th is rejected.
  const sixth = await upload([{ name: 'six.png', type: 'image/png', buffer: makePng(90, 90) }]);
  assert.equal(sixth.status, 201, sixth.text);
  ids.push(sixth.json.attachment.id);
  const seventh = await upload([{ name: 'seven.png', type: 'image/png', buffer: makePng(90, 90) }]);
  assert.equal(seventh.status, 400, seventh.text);
  assert.match(seventh.json.error, /up to 6 images/);

  // API rejects wrong type and oversize with 415/413.
  const task2 = await api('POST', '/api/tasks', {
    title: 'Limits task', goal_id: 'goal_ui', next_check_at: new Date().toISOString(),
  });
  const item2 = (await api('POST', `/api/tasks/${task2.json.task.id}/action-items`, {
    headline: 'Limits', question: 'Q?', kind: 'info',
  })).json.action_item;
  const badType = await api('POST', `/api/action-items/${item2.id}/attachments`, {
    multipart: (() => {
      const fd = new FormData();
      fd.append('file', new File([makeSvg()], 'x.svg', { type: 'image/svg+xml' }));
      return fd;
    })(),
  });
  assert.equal(badType.status, 415, badType.text);
  const big = Buffer.concat([makePng(), Buffer.alloc(5 * 1024 * 1024)]);
  const bigFd = new FormData();
  bigFd.append('file', new File([big], 'big.png', { type: 'image/png' }));
  const tooBig = await api('POST', `/api/action-items/${item2.id}/attachments`, { multipart: bigFd });
  assert.equal(tooBig.status, 413, tooBig.text);

  // Remove one attachment: metadata shrinks and the object file is deleted.
  const objectPath = (await api('GET', `/api/tasks/${task.id}`)).json.action_items
    .find((i) => i.id === item.id).attachments.find((a) => a.id === ids[0]).object;
  const filePath = path.join(attachmentsDir, objectPath);
  assert.equal(fs.existsSync(filePath), true);
  const removed = await api('DELETE', `/api/action-items/${item.id}/attachments/${ids[0]}`);
  assert.equal(removed.status, 200, removed.text);
  assert.equal(removed.json.removed, true);
  assert.equal(removed.json.action_item.attachments.length, 5);
  assert.equal(fs.existsSync(filePath), false);
  const missing = await api('DELETE', `/api/action-items/${item.id}/attachments/${ids[0]}`);
  assert.equal(missing.status, 404);
});

test('20 MB per-item total is enforced across separate API uploads', async () => {
  const taskRes = await api('POST', '/api/tasks', {
    title: 'Total cap task', goal_id: 'goal_ui', next_check_at: new Date().toISOString(),
  });
  assert.equal(taskRes.status, 201, taskRes.text);
  const itemRes = await api('POST', `/api/tasks/${taskRes.json.task.id}/action-items`, {
    headline: 'Total cap', question: 'Q?', kind: 'info',
  });
  assert.equal(itemRes.status, 201, itemRes.text);
  const item = itemRes.json.action_item;

  const exact5mb = Buffer.concat([makePng(), Buffer.alloc(5 * 1024 * 1024 - makePng().length)]);
  assert.equal(exact5mb.length, 5 * 1024 * 1024);
  for (let i = 0; i < 4; i += 1) {
    const fd = new FormData();
    fd.append('file', new File([exact5mb], `full${i}.png`, { type: 'image/png' }));
    const res = await api('POST', `/api/action-items/${item.id}/attachments`, { multipart: fd });
    assert.equal(res.status, 201, res.text);
  }
  const fifthFd = new FormData();
  fifthFd.append('file', new File([exact5mb], 'full4.png', { type: 'image/png' }));
  const fifth = await api('POST', `/api/action-items/${item.id}/attachments`, { multipart: fifthFd });
  assert.equal(fifth.status, 413, fifth.text);
  assert.equal(fifth.json.code, 'attachments_total_too_large');
  assert.match(fifth.json.error, /total 20 MB or less/);
});

test('workspace delete removes attachment objects and lookup records', async () => {
  const wsDel = store.forWorkspace('ws_del');
  await store.createWorkspace({ id: 'ws_del', name: 'Delete Me', slug: 'delete-me', createdBy: 'cli', now });
  await wsDel.createGoal({
    id: 'goal_del', title: 'G', outcome: 'O', status_note: null, next_steps: null,
    state: 'active', owner_agent: 'a', target_date: null, actor: 'seed', now,
  });
  const task = await wsDel.createTask({
    id: 'tsk_del',
    fields: {
      title: 'T', outcome: null, acceptance: null, state: 'scheduled', project: null,
      goal_id: 'goal_del', parent_id: null, owner_agent: 'a', next_check_at: now,
      condition: null, timeout_at: null, needs_by: null, links: '[]', last_checked_at: null,
      created_by: 'seed',
    },
    actor: 'seed', now,
  });
  const created = await wsDel.createActionItem(task.id, {
    id: 'act_del', headline: 'H', question: 'Q?', context: null, options: '[]', kind: 'info',
    recommendation: null, needs_by: null, if_missed: null, amount: null, links: '[]',
    dedupeKey: null, queue_task_id: null, source: 'api', actor: 'api', now,
  });
  assert.equal(created.status, 201);
  const attId = 'att_del000000000000000000';
  const object = `workspaces/ws_del/action-items/act_del/${attId}.png`;
  fs.mkdirSync(path.dirname(path.join(attachmentsDir, object)), { recursive: true });
  fs.writeFileSync(path.join(attachmentsDir, object), makePng());
  await wsDel.addAttachments('act_del', [{
    id: attId, alt: 'x', width: 10, height: 10, content_type: 'image/png',
    size: 10, object,
  }]);
  assert.ok(await store.getAttachmentRecord(attId));
  assert.equal(fs.existsSync(path.join(attachmentsDir, object)), true);

  const result = await store.deleteWorkspace('ws_del', { actor: 'ops@example.com' });
  assert.equal(result.deleted.attachments, 1);
  assert.equal(await store.getAttachmentRecord(attId), null);
  assert.equal(fs.existsSync(path.join(attachmentsDir, object)), false);
});
