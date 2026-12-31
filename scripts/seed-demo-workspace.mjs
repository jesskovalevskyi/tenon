#!/usr/bin/env node
// One-off landing v3 demo seed (handoff §4.6/§4.7).
//
// Seeds the demo workspace through the store layer with explicit `now` per event so
// task, action-item and goal events carry historical timestamps. Refuses to run unless
// the resolved workspace slug is exactly `demo`; never touches `main`; never writes the
// root metrics/external_workspaces or metrics/external_workspaces_daily documents.
//
// Stages follow the capture sequence (§3.1):
//   s1  goal active + 18 scheduled tasks, no metric record
//   s2  16 tasks done (Dec 8, 10, 16 batches)
//   s3  + the one open decision on task 17 (task blocked_on_owner)
//   s4  decision answered, all 18 tasks done, goal done, demo metric record
// Default stage: s4. Re-running a stage is idempotent; use --reset to wipe and re-seed
// the demo workspace (workspace-scoped tenant data only; slug demo only).

import { pathToFileURL } from 'node:url';
import { newId, nowIso } from '../lib/core.mjs';
import { createSqliteStore } from '../lib/store-sqlite.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';

export const DEMO_SLUG = 'demo';
export const SEED_ACTOR = 'demo-seed';
export const SEED_GOAL_TITLE = 'Get 2,000 customers by end of year';
export const SEED_GOAL_OUTCOME = '2,000 external customers (unique external workspace owners) by 2026-12-31. Source: external workspaces metric.';
export const STATUS_NOTE_S1 = 'Launch work in flight. 18 tasks across six teams.';
export const STATUS_NOTE_S4 = 'Reached 2,000 customers on 18 Dec 2026.';
export const SEED_NEXT_STEPS = 'Launch the pricing page, publish the partner posts, ship signup attribution.';

export const GOAL_CREATED_AT = '2026-12-07T09:00:00Z';
export const TASK_CREATED_AT = '2026-12-07T09:00:00Z';
export const DECISION_CREATED_AT = '2026-12-16T17:30:00Z';
export const DECISION_ANSWERED_AT = '2026-12-17T14:10:00Z';
export const GOAL_CLOSED_AT = '2026-12-18T11:10:00Z';
export const METRIC_COMPUTED_AT = '2026-12-30T14:55:00Z';

export const SEED_TASKS = [
  {
    n: 1, title: 'Publish the pricing page', owner: 'Kit', completedAt: '2026-12-08T09:10:00Z',
    acceptance: 'Page live with $29/$39/$49 tiers; 200 at 1440 and 390.',
    evidence: { url: 'https://tenon.page/pricing', verifier: 'Vera' },
  },
  {
    n: 2, title: 'Fix the signup redirect', owner: 'Kit', completedAt: '2026-12-08T10:05:00Z',
    acceptance: '/signup → tasks.tenon.page/signup 200.',
    evidence: { url: 'https://tasks.tenon.page/signup', verifier: 'Vera' },
  },
  {
    n: 3, title: 'Add the landing CTA event', owner: 'Kit', completedAt: '2026-12-08T11:20:00Z',
    acceptance: '`landing_cta` fires with `event_category` and `link_url`.',
    evidence: { event: 'landing_cta', verifier: 'Suds' },
  },
  {
    n: 4, title: 'Review the landing copy', owner: 'Suds', completedAt: '2026-12-08T14:00:00Z',
    acceptance: 'Copy matches this handoff, section 2.',
    evidence: { doc: 'landing v3 build handoff', verifier: 'Mira' },
  },
  {
    n: 5, title: 'QA the pricing page', owner: 'Vera', completedAt: '2026-12-08T16:30:00Z',
    acceptance: '1440 and 390, 0 console errors, CTAs 200.',
    evidence: { viewports: ['1440', '390'], verifier: 'Vera' },
  },
  {
    n: 6, title: 'Send 10 partner invites', owner: 'Jessica', completedAt: '2026-12-10T09:15:00Z',
    acceptance: '10 invites sent and logged.',
    evidence: { sent: 10, verifier: 'Tally' },
  },
  {
    n: 7, title: 'Write the launch email', owner: 'Writer', completedAt: '2026-12-10T10:40:00Z',
    acceptance: 'Draft approved.',
    evidence: { draft: 'launch-email-v1', verifier: 'Suds' },
  },
  {
    n: 8, title: 'Ship the import crew prompt', owner: 'Quinn', completedAt: '2026-12-10T13:05:00Z',
    acceptance: '`skill.md` includes the exact prompt.',
    evidence: { url: 'https://tenon.page/skill.md', verifier: 'Suds' },
  },
  {
    n: 9, title: 'Set up the daily workspace snapshot', owner: 'Otto', completedAt: '2026-12-10T15:20:00Z',
    acceptance: 'Daily snapshot runs at 00:00 UTC.',
    evidence: { job: 'external-workspaces-daily', verifier: 'Nimbus' },
  },
  {
    n: 10, title: 'Draft the partner post copy', owner: 'Writer', completedAt: '2026-12-10T17:00:00Z',
    acceptance: 'Three posts drafted.',
    evidence: { draft: 'partner-posts-v1', verifier: 'Suds' },
  },
  {
    n: 11, title: 'Publish the partner posts', owner: 'Writer', completedAt: '2026-12-16T09:05:00Z',
    acceptance: 'Three posts live.',
    evidence: { posts: 3, verifier: 'Jessica' },
  },
  {
    n: 12, title: 'Add signup attribution', owner: 'Bob', completedAt: '2026-12-16T10:10:00Z',
    acceptance: 'Signup records `utm_source` and referrer.',
    evidence: { field: 'signup_attribution', verifier: 'Vera' },
  },
  {
    n: 13, title: 'Review pricing claims with legal', owner: 'Marlow', completedAt: '2026-12-16T11:30:00Z',
    acceptance: 'No unverified claims.',
    evidence: { review: 'pricing-claims', verifier: 'Suds' },
  },
  {
    n: 14, title: 'Set the launch budget', owner: 'Tally', completedAt: '2026-12-16T13:45:00Z',
    acceptance: 'Budget $500.',
    evidence: { amount: 500, verifier: 'Jessica' },
  },
  {
    n: 15, title: 'Load the pricing context pack', owner: 'Suds', completedAt: '2026-12-16T15:10:00Z',
    acceptance: 'Context pack linked to the goal.',
    evidence: { context_ref: 'demo/pricing', verifier: 'Quinn' },
  },
  {
    n: 16, title: 'Configure the launch landing variant', owner: 'Kit', completedAt: '2026-12-16T16:25:00Z',
    acceptance: 'Variant B live, 50/50.',
    evidence: { variant: 'B', verifier: 'Vera' },
  },
  {
    n: 17, title: 'Choose launch channels', owner: 'Jessica', completedAt: '2026-12-17T14:20:00Z',
    acceptance: 'Action item answered "Reddit and warm intros".',
    evidence: { action_item: 'Approve the launch channel mix', answer: 'Reddit and warm intros', verifier: 'Suds' },
    needsBy: '2026-12-17T17:00:00Z',
  },
  {
    n: 18, title: 'Verify the 2,000-customer count', owner: 'Tally', completedAt: '2026-12-18T11:05:00Z',
    acceptance: 'Count 2,000 matches the demo metric record.',
    evidence: { count: 2000, verifier: 'Vera' },
  },
];

export const SEED_DECISION = {
  kind: 'decision',
  headline: 'Approve the launch channel mix',
  question: 'Approve the launch channel mix',
  context: 'Three launch paths for the final two weeks. Recommendation: Reddit and warm intros.',
  options: [
    { key: 'reddit_warm', label: 'Reddit and warm intros', recommended: true },
    { key: 'show_hn', label: 'Show HN first' },
    { key: 'product_hunt', label: 'Product Hunt first' },
  ],
  recommendation: 'Reddit and warm intros',
  needs_by: '2026-12-17T17:00:00Z',
  if_missed: 'Ship with Reddit and warm intros.',
  links: '[]',
  source: 'pm-demo-seed',
  dedupeKey: 'demo-launch-channel-mix',
  answerOption: 'reddit_warm',
  answerText: 'option: reddit_warm',
  answerNote: 'Approved.',
  answeredBy: 'Slava',
};

const NEEDS_BY_DEFAULT = '2026-12-31T23:59:00Z';
const PROTECTED_IDS = new Set(['main', 'ws_main', 'ws_default', 'wf_default']);

export function parseArgs(argv) {
  const out = {
    store: process.env.TENON_STORE === 'firestore' ? 'firestore' : 'sqlite',
    db: process.env.TASKS_DB || './tasks.sqlite',
    workspace: 'demo',
    stage: 's4',
    reset: false,
    project: process.env.TENON_FIRESTORE_PROJECT || null,
    database: process.env.TENON_FIRESTORE_DATABASE || '(default)',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--reset') out.reset = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg.startsWith('--')) {
      const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      i += 1;
      out[key] = value;
    }
  }
  return out;
}

function assertDemoWorkspace(workspace) {
  if (!workspace) throw new Error('demo workspace not found; create it first');
  const slug = String(workspace.slug || '').toLowerCase();
  const id = String(workspace.id || '');
  if (slug === 'main' || PROTECTED_IDS.has(id)) {
    throw new Error(`refusing to seed protected workspace (${id || slug})`);
  }
  if (slug !== DEMO_SLUG) {
    throw new Error(`refusing to seed workspace "${workspace.slug}" (slug must be "${DEMO_SLUG}")`);
  }
}

function taskFields(spec, goalId) {
  return {
    title: spec.title,
    outcome: null,
    acceptance: spec.acceptance,
    state: 'scheduled',
    project: null,
    goal_id: goalId,
    parent_id: null,
    owner_agent: spec.owner,
    priority: 'medium',
    next_check_at: spec.needsBy || NEEDS_BY_DEFAULT,
    condition: null,
    timeout_at: null,
    needs_by: spec.needsBy || NEEDS_BY_DEFAULT,
    links: '[]',
    last_checked_at: null,
    recurring: 0,
    system_key: null,
    locked: 0,
    created_by: SEED_ACTOR,
  };
}

async function findOrCreateGoal(ws, log) {
  const goals = await ws.listGoals();
  const existing = goals.find((g) => g.title === SEED_GOAL_TITLE && !g.is_misc);
  if (existing) return { goal: existing, created: false };
  const id = newId('goal');
  const goal = await ws.createGoal({
    id,
    title: SEED_GOAL_TITLE,
    outcome: SEED_GOAL_OUTCOME,
    status_note: STATUS_NOTE_S1,
    next_steps: SEED_NEXT_STEPS,
    context_ref: null,
    is_misc: false,
    state: 'active',
    owner_agent: 'Jessica',
    target_date: '2026-12-31',
    kind: 'dated',
    metric_key: 'external_workspaces',
    metric_label: 'customers',
    metric_target: 2000,
    metric_reached_at: null,
    actor: SEED_ACTOR,
    now: GOAL_CREATED_AT,
  });
  log(`created goal ${id}`);
  return { goal, created: true };
}

async function ensureTasks(ws, goalId, log) {
  const rows = await ws.listTasksByGoal(goalId);
  const byTitle = new Map(rows.map((r) => [r.title, r]));
  const out = new Map();
  for (const spec of SEED_TASKS) {
    let row = byTitle.get(spec.title);
    if (!row) {
      const id = newId('tsk');
      row = await ws.createTask({
        id,
        fields: taskFields(spec, goalId),
        actor: SEED_ACTOR,
        now: TASK_CREATED_AT,
      });
      log(`created task ${spec.n} ${id}`);
    }
    out.set(spec.n, row);
  }
  return out;
}

async function ensureDecision(ws, task17, log) {
  const items = await ws.listActionItemsByTask(task17.id);
  const existing = items.find((i) => i.dedupe_key === SEED_DECISION.dedupeKey);
  if (existing) return existing;
  const result = await ws.createActionItem(task17.id, {
    id: newId('act'),
    headline: SEED_DECISION.headline,
    question: SEED_DECISION.question,
    context: SEED_DECISION.context,
    options: JSON.stringify(SEED_DECISION.options),
    kind: SEED_DECISION.kind,
    recommendation: SEED_DECISION.recommendation,
    needs_by: SEED_DECISION.needs_by,
    if_missed: SEED_DECISION.if_missed,
    links: SEED_DECISION.links,
    dedupeKey: SEED_DECISION.dedupeKey,
    source: SEED_DECISION.source,
    actor: SEED_ACTOR,
    now: DECISION_CREATED_AT,
  });
  log(`created decision ${result.action_item.id}`);
  return result.action_item;
}

async function resetDemoWorkspace(store, workspace, log) {
  const members = await store.listMembers(workspace.id);
  const owner = (members || []).find((m) => String(m.role || '').toLowerCase() === 'owner');
  const ownerUserId = owner ? (owner.user_id || owner.id) : null;
  const now = nowIso();
  await store.deleteWorkspace(workspace.id, { actor: SEED_ACTOR, now });
  await store.createWorkspace({
    id: workspace.id,
    name: workspace.name,
    slug: workspace.slug,
    createdBy: SEED_ACTOR,
    ownerUserId,
    now,
  });
  log(`reset demo workspace ${workspace.id}`);
  return store.resolveWorkspace(workspace.id);
}

export async function seedDemoWorkspace({ store, workspaceRef = 'demo', stage = 's4', reset = false, log = () => {} } = {}) {
  if (!['s1', 's2', 's3', 's4'].includes(stage)) {
    throw new Error(`unknown stage: ${stage} (use s1, s2, s3 or s4)`);
  }
  let workspace = await store.resolveWorkspace(workspaceRef);
  assertDemoWorkspace(workspace);
  if (reset) {
    workspace = await resetDemoWorkspace(store, workspace, log);
    assertDemoWorkspace(workspace);
  }
  const ws = store.forWorkspace(workspace.id);

  const { goal: createdGoal } = await findOrCreateGoal(ws, log);
  const goal = await ws.getGoalRow(createdGoal.id);
  const tasks = await ensureTasks(ws, goal.id, log);

  const doneThrough = stage === 's1' ? 0 : (stage === 's2' || stage === 's3' ? 16 : 18);
  const currentlyDone = (await ws.listTasksByGoal(goal.id))
    .filter((t) => t.state === 'done').length;
  if (currentlyDone > doneThrough) {
    throw new Error(
      `demo workspace is already past stage ${stage} (${currentlyDone} tasks done); use --reset`,
    );
  }

  // Complete the Dec 8/10/16 batches (tasks 1-16). Tasks 17/18 are completed at s4,
  // after the decision is answered, so the event timestamps stay in order.
  for (const spec of SEED_TASKS) {
    if (spec.n > Math.min(doneThrough, 16)) continue;
    const row = await ws.getTaskRow(tasks.get(spec.n).id);
    if (row.state === 'done') continue;
    await ws.transitionTask(row.id, {
      target: 'done',
      actor: SEED_ACTOR,
      evidence: spec.evidence,
      now: spec.completedAt,
    });
    log(`completed task ${spec.n}`);
  }

  let decision = null;
  if (stage === 's3' || stage === 's4') {
    decision = await ensureDecision(ws, tasks.get(17), log);
  } else {
    const items = await ws.listActionItemsByGoal(goal.id);
    if (items.length > 0) {
      throw new Error(`demo workspace already has action items; use --reset for stage ${stage}`);
    }
  }

  if (stage === 's4') {
    if (decision.status === 'open' || decision.status === 'deferred') {
      await ws.answerActionItem(decision.id, {
        answerText: SEED_DECISION.answerText,
        answerOption: SEED_DECISION.answerOption,
        note: SEED_DECISION.answerNote,
        answeredBy: SEED_DECISION.answeredBy,
        now: DECISION_ANSWERED_AT,
        kind: SEED_DECISION.kind,
      });
      log(`answered decision ${decision.id}`);
    }
    // Task 17 is now scheduled after the answer; complete it at 14:20.
    for (const n of [17, 18]) {
      const spec = SEED_TASKS.find((t) => t.n === n);
      const row = await ws.getTaskRow(tasks.get(n).id);
      if (row.state === 'done') continue;
      await ws.transitionTask(row.id, {
        target: 'done',
        actor: SEED_ACTOR,
        evidence: spec.evidence,
        now: spec.completedAt,
      });
      log(`completed task ${n}`);
    }
    const current = await ws.getGoalRow(goal.id);
    if (current.state !== 'done' || current.status_note !== STATUS_NOTE_S4
        || current.metric_reached_at !== '2026-12-18'
        || current.metric_key !== 'external_workspaces'
        || current.metric_label !== 'customers'
        || Number(current.metric_target) !== 2000) {
      const set = {
        status_note: STATUS_NOTE_S4,
        state: 'done',
        metric_key: 'external_workspaces',
        metric_label: 'customers',
        metric_target: 2000,
        metric_reached_at: current.metric_reached_at || '2026-12-18',
      };
      const stateChange = current.state !== 'done' ? { from: current.state, to: 'done' } : null;
      await ws.patchGoal(goal.id, {
        set,
        stateChange,
        actor: SEED_ACTOR,
        now: GOAL_CLOSED_AT,
      });
      log(`closed goal ${goal.id}`);
    }
    await ws.putMetricRecord({
      key: 'external_workspaces',
      value: 2000,
      computed_at: METRIC_COMPUTED_AT,
      source: 'demo_seed',
      demo: true,
      daily: null,
      label: 'customers',
      target: 2000,
      reached_at: '2026-12-18',
      now: METRIC_COMPUTED_AT,
    });
    log('wrote demo metric record workspaces/demo/metrics/external_workspaces');
  } else {
    // Earlier stages must not carry a metric record.
    const existingMetric = await ws.getMetricRecord('external_workspaces');
    if (existingMetric) {
      throw new Error(`demo workspace already has a metric record; use --reset for stage ${stage}`);
    }
  }

  return {
    workspace: { id: workspace.id, slug: workspace.slug },
    goal_id: goal.id,
    stage,
    task_ids: Object.fromEntries([...tasks.entries()].map(([n, row]) => [n, row.id])),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`Usage: node scripts/seed-demo-workspace.mjs [options]
  --store sqlite|firestore   Store kind (default sqlite)
  --db <path>                SQLite database path (default ./tasks.sqlite)
  --workspace <slug>         Workspace slug; must resolve to demo (default demo)
  --stage s1|s2|s3|s4        Capture stage to seed (default s4)
  --reset                    Reset the demo workspace, then seed the stage
  --firestore-project <id>   GCP project for Firestore
  --firestore-database <id>  Named Firestore database (default (default))`);
    process.exit(0);
  }
  const store = args.store === 'firestore'
    ? createFirestoreStore({ projectId: args.project, databaseId: args.database })
    : createSqliteStore({ dbPath: args.db });
  await store.init();
  try {
    const result = await seedDemoWorkspace({
      store,
      workspaceRef: args.workspace,
      stage: args.stage,
      reset: args.reset,
      log: (line) => console.log(`[seed-demo] ${line}`),
    });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
