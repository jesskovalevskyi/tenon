import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { signWorkforceServiceToken } from '../lib/workforce-sso.mjs';
import { verifyWebhookSignature } from '../lib/workforce-webhooks.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-m1-'));
const SERVICE_TOKEN_KEY = 'test-workforce-m1-service-token-key-0123456789';
const WEBHOOK_SECRET = 'test-workforce-webhook-master-secret-0123456789';

process.env.WORKFORCE_DB = path.join(tmpDir, 'workforce.sqlite');
process.env.TASKS_DB = process.env.WORKFORCE_DB;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.WORKFORCE_AUTH = 'google';
process.env.WORKFORCE_STORE = 'sqlite';
process.env.WORKFORCE_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.WORKFORCE_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.WORKFORCE_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.WORKFORCE_PUBLIC_URL = 'http://crew.test';
process.env.WORKFORCE_SERVICE_TOKEN_KEY = SERVICE_TOKEN_KEY;
process.env.WORKFORCE_WEBHOOK_SECRET = WEBHOOK_SECRET;
process.env.WORKFORCE_DEV_INSECURE = '1';
process.env.WORKFORCE_WEBHOOK_INTERVAL_MS = '50';
process.env.WORKFORCE_WEBHOOK_BACKOFF_MS = '50';
process.env.WORKFORCE_DRIFT_INTERVAL_MS = '3600000';
delete process.env.WORKFORCE_ALLOWED_EMAILS;
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.WORKFORCE_SURFACE;

const { server, store } = await import('../workforce/server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { await store.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, pathname, { cookie = null, headers = {}, body = undefined } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let payload = body;
  if (body !== undefined && typeof body !== 'string') {
    h['content-type'] = h['content-type'] ?? 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers: h, body: payload, redirect: 'manual' });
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

async function ssoLogin(role, { sub, email, workspaceId, workspaceSlug, workspaceName = 'M1 Crew' }) {
  const token = signWorkforceServiceToken({
    sub,
    email,
    name: `${role} user`,
    workspace_id: workspaceId,
    workspace_slug: workspaceSlug,
    workspace_name: workspaceName,
    role,
  }, SERVICE_TOKEN_KEY);
  const res = await req('GET', `/auth/sso?token=${encodeURIComponent(token)}`);
  assert.equal(res.status, 303, res.text);
  const cookie = cookieFrom(res, '__Host-wf_session');
  assert.ok(cookie, 'SSO must set a session cookie');
  const session = await req('GET', '/api/session', { cookie });
  assert.equal(session.status, 200, session.text);
  return { cookie, csrf: session.json.csrf_token, session: session.json, workspace: session.json.workspace };
}

const api = (who, method, pathname, body = undefined) => req(method, pathname, {
  cookie: who.cookie,
  headers: { 'x-csrf-token': who.csrf },
  body: body === undefined && !['GET', 'HEAD'].includes(method) ? {} : body,
});

await store.createWorkspace({ id: 'ws_m1', name: 'M1 Crew', slug: 'm1', createdBy: 'test' });
const wf = store.forWorkspace('ws_m1');
await wf.seedDefaultOrg({ reset: true });
await store.addMember('ws_m1', (await store.upsertUser({ googleSub: 'sub_owner', email: 'owner@example.com', name: 'Owner' })).id, 'owner');

const owner = await ssoLogin('owner', { sub: 'sub_owner', email: 'owner@example.com', workspaceId: 'ws_m1', workspaceSlug: 'm1' });
const admin = await ssoLogin('admin', { sub: 'sub_admin', email: 'admin@example.com', workspaceId: 'ws_m1', workspaceSlug: 'm1' });
const manager = await ssoLogin('manager', { sub: 'sub_manager', email: 'manager@example.com', workspaceId: 'ws_m1', workspaceSlug: 'm1' });
const viewer = await ssoLogin('viewer', { sub: 'sub_viewer', email: 'viewer@example.com', workspaceId: 'ws_m1', workspaceSlug: 'm1' });
const owner2 = await ssoLogin('owner', { sub: 'sub_owner2', email: 'owner2@example.com', workspaceId: 'ws_m1', workspaceSlug: 'm1' });
const owner3 = await ssoLogin('owner', { sub: 'sub_owner3', email: 'owner3@example.com', workspaceId: 'ws_m1', workspaceSlug: 'm1' });

// Create one sync key and one read key for REST sync tests.
const syncKeyRes = await api(owner, 'POST', '/api/keys', { label: 'sync', scopes: ['workforce:sync'] });
assert.equal(syncKeyRes.status, 201, syncKeyRes.text);
const SYNC_KEY = syncKeyRes.json.key;
const readKeyRes = await api(owner, 'POST', '/api/keys', { label: 'read', scopes: ['workforce:read'] });
assert.equal(readKeyRes.status, 201, readKeyRes.text);
const READ_KEY = readKeyRes.json.key;

async function createDraft(name, handle, who = owner) {
  const res = await api(who, 'POST', '/api/employees', {
    display_name: name,
    title: 'Test Agent',
    team_id: 'team_delivery',
    reports_to_employee_id: 'emp_mira',
    agent_handle: handle,
  });
  assert.equal(res.status, 201, res.text);
  return res.json.employee;
}

test('lifecycle: hire -> active -> pause/resume -> terminate -> terminated -> archived, 409 on illegal transitions', async () => {
  const draft = await createDraft('Lifecycle Agent', 'lifecycle-agent');

  // Illegal: pause a draft.
  const badPause = await api(owner, 'POST', `/api/employees/${draft.id}/pause`);
  assert.equal(badPause.status, 409, badPause.text);
  assert.equal(badPause.json.code, 'illegal_transition');

  // Illegal: archive a draft (only terminated -> archived).
  const badArchiveDraft = await api(owner, 'POST', `/api/employees/${draft.id}/archive`);
  assert.equal(badArchiveDraft.status, 409, badArchiveDraft.text);
  assert.equal(badArchiveDraft.json.code, 'illegal_transition');

  // Hire: draft -> onboarding, event + audit + sync_change.
  const hired = await api(owner, 'POST', `/api/employees/${draft.id}/hire`);
  assert.equal(hired.status, 200, hired.text);
  assert.equal(hired.json.employee.state, 'onboarding');
  assert.equal(hired.json.employee.desired_state, 'onboarding');
  assert.equal(hired.json.event.type, 'employee.hire_requested');
  const eventsAfterHire = await wf.listEmployeeEvents({ employee_id: draft.id });
  assert.ok(eventsAfterHire.some((e) => e.type === 'employee.hire_requested'));
  const auditHire = (await store.listAuditEvents('ws_m1', { limit: 500 })).find((a) => a.action === 'employee.hire' && a.target === draft.id);
  assert.ok(auditHire, 'hire must write an audit row');

  // Illegal: hire again.
  const badHire = await api(owner, 'POST', `/api/employees/${draft.id}/hire`);
  assert.equal(badHire.status, 409, badHire.text);
  assert.equal(badHire.json.code, 'illegal_transition');

  // Report active -> activates.
  const activate = await req('POST', '/api/sync/report', {
    headers: { authorization: `Bearer ${SYNC_KEY}` },
    body: {
      report_id: 'rep_activate_1',
      employees: [{ agent_handle: 'lifecycle-agent', reported_state: 'active', last_heartbeat_at: new Date().toISOString(), key_count: 1, keys_revoked: 0 }],
    },
  });
  assert.equal(activate.status, 200, activate.text);
  assert.equal(activate.json.applied[0].state, 'active');
  const activeEmp = await wf.getEmployee(draft.id);
  assert.equal(activeEmp.state, 'active');
  assert.equal(activeEmp.desired_state, 'active');
  assert.ok(activeEmp.activated_at);
  assert.ok((await wf.listEmployeeEvents({ employee_id: draft.id })).some((e) => e.type === 'employee.activated'));

  // Pause / resume.
  const paused = await api(owner, 'POST', `/api/employees/${draft.id}/pause`);
  assert.equal(paused.status, 200, paused.text);
  assert.equal(paused.json.employee.state, 'paused');
  const badPause2 = await api(owner, 'POST', `/api/employees/${draft.id}/pause`);
  assert.equal(badPause2.status, 409, badPause2.text);
  const resumed = await api(owner, 'POST', `/api/employees/${draft.id}/resume`);
  assert.equal(resumed.status, 200, resumed.text);
  assert.equal(resumed.json.employee.state, 'active');

  // Manager cannot terminate (owner/admin only).
  const managerTerminate = await api(manager, 'POST', `/api/employees/${draft.id}/terminate`, { reason: 'no' });
  assert.equal(managerTerminate.status, 403, managerTerminate.text);

  // Terminate -> terminating, no terminated_at yet.
  const term = await api(owner, 'POST', `/api/employees/${draft.id}/terminate`, {
    reason: 'contract ended', task_disposition: 'team_queue',
  });
  assert.equal(term.status, 200, term.text);
  assert.equal(term.json.employee.state, 'terminating');
  assert.equal(term.json.employee.desired_state, 'terminated');
  assert.equal(term.json.employee.terminated_at, null);
  assert.equal(term.json.event.type, 'employee.termination_requested');

  // Incomplete checklist: stays terminating, rejected.
  const incomplete = await req('POST', '/api/sync/report', {
    headers: { authorization: `Bearer ${SYNC_KEY}` },
    body: {
      report_id: 'rep_term_incomplete',
      employees: [{
        agent_handle: 'lifecycle-agent',
        reported_state: 'terminated',
        key_count: 2,
        keys_revoked: 2,
        offboard_checklist: { task_assignment_blocked: true, heartbeat_stopped: true, keys_revoked: true },
      }],
    },
  });
  assert.equal(incomplete.status, 200, incomplete.text);
  const rej = incomplete.json.rejected.find((r) => r.reason === 'termination_not_confirmed');
  assert.ok(rej, 'incomplete checklist must be rejected');
  assert.ok(rej.missing.includes('tasks_reassigned'));
  const stillTerminating = await wf.getEmployee(draft.id);
  assert.equal(stillTerminating.state, 'terminating');
  assert.equal(stillTerminating.sync_state, 'drift');

  // Complete checklist + zero live keys -> terminated, terminated_at = confirmation time.
  const fullChecklist = {
    task_assignment_blocked: true,
    heartbeat_stopped: true,
    keys_revoked: true,
    tasks_reassigned: { done: true, at: new Date().toISOString() },
    context_access_revoked: true,
    agent_stopped: true,
  };
  const confirmed = await req('POST', '/api/sync/report', {
    headers: { authorization: `Bearer ${SYNC_KEY}` },
    body: {
      report_id: 'rep_term_confirmed',
      employees: [{
        agent_handle: 'lifecycle-agent',
        reported_state: 'terminated',
        key_count: 2,
        keys_revoked: 2,
        offboard_checklist: fullChecklist,
      }],
    },
  });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.json.applied[0].state, 'terminated');
  const terminated = await wf.getEmployee(draft.id);
  assert.equal(terminated.state, 'terminated');
  assert.ok(terminated.terminated_at);
  assert.equal(terminated.termination_reason, 'contract ended');
  assert.ok((await wf.listEmployeeEvents({ employee_id: draft.id })).some((e) => e.type === 'employee.terminated'));

  // Live keys remaining blocks termination even with a complete checklist.
  const draft2 = await createDraft('Live Keys Agent', 'live-keys-agent');
  await api(owner, 'POST', `/api/employees/${draft2.id}/hire`);
  const term2 = await api(owner, 'POST', `/api/employees/${draft2.id}/terminate`, { reason: 'x' });
  assert.equal(term2.status, 200, term2.text);
  const live = await req('POST', '/api/sync/report', {
    headers: { authorization: `Bearer ${SYNC_KEY}` },
    body: {
      report_id: 'rep_term_live_keys',
      employees: [{
        agent_handle: 'live-keys-agent',
        reported_state: 'terminated',
        key_count: 3,
        keys_revoked: 1,
        offboard_checklist: fullChecklist,
      }],
    },
  });
  assert.equal(live.status, 200, live.text);
  const liveRej = live.json.rejected.find((r) => r.reason === 'termination_not_confirmed');
  assert.ok(liveRej);
  assert.equal(liveRej.live_keys, 2);
  assert.equal((await wf.getEmployee(draft2.id)).state, 'terminating');

  // Reinstate within 30 days -> onboarding; archive path.
  const reinstated = await api(owner, 'POST', `/api/employees/${draft.id}/reinstate`);
  assert.equal(reinstated.status, 200, reinstated.text);
  assert.equal(reinstated.json.employee.state, 'onboarding');
  assert.equal(reinstated.json.employee.terminated_at, null);
  assert.ok((await wf.listEmployeeEvents({ employee_id: draft.id })).some((e) => e.type === 'employee.reinstated'));

  // Archive requires terminated.
  const badArchive = await api(owner, 'POST', `/api/employees/${draft.id}/archive`);
  assert.equal(badArchive.status, 409, badArchive.text);

  // Terminate again and confirm, then archive.
  await api(owner, 'POST', `/api/employees/${draft.id}/terminate`, { reason: 'again' });
  const confirmAgain = await req('POST', '/api/sync/report', {
    headers: { authorization: `Bearer ${SYNC_KEY}` },
    body: {
      report_id: 'rep_term_confirmed_2',
      employees: [{ agent_handle: 'lifecycle-agent', reported_state: 'terminated', key_count: 0, keys_revoked: 0, offboard_checklist: fullChecklist }],
    },
  });
  assert.equal(confirmAgain.json.applied[0].state, 'terminated');
  const archived = await api(owner, 'POST', `/api/employees/${draft.id}/archive`);
  assert.equal(archived.status, 200, archived.text);
  assert.equal(archived.json.employee.state, 'archived');
  const resumeArchived = await api(owner, 'POST', `/api/employees/${draft.id}/resume`);
  assert.equal(resumeArchived.status, 409, resumeArchived.text);

  // Viewer cannot hire.
  const draft3 = await createDraft('Viewer Target', 'viewer-target');
  const viewerHire = await api(viewer, 'POST', `/api/employees/${draft3.id}/hire`);
  assert.equal(viewerHire.status, 403, viewerHire.text);
});

test('drift detection and stale after 15 minutes', async () => {
  const draft = await createDraft('Drift Agent', 'drift-agent');
  await api(owner, 'POST', `/api/employees/${draft.id}/hire`);

  // Report a mismatched state while onboarding -> drift + event.
  const mismatch = await req('POST', '/api/sync/report', {
    headers: { authorization: `Bearer ${SYNC_KEY}` },
    body: {
      report_id: 'rep_drift_1',
      employees: [{ agent_handle: 'drift-agent', reported_state: 'paused' }],
    },
  });
  assert.equal(mismatch.status, 200, mismatch.text);
  assert.equal(mismatch.json.applied[0].sync_state, 'drift');
  const drifted = await wf.getEmployee(draft.id);
  assert.equal(drifted.sync_state, 'drift');
  assert.ok((await wf.listEmployeeEvents({ employee_id: draft.id })).some((e) => e.type === 'employee.drift_detected'));

  // Force last report time 20 minutes ago -> stale true and drift raised.
  const old = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  await wf.setSyncMeta({ last_synced_at: old, updated_at: old });
  const status = await req('GET', '/api/sync/status', { headers: { authorization: `Bearer ${READ_KEY}` } });
  assert.equal(status.status, 200, status.text);
  assert.equal(status.json.stale, true);
  assert.ok(status.json.drift.some((d) => d.type === 'sync_stale'));
  assert.equal(status.json.stale_after_minutes, 15);
  assert.equal(status.json.pull_interval_seconds, 300);

  // Unconfirmed termination older than 15 minutes is flagged overdue.
  const draft2 = await createDraft('Overdue Term Agent', 'overdue-term-agent');
  await api(owner, 'POST', `/api/employees/${draft2.id}/hire`);
  await api(owner, 'POST', `/api/employees/${draft2.id}/terminate`, { reason: 'overdue' });
  const row = await wf.getEmployee(draft2.id);
  const oldRuntime = { ...row.runtime, termination_requested_at: old };
  store.db.prepare('UPDATE employee SET runtime = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
    .run(JSON.stringify(oldRuntime), old, 'ws_m1', draft2.id);
  const status2 = await req('GET', '/api/sync/status', { headers: { authorization: `Bearer ${READ_KEY}` } });
  assert.equal(status2.status, 200, status2.text);
  const overdue = status2.json.unconfirmed_terminations.find((u) => u.employee_id === draft2.id);
  assert.ok(overdue, 'unconfirmed termination must be listed');
  assert.equal(overdue.overdue, true);
  assert.ok(overdue.minutes_since >= 19);
  // A read-only status request must not mutate state or run drift.
  const beforeScan = await wf.getEmployee(draft2.id);
  assert.notEqual(beforeScan.sync_state, 'drift', 'GET status must not run the drift scan');
  await wf.runDriftScan();
  const afterScan = await wf.getEmployee(draft2.id);
  assert.equal(afterScan.sync_state, 'drift');
});

test('REST sync: snapshot/change feed, idempotent report, acks, structure rejection, discovered agents, usage', async () => {
  // Snapshot with no since.
  const snap = await req('GET', '/api/sync/org', { headers: { authorization: `Bearer ${READ_KEY}` } });
  assert.equal(snap.status, 200, snap.text);
  assert.ok(snap.json.cursor);
  assert.ok(Array.isArray(snap.json.employees));
  assert.ok(Array.isArray(snap.json.contracts));
  assert.deepEqual(snap.json.changes, []);
  assert.equal(snap.json.next_cursor, snap.json.cursor);

  // Create a change then page it with since cursor.
  const draft = await createDraft('Sync Agent', 'sync-agent');
  const feed = await req('GET', `/api/sync/org?since=${encodeURIComponent(snap.json.cursor)}&limit=1`, {
    headers: { authorization: `Bearer ${READ_KEY}` },
  });
  assert.equal(feed.status, 200, feed.text);
  assert.equal(feed.json.changes.length, 1);
  const changeId = feed.json.changes[0].change_id;

  // Report idempotency by report_id and change_id.
  const reportBody = {
    report_id: 'rep_idem_1',
    ack_change_ids: [changeId],
    employees: [{ agent_handle: 'sync-agent', reported_state: 'draft' }],
    reported_at: new Date().toISOString(),
  };
  const first = await req('POST', '/api/sync/report', {
    headers: { authorization: `Bearer ${SYNC_KEY}` }, body: reportBody,
  });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.idempotent, undefined);
  assert.ok(first.json.applied.some((a) => a.change_id === changeId && a.acked));
  const second = await req('POST', '/api/sync/report', {
    headers: { authorization: `Bearer ${SYNC_KEY}` }, body: reportBody,
  });
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.idempotent, true);
  assert.deepEqual(second.json.applied, first.json.applied);
  const changes = await wf.listSyncChanges({ limit: 1000 });
  const acked = changes.find((c) => c.id === changeId);
  assert.ok(acked.acked_at);
  assert.equal(acked.acked_by, 'rep_idem_1');

  // Same change_id acked again in a different report does not re-ack.
  const ackAgain = await req('POST', '/api/sync/report', {
    headers: { authorization: `Bearer ${SYNC_KEY}` },
    body: { report_id: 'rep_idem_2', ack_change_ids: [changeId] },
  });
  assert.equal(ackAgain.status, 200, ackAgain.text);
  assert.ok(ackAgain.json.applied.some((a) => a.change_id === changeId && a.already_acked === true));
  const ackedAgain = (await wf.listSyncChanges({ limit: 1000 })).find((c) => c.id === changeId);
  assert.equal(ackedAgain.acked_at, acked.acked_at);

  // Structure fields are rejected, not ignored (D6).
  const rejected = await req('POST', '/api/sync/report', {
    headers: { authorization: `Bearer ${SYNC_KEY}` },
    body: {
      report_id: 'rep_structure',
      employees: [{ employee_id: draft.id, reported_state: 'draft', display_name: 'Hacked', team_id: 'team_research' }],
    },
  });
  assert.equal(rejected.status, 200, rejected.text);
  const rej = rejected.json.rejected.find((r) => r.reason === 'structure_field_not_allowed');
  assert.ok(rej);
  assert.deepEqual(rej.fields.sort(), ['display_name', 'team_id']);
  assert.equal((await wf.getEmployee(draft.id)).display_name, 'Sync Agent');

  // Discovered agents land as draft with source reported.
  const discovered = await req('POST', '/api/sync/report', {
    headers: { authorization: `Bearer ${SYNC_KEY}` },
    body: {
      report_id: 'rep_discovered',
      discovered_agents: [{
        display_name: 'Rogue Agent', agent_handle: 'rogue-agent', program: 'openclaw',
        model: 'default', tools: ['web_search'], source: 'reported',
      }],
    },
  });
  assert.equal(discovered.status, 200, discovered.text);
  assert.ok(discovered.json.applied.some((a) => a.agent_handle === 'rogue-agent' && a.created === true));
  const rogue = (await wf.listEmployees()).find((e) => e.agent_handle === 'rogue-agent');
  assert.ok(rogue);
  assert.equal(rogue.state, 'draft');
  assert.equal(rogue.source, 'reported');
  assert.equal(rogue.team_id, null);

  // Read-only key cannot report; unknown change is rejected.
  const readOnly = await req('POST', '/api/sync/report', {
    headers: { authorization: `Bearer ${READ_KEY}` }, body: { report_id: 'rep_ro' },
  });
  assert.equal(readOnly.status, 403, readOnly.text);
  assert.equal(readOnly.json.error, 'insufficient_scope');

  const unknownAck = await req('POST', '/api/sync/report', {
    headers: { authorization: `Bearer ${SYNC_KEY}` },
    body: { report_id: 'rep_unknown_ack', ack_change_ids: ['chg_missing'] },
  });
  assert.equal(unknownAck.status, 200, unknownAck.text);
  assert.ok(unknownAck.json.rejected.some((r) => r.ref === 'chg_missing' && r.reason === 'change_not_found'));

  // Usage report is idempotent per employee and period.
  const period = { period_start: '2026-12-01T00:00:00.000Z', period_end: '2026-12-08T00:00:00.000Z', cost_usd: 12.5, tokens: { input: 1000, output: 500 }, source: 'openclaw', note: 'week 1' };
  const usage1 = await api(owner, 'POST', `/api/employees/${draft.id}/usage`, period);
  assert.equal(usage1.status, 200, usage1.text);
  assert.equal(usage1.json.recorded, true);
  assert.ok(usage1.json.period_id);
  const usage2 = await api(owner, 'POST', `/api/employees/${draft.id}/usage`, period);
  assert.equal(usage2.status, 200, usage2.text);
  assert.equal(usage2.json.period_id, usage1.json.period_id);
  assert.equal(usage2.json.updated, true);
  const empAfterUsage = await wf.getEmployee(draft.id);
  assert.equal(empAfterUsage.budget_used_usd, 12.5);
  // MCP report_usage is covered by the keyed MCP surface; REST alias is the same function.
});

test('webhooks: HMAC-signed delivery, event filter, retry and delete', async () => {
  const received = [];
  let failNext = 1;
  const receiver = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (c) => chunks.push(c));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      received.push({
        headers: request.headers,
        raw,
        json: (() => { try { return JSON.parse(raw); } catch { return null; } })(),
      });
      if (failNext > 0) {
        failNext -= 1;
        response.writeHead(500);
        response.end('fail');
      } else {
        response.writeHead(204);
        response.end();
      }
    });
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const port = receiver.address().port;

  const created = await api(owner2, 'POST', '/api/webhooks', {
    url: `http://127.0.0.1:${port}/hook`,
    events: ['employee.hire_requested'],
    description: 'test receiver',
  });
  assert.equal(created.status, 201, created.text);
  assert.ok(created.json.signing_secret);
  const hookId = created.json.webhook.id;

  // Viewer cannot create webhooks.
  const denied = await api(viewer, 'POST', '/api/webhooks', { url: `http://127.0.0.1:${port}/hook` });
  assert.equal(denied.status, 403, denied.text);

  const draft = await createDraft('Webhook Agent', 'webhook-agent', owner2);
  const hired = await api(owner2, 'POST', `/api/employees/${draft.id}/hire`);
  assert.equal(hired.status, 200, hired.text);

  // Wait for the first failed attempt + retry to succeed.
  const deadline = Date.now() + 5000;
  while (received.length < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(received.length >= 2, `expected a retry delivery, got ${received.length}`);
  const delivery = received[received.length - 1];
  assert.equal(delivery.headers['x-tenon-event'], 'employee.hire_requested');
  assert.ok(delivery.headers['x-tenon-delivery']);
  assert.equal(delivery.json.event_type, 'employee.hire_requested');
  assert.equal(delivery.json.workspace_id, 'ws_m1');
  assert.ok(delivery.json.event_id);
  assert.equal(delivery.json.data.employee.id, draft.id);
  const valid = verifyWebhookSignature({
    secret: created.json.signing_secret,
    header: delivery.headers['x-tenon-signature'],
    body: delivery.raw,
  });
  assert.equal(valid, true, 'signature must verify with the shown secret');

  // Event filter: a pause should not be delivered to a hire-only webhook.
  const beforePause = received.length;
  await api(owner2, 'POST', `/api/employees/${draft.id}/hire`).catch(() => {});
  // Employee is onboarding; activate then pause to produce employee.paused.
  await req('POST', '/api/sync/report', {
    headers: { authorization: `Bearer ${SYNC_KEY}` },
    body: { report_id: 'rep_wh_activate', employees: [{ agent_handle: 'webhook-agent', reported_state: 'active' }] },
  });
  await api(owner2, 'POST', `/api/employees/${draft.id}/pause`);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(received.length, beforePause, 'filtered event must not be delivered');

  const list = await api(owner2, 'GET', '/api/webhooks');
  assert.equal(list.status, 200, list.text);
  assert.ok(list.json.webhooks.some((w) => w.id === hookId));
  const detail = await api(owner2, 'GET', `/api/webhooks/${hookId}`);
  assert.equal(detail.status, 200, detail.text);
  assert.ok(detail.json.deliveries.some((d) => d.status === 'delivered'));

  const del = await api(owner2, 'DELETE', `/api/webhooks/${hookId}`);
  assert.equal(del.status, 200, del.text);
  assert.equal(del.json.deleted, true);

  receiver.closeAllConnections?.();
  await new Promise((resolve) => receiver.close(resolve));
});

test('task link by agent_handle: GET /api/employees/:id/work', async () => {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL, outcome TEXT,
      state TEXT NOT NULL DEFAULT 'scheduled', project TEXT, owner_agent TEXT,
      next_check_at TEXT, needs_by TEXT, completed_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS action_items (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, task_id TEXT NOT NULL, headline TEXT NOT NULL,
      question TEXT NOT NULL, kind TEXT, status TEXT NOT NULL DEFAULT 'open', needs_by TEXT,
      answer TEXT, answered_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
  `);
  const now = new Date().toISOString();
  store.db.prepare(`INSERT OR REPLACE INTO tasks (id, workspace_id, title, outcome, state, project, owner_agent, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run('tsk_link_1', 'ws_m1', 'Linked task', 'outcome', 'scheduled', 'proj', 'sync-agent', now, now);
  store.db.prepare(`INSERT OR REPLACE INTO action_items (id, workspace_id, task_id, headline, question, kind, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run('ai_link_1', 'ws_m1', 'tsk_link_1', 'Need a decision', 'Which?', 'decision', 'open', now, now);

  const emp = (await wf.listEmployees()).find((e) => e.agent_handle === 'sync-agent');
  assert.ok(emp);
  const work = await api(owner, 'GET', `/api/employees/${emp.id}/work`);
  assert.equal(work.status, 200, work.text);
  assert.equal(work.json.linked_by, 'agent_handle');
  assert.equal(work.json.linked, true);
  assert.equal(work.json.tasks.length, 1);
  assert.equal(work.json.tasks[0].id, 'tsk_link_1');
  assert.equal(work.json.action_items.length, 1);
  assert.equal(work.json.action_items[0].id, 'ai_link_1');
  assert.equal(work.json.counts.open_action_items, 1);
});

test('sync reported_at is informational: server receipt time drives last_synced_at and stale', async () => {
  const draft = await createDraft('Reported At Agent', 'reported-at-agent', owner2);
  const past = await req('POST', '/api/sync/report', {
    headers: { authorization: `Bearer ${SYNC_KEY}` },
    body: {
      report_id: 'rep_past_at',
      reported_at: '2020-01-01T00:00:00.000Z',
      employees: [{ agent_handle: 'reported-at-agent', reported_state: 'draft' }],
    },
  });
  assert.equal(past.status, 200, past.text);
  let status = await req('GET', '/api/sync/status', { headers: { authorization: `Bearer ${READ_KEY}` } });
  assert.equal(status.status, 200, status.text);
  assert.equal(status.json.stale, false, status.text);
  assert.ok(Date.parse(status.json.last_synced_at) > Date.now() - 60_000, status.text);
  assert.equal((await wf.getEmployee(draft.id)).runtime.reported_at, '2020-01-01T00:00:00.000Z');

  const future = await req('POST', '/api/sync/report', {
    headers: { authorization: `Bearer ${SYNC_KEY}` },
    body: {
      report_id: 'rep_future_at',
      reported_at: '2035-01-01T00:00:00.000Z',
      employees: [{ agent_handle: 'reported-at-agent', reported_state: 'active' }],
    },
  });
  assert.equal(future.status, 400, future.text);
  status = await req('GET', '/api/sync/status', { headers: { authorization: `Bearer ${READ_KEY}` } });
  assert.equal(status.status, 200, status.text);
  assert.equal(status.json.stale, false, status.text);
  assert.ok(!String(status.json.last_synced_at).startsWith('2035'), status.text);
  assert.equal((await wf.getEmployee(draft.id)).state, 'draft');
});

test('webhooks reject private/internal targets and never follow redirects', async () => {
  for (const url of [
    'https://10.0.0.1/hook',
    'https://192.168.1.5/hook',
    'http://169.254.169.254/latest/meta-data',
    'https://metadata.google.internal/hook',
    'https://service.local/hook',
  ]) {
    const res = await api(owner2, 'POST', '/api/webhooks', { url });
    assert.equal(res.status, 400, `${url}: ${res.text}`);
  }

  let hits = 0;
  const receiver = http.createServer((request, response) => {
    hits += 1;
    response.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' });
    response.end();
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const port = receiver.address().port;
  const created = await api(owner2, 'POST', '/api/webhooks', {
    url: `http://127.0.0.1:${port}/redirect`,
    events: ['employee.hire_requested'],
  });
  assert.equal(created.status, 201, created.text);
  const hookId = created.json.webhook.id;
  const draft = await createDraft('Redirect Agent', 'redirect-agent', owner2);
  const hired = await api(owner2, 'POST', `/api/employees/${draft.id}/hire`);
  assert.equal(hired.status, 200, hired.text);

  let detail = null;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    detail = await api(owner2, 'GET', `/api/webhooks/${hookId}`);
    if (detail.json.deliveries?.some((d) => d.status === 'failed')) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const delivery = detail.json.deliveries.find((d) => d.event_type === 'employee.hire_requested');
  assert.ok(delivery, JSON.stringify(detail.json));
  assert.equal(delivery.status, 'failed');
  assert.equal(delivery.last_status, 302);
  assert.match(delivery.last_error, /redirect_302/);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(hits, 1, 'redirect target must not be followed');

  await api(owner2, 'DELETE', `/api/webhooks/${hookId}`);
  receiver.closeAllConnections?.();
  await new Promise((resolve) => receiver.close(resolve));
});

test('webhook delivery recovers from a mid-response socket reset and does not wedge the worker', async () => {
  let resets = 0;
  const resetting = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      resets += 1;
      response.writeHead(200, { 'content-type': 'text/plain', 'content-length': '100' });
      response.write('partial');
      setTimeout(() => request.socket.destroy(), 20);
    });
  });
  resetting.listen(0, '127.0.0.1');
  await once(resetting, 'listening');
  const resetPort = resetting.address().port;

  const healthyHits = [];
  const healthy = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      healthyHits.push(request.headers['x-tenon-event']);
      response.writeHead(204);
      response.end();
    });
  });
  healthy.listen(0, '127.0.0.1');
  await once(healthy, 'listening');
  const healthyPort = healthy.address().port;

  const resetHook = await api(owner2, 'POST', '/api/webhooks', {
    url: `http://127.0.0.1:${resetPort}/reset`,
    events: ['employee.hire_requested'],
  });
  assert.equal(resetHook.status, 201, resetHook.text);
  const healthyHook = await api(owner2, 'POST', '/api/webhooks', {
    url: `http://127.0.0.1:${healthyPort}/ok`,
    events: ['employee.paused'],
  });
  assert.equal(healthyHook.status, 201, healthyHook.text);

  const draft = await createDraft('Reset Agent', 'reset-agent', owner2);
  const hired = await api(owner2, 'POST', `/api/employees/${draft.id}/hire`);
  assert.equal(hired.status, 200, hired.text);

  // The reset must fail the attempt promptly instead of hanging the worker.
  let resetDelivery = null;
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const detail = await api(owner2, 'GET', `/api/webhooks/${resetHook.json.webhook.id}`);
    resetDelivery = detail.json.deliveries?.find((d) => d.event_type === 'employee.hire_requested');
    if (resetDelivery && ['retry', 'failed'].includes(resetDelivery.status)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(resetDelivery, 'reset delivery should be recorded');
  assert.ok(resets >= 1, 'receiver should have been hit');
  assert.ok(['retry', 'failed'].includes(resetDelivery.status), JSON.stringify(resetDelivery));
  assert.ok(resetDelivery.attempts >= 1);
  assert.match(String(resetDelivery.last_error), /aborted|incomplete|hang up|ECONNRESET|reset/i);

  // Another webhook still delivers after the reset, so the worker is not wedged.
  const before = healthyHits.length;
  await req('POST', '/api/sync/report', {
    headers: { authorization: `Bearer ${SYNC_KEY}` },
    body: { report_id: 'rep_reset_activate', employees: [{ agent_handle: 'reset-agent', reported_state: 'active' }] },
  });
  const paused = await api(owner2, 'POST', `/api/employees/${draft.id}/pause`);
  assert.equal(paused.status, 200, paused.text);
  const healthyDeadline = Date.now() + 4000;
  while (healthyHits.length <= before && Date.now() < healthyDeadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(healthyHits.length > before, 'healthy webhook must still be delivered');

  await api(owner2, 'DELETE', `/api/webhooks/${resetHook.json.webhook.id}`);
  await api(owner2, 'DELETE', `/api/webhooks/${healthyHook.json.webhook.id}`);
  resetting.closeAllConnections?.();
  await new Promise((resolve) => resetting.close(resolve));
  healthy.closeAllConnections?.();
  await new Promise((resolve) => healthy.close(resolve));
});

test('webhook creation is capped per workspace', async () => {
  const ids = [];
  for (let i = 0; i < 10; i += 1) {
    const res = await api(owner3, 'POST', '/api/webhooks', { url: `https://example.com/hook/${i}` });
    assert.equal(res.status, 201, res.text);
    ids.push(res.json.webhook.id);
  }
  const eleventh = await api(owner3, 'POST', '/api/webhooks', { url: 'https://example.com/hook/10' });
  assert.equal(eleventh.status, 409, eleventh.text);
  assert.equal(eleventh.json.code, 'webhook_limit');
  for (const id of ids) await api(owner3, 'DELETE', `/api/webhooks/${id}`);
});

test('webhook selection is fair before the global limit: a large ws_a backlog cannot starve ws_b', async () => {
  await store.createWorkspace({ id: 'ws_starve', name: 'Starve', slug: 'starve', createdBy: 'test' });
  await store.createWorkspace({ id: 'ws_victim', name: 'Victim', slug: 'victim', createdBy: 'test' });
  const receiver = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => { response.writeHead(204); response.end(); });
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const port = receiver.address().port;
  const url = `http://127.0.0.1:${port}/fair`;
  await store.createWebhook({ id: 'wh_starve', workspaceId: 'ws_starve', url, events: ['*'] });
  await store.createWebhook({ id: 'wh_victim', workspaceId: 'ws_victim', url, events: ['*'] });

  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const later = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  for (let i = 0; i < 250; i += 1) {
    await store.createWebhookDelivery({
      id: `whd_starve_${i}`, workspaceId: 'ws_starve', webhookId: 'wh_starve',
      eventId: `evt_starve_${i}`, eventType: 'employee.hired',
      payload: { event_id: `evt_starve_${i}`, event_type: 'employee.hired', data: {} },
      nextAttemptAt: future, now: future,
    });
  }
  await store.createWebhookDelivery({
    id: 'whd_victim_0', workspaceId: 'ws_victim', webhookId: 'wh_victim',
    eventId: 'evt_victim_0', eventType: 'employee.hired',
    payload: { event_id: 'evt_victim_0', event_type: 'employee.hired', data: {} },
    nextAttemptAt: future, now: future,
  });

  // Fair selection: ws_a has 250 pending rows (> the 200-row fetch window),
  // but the window still contains ws_b's row and at most 10 from ws_a.
  const selected = await store.listDueWebhookDeliveries({ now: later, limit: 200, perWorkspaceLimit: 10 });
  assert.ok(selected.some((d) => d.workspace_id === 'ws_victim'), 'ws_b row must be in the due window');
  assert.ok(selected.filter((d) => d.workspace_id === 'ws_starve').length <= 10);
  assert.ok(selected.length >= 11 && selected.length <= 200);

  // Make the backlog due and verify ws_b is actually delivered by the worker.
  const dueNow = new Date().toISOString();
  store.db.prepare('UPDATE workforce_webhook_deliveries SET next_attempt_at = ? WHERE workspace_id = ?')
    .run(dueNow, 'ws_starve');
  store.db.prepare('UPDATE workforce_webhook_deliveries SET next_attempt_at = ? WHERE workspace_id = ?')
    .run(dueNow, 'ws_victim');
  const deadline = Date.now() + 5000;
  let victim = null;
  while (Date.now() < deadline) {
    const rows = await store.listWebhookDeliveries('ws_victim', { limit: 10 });
    victim = rows.find((d) => d.id === 'whd_victim_0');
    if (victim && victim.status === 'delivered') break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(victim?.status, 'delivered', 'ws_b must be delivered despite the ws_a backlog');

  // Drop the synthetic backlog so later tests do not wait on its retries.
  store.db.prepare('DELETE FROM workforce_webhook_deliveries WHERE workspace_id = ?').run('ws_starve');
  store.db.prepare('DELETE FROM workforce_webhook_deliveries WHERE workspace_id = ?').run('ws_victim');
  receiver.closeAllConnections?.();
  await new Promise((resolve) => receiver.close(resolve));
});

test('idempotent sync report replay does not re-emit webhook deliveries', async () => {
  const received = [];
  const receiver = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (c) => chunks.push(c));
    request.on('end', () => {
      received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      response.writeHead(204);
      response.end();
    });
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const port = receiver.address().port;
  const created = await api(owner2, 'POST', '/api/webhooks', {
    url: `http://127.0.0.1:${port}/replay`,
    events: ['employee.activated'],
  });
  assert.equal(created.status, 201, created.text);
  const hookId = created.json.webhook.id;

  const draft = await createDraft('Replay Agent', 'replay-agent', owner2);
  await api(owner2, 'POST', `/api/employees/${draft.id}/hire`);
  const body = {
    report_id: 'rep_wh_replay',
    employees: [{ agent_handle: 'replay-agent', reported_state: 'active' }],
  };
  const first = await req('POST', '/api/sync/report', {
    headers: { authorization: `Bearer ${SYNC_KEY}` }, body,
  });
  assert.equal(first.status, 200, first.text);
  const deadline = Date.now() + 5000;
  while (received.length < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.equal(received.length, 1);
  const firstEventId = received[0].event_id;

  const replay = await req('POST', '/api/sync/report', {
    headers: { authorization: `Bearer ${SYNC_KEY}` }, body,
  });
  assert.equal(replay.status, 200, replay.text);
  assert.equal(replay.json.idempotent, true);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(received.length, 1, 'replay must not emit a second delivery');
  assert.equal(received[0].event_id, firstEventId);

  await api(owner2, 'DELETE', `/api/webhooks/${hookId}`);
  receiver.closeAllConnections?.();
  await new Promise((resolve) => receiver.close(resolve));
});
