// Local (auth-off) UI: goal page Context4 context block edit/clear.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-goal-context-ui-local-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
delete process.env.TENON_AUTH;
delete process.env.TENON_GOOGLE_CLIENT_ID;
delete process.env.TENON_GOOGLE_CLIENT_SECRET;
delete process.env.TENON_SESSION_SECRET;
process.env.TENON_DEV_INSECURE = '1';

const { server, db } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, pathname, { form } = {}) {
  const headers = {};
  let body;
  if (form !== undefined) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  }
  const res = await fetch(base + pathname, { method, headers, body, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, text, json, location: res.headers.get('location') };
}

const apiRes = await fetch(`${base}/api/goals`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ title: 'Local context goal', outcome: 'Test the local form' }),
});
assert.equal(apiRes.status, 201);
const goal = (await apiRes.json()).goal;
assert.ok(goal && goal.id);

test('local goal page absent state and edit form', async () => {
  const page = await req('GET', `/goals/${goal.id}`);
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /class="ctx-none">Not linked</);
  assert.match(page.text, /<details class="ctx-edit"><summary>Link a context<\/summary>/);
  assert.match(page.text, new RegExp(`action="/goals/${goal.id}"`));
  assert.doesNotMatch(page.text, /name="_csrf"/);
});

test('local POST saves, rejects invalid, and clears', async () => {
  const saved = await req('POST', `/goals/${goal.id}`, {
    form: { action: 'save', context_ref: 'slava/tenon-onboarding' },
  });
  assert.equal(saved.status, 303, saved.text);
  assert.equal(saved.location, `/goals/${goal.id}?flash=context_saved`);
  const afterSave = await req('GET', saved.location);
  assert.match(afterSave.text, /Context4 context saved\./);
  assert.match(afterSave.text, /<code class="ctx-ref">slava\/tenon-onboarding<\/code>/);
  assert.match(afterSave.text, /<span class="badge ctx-badge">Not verified<\/span>/);
  assert.match(afterSave.text, /href="https:\/\/context4\.tenon\.page\/view-context\?id=tenon-onboarding&amp;owner=slava"/);

  const bad = await req('POST', `/goals/${goal.id}`, {
    form: { action: 'save', context_ref: 'nope' },
  });
  assert.equal(bad.status, 400, bad.text);
  assert.match(bad.text, /role="alert">That does not look like a Context4 link/);
  assert.match(bad.text, /value="nope"/);

  const cleared = await req('POST', `/goals/${goal.id}`, {
    form: { action: 'clear', context_ref: 'slava/tenon-onboarding' },
  });
  assert.equal(cleared.status, 303, cleared.text);
  assert.equal(cleared.location, `/goals/${goal.id}?flash=context_removed`);
  const afterClear = await req('GET', cleared.location);
  assert.match(afterClear.text, /class="ctx-none">Not linked</);
  assert.doesNotMatch(afterClear.text, /Not verified/);
});

test('local index card shows the quiet line only when set', async () => {
  const before = await req('GET', '/');
  assert.equal(before.status, 200, before.text);
  assert.doesNotMatch(before.text, /class="ctx-line ctx-card-line"/);

  await req('POST', `/goals/${goal.id}`, {
    form: { action: 'save', context_ref: 'slava/tenon-onboarding' },
  });
  const after = await req('GET', '/');
  assert.match(after.text, /class="ctx-line ctx-card-line"><span class="ctx-label">Context4<\/span><code class="ctx-ref">slava\/tenon-onboarding<\/code><span class="badge ctx-badge">Not verified<\/span>/);
});
