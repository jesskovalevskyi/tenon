// Standing goals M1 QA follow-up (D1–D3): backdated checked_at cache, kind-only PATCH no-op,
// standing state done rejected.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-standing-goals-followups-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';

const { server, db } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try {
    db.close();
  } catch {
    // ignore
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

let seq = 0;
function uniq(prefix) {
  seq += 1;
  return `${prefix}-${seq}-${Date.now()}`;
}

async function api(method, pathname, body) {
  const headers = {};
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, {
    method,
    headers,
    body: payload,
    redirect: 'manual',
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, headers: res.headers, json, text };
}

async function makeStanding(extra = {}) {
  const r = await api('POST', '/api/goals', {
    title: uniq('Standing followup'),
    outcome: 'Invariant stays true',
    kind: 'standing',
    condition: 'The deployed build is never more than one month behind the latest release.',
    cadence_days: 7,
    ...extra,
  });
  assert.equal(r.status, 201, r.text);
  return r.json.goal;
}

test('D1: a backdated check does not replace the cached last_* result of a newer check', async () => {
  const goal = await makeStanding();
  const nowIso = new Date().toISOString();
  const oldIso = new Date(Date.now() - 9 * 24 * 60 * 60 * 1000).toISOString();

  const newer = await api('POST', `/api/goals/${goal.id}/check`, {
    result: 'ok', note: 'newer check', evidence: ['release 2026-12-30'], checked_at: nowIso,
  });
  assert.equal(newer.status, 201, newer.text);

  const backdated = await api('POST', `/api/goals/${goal.id}/check`, {
    result: 'broken', note: 'old check', evidence: ['release 2026-11-01'], checked_at: oldIso,
  });
  assert.equal(backdated.status, 201, backdated.text);

  const detail = await api('GET', `/api/goals/${goal.id}`);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json.goal.last_result, 'ok');
  assert.equal(detail.json.goal.last_check_note, 'newer check');
  assert.equal(detail.json.goal.last_checked_at, nowIso);
});

test('D2: a PATCH that only sends the unchanged kind is a 200 no-op', async () => {
  const goal = await makeStanding();
  const r = await api('PATCH', `/api/goals/${goal.id}`, { kind: 'standing' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.goal.id, goal.id);
  assert.equal(r.json.goal.kind, 'standing');
});

test('D3: standing goals reject state done on create and PATCH', async () => {
  const create = await api('POST', '/api/goals', {
    title: uniq('Standing done'),
    outcome: 'Invariant stays true',
    kind: 'standing',
    condition: 'The property holds.',
    cadence_days: 7,
    state: 'done',
  });
  assert.equal(create.status, 400, create.text);
  assert.equal(create.json.code, 'standing_done_forbidden');

  const goal = await makeStanding();
  const patch = await api('PATCH', `/api/goals/${goal.id}`, { state: 'done' });
  assert.equal(patch.status, 400, patch.text);
  assert.equal(patch.json.code, 'standing_done_forbidden');
});
