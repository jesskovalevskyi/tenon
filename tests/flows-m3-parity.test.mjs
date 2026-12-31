// Flows M3 storage parity: run-view ordering/pagination, pinned versions, output cap
// fields and archived retention behave the same on SQLite and Firestore.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { createSqliteStore } from '../lib/store-sqlite.mjs';

const definition1 = {
  steps: [
    { id: 'stp_a', name: 'A', agent_handle: 'researcher', prompt: 'Research', timeout_hours: 24 },
    { id: 'stp_b', name: 'B', agent_handle: 'jess', prompt: 'Brief', timeout_hours: 12 },
  ],
  edges: [{ from_step_id: 'stp_a', to_step_id: 'stp_b' }],
};
const definition2 = {
  steps: [
    { id: 'stp_a', name: 'A2', agent_handle: 'researcher', prompt: 'Research more', timeout_hours: 24 },
    { id: 'stp_b', name: 'B2', agent_handle: 'jess', prompt: 'Brief more', timeout_hours: 12 },
    { id: 'stp_c', name: 'C', agent_handle: 'jess', prompt: 'Send', timeout_hours: 12 },
  ],
  edges: [
    { from_step_id: 'stp_a', to_step_id: 'stp_b' },
    { from_step_id: 'stp_b', to_step_id: 'stp_c' },
  ],
};

const step = (stepId, state, extra = {}) => ({
  step_id: stepId,
  state,
  started_at: null,
  finished_at: null,
  output: null,
  output_chars: 0,
  output_truncated: false,
  error: null,
  task_id: null,
  ...extra,
});

function report(extra = {}) {
  return {
    flow_version: 1,
    schedule_id: null,
    trigger: 'manual',
    state: 'running',
    started_at: '2027-01-01T17:00:00.000Z',
    finished_at: null,
    reported_at: '2027-01-01T17:00:01.000Z',
    error: null,
    reported_by: 'jess',
    request_task_id: null,
    steps: [],
    ...extra,
  };
}

async function run(ws) {
  const t0 = '2026-12-30T19:00:00.000Z';
  const t1 = '2026-12-30T19:01:00.000Z';
  const t2 = '2026-12-30T19:02:00.000Z';
  const t3 = '2026-12-30T19:03:00.000Z';
  const t4 = '2026-12-30T19:04:00.000Z';
  const t5 = '2026-12-30T19:05:00.000Z';
  const t6 = '2026-12-30T19:06:00.000Z';
  const t7 = '2026-12-30T19:07:00.000Z';
  const t8 = '2026-12-30T19:08:00.000Z';

  await ws.createFlow({
    id: 'flw_m3', name: 'Parity run view', goal_id: 'goal_1', runner_agent: 'jess',
    definition: definition1, desired_schedule: null, created_by: 'key:test', now: t0,
  });
  await ws.patchFlow('flw_m3', { name: 'Parity run view v2', definition: definition2, now: t1 });

  const aStart = await ws.upsertFlowExecution('flw_m3', 'agent_a', report({
    flow_version: 1, state: 'running', reported_at: '2027-01-01T17:00:02.000Z',
    steps: [
      step('stp_a', 'running', {
        started_at: '2027-01-01T17:00:03.000Z', output: 'truncated preview',
        output_chars: 25000, output_truncated: true, task_id: 'tsk_human_1',
      }),
      step('stp_b', 'pending'),
    ],
  }), { now: t2 });
  const aDone = await ws.upsertFlowExecution('flw_m3', 'agent_a', report({
    flow_version: 1, state: 'done', finished_at: '2027-01-01T17:05:00.000Z',
    reported_at: '2027-01-01T17:05:01.000Z',
    steps: [
      step('stp_a', 'done', {
        started_at: '2027-01-01T17:00:03.000Z', finished_at: '2027-01-01T17:01:40.000Z',
        output: 'truncated preview', output_chars: 25000, output_truncated: true,
        task_id: 'tsk_human_1',
      }),
      step('stp_b', 'done', { output: 'brief', output_chars: 5 }),
    ],
  }), { now: t3 });
  await ws.upsertFlowExecution('flw_m3', 'agent_b', report({
    state: 'running', reported_at: '2027-01-01T17:00:04.000Z',
    steps: [step('stp_a', 'running', { started_at: '2027-01-01T17:00:05.000Z' })],
  }), { now: t4 });
  const cStart = await ws.upsertFlowExecution('flw_m3', 'agent_c', report({
    state: 'done', finished_at: '2027-01-01T17:02:00.000Z',
    reported_at: '2027-01-01T17:02:01.000Z',
    steps: [step('stp_a', 'done', { output: 'c', output_chars: 1 })],
  }), { now: t5 });
  await ws.upsertFlowExecution('flw_m3', 'agent_d', report({
    state: 'running', reported_at: '2027-01-01T17:03:01.000Z',
    steps: [step('stp_a', 'running')],
  }), { now: t6 });

  const page1 = await ws.listFlowExecutions('flw_m3', { limit: 2 });
  const cursor = { received_at: page1.rows[1].received_at, id: page1.rows[1].id };

  // Update the cursor row between pages; a keyset cursor still returns only older rows.
  await ws.upsertFlowExecution('flw_m3', 'agent_c', report({
    state: 'done', finished_at: '2027-01-01T17:04:00.000Z',
    reported_at: '2027-01-01T17:04:01.000Z',
    steps: [step('stp_a', 'done', { output: 'c2', output_chars: 2 })],
  }), { now: t7 });
  const page2 = await ws.listFlowExecutions('flw_m3', { limit: 2, cursor });

  const detail = await ws.getFlowExecution('flw_m3', aStart.execution.id);
  const versions = await ws.listFlowVersions('flw_m3');

  const archived = await ws.archiveFlow('flw_m3', { now: t8 });
  const historyAfterArchive = await ws.listFlowExecutions('flw_m3', { limit: 10 });
  const versionsAfterArchive = await ws.listFlowVersions('flw_m3');
  const flowsAfterArchive = await ws.listFlows();

  const rowOut = (row) => ({
    agent_execution_id: row.agent_execution_id,
    flow_version: row.flow_version,
    state: row.state,
    received_at: row.received_at,
    last_reported_at: row.last_reported_at,
    reported_by: row.reported_by,
    error: row.error,
  });
  const stepOut = (s) => ({
    step_id: s.step_id,
    state: s.state,
    started_at: s.started_at,
    finished_at: s.finished_at,
    output: s.output,
    output_chars: s.output_chars,
    output_truncated: s.output_truncated,
    error: s.error,
    task_id: s.task_id,
    updated_at: s.updated_at,
  });

  return {
    page1: { rows: page1.rows.map(rowOut), hasMore: page1.hasMore },
    page2: { rows: page2.rows.map(rowOut), hasMore: page2.hasMore },
    detail: {
      execution: {
        flow_id: detail.execution.flow_id,
        flow_version: detail.execution.flow_version,
        agent_execution_id: detail.execution.agent_execution_id,
        state: detail.execution.state,
        reported_by: detail.execution.reported_by,
        last_reported_at: detail.execution.last_reported_at,
        received_at: detail.execution.received_at,
        cancel_requested_at: detail.execution.cancel_requested_at,
      },
      steps: detail.steps.map(stepOut),
    },
    versions: versions.map((v) => ({ version: v.version, definition: v.definition, created_at: v.created_at })),
    archive: { revoked: archived.revoked, archived_at: archived.flow.archived_at },
    historyAfterArchive: historyAfterArchive.rows.map(rowOut),
    versionsAfterArchive: versionsAfterArchive.map((v) => v.version),
    flowsAfterArchive: flowsAfterArchive.map((f) => ({
      id: f.id, name: f.name, version: f.version, archived_at: f.archived_at,
      definition: f.definition, desired_schedule: f.desired_schedule,
    })),
    aStartApplied: aStart.applied,
    aDoneApplied: aDone.applied,
    cStartId: cStart.execution.id ? 'has_id' : 'missing',
  };
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

test('flows M3 store parity: run views, keyset cursor, pinned versions, archived retention', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-flows-m3-parity-'));
  try {
    const sqlite = createSqliteStore({ dbPath: path.join(tmpDir, 'tasks.sqlite') });
    const fake = new FakeFirestore();
    const firestore = await createFirestoreStore({ client: fake });
    await firestore.init();

    const a = plain(await run(sqlite.forWorkspace('ws_parity_m3')));
    const b = plain(await run(firestore.forWorkspace('ws_parity_m3')));

    assert.deepEqual(b, a);
    assert.deepEqual(a.page1.rows.map((r) => r.agent_execution_id), ['agent_d', 'agent_c']);
    assert.equal(a.page1.hasMore, true);
    assert.deepEqual(a.page2.rows.map((r) => r.agent_execution_id), ['agent_b', 'agent_a']);
    assert.equal(a.page2.hasMore, false);
    assert.equal(a.detail.steps[0].output_truncated, true);
    assert.equal(a.detail.steps[0].output_chars, 25000);
    assert.equal(a.detail.steps[0].task_id, 'tsk_human_1');
    assert.equal(a.historyAfterArchive.length, 4);
    assert.deepEqual(a.versionsAfterArchive, [2, 1]);
    assert.ok(a.archive.archived_at);
    await sqlite.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
