// Integration: the hosted Add-task 400 (empty browser file part) logs one
// structured line with the real error_code and a request_id matching x-request-id.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-request-log-add-task-'));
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

async function req(method, pathname, { cookie, headers = {}, form, multipart } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let body;
  if (form !== undefined) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  } else if (multipart !== undefined) {
    body = multipart;
  }
  const res = await fetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean),
  };
}

function captureConsole() {
  const lines = [];
  const origLog = console.log;
  const origError = console.error;
  const capture = (args) => {
    if (args.length === 1 && typeof args[0] === 'string' && args[0].startsWith('{')) {
      try {
        const obj = JSON.parse(args[0]);
        if (obj && obj.event === 'request_failed') {
          lines.push(obj);
          return;
        }
      } catch {
        // ignore non-structured output
      }
    }
  };
  console.log = (...args) => capture(args);
  console.error = (...args) => capture(args);
  return {
    lines,
    restore() {
      console.log = origLog;
      console.error = origError;
    },
  };
}

async function waitFor(predicate, timeoutMs = 500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function login(email, { sub, name } = {}) {
  const start = await req('GET', '/auth/google/start?redirect_to=%2F');
  const state = stateFromAuthUrl(start.headers.get('location'));
  const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  fake.setClaimsForState(state, {
    sub: sub || `sub_${email}`,
    email,
    email_verified: true,
    name: name || email.split('@')[0],
  });
  const cb = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    headers: { cookie: rawOidc.split(';')[0] },
  });
  const raw = cb.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  return raw.split(';')[0];
}

function csrfFrom(html) {
  const m = /name="_csrf" value="([^"]+)"/.exec(html);
  assert.ok(m, 'expected hidden _csrf field');
  return m[1];
}

const now = new Date().toISOString();
await store.createWorkspace({
  id: 'ws_ui', name: 'UI Co', slug: 'ui', ownerEmail: 'alice@example.com', createdBy: 'cli', now,
});
const ws = store.forWorkspace('ws_ui');
await ws.createGoal({
  id: 'goal_ui', title: 'Ship the UI', outcome: 'People add tasks from the goal page',
  status_note: null, next_steps: null, state: 'active', owner_agent: 'agent', target_date: null,
  actor: 'seed', now,
});
const aliceCookie = await login('alice@example.com', { sub: 'sub_alice', name: 'Alice' });

test('Add-task 400 with an empty browser file part logs attachments_need_action_item', async () => {
  const page = await req('GET', '/w/ui/goals/goal_ui', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  const csrf = csrfFrom(page.text);

  const boundary = '----tenon-test-boundary';
  const body = [
    `--${boundary}`,
    'Content-Disposition: form-data; name="title"',
    '',
    'Screenshot task',
    `--${boundary}`,
    'Content-Disposition: form-data; name="_csrf"',
    '',
    csrf,
    `--${boundary}`,
    'Content-Disposition: form-data; name="attachments"; filename=""',
    'Content-Type: application/octet-stream',
    '',
    '',
    `--${boundary}--`,
    '',
  ].join('\r\n');

  const cap = captureConsole();
  try {
    const res = await req('POST', '/w/ui/goals/goal_ui/tasks', {
      cookie: aliceCookie,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      multipart: body,
    });
    assert.equal(res.status, 400, res.text);
    const header = res.headers.get('x-request-id');
    assert.match(header, /^req_[a-z0-9]+$/);

    await waitFor(() => cap.lines.length >= 1);
    assert.equal(cap.lines.length, 1);
    const line = cap.lines[0];
    assert.equal(line.severity, 'WARNING');
    assert.equal(line.method, 'POST');
    assert.equal(line.path, '/w/ui/goals/goal_ui/tasks');
    assert.equal(line.status, 400);
    assert.equal(line.error_code, 'attachments_need_action_item');
    assert.equal(line.request_id, header);
    assert.equal(line.workspace, 'ui');
  } finally {
    cap.restore();
  }
});
