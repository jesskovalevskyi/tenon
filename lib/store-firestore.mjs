// Firestore storage adapter for Tenon (spec v2 §5).
//
// Data model: every tenant document lives under workspaces/{workspaceId}/...; lock documents
// enforce uniqueness (slugs, user_emails, invite_locks, action_item_locks, task_open_locks);
// workspaces/{wid}/state/summary is the denormalized read model and is updated in the same
// transaction as each mutation. Document IDs preserve existing task/goal/action-item ids.
//
// The client is injectable: production lazily loads @google-cloud/firestore (Admin SDK, ADC),
// tests pass an in-memory fake implementing the same surface.

import {
  HttpError,
  STATES,
  GOAL_STATES,
  TERMINAL_STATES,
  IN_PROGRESS_STATE_SET,
  TRANSITIONS,
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_SLUG,
  SUMMARY_QUEUE_CAP,
  SUMMARY_GOALS_CAP,
  nowIso,
  newId,
  sha256Hex,
  parseJson,
  hasEvidence,
  derivedNextStepsText,
  actionItemOut,
  heartbeatStatusFromRow,
  emptyGoalCounts,
  emptySummaryCounts,
  adjustGoalCountsForTask,
  adjustGoalCountsForItem,
  adjustSummaryCountsForTask,
  adjustSummaryCountsForGoal,
  adjustSummaryCountsForItem,
} from './core.mjs';

const TS_FIELDS = new Set([
  'created_at', 'updated_at', 'next_check_at', 'timeout_at', 'needs_by', 'last_checked_at',
  'answered_at', 'deferred_until', 'ran_at', 'accepted_at', 'revoked_at', 'last_login_at',
  'last_seen_at', 'expires_at', 'used_at', 'applied_at', 'last_used_at',
]);
const JSON_FIELDS = new Set(['condition', 'links', 'options', 'detail', 'data']);

const TASK_COLUMNS = [
  'id', 'title', 'outcome', 'acceptance', 'state', 'project', 'goal_id', 'owner_agent',
  'next_check_at', 'condition', 'timeout_at', 'needs_by', 'last_checked_at', 'links',
  'action_item_id', 'created_by', 'created_at', 'updated_at',
];
const GOAL_COLUMNS = [
  'id', 'title', 'outcome', 'status_note', 'next_steps', 'state', 'owner_agent', 'target_date',
  'counts', 'created_at', 'updated_at',
];
const ITEM_COLUMNS = [
  'id', 'task_id', 'headline', 'question', 'context', 'options', 'kind', 'recommendation',
  'needs_by', 'if_missed', 'amount', 'links', 'dedupe_key', 'status', 'answer', 'answer_option',
  'answer_note', 'answered_at', 'answered_by', 'deferred_until', 'drop_reason', 'queue_task_id',
  'source', 'created_by', 'created_at', 'updated_at',
];
const EVENT_COLUMNS = ['id', 'task_id', 'action_item_id', 'type', 'actor', 'data', 'created_at', 'workspace_id', 'legacy_id'];
const HEARTBEAT_COLUMNS = ['id', 'ran_at', 'tasks_checked', 'transitions', 'items_created', 'errors', 'detail', 'note', 'source'];

const COLUMNS = {
  task: TASK_COLUMNS,
  goal: GOAL_COLUMNS,
  item: ITEM_COLUMNS,
  event: EVENT_COLUMNS,
  heartbeat: HEARTBEAT_COLUMNS,
};

let clientFactoryOverride = null;

// Test hook: register an in-memory client factory before importing server.mjs with
// TENON_STORE=firestore.
export function setFirestoreClientFactory(fn) {
  clientFactoryOverride = fn;
}

function toFsTimestamp(client, iso) {
  if (iso === null || iso === undefined) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return client.Timestamp.fromDate(d);
}

function fromFsTimestamp(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return new Date(v).toISOString();
  if (typeof v.toDate === 'function') return v.toDate().toISOString();
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

function toFsDeep(client, value) {
  if (value === null || value === undefined) return value ?? null;
  if (Array.isArray(value)) return value.map((v) => toFsDeep(client, v));
  if (typeof value === 'object') {
    if (typeof value.toDate === 'function') return value;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (TS_FIELDS.has(k)) out[k] = toFsTimestamp(client, v);
      else out[k] = toFsDeep(client, v);
    }
    return out;
  }
  return value;
}

function fromFsDeep(value) {
  if (value === null || value === undefined) return value ?? null;
  if (Array.isArray(value)) return value.map(fromFsDeep);
  if (typeof value === 'object') {
    if (typeof value.toDate === 'function') return value.toDate().toISOString();
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = fromFsDeep(v);
    return out;
  }
  return value;
}

function rowToDoc(client, kind, row) {
  const out = {};
  for (const key of COLUMNS[kind]) {
    if (key === 'id') continue;
    if (!Object.prototype.hasOwnProperty.call(row, key)) continue;
    const v = row[key];
    if (v === undefined) continue;
    if (JSON_FIELDS.has(key)) {
      if (v === null) {
        out[key] = (key === 'links' || key === 'options') ? [] : null;
      } else {
        out[key] = parseJson(v, (key === 'links' || key === 'options') ? [] : null);
      }
    } else if (TS_FIELDS.has(key)) {
      out[key] = toFsTimestamp(client, v);
    } else {
      out[key] = v;
    }
  }
  return out;
}

function docToRow(kind, id, data) {
  const row = {};
  for (const key of COLUMNS[kind]) row[key] = null;
  row.id = id;
  if (kind === 'task' || kind === 'item') {
    if (row.links === null) row.links = '[]';
  }
  if (kind === 'item') row.options = '[]';
  for (const [key, value] of Object.entries(data || {})) {
    if (key === 'id') continue;
    if (JSON_FIELDS.has(key)) {
      row[key] = value === null || value === undefined ? null : (typeof value === 'string' ? value : JSON.stringify(value));
    } else if (TS_FIELDS.has(key)) {
      row[key] = fromFsTimestamp(value);
    } else {
      row[key] = value;
    }
  }
  if (kind === 'goal' && (row.counts === null || row.counts === undefined)) row.counts = emptyGoalCounts();
  return row;
}

function docToSummary(data) {
  const out = fromFsDeep(data);
  out.counts = { ...emptySummaryCounts(), ...(out.counts || {}) };
  out.queue = Array.isArray(out.queue) ? out.queue : [];
  out.goals = Array.isArray(out.goals) ? out.goals : [];
  return out;
}

function summaryToDoc(client, summary) {
  const out = toFsDeep(client, summary);
  return out;
}

function summaryQueueEntry(itemRow, taskRow) {
  return {
    ...itemRow,
    task_title: taskRow.title,
    project: taskRow.project,
    owner_agent: taskRow.owner_agent,
    task_state: taskRow.state,
  };
}

function sortQueueEntries(entries, nowMs = Date.now()) {
  return [...entries].sort((a, b) => {
    const aOver = a.needs_by && Date.parse(a.needs_by) < nowMs ? 0 : 1;
    const bOver = b.needs_by && Date.parse(b.needs_by) < nowMs ? 0 : 1;
    if (aOver !== bOver) return aOver - bOver;
    const aHas = a.needs_by ? 0 : 1;
    const bHas = b.needs_by ? 0 : 1;
    if (aHas !== bHas) return aHas - bHas;
    if (a.needs_by && b.needs_by && a.needs_by !== b.needs_by) return a.needs_by < b.needs_by ? -1 : 1;
    return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0;
  });
}

function stateRank(state) {
  return { blocked_on_owner: 0, scheduled: 1, waiting_on_condition: 2 }[state] ?? 3;
}

function goalEntryFromRow(goalRow, derived, source) {
  const counts = goalRow.counts || emptyGoalCounts();
  return {
    id: goalRow.id,
    title: goalRow.title,
    outcome: goalRow.outcome,
    status_note: goalRow.status_note,
    next_steps_effective: source === 'explicit' ? goalRow.next_steps : (source === 'derived' ? derived : null),
    next_steps_source: source,
    state: goalRow.state,
    owner_agent: goalRow.owner_agent,
    target_date: goalRow.target_date,
    counts,
    blocked_count: counts.items_open || 0,
    updated_at: goalRow.updated_at,
  };
}

function sortGoalEntries(entries) {
  return [...entries].sort((a, b) => {
    const sr = (s) => ({ active: 0, paused: 1, done: 2 }[s] ?? 3);
    if (sr(a.state) !== sr(b.state)) return sr(a.state) - sr(b.state);
    const at = a.target_date || '9999-99-99';
    const bt = b.target_date || '9999-99-99';
    if (at !== bt) return at < bt ? -1 : 1;
    const au = a.updated_at || '';
    const bu = b.updated_at || '';
    return au < bu ? 1 : au > bu ? -1 : 0;
  });
}

function applyTaskDeltaToGoalCounts(counts, before, after) {
  let c = counts || emptyGoalCounts();
  if (before) c = adjustGoalCountsForTask({ ...c }, before, -1);
  if (after) c = adjustGoalCountsForTask({ ...c }, after, 1);
  return c;
}

function applyItemDeltaToGoalCounts(counts, before, after) {
  let c = counts || emptyGoalCounts();
  if (before) c = adjustGoalCountsForItem({ ...c }, before, -1);
  if (after) c = adjustGoalCountsForItem({ ...c }, after, 1);
  return c;
}

function isQueueEligible(item, task) {
  return Boolean(item && item.status === 'open' && task && task.state === 'blocked_on_owner');
}

export async function createFirestoreStore({
  projectId = null,
  workspaceId = DEFAULT_WORKSPACE_ID,
  staleAfterMinutes = 30,
  client = null,
} = {}) {
  if (!client) {
    if (clientFactoryOverride) {
      client = await clientFactoryOverride({ projectId });
    } else {
      if (!projectId) {
        throw new Error('TENON_FIRESTORE_PROJECT is required when TENON_STORE=firestore');
      }
      const mod = await import('@google-cloud/firestore');
      const db = new mod.Firestore({ projectId });
      client = { db, FieldValue: mod.FieldValue, Timestamp: mod.Timestamp };
    }
  }
  const db = client.db || client;
  const FieldValue = client.FieldValue || db.FieldValue;
  const Timestamp = client.Timestamp || db.Timestamp;
  const fsClient = { db, FieldValue, Timestamp };

  const refFor = (path) => {
    const parts = path.split('/');
    const id = parts.pop();
    return db.collection(parts.join('/')).doc(id);
  };

  async function readDoc(tx, path) {
    const ref = refFor(path);
    const snap = tx ? await tx.get(ref) : await ref.get();
    if (!snap.exists) return null;
    return { id: snap.id, data: snap.data() };
  }

  async function queryDocs(tx, query) {
    const snap = tx ? await tx.get(query) : await query.get();
    return snap.docs.map((d) => ({ id: d.id, data: d.data() }));
  }

  const paths = {
    workspace: (wid) => `workspaces/${wid}`,
    member: (wid, uid) => `workspaces/${wid}/members/${uid}`,
    invite: (wid, iid) => `workspaces/${wid}/invites/${iid}`,
    inviteLock: (wid, emailHash) => `workspaces/${wid}/invite_locks/${emailHash}`,
    goal: (wid, id) => `workspaces/${wid}/goals/${id}`,
    task: (wid, id) => `workspaces/${wid}/tasks/${id}`,
    item: (wid, id) => `workspaces/${wid}/action_items/${id}`,
    itemLock: (wid, hash) => `workspaces/${wid}/action_item_locks/${hash}`,
    taskOpenLock: (wid, taskId) => `workspaces/${wid}/task_open_locks/${taskId}`,
    taskEvent: (wid, id) => `workspaces/${wid}/task_events/${id}`,
    goalEvent: (wid, id) => `workspaces/${wid}/goal_events/${id}`,
    heartbeat: (wid, id) => `workspaces/${wid}/heartbeats/${id}`,
    summary: (wid) => `workspaces/${wid}/state/summary`,
    slug: (slug) => `slugs/${slug}`,
    userEmail: (email) => `user_emails/${email}`,
    apiKey: (id) => `api_keys/${id}`,
  };

  const col = {
    goals: (wid) => db.collection(`workspaces/${wid}/goals`),
    tasks: (wid) => db.collection(`workspaces/${wid}/tasks`),
    items: (wid) => db.collection(`workspaces/${wid}/action_items`),
    taskEvents: (wid) => db.collection(`workspaces/${wid}/task_events`),
    goalEvents: (wid) => db.collection(`workspaces/${wid}/goal_events`),
    heartbeats: (wid) => db.collection(`workspaces/${wid}/heartbeats`),
    members: (wid) => db.collection(`workspaces/${wid}/members`),
    invites: (wid) => db.collection(`workspaces/${wid}/invites`),
    apiKeys: () => db.collection('api_keys'),
  };

  // -------------------------------------------------------------------------
  // Workspace-scoped store
  // -------------------------------------------------------------------------

  function makeWorkspaceStore(wid) {
    let lastReopenCheck = 0;

    async function readWorkspaceRaw(tx) {
      return readDoc(tx, paths.workspace(wid));
    }

    async function readSummary(tx) {
      const raw = await readDoc(tx, paths.summary(wid));
      if (raw) return docToSummary(raw.data);
      const wsRaw = await readWorkspaceRaw(tx);
      const ws = wsRaw ? { id: wid, ...wsRaw.data } : { id: wid, name: wid, slug: wid };
      return {
        workspace: { id: ws.id, name: ws.name, slug: ws.slug },
        version: 0,
        updated_at: null,
        heartbeat: null,
        counts: emptySummaryCounts(),
        queue: [],
        goals: [],
      };
    }

    function writeSummary(tx, summary, now) {
      summary.version = (summary.version || 0) + 1;
      summary.updated_at = now;
      summary.counts.queue = summary.queue.length;
      tx.set(refFor(paths.summary(wid)), summaryToDoc(fsClient, summary));
    }

    async function readGoalDerived(tx, goalId, extraTasks = []) {
      if (!goalId) return null;
      const goalRaw = await readDoc(tx, paths.goal(wid, goalId));
      const goalRow = goalRaw ? docToRow('goal', goalRaw.id, goalRaw.data) : null;
      const taskDocs = await queryDocs(tx, col.tasks(wid).where('goal_id', '==', goalId));
      const taskRows = taskDocs.map((d) => docToRow('task', d.id, d.data));
      for (const t of extraTasks) {
        if (t && t.goal_id === goalId && !taskRows.some((r) => r.id === t.id)) taskRows.push(t);
      }
      const candidates = taskRows
        .filter((t) => IN_PROGRESS_STATE_SET.has(t.state))
        .sort((a, b) => {
          const ar = a.state === 'blocked_on_owner' ? 0 : 1;
          const br = b.state === 'blocked_on_owner' ? 0 : 1;
          if (ar !== br) return ar - br;
          const an = a.next_check_at ? 0 : 1;
          const bn = b.next_check_at ? 0 : 1;
          if (an !== bn) return an - bn;
          if (a.next_check_at && b.next_check_at && a.next_check_at !== b.next_check_at) {
            return a.next_check_at < b.next_check_at ? -1 : 1;
          }
          return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0;
        })
        .slice(0, 2);
      for (const t of candidates) {
        if (t.state === 'blocked_on_owner' && t.action_item_id) {
          const itemRaw = await readDoc(tx, paths.item(wid, t.action_item_id));
          if (itemRaw) {
            const itemRow = docToRow('item', itemRaw.id, itemRaw.data);
            if (itemRow.status === 'open' || itemRow.status === 'deferred') {
              t.item_headline = itemRow.headline;
              t.item_needs_by = itemRow.needs_by;
            }
          }
        }
      }
      return { goalRaw, goalRow, taskRows, derivedRows: candidates };
    }

    function derivedFor(goalRow, derivedRows) {
      const explicit = typeof goalRow.next_steps === 'string' ? goalRow.next_steps.trim() : '';
      if (explicit) return { text: explicit, source: 'explicit' };
      const text = derivedNextStepsText(derivedRows);
      if (text) return { text, source: 'derived' };
      return { text: null, source: 'none' };
    }

    function updateGoalEntry(summary, goalRow, derivedRows) {
      if (!goalRow) return;
      const { text, source } = derivedFor(goalRow, derivedRows || []);
      const entry = goalEntryFromRow(goalRow, text, source);
      const idx = summary.goals.findIndex((g) => g.id === goalRow.id);
      if (idx >= 0) summary.goals[idx] = entry;
      else summary.goals.push(entry);
      summary.goals = sortGoalEntries(summary.goals).slice(0, SUMMARY_GOALS_CAP);
    }

    function updateQueueForChange(summary, { itemBefore, itemAfter, taskBefore, taskAfter }) {
      const id = (itemAfter || itemBefore)?.id;
      if (!id) return;
      let queue = summary.queue.filter((e) => e.id !== id);
      if (isQueueEligible(itemAfter, taskAfter)) {
        queue.push(summaryQueueEntry(itemAfter, taskAfter));
      }
      queue = sortQueueEntries(queue).slice(0, SUMMARY_QUEUE_CAP);
      summary.queue = queue;
    }

    function touchTaskInQueue(summary, taskRow) {
      if (!taskRow) return;
      summary.queue = summary.queue.map((e) => (
        e.task_id === taskRow.id
          ? { ...e, task_title: taskRow.title, project: taskRow.project, owner_agent: taskRow.owner_agent, task_state: taskRow.state }
          : e
      ));
    }

    async function updateTaskOpenLock(tx, taskId, itemId) {
      if (itemId) tx.set(refFor(paths.taskOpenLock(wid, taskId)), { item_id: itemId, task_id: taskId });
      else tx.delete(refFor(paths.taskOpenLock(wid, taskId)));
    }

    function newEventDoc(type, { taskId = null, actionItemId = null, actor = 'api', data = null, at }) {
      return {
        task_id: taskId,
        action_item_id: actionItemId,
        type,
        actor,
        data: data === null ? null : data,
        created_at: toFsTimestamp(fsClient, at),
        workspace_id: wid,
      };
    }

    function newGoalEventDoc(type, { goalId, actor = 'api', data = null, at }) {
      return {
        goal_id: goalId,
        type,
        actor,
        data: data === null ? null : data,
        created_at: toFsTimestamp(fsClient, at),
        workspace_id: wid,
      };
    }

    function writeTaskEvent(tx, payload) {
      const ref = col.taskEvents(wid).doc();
      tx.set(ref, newEventDoc(payload.type, payload));
      return ref.id;
    }

    function writeGoalEvent(tx, payload) {
      const ref = col.goalEvents(wid).doc();
      tx.set(ref, newGoalEventDoc(payload.type, payload));
      return ref.id;
    }

    // --- reads -------------------------------------------------------------

    async function getGoalRow(id) {
      const raw = await readDoc(null, paths.goal(wid, id));
      return raw ? docToRow('goal', raw.id, raw.data) : null;
    }

    async function getTaskRow(id) {
      const raw = await readDoc(null, paths.task(wid, id));
      return raw ? docToRow('task', raw.id, raw.data) : null;
    }

    async function getActionItemRow(id) {
      const raw = await readDoc(null, paths.item(wid, id));
      return raw ? docToRow('item', raw.id, raw.data) : null;
    }

    async function findOpenActionItem(taskId) {
      const docs = await queryDocs(
        null,
        col.items(wid).where('task_id', '==', taskId).where('status', 'in', ['open', 'deferred'])
      );
      const rows = docs.map((d) => docToRow('item', d.id, d.data))
        .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : (a.id < b.id ? -1 : 1)));
      return rows[0] || null;
    }

    async function getLatestHeartbeatRow() {
      const docs = await queryDocs(null, col.heartbeats(wid).orderBy('ran_at', 'desc').limit(1));
      if (!docs.length) return null;
      return docToRow('heartbeat', docs[0].id, docs[0].data);
    }

    async function heartbeatStatus() {
      const summary = await readSummary(null);
      if (summary.heartbeat) {
        return heartbeatStatusFromRow(summary.heartbeat, staleAfterMinutes);
      }
      return heartbeatStatusFromRow(await getLatestHeartbeatRow(), staleAfterMinutes);
    }

    async function healthCounts() {
      const summary = await readSummary(null);
      const c = summary.counts;
      return {
        tasks: c.tasks_total,
        by_state: { ...Object.fromEntries(STATES.map((s) => [s, 0])), ...(c.by_state || {}) },
        goals: c.goals_total,
        goals_by_state: { ...Object.fromEntries(GOAL_STATES.map((s) => [s, 0])), ...(c.goals_by_state || {}) },
        open_action_items: c.open_action_items,
        queue: summary.queue.length,
      };
    }

    async function listGoals({ activeOnly = false } = {}) {
      const q = activeOnly ? col.goals(wid).where('state', '==', 'active') : col.goals(wid);
      const docs = await queryDocs(null, q);
      const rows = docs.map((d) => docToRow('goal', d.id, d.data));
      return rows.sort((a, b) => {
        const sr = (s) => ({ active: 0, paused: 1, done: 2 }[s] ?? 3);
        if (sr(a.state) !== sr(b.state)) return sr(a.state) - sr(b.state);
        const at = a.target_date || '9999-99-99';
        const bt = b.target_date || '9999-99-99';
        if (at !== bt) return at < bt ? -1 : 1;
        return (a.updated_at || '') < (b.updated_at || '') ? 1 : -1;
      });
    }

    async function listTasks({ state = null, project = null, goalId = null, q = null } = {}) {
      // Firestore has no substring LIKE. Pick one indexed equality filter (goal_id, else
      // state, else project), then filter the rest in memory. Documented choice per spec §5.5.
      let query = col.tasks(wid);
      if (goalId) query = query.where('goal_id', '==', goalId);
      else if (state) query = query.where('state', '==', state);
      else if (project) query = query.where('project', '==', project);
      const docs = await queryDocs(null, query);
      let rows = docs.map((d) => docToRow('task', d.id, d.data));
      if (state && goalId) rows = rows.filter((r) => r.state === state);
      if (project && (goalId || state)) rows = rows.filter((r) => r.project === project);
      if (q) {
        const needle = String(q).toLowerCase();
        rows = rows.filter((r) => [r.title, r.outcome, r.acceptance, r.id]
          .some((v) => typeof v === 'string' && v.toLowerCase().includes(needle)));
      }
      return rows.sort((a, b) => {
        if (a.updated_at !== b.updated_at) return a.updated_at < b.updated_at ? 1 : -1;
        return a.created_at < b.created_at ? 1 : -1;
      });
    }

    async function listTasksByGoal(goalId, { mode = 'detail' } = {}) {
      const docs = await queryDocs(null, col.tasks(wid).where('goal_id', '==', goalId));
      const rows = docs.map((d) => docToRow('task', d.id, d.data));
      if (mode === 'goalPage') {
        return rows.sort((a, b) => {
          const at = TERMINAL_STATES.has(a.state) ? 1 : 0;
          const bt = TERMINAL_STATES.has(b.state) ? 1 : 0;
          if (at !== bt) return at - bt;
          const au = a.updated_at || a.created_at;
          const bu = b.updated_at || b.created_at;
          if (au !== bu) return au < bu ? 1 : -1;
          return a.created_at < b.created_at ? 1 : -1;
        });
      }
      return rows.sort((a, b) => {
        const ar = stateRank(a.state);
        const br = stateRank(b.state);
        if (ar !== br) return ar - br;
        const an = a.needs_by || '9999';
        const bn = b.needs_by || '9999';
        if (an !== bn) return an < bn ? -1 : 1;
        return a.created_at < b.created_at ? 1 : -1;
      });
    }

    async function listAllTasksOrdered() {
      const docs = await queryDocs(null, col.tasks(wid));
      return docs.map((d) => docToRow('task', d.id, d.data)).sort((a, b) => {
        const ar = stateRank(a.state);
        const br = stateRank(b.state);
        if (ar !== br) return ar - br;
        const an = a.needs_by || '9999';
        const bn = b.needs_by || '9999';
        if (an !== bn) return an < bn ? -1 : 1;
        return a.created_at < b.created_at ? 1 : -1;
      });
    }

    async function listActionItemsByTask(taskId) {
      const docs = await queryDocs(null, col.items(wid).where('task_id', '==', taskId));
      return docs.map((d) => docToRow('item', d.id, d.data))
        .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
    }

    async function itemsForGoal(goalId, statuses) {
      const taskDocs = await queryDocs(null, col.tasks(wid).where('goal_id', '==', goalId));
      const taskRows = taskDocs.map((d) => docToRow('task', d.id, d.data));
      const titleById = new Map(taskRows.map((t) => [t.id, t.title]));
      const ids = taskRows.map((t) => t.id);
      const out = [];
      for (let i = 0; i < ids.length; i += 30) {
        const chunk = ids.slice(i, i + 30);
        const docs = await queryDocs(
          null,
          col.items(wid).where('task_id', 'in', chunk).where('status', 'in', statuses)
        );
        for (const d of docs) {
          const row = docToRow('item', d.id, d.data);
          row.task_title = titleById.get(row.task_id) || null;
          out.push(row);
        }
      }
      return out;
    }

    async function listActionItemsByGoal(goalId) {
      const rows = await itemsForGoal(goalId, ['open', 'deferred', 'answered', 'dropped']);
      return rows.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    }

    async function goalCounts(goalId) {
      const raw = await readDoc(null, paths.goal(wid, goalId));
      if (!raw) return emptyGoalCounts();
      const row = docToRow('goal', raw.id, raw.data);
      if (row.counts) return row.counts;
      const tasks = await listTasksByGoal(goalId);
      const items = await itemsForGoal(goalId, ['open', 'deferred', 'answered', 'dropped']);
      let c = emptyGoalCounts();
      for (const t of tasks) c = adjustGoalCountsForTask(c, t, 1);
      for (const i of items) c = adjustGoalCountsForItem(c, i, 1);
      return c;
    }

    async function goalBlockedItems(goalId) {
      await maybeReopenExpiredDeferred();
      const nowMs = Date.now();
      const rows = await itemsForGoal(goalId, ['open']);
      rows.sort((a, b) => {
        const an = a.needs_by || '9999';
        const bn = b.needs_by || '9999';
        if (an !== bn) return an < bn ? -1 : 1;
        return a.created_at < b.created_at ? -1 : 1;
      });
      return rows.map((r) => ({
        ...actionItemOut(r),
        task_title: r.task_title,
        overdue: Boolean(r.needs_by && Date.parse(r.needs_by) < nowMs),
      }));
    }

    async function goalClosedItems(goalId) {
      await maybeReopenExpiredDeferred();
      const rows = await itemsForGoal(goalId, ['answered', 'dropped']);
      rows.sort((a, b) => {
        const au = a.updated_at || a.created_at;
        const bu = b.updated_at || b.created_at;
        if (au !== bu) return au < bu ? 1 : -1;
        return a.created_at < b.created_at ? 1 : -1;
      });
      return rows.slice(0, 20).map((r) => ({ ...actionItemOut(r), task_title: r.task_title }));
    }

    async function goalInlineItems(goalId) {
      await maybeReopenExpiredDeferred();
      const rows = await itemsForGoal(goalId, ['open', 'deferred']);
      rows.sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
      return rows.map((r) => ({ ...actionItemOut(r), task_title: r.task_title }));
    }

    async function derivedNextSteps(goalId) {
      const taskDocs = await queryDocs(null, col.tasks(wid).where('goal_id', '==', goalId));
      const taskRows = taskDocs.map((d) => docToRow('task', d.id, d.data));
      const candidates = taskRows
        .filter((t) => IN_PROGRESS_STATE_SET.has(t.state))
        .sort((a, b) => {
          const ar = a.state === 'blocked_on_owner' ? 0 : 1;
          const br = b.state === 'blocked_on_owner' ? 0 : 1;
          if (ar !== br) return ar - br;
          const an = a.next_check_at ? 0 : 1;
          const bn = b.next_check_at ? 0 : 1;
          if (an !== bn) return an - bn;
          if (a.next_check_at && b.next_check_at && a.next_check_at !== b.next_check_at) {
            return a.next_check_at < b.next_check_at ? -1 : 1;
          }
          return a.created_at < b.created_at ? -1 : 1;
        })
        .slice(0, 2);
      for (const t of candidates) {
        if (t.state === 'blocked_on_owner' && t.action_item_id) {
          const item = await getActionItemRow(t.action_item_id);
          if (item && (item.status === 'open' || item.status === 'deferred')) {
            t.item_headline = item.headline;
            t.item_needs_by = item.needs_by;
          }
        }
      }
      return derivedNextStepsText(candidates);
    }

    async function queueRows({ project = null, filter = 'all' } = {}) {
      await maybeReopenExpiredDeferred();
      const summary = await readSummary(null);
      const nowMs = Date.now();
      let rows = summary.queue.map((e) => ({ ...e }));
      if (project) rows = rows.filter((r) => r.project === project);
      if (filter === 'overdue') rows = rows.filter((r) => r.needs_by && Date.parse(r.needs_by) < nowMs);
      else if (filter === 'today') {
        const start = new Date(nowMs);
        start.setUTCHours(0, 0, 0, 0);
        const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
        rows = rows.filter((r) => {
          if (!r.needs_by) return false;
          const t = Date.parse(r.needs_by);
          return t >= start.getTime() && t < end.getTime();
        });
      }
      rows = sortQueueEntries(rows, nowMs);
      return rows.map((r) => ({
        ...actionItemOut(r),
        task_title: r.task_title,
        project: r.project,
        owner_agent: r.owner_agent,
        task_state: r.task_state,
        overdue: Boolean(r.needs_by && Date.parse(r.needs_by) < nowMs),
        time_left_seconds: r.needs_by ? Math.floor((Date.parse(r.needs_by) - nowMs) / 1000) : null,
      }));
    }

    async function listTaskEvents({ taskId = null, type = null, limit = 100 } = {}) {
      let query;
      if (taskId) query = col.taskEvents(wid).where('task_id', '==', taskId).orderBy('created_at', 'desc').limit(limit);
      else if (type) query = col.taskEvents(wid).where('type', '==', type).orderBy('created_at', 'desc').limit(limit);
      else query = col.taskEvents(wid).orderBy('created_at', 'desc').limit(limit);
      const docs = await queryDocs(null, query);
      let rows = docs.map((d) => docToRow('event', d.id, d.data));
      if (taskId && type) rows = rows.filter((r) => r.type === type);
      return rows;
    }

    async function listGoalEvents(goalId, limit = 200) {
      const docs = await queryDocs(
        null,
        col.goalEvents(wid).where('goal_id', '==', goalId).orderBy('created_at', 'desc').limit(limit)
      );
      return docs.map((d) => docToRow('event', d.id, d.data));
    }

    async function exportData() {
      const [goals, tasks, items, taskEvents, goalEvents, heartbeats] = await Promise.all([
        queryDocs(null, col.goals(wid)),
        queryDocs(null, col.tasks(wid)),
        queryDocs(null, col.items(wid)),
        queryDocs(null, col.taskEvents(wid)),
        queryDocs(null, col.goalEvents(wid)),
        queryDocs(null, col.heartbeats(wid)),
      ]);
      const byCreatedAsc = (a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0);
      const byLegacy = (a, b) => {
        const al = a.legacy_id ?? a.id;
        const bl = b.legacy_id ?? b.id;
        return al < bl ? -1 : al > bl ? 1 : 0;
      };
      return {
        goals: goals.map((d) => docToRow('goal', d.id, d.data)).sort(byCreatedAsc),
        goal_events: goalEvents.map((d) => docToRow('event', d.id, d.data)).sort(byLegacy),
        tasks: tasks.map((d) => docToRow('task', d.id, d.data)).sort(byCreatedAsc),
        action_items: items.map((d) => docToRow('item', d.id, d.data)).sort(byCreatedAsc),
        task_events: taskEvents.map((d) => docToRow('event', d.id, d.data)).sort(byLegacy),
        heartbeats: heartbeats.map((d) => docToRow('heartbeat', d.id, d.data))
          .sort((a, b) => (a.ran_at < b.ran_at ? -1 : a.ran_at > b.ran_at ? 1 : (a.id < b.id ? -1 : 1))),
      };
    }

    // --- mutations ---------------------------------------------------------

    async function createGoal({ id, title, outcome, status_note, next_steps, state, owner_agent, target_date, actor, now }) {
      return db.runTransaction(async (tx) => {
        const summary = await readSummary(tx);
        const row = {
          id, title, outcome, status_note, next_steps, state, owner_agent, target_date,
          counts: emptyGoalCounts(), created_at: now, updated_at: now,
        };
        const goalRef = refFor(paths.goal(wid, id));
        tx.set(goalRef, rowToDoc(fsClient, 'goal', row));
        writeGoalEvent(tx, { goalId: id, type: 'goal_created', actor, data: { title, state }, at: now });
        adjustSummaryCountsForGoal(summary.counts, row, 1);
        updateGoalEntry(summary, row, []);
        writeSummary(tx, summary, now);
        return row;
      });
    }

    async function patchGoal(id, { set, stateChange = null, actor, now }) {
      return db.runTransaction(async (tx) => {
        const goalRaw = await readDoc(tx, paths.goal(wid, id));
        if (!goalRaw) throw new HttpError(404, 'Goal not found');
        const before = docToRow('goal', goalRaw.id, goalRaw.data);
        const summary = await readSummary(tx);
        const derived = await readGoalDerived(tx, id);
        const after = { ...before };
        for (const [k, v] of Object.entries(set)) after[k] = v;
        after.updated_at = now;
        tx.set(refFor(paths.goal(wid, id)), rowToDoc(fsClient, 'goal', after));

        const cols = Object.keys(set);
        const otherChanged = cols.filter((c) => c !== 'state');
        if (stateChange) {
          writeGoalEvent(tx, {
            goalId: id, type: 'goal_status_updated', actor,
            data: { from: before.state, to: stateChange.to }, at: now,
          });
        }
        if (otherChanged.length > 0) {
          writeGoalEvent(tx, { goalId: id, type: 'goal_updated', actor, data: { fields: otherChanged }, at: now });
        }
        if (stateChange) {
          adjustSummaryCountsForGoal(summary.counts, before, -1);
          adjustSummaryCountsForGoal(summary.counts, after, 1);
        }
        updateGoalEntry(summary, after, derived ? derived.derivedRows : []);
        writeSummary(tx, summary, now);
        return after;
      });
    }

    async function createTask({ id, fields, actor, now }) {
      return db.runTransaction(async (tx) => {
        const summary = await readSummary(tx);
        let goalState = null;
        if (fields.goal_id) {
          goalState = await readGoalDerived(tx, fields.goal_id);
          if (!goalState || !goalState.goalRow) throw new HttpError(400, `Unknown goal_id: ${fields.goal_id}`);
        }
        const row = {
          id,
          title: fields.title,
          outcome: fields.outcome,
          acceptance: fields.acceptance,
          state: fields.state,
          project: fields.project,
          goal_id: fields.goal_id,
          owner_agent: fields.owner_agent,
          next_check_at: fields.next_check_at,
          condition: fields.condition,
          timeout_at: fields.timeout_at,
          needs_by: fields.needs_by,
          last_checked_at: fields.last_checked_at,
          links: fields.links,
          action_item_id: null,
          created_by: fields.created_by,
          created_at: now,
          updated_at: now,
        };
        tx.set(refFor(paths.task(wid, id)), rowToDoc(fsClient, 'task', row));
        writeTaskEvent(tx, { taskId: id, type: 'task_created', actor, data: { state: row.state, title: row.title }, at: now });

        adjustSummaryCountsForTask(summary.counts, row, 1);
        if (goalState && goalState.goalRow) {
          const goalAfter = {
            ...goalState.goalRow,
            counts: applyTaskDeltaToGoalCounts(goalState.goalRow.counts, null, row),
            updated_at: now,
          };
          tx.set(refFor(paths.goal(wid, row.goal_id)), rowToDoc(fsClient, 'goal', goalAfter));
          const candidates = goalState.taskRows.concat([row])
            .filter((t) => IN_PROGRESS_STATE_SET.has(t.state))
            .sort((a, b) => {
              const ar = a.state === 'blocked_on_owner' ? 0 : 1;
              const br = b.state === 'blocked_on_owner' ? 0 : 1;
              if (ar !== br) return ar - br;
              const an = a.next_check_at ? 0 : 1;
              const bn = b.next_check_at ? 0 : 1;
              if (an !== bn) return an - bn;
              if (a.next_check_at && b.next_check_at && a.next_check_at !== b.next_check_at) return a.next_check_at < b.next_check_at ? -1 : 1;
              return a.created_at < b.created_at ? -1 : 1;
            }).slice(0, 2);
          for (const t of candidates) {
            const prev = goalState.derivedRows.find((d) => d.id === t.id);
            if (prev && prev.item_headline) { t.item_headline = prev.item_headline; t.item_needs_by = prev.item_needs_by; }
          }
          const derived = derivedNextStepsText(candidates);
          updateGoalEntry(summary, goalAfter, candidates);
          const entry = summary.goals.find((g) => g.id === goalAfter.id);
          if (entry) {
            const explicit = typeof goalAfter.next_steps === 'string' ? goalAfter.next_steps.trim() : '';
            if (explicit) { entry.next_steps_effective = explicit; entry.next_steps_source = 'explicit'; }
            else if (derived) { entry.next_steps_effective = derived; entry.next_steps_source = 'derived'; }
            else { entry.next_steps_effective = null; entry.next_steps_source = 'none'; }
          }
        }
        writeSummary(tx, summary, now);
        return row;
      });
    }

    async function patchTask(id, { set, changedCols, actor, now }) {
      return db.runTransaction(async (tx) => {
        const taskRaw = await readDoc(tx, paths.task(wid, id));
        if (!taskRaw) throw new HttpError(404, 'Task not found');
        const before = docToRow('task', taskRaw.id, taskRaw.data);
        const summary = await readSummary(tx);
        const after = { ...before };
        for (const [k, v] of Object.entries(set)) after[k] = v;
        after.updated_at = now;
        const goalIds = new Set([before.goal_id, after.goal_id].filter(Boolean));
        const goalStates = {};
        for (const gid of goalIds) goalStates[gid] = await readGoalDerived(tx, gid, [after]);
        // Also refresh open items for this task in the summary queue if present.
        const itemDocs = await queryDocs(null, col.items(wid).where('task_id', '==', id));
        const items = itemDocs.map((d) => docToRow('item', d.id, d.data));

        tx.set(refFor(paths.task(wid, id)), rowToDoc(fsClient, 'task', after));
        writeTaskEvent(tx, {
          taskId: id, type: 'task_updated', actor, data: { fields: changedCols }, at: now,
        });

        for (const gid of goalIds) {
          const gs = goalStates[gid];
          if (!gs || !gs.goalRow) continue;
          let counts = gs.goalRow.counts || emptyGoalCounts();
          if (before.goal_id === gid) counts = adjustGoalCountsForTask({ ...counts }, before, -1);
          if (after.goal_id === gid) counts = adjustGoalCountsForTask({ ...counts }, after, 1);
          const goalAfter = { ...gs.goalRow, counts, updated_at: now };
          tx.set(refFor(paths.goal(wid, gid)), rowToDoc(fsClient, 'goal', goalAfter));
          const mergedTasks = gs.taskRows
            .map((t) => (t.id === after.id ? after : t))
            .filter((t) => t.goal_id === gid);
          if (after.goal_id === gid && !mergedTasks.some((t) => t.id === after.id)) mergedTasks.push(after);
          const candidates = mergedTasks
            .filter((t) => IN_PROGRESS_STATE_SET.has(t.state))
            .sort((a, b) => {
              const ar = a.state === 'blocked_on_owner' ? 0 : 1;
              const br = b.state === 'blocked_on_owner' ? 0 : 1;
              if (ar !== br) return ar - br;
              const an = a.next_check_at ? 0 : 1;
              const bn = b.next_check_at ? 0 : 1;
              if (an !== bn) return an - bn;
              if (a.next_check_at && b.next_check_at && a.next_check_at !== b.next_check_at) return a.next_check_at < b.next_check_at ? -1 : 1;
              return a.created_at < b.created_at ? -1 : 1;
            }).slice(0, 2);
          for (const t of candidates) {
            if (t.state === 'blocked_on_owner' && t.action_item_id) {
              const it = items.find((i) => i.id === t.action_item_id);
              if (it && (it.status === 'open' || it.status === 'deferred')) {
                t.item_headline = it.headline;
                t.item_needs_by = it.needs_by;
              }
            }
          }
          const derived = derivedNextStepsText(candidates);
          const entry = goalEntryFromRow(goalAfter, derived, 'none');
          const explicit = typeof goalAfter.next_steps === 'string' ? goalAfter.next_steps.trim() : '';
          if (explicit) { entry.next_steps_effective = explicit; entry.next_steps_source = 'explicit'; }
          else if (derived) { entry.next_steps_effective = derived; entry.next_steps_source = 'derived'; }
          else { entry.next_steps_effective = null; entry.next_steps_source = 'none'; }
          const idx = summary.goals.findIndex((g) => g.id === gid);
          if (idx >= 0) summary.goals[idx] = entry;
          else summary.goals.push(entry);
        }
        summary.goals = sortGoalEntries(summary.goals).slice(0, SUMMARY_GOALS_CAP);
        touchTaskInQueue(summary, after);
        writeSummary(tx, summary, now);
        return after;
      });
    }

    async function transitionTask(id, { target, nextCheckAt, actor, reason, evidence, now }) {
      return db.runTransaction(async (tx) => {
        const taskRaw = await readDoc(tx, paths.task(wid, id));
        if (!taskRaw) throw new HttpError(404, 'Task not found');
        const before = docToRow('task', taskRaw.id, taskRaw.data);
        if (!target || !STATES.includes(target)) {
          throw new HttpError(400, `state must be one of: ${STATES.join(', ')}`);
        }
        const allowed = TRANSITIONS[before.state] || [];
        if (!allowed.includes(target)) {
          throw new HttpError(409, `Illegal transition: ${before.state} -> ${target}`, { allowed });
        }
        if (target === 'done' && !hasEvidence(evidence)) {
          throw new HttpError(
            400,
            'evidence is required and must be non-empty to transition to done',
            undefined,
            'evidence_required'
          );
        }
        const openDocs = await queryDocs(
          null,
          col.items(wid).where('task_id', '==', id).where('status', 'in', ['open', 'deferred'])
        );
        const openItems = openDocs.map((d) => docToRow('item', d.id, d.data));
        if (target === 'blocked_on_owner' && openItems.length === 0) {
          throw new HttpError(
            409,
            'Cannot transition to blocked_on_owner without an open action item; create one with POST /api/tasks/:id/action-items',
            { hint: 'POST /api/tasks/:id/action-items' },
            'action_item_required'
          );
        }
        const summary = await readSummary(tx);
        const goalState = before.goal_id ? await readGoalDerived(tx, before.goal_id, []) : null;

        let next = before.next_check_at;
        if (nextCheckAt !== undefined) next = nextCheckAt;
        if (target === 'scheduled' && !next) next = now;
        if (target === 'blocked_on_owner') next = null;
        const blockedItem = target === 'blocked_on_owner' ? openItems[0] : null;
        const after = {
          ...before,
          state: target,
          next_check_at: next,
          action_item_id: blockedItem ? blockedItem.id : null,
          updated_at: now,
        };
        const droppedItems = target !== 'blocked_on_owner'
          ? openItems.map((it) => ({ ...it, status: 'dropped', drop_reason: `task transitioned to ${target}`, deferred_until: null, updated_at: now }))
          : [];

        tx.set(refFor(paths.task(wid, id)), rowToDoc(fsClient, 'task', after));
        for (const item of droppedItems) {
          tx.set(refFor(paths.item(wid, item.id)), rowToDoc(fsClient, 'item', item));
          writeTaskEvent(tx, {
            taskId: id, actionItemId: item.id, type: 'action_item_dropped', actor: 'service',
            data: { reason: `task transitioned to ${target}` }, at: now,
          });
          updateQueueForChange(summary, { itemBefore: openItems.find((i) => i.id === item.id), itemAfter: item, taskBefore: before, taskAfter: after });
          adjustSummaryCountsForItem(summary.counts, openItems.find((i) => i.id === item.id), -1);
        }
        if (droppedItems.length) await updateTaskOpenLock(tx, id, null);
        writeTaskEvent(tx, {
          taskId: id, type: 'task_transitioned', actor,
          data: { from: before.state, to: target, reason, evidence }, at: now,
        });

        adjustSummaryCountsForTask(summary.counts, before, -1);
        adjustSummaryCountsForTask(summary.counts, after, 1);
        if (target === 'blocked_on_owner' && blockedItem) {
          updateQueueForChange(summary, { itemBefore: blockedItem, itemAfter: blockedItem, taskBefore: before, taskAfter: after });
        }
        if (goalState && goalState.goalRow) {
          let counts = applyTaskDeltaToGoalCounts(goalState.goalRow.counts, before, after);
          for (const item of droppedItems) {
            const old = openItems.find((i) => i.id === item.id);
            counts = applyItemDeltaToGoalCounts(counts, old, item);
          }
          const goalAfter = { ...goalState.goalRow, counts, updated_at: now };
          tx.set(refFor(paths.goal(wid, before.goal_id)), rowToDoc(fsClient, 'goal', goalAfter));
          const derived = derivedNextStepsText(goalState.taskRows.map((t) => (t.id === id ? after : t))
            .filter((t) => IN_PROGRESS_STATE_SET.has(t.state))
            .sort((a, b) => {
              const ar = a.state === 'blocked_on_owner' ? 0 : 1;
              const br = b.state === 'blocked_on_owner' ? 0 : 1;
              if (ar !== br) return ar - br;
              const an = a.next_check_at ? 0 : 1;
              const bn = b.next_check_at ? 0 : 1;
              if (an !== bn) return an - bn;
              if (a.next_check_at && b.next_check_at && a.next_check_at !== b.next_check_at) return a.next_check_at < b.next_check_at ? -1 : 1;
              return a.created_at < b.created_at ? -1 : 1;
            }).slice(0, 2));
          const entry = goalEntryFromRow(goalAfter, derived, 'none');
          const explicit = typeof goalAfter.next_steps === 'string' ? goalAfter.next_steps.trim() : '';
          if (explicit) { entry.next_steps_effective = explicit; entry.next_steps_source = 'explicit'; }
          else if (derived) { entry.next_steps_effective = derived; entry.next_steps_source = 'derived'; }
          else { entry.next_steps_effective = null; entry.next_steps_source = 'none'; }
          const idx = summary.goals.findIndex((g) => g.id === before.goal_id);
          if (idx >= 0) summary.goals[idx] = entry;
          else summary.goals.push(entry);
          summary.goals = sortGoalEntries(summary.goals).slice(0, SUMMARY_GOALS_CAP);
        }
        writeSummary(tx, summary, now);
        return after;
      });
    }

    async function createActionItem(taskId, fields) {
      return db.runTransaction(async (tx) => {
        const taskRaw = await readDoc(tx, paths.task(wid, taskId));
        if (!taskRaw) throw new HttpError(404, 'Task not found');
        const task = docToRow('task', taskRaw.id, taskRaw.data);
        if (TERMINAL_STATES.has(task.state)) {
          throw new HttpError(409, `Cannot add an action item to a task in state ${task.state}`);
        }
        const summary = await readSummary(tx);
        const goalState = task.goal_id ? await readGoalDerived(tx, task.goal_id, []) : null;

        const dedupeHash = fields.dedupeKey ? sha256Hex(fields.dedupeKey) : null;
        let dedupeLockRaw = null;
        let dedupeExisting = null;
        if (dedupeHash) {
          dedupeLockRaw = await readDoc(tx, paths.itemLock(wid, dedupeHash));
          if (dedupeLockRaw && dedupeLockRaw.data.item_id) {
            dedupeExisting = await readDoc(tx, paths.item(wid, dedupeLockRaw.data.item_id));
          }
        }
        const openLockRaw = await readDoc(tx, paths.taskOpenLock(wid, taskId));
        let openExisting = null;
        if (openLockRaw && openLockRaw.data.item_id) {
          const raw = await readDoc(tx, paths.item(wid, openLockRaw.data.item_id));
          if (raw) {
            const row = docToRow('item', raw.id, raw.data);
            if (row.status === 'open' || row.status === 'deferred') openExisting = row;
          }
        }

        // Dedupe semantics match SQLite: an existing item (any status) returns 200 or 409.
        if (fields.dedupeKey && dedupeExisting) {
          const existing = docToRow('item', dedupeExisting.id, dedupeExisting.data);
          if (existing.task_id !== taskId) {
            throw new HttpError(
              409,
              'dedupe_key is already used by another task',
              { existing_action_item_id: existing.id, task_id: existing.task_id },
              'dedupe_key_conflict'
            );
          }
          return { status: 200, deduped: true, action_item: existing, task };
        }
        if (openExisting) {
          throw new HttpError(409, 'Task already has an open action item', {
            existing_action_item_id: openExisting.id,
          });
        }

        const { id, headline, question, context, options, kind, recommendation, needs_by, if_missed,
          amount, links, dedupeKey, queue_task_id, source, actor, now } = fields;
        const item = {
          id, task_id: taskId, headline, question, context, options, kind, recommendation,
          needs_by, if_missed, amount, links, dedupe_key: dedupeKey, status: 'open',
          answer: null, answer_option: null, answer_note: null, answered_at: null, answered_by: null,
          deferred_until: null, drop_reason: null, queue_task_id, source, created_by: actor,
          created_at: now, updated_at: now,
        };
        const taskAfter = task.state === 'blocked_on_owner'
          ? { ...task, action_item_id: id, next_check_at: null, updated_at: now }
          : { ...task, state: 'blocked_on_owner', action_item_id: id, next_check_at: null, updated_at: now };

        tx.set(refFor(paths.item(wid, id)), rowToDoc(fsClient, 'item', item));
        if (dedupeHash) tx.set(refFor(paths.itemLock(wid, dedupeHash)), { item_id: id, task_id: taskId, dedupe_key: dedupeKey, created_at: toFsTimestamp(fsClient, now) });
        tx.set(refFor(paths.taskOpenLock(wid, taskId)), { item_id: id, task_id: taskId, created_at: toFsTimestamp(fsClient, now) });
        tx.set(refFor(paths.task(wid, taskId)), rowToDoc(fsClient, 'task', taskAfter));
        if (task.state !== 'blocked_on_owner') {
          writeTaskEvent(tx, {
            taskId, actionItemId: id, type: 'task_transitioned', actor,
            data: { from: task.state, to: 'blocked_on_owner', reason: 'action item created' }, at: now,
          });
        }
        writeTaskEvent(tx, {
          taskId, actionItemId: id, type: 'action_item_created', actor,
          data: { headline, kind, dedupe_key: dedupeKey }, at: now,
        });

        adjustSummaryCountsForItem(summary.counts, item, 1);
        if (task.state !== 'blocked_on_owner') {
          adjustSummaryCountsForTask(summary.counts, task, -1);
          adjustSummaryCountsForTask(summary.counts, taskAfter, 1);
        }
        updateQueueForChange(summary, { itemBefore: null, itemAfter: item, taskBefore: task, taskAfter });
        if (goalState && goalState.goalRow) {
          let counts = applyItemDeltaToGoalCounts(goalState.goalRow.counts, null, item);
          if (task.state !== 'blocked_on_owner') counts = applyTaskDeltaToGoalCounts(counts, task, taskAfter);
          const goalAfter = { ...goalState.goalRow, counts, updated_at: now };
          tx.set(refFor(paths.goal(wid, task.goal_id)), rowToDoc(fsClient, 'goal', goalAfter));
          const derived = derivedNextStepsText(goalState.taskRows.map((t) => (t.id === taskId ? taskAfter : t))
            .filter((t) => IN_PROGRESS_STATE_SET.has(t.state))
            .sort((a, b) => {
              const ar = a.state === 'blocked_on_owner' ? 0 : 1;
              const br = b.state === 'blocked_on_owner' ? 0 : 1;
              if (ar !== br) return ar - br;
              const an = a.next_check_at ? 0 : 1;
              const bn = b.next_check_at ? 0 : 1;
              if (an !== bn) return an - bn;
              if (a.next_check_at && b.next_check_at && a.next_check_at !== b.next_check_at) return a.next_check_at < b.next_check_at ? -1 : 1;
              return a.created_at < b.created_at ? -1 : 1;
            }).slice(0, 2));
          const entry = goalEntryFromRow(goalAfter, derived, 'none');
          const explicit = typeof goalAfter.next_steps === 'string' ? goalAfter.next_steps.trim() : '';
          if (explicit) { entry.next_steps_effective = explicit; entry.next_steps_source = 'explicit'; }
          else if (derived) { entry.next_steps_effective = derived; entry.next_steps_source = 'derived'; }
          else { entry.next_steps_effective = null; entry.next_steps_source = 'none'; }
          const idx = summary.goals.findIndex((g) => g.id === task.goal_id);
          if (idx >= 0) summary.goals[idx] = entry;
          else summary.goals.push(entry);
          summary.goals = sortGoalEntries(summary.goals).slice(0, SUMMARY_GOALS_CAP);
        }
        writeSummary(tx, summary, now);
        return { status: 201, deduped: false, action_item: item, task: taskAfter };
      });
    }

    async function answerActionItem(id, { answerText, answerOption, note, answeredBy, now, kind }) {
      return db.runTransaction(async (tx) => {
        const itemRaw = await readDoc(tx, paths.item(wid, id));
        if (!itemRaw) throw new HttpError(404, 'Action item not found');
        const item = docToRow('item', itemRaw.id, itemRaw.data);
        if (item.status === 'answered') {
          throw new HttpError(409, 'Action item is already answered', undefined, 'already_answered');
        }
        if (item.status === 'dropped') {
          throw new HttpError(409, 'Action item is dropped', undefined, 'already_answered');
        }
        const taskRaw = await readDoc(tx, paths.task(wid, item.task_id));
        const task = taskRaw ? docToRow('task', taskRaw.id, taskRaw.data) : null;
        const summary = await readSummary(tx);
        const goalState = task && task.goal_id ? await readGoalDerived(tx, task.goal_id, []) : null;

        const itemAfter = {
          ...item,
          status: 'answered',
          answer: answerText,
          answer_option: answerOption,
          answer_note: note,
          answered_at: now,
          answered_by: answeredBy,
          deferred_until: null,
          updated_at: now,
        };
        const moved = Boolean(task && task.state === 'blocked_on_owner' && task.action_item_id === id);
        const taskAfter = moved
          ? { ...task, state: 'scheduled', action_item_id: null, next_check_at: now, updated_at: now }
          : task;

        tx.set(refFor(paths.item(wid, id)), rowToDoc(fsClient, 'item', itemAfter));
        if (taskAfter) tx.set(refFor(paths.task(wid, taskAfter.id)), rowToDoc(fsClient, 'task', taskAfter));
        await updateTaskOpenLock(tx, item.task_id, null);
        writeTaskEvent(tx, {
          taskId: item.task_id, actionItemId: id, type: 'action_item_answered', actor: answeredBy,
          data: { kind, option: answerOption, answer: answerText }, at: now,
        });
        if (moved) {
          writeTaskEvent(tx, {
            taskId: task.id, actionItemId: id, type: 'task_transitioned', actor: answeredBy,
            data: { from: 'blocked_on_owner', to: 'scheduled', reason: 'action item answered', action_item_id: id }, at: now,
          });
        }

        adjustSummaryCountsForItem(summary.counts, item, -1);
        updateQueueForChange(summary, { itemBefore: item, itemAfter, taskBefore: task, taskAfter });
        if (moved) {
          adjustSummaryCountsForTask(summary.counts, task, -1);
          adjustSummaryCountsForTask(summary.counts, taskAfter, 1);
        }
        if (goalState && goalState.goalRow) {
          let counts = applyItemDeltaToGoalCounts(goalState.goalRow.counts, item, itemAfter);
          if (moved) counts = applyTaskDeltaToGoalCounts(counts, task, taskAfter);
          const goalAfter = { ...goalState.goalRow, counts, updated_at: now };
          tx.set(refFor(paths.goal(wid, task.goal_id)), rowToDoc(fsClient, 'goal', goalAfter));
          const derived = derivedNextStepsText(goalState.taskRows.map((t) => (t.id === taskAfter?.id ? taskAfter : t))
            .filter((t) => IN_PROGRESS_STATE_SET.has(t.state))
            .sort((a, b) => {
              const ar = a.state === 'blocked_on_owner' ? 0 : 1;
              const br = b.state === 'blocked_on_owner' ? 0 : 1;
              if (ar !== br) return ar - br;
              const an = a.next_check_at ? 0 : 1;
              const bn = b.next_check_at ? 0 : 1;
              if (an !== bn) return an - bn;
              if (a.next_check_at && b.next_check_at && a.next_check_at !== b.next_check_at) return a.next_check_at < b.next_check_at ? -1 : 1;
              return a.created_at < b.created_at ? -1 : 1;
            }).slice(0, 2));
          const entry = goalEntryFromRow(goalAfter, derived, 'none');
          const explicit = typeof goalAfter.next_steps === 'string' ? goalAfter.next_steps.trim() : '';
          if (explicit) { entry.next_steps_effective = explicit; entry.next_steps_source = 'explicit'; }
          else if (derived) { entry.next_steps_effective = derived; entry.next_steps_source = 'derived'; }
          else { entry.next_steps_effective = null; entry.next_steps_source = 'none'; }
          const idx = summary.goals.findIndex((g) => g.id === task.goal_id);
          if (idx >= 0) summary.goals[idx] = entry;
          else summary.goals.push(entry);
          summary.goals = sortGoalEntries(summary.goals).slice(0, SUMMARY_GOALS_CAP);
        }
        writeSummary(tx, summary, now);
        return { action_item: itemAfter, task: taskAfter };
      });
    }

    async function deferActionItem(id, { until, actor, now }) {
      return db.runTransaction(async (tx) => {
        const itemRaw = await readDoc(tx, paths.item(wid, id));
        if (!itemRaw) throw new HttpError(404, 'Action item not found');
        const item = docToRow('item', itemRaw.id, itemRaw.data);
        if (item.status === 'answered') {
          throw new HttpError(409, 'Action item is already answered', undefined, 'already_answered');
        }
        if (item.status === 'dropped') {
          throw new HttpError(409, 'Action item is dropped', undefined, 'already_answered');
        }
        const taskRaw = await readDoc(tx, paths.task(wid, item.task_id));
        const task = taskRaw ? docToRow('task', taskRaw.id, taskRaw.data) : null;
        const summary = await readSummary(tx);
        const goalState = task && task.goal_id ? await readGoalDerived(tx, task.goal_id, []) : null;

        const itemAfter = { ...item, status: 'deferred', deferred_until: until, updated_at: now };
        tx.set(refFor(paths.item(wid, id)), rowToDoc(fsClient, 'item', itemAfter));
        writeTaskEvent(tx, {
          taskId: item.task_id, actionItemId: id, type: 'action_item_deferred', actor,
          data: { until }, at: now,
        });
        updateQueueForChange(summary, { itemBefore: item, itemAfter, taskBefore: task, taskAfter: task });
        if (goalState && goalState.goalRow) {
          const counts = applyItemDeltaToGoalCounts(goalState.goalRow.counts, item, itemAfter);
          const goalAfter = { ...goalState.goalRow, counts, updated_at: now };
          tx.set(refFor(paths.goal(wid, task.goal_id)), rowToDoc(fsClient, 'goal', goalAfter));
          const entry = summary.goals.find((g) => g.id === task.goal_id);
          if (entry) {
            entry.counts = counts;
            entry.blocked_count = counts.items_open || 0;
            entry.updated_at = now;
          } else {
            updateGoalEntry(summary, goalAfter, goalState.derivedRows);
          }
        }
        writeSummary(tx, summary, now);
        return { action_item: itemAfter };
      });
    }

    async function dropActionItem(id, { reason, actor, now }) {
      return db.runTransaction(async (tx) => {
        const itemRaw = await readDoc(tx, paths.item(wid, id));
        if (!itemRaw) throw new HttpError(404, 'Action item not found');
        const item = docToRow('item', itemRaw.id, itemRaw.data);
        if (item.status === 'answered') {
          throw new HttpError(409, 'Action item is already answered', undefined, 'already_answered');
        }
        if (item.status === 'dropped') {
          throw new HttpError(409, 'Action item is already dropped', undefined, 'already_answered');
        }
        const taskRaw = await readDoc(tx, paths.task(wid, item.task_id));
        const task = taskRaw ? docToRow('task', taskRaw.id, taskRaw.data) : null;
        const summary = await readSummary(tx);
        const goalState = task && task.goal_id ? await readGoalDerived(tx, task.goal_id, []) : null;

        const itemAfter = { ...item, status: 'dropped', drop_reason: reason, deferred_until: null, updated_at: now };
        const taskMoved = Boolean(task && task.state === 'blocked_on_owner' && task.action_item_id === id);
        const taskAfter = taskMoved
          ? { ...task, state: 'dropped', action_item_id: null, updated_at: now }
          : task;

        tx.set(refFor(paths.item(wid, id)), rowToDoc(fsClient, 'item', itemAfter));
        if (taskAfter) tx.set(refFor(paths.task(wid, taskAfter.id)), rowToDoc(fsClient, 'task', taskAfter));
        await updateTaskOpenLock(tx, item.task_id, null);
        if (taskMoved) {
          writeTaskEvent(tx, {
            taskId: task.id, actionItemId: id, type: 'task_transitioned', actor,
            data: { from: 'blocked_on_owner', to: 'dropped', reason }, at: now,
          });
        }
        writeTaskEvent(tx, {
          taskId: item.task_id, actionItemId: id, type: 'action_item_dropped', actor,
          data: { reason }, at: now,
        });

        adjustSummaryCountsForItem(summary.counts, item, -1);
        updateQueueForChange(summary, { itemBefore: item, itemAfter, taskBefore: task, taskAfter });
        if (taskMoved) {
          adjustSummaryCountsForTask(summary.counts, task, -1);
          adjustSummaryCountsForTask(summary.counts, taskAfter, 1);
        }
        if (goalState && goalState.goalRow) {
          let counts = applyItemDeltaToGoalCounts(goalState.goalRow.counts, item, itemAfter);
          if (taskMoved) counts = applyTaskDeltaToGoalCounts(counts, task, taskAfter);
          const goalAfter = { ...goalState.goalRow, counts, updated_at: now };
          tx.set(refFor(paths.goal(wid, task.goal_id)), rowToDoc(fsClient, 'goal', goalAfter));
          const entry = summary.goals.find((g) => g.id === task.goal_id);
          if (entry) {
            entry.counts = counts;
            entry.blocked_count = counts.items_open || 0;
            entry.updated_at = now;
          } else {
            updateGoalEntry(summary, goalAfter, goalState.derivedRows);
          }
        }
        writeSummary(tx, summary, now);
        return { action_item: itemAfter, task: taskAfter };
      });
    }

    async function reopenExpiredDeferred() {
      const now = nowIso();
      const docs = await queryDocs(
        null,
        col.items(wid).where('status', '==', 'deferred').where('deferred_until', '<=', toFsTimestamp(fsClient, now)).limit(100)
      );
      let reopened = 0;
      for (const d of docs) {
        const changed = await db.runTransaction(async (tx) => {
          const itemRaw = await readDoc(tx, paths.item(wid, d.id));
          if (!itemRaw) return 0;
          const item = docToRow('item', itemRaw.id, itemRaw.data);
          if (item.status !== 'deferred' || !item.deferred_until || item.deferred_until > now) return 0;
          const taskRaw = await readDoc(tx, paths.task(wid, item.task_id));
          const task = taskRaw ? docToRow('task', taskRaw.id, taskRaw.data) : null;
          const summary = await readSummary(tx);
          const goalState = task && task.goal_id ? await readGoalDerived(tx, task.goal_id, []) : null;
          const itemAfter = { ...item, status: 'open', deferred_until: null, updated_at: now };
          tx.set(refFor(paths.item(wid, item.id)), rowToDoc(fsClient, 'item', itemAfter));
          writeTaskEvent(tx, {
            taskId: item.task_id, actionItemId: item.id, type: 'action_item_reopened', actor: 'service',
            data: { deferred_until: item.deferred_until }, at: now,
          });
          updateQueueForChange(summary, { itemBefore: item, itemAfter, taskBefore: task, taskAfter: task });
          if (goalState && goalState.goalRow) {
            const counts = applyItemDeltaToGoalCounts(goalState.goalRow.counts, item, itemAfter);
            const goalAfter = { ...goalState.goalRow, counts, updated_at: now };
            tx.set(refFor(paths.goal(wid, task.goal_id)), rowToDoc(fsClient, 'goal', goalAfter));
            const entry = summary.goals.find((g) => g.id === task.goal_id);
            if (entry) {
              entry.counts = counts;
              entry.blocked_count = counts.items_open || 0;
              entry.updated_at = now;
            } else {
              updateGoalEntry(summary, goalAfter, goalState.derivedRows);
            }
          }
          writeSummary(tx, summary, now);
          return 1;
        });
        reopened += changed;
      }
      lastReopenCheck = Date.now();
      return reopened;
    }

    async function maybeReopenExpiredDeferred() {
      if (Date.now() - lastReopenCheck < 60_000) return 0;
      return reopenExpiredDeferred();
    }

    async function postHeartbeat({ ranAt, tasks_checked, transitions, items_created, errors, detail, note, source }) {
      return db.runTransaction(async (tx) => {
        const summary = await readSummary(tx);
        const hbRef = col.heartbeats(wid).doc();
        const row = {
          id: hbRef.id, ran_at: ranAt, tasks_checked, transitions, items_created, errors,
          detail, note, source,
        };
        tx.set(hbRef, rowToDoc(fsClient, 'heartbeat', row));
        summary.heartbeat = row;
        writeSummary(tx, summary, ranAt);
        return row;
      }).then(async (row) => {
        await maybeReopenExpiredDeferred();
        return row;
      });
    }

    async function logEvent({ taskId = null, actionItemId = null, type, actor = 'api', data = null, at = null }) {
      const ref = col.taskEvents(wid).doc();
      await ref.set(newEventDoc(type, { taskId, actionItemId, actor, data, at: at || nowIso() }));
      return ref.id;
    }

    async function logGoalEvent({ goalId, type, actor = 'api', data = null, at = null }) {
      const ref = col.goalEvents(wid).doc();
      await ref.set(newGoalEventDoc(type, { goalId, actor, data, at: at || nowIso() }));
      return ref.id;
    }

    // Nightly / migration reconcile: recompute goal counts and the summary from data.
    async function reconcileSummary({ now = nowIso() } = {}) {
      return db.runTransaction(async (tx) => {
        const goalDocs = await queryDocs(tx, col.goals(wid));
        const taskDocs = await queryDocs(tx, col.tasks(wid));
        const itemDocs = await queryDocs(tx, col.items(wid));
        const hbDocs = await queryDocs(tx, col.heartbeats(wid).orderBy('ran_at', 'desc').limit(1));
        const summary = await readSummary(tx);
        const goals = goalDocs.map((d) => docToRow('goal', d.id, d.data));
        const tasks = taskDocs.map((d) => docToRow('task', d.id, d.data));
        const items = itemDocs.map((d) => docToRow('item', d.id, d.data));
        const itemByTask = new Map();
        for (const i of items) {
          if (!itemByTask.has(i.task_id)) itemByTask.set(i.task_id, []);
          itemByTask.get(i.task_id).push(i);
        }
        const counts = emptySummaryCounts();
        for (const t of tasks) adjustSummaryCountsForTask(counts, t, 1);
        for (const g of goals) adjustSummaryCountsForGoal(counts, g, 1);
        for (const i of items) adjustSummaryCountsForItem(counts, i, 1);
        let drift = JSON.stringify(summary.counts) !== JSON.stringify({ ...counts, queue: summary.queue.length });

        const goalEntries = [];
        for (const g of goals) {
          const gTasks = tasks.filter((t) => t.goal_id === g.id);
          const gItems = gTasks.flatMap((t) => itemByTask.get(t.id) || []);
          let gc = emptyGoalCounts();
          for (const t of gTasks) gc = adjustGoalCountsForTask(gc, t, 1);
          for (const i of gItems) gc = adjustGoalCountsForItem(gc, i, 1);
          if (JSON.stringify(g.counts || {}) !== JSON.stringify(gc)) drift = true;
          const goalAfter = { ...g, counts: gc, updated_at: g.updated_at };
          tx.set(refFor(paths.goal(wid, g.id)), rowToDoc(fsClient, 'goal', goalAfter));
          const candidates = gTasks
            .filter((t) => IN_PROGRESS_STATE_SET.has(t.state))
            .sort((a, b) => {
              const ar = a.state === 'blocked_on_owner' ? 0 : 1;
              const br = b.state === 'blocked_on_owner' ? 0 : 1;
              if (ar !== br) return ar - br;
              const an = a.next_check_at ? 0 : 1;
              const bn = b.next_check_at ? 0 : 1;
              if (an !== bn) return an - bn;
              if (a.next_check_at && b.next_check_at && a.next_check_at !== b.next_check_at) return a.next_check_at < b.next_check_at ? -1 : 1;
              return a.created_at < b.created_at ? -1 : 1;
            }).slice(0, 2);
          for (const t of candidates) {
            if (t.state === 'blocked_on_owner' && t.action_item_id) {
              const it = items.find((i) => i.id === t.action_item_id);
              if (it && (it.status === 'open' || it.status === 'deferred')) {
                t.item_headline = it.headline;
                t.item_needs_by = it.needs_by;
              }
            }
          }
          const derived = derivedNextStepsText(candidates);
          const explicit = typeof g.next_steps === 'string' ? g.next_steps.trim() : '';
          const entry = goalEntryFromRow(goalAfter, derived, 'none');
          if (explicit) { entry.next_steps_effective = explicit; entry.next_steps_source = 'explicit'; }
          else if (derived) { entry.next_steps_effective = derived; entry.next_steps_source = 'derived'; }
          else { entry.next_steps_effective = null; entry.next_steps_source = 'none'; }
          goalEntries.push(entry);
        }
        const taskById = new Map(tasks.map((t) => [t.id, t]));
        const queue = [];
        for (const i of items) {
          const t = taskById.get(i.task_id);
          if (isQueueEligible(i, t)) queue.push(summaryQueueEntry(i, t));
        }
        if (summary.queue.length !== Math.min(queue.length, SUMMARY_QUEUE_CAP)) drift = true;
        summary.counts = counts;
        summary.goals = sortGoalEntries(goalEntries).slice(0, SUMMARY_GOALS_CAP);
        summary.queue = sortQueueEntries(queue).slice(0, SUMMARY_QUEUE_CAP);
        summary.counts.queue = summary.queue.length;
        if (drift) {
          const evRef = col.taskEvents(wid).doc();
          tx.set(evRef, newEventDoc('summary_reconciled', {
            taskId: null, actionItemId: null, actor: 'service',
            data: { repaired: true }, at: now,
          }));
        }
        if (hbDocs.length) {
          summary.heartbeat = docToRow('heartbeat', hbDocs[0].id, hbDocs[0].data);
        }
        writeSummary(tx, summary, now);
        return { counts: summary.counts, goals: summary.goals.length, queue: summary.queue.length, version: summary.version };
      });
    }

    return {
      workspaceId: wid,
      getTaskRow,
      getGoalRow,
      getActionItemRow,
      findOpenActionItem,
      getLatestHeartbeatRow,
      goalCounts,
      goalBlockedItems,
      goalClosedItems,
      goalInlineItems,
      derivedNextSteps,
      reopenExpiredDeferred,
      queueRows,
      heartbeatStatus,
      healthCounts,
      logEvent,
      logGoalEvent,
      listGoals,
      createGoal,
      patchGoal,
      listTasks,
      listTasksByGoal,
      listAllTasksOrdered,
      createTask,
      patchTask,
      transitionTask,
      listActionItemsByTask,
      listActionItemsByGoal,
      createActionItem,
      answerActionItem,
      deferActionItem,
      dropActionItem,
      listTaskEvents,
      listGoalEvents,
      postHeartbeat,
      exportData,
      reconcileSummary,
      readSummary: () => readSummary(null),
    };
  }

  // -------------------------------------------------------------------------
  // Root-level operations (workspaces, members, invites, keys)
  // -------------------------------------------------------------------------

  async function resolveWorkspace(ref) {
    if (!ref) return null;
    const slugRaw = await readDoc(null, paths.slug(ref));
    let wid = null;
    if (slugRaw && slugRaw.data.workspace_id) wid = slugRaw.data.workspace_id;
    else wid = ref;
    const raw = await readDoc(null, paths.workspace(wid));
    if (!raw) return null;
    return { id: raw.id, ...raw.data };
  }

  async function createWorkspace({ id, name, slug, createdBy = 'cli', ownerEmail = null, ownerUserId = null, inviteId = null, now = nowIso() }) {
    return db.runTransaction(async (tx) => {
      const slugRaw = await readDoc(tx, paths.slug(slug));
      if (slugRaw) throw new HttpError(409, `Workspace slug already exists: ${slug}`, undefined, 'slug_taken');
      const existing = await readDoc(tx, paths.workspace(id));
      if (existing) throw new HttpError(409, `Workspace already exists: ${id}`, undefined, 'workspace_exists');
      let invite = null;
      if (ownerEmail) {
        const email = String(ownerEmail).trim().toLowerCase();
        const lock = await readDoc(tx, paths.inviteLock(id, sha256Hex(email)));
        if (lock) throw new HttpError(409, 'Pending invite already exists for email', undefined, 'invite_exists');
        const iid = inviteId || newId('inv');
        invite = {
          id: iid, email, role: 'owner', invited_by: createdBy, created_at: now,
          accepted_at: null, revoked_at: null, workspace_id: id,
        };
      } else if (ownerUserId) {
        await readDoc(tx, paths.member(id, ownerUserId));
      }
      const summary = {
        workspace: { id, name, slug },
        version: 0,
        updated_at: now,
        heartbeat: null,
        counts: emptySummaryCounts(),
        queue: [],
        goals: [],
      };
      tx.set(refFor(paths.workspace(id)), { name, slug, created_by: createdBy, created_at: toFsTimestamp(fsClient, now) });
      tx.set(refFor(paths.slug(slug)), { workspace_id: id, created_at: toFsTimestamp(fsClient, now) });
      if (invite) {
        tx.set(refFor(paths.invite(id, invite.id)), {
          ...invite, created_at: toFsTimestamp(fsClient, now),
        });
        tx.set(refFor(paths.inviteLock(id, sha256Hex(invite.email))), {
          invite_id: invite.id, email: invite.email, created_at: toFsTimestamp(fsClient, now),
        });
      }
      if (ownerUserId) {
        tx.set(refFor(paths.member(id, ownerUserId)), {
          role: 'owner', created_at: toFsTimestamp(fsClient, now),
        });
      }
      tx.set(refFor(paths.summary(id)), summaryToDoc(fsClient, summary));
      return {
        workspace: { id, name, slug, created_by: createdBy, created_at: now },
        invite,
      };
    });
  }

  async function ensureDefaultWorkspace() {
    const existing = await resolveWorkspace(DEFAULT_WORKSPACE_ID);
    if (existing) return existing;
    const res = await createWorkspace({
      id: DEFAULT_WORKSPACE_ID,
      name: 'Default',
      slug: DEFAULT_WORKSPACE_SLUG,
      createdBy: 'system',
    });
    return res.workspace;
  }

  async function createInvite(workspaceId, { id, email, role = 'member', invitedBy = 'cli', now = nowIso() }) {
    const normalized = String(email).trim().toLowerCase();
    const hash = sha256Hex(normalized);
    return db.runTransaction(async (tx) => {
      const lock = await readDoc(tx, paths.inviteLock(workspaceId, hash));
      if (lock) {
        const existing = lock.data.invite_id ? await readDoc(tx, paths.invite(workspaceId, lock.data.invite_id)) : null;
        if (existing && !existing.data.accepted_at && !existing.data.revoked_at) {
          throw new HttpError(409, 'Pending invite already exists for email', undefined, 'invite_exists');
        }
      }
      const invite = {
        id, email: normalized, role, invited_by: invitedBy, created_at: now,
        accepted_at: null, revoked_at: null, workspace_id: workspaceId,
      };
      tx.set(refFor(paths.invite(workspaceId, id)), { ...invite, created_at: toFsTimestamp(fsClient, now) });
      tx.set(refFor(paths.inviteLock(workspaceId, hash)), {
        invite_id: id, email: normalized, created_at: toFsTimestamp(fsClient, now),
      });
      return invite;
    });
  }

  async function listPendingInvitesByEmail(email) {
    const normalized = String(email).trim().toLowerCase();
    const docs = await queryDocs(
      null,
      db.collectionGroup('invites')
        .where('email', '==', normalized)
        .where('accepted_at', '==', null)
        .where('revoked_at', '==', null)
        .limit(20)
    );
    return docs.map((d) => ({ ...fromFsDeep(d.data), id: d.id }));
  }

  async function claimInvite(workspaceId, inviteId, { userId, email, now = nowIso() }) {
    const normalized = String(email).trim().toLowerCase();
    return db.runTransaction(async (tx) => {
      const inviteRaw = await readDoc(tx, paths.invite(workspaceId, inviteId));
      if (!inviteRaw) throw new HttpError(404, 'Invite not found');
      const invite = inviteRaw.data;
      if (invite.accepted_at || invite.revoked_at) throw new HttpError(409, 'Invite is not pending');
      if (invite.email !== normalized) throw new HttpError(403, 'Invite email mismatch');
      const hash = sha256Hex(normalized);
      await readDoc(tx, paths.inviteLock(workspaceId, hash));
      await readDoc(tx, `users/${userId}`);
      const memberRaw = await readDoc(tx, paths.member(workspaceId, userId));
      if (!memberRaw) {
        tx.set(refFor(paths.member(workspaceId, userId)), {
          role: invite.role, created_at: toFsTimestamp(fsClient, now),
        });
      }
      tx.update(refFor(paths.invite(workspaceId, inviteId)), { accepted_at: toFsTimestamp(fsClient, now) });
      tx.delete(refFor(paths.inviteLock(workspaceId, hash)));
      return {
        invite: { ...fromFsDeep(invite), id: inviteId, accepted_at: now },
        member_created: !memberRaw,
      };
    });
  }

  async function revokeInvite(workspaceId, inviteId, { now = nowIso() } = {}) {
    return db.runTransaction(async (tx) => {
      const inviteRaw = await readDoc(tx, paths.invite(workspaceId, inviteId));
      if (!inviteRaw) throw new HttpError(404, 'Invite not found');
      const hash = sha256Hex(inviteRaw.data.email);
      const lock = await readDoc(tx, paths.inviteLock(workspaceId, hash));
      tx.update(refFor(paths.invite(workspaceId, inviteId)), { revoked_at: toFsTimestamp(fsClient, now) });
      if (lock && lock.data.invite_id === inviteId) {
        tx.delete(refFor(paths.inviteLock(workspaceId, hash)));
      }
      return { ...fromFsDeep(inviteRaw.data), id: inviteId, revoked_at: now };
    });
  }

  async function listMembers(workspaceId) {
    const docs = await queryDocs(null, col.members(workspaceId));
    return docs.map((d) => ({ workspace_id: workspaceId, user_id: d.id, ...fromFsDeep(d.data) }));
  }

  async function setMemberRole(workspaceId, userId, role, { now = nowIso() } = {}) {
    if (!['owner', 'member'].includes(role)) throw new HttpError(400, 'role must be owner or member');
    return db.runTransaction(async (tx) => {
      const memberRaw = await readDoc(tx, paths.member(workspaceId, userId));
      if (!memberRaw) throw new HttpError(404, 'Member not found');
      if (memberRaw.data.role === 'owner' && role !== 'owner') {
        const owners = await queryDocs(tx, col.members(workspaceId).where('role', '==', 'owner').limit(2));
        if (owners.length <= 1) {
          throw new HttpError(409, 'Cannot demote the last owner of a workspace', undefined, 'last_owner');
        }
      }
      tx.update(refFor(paths.member(workspaceId, userId)), { role });
      return { workspace_id: workspaceId, user_id: userId, ...memberRaw.data, role };
    });
  }

  async function removeMember(workspaceId, userId) {
    return db.runTransaction(async (tx) => {
      const memberRaw = await readDoc(tx, paths.member(workspaceId, userId));
      if (!memberRaw) throw new HttpError(404, 'Member not found');
      if (memberRaw.data.role === 'owner') {
        const owners = await queryDocs(tx, col.members(workspaceId).where('role', '==', 'owner').limit(2));
        if (owners.length <= 1) {
          throw new HttpError(409, 'Cannot remove the last owner of a workspace', undefined, 'last_owner');
        }
      }
      tx.delete(refFor(paths.member(workspaceId, userId)));
      return { removed: true };
    });
  }

  async function createApiKey({ id, workspaceId, keyHash, prefix, label, createdBy, now = nowIso() }) {
    const row = {
      id, workspace_id: workspaceId, key_hash: keyHash, prefix, label, created_by: createdBy,
      created_at: now, last_used_at: null, revoked_at: null,
    };
    await refFor(paths.apiKey(id)).set({
      workspace_id: workspaceId, key_hash: keyHash, prefix, label, created_by: createdBy,
      created_at: toFsTimestamp(fsClient, now), last_used_at: null, revoked_at: null,
    });
    return row;
  }

  async function revokeApiKey(workspaceId, keyId, { now = nowIso() } = {}) {
    const raw = await readDoc(null, paths.apiKey(keyId));
    if (!raw || raw.data.workspace_id !== workspaceId) throw new HttpError(404, 'API key not found');
    await refFor(paths.apiKey(keyId)).update({ revoked_at: toFsTimestamp(fsClient, now) });
    return { id: keyId, ...fromFsDeep(raw.data), revoked_at: now };
  }

  async function listApiKeys(workspaceId) {
    const docs = await queryDocs(
      null,
      col.apiKeys().where('workspace_id', '==', workspaceId).orderBy('created_at', 'desc')
    );
    return docs.map((d) => ({ id: d.id, ...fromFsDeep(d.data) }));
  }

  async function findApiKeysByPrefix(prefix) {
    const docs = await queryDocs(null, col.apiKeys().where('prefix', '==', prefix));
    return docs.map((d) => ({ id: d.id, ...fromFsDeep(d.data) }));
  }

  function normalizeExportRow(kind, row, now) {
    const out = { ...row };
    if (kind === 'task') {
      out.outcome ??= null; out.acceptance ??= null; out.state ??= 'scheduled';
      out.project ??= null; out.goal_id ??= null; out.owner_agent ??= null;
      out.next_check_at ??= null; out.condition ??= null; out.timeout_at ??= null;
      out.needs_by ??= null; out.last_checked_at ??= null; out.links ??= [];
      out.action_item_id ??= null; out.created_by ??= null;
      out.created_at ??= now; out.updated_at ??= out.created_at;
    } else if (kind === 'goal') {
      out.outcome ??= ''; out.status_note ??= null; out.next_steps ??= null;
      out.state ??= 'active'; out.owner_agent ??= null; out.target_date ??= null;
      out.counts = emptyGoalCounts();
      out.created_at ??= now; out.updated_at ??= out.created_at;
    } else if (kind === 'item') {
      out.context ??= null; out.options ??= []; out.kind ??= null;
      out.recommendation ??= null; out.needs_by ??= null; out.if_missed ??= null;
      out.amount ??= null; out.links ??= []; out.dedupe_key ??= null;
      out.status ??= 'open'; out.answer ??= null; out.answer_option ??= null;
      out.answer_note ??= null; out.answered_at ??= null; out.answered_by ??= null;
      out.deferred_until ??= null; out.drop_reason ??= null; out.queue_task_id ??= null;
      out.source ??= null; out.created_by ??= null;
      out.created_at ??= now; out.updated_at ??= out.created_at;
    } else if (kind === 'task_event') {
      out.task_id ??= null; out.action_item_id ??= null; out.actor ??= null;
      out.data ??= null; out.created_at ??= now; out.legacy_id = row.legacy_id ?? row.id ?? null;
    } else if (kind === 'goal_event') {
      out.goal_id ??= null; out.actor ??= null; out.data ??= null;
      out.created_at ??= now; out.legacy_id = row.legacy_id ?? row.id ?? null;
    } else if (kind === 'heartbeat') {
      out.tasks_checked ??= 0; out.transitions ??= 0; out.items_created ??= 0;
      out.errors ??= 0; out.detail ??= null; out.note ??= null; out.source ??= null;
      out.ran_at ??= now; out.legacy_id = row.legacy_id ?? row.id ?? null;
    }
    return out;
  }

  // Idempotent migration import (spec §7). Deterministic ids for workspace/goals/tasks/items;
  // events/heartbeats use auto ids plus legacy_id and are skipped on re-run by legacy_id.
  async function importExportData({
    workspaceId = DEFAULT_WORKSPACE_ID,
    workspaceName = 'Default',
    workspaceSlug = DEFAULT_WORKSPACE_SLUG,
    ownerEmail = null,
    data,
    source = 'export.json',
    sourceHash = null,
    migrationId = 'sqlite_v2',
    now = nowIso(),
  }) {
    const wid = workspaceId;
    let createdWorkspace = false;
    let createdInvite = false;
    const existingWs = await resolveWorkspace(wid);
    if (!existingWs) {
      const inviteId = ownerEmail ? `inv_${sha256Hex(String(ownerEmail).toLowerCase()).slice(0, 12)}` : null;
      await createWorkspace({
        id: wid, name: workspaceName, slug: workspaceSlug, createdBy: 'migration',
        ownerEmail, inviteId, now,
      });
      createdWorkspace = true;
      createdInvite = Boolean(ownerEmail);
    } else if (ownerEmail) {
      const email = String(ownerEmail).trim().toLowerCase();
      const lock = await readDoc(null, paths.inviteLock(wid, sha256Hex(email)));
      const owners = await queryDocs(null, col.members(wid).where('role', '==', 'owner').limit(1));
      if (!lock && owners.length === 0) {
        await createInvite(wid, {
          id: `inv_${sha256Hex(email).slice(0, 12)}`, email, role: 'owner',
          invitedBy: 'migration', now,
        });
        createdInvite = true;
      }
    }

    const ws = makeWorkspaceStore(wid);
    const skipped = { goals: 0, tasks: 0, action_items: 0, task_events: 0, goal_events: 0, heartbeats: 0 };
    const ops = [];
    let batch = db.batch();
    let batchCount = 0;
    async function flush() {
      if (batchCount > 0) { await batch.commit(); batch = db.batch(); batchCount = 0; }
    }
    function queueWrite(fn) {
      fn(batch);
      batchCount += 1;
      ops.push(1);
    }

    // Goals, tasks, action items: existing ids preserved; skip if already present.
    for (const g of data.goals || []) {
      const existing = await readDoc(null, paths.goal(wid, g.id));
      if (existing) { skipped.goals += 1; continue; }
      const row = normalizeExportRow('goal', g, now);
      queueWrite((b) => b.set(refFor(paths.goal(wid, g.id)), rowToDoc(fsClient, 'goal', row)));
      if (batchCount >= 400) await flush();
    }
    for (const t of data.tasks || []) {
      const existing = await readDoc(null, paths.task(wid, t.id));
      if (existing) { skipped.tasks += 1; continue; }
      const row = normalizeExportRow('task', t, now);
      queueWrite((b) => b.set(refFor(paths.task(wid, t.id)), rowToDoc(fsClient, 'task', row)));
      if (batchCount >= 400) await flush();
    }
    for (const it of data.action_items || []) {
      const existing = await readDoc(null, paths.item(wid, it.id));
      if (existing) { skipped.action_items += 1; continue; }
      const row = normalizeExportRow('item', it, now);
      queueWrite((b) => b.set(refFor(paths.item(wid, it.id)), rowToDoc(fsClient, 'item', row)));
      if (batchCount >= 400) await flush();
    }
    await flush();

    // Events and heartbeats: auto ids, legacy_id set, skip on re-run by legacy_id.
    async function existingLegacyIds(collectionRef) {
      const docs = await queryDocs(null, collectionRef);
      return new Set(docs.map((d) => d.data.legacy_id).filter((v) => v !== undefined && v !== null));
    }
    const taskEventLegacy = await existingLegacyIds(col.taskEvents(wid));
    for (const ev of [...(data.task_events || [])].sort((a, b) => Number(a.id) - Number(b.id))) {
      const row = normalizeExportRow('task_event', ev, now);
      if (row.legacy_id !== null && taskEventLegacy.has(row.legacy_id)) { skipped.task_events += 1; continue; }
      const ref = col.taskEvents(wid).doc();
      queueWrite((b) => b.set(ref, rowToDoc(fsClient, 'event', { ...row, workspace_id: wid })));
      if (batchCount >= 400) await flush();
    }
    const goalEventLegacy = await existingLegacyIds(col.goalEvents(wid));
    for (const ev of [...(data.goal_events || [])].sort((a, b) => Number(a.id) - Number(b.id))) {
      const row = normalizeExportRow('goal_event', ev, now);
      if (row.legacy_id !== null && goalEventLegacy.has(row.legacy_id)) { skipped.goal_events += 1; continue; }
      const ref = col.goalEvents(wid).doc();
      queueWrite((b) => b.set(ref, rowToDoc(fsClient, 'event', { ...row, workspace_id: wid })));
      if (batchCount >= 400) await flush();
    }
    const hbLegacy = await existingLegacyIds(col.heartbeats(wid));
    for (const hb of [...(data.heartbeats || [])].sort((a, b) => Number(a.id) - Number(b.id))) {
      const row = normalizeExportRow('heartbeat', hb, now);
      if (row.legacy_id !== null && hbLegacy.has(row.legacy_id)) { skipped.heartbeats += 1; continue; }
      const ref = col.heartbeats(wid).doc();
      const doc = rowToDoc(fsClient, 'heartbeat', row);
      doc.legacy_id = row.legacy_id;
      queueWrite((b) => b.set(ref, doc));
      if (batchCount >= 400) await flush();
    }
    await flush();

    // Lock documents: dedupe locks (live item only) and task-open locks.
    const duplicates = [];
    const items = data.action_items || [];
    const dedupeGroups = new Map();
    for (const it of items) {
      if (it.dedupe_key === null || it.dedupe_key === undefined || it.dedupe_key === '') continue;
      if (!dedupeGroups.has(it.dedupe_key)) dedupeGroups.set(it.dedupe_key, []);
      dedupeGroups.get(it.dedupe_key).push(it);
    }
    const lockBatch = db.batch();
    let lockCount = 0;
    for (const [key, group] of dedupeGroups.entries()) {
      let chosen = group[0];
      if (group.length > 1) {
        const live = group.filter((i) => i.status === 'open' || i.status === 'deferred');
        const pool = live.length ? live : group;
        pool.sort((a, b) => (String(a.created_at || '') < String(b.created_at || '') ? 1 : -1));
        chosen = pool[0];
        duplicates.push({ kind: 'dedupe_key', dedupe_key: key, chosen_item_id: chosen.id, item_ids: group.map((i) => i.id) });
      }
      const hash = sha256Hex(key);
      const existing = await readDoc(null, paths.itemLock(wid, hash));
      if (existing && existing.data.item_id && existing.data.item_id !== chosen.id) {
        duplicates.push({ kind: 'dedupe_lock_conflict', dedupe_key: key, existing_item_id: existing.data.item_id, chosen_item_id: chosen.id });
        continue;
      }
      lockBatch.set(refFor(paths.itemLock(wid, hash)), {
        item_id: chosen.id, task_id: chosen.task_id, dedupe_key: key,
        created_at: toFsTimestamp(fsClient, now),
      });
      lockCount += 1;
    }
    const openGroups = new Map();
    for (const it of items) {
      if (it.status !== 'open' && it.status !== 'deferred') continue;
      if (!openGroups.has(it.task_id)) openGroups.set(it.task_id, []);
      openGroups.get(it.task_id).push(it);
    }
    for (const [taskId, group] of openGroups.entries()) {
      const sorted = [...group].sort((a, b) => {
        const ac = String(a.created_at || '');
        const bc = String(b.created_at || '');
        if (ac !== bc) return ac < bc ? -1 : 1;
        return String(a.id) < String(b.id) ? -1 : 1;
      });
      const chosen = sorted[0];
      if (group.length > 1) {
        duplicates.push({ kind: 'task_open', task_id: taskId, chosen_item_id: chosen.id, item_ids: group.map((i) => i.id) });
      }
      const existing = await readDoc(null, paths.taskOpenLock(wid, taskId));
      if (existing && existing.data.item_id && existing.data.item_id !== chosen.id) {
        duplicates.push({ kind: 'task_open_lock_conflict', task_id: taskId, existing_item_id: existing.data.item_id, chosen_item_id: chosen.id });
        continue;
      }
      lockBatch.set(refFor(paths.taskOpenLock(wid, taskId)), {
        item_id: chosen.id, task_id: taskId, created_at: toFsTimestamp(fsClient, now),
      });
      lockCount += 1;
    }
    if (lockCount > 0) await lockBatch.commit();

    // Recompute goals.counts and state/summary from the copied data.
    const reconciled = await ws.reconcileSummary({ now });

    const counts = {
      goals: (data.goals || []).length,
      tasks: (data.tasks || []).length,
      action_items: (data.action_items || []).length,
      task_events: (data.task_events || []).length,
      goal_events: (data.goal_events || []).length,
      heartbeats: (data.heartbeats || []).length,
    };
    await refFor(`meta/migrations/${migrationId}`).set({
      applied_at: toFsTimestamp(fsClient, now),
      source,
      source_hash: sourceHash,
      workspace_id: wid,
      counts,
      duplicates,
    });

    return {
      workspace_id: wid,
      created_workspace: createdWorkspace,
      created_invite: createdInvite,
      counts,
      skipped,
      duplicates,
      locks_written: lockCount,
      summary: reconciled,
    };
  }

  const store = {
    kind: 'firestore',
    projectId,
    client: fsClient,
    db,
    init: async () => { await ensureDefaultWorkspace(); },
    close: async () => { if (typeof db.terminate === 'function') await db.terminate(); },
    forWorkspace: (id) => makeWorkspaceStore(id || workspaceId),
    resolveWorkspace,
    ensureDefaultWorkspace,
    createWorkspace,
    createInvite,
    listPendingInvitesByEmail,
    claimInvite,
    revokeInvite,
    listMembers,
    setMemberRole,
    removeMember,
    createApiKey,
    revokeApiKey,
    listApiKeys,
    findApiKeysByPrefix,
    reconcileWorkspaceSummary: (wid, opts) => makeWorkspaceStore(wid).reconcileSummary(opts),
    importExportData,
  };
  return store;
}
