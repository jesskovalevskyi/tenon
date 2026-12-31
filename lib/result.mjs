// Goal result resolver (landing v3, handoff §5).
//
// Reads the goal's metric binding, resolves the metric record (workspace-scoped first,
// then the root external_workspaces metric for main only) and returns the API result
// object. The HTML goal detail uses the same resolver.

import { METRIC_KEY_RE, METRIC_KEY_MAX, METRIC_LABEL_MAX } from './core.mjs';

export const RESULT_STALE_2H_MS = 2 * 60 * 60 * 1000;
export const RESULT_STALE_24H_MS = 24 * 60 * 60 * 1000;

function finiteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function goalMetricBinding(goal) {
  if (!goal) return null;
  const key = goal.metric_key;
  const label = goal.metric_label;
  const targetRaw = goal.metric_target;
  if (typeof key !== 'string' || key.length > METRIC_KEY_MAX || !METRIC_KEY_RE.test(key)) return null;
  if (typeof label !== 'string') return null;
  const trimmedLabel = label.trim();
  if (!trimmedLabel || trimmedLabel.length > METRIC_LABEL_MAX) return null;
  const target = typeof targetRaw === 'number' ? targetRaw : Number(targetRaw);
  if (targetRaw === null || targetRaw === undefined || !Number.isInteger(target) || target <= 0) return null;
  return { key, label: trimmedLabel, target };
}

function normalizeDaily(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const point of raw) {
    if (!point || typeof point !== 'object') continue;
    const date = typeof point.date === 'string' ? point.date : null;
    const value = finiteNumber(point.value);
    if (!date || value === null) continue;
    out.push({ date, value });
  }
  if (out.length === 0) return null;
  out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return out;
}

function isMainWorkspace(workspace, ws) {
  const slug = workspace && workspace.slug ? String(workspace.slug).toLowerCase() : '';
  const id = workspace && workspace.id ? String(workspace.id) : String(ws?.workspaceId || '');
  return slug === 'main' || id === 'main' || id === 'ws_main';
}

// Resolution order (handoff §5.2):
//   1. workspaces/{wid}/metrics/{metric_key}
//   2. only for main + external_workspaces: root metrics/external_workspaces
//   3. otherwise empty (null)
export async function resolveGoalResult(ws, goal, { workspace = null } = {}) {
  const binding = goalMetricBinding(goal);
  if (!binding) return null;

  let record = await ws.getMetricRecord(binding.key);
  let fromRoot = false;
  if (!record && binding.key === 'external_workspaces' && isMainWorkspace(workspace, ws)) {
    if (typeof ws.getRootMetric === 'function') {
      const root = await ws.getRootMetric(binding.key);
      if (root) {
        record = root;
        fromRoot = true;
      }
    }
  }
  if (!record) return null;

  const value = finiteNumber(record.value);
  if (value === null) return null;

  let daily = normalizeDaily(record.daily);
  if (fromRoot && typeof ws.listRootMetricDaily === 'function') {
    const rootDaily = await ws.listRootMetricDaily(binding.key);
    daily = normalizeDaily(rootDaily);
  }

  const state = value >= binding.target ? 'reached' : 'below_target';
  const computedAt = typeof record.computed_at === 'string' && record.computed_at
    ? record.computed_at
    : null;
  return {
    key: binding.key,
    label: binding.label,
    value,
    target: binding.target,
    reached_at: goal.metric_reached_at ?? null,
    computed_at: computedAt,
    source: record.source ?? null,
    demo: Boolean(record.demo),
    daily: daily && daily.length ? daily : null,
    state,
  };
}

// Returns '24h', '2h' or null. Missing or unparseable computed_at is treated as 24h stale.
export function resultStaleLevel(computedAt, nowMs = Date.now()) {
  const t = typeof computedAt === 'string' ? Date.parse(computedAt) : NaN;
  if (!computedAt || Number.isNaN(t)) return '24h';
  const age = nowMs - t;
  if (age > RESULT_STALE_24H_MS) return '24h';
  if (age > RESULT_STALE_2H_MS) return '2h';
  return null;
}
