// Lead sink (tsk_f57f03e860b1 / tsk_41bc0deddcd6): one endpoint for the BoxWith
// contact form and the hire.tenon.page form. Shared-secret header, flat JSON
// payload, one Tenon task per lead, no PII in the response or logs.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-leads-sink-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://tenon.test';
process.env.TENON_LEADS_SECRET = 'test-leads-secret-0123456789abcdef';
process.env.TENON_LEADS_WORKSPACE = 'main';
process.env.TENON_LEADS_AGENT = 'jess';

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const SECRET = process.env.TENON_LEADS_SECRET;

async function postLead(body, { secret = SECRET, contentType = 'application/json' } = {}) {
  const headers = { 'content-type': contentType };
  if (secret !== null) headers['x-leads-secret'] = secret;
  const res = await fetch(`${base}/api/leads`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text, headers: res.headers };
}

const now = '2027-01-01T00:00:00.000Z';
await store.createWorkspace({
  id: 'ws_main', name: 'Main', slug: 'main', ownerEmail: 'owner@example.com', createdBy: 'cli', now,
});
const ws = store.forWorkspace('ws_main');

const hireLead = {
  source: 'hire',
  name: 'Dana Ops',
  email: 'dana@acme.example',
  company: 'Acme Corp',
  role: 'VP Ops',
  work: 'Run our weekly customer digest and answer the queue.',
  roles: ['Developer', 'QA'],
  timeline: '2-4 weeks',
  budget: '$5k-$10k/mo',
  notes: 'Prefers email.',
  submitted_at: '2027-01-01T00:10:00.000Z',
};

test('lead sink rejects a missing or wrong shared secret', async () => {
  const missing = await postLead({ ...hireLead }, { secret: null });
  assert.equal(missing.status, 401, missing.text);
  assert.equal(missing.json.code, 'unauthorized');
  const wrong = await postLead({ ...hireLead }, { secret: 'nope' });
  assert.equal(wrong.status, 401, wrong.text);
  const tasks = await ws.listTasks({});
  assert.equal(tasks.length, 0, 'no lead stored without the secret');
});

test('hire lead creates one Tenon task in main with the spec title, project and answers', async () => {
  const res = await postLead(hireLead);
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.ok, true);
  assert.match(res.json.id, /^tsk_/);
  assert.equal(res.text.includes('dana@acme.example'), false, 'response echoes no PII');

  const row = await ws.getTaskRow(res.json.id);
  assert.ok(row);
  assert.equal(row.title, 'Hire lead: Acme Corp — Developer, QA');
  assert.equal(row.project, 'hire');
  assert.equal(row.owner_agent, 'jess');
  assert.equal(row.state, 'scheduled');
  assert.match(row.outcome, /^Tag: hire-lead/);
  assert.match(row.outcome, /work: Run our weekly customer digest and answer the queue\./);
  assert.match(row.outcome, /roles: Developer, QA/);
  assert.match(row.outcome, /timeline: 2-4 weeks/);
  assert.match(row.outcome, /budget: \$5k-\$10k\/mo/);
  assert.match(row.outcome, /submitted_at: 2027-01-01T00:10:00\.000Z/);
});

test('BoxWith contact lead keeps its flat shape and creates its own task', async () => {
  const res = await postLead({
    source: 'boxwith-contact',
    email: 'ops@acme.example',
    team_size: '1-9 engineers',
    blocker: 'We want a local model that never leaves the office.',
    createdAt: '2027-01-01T00:12:00.000Z',
  });
  assert.equal(res.status, 201, res.text);
  const row = await ws.getTaskRow(res.json.id);
  assert.equal(row.title, 'BoxWith lead: ops@acme.example — 1-9 engineers');
  assert.equal(row.project, 'boxwith');
  assert.equal(row.owner_agent, 'jess');
  assert.match(row.outcome, /^Tag: boxwith-lead/);
  assert.match(row.outcome, /blocker: We want a local model that never leaves the office\./);
});

test('lead validation: source, key names, value types, email and empty body', async () => {
  const cases = [
    [{ email: 'a@b.co' }, 'source'],
    [{ source: 'Hire!', email: 'a@b.co' }, 'source'],
    [{ source: 'hire', 'bad key': 'x' }, 'bad key'],
    [{ source: 'hire', work: { nested: true } }, 'work'],
    [{ source: 'hire', roles: [1, 2] }, 'roles'],
    [{ source: 'hire', email: 'not-an-email' }, 'email'],
    [{ source: 'hire' }, 'fields'],
  ];
  for (const [body, field] of cases) {
    const res = await postLead(body);
    assert.equal(res.status, 400, `${JSON.stringify(body)} -> ${res.text}`);
    assert.equal(res.json.code, 'invalid_lead');
    assert.equal(res.json.details.field, field);
  }
  const wrongType = await postLead({ ...hireLead }, { contentType: 'text/plain' });
  assert.equal(wrongType.status, 415, wrongType.text);
  const get = await fetch(`${base}/api/leads`);
  assert.equal(get.status, 405);
});

test('lead payload over 16 KB is rejected 413 and nothing is stored', async () => {
  const before = (await ws.listTasks({})).length;
  const big = { source: 'hire', email: 'big@acme.example' };
  for (let i = 0; i < 5; i += 1) big[`notes_${i}`] = 'x'.repeat(4000);
  const res = await postLead(big);
  assert.equal(res.status, 413, res.text);
  assert.equal(res.json.code, 'payload_too_large');
  const afterCount = (await ws.listTasks({})).length;
  assert.equal(afterCount, before);
});

test('lead sink is rate limited per IP (30 per minute)', async () => {
  // Drain the limiter with minimal valid leads; once the budget is spent it is 429.
  let limited = null;
  for (let i = 0; i < 60; i += 1) {
    const res = await postLead({ source: 'hire', email: `rl${i}@acme.example`, company: `RL ${i}`, roles: ['QA'], work: 'x' });
    if (res.status === 429) { limited = res; break; }
    assert.equal(res.status, 201, res.text);
  }
  assert.ok(limited, 'expected a 429 after the per-IP budget');
  assert.equal(limited.json.code, 'rate_limited');
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
});
