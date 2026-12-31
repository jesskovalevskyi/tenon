import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { createSqliteStore } from '../lib/store-sqlite.mjs';
import { buildWorkLogDataPack, renderWorkLog } from '../lib/work-log.mjs';

function taskFields(extra = {}) {
  return {
    title: 'Task', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: null, owner_agent: null, next_check_at: null, condition: null,
    timeout_at: null, needs_by: null, links: '[]', last_checked_at: null, created_by: 'seed',
    ...extra,
  };
}

async function seed(ws) {
  await ws.createGoal({
    id: 'g1', title: 'Goal one', outcome: 'Outcome', status_note: null,
    next_steps: 'Ship docs', state: 'active', owner_agent: 'agent-a',
    target_date: '2027-01-15', priority: 'medium', actor: 'seed', now: '2026-11-01T00:00:00.000Z',
  });
  await ws.createGoal({
    id: 'g2', title: 'Goal two', outcome: 'Outcome', status_note: null,
    next_steps: null, state: 'active', owner_agent: null,
    target_date: null, priority: 'medium', actor: 'seed', now: '2026-11-01T00:00:00.000Z',
  });
  await ws.createTask({
    id: 't1',
    fields: taskFields({ title: 'Land it', goal_id: 'g1', owner_agent: 'agent-a' }),
    actor: 'seed', now: '2026-11-02T00:00:00.000Z',
  });
  await ws.transitionTask('t1', {
    target: 'done', actor: 'agent-a', evidence: 'PR merged', now: '2026-12-10T10:00:00.000Z',
  });
  await ws.createTask({
    id: 't2',
    fields: taskFields({ title: 'Plan work', goal_id: 'g1', owner_agent: 'agent-b', next_check_at: '2027-01-05T10:00:00.000Z' }),
    actor: 'seed', now: '2026-11-02T00:00:00.000Z',
  });
  await ws.createTask({
    id: 't3',
    fields: taskFields({ title: 'Blocked work', goal_id: 'g1', owner_agent: 'agent-c' }),
    actor: 'seed', now: '2026-11-02T00:00:00.000Z',
  });
  await ws.createActionItem('t3', {
    id: 'act1', headline: 'Need input', question: 'Which?', context: null,
    options: '[]', kind: 'info', recommendation: null, needs_by: '2027-01-03T10:00:00.000Z',
    if_missed: null, amount: null, links: '[]', dedupeKey: null, queue_task_id: null,
    source: 'seed', actor: 'seed', now: '2026-12-16T10:00:00.000Z',
  });
  await ws.createGoalKpi({
    id: 'kpi1', goal_id: 'g1', name: 'MRR', unit: 'USD', direction: 'increase',
    baseline: 80, target: 200, source: 'stripe', source_url: null,
    updated_by: 'seed', now: '2026-11-01T00:00:00.000Z',
  });
  await ws.appendGoalKpiSnapshot({
    id: 'ks1', kpi_id: 'kpi1', goal_id: 'g1', value: 100,
    as_of: '2026-11-15T00:00:00.000Z', source: 'stripe', recorded_by: 'seed',
    recorded_at: '2026-11-15T00:00:00.000Z',
  });
  await ws.appendGoalKpiSnapshot({
    id: 'ks2', kpi_id: 'kpi1', goal_id: 'g1', value: 150,
    as_of: '2026-12-20T00:00:00.000Z', source: 'stripe', recorded_by: 'seed',
    recorded_at: '2026-12-20T00:00:00.000Z',
  });
  await ws.saveReportSchedule({
    id: 'rs1', enabled: true, cadence: 'monthly', send_time: '09:00', timezone: 'America/Los_Angeles',
    goal_scope: { mode: 'all', goal_ids: [] },
    channels: { mail: { enabled: true, to: ['owner@example.com'] }, chat: { enabled: false, target: null } },
    now: '2026-12-01T00:00:00.000Z',
  });
}

async function snapshot(ws) {
  const schedule = await ws.getReportSchedule();
  const kpis = await ws.listGoalKpis();
  const snapshots = await ws.listGoalKpiSnapshots({ kpiId: 'kpi1' });
  const pack = await buildWorkLogDataPack({
    ws,
    workspace: { id: 'ws_parity', name: 'Parity', slug: 'parity' },
    cadence: 'monthly',
    timezone: 'UTC',
    goalScope: { mode: 'all', goal_ids: [] },
    periodStartMs: Date.parse('2026-12-01T00:00:00.000Z'),
    periodEndMs: Date.parse('2027-01-01T00:00:00.000Z'),
    generatedAt: '2026-12-30T15:35:00.000Z',
  });
  const rendered = renderWorkLog(pack);
  return {
    schedule,
    kpis,
    snapshots,
    pack,
    body_md: rendered.body_md,
    body_html: rendered.body_html,
  };
}

test('SQLite and Firestore produce identical schedules, KPIs and report packs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-work-log-parity-'));
  try {
    const sqlite = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
    await sqlite.init();
    await sqlite.createWorkspace({ id: 'ws_parity', name: 'Parity', slug: 'parity', now: '2026-10-01T00:00:00.000Z' });
    const sqliteWs = sqlite.forWorkspace('ws_parity');

    const fake = new FakeFirestore();
    const firestore = await createFirestoreStore({ client: fake });
    await firestore.init();
    await firestore.createWorkspace({ id: 'ws_parity', name: 'Parity', slug: 'parity', now: '2026-10-01T00:00:00.000Z' });
    const fsWs = firestore.forWorkspace('ws_parity');

    await seed(sqliteWs);
    await seed(fsWs);

    const a = await snapshot(sqliteWs);
    const b = await snapshot(fsWs);
    assert.deepEqual(b.schedule, a.schedule);
    assert.deepEqual(b.kpis, a.kpis);
    assert.deepEqual(b.snapshots, a.snapshots);
    assert.deepEqual(b.pack, a.pack);
    assert.equal(b.body_md, a.body_md);
    assert.equal(b.body_html, a.body_html);

    await sqlite.close();
    await firestore.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('SQLite and Firestore produce identical report runs, delivery state and lookup by id', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-work-log-run-parity-'));
  try {
    const sqlite = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
    await sqlite.init();
    await sqlite.createWorkspace({ id: 'ws_parity', name: 'Parity', slug: 'parity', now: '2026-10-01T00:00:00.000Z' });
    const sqliteWs = sqlite.forWorkspace('ws_parity');

    const fake = new FakeFirestore();
    const firestore = await createFirestoreStore({ client: fake });
    await firestore.init();
    await firestore.createWorkspace({ id: 'ws_parity', name: 'Parity', slug: 'parity', now: '2026-10-01T00:00:00.000Z' });
    const fsWs = firestore.forWorkspace('ws_parity');

    const row = {
      id: 'rr_parity1',
      schedule_id: 'rs1',
      period_start: '2026-12-01T00:00:00.000Z',
      period_end: '2027-01-01T00:00:00.000Z',
      cadence: 'monthly',
      timezone: 'UTC',
      goal_scope: { mode: 'all', goal_ids: [] },
      channels: {
        mail: { enabled: true, to: ['owner@example.com'] },
        chat: { enabled: true, target: 'thread' },
      },
      status: 'due',
      force: false,
      first_report: true,
      quiet: false,
      fallback: false,
      narrative_json: null,
      pack_json: { version: 1, pack_hash: 'abc' },
      data_pack_hash: 'abc',
      created_at: '2027-01-01T09:00:00.000Z',
      updated_at: '2027-01-01T09:00:00.000Z',
    };
    for (const storeWs of [sqliteWs, fsWs]) {
      const created = await storeWs.createReportRunIfAbsent(row);
      assert.equal(created.created, true);
      const dup = await storeWs.createReportRunIfAbsent({ ...row, id: 'rr_other' });
      assert.equal(dup.created, false);
      assert.equal(dup.run.id, 'rr_parity1');
      await storeWs.updateReportRun('rr_parity1', {
        set: {
          status: 'rendered',
          narrative_json: { intro: 'hi', highlights: [], lowlights: [] },
          body_md: '# md',
          body_html: '<h1>html</h1>',
        },
        now: '2027-01-01T09:05:00.000Z',
      });
      await storeWs.updateReportRun('rr_parity1', {
        set: {
          status: 'partial',
          delivered_mail_at: '2027-01-01T09:10:00.000Z',
          delivered_mail_id: 'mail-1',
        },
        now: '2027-01-01T09:10:00.000Z',
      });
    }
    const a = await sqliteWs.getReportRun('rr_parity1');
    const b = await fsWs.getReportRun('rr_parity1');
    assert.deepEqual(b, a);
    assert.equal(a.status, 'partial');
    assert.equal(a.narrative_json.intro, 'hi');
    assert.equal(a.pack.version, 1);
    assert.deepEqual(await fsWs.listReportRuns({ scheduleId: 'rs1' }), await sqliteWs.listReportRuns({ scheduleId: 'rs1' }));
    assert.deepEqual(await fsWs.getReportRunForPeriod('rs1', row.period_start), await sqliteWs.getReportRunForPeriod('rs1', row.period_start));
    const rootA = await sqlite.getReportRunById('rr_parity1');
    const rootB = await firestore.getReportRunById('rr_parity1');
    assert.deepEqual(rootB, rootA);
    assert.equal(rootA.id, 'rr_parity1');

    await sqlite.close();
    await firestore.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
