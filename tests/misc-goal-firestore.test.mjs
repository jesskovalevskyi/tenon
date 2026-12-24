import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { validateExport } from '../scripts/migrate-sqlite-to-firestore.mjs';
import { goalOut } from '../lib/core.mjs';

async function setup() {
  const fake = new FakeFirestore();
  const store = await createFirestoreStore({ client: fake });
  await store.init();
  return { fake, store };
}

function taskFields(extra = {}) {
  return {
    title: 'Task', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: null, owner_agent: null, next_check_at: null, condition: null,
    timeout_at: null, needs_by: null, links: '[]', last_checked_at: null, created_by: 'api',
    ...extra,
  };
}

test('Firestore: new workspace gets one deterministic Misc goal in the same transaction', async () => {
  const { fake, store } = await setup();
  const now = '2026-12-24T10:00:00.000Z';
  await store.createWorkspace({ id: 'ws_fresh', name: 'Fresh', slug: 'fresh', now });
  const ws = store.forWorkspace('ws_fresh');
  const doc = fake.__get('workspaces/ws_fresh/goals/goal_misc_ws_fresh');
  assert.ok(doc, 'Misc goal document exists');
  assert.equal(doc.is_misc, true);
  assert.equal(doc.title, 'Misc');
  assert.equal(doc.outcome, 'One-off asks not tied to a goal');
  assert.equal(doc.state, 'active');
  assert.equal(doc.owner_agent, null);

  const goals = await ws.listGoals();
  assert.equal(goals.filter((g) => g.is_misc).length, 1);
  assert.equal(goals[goals.length - 1].id, 'goal_misc_ws_fresh');

  const summary = await ws.readSummary();
  assert.equal(summary.counts.goals, 1);
  assert.equal(summary.counts.goals_by_state.active, 1);
  assert.equal(summary.goals.length, 1);
  assert.equal(summary.goals[0].is_misc, true);

  const list = await ws.listGoalsSummary();
  assert.equal(list.length, 1);
  assert.equal(list[0].is_misc, true);
  assert.equal(list[0].id, 'goal_misc_ws_fresh');
});

test('Firestore: existing workspace backfill is idempotent and concurrent-safe', async () => {
  const { fake, store } = await setup();
  await store.createWorkspace({ id: 'ws_back', name: 'Back', slug: 'back' });
  const ws = store.forWorkspace('ws_back');
  // Simulate a pre-feature workspace: no Misc goal doc and no summary entry/count.
  fake.__docs.delete('workspaces/ws_back/goals/goal_misc_ws_back');
  for (const path of [...fake.__docs.keys()]) {
    if (path.startsWith('workspaces/ws_back/goal_events/')) fake.__docs.delete(path);
  }
  const summary = fake.__get('workspaces/ws_back/state/summary');
  summary.goals = [];
  summary.counts.goals = 0;
  summary.counts.goals_by_state.active = 0;
  fake.__set('workspaces/ws_back/state/summary', summary);

  const results = await Promise.all([
    ws.ensureMiscGoal(),
    ws.ensureMiscGoal(),
    ws.ensureMiscGoal(),
  ]);
  assert.deepEqual(new Set(results.map((r) => r.id)), new Set(['goal_misc_ws_back']));

  await store.ensureMiscGoals();
  await store.ensureMiscGoals();
  const goals = await ws.listGoals();
  assert.equal(goals.filter((g) => g.is_misc).length, 1);
  assert.equal(goals[0].id, 'goal_misc_ws_back');
  const after = await ws.readSummary();
  assert.equal(after.counts.goals, 1);
  assert.equal(after.goals.filter((g) => g.is_misc).length, 1);
});

test('Firestore: createTaskWithActionItem creates task + item in one transaction and dedupes', async () => {
  const { fake, store } = await setup();
  await store.createWorkspace({ id: 'ws_one', name: 'One', slug: 'one' });
  const ws = store.forWorkspace('ws_one');
  const now = '2026-12-24T11:00:00.000Z';
  const miscId = 'goal_misc_ws_one';
  const base = {
    taskFields: {
      title: 'Post the launch tweet', outcome: null,
      acceptance: 'Tweet posted or revision applied', state: 'blocked_on_owner',
      project: 'launch', goal_id: miscId, owner_agent: 'my-agent',
      next_check_at: null, condition: null, timeout_at: null, needs_by: '2026-12-24T20:00:00.000Z',
      links: '[]', last_checked_at: null, created_by: 'api',
    },
    itemFields: {
      headline: 'Approve the launch tweet', question: 'Post this?',
      context: 'Draft in links', options: JSON.stringify([{ key: 'Post it', label: 'Post it' }]),
      kind: 'decision', recommendation: 'Post it', needs_by: '2026-12-24T20:00:00.000Z',
      if_missed: 'Hold', amount: null, links: '[]', dedupeKey: 'launch-tweet',
      queue_task_id: null, source: 'my-agent',
    },
    actor: 'api', now,
  };
  const created = await ws.createTaskWithActionItem({
    taskId: 'tsk_one', itemId: 'act_one', ...base,
  });
  assert.equal(created.status, 201);
  assert.equal(created.deduped, false);
  assert.equal(created.task.state, 'blocked_on_owner');
  assert.equal(created.task.goal_id, miscId);
  assert.equal(created.task.action_item_id, 'act_one');
  assert.equal(created.action_item.status, 'open');
  assert.equal(created.action_item.goal_id, miscId);
  assert.equal(fake.__get('workspaces/ws_one/tasks/tsk_one').state, 'blocked_on_owner');
  assert.equal(fake.__get('workspaces/ws_one/action_items/act_one').status, 'open');
  assert.ok(fake.__get('workspaces/ws_one/task_open_locks/tsk_one'));
  const summary = await ws.readSummary();
  assert.equal(summary.counts.tasks, 1);
  assert.equal(summary.counts.open_action_items, 1);
  assert.equal(summary.counts.queue, 1);
  assert.equal(summary.queue[0].goal_id, miscId);
  const misc = await ws.getGoalRow(miscId);
  assert.equal(misc.counts.tasks_total, 1);
  assert.equal(misc.counts.items_open, 1);
  const events = await ws.listTaskEvents({ taskId: 'tsk_one', limit: 20 });
  assert.equal(events.filter((e) => e.type === 'task_created').length, 1);
  assert.equal(events.filter((e) => e.type === 'task_transitioned').length, 0);
  assert.equal(events.filter((e) => e.type === 'action_item_created').length, 1);

  const repeat = await ws.createTaskWithActionItem({
    taskId: 'tsk_two', itemId: 'act_two',
    taskFields: { ...base.taskFields, title: 'Duplicate task' },
    itemFields: { ...base.itemFields, headline: 'Duplicate ask' },
    actor: 'api', now,
  });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.deduped, true);
  assert.equal(repeat.action_item.id, 'act_one');
  assert.equal(repeat.task.id, 'tsk_one');
  assert.equal(fake.__get('workspaces/ws_one/tasks/tsk_two'), undefined);
  assert.equal(fake.__get('workspaces/ws_one/action_items/act_two'), undefined);
  assert.equal((await ws.readSummary()).counts.tasks, 1);

  // Answering works normally and moves the task to scheduled.
  const answered = await ws.answerActionItem('act_one', {
    answerText: 'option: Post it', answerOption: 'Post it', note: null, answeredBy: 'owner', now, kind: 'decision',
  });
  assert.equal(answered.task.state, 'scheduled');
  assert.equal((await ws.readSummary()).queue.length, 0);
});

test('Firestore: import keeps Misc, remaps to the stable id, and rejects a second is_misc goal', async () => {
  const { fake, store } = await setup();
  const data = {
    exported_at: '2026-12-24T00:00:00.000Z',
    version: 'test',
    goals: [
      {
        id: 'goal_misc_ws_old', title: 'Misc', outcome: 'Imported one-offs', status_note: 'kept',
        next_steps: null, context_ref: null, is_misc: true, state: 'active', owner_agent: null,
        target_date: null, created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'goal_real', title: 'Real', outcome: 'O', status_note: null, next_steps: null,
        context_ref: null, is_misc: false, state: 'active', owner_agent: null, target_date: null,
        created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z',
      },
    ],
    goal_events: [
      { id: 1, goal_id: 'goal_misc_ws_old', type: 'goal_created', actor: 'system', data: { title: 'Misc' }, created_at: '2026-12-01T00:00:00.000Z' },
      { id: 2, goal_id: 'goal_real', type: 'goal_created', actor: 'api', data: { title: 'Real' }, created_at: '2026-12-01T00:00:00.000Z' },
    ],
    tasks: [{
      id: 'tsk_imported', title: 'Imported one-off', outcome: null, acceptance: null,
      state: 'blocked_on_owner', project: null, goal_id: 'goal_misc_ws_old', parent_id: null,
      owner_agent: null, next_check_at: null, condition: null, timeout_at: null, needs_by: null,
      last_checked_at: null, links: [], action_item_id: 'act_imported', completed_at: null,
      created_by: 'api', created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z',
    }],
    action_items: [{
      id: 'act_imported', task_id: 'tsk_imported', goal_id: 'goal_misc_ws_old', headline: 'H',
      question: 'Q?', context: null, options: [], kind: 'info', recommendation: null,
      needs_by: null, if_missed: null, amount: null, links: [], dedupe_key: null, status: 'open',
      answer: null, answer_option: null, answer_note: null, answered_at: null, answered_by: null,
      deferred_until: null, drop_reason: null, queue_task_id: null, source: 'api', created_by: 'api',
      created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z',
    }],
    task_events: [], heartbeats: [],
  };
  assert.equal(validateExport(data).ok, true, validateExport(data).errors.join('; '));

  await store.importExportData({
    workspaceId: 'ws_import', workspaceName: 'Import', workspaceSlug: 'import',
    data, source: 'test.json', sourceHash: 'h', migrationId: 'misc_import', now: '2026-12-24T00:00:00.000Z',
  });
  const ws = store.forWorkspace('ws_import');
  const goals = await ws.listGoals();
  assert.equal(goals.filter((g) => g.is_misc).length, 1);
  const misc = goals.find((g) => g.is_misc);
  assert.equal(misc.id, 'goal_misc_ws_import');
  assert.equal(misc.outcome, 'Imported one-offs');
  assert.equal(misc.status_note, 'kept');
  const importedGoal = await ws.getGoalRow('goal_misc_ws_old');
  assert.equal(importedGoal, null);
  const task = await ws.getTaskRow('tsk_imported');
  assert.equal(task.goal_id, 'goal_misc_ws_import');
  const item = await ws.getActionItemRow('act_imported');
  assert.equal(item.goal_id, 'goal_misc_ws_import');
  const exported = await ws.exportData();
  assert.equal(exported.goals.filter((g) => g.is_misc).length, 1);
  assert.equal(exported.goals.map(goalOut).find((g) => g.is_misc).is_misc, true);

  // A bundle with two is_misc goals is rejected before any write.
  const dup = { ...data, goals: [...data.goals, { ...data.goals[0], id: 'goal_misc_second' }] };
  assert.equal(validateExport(dup).ok, false);
  assert.match(validateExport(dup).errors.join(' '), /more than one is_misc goal/);
  await assert.rejects(
    () => store.importExportData({
      workspaceId: 'ws_bad_misc', workspaceName: 'Bad', workspaceSlug: 'bad-misc',
      data: dup, source: 'dup.json', sourceHash: 'h', migrationId: 'bad_misc',
    }),
    (err) => err.code === 'misc_goal_conflict'
  );
  assert.equal(Object.keys(fake.__dump()).filter((k) => k.startsWith('workspaces/ws_bad_misc')).length, 0);
});

test('Firestore: legacy import without Misc keeps the auto-created Misc goal', async () => {
  const { store } = await setup();
  const data = {
    exported_at: '2026-12-24T00:00:00.000Z',
    version: 'test',
    goals: [{
      id: 'goal_legacy', title: 'Legacy', outcome: 'O', status_note: null, next_steps: null,
      context_ref: null, state: 'active', owner_agent: null, target_date: null,
      created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z',
    }],
    goal_events: [], tasks: [], action_items: [], task_events: [], heartbeats: [],
  };
  await store.importExportData({
    workspaceId: 'ws_legacy_import', workspaceName: 'Legacy', workspaceSlug: 'legacy-import',
    data, source: 'legacy.json', sourceHash: 'h', migrationId: 'legacy_import',
  });
  const ws = store.forWorkspace('ws_legacy_import');
  const goals = await ws.listGoals();
  assert.equal(goals.filter((g) => g.is_misc).length, 1);
  assert.equal(goals.find((g) => g.is_misc).id, 'goal_misc_ws_legacy_import');
  assert.ok(goals.find((g) => g.id === 'goal_legacy'));
  const summary = await ws.readSummary();
  assert.equal(summary.counts.goals, 2);
});
