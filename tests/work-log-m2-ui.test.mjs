// Work log M2 UI: send-now confirm, duplicate warning + send again, quiet/skipped labels,
// disabled schedule state and run history in settings.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-work-log-m2-ui-'));
const fake = createFakeOidc();
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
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

async function req(method, pathname, { cookie, form } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  let body;
  if (form !== undefined) { headers['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
  const res = await fetch(base + pathname, { method, headers, body, redirect: 'manual' });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, location: res.headers.get('location'), setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [] };
}

function cookiePairFrom(res) {
  const raw = res.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  return raw ? raw.split(';')[0] : null;
}

function csrfFrom(html) {
  const m = /name="_csrf" value="([^"]+)"/.exec(html);
  assert.ok(m, 'expected hidden _csrf field');
  return m[1];
}

async function login(email) {
  const start = await req('GET', '/auth/google/start?redirect_to=%2F');
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  assert.ok(rawOidc);
  fake.setClaimsForState(state, { sub: 'sub_alice', email, email_verified: true, name: 'Alice' });
  const cb = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, { cookie: rawOidc.split(';')[0] });
  assert.equal(cb.status, 303, cb.text);
  const cookie = cookiePairFrom(cb);
  assert.ok(cookie);
  return cookie;
}

const now = new Date().toISOString();
await store.createWorkspace({ id: 'ws_wl', name: 'WL Co', slug: 'wl', ownerEmail: 'alice@example.com', createdBy: 'cli', now });
const ws = store.forWorkspace('ws_wl');
await ws.createGoal({
  id: 'goal_wl', title: 'Work log goal', outcome: 'Ship reports', status_note: null,
  next_steps: null, state: 'active', owner_agent: 'jess', target_date: null, actor: 'seed', now,
});
const cookie = await login('alice@example.com');

async function saveSchedule(enabled = true) {
  return ws.saveReportSchedule({
    id: 'rs_m2_ui', enabled, cadence: 'daily', send_time: '09:00', timezone: 'UTC',
    goal_scope: { mode: 'all', goal_ids: [] },
    channels: { mail: { enabled: true, to: ['alice@example.com'] }, chat: { enabled: false, target: null } },
    now,
  });
}

test('send now confirms, creates a quiet run, and shows quiet label in run history', async () => {
  await saveSchedule(true);
  const page = await req('GET', '/w/wl/settings/reports', { cookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /data-send-now-card/);
  assert.match(page.text, /data-send-now>/);
  assert.doesNotMatch(page.text, /data-send-now disabled/);
  const csrf = csrfFrom(page.text);

  const first = await req('POST', '/w/wl/settings/reports/send-now', { cookie, form: { _csrf: csrf } });
  assert.equal(first.status, 200, first.text);
  assert.match(first.text, /data-send-now-confirm/);
  assert.match(first.text, /Send now\?/);

  const sent = await req('POST', '/w/wl/settings/reports/send-now', { cookie, form: { _csrf: csrf, confirm: '1' } });
  assert.equal(sent.status, 200, sent.text);
  assert.match(sent.text, /data-send-now-done/);
  assert.match(sent.text, /Quiet report — no recorded activity/);
  assert.match(sent.text, /data-work-log-runs/);
});

test('duplicate send warns and requires Send again; force creates a new run', async () => {
  const runsBefore = await ws.listReportRuns({ scheduleId: 'rs_m2_ui', limit: 20 });
  const target = runsBefore[0];
  await ws.updateReportRun(target.id, {
    set: { status: 'sent', delivered_mail_at: now, delivered_mail_id: 'mail-1' },
    now,
  });
  const page = await req('GET', '/w/wl/settings/reports', { cookie });
  const csrf = csrfFrom(page.text);

  const dup = await req('POST', '/w/wl/settings/reports/send-now', {
    cookie, form: { _csrf: csrf, confirm: '1' },
  });
  assert.equal(dup.status, 409, dup.text);
  assert.match(dup.text, /data-send-now-duplicate/);
  assert.match(dup.text, new RegExp(target.id));
  assert.match(dup.text, /data-send-again/);
  assert.match(dup.text, /Send again/);

  const forced = await req('POST', '/w/wl/settings/reports/send-now', {
    cookie, form: { _csrf: csrf, confirm: '1', force: '1' },
  });
  assert.equal(forced.status, 200, forced.text);
  assert.match(forced.text, /data-send-now-done/);
  const runsAfter = await ws.listReportRuns({ scheduleId: 'rs_m2_ui', limit: 20 });
  assert.equal(runsAfter.length, runsBefore.length + 1);
  assert.equal(runsAfter[0].force, true);
});

test('disabled schedule disables Send now and returns an error state', async () => {
  await saveSchedule(false);
  const page = await req('GET', '/w/wl/settings/reports', { cookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /data-send-now disabled/);
  assert.match(page.text, /Enable the schedule and save before sending now\./);
  const csrf = csrfFrom(page.text);
  const res = await req('POST', '/w/wl/settings/reports/send-now', {
    cookie, form: { _csrf: csrf, confirm: '1' },
  });
  assert.equal(res.status, 409, res.text);
  assert.match(res.text, /data-send-now-error/);
  assert.match(res.text, /Enable the report schedule before sending/);
});

test('skipped_no_goals runs are labelled in settings history', async () => {
  const { run } = await ws.createReportRunIfAbsent({
    id: 'rr_skipped_ui', schedule_id: 'rs_m2_ui',
    period_start: '2026-12-20T00:00:00.000Z', period_end: '2026-12-21T00:00:00.000Z',
    cadence: 'daily', timezone: 'UTC', goal_scope: { mode: 'selected', goal_ids: [] },
    channels: { mail: { enabled: true, to: ['alice@example.com'] }, chat: { enabled: false, target: null } },
    status: 'skipped_no_goals', pack_json: { version: 1 }, created_at: now,
  });
  assert.equal(run.status, 'skipped_no_goals');
  const page = await req('GET', '/w/wl/settings/reports', { cookie });
  assert.match(page.text, /Skipped — no goals in scope/);
  assert.match(page.text, /data-run-id="rr_skipped_ui"/);
});
