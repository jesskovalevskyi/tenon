// Flows M1 storage parity: SQLite and Firestore adapters return the same rows.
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
  ],
  edges: [],
};

async function run(ws) {
  const t0 = '2026-12-30T19:00:00.000Z';
  const t1 = '2026-12-30T19:01:00.000Z';
  const t2 = '2026-12-30T19:02:00.000Z';
  const t3 = '2026-12-30T19:03:00.000Z';
  const t4 = '2026-12-30T19:04:00.000Z';

  const flow = await ws.createFlow({
    id: 'flw_1', name: 'Weekly news analysis', goal_id: 'goal_1', description: 'desc',
    runner_agent: 'jess', definition: definition1,
    desired_schedule: {
      enabled: true, cadence: 'daily', time: '09:00', day_of_week: null, day_of_month: null,
      timezone: 'America/Los_Angeles',
    },
    created_by: 'key:test', now: t0,
  });
  const created = await ws.getFlowRow('flw_1');
  const patched = await ws.patchFlow('flw_1', { name: 'Renamed', definition: definition2, now: t1 });
  const versions = await ws.listFlowVersions('flw_1');

  const s1 = await ws.createFlowSchedule('flw_1', {
    id: 'fls_1', agent_handle: 'jess', agent_schedule_id: 'cron_1',
    cadence_text: 'Daily 09:00 America/Los_Angeles', timezone: 'America/Los_Angeles',
    next_run_at: '2027-01-01T17:00:00Z', now: t2,
  });
  const s2 = await ws.createFlowSchedule('flw_1', {
    id: 'fls_2', agent_handle: 'jess', agent_schedule_id: 'cron_2',
    cadence_text: 'Daily 10:00 America/Los_Angeles', timezone: 'America/Los_Angeles',
    next_run_at: '2027-01-02T18:00:00Z', now: t3,
  });
  const s2paused = await ws.patchFlowSchedule('flw_1', 'fls_2', { status: 'paused' }, { now: t3 });
  const s2revoked = await ws.revokeFlowSchedule('flw_1', 'fls_2', { reason: 'agent_revoked', now: t4 });
  const schedulesBeforeArchive = await ws.listFlowSchedules('flw_1');

  const startReport = {
    flow_version: 1, schedule_id: null, trigger: 'manual', state: 'running',
    started_at: '2027-01-01T17:00:04Z', finished_at: null, reported_at: '2027-01-01T17:02:10Z',
    error: null, reported_by: 'jess', request_task_id: null,
    steps: [
      { step_id: 'stp_a', state: 'running', started_at: '2027-01-01T17:00:05Z', finished_at: null, output: null, output_chars: 0, output_truncated: false, error: null, task_id: null },
      { step_id: 'stp_b', state: 'pending', started_at: null, finished_at: null, output: null, output_chars: 0, output_truncated: false, error: null, task_id: null },
    ],
  };
  const run1 = await ws.upsertFlowExecution('flw_1', 'agent_run_1', startReport, { now: t2 });
  const doneReport = {
    ...startReport,
    state: 'done',
    finished_at: '2027-01-01T17:05:00Z',
    reported_at: '2027-01-01T17:05:01Z',
    steps: [
      { step_id: 'stp_a', state: 'done', started_at: '2027-01-01T17:00:05Z', finished_at: '2027-01-01T17:01:40Z', output: 'Five stories', output_chars: 12, output_truncated: false, error: null, task_id: null },
      { step_id: 'stp_b', state: 'done', started_at: '2027-01-01T17:02:00Z', finished_at: '2027-01-01T17:04:00Z', output: 'Brief', output_chars: 5, output_truncated: false, error: null, task_id: null },
    ],
  };
  const run2 = await ws.upsertFlowExecution('flw_1', 'agent_run_1', doneReport, { now: t3 });
  const stale = await ws.upsertFlowExecution('flw_1', 'agent_run_1', {
    ...startReport, reported_at: '2027-01-01T17:03:00Z',
  }, { now: t4 });
  const executions = await ws.listFlowExecutions('flw_1', { limit: 30, cursor: null });
  const execDetail = await ws.getFlowExecution('flw_1', run1.execution.id);

  const s3 = await ws.createFlowSchedule('flw_1', {
    id: 'fls_3', agent_handle: 'jess', agent_schedule_id: 'cron_3', now: t4,
  });
  const archived = await ws.archiveFlow('flw_1', { now: t4 });
  const schedulesAfterArchive = await ws.listFlowSchedules('flw_1');

  return {
    created: { ...created, definition_json: undefined, definition: undefined, desired_schedule: undefined },
    patched: { ...patched, definition_json: undefined, definition: undefined, desired_schedule: undefined },
    versions: versions.map((v) => ({ version: v.version, definition: v.definition, created_at: v.created_at })),
    schedulesBeforeArchive,
    scheduleResults: {
      s1Created: s1.created, s1Superseded: s1.superseded,
      s2Created: s2.created, s2Superseded: s2.superseded,
      s2pausedStatus: s2paused.schedule.status,
      s2revoked: s2revoked.schedule,
    },
    run1: { applied: run1.applied, state: run1.execution.state, steps: run1.steps },
    run2: { applied: run2.applied, state: run2.execution.state, steps: run2.steps },
    stale: { applied: stale.applied, state: stale.execution.state },
    executions: executions.rows,
    execDetail: {
      execution: execDetail.execution,
      steps: execDetail.steps,
    },
    archive: { revoked: archived.revoked, flowArchived: Boolean(archived.flow.archived_at) },
    s3: s3.created,
    schedulesAfterArchive,
    listFlows: await ws.listFlows(),
  };
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function stripStep(step) {
  const { execution_id, ...rest } = plain(step);
  return rest;
}

function normalize(result) {
  return plain({
    ...result,
    run1: { ...result.run1, steps: result.run1.steps.map(stripStep) },
    run2: { ...result.run2, steps: result.run2.steps.map(stripStep) },
    executions: result.executions.map(({ id, ...rest }) => rest),
    execDetail: {
      execution: (() => { const { id, ...rest } = result.execDetail.execution; return rest; })(),
      steps: result.execDetail.steps.map(stripStep),
    },
  });
}

test('flows store parity: SQLite and Firestore return identical rows', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-flows-parity-'));
  try {
    const sqlite = createSqliteStore({ dbPath: path.join(tmpDir, 'tasks.sqlite') });
    const fake = new FakeFirestore();
    const firestore = await createFirestoreStore({ client: fake });
    await firestore.init();

    const a = normalize(await run(sqlite.forWorkspace('ws_parity')));
    const b = normalize(await run(firestore.forWorkspace('ws_parity')));

    assert.deepEqual(b, a);
    await sqlite.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('flows metadata parity: flow/step metadata storage, cursor, schedule bumps, purge', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-flows-meta-parity-'));
  try {
    const sqlite = createSqliteStore({ dbPath: path.join(tmpDir, 'tasks.sqlite') });
    const fake = new FakeFirestore();
    const firestore = await createFirestoreStore({ client: fake });
    await firestore.init();

    const runMeta = async (ws) => {
      const T0 = '2020-03-01T00:00:00.000Z';
      const T1 = '2020-03-01T00:01:00.000Z';
      const T2 = '2020-03-01T00:02:00.000Z';
      const T3 = '2020-03-01T00:03:00.000Z';
      const T4 = '2020-03-01T00:04:00.000Z';
      const T5 = '2020-03-01T00:05:00.000Z';
      const T6 = '2020-03-01T00:06:00.000Z';
      const def1 = {
        steps: [
          { id: 'stp_a', name: 'A', agent_handle: 'researcher', prompt: 'A', timeout_hours: 24 },
          { id: 'stp_b', name: 'B', agent_handle: 'jess', prompt: 'B', timeout_hours: 24 },
        ],
        edges: [{ from_step_id: 'stp_a', to_step_id: 'stp_b' }],
      };
      await ws.createFlow({
        id: 'flw_meta_1', name: 'Meta parity', goal_id: null, runner_agent: 'jess',
        definition: def1, metadata: { flow: 1 },
        stepMetadata: [
          { step_id: 'stp_a', metadata: { a: 1 } },
          { step_id: 'stp_b', metadata: { b: 1 } },
        ],
        now: T0,
      });
      const created = await ws.getFlowRow('flw_meta_1');
      const stepMeta0 = await ws.getFlowStepMetadata('flw_meta_1');
      const metaOnly = await ws.patchFlow('flw_meta_1', { metadata: { flow: 2 }, now: T1 });
      const defReplace = await ws.patchFlow('flw_meta_1', {
        definition: {
          steps: [
            { id: 'stp_a', name: 'A', agent_handle: 'researcher', prompt: 'A', timeout_hours: 24 },
            { id: 'stp_new', name: 'New', agent_handle: 'jess', prompt: 'N', timeout_hours: 24 },
          ],
          edges: [{ from_step_id: 'stp_a', to_step_id: 'stp_new' }],
        },
        stepMetadata: [{ step_id: 'stp_a', metadata: { a: 2 } }, { step_id: 'stp_new', metadata: {} }],
        now: T2,
      });
      const stepMeta2 = await ws.getFlowStepMetadata('flw_meta_1');
      const reg = await ws.createFlowSchedule('flw_meta_1', {
        id: 'fls_meta_1', agent_handle: 'jess', agent_schedule_id: 'auto_m1', now: T3,
      });
      const afterReg = await ws.getFlowRow('flw_meta_1');
      await ws.patchFlowSchedule('flw_meta_1', 'fls_meta_1', { status: 'paused' }, { now: T4 });
      const afterPatch = await ws.getFlowRow('flw_meta_1');
      await ws.revokeFlowSchedule('flw_meta_1', 'fls_meta_1', { now: T5 });
      const afterRevoke = await ws.getFlowRow('flw_meta_1');
      const since = await ws.listFlowsUpdatedSince({ t: T0, id: '', limit: 10 });
      const archived = await ws.archiveFlow('flw_meta_1', { now: T6 });
      const stepMetaAfterArchive = await ws.getFlowStepMetadata('flw_meta_1');
      const archivedSince = await ws.listFlowsUpdatedSince({ t: T5, id: '', limit: 10 });
      return plain({
        created: { metadata: created.metadata, version: created.version, updated_at: created.updated_at },
        stepMeta0,
        metaOnly: { metadata: metaOnly.metadata, version: metaOnly.version, updated_at: metaOnly.updated_at },
        defReplace: { metadata: defReplace.metadata, version: defReplace.version, updated_at: defReplace.updated_at },
        stepMeta2,
        reg: reg.created,
        afterReg: afterReg.updated_at,
        afterPatch: afterPatch.updated_at,
        afterRevoke: afterRevoke.updated_at,
        since: since.map((f) => ({ id: f.id, updated_at: f.updated_at, version: f.version })),
        archived: { archived_at: archived.flow.archived_at, updated_at: archived.flow.updated_at },
        stepMetaAfterArchive,
        archivedSince: archivedSince.map((f) => ({ id: f.id, archived_at: f.archived_at })),
      });
    };

    const a = await runMeta(sqlite.forWorkspace('ws_parity_meta'));
    const b = await runMeta(firestore.forWorkspace('ws_parity_meta'));
    assert.deepEqual(b, a);
    assert.deepEqual(a.stepMeta0, { stp_a: { a: 1 }, stp_b: { b: 1 } });
    assert.deepEqual(a.stepMeta2, { stp_a: { a: 2 }, stp_b: { b: 1 }, stp_new: {} });
    assert.equal(a.metaOnly.version, 1);
    assert.equal(a.defReplace.version, 2);
    assert.equal(a.afterReg, '2020-03-01T00:03:00.000Z');
    assert.equal(a.afterPatch, '2020-03-01T00:04:00.000Z');
    assert.equal(a.afterRevoke, '2020-03-01T00:05:00.000Z');
    assert.deepEqual(a.archivedSince.map((f) => f.id), ['flw_meta_1']);
    assert.equal(a.archivedSince[0].archived_at, '2020-03-01T00:06:00.000Z');
    assert.deepEqual(a.stepMetaAfterArchive, a.stepMeta2);
    await sqlite.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
