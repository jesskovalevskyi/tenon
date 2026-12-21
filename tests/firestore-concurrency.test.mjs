import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';

async function setup() {
  const fake = new FakeFirestore();
  const store = await createFirestoreStore({ client: fake });
  await store.init();
  await store.createWorkspace({ id: 'ws_conc', name: 'Conc', slug: 'conc', ownerEmail: 'owner@example.com' });
  const ws = store.forWorkspace('ws_conc');
  return { fake, store, ws };
}

function taskFields(extra = {}) {
  return {
    title: 'Task', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: null, owner_agent: null, next_check_at: new Date().toISOString(), condition: null,
    timeout_at: null, needs_by: null, links: '[]', last_checked_at: null, created_by: 'api',
    ...extra,
  };
}

function itemFields(id, extra = {}) {
  return {
    id, headline: 'Headline', question: 'Q?', context: null, options: '[]', kind: 'info',
    recommendation: null, needs_by: null, if_missed: null, amount: null, links: '[]',
    dedupeKey: null, queue_task_id: null, source: 'api', actor: 'api',
    now: new Date().toISOString(), ...extra,
  };
}

test('concurrency: dedupe race returns one 201 and one 200 deduped', async () => {
  const { fake, ws } = await setup();
  const now = new Date().toISOString();
  await ws.createTask({ id: 't_dedupe', fields: taskFields({ title: 'Dedupe' }), actor: 'api', now });
  const results = await Promise.allSettled([
    ws.createActionItem('t_dedupe', itemFields('i_a', { dedupeKey: 'same-key' })),
    ws.createActionItem('t_dedupe', itemFields('i_b', { dedupeKey: 'same-key' })),
  ]);
  const ok = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  assert.equal(ok.length, 2);
  assert.deepEqual(ok.map((r) => r.status).sort(), [200, 201]);
  assert.equal(ok[0].action_item.id, ok[1].action_item.id);
  assert.equal(Object.keys(fake.__dump()).filter((k) => k.startsWith('workspaces/ws_conc/action_items/')).length, 1);
});

test('concurrency: same dedupe key in two workspaces creates two items', async () => {
  const { store, ws } = await setup();
  await store.createWorkspace({ id: 'ws_conc_b', name: 'ConcB', slug: 'concb' });
  const wsB = store.forWorkspace('ws_conc_b');
  const now = new Date().toISOString();
  await ws.createTask({ id: 't_a', fields: taskFields({ title: 'A' }), actor: 'api', now });
  await wsB.createTask({ id: 't_b', fields: taskFields({ title: 'B' }), actor: 'api', now });
  const [a, b] = await Promise.all([
    ws.createActionItem('t_a', itemFields('i_a', { dedupeKey: 'shared' })),
    wsB.createActionItem('t_b', itemFields('i_b', { dedupeKey: 'shared' })),
  ]);
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
});

test('concurrency: answer race returns one 200 and one 409 already_answered', async () => {
  const { ws } = await setup();
  const now = new Date().toISOString();
  await ws.createTask({ id: 't_ans', fields: taskFields({ title: 'Ans' }), actor: 'api', now });
  await ws.createActionItem('t_ans', itemFields('i_ans'));
  const results = await Promise.allSettled([
    ws.answerActionItem('i_ans', { answerText: 'one', answerOption: null, note: null, answeredBy: 'owner', now, kind: 'info' }),
    ws.answerActionItem('i_ans', { answerText: 'two', answerOption: null, note: null, answeredBy: 'owner', now, kind: 'info' }),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.status, 409);
  assert.equal(rejected[0].reason.code, 'already_answered');
});

test('concurrency: two creates for one task return one 201 and one 409 with existing id', async () => {
  const { ws } = await setup();
  const now = new Date().toISOString();
  await ws.createTask({ id: 't_open', fields: taskFields({ title: 'Open' }), actor: 'api', now });
  const results = await Promise.allSettled([
    ws.createActionItem('t_open', itemFields('i_o1')),
    ws.createActionItem('t_open', itemFields('i_o2')),
  ]);
  const ok = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(ok.length, 1);
  assert.equal(ok[0].value.status, 201);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.status, 409);
  assert.ok(rejected[0].reason.details.existing_action_item_id);
});

test('concurrency: last-owner demotion race leaves one owner', async () => {
  const { store } = await setup();
  const invite1 = await store.createInvite('ws_conc', { id: 'inv_a', email: 'a@example.com', role: 'owner' });
  const invite2 = await store.createInvite('ws_conc', { id: 'inv_b', email: 'b@example.com', role: 'owner' });
  await store.claimInvite('ws_conc', invite1.id, { userId: 'usr_a', email: 'a@example.com' });
  await store.claimInvite('ws_conc', invite2.id, { userId: 'usr_b', email: 'b@example.com' });
  const results = await Promise.allSettled([
    store.setMemberRole('ws_conc', 'usr_a', 'member'),
    store.setMemberRole('ws_conc', 'usr_b', 'member'),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, 'last_owner');
  const owners = (await store.listMembers('ws_conc')).filter((m) => m.role === 'owner');
  assert.equal(owners.length, 1);
});

test('concurrency: invite claim race creates one member and accepts once', async () => {
  const { store } = await setup();
  const pending = (await store.listPendingInvitesByEmail('owner@example.com'))[0];
  const results = await Promise.allSettled([
    store.claimInvite('ws_conc', pending.id, { userId: 'usr_1', email: 'owner@example.com' }),
    store.claimInvite('ws_conc', pending.id, { userId: 'usr_1', email: 'owner@example.com' }),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.status, 409);
  assert.equal((await store.listMembers('ws_conc')).length, 1);
});
