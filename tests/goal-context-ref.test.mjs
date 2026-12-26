import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-goal-context-ref-test-'));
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

async function makeGoal(extra = {}) {
  const r = await api('POST', '/api/goals', {
    title: uniq('Goal'),
    outcome: 'Test goal outcome',
    ...extra,
  });
  assert.equal(r.status, 201, r.text);
  return r.json.goal;
}

test('context_ref defaults to null and is stored/returned canonically', async () => {
  const plain = await makeGoal();
  assert.equal(plain.context_ref, null);

  const goal = await makeGoal({ context_ref: '  slava/tenon-onboarding  ' });
  assert.equal(goal.context_ref, 'slava/tenon-onboarding');

  const detail = await api('GET', `/api/goals/${goal.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.goal.context_ref, 'slava/tenon-onboarding');

  const list = await api('GET', '/api/goals');
  const listed = list.json.goals.find((g) => g.id === goal.id);
  assert.ok(listed);
  assert.equal(listed.context_ref, 'slava/tenon-onboarding');
});

test('context_ref accepts the /context/ form and pasted Context4 URLs', async () => {
  const threePart = await makeGoal({ context_ref: 'slava/context/tenon-onboarding' });
  assert.equal(threePart.context_ref, 'slava/tenon-onboarding');

  const url = await makeGoal({ context_ref: 'https://context4.ai/p/slava/tenon-onboarding' });
  assert.equal(url.context_ref, 'slava/tenon-onboarding');

  const bareUrl = await makeGoal({ context_ref: 'context4.ai/p/slava/tenon-onboarding?tab=text' });
  assert.equal(bareUrl.context_ref, 'slava/tenon-onboarding');

  const urlContext = await makeGoal({ context_ref: 'https://context4.ai/p/slava/context/tenon-onboarding/' });
  assert.equal(urlContext.context_ref, 'slava/tenon-onboarding');

  const newHost = await makeGoal({ context_ref: 'https://context4.tenon.page/p/slava/tenon-onboarding' });
  assert.equal(newHost.context_ref, 'slava/tenon-onboarding');

  const newHostBare = await makeGoal({ context_ref: 'context4.tenon.page/p/slava/context/tenon-onboarding?tab=text' });
  assert.equal(newHostBare.context_ref, 'slava/tenon-onboarding');
});

test('context_ref accepts the Context4 viewer URL and normalizes to <login>/<id>', async () => {
  const viewer = await makeGoal({
    context_ref: 'https://context4.ai/view-context?id=tenon-onboarding&owner=slava',
  });
  assert.equal(viewer.context_ref, 'slava/tenon-onboarding');

  const reversed = await makeGoal({
    context_ref: 'https://context4.ai/view-context?owner=slava&id=tenon-onboarding',
  });
  assert.equal(reversed.context_ref, 'slava/tenon-onboarding');

  const extra = await makeGoal({
    context_ref:
      'https://www.context4.ai/view-context/?tab=text&owner=slava&foo=bar&id=tenon-onboarding#top',
  });
  assert.equal(extra.context_ref, 'slava/tenon-onboarding');

  const bare = await makeGoal({
    context_ref: 'context4.ai/view-context?id=tenon-onboarding&owner=slava',
  });
  assert.equal(bare.context_ref, 'slava/tenon-onboarding');

  const newHost = await makeGoal({
    context_ref: 'https://context4.tenon.page/view-context?id=tenon-onboarding&owner=slava',
  });
  assert.equal(newHost.context_ref, 'slava/tenon-onboarding');

  const newHostWww = await makeGoal({
    context_ref: 'https://www.context4.tenon.page/view-context?owner=slava&id=tenon-onboarding',
  });
  assert.equal(newHostWww.context_ref, 'slava/tenon-onboarding');
});

test('context_ref shape validation rejects malformed values without writing', async () => {
  const beforeCount = (await api('GET', '/api/goals')).json.count;
  const badValues = [
    'slava',
    'slava/',
    '/slava',
    'slava/tenon-onboarding/extra',
    'slava/tenon onboarding',
    'slava/ten on',
    'https://example.com/p/slava/tenon-onboarding',
    'https://context4.ai/not-a-pack/slava/tenon-onboarding',
    'https://context4.ai/view-context?id=tenon-onboarding',
    'https://context4.ai/view-context?owner=slava',
    'https://context4.ai/view-context?owner=slava&id=',
    'https://context4.ai/view-context?owner=slava&id=tenon%20onboarding',
    'https://context4.ai/view-context/extra?owner=slava&id=tenon-onboarding',
    'https://context4.tenon.page/not-a-pack/slava/tenon-onboarding',
    'https://context4.tenon.page/view-context?id=tenon-onboarding',
    'https://context4.tenon.page/view-context?owner=slava',
    'x'.repeat(201),
    'slava/' + 'x'.repeat(195),
  ];
  for (const value of badValues) {
    const r = await api('POST', '/api/goals', {
      title: uniq('Bad ref'),
      outcome: 'Should not exist',
      context_ref: value,
    });
    assert.equal(r.status, 400, `${value}: ${r.text}`);
  }
  const nonString = await api('POST', '/api/goals', {
    title: uniq('Bad type'),
    outcome: 'Should not exist',
    context_ref: 123,
  });
  assert.equal(nonString.status, 400, nonString.text);
  assert.equal((await api('GET', '/api/goals')).json.count, beforeCount);

  // 200 characters total is accepted (login 1 + slash + 198).
  const exact = await makeGoal({ context_ref: `a/${'b'.repeat(198)}` });
  assert.equal(exact.context_ref.length, 200);
});

test('context_ref PATCH sets, leaves untouched, clears, and logs the field', async () => {
  const goal = await makeGoal({ context_ref: 'slava/initial' });

  const set = await api('PATCH', `/api/goals/${goal.id}`, {
    context_ref: 'https://context4.ai/p/slava/updated',
    actor: 'chief-of-staff',
  });
  assert.equal(set.status, 200, set.text);
  assert.equal(set.json.goal.context_ref, 'slava/updated');

  const untouched = await api('PATCH', `/api/goals/${goal.id}`, { status_note: 'still set' });
  assert.equal(untouched.status, 200, untouched.text);
  assert.equal(untouched.json.goal.context_ref, 'slava/updated');

  const bad = await api('PATCH', `/api/goals/${goal.id}`, { context_ref: 'not a ref' });
  assert.equal(bad.status, 400, bad.text);
  const stillSet = await api('GET', `/api/goals/${goal.id}`);
  assert.equal(stillSet.json.goal.context_ref, 'slava/updated');

  const cleared = await api('PATCH', `/api/goals/${goal.id}`, { context_ref: null });
  assert.equal(cleared.status, 200, cleared.text);
  assert.equal(cleared.json.goal.context_ref, null);

  const history = (await api('GET', `/api/goals/${goal.id}`)).json.history;
  const updateEvents = history.filter((e) => e.type === 'goal_updated');
  assert.ok(updateEvents.some((e) => (e.data?.fields || []).includes('context_ref')));
});

test('skill.md documents the read-only Context4 load section', async () => {
  const res = await fetch(base + '/skill.md');
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(text.includes('## Optional: Context4 goal context'));
  assert.ok(text.includes('`load_context`'));
  assert.ok(text.includes('Do not write to Context4.'));
  assert.ok(text.includes('One attempt per goal per run'));
});
