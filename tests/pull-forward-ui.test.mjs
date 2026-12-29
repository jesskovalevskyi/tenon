// Pull forward mode UI helpers: exact copy, pinned line, event label, metrics.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PF_SWITCH_LABEL,
  PF_BLAST_RADIUS,
  PF_DISABLE_CONFIRM,
  isModeGoal,
  isLockedGoal,
  isSystemTask,
  movedList,
  startedEarlyCount,
  lastScanText,
  pinnedSummary,
  runSummaryLabel,
  pulledForwardEventLabel,
  leadTimeSeconds,
  formatDurationCompact,
  formatPercent,
  computeMetrics,
} from '../lib/pull-forward-ui.mjs';

test('copy constants match the spec', () => {
  assert.equal(PF_SWITCH_LABEL, 'Enable Pull forward mode (experimental)');
  assert.equal(
    PF_BLAST_RADIUS,
    'Creates a locked goal and a nightly scan. May start unblocked tasks earlier than scheduled, up to 5 a night, 1 per idle check-in. Never changes deadlines or blocked tasks.'
  );
  assert.equal(PF_DISABLE_CONFIRM, 'Stops the nightly scan and archives the locked goal. History stays.');
});

test('mode goal and system task detection', () => {
  assert.equal(isModeGoal({ kind: 'mode' }), true);
  assert.equal(isModeGoal({ system_key: 'pull_forward' }), true);
  assert.equal(isModeGoal({ kind: 'dated' }), false);
  assert.equal(isLockedGoal({ locked: true }), true);
  assert.equal(isLockedGoal({ kind: 'mode' }), true);
  assert.equal(isSystemTask({ system_key: 'pull_forward_scan' }), true);
  assert.equal(isSystemTask({ locked: true }), true);
  assert.equal(isSystemTask({ locked: false }), false);
});

test('pinned line reports last scan count with singular/plural and no-run state', () => {
  assert.equal(lastScanText(null), 'last scan: not yet');
  assert.equal(lastScanText({ moved: [] }), 'last scan: 0 tasks started early');
  assert.equal(lastScanText({ moved: [{ task_id: 'a' }] }), 'last scan: 1 task started early');
  assert.equal(
    pinnedSummary({ moved: [{ task_id: 'a' }, { task_id: 'b' }] }),
    'Pull forward · nightly at 03:00 · last scan: 2 tasks started early'
  );
});

test('moved lists tolerate JSON strings and count only objects', () => {
  const run = { moved: JSON.stringify([{ task_id: 'a', title: 'A' }, null, 'x']) };
  assert.equal(movedList(run).length, 1);
  assert.equal(startedEarlyCount(run), 1);
  assert.equal(movedList({ moved: 'not-json' }).length, 0);
  assert.equal(movedList(null).length, 0);
});

test('run summary names the trigger and count', () => {
  const run = {
    started_at: '2026-12-29T03:00:00Z',
    trigger: 'nightly',
    moved: [{ task_id: 'a' }],
  };
  assert.equal(runSummaryLabel(run), 'Dec 29, 03:00 · nightly · 1 task started early');
  assert.equal(runSummaryLabel({ ...run, trigger: 'idle_checkin' }), 'Dec 29, 03:00 · idle check-in · 1 task started early');
});

test('pulled-forward event label matches the spec format', () => {
  assert.equal(
    pulledForwardEventLabel({ from: '2026-03-04T09:00:00Z', to: '2026-03-02T03:00:00Z', at: '2026-03-02T03:00:00Z' }),
    'Pulled forward by Pull forward mode at 03:00, was Mar 4, now Mar 2'
  );
  assert.equal(
    pulledForwardEventLabel({ data: { from: '2026-03-04T09:00:00Z', to: '2026-03-02T03:00:00Z', at: '2026-03-02T03:00:00Z' } }),
    'Pulled forward by Pull forward mode at 03:00, was Mar 4, now Mar 2'
  );
});

test('lead time and duration formatting', () => {
  const moves = [
    { from: '2026-12-31T09:00:00Z', to: '2026-12-29T03:00:00Z' },
    { from: '2026-12-30T03:00:00Z', to: '2026-12-29T03:00:00Z' },
  ];
  assert.equal(leadTimeSeconds(moves), 2 * 86400 + 6 * 3600 + 86400);
  assert.equal(formatDurationCompact(2 * 86400 + 6 * 3600), '2d 6h');
  assert.equal(formatDurationCompact(5 * 3600 + 30 * 60), '5h 30m');
  assert.equal(formatDurationCompact(0), '0s');
  assert.equal(formatPercent(0.2), '20%');
  assert.equal(formatPercent(20), '20%');
});

test('metrics derive from run records, or use service-supplied metrics', () => {
  const now = Date.parse('2026-12-29T12:00:00Z');
  const runs = [
    {
      started_at: '2026-12-29T03:00:00Z',
      moved: [
        { task_id: 'a', from: '2026-12-31T03:00:00Z', to: '2026-12-29T03:00:00Z', bounced: true },
        { task_id: 'b', from: '2026-12-30T03:00:00Z', to: '2026-12-29T03:00:00Z' },
      ],
      goal_reports: [{ goal_id: 'g1', slack_days: 9 }, { goal_id: 'g2', slack_days: 7 }],
    },
    {
      started_at: '2026-12-20T03:00:00Z',
      moved: [{ task_id: 'old', from: '2026-12-25T03:00:00Z', to: '2026-12-20T03:00:00Z' }],
      goal_reports: [{ goal_id: 'g3', slack_days: 8 }],
    },
  ];
  const m = computeMetrics(runs, null, { now });
  assert.equal(m.tasks_moved, 2);
  assert.equal(m.lead_time_seconds, 3 * 86400);
  assert.equal(m.bounce_rate, 0.5);
  assert.equal(m.goals_with_slack, 2);
  const supplied = computeMetrics(runs, { tasks_moved: 9, lead_time_seconds: 100, bounce_rate: 0.1, goals_with_slack: 4 }, { now });
  assert.deepEqual(supplied, { tasks_moved: 9, lead_time_seconds: 100, bounce_rate: 0.1, goals_with_slack: 4 });
});
