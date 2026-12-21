// Runs only when FIRESTORE_EMULATOR_HOST is set (needs Java + Firestore emulator).
// Uses the real @google-cloud/firestore Admin SDK client against the emulator.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { nowIso } from '../lib/core.mjs';

const emulator = process.env.FIRESTORE_EMULATOR_HOST;
const projectId = process.env.TENON_FIRESTORE_PROJECT || 'tenon-emulator';
const skip = emulator ? false : 'FIRESTORE_EMULATOR_HOST not set';

test('Firestore emulator: CRUD, locks, answer transaction, summary', { skip }, async () => {
  const store = await createFirestoreStore({ projectId });
  await store.init();
  const wid = `ws_emu_${Date.now().toString(16)}`;
  await store.createWorkspace({ id: wid, name: 'Emulator', slug: `emu-${Date.now().toString(16)}` });
  const ws = store.forWorkspace(wid);
  const now = nowIso();
  await ws.createGoal({
    id: `${wid}_g1`, title: 'Emu goal', outcome: 'O', status_note: null, next_steps: null,
    state: 'active', owner_agent: null, target_date: null, actor: 'api', now,
  });
  await ws.createTask({
    id: `${wid}_t1`,
    fields: {
      title: 'Emu task', outcome: null, acceptance: null, state: 'scheduled', project: null,
      goal_id: `${wid}_g1`, owner_agent: null, next_check_at: now, condition: null,
      timeout_at: null, needs_by: null, links: '[]', last_checked_at: null, created_by: 'api',
    },
    actor: 'api', now,
  });
  const created = await ws.createActionItem(`${wid}_t1`, {
    id: `${wid}_i1`, headline: 'Pick', question: 'Which?', context: null,
    options: JSON.stringify([{ key: 'a', label: 'A' }]), kind: 'decision',
    recommendation: null, needs_by: null, if_missed: null, amount: null, links: '[]',
    dedupeKey: `${wid}_dk`, queue_task_id: null, source: 'api', actor: 'api', now,
  });
  assert.equal(created.status, 201);
  const dup = await ws.createActionItem(`${wid}_t1`, {
    id: `${wid}_i2`, headline: 'Pick', question: 'Which?', context: null,
    options: JSON.stringify([{ key: 'a', label: 'A' }]), kind: 'decision',
    recommendation: null, needs_by: null, if_missed: null, amount: null, links: '[]',
    dedupeKey: `${wid}_dk`, queue_task_id: null, source: 'api', actor: 'api', now,
  });
  assert.equal(dup.status, 200);
  assert.equal(dup.deduped, true);
  assert.equal((await ws.queueRows({})).length, 1);
  const answered = await ws.answerActionItem(`${wid}_i1`, {
    answerText: 'option: a', answerOption: 'a', note: null, answeredBy: 'owner', now, kind: 'decision',
  });
  assert.equal(answered.task.state, 'scheduled');
  const summary = await ws.readSummary();
  assert.equal(summary.counts.tasks_total, 1);
  assert.equal(summary.counts.by_state.scheduled, 1);
  assert.equal(summary.counts.open_action_items, 0);
  assert.equal(summary.queue.length, 0);
  assert.equal((await ws.goalCounts(`${wid}_g1`)).items_answered, 1);
  await store.close();
});
