// Flows M2 storage parity: SQLite and Firestore adapters for the M2 additions.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { createSqliteStore } from '../lib/store-sqlite.mjs';

const t0 = '2026-12-30T19:00:00.000Z';
const t1 = '2026-12-30T19:05:00.000Z';
const t2 = '2026-12-30T19:10:00.000Z';

async function run(ws) {
  const task = await ws.createTask({
    id: 'tsk_request_1',
    fields: {
      title: 'Run flow "Parity" now',
      outcome: 'Run it',
      acceptance: 'Reported',
      state: 'scheduled',
      project: 'flow:parity',
      goal_id: null,
      parent_id: null,
      owner_agent: 'jess',
      priority: 'medium',
      next_check_at: t0,
      condition: null,
      timeout_at: null,
      needs_by: null,
      links: '[]',
      last_checked_at: null,
      created_by: 'flow:flw_1',
    },
    actor: 'flow:flw_1',
    now: t0,
  });

  const overdue = await ws.createTaskWithActionItem({
    taskId: 'tsk_overdue_1',
    itemId: 'act_overdue_1',
    taskFields: {
      title: 'Flow "Parity" has not run',
      outcome: 'Ask jess',
      acceptance: 'A run is reported',
      project: 'flow:parity',
      goal_id: null,
      owner_agent: null,
      priority: 'medium',
      next_check_at: null,
      links: '[]',
      created_by: 'system:flows',
    },
    itemFields: {
      headline: 'Flow "Parity" is overdue',
      question: 'Ask jess to run it',
      context: null,
      options: '[]',
      kind: 'info',
      recommendation: null,
      links: '[]',
      dedupeKey: 'flow:flw_1:overdue',
      source: 'flows',
    },
    actor: 'system:flows',
    now: t1,
  });

  const byCreatedBy = await ws.listTasksByCreatedBy('flow:flw_1');
  const item = await ws.getActionItemByDedupeKey('flow:flw_1:overdue');
  const released = await ws.releaseActionItemDedupeKey(item.id, `flow:flw_1:overdue#closed#${item.id}`, { now: t2 });
  const afterRelease = await ws.getActionItemByDedupeKey('flow:flw_1:overdue');
  const rekeyed = await ws.getActionItemByDedupeKey(`flow:flw_1:overdue#closed#${item.id}`);

  const flow = await ws.createFlow({
    id: 'flw_1', name: 'Parity', goal_id: null, runner_agent: 'jess',
    definition: { steps: [], edges: [] }, now: t0,
  });
  const created = await ws.upsertFlowExecution('flw_1', 'agent_run_1', {
    flow_version: 1, schedule_id: null, trigger: 'manual', state: 'running',
    started_at: t0, finished_at: null, reported_at: t0, error: null, reported_by: 'jess',
    request_task_id: null, steps: [],
  }, { now: t0 });
  const cancelled = await ws.requestFlowExecutionCancel('flw_1', created.execution.id, { now: t1 });

  return {
    task: { id: task.id, title: task.title, created_by: task.created_by, next_check_at: task.next_check_at },
    overdue: {
      status: overdue.status,
      task_state: overdue.task.state,
      task_action_item_id: overdue.task.action_item_id,
      item_status: overdue.action_item.status,
      item_dedupe_key: overdue.action_item.dedupe_key,
    },
    byCreatedBy: byCreatedBy.map((t) => ({ id: t.id, created_by: t.created_by })),
    item: { id: item.id, status: item.status, dedupe_key: item.dedupe_key },
    released: { id: released.id, dedupe_key: released.dedupe_key },
    afterRelease,
    rekeyed: rekeyed ? { id: rekeyed.id, dedupe_key: rekeyed.dedupe_key } : null,
    flow: { id: flow.id, name: flow.name },
    cancelled: {
      state: cancelled.state,
      cancel_requested_at: cancelled.cancel_requested_at,
      updated_at: cancelled.updated_at,
    },
  };
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

test('flows M2 store parity: tasks by created_by, overdue dedupe lifecycle, cancel request', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-flows-m2-parity-'));
  try {
    const sqlite = createSqliteStore({ dbPath: path.join(tmpDir, 'tasks.sqlite') });
    const fake = new FakeFirestore();
    const firestore = await createFirestoreStore({ client: fake });
    await firestore.init();

    const a = plain(await run(sqlite.forWorkspace('ws_parity_m2')));
    const b = plain(await run(firestore.forWorkspace('ws_parity_m2')));

    assert.deepEqual(b, a);
    await sqlite.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
