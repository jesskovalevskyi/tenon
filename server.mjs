#!/usr/bin/env node
// Tasks service — joint agent/human task list.
// Node 24, built-in node:sqlite, no npm dependencies for local/SQLite mode.
// Env: PORT (default 8080), TASKS_DB (default /data/tasks.sqlite),
//      TENON_STORE=sqlite|firestore (default sqlite), TENON_FIRESTORE_PROJECT,
//      TENON_DEFAULT_WORKSPACE (default ws_default).

import http from 'node:http';
import { createSqliteStore } from './lib/store-sqlite.mjs';
import { createFirestoreStore } from './lib/store-firestore.mjs';
import {
  SERVICE_VERSION,
  STATES,
  GOAL_STATES,
  ACTION_ITEM_KINDS,
  TRANSITIONS,
  TERMINAL_STATES,
  IN_PROGRESS_STATE_SET,
  HttpError,
  normalizeOption,
  normalizeOptions,
  itemKindOf,
  findOption,
  nowIso,
  newId,
  parseJson,
  jsonText,
  hasEvidence,
  toIso,
  requiredString,
  optionalString,
  optionalNextSteps,
  optionalArray,
  optionalNumber,
  optionalDate,
  nonNegativeInt,
  goalOut,
  goalEventOut,
  taskOut,
  actionItemOut,
  eventOut,
  heartbeatOut,
  esc,
  fmtTime,
  conditionText,
} from './lib/core.mjs';

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const DB_PATH = process.env.TASKS_DB || '/data/tasks.sqlite';
const STALE_ENV = Number(process.env.TASKS_STALE_MINUTES);
const STALE_AFTER_MINUTES = Number.isFinite(STALE_ENV) && STALE_ENV > 0 ? STALE_ENV : 30;
const DEFAULT_WORKSPACE = process.env.TENON_DEFAULT_WORKSPACE || 'ws_default';
const STORE_KIND = String(process.env.TENON_STORE || 'sqlite').toLowerCase();
if (!['sqlite', 'firestore'].includes(STORE_KIND)) {
  throw new Error(`TENON_STORE must be sqlite or firestore (got ${STORE_KIND})`);
}

const store = STORE_KIND === 'firestore'
  ? await createFirestoreStore({
      projectId: process.env.TENON_FIRESTORE_PROJECT || null,
      workspaceId: DEFAULT_WORKSPACE,
      staleAfterMinutes: STALE_AFTER_MINUTES,
    })
  : createSqliteStore({ dbPath: DB_PATH, staleAfterMinutes: STALE_AFTER_MINUTES });

await store.init();
const db = store.kind === 'sqlite' ? store.db : null;
const runMigrations = store.kind === 'sqlite' ? store.runMigrations : () => {};

async function resolveRequestWorkspace(req) {
  const rawHeader = req.headers['x-tenon-workspace'];
  const ref = typeof rawHeader === 'string' && rawHeader.trim() ? rawHeader.trim() : DEFAULT_WORKSPACE;
  const workspace = await store.resolveWorkspace(ref);
  if (!workspace) throw new HttpError(404, 'Workspace not found');
  return { ws: store.forWorkspace(workspace.id), workspace };
}

async function nextStepsFields(ws, row) {
  const explicit = typeof row.next_steps === 'string' ? row.next_steps.trim() : '';
  if (explicit) {
    return { next_steps_effective: explicit, next_steps_source: 'explicit' };
  }
  const derived = await ws.derivedNextSteps(row.id);
  if (derived) {
    return { next_steps_effective: derived, next_steps_source: 'derived' };
  }
  return { next_steps_effective: null, next_steps_source: 'none' };
}

async function goalWithRollup(ws, row) {
  return {
    ...goalOut(row),
    ...(await nextStepsFields(ws, row)),
    counts: await ws.goalCounts(row.id),
    blocked: await ws.goalBlockedItems(row.id),
  };
}

async function requireGoalExists(ws, goalId) {
  if (goalId === null || goalId === undefined || goalId === '') return null;
  if (typeof goalId !== 'string') throw new HttpError(400, 'goal_id must be a string');
  if (!(await ws.getGoalRow(goalId))) throw new HttpError(400, `Unknown goal_id: ${goalId}`);
  return goalId;
}

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function fmtDay(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return esc(iso);
  return `${MONTHS_SHORT[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function fmtHumanTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return esc(iso);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${MONTHS_SHORT[d.getUTCMonth()]} ${d.getUTCDate()} ${hh}:${mm} UTC`;
}

function fmtAgeCompact(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

function fmtRelDuration(ms) {
  const abs = Math.abs(ms);
  if (abs < 60_000) return `${Math.max(1, Math.round(abs / 1000))}s`;
  const m = Math.floor(abs / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  return `${d}d`;
}

function progressLine(counts) {
  return `Progress: ${counts.tasks_done}/${counts.tasks_total} tasks done · ${counts.tasks_in_progress} in progress (${counts.blocked_on_owner} blocked on owner) · ${counts.tasks_dropped} dropped`;
}

function livenessHtml(task, hb) {
  if (!task.last_checked_at) {
    return task.state === 'scheduled' ? ' · <span class="meta">not started</span>' : '';
  }
  const checkedMs = Date.parse(task.last_checked_at);
  if (Number.isNaN(checkedMs)) {
    return task.state === 'scheduled' ? ' · <span class="meta">not started</span>' : '';
  }
  const ageMs = Math.max(0, Date.now() - checkedMs);
  if (ageMs <= 15 * 60 * 1000 && !hb.stale) {
    return ' · <span class="live-badge">Working now</span>';
  }
  return ` · <span class="meta">last checked ${fmtAgeCompact(ageMs / 1000)} ago</span>`;
}

function taskMetaLineHtml(task, inlineItem, hb) {
  const ownerHtml = task.owner_agent
    ? `owner: ${esc(task.owner_agent)}`
    : '<span class="owner-unassigned">owner: unassigned</span>';
  const parts = [ownerHtml];
  if (task.state === 'scheduled') {
    if (task.next_check_at) {
      const diff = Date.parse(task.next_check_at) - Date.now();
      if (Number.isFinite(diff) && diff >= 0) {
        parts.push(`starts in ${fmtRelDuration(diff)} (${fmtHumanTime(task.next_check_at)})`);
      } else {
        parts.push(`<span class="overdue">start overdue ${fmtRelDuration(diff)}</span>`);
      }
    } else {
      parts.push('<span class="overdue">start not scheduled</span>');
    }
    if (task.needs_by) parts.push(`due ${fmtDay(task.needs_by)}`);
  } else if (task.state === 'blocked_on_owner') {
    if (inlineItem) {
      const by = inlineItem.needs_by ? ` (by ${fmtDay(inlineItem.needs_by)})` : '';
      parts.push(`waiting on owner: ${esc(inlineItem.headline)}${by}`);
    } else {
      parts.push('waiting on owner');
      if (task.needs_by) parts.push(`due ${fmtDay(task.needs_by)}`);
    }
  } else if (task.state === 'waiting_on_condition') {
    const cond = conditionText(task.condition);
    parts.push(`waiting on: ${esc(cond || 'condition')}`);
    if (task.next_check_at) parts.push(`check ${fmtDay(task.next_check_at)}`);
    if (task.needs_by) parts.push(`due ${fmtDay(task.needs_by)}`);
  }
  return `<div class="meta">${parts.join(' · ')}${livenessHtml(task, hb)}</div>`;
}

function fmtAge(seconds) {
  if (seconds === null || seconds === undefined) return 'never';
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  if (h < 24) return `${h}h ${rem}m ago`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h ago`;
}

function fmtDuration(seconds) {
  if (seconds === null || seconds === undefined) return 'no deadline';
  const abs = Math.abs(Math.floor(seconds));
  const sign = seconds < 0 ? 'overdue ' : 'left ';
  if (abs < 60) return `${sign}${abs}s`;
  const m = Math.floor(abs / 60);
  if (m < 60) return `${sign}${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${sign}${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  return `${sign}${d}d ${h % 24}h`;
}

function linkListHtml(links) {
  if (!Array.isArray(links) || links.length === 0) return '';
  const parts = [];
  for (const link of links) {
    let url = null;
    let label = null;
    if (typeof link === 'string') {
      url = link;
      label = link;
    } else if (link && typeof link === 'object') {
      url = link.url || link.href || null;
      label = link.label || link.title || link.name || url;
    }
    if (!url || typeof url !== 'string') continue;
    let safeUrl = null;
    try {
      const u = new URL(url);
      if (u.protocol === 'http:' || u.protocol === 'https:') safeUrl = u.href;
    } catch {
      safeUrl = null;
    }
    if (safeUrl) {
      parts.push(
        `<a href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">${esc(label || safeUrl)}</a>`
      );
    } else {
      parts.push(`<span>${esc(label || url)}</span>`);
    }
  }
  return parts.length ? `<div class="links">Links: ${parts.join(' · ')}</div>` : '';
}

function stateBadge(state) {
  return `<span class="badge state-${esc(state)}">${esc(state)}</span>`;
}

function nextStepsHtml(goal) {
  if (!goal || !goal.next_steps_effective || goal.next_steps_source === 'none') return '';
  let suffix = '';
  if (goal.next_steps_source === 'explicit' && goal.updated_at) {
    const ageMs = Date.now() - Date.parse(goal.updated_at);
    if (Number.isFinite(ageMs) && ageMs > 24 * 60 * 60 * 1000) {
      const days = Math.max(1, Math.floor(ageMs / (24 * 60 * 60 * 1000)));
      suffix = ` <span class="meta"> · set ${days}d ago</span>`;
    }
  }
  return `<p class="next-steps"><strong>Next:</strong> ${esc(goal.next_steps_effective)}${suffix}</p>`;
}

const PAGE_CSS = `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; font: 16px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f4f5f7; color: #1f2937; }
  main { max-width: 860px; margin: 0 auto; }
  h1 { font-size: 1.35rem; margin: 0 0 4px; }
  h2 { font-size: 1.05rem; margin: 22px 0 8px; display: flex; align-items: center; gap: 8px; }
  .sub { color: #6b7280; font-size: .85rem; margin-bottom: 12px; }
  .banner { padding: 10px 12px; border-radius: 10px; margin: 10px 0; font-size: .9rem; }
  .banner.stale { background: #fee2e2; color: #991b1b; border: 1px solid #fecaca; font-weight: 600; }
  .banner.err { background: #fee2e2; color: #991b1b; border: 1px solid #fecaca; font-weight: 600; }
  .banner.ok { background: #dcfce7; color: #166534; border: 1px solid #bbf7d0; }
  .banner.flash { font-weight: 600; }
  .card { background: #fff; border-radius: 12px; padding: 12px 14px; margin-bottom: 10px; box-shadow: 0 1px 2px rgba(0,0,0,.06); border: 1px solid #e5e7eb; }
  .queue-item { border-left: 4px solid #d97706; }
  .goal-card { border-left: 4px solid #2563eb; }
  .goal-card { position: relative; cursor: pointer; }
  .goal-card:hover, .goal-card:focus-within { border-color: #93c5fd; box-shadow: 0 2px 8px rgba(37,99,235,.12); background: #f8fafc; }
  .goal-title { font-weight: 700; font-size: 1.05rem; color: inherit; text-decoration: none; }
  .goal-title::after { content: ""; position: absolute; inset: 0; border-radius: 12px; }
  .goal-title:focus-visible::after { outline: 2px solid #1d4ed8; outline-offset: 2px; }
  .goal-card a:not(.goal-title) { position: relative; z-index: 1; }
  a.goal-title:hover { text-decoration: underline; color: #1d4ed8; }
  .status-note { margin: 8px 0 6px; white-space: pre-line; }
  .next-steps { margin: 6px 0 4px; white-space: pre-line; color: #374151; }
  .progress { font-size: .85rem; color: #374151; margin-top: 4px; }
  .goal-blocked { margin: 8px 0 0; padding-left: 18px; font-size: .88rem; }
  .goal-blocked li { margin-top: 3px; }
  .goal-blocked-headline { font-weight: 600; }
  .goal-due { color: #6b7280; font-size: .8rem; margin-left: 6px; }
  .goal-due.overdue { color: #b91c1c; font-weight: 700; }
  .task-due.overdue { color: #b91c1c; font-weight: 700; }
  .overdue { color: #b91c1c; font-weight: 700; }
  .owner-unassigned { color: #b45309; font-weight: 600; }
  .live-badge { background: #dcfce7; color: #166534; border-radius: 999px; padding: 1px 7px; font-size: .72rem; font-weight: 700; }
  .closed-group-title { font-size: .92rem; margin: 14px 0 6px; color: #374151; }
  .inline-item { margin-top: 10px; padding: 8px 0 0 10px; border-left: 3px solid #d97706; }
  .closed-task .title { text-decoration: line-through; }
  details { margin-top: 22px; }
  summary { cursor: pointer; font-size: 1.05rem; font-weight: 600; margin-bottom: 8px; }
  .state-active { background: #dbeafe; color: #1e40af; }
  .state-paused { background: #fef3c7; color: #92400e; }
  .state-done { background: #dcfce7; color: #166534; }
  .state-dropped { background: #f3f4f6; color: #6b7280; }
  .queue-item.is-overdue { border-left-color: #dc2626; }
  .headline { font-weight: 700; }
  .row { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; }
  .title { font-weight: 600; }
  .meta { color: #6b7280; font-size: .82rem; margin-top: 2px; }
  .question { margin-top: 4px; }
  .context { color: #374151; font-size: .9rem; white-space: pre-line; margin-top: 4px; }
  .rec { margin-top: 6px; font-size: .9rem; color: #065f46; }
  .deadline { margin-top: 6px; font-size: .85rem; color: #374151; }
  .deadline.overdue { color: #b91c1c; font-weight: 700; }
  .acceptance { margin-top: 4px; font-size: .88rem; color: #374151; }
  .links { margin-top: 6px; font-size: .82rem; word-break: break-word; }
  .links a { color: #1d4ed8; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: .72rem; font-weight: 600; white-space: nowrap; background: #e5e7eb; color: #374151; }
  .state-blocked_on_owner { background: #fef3c7; color: #92400e; }
  .state-scheduled { background: #dbeafe; color: #1e40af; }
  .state-waiting_on_condition { background: #ede9fe; color: #5b21b6; }
  .state-done { background: #dcfce7; color: #166534; }
  .state-dropped { background: #f3f4f6; color: #6b7280; }
  .empty { background: #fff; border: 1px dashed #d1d5db; border-radius: 12px; padding: 14px; color: #6b7280; }
  .count { background: #1f2937; color: #fff; border-radius: 999px; padding: 1px 8px; font-size: .75rem; }
  .back { display: inline-block; margin-bottom: 10px; color: #1d4ed8; font-size: .88rem; text-decoration: none; }
  .back:hover { text-decoration: underline; }
  .table-wrap { overflow-x: auto; background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; }
  .task-table { width: 100%; border-collapse: collapse; font-size: .85rem; }
  .task-table th { text-align: left; font-size: .75rem; text-transform: uppercase; letter-spacing: .03em; color: #6b7280; padding: 8px 10px; border-bottom: 1px solid #e5e7eb; white-space: nowrap; }
  .task-table td { padding: 8px 10px; border-bottom: 1px solid #f1f2f4; vertical-align: top; }
  .task-table tr:last-child td { border-bottom: none; }
  .task-table .task-title { font-weight: 600; }
  .task-row.muted { opacity: .55; }
  .task-row.muted .task-title { font-weight: 500; text-decoration: line-through; }
  .controls { margin-top: 10px; display: flex; flex-direction: column; gap: 6px; }
  .action-form { margin: 0; }
  .option-list { display: flex; flex-wrap: wrap; gap: 6px; }
  .btn { display: inline-flex; align-items: center; gap: 6px; padding: 7px 11px; border: 1px solid #d1d5db; border-radius: 8px; background: #fff; color: #1f2937; font: inherit; font-size: .88rem; font-weight: 600; cursor: pointer; }
  .btn:hover { background: #f9fafb; }
  .btn.primary { background: #1d4ed8; border-color: #1d4ed8; color: #fff; }
  .btn.primary:hover { background: #1e40af; }
  .btn.small { padding: 4px 8px; font-size: .8rem; }
  .btn.danger { color: #b91c1c; border-color: #fecaca; }
  .btn:disabled { opacity: .5; cursor: default; }
  .option-btn { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; text-align: left; max-width: 100%; }
  .opt-label { font-weight: 600; }
  .opt-consequence { font-size: .78rem; color: #6b7280; font-weight: 400; }
  .rec-badge { background: #dcfce7; color: #166534; border-radius: 999px; padding: 1px 7px; font-size: .7rem; font-weight: 700; }
  details.other, details.more { margin-top: 6px; }
  details.other summary, details.more summary { cursor: pointer; font-size: .85rem; font-weight: 600; color: #4b5563; margin: 0; }
  textarea, input[type="text"] { width: 100%; padding: 8px; border: 1px solid #d1d5db; border-radius: 8px; font: inherit; }
  .action-form textarea { margin-bottom: 6px; }
  .more-body { margin-top: 6px; display: flex; flex-direction: column; gap: 6px; }
  .inline-form { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 0; }
  .more-label { font-size: .8rem; color: #6b7280; }
  .drop-form input[type="text"] { flex: 1 1 180px; width: auto; padding: 6px 8px; font-size: .85rem; }
  .closed-item { border-left: 4px solid #d1d5db; opacity: .88; }
  .closed-item .headline { font-weight: 600; }
  .closed-meta { color: #6b7280; font-size: .8rem; margin-top: 3px; }
  footer { margin: 24px 0 8px; color: #6b7280; font-size: .8rem; }
  footer a { color: #4b5563; margin-right: 10px; }
  @media (max-width: 520px) {
    body { padding: 10px; }
    .row { flex-direction: column; gap: 4px; }
  }
`;

const FLASH_OK_CODES = new Set(['answered', 'answered_text', 'done', 'deferred', 'dropped']);
const FLASH_ERR_CODES = new Set([
  'already_answered',
  'empty_answer',
  'unknown_option',
  'reason_required',
  'bad_defer',
  'bad_request',
  'not_found',
]);

function displayOptions(options) {
  if (!Array.isArray(options)) return [];
  return options.map((raw, i) => {
    try {
      return normalizeOption(raw, i);
    } catch {
      return { key: String(raw ?? ''), label: String(raw ?? '') };
    }
  });
}

async function flashHtml(ws, url) {
  const code = url.searchParams.get('flash');
  if (!code || (!FLASH_OK_CODES.has(code) && !FLASH_ERR_CODES.has(code))) return '';
  const itemId = url.searchParams.get('item');
  const item = itemId ? await ws.getActionItemRow(itemId) : null;
  let message = '';

  if (code === 'answered') {
    if (item) {
      const opt = findOption(parseJson(item.options, []), item.answer_option);
      const label = opt ? opt.label : (item.answer_option || item.answer || '');
      message = `Answered: ${item.headline} — ${label}`;
    } else {
      message = 'Answered';
    }
  } else if (code === 'answered_text') {
    message = 'Answer sent';
  } else if (code === 'done') {
    message = 'Marked done';
  } else if (code === 'deferred') {
    message = item
      ? `Deferred: ${item.headline} until ${fmtTime(item.deferred_until)}`
      : 'Deferred';
  } else if (code === 'dropped') {
    message = item ? `Dropped: ${item.headline}` : 'Dropped';
  } else if (code === 'already_answered') {
    if (item && item.status === 'dropped') {
      message = `Already dropped: ${item.drop_reason || ''}`;
    } else if (item) {
      message = `Already answered: ${item.answer || ''}`;
    } else {
      message = 'Already answered';
    }
  } else if (code === 'empty_answer') {
    message = 'Answer cannot be empty';
  } else if (code === 'unknown_option') {
    message = 'That option is not available for this item';
  } else if (code === 'reason_required') {
    message = 'A reason is required to drop an item';
  } else if (code === 'bad_defer') {
    message = 'Choose a defer time between 1 and 720 hours';
  } else if (code === 'not_found') {
    message = 'Action item not found';
  } else {
    message = 'Could not update that item';
  }

  const cls = FLASH_ERR_CODES.has(code) ? 'err' : 'ok';
  return `<div class="banner ${cls} flash">${esc(message)}</div>`;
}

function actionControls(item, returnPath) {
  const id = encodeURIComponent(item.id);
  const hidden = `<input type="hidden" name="return" value="${esc(returnPath)}">`;
  const options = displayOptions(item.options);
  let kind = item.kind || (options.length > 0 ? 'decision' : 'info');
  if (kind === 'decision' && options.length === 0) kind = 'info';

  let main = '';
  if (kind === 'decision') {
    main = `<form method="post" action="/ui/action-items/${id}/answer" class="action-form">
      ${hidden}
      <div class="option-list">
        ${options.map((opt) => `<button type="submit" name="option" value="${esc(opt.key)}" class="btn option-btn">
          <span class="opt-label">${esc(opt.label)}</span>
          ${opt.recommended ? '<span class="rec-badge">Recommended</span>' : ''}
          ${opt.consequence ? `<span class="opt-consequence">${esc(opt.consequence)}</span>` : ''}
        </button>`).join('')}
      </div>
    </form>
    <details class="other">
      <summary>Other answer…</summary>
      <form method="post" action="/ui/action-items/${id}/answer" class="action-form">
        ${hidden}
        <textarea name="answer" required maxlength="4000" rows="3" placeholder="Type your answer"></textarea>
        <button type="submit" class="btn">Send answer</button>
      </form>
    </details>`;
  } else if (kind === 'action') {
    main = `<form method="post" action="/ui/action-items/${id}/answer" class="action-form">
      ${hidden}
      <button type="submit" class="btn primary">I did it</button>
    </form>`;
  } else {
    main = `<form method="post" action="/ui/action-items/${id}/answer" class="action-form">
      ${hidden}
      <textarea name="answer" required maxlength="4000" rows="3" placeholder="Your answer"></textarea>
      <button type="submit" class="btn primary">Send answer</button>
    </form>`;
  }

  const more = `<details class="more">
    <summary>More</summary>
    <div class="more-body">
      <form method="post" action="/ui/action-items/${id}/defer" class="inline-form">
        ${hidden}
        <span class="more-label">Defer</span>
        <button type="submit" name="defer_hours" value="4" class="btn small">+4h</button>
        <button type="submit" name="defer_hours" value="24" class="btn small">+1 day</button>
        <button type="submit" name="defer_hours" value="72" class="btn small">+3 days</button>
      </form>
      <form method="post" action="/ui/action-items/${id}/drop" class="inline-form drop-form">
        ${hidden}
        <input type="text" name="reason" required maxlength="1000" placeholder="Reason for dropping (required)">
        <button type="submit" class="btn small danger">Drop</button>
      </form>
    </div>
  </details>`;

  return `<div class="controls">${main}${more}</div>`;
}

const REFRESH_SCRIPT = `<script>
(function () {
  function busy() {
    var el = document.activeElement;
    if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return true;
    var fields = document.querySelectorAll('textarea, input[type="text"], input[type="search"]');
    for (var i = 0; i < fields.length; i++) {
      if (fields[i].value && fields[i].value.trim() !== '') return true;
    }
    return false;
  }
  setInterval(function () {
    if (!busy()) location.reload();
  }, 60000);
  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (form && form.dataset) {
      if (form.dataset.submitting === '1') {
        e.preventDefault();
        return;
      }
      form.dataset.submitting = '1';
    }
    var btn = e.submitter;
    if (btn) {
      setTimeout(function () { btn.disabled = true; }, 0);
    }
  }, true);
})();
</script>`;

async function renderPage(ws, url) {
  const hb = await ws.heartbeatStatus();
  const queue = await ws.queueRows({ filter: 'all' });
  const flash = await flashHtml(ws, url);
  const goalRows = await ws.listGoals({ activeOnly: true });
  const goals = [];
  for (const row of goalRows) goals.push(await goalWithRollup(ws, row));
  const tasks = await ws.listAllTasksOrdered();

  const banner = hb.stale
    ? `<div class="banner stale">${
        hb.last_heartbeat
          ? `Chief of Staff has not checked since ${esc(fmtTime(hb.last_heartbeat.ran_at))} (${esc(fmtAge(hb.age_seconds))}).`
          : 'Chief of Staff has not checked yet — no heartbeat recorded.'
      }</div>`
    : `<div class="banner ok">Chief of Staff checked ${esc(fmtAge(hb.age_seconds))} (${esc(fmtTime(hb.last_heartbeat.ran_at))}).</div>`;

  const goalsHtml = goals.length
    ? goals.map((g) => {
        const blockedItems = g.blocked.length
          ? `<ul class="goal-blocked">${g.blocked.map((item) => {
              const due = item.needs_by
                ? `<span class="goal-due ${item.overdue ? 'overdue' : ''}">needs by ${esc(fmtTime(item.needs_by))}</span>`
                : '<span class="goal-due">no deadline</span>';
              return `<li><a class="goal-blocked-headline" href="/#item-${esc(item.id)}">${esc(item.headline)}</a> ${due}</li>`;
            }).join('')}</ul>`
          : '<div class="meta">Nothing blocked on owner.</div>';
        return `<div class="card goal-card" id="goal-${esc(g.id)}">
          <div class="row">
            <a class="goal-title" href="/goals/${encodeURIComponent(g.id)}">${esc(g.title)}</a>
            <span class="badge state-${esc(g.state)}">${esc(g.state)}</span>
          </div>
          <div class="meta">${g.target_date ? `Target ${esc(g.target_date)}` : 'No target date'} · owner: ${esc(g.owner_agent || 'unassigned')} · ${esc(g.id)}</div>
          ${g.status_note ? `<p class="status-note">${esc(g.status_note)}</p>` : ''}
          ${nextStepsHtml(g)}
          <div class="progress">${progressLine(g.counts)}</div>
          ${blockedItems}
        </div>`;
      }).join('')
    : '<div class="empty">No active goals yet.</div>';

  const queueHtml = queue.length
    ? queue.map((item) => {
        const rec = item.recommendation ? `<div class="rec">Recommendation: ${esc(item.recommendation)}</div>` : '';
        const deadline = item.needs_by
          ? `<div class="deadline ${item.overdue ? 'overdue' : ''}">Due ${esc(fmtTime(item.needs_by))} · ${esc(fmtDuration(item.time_left_seconds))}</div>`
          : '<div class="deadline">No deadline</div>';
        return `<div class="card queue-item ${item.overdue ? 'is-overdue' : ''}" id="item-${esc(item.id)}">
          <div class="headline">${esc(item.headline)}</div>
          <div class="meta">${esc(item.project || 'no project')} · task: ${esc(item.task_title)}</div>
          <div class="question">${esc(item.question)}</div>
          ${item.context ? `<div class="context">${esc(item.context)}</div>` : ''}
          ${rec}
          ${deadline}
          ${linkListHtml(item.links)}
          ${actionControls(item, '/')}
        </div>`;
      }).join('')
    : `<div class="empty">Nothing is waiting on you. Chief of Staff checked ${esc(fmtAge(hb.age_seconds))}.</div>`;

  const tasksHtml = tasks.length
    ? tasks.map((t) => {
        const task = taskOut(t);
        const nextCheck = task.next_check_at ? `Next check ${esc(fmtTime(task.next_check_at))}` : 'No next check set';
        const deadline = task.needs_by ? ` · needs by ${esc(fmtTime(task.needs_by))}` : '';
        return `<div class="card task-item" id="task-${esc(task.id)}">
          <div class="row"><span class="title">${esc(task.title)}</span>${stateBadge(task.state)}</div>
          <div class="meta">${esc(task.project || 'no project')} · owner: ${esc(task.owner_agent || 'unassigned')} · ${esc(task.id)}</div>
          <div class="meta">${nextCheck}${deadline}</div>
          ${task.acceptance ? `<div class="acceptance">Done means: ${esc(task.acceptance)}</div>` : ''}
          ${linkListHtml(task.links)}
        </div>`;
      }).join('')
    : '<div class="empty">No work items yet.</div>';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Goals — Tenon</title>
<style>
${PAGE_CSS}
</style>
</head>
<body>
<main>
  <h1>Goals</h1>
  <div class="sub">Answer, defer, or drop items · refreshed every 60s · other edits stay in chat</div>
  ${banner}
  ${flash}

  <h2>Active goals <span class="count">${goals.length}</span></h2>
  ${goalsHtml}

  <h2>Blocked on owner <span class="count">${queue.length}</span></h2>
  ${queueHtml}

  <details>
    <summary>All tasks <span class="count">${tasks.length}</span></summary>
    ${tasksHtml}
  </details>

  <footer>
    <a href="/health">health</a>
    <a href="/api/goals">goals JSON</a>
    <a href="/api/tasks">tasks JSON</a>
    <a href="/api/queue">queue JSON</a>
    <a href="/api/heartbeat">heartbeat JSON</a>
    <a href="/api/export">export JSON</a>
  </footer>
</main>
${REFRESH_SCRIPT}
</body>
</html>`;
}

async function renderGoalPage(ws, goalRow, url) {
  const goal = { ...goalOut(goalRow), ...(await nextStepsFields(ws, goalRow)) };
  const counts = await ws.goalCounts(goal.id);
  const closed = await ws.goalClosedItems(goal.id);
  const inlineItems = await ws.goalInlineItems(goal.id);
  const hb = await ws.heartbeatStatus();
  const flash = await flashHtml(ws, url);
  const returnPath = `/goals/${goal.id}`;
  const allTasks = (await ws.listTasksByGoal(goal.id, { mode: 'goalPage' })).map(taskOut);

  const stateRank = { blocked_on_owner: 0, scheduled: 1, waiting_on_condition: 2 };
  const inProgress = allTasks
    .filter((t) => IN_PROGRESS_STATE_SET.has(t.state))
    .sort((a, b) => {
      const rank = stateRank[a.state] - stateRank[b.state];
      if (rank) return rank;
      const an = a.needs_by || '9999';
      const bn = b.needs_by || '9999';
      if (an !== bn) return an < bn ? -1 : 1;
      const ac = a.next_check_at || '9999';
      const bc = b.next_check_at || '9999';
      if (ac !== bc) return ac < bc ? -1 : 1;
      return String(b.created_at).localeCompare(String(a.created_at));
    });
  const terminalTasks = allTasks
    .filter((t) => TERMINAL_STATES.has(t.state))
    .sort((a, b) =>
      String(b.updated_at || b.created_at).localeCompare(String(a.updated_at || a.created_at))
    );
  const inlineByTask = new Map();
  for (const item of inlineItems) {
    if (!inlineByTask.has(item.task_id)) inlineByTask.set(item.task_id, item);
  }
  const nowMs = Date.now();

  const inProgressHtml = inProgress.map((t) => {
    const inlineItem = inlineByTask.get(t.id) || null;
    let itemHtml = '';
    if (t.state === 'blocked_on_owner') {
      const item = inlineItem;
      if (item && item.status === 'deferred') {
        itemHtml = `<div class="inline-item" id="item-${esc(item.id)}">
          <div class="headline">${esc(item.headline)}</div>
          <div class="meta">Deferred until ${esc(fmtTime(item.deferred_until))}</div>
          <div class="question">${esc(item.question)}</div>
          ${actionControls(item, returnPath)}
        </div>`;
      } else if (item) {
        const itemOverdue = Boolean(item.needs_by && Date.parse(item.needs_by) < nowMs);
        itemHtml = `<div class="inline-item" id="item-${esc(item.id)}">
          <div class="headline">${esc(item.headline)}</div>
          <div class="meta">needs by <span class="goal-due ${itemOverdue ? 'overdue' : ''}">${esc(fmtTime(item.needs_by))}</span></div>
          <div class="question">${esc(item.question)}</div>
          ${actionControls(item, returnPath)}
        </div>`;
      } else {
        itemHtml = '<div class="meta">No open action item</div>';
      }
    }
    return `<div class="card task-item" id="progress-task-${esc(t.id)}">
      <div class="row"><span class="title">${esc(t.title)}</span>${stateBadge(t.state)}</div>
      ${taskMetaLineHtml(t, inlineItem, hb)}
      ${t.acceptance ? `<div class="acceptance">Done means: ${esc(t.acceptance)}</div>` : ''}
      ${itemHtml}
    </div>`;
  }).join('');

  const inProgressBody = inProgress.length
    ? inProgressHtml
    : `<div class="empty">${
        allTasks.length === 0
          ? 'No tasks in this goal yet.'
          : `Nothing in progress. ${terminalTasks.length} tasks closed.`
      }</div>`;
  const inProgressSection = `<h2>In progress (${counts.tasks_in_progress})</h2>
    ${inProgressBody}`;

  const closedItemsHtml = closed.map((item) => {
    let body = '';
    if (item.status === 'answered') {
      const opts = Array.isArray(item.options) ? item.options : parseJson(item.options, []);
      const opt = findOption(opts, item.answer_option);
      const optLabel = item.answer_option ? (opt ? opt.label : item.answer_option) : null;
      body = `<div class="closed-meta">Answered: ${esc(item.answer || '')}${
        optLabel ? ` · option: ${esc(optLabel)}` : ''
      } · ${esc(fmtTime(item.answered_at))}${
        item.answered_by ? ` · by ${esc(item.answered_by)}` : ''
      }</div>`;
    } else if (item.status === 'dropped') {
      body = `<div class="closed-meta">Dropped: ${esc(item.drop_reason || '')}</div>`;
    }
    return `<div class="card closed-item" id="closed-${esc(item.id)}">
      <div class="headline">${esc(item.headline)}</div>
      <div class="meta">task: ${esc(item.task_title || item.task_id)} · ${esc(item.status)}</div>
      ${body}
    </div>`;
  }).join('');

  const closedTasksHtml = terminalTasks.map((t) => `<div class="card closed-item closed-task" id="closed-task-${esc(t.id)}">
    <div class="row"><span class="title">${esc(t.title)}</span>${stateBadge(t.state)}</div>
    <div class="meta">owner: ${esc(t.owner_agent || 'unassigned')} · updated ${esc(fmtTime(t.updated_at))}</div>
  </div>`).join('');

  let closedSummary = null;
  if (counts.closed_tasks > 0 && counts.closed_items > 0) {
    closedSummary = `Closed: ${counts.closed_tasks} tasks · ${counts.closed_items} items`;
  } else if (counts.closed_tasks > 0) {
    closedSummary = `Closed: ${counts.closed_tasks} tasks`;
  } else if (counts.closed_items > 0) {
    closedSummary = `Closed: ${counts.closed_items} items`;
  }
  const closedTasksGroup = counts.closed_tasks > 0
    ? `<h3 class="closed-group-title">Closed tasks (${counts.closed_tasks})</h3>${closedTasksHtml}`
    : '';
  const closedItemsNote = counts.closed_items > 20
    ? `<div class="meta">Showing latest 20 of ${counts.closed_items}.</div>`
    : '';
  const closedItemsGroup = counts.closed_items > 0
    ? `<h3 class="closed-group-title">Closed items (${counts.closed_items})</h3>${closedItemsNote}${closedItemsHtml}`
    : '';
  const closedDetails = closedSummary
    ? `<details class="closed"><summary>${closedSummary}</summary>
        ${closedTasksGroup}
        ${closedItemsGroup}
      </details>`
    : '';

  const tasksTable = allTasks.length
    ? `<div class="table-wrap"><table class="task-table">
        <thead><tr>
          <th>Task</th><th>State</th><th>Owner</th><th>Needs by</th><th>Next check</th><th>Updated</th>
        </tr></thead>
        <tbody>${allTasks.map((t) => {
          const terminal = TERMINAL_STATES.has(t.state);
          return `<tr class="task-row ${terminal ? 'muted' : ''}" id="task-${esc(t.id)}">
            <td class="task-title">${esc(t.title)}</td>
            <td>${stateBadge(t.state)}</td>
            <td>${esc(t.owner_agent || 'unassigned')}</td>
            <td>${esc(fmtTime(t.needs_by))}</td>
            <td>${esc(fmtTime(t.next_check_at))}</td>
            <td>${esc(fmtTime(t.updated_at))}</td>
          </tr>`;
        }).join('')}</tbody>
      </table></div>`
    : '';

  const allTasksDetails = allTasks.length
    ? `<details class="all-tasks"><summary>All tasks (${counts.tasks_total})</summary>
        ${tasksTable}
      </details>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(goal.title)} — Tenon</title>
<style>${PAGE_CSS}</style>
</head>
<body>
<main>
  <a class="back" href="/">← All goals</a>
  <h1>${esc(goal.title)}</h1>
  <div class="sub">Goal ${esc(goal.id)} · <span class="badge state-${esc(goal.state)}">${esc(goal.state)}</span></div>
  ${flash}

  <div class="card goal-detail">
    <div class="meta">Target date: ${goal.target_date ? esc(goal.target_date) : 'none'} · Owner: ${esc(goal.owner_agent || 'unassigned')} · State: ${esc(goal.state)}</div>
    ${goal.outcome ? `<p class="outcome">${esc(goal.outcome)}</p>` : ''}
    ${goal.status_note ? `<p class="status-note">${esc(goal.status_note)}</p>` : '<p class="meta">No status note yet.</p>'}
    ${nextStepsHtml(goal)}
    <div class="progress">${progressLine(counts)}</div>
  </div>

  ${inProgressSection}
  ${closedDetails}
  ${allTasksDetails}

  <footer>
    <a href="/">goals</a>
    <a href="/api/goals/${encodeURIComponent(goal.id)}">goal JSON</a>
    <a href="/health">health</a>
  </footer>
</main>
${REFRESH_SCRIPT}
</body>
</html>`;
}

function renderNotFoundPage(message) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Not found — Tenon</title>
<style>${PAGE_CSS}</style>
</head>
<body>
<main>
  <a class="back" href="/">← All goals</a>
  <h1>Not found</h1>
  <div class="card"><p>${esc(message)}</p></div>
</main>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// HTTP handlers
// ---------------------------------------------------------------------------

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(html),
  });
  res.end(html);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new HttpError(413, 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new HttpError(400, 'JSON body must be an object'));
        }
        resolve(parsed);
      } catch {
        reject(new HttpError(400, 'Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function readFormBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new HttpError(413, 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const params = new URLSearchParams(raw);
      const out = {};
      for (const [key, value] of params) {
        if (!Object.prototype.hasOwnProperty.call(out, key)) out[key] = value;
      }
      resolve(out);
    });
    req.on('error', reject);
  });
}

function checkSameOrigin(req) {
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== '') {
    let originHost = null;
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = null;
    }
    const host = req.headers.host;
    if (!originHost || !host || originHost !== host) {
      throw new HttpError(403, 'Cross-origin request rejected');
    }
  }
  const fetchSite = req.headers['sec-fetch-site'];
  if (fetchSite !== undefined && fetchSite !== '' && fetchSite !== 'same-origin') {
    throw new HttpError(403, 'Cross-origin request rejected');
  }
}

function requireJsonContentType(req) {
  const raw = req.headers['content-type'];
  const type = typeof raw === 'string' ? raw.split(';')[0].trim().toLowerCase() : '';
  if (type !== 'application/json') {
    throw new HttpError(415, 'content-type must be application/json');
  }
}

function safeReturnPath(value) {
  if (typeof value !== 'string') return '/';
  if (value === '/') return '/';
  if (/^\/goals\/[A-Za-z0-9_-]+$/.test(value)) return value;
  return '/';
}

function sendRedirect(res, location) {
  res.writeHead(303, {
    location,
    'cache-control': 'no-store',
    'content-length': 0,
  });
  res.end();
}

function uiRedirect(res, returnPath, flash, itemId) {
  const q = new URLSearchParams();
  if (flash) q.set('flash', flash);
  if (itemId) q.set('item', itemId);
  const qs = q.toString();
  sendRedirect(res, qs ? `${returnPath}?${qs}` : returnPath);
}

function handleHealth(ws) {
  return (async () => {
    const summary = typeof ws.readSummary === 'function' ? await ws.readSummary() : null;
    const hb = await ws.heartbeatStatus({ summary });
    const counts = await ws.healthCounts({ summary });
    return {
      ok: true,
      service: 'tasks-service',
      version: SERVICE_VERSION,
      now: hb.now,
      last_heartbeat: hb.last_heartbeat,
      stale: hb.stale,
      stale_after_minutes: hb.stale_after_minutes,
      counts,
    };
  })();
}

async function handleListGoals(ws) {
  if (typeof ws.listGoalsSummary === 'function') {
    const goals = await ws.listGoalsSummary();
    return { goals, count: goals.length };
  }
  const rows = await ws.listGoals();
  const goals = [];
  for (const row of rows) goals.push(await goalWithRollup(ws, row));
  return { goals, count: goals.length };
}

async function handleCreateGoal(ws, body) {
  const title = requiredString(body, 'title', 300);
  const outcome = requiredString(body, 'outcome', 4000);
  const statusNote = optionalString(body, 'status_note', 4000);
  const nextSteps = optionalNextSteps(body, 'next_steps', 240);
  const state = body.state === undefined || body.state === null ? 'active' : body.state;
  if (!GOAL_STATES.includes(state)) {
    throw new HttpError(400, `state must be one of: ${GOAL_STATES.join(', ')}`);
  }
  const ownerAgent = optionalString(body, 'owner_agent', 300);
  const targetDate = optionalDate(body, 'target_date');
  const id = newId('goal');
  const now = nowIso();
  const actor = optionalString(body, 'actor') || optionalString(body, 'created_by') || 'api';
  const row = await ws.createGoal({
    id, title, outcome, status_note: statusNote, next_steps: nextSteps, state,
    owner_agent: ownerAgent, target_date: targetDate, actor, now,
  });
  return { goal: await goalWithRollup(ws, row) };
}

async function handleGetGoal(ws, id) {
  const row = await ws.getGoalRow(id);
  if (!row) throw new HttpError(404, 'Goal not found');
  const tasks = await ws.listTasksByGoal(id, { mode: 'detail' });
  const items = await ws.listActionItemsByGoal(id);
  const history = await ws.listGoalEvents(id, 200);
  return {
    goal: { ...goalOut(row), ...(await nextStepsFields(ws, row)) },
    counts: await ws.goalCounts(id),
    blocked: await ws.goalBlockedItems(id),
    tasks: tasks.map(taskOut),
    action_items: items.map(actionItemOut),
    history: history.map(goalEventOut),
  };
}

async function handlePatchGoal(ws, id, body) {
  if (Object.prototype.hasOwnProperty.call(body, 'workspace_id')) {
    throw new HttpError(400, 'workspace_id cannot be changed');
  }
  const row = await ws.getGoalRow(id);
  if (!row) throw new HttpError(404, 'Goal not found');
  const set = {};
  if (body.title !== undefined) set.title = requiredString(body, 'title', 300);
  if (body.outcome !== undefined) set.outcome = requiredString(body, 'outcome', 4000);
  if (body.status_note !== undefined) set.status_note = optionalString(body, 'status_note', 4000);
  if (body.next_steps !== undefined) set.next_steps = optionalNextSteps(body, 'next_steps', 240);
  if (body.owner_agent !== undefined) set.owner_agent = optionalString(body, 'owner_agent', 300);
  if (body.target_date !== undefined) set.target_date = optionalDate(body, 'target_date');
  if (body.state !== undefined) {
    if (!GOAL_STATES.includes(body.state)) {
      throw new HttpError(400, `state must be one of: ${GOAL_STATES.join(', ')}`);
    }
    set.state = body.state;
  }
  if (Object.keys(set).length === 0) {
    throw new HttpError(400, 'No updatable fields provided');
  }
  const now = nowIso();
  const actor = optionalString(body, 'actor') || 'api';
  const stateChange = set.state !== undefined && set.state !== row.state
    ? { from: row.state, to: set.state }
    : null;
  const updated = await ws.patchGoal(id, { set, stateChange, actor, now });
  return { goal: await goalWithRollup(ws, updated) };
}

async function handleListTasks(ws, url) {
  const state = url.searchParams.get('state');
  const project = url.searchParams.get('project');
  const q = url.searchParams.get('q');
  const goalId = url.searchParams.get('goal_id');
  const rows = await ws.listTasks({ state, project, goalId, q });
  return { tasks: rows.map(taskOut), count: rows.length };
}

async function handleCreateTask(ws, body) {
  const title = requiredString(body, 'title', 300);
  const state = body.state === undefined || body.state === null ? 'scheduled' : body.state;
  if (!STATES.includes(state)) {
    throw new HttpError(400, `state must be one of: ${STATES.join(', ')}`);
  }
  const goalId = await requireGoalExists(ws, body.goal_id);
  const id = newId('tsk');
  const now = nowIso();
  let nextCheckAt = toIso(body.next_check_at, 'next_check_at');
  if (state === 'scheduled' && !nextCheckAt) nextCheckAt = now;
  const lastCheckedAt = body.last_checked_at === undefined
    ? null
    : toIso(body.last_checked_at, 'last_checked_at');
  const condition = body.condition === undefined ? null : jsonText(body.condition);
  const links = optionalArray(body, 'links');
  const createdBy = optionalString(body, 'created_by') || 'api';
  const row = await ws.createTask({
    id,
    fields: {
      title,
      outcome: optionalString(body, 'outcome'),
      acceptance: optionalString(body, 'acceptance'),
      state,
      project: optionalString(body, 'project'),
      goal_id: goalId,
      owner_agent: optionalString(body, 'owner_agent'),
      next_check_at: nextCheckAt,
      condition,
      timeout_at: toIso(body.timeout_at, 'timeout_at'),
      needs_by: toIso(body.needs_by, 'needs_by'),
      links: JSON.stringify(links),
      last_checked_at: lastCheckedAt,
      created_by: createdBy,
    },
    actor: createdBy,
    now,
  });
  return { task: taskOut(row) };
}

async function handleGetTask(ws, id) {
  const row = await ws.getTaskRow(id);
  if (!row) throw new HttpError(404, 'Task not found');
  const items = await ws.listActionItemsByTask(id);
  const history = await ws.listTaskEvents({ taskId: id, limit: 200 });
  return {
    task: taskOut(row),
    action_items: items.map(actionItemOut),
    history: history.map(eventOut),
  };
}

async function handlePatchTask(ws, id, body) {
  if (Object.prototype.hasOwnProperty.call(body, 'workspace_id')) {
    throw new HttpError(400, 'workspace_id cannot be changed');
  }
  const row = await ws.getTaskRow(id);
  if (!row) throw new HttpError(404, 'Task not found');
  if (Object.prototype.hasOwnProperty.call(body, 'state')) {
    throw new HttpError(400, 'Use POST /api/tasks/:id/transition to change state');
  }
  const set = {};
  const changed = [];
  const add = (col, value) => {
    set[col] = value;
    changed.push(col);
  };
  if (body.title !== undefined) add('title', requiredString(body, 'title', 300));
  if (body.outcome !== undefined) add('outcome', optionalString(body, 'outcome'));
  if (body.acceptance !== undefined) add('acceptance', optionalString(body, 'acceptance'));
  if (body.project !== undefined) add('project', optionalString(body, 'project'));
  if (body.goal_id !== undefined) add('goal_id', await requireGoalExists(ws, body.goal_id));
  if (body.owner_agent !== undefined) add('owner_agent', optionalString(body, 'owner_agent'));
  if (body.next_check_at !== undefined) {
    const nextCheckAt = toIso(body.next_check_at, 'next_check_at');
    if (row.state === 'scheduled' && !nextCheckAt) {
      throw new HttpError(400, 'next_check_at is required for scheduled tasks');
    }
    add('next_check_at', nextCheckAt);
  }
  if (body.last_checked_at !== undefined) {
    add('last_checked_at', toIso(body.last_checked_at, 'last_checked_at'));
  }
  if (body.condition !== undefined) add('condition', jsonText(body.condition));
  if (body.timeout_at !== undefined) add('timeout_at', toIso(body.timeout_at, 'timeout_at'));
  if (body.needs_by !== undefined) add('needs_by', toIso(body.needs_by, 'needs_by'));
  if (body.links !== undefined) add('links', JSON.stringify(optionalArray(body, 'links')));
  if (body.action_item_id !== undefined) add('action_item_id', optionalString(body, 'action_item_id'));
  if (changed.length === 0) {
    throw new HttpError(400, 'No updatable fields provided');
  }
  const now = nowIso();
  const actor = optionalString(body, 'actor') || 'api';
  const updated = await ws.patchTask(id, { set, changedCols: changed, actor, now });
  return { task: taskOut(updated) };
}

async function handleTransition(ws, id, body) {
  const row = await ws.getTaskRow(id);
  if (!row) throw new HttpError(404, 'Task not found');
  const target = body.state ?? body.to;
  if (!target || !STATES.includes(target)) {
    throw new HttpError(400, `state must be one of: ${STATES.join(', ')}`);
  }
  const allowed = TRANSITIONS[row.state] || [];
  if (!allowed.includes(target)) {
    throw new HttpError(409, `Illegal transition: ${row.state} -> ${target}`, { allowed });
  }
  if (target === 'done' && !hasEvidence(body.evidence)) {
    throw new HttpError(
      400,
      'evidence is required and must be non-empty to transition to done',
      undefined,
      'evidence_required'
    );
  }
  if (target === 'blocked_on_owner') {
    const blockedItem = await ws.findOpenActionItem(id);
    if (!blockedItem) {
      throw new HttpError(
        409,
        'Cannot transition to blocked_on_owner without an open action item; create one with POST /api/tasks/:id/action-items',
        { hint: 'POST /api/tasks/:id/action-items' },
        'action_item_required'
      );
    }
  }
  const now = nowIso();
  const actor = optionalString(body, 'actor') || 'api';
  const reason = optionalString(body, 'reason');
  const evidence = body.evidence ?? null;
  const nextCheckAt = body.next_check_at !== undefined
    ? toIso(body.next_check_at, 'next_check_at')
    : undefined;
  const updated = await ws.transitionTask(id, {
    target, nextCheckAt, actor, reason, evidence, now,
  });
  return { task: taskOut(updated) };
}

async function handleListTaskActionItems(ws, id) {
  const row = await ws.getTaskRow(id);
  if (!row) throw new HttpError(404, 'Task not found');
  const items = await ws.listActionItemsByTask(id);
  return { action_items: items.map(actionItemOut), count: items.length };
}

async function handleCreateActionItem(ws, taskId, body) {
  const task = await ws.getTaskRow(taskId);
  if (!task) throw new HttpError(404, 'Task not found');
  if (TERMINAL_STATES.has(task.state)) {
    throw new HttpError(409, `Cannot add an action item to a task in state ${task.state}`);
  }
  const headline = requiredString(body, 'headline', 120);
  const question = requiredString(body, 'question', 1000);
  const rawOptions = optionalArray(body, 'options');
  if (rawOptions.length > 4) {
    throw new HttpError(400, 'options may have at most 4 entries');
  }
  const options = normalizeOptions(rawOptions);
  let kind = body.kind;
  if (kind === undefined || kind === null || kind === '') {
    kind = options.length > 0 ? 'decision' : 'info';
  } else if (typeof kind !== 'string' || !ACTION_ITEM_KINDS.includes(kind)) {
    throw new HttpError(400, `kind must be one of: ${ACTION_ITEM_KINDS.join(', ')}`);
  }
  if (kind === 'decision') {
    if (options.length < 1 || options.length > 4) {
      throw new HttpError(400, 'decision items require 1-4 options');
    }
    const keys = new Set();
    for (const opt of options) {
      if (keys.has(opt.key)) {
        throw new HttpError(400, `Duplicate option key: ${opt.key}`);
      }
      keys.add(opt.key);
    }
  } else if (options.length > 0) {
    throw new HttpError(400, `${kind} items must not have options`);
  }
  const links = optionalArray(body, 'links');
  let dedupeKey = null;
  if (body.dedupe_key !== undefined && body.dedupe_key !== null && String(body.dedupe_key).trim()) {
    dedupeKey = String(body.dedupe_key).trim();
  } else if (
    body.blocking_event_id !== undefined &&
    body.blocking_event_id !== null &&
    String(body.blocking_event_id).trim()
  ) {
    dedupeKey = `${taskId}:${String(body.blocking_event_id).trim()}`;
  }
  const now = nowIso();
  const id = newId('act');
  const actor = optionalString(body, 'actor') || optionalString(body, 'created_by') || 'api';
  const result = await ws.createActionItem(taskId, {
    id,
    headline,
    question,
    context: optionalString(body, 'context'),
    options: JSON.stringify(options),
    kind,
    recommendation: optionalString(body, 'recommendation'),
    needs_by: toIso(body.needs_by, 'needs_by'),
    if_missed: optionalString(body, 'if_missed'),
    amount: optionalNumber(body, 'amount'),
    links: JSON.stringify(links),
    dedupeKey,
    queue_task_id: optionalString(body, 'queue_task_id'),
    source: optionalString(body, 'source') || 'api',
    actor,
    now,
  });
  if (result.deduped) {
    return { status: 200, payload: { action_item: actionItemOut(result.action_item), deduped: true } };
  }
  return {
    status: 201,
    payload: { action_item: actionItemOut(result.action_item), task: taskOut(result.task) },
  };
}

async function handleQueue(ws, url) {
  const project = url.searchParams.get('project') || null;
  const filter = url.searchParams.get('filter') || 'all';
  if (!['all', 'today', 'overdue'].includes(filter)) {
    throw new HttpError(400, 'filter must be one of: all, today, overdue');
  }
  const summary = typeof ws.readSummary === 'function' ? await ws.readSummary() : null;
  const items = await ws.queueRows({ project, filter, summary });
  const hb = await ws.heartbeatStatus({ summary });
  return {
    generated_at: hb.now,
    count: items.length,
    filter,
    project,
    items,
    heartbeat: {
      last_heartbeat: hb.last_heartbeat,
      stale: hb.stale,
      age_seconds: hb.age_seconds,
      stale_after_minutes: hb.stale_after_minutes,
    },
  };
}

async function handleAnswerActionItem(ws, id, body) {
  const item = await ws.getActionItemRow(id);
  if (!item) throw new HttpError(404, 'Action item not found');
  if (item.status === 'answered') {
    throw new HttpError(409, 'Action item is already answered', undefined, 'already_answered');
  }
  if (item.status === 'dropped') {
    throw new HttpError(409, 'Action item is dropped', undefined, 'already_answered');
  }

  const kind = itemKindOf(item);
  const options = parseJson(item.options, []);
  const rawOption = body.option ?? body.option_key ?? null;
  const rawAnswer = body.answer ?? null;
  const rawNote = body.note ?? null;

  if (rawOption !== null && typeof rawOption !== 'string') {
    throw new HttpError(400, 'option must be a string');
  }
  if (rawAnswer !== null && typeof rawAnswer !== 'string') {
    throw new HttpError(400, 'answer must be a string');
  }
  if (rawNote !== null && typeof rawNote !== 'string') {
    throw new HttpError(400, 'note must be a string');
  }

  let answerText = null;
  let answerOption = null;
  let note = rawNote === null ? null : rawNote.trim();
  if (note === '') note = null;
  if (note !== null && note.length > 4000) {
    throw new HttpError(400, 'note is too long (max 4000 chars)', undefined, 'bad_answer');
  }

  if (kind === 'decision') {
    if (rawOption !== null && rawOption.trim() !== '') {
      if (rawAnswer !== null && rawAnswer.trim() !== '') {
        throw new HttpError(400, 'Provide either option or answer, not both', undefined, 'bad_answer');
      }
      const match = findOption(options, rawOption);
      if (!match) {
        throw new HttpError(400, `Unknown option: ${rawOption}`, undefined, 'unknown_option');
      }
      answerOption = match.key;
      answerText = `option: ${match.key}`;
    } else {
      const text = rawAnswer === null ? '' : rawAnswer.trim();
      if (!text) {
        throw new HttpError(400, 'answer is required and must be non-empty', undefined, 'empty_answer');
      }
      if (text.length > 4000) {
        throw new HttpError(400, 'answer is too long (max 4000 chars)', undefined, 'bad_answer');
      }
      answerText = text;
    }
  } else if (kind === 'info') {
    if (rawOption !== null && rawOption.trim() !== '') {
      throw new HttpError(400, 'info items do not accept an option', undefined, 'unknown_option');
    }
    const text = rawAnswer === null ? '' : rawAnswer.trim();
    if (!text) {
      throw new HttpError(400, 'answer is required and must be non-empty', undefined, 'empty_answer');
    }
    if (text.length > 4000) {
      throw new HttpError(400, 'answer is too long (max 4000 chars)', undefined, 'bad_answer');
    }
    answerText = text;
  } else {
    if (rawOption !== null && rawOption.trim() !== '') {
      throw new HttpError(400, 'action items do not accept an option', undefined, 'bad_answer');
    }
    const text = rawAnswer === null ? '' : rawAnswer.trim();
    if (text.length > 4000) {
      throw new HttpError(400, 'answer is too long (max 4000 chars)', undefined, 'bad_answer');
    }
    answerText = text || 'done';
  }

  const answeredBy = optionalString(body, 'answered_by') || optionalString(body, 'actor') || 'owner';
  const now = nowIso();
  const result = await ws.answerActionItem(id, {
    answerText, answerOption, note, answeredBy, now, kind,
  });
  return {
    action_item: actionItemOut(result.action_item),
    task: taskOut(result.task),
  };
}

async function handleDeferActionItem(ws, id, body) {
  const item = await ws.getActionItemRow(id);
  if (!item) throw new HttpError(404, 'Action item not found');
  if (item.status === 'answered') {
    throw new HttpError(409, 'Action item is already answered', undefined, 'already_answered');
  }
  if (item.status === 'dropped') {
    throw new HttpError(409, 'Action item is dropped', undefined, 'already_answered');
  }
  const until = toIso(body.until ?? body.deferred_until ?? body.remind_at, 'until');
  if (!until) throw new HttpError(400, 'until is required');
  const now = nowIso();
  const actor = optionalString(body, 'actor') || 'owner';
  const result = await ws.deferActionItem(id, { until, actor, now });
  return { action_item: actionItemOut(result.action_item) };
}

async function handleDropActionItem(ws, id, body) {
  const item = await ws.getActionItemRow(id);
  if (!item) throw new HttpError(404, 'Action item not found');
  if (item.status === 'answered') {
    throw new HttpError(409, 'Action item is already answered', undefined, 'already_answered');
  }
  if (item.status === 'dropped') {
    throw new HttpError(409, 'Action item is already dropped', undefined, 'already_answered');
  }
  const reasonRaw = body.reason;
  if (typeof reasonRaw !== 'string' || !reasonRaw.trim()) {
    throw new HttpError(400, 'reason is required and must be a non-empty string', undefined, 'reason_required');
  }
  if (reasonRaw.length > 1000) {
    throw new HttpError(400, 'reason is too long (max 1000 chars)', undefined, 'reason_required');
  }
  const reason = reasonRaw.trim();
  const now = nowIso();
  const actor = optionalString(body, 'actor') || 'owner';
  const result = await ws.dropActionItem(id, { reason, actor, now });
  return {
    action_item: actionItemOut(result.action_item),
    task: taskOut(result.task),
  };
}

async function handlePostHeartbeat(ws, body) {
  const now = nowIso();
  let errors = 0;
  let detail = null;
  if (Array.isArray(body.errors)) {
    errors = body.errors.length;
    detail = body.errors;
  } else {
    errors = nonNegativeInt(body.errors, 'errors');
  }
  const ranAt = body.ran_at ? toIso(body.ran_at, 'ran_at') : now;
  const row = await ws.postHeartbeat({
    ranAt,
    tasks_checked: nonNegativeInt(body.tasks_checked, 'tasks_checked'),
    transitions: nonNegativeInt(body.transitions, 'transitions'),
    items_created: nonNegativeInt(body.items_created, 'items_created'),
    errors,
    detail,
    note: optionalString(body, 'note'),
    source: optionalString(body, 'source') || 'openclaw-cron',
  });
  const status = await ws.heartbeatStatus();
  return { heartbeat: heartbeatOut(row), stale: status.stale, age_seconds: status.age_seconds };
}

async function handleGetHeartbeat(ws) {
  return ws.heartbeatStatus();
}

async function handleEvents(ws, url) {
  const taskId = url.searchParams.get('task_id');
  const type = url.searchParams.get('type');
  const limitRaw = Number(url.searchParams.get('limit') || 100);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.floor(limitRaw), 1), 1000) : 100;
  const rows = await ws.listTaskEvents({ taskId, type, limit });
  return { events: rows.map(eventOut), count: rows.length };
}

async function handleExport(ws, workspace) {
  const data = await ws.exportData();
  return {
    exported_at: nowIso(),
    version: SERVICE_VERSION,
    workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug },
    goals: data.goals.map(goalOut),
    goal_events: data.goal_events.map(goalEventOut),
    tasks: data.tasks.map(taskOut),
    action_items: data.action_items.map(actionItemOut),
    task_events: data.task_events.map(eventOut),
    heartbeats: data.heartbeats.map(heartbeatOut),
  };
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    let seg;
    try {
      seg = url.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
    } catch {
      throw new HttpError(400, 'Invalid URL encoding');
    }
    const method = req.method || 'GET';
    const { ws, workspace } = await resolveRequestWorkspace(req);

    if (seg.length === 0) {
      if (method !== 'GET' && method !== 'HEAD') {
        throw new HttpError(405, 'Method not allowed');
      }
      const html = await renderPage(ws, url);
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end();
      } else {
        sendHtml(res, 200, html);
      }
      return;
    }

    if (seg.length === 1 && seg[0] === 'health') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
      sendJson(res, 200, await handleHealth(ws));
      return;
    }

    if (seg[0] === 'goals') {
      if (method !== 'GET' && method !== 'HEAD') {
        throw new HttpError(405, 'Method not allowed');
      }
      if (seg.length === 2) {
        const row = await ws.getGoalRow(seg[1]);
        if (row) {
          const html = await renderGoalPage(ws, row, url);
          if (method === 'HEAD') {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end();
          } else {
            sendHtml(res, 200, html);
          }
          return;
        }
        const html = renderNotFoundPage(`No goal with id "${seg[1]}".`);
        if (method === 'HEAD') {
          res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
          res.end();
        } else {
          sendHtml(res, 404, html);
        }
        return;
      }
      const html = renderNotFoundPage('That goal page does not exist.');
      if (method === 'HEAD') {
        res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
        res.end();
      } else {
        sendHtml(res, 404, html);
      }
      return;
    }

    if (seg[0] === 'api') {
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
        checkSameOrigin(req);
        requireJsonContentType(req);
      }
      if (seg[1] === 'goals') {
        if (seg.length === 2) {
          if (method === 'GET') {
            sendJson(res, 200, await handleListGoals(ws));
            return;
          }
          if (method === 'POST') {
            const body = await readBody(req);
            sendJson(res, 201, await handleCreateGoal(ws, body));
            return;
          }
          throw new HttpError(405, 'Method not allowed');
        }
        if (seg.length === 3) {
          const id = seg[2];
          if (method === 'GET') {
            sendJson(res, 200, await handleGetGoal(ws, id));
            return;
          }
          if (method === 'PATCH') {
            const body = await readBody(req);
            sendJson(res, 200, await handlePatchGoal(ws, id, body));
            return;
          }
          throw new HttpError(405, 'Method not allowed');
        }
      }

      if (seg[1] === 'tasks') {
        if (seg.length === 2) {
          if (method === 'GET') {
            sendJson(res, 200, await handleListTasks(ws, url));
            return;
          }
          if (method === 'POST') {
            const body = await readBody(req);
            sendJson(res, 201, await handleCreateTask(ws, body));
            return;
          }
          throw new HttpError(405, 'Method not allowed');
        }
        if (seg.length === 3) {
          const id = seg[2];
          if (method === 'GET') {
            sendJson(res, 200, await handleGetTask(ws, id));
            return;
          }
          if (method === 'PATCH') {
            const body = await readBody(req);
            sendJson(res, 200, await handlePatchTask(ws, id, body));
            return;
          }
          throw new HttpError(405, 'Method not allowed');
        }
        if (seg.length === 4 && seg[3] === 'transition') {
          if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
          const body = await readBody(req);
          sendJson(res, 200, await handleTransition(ws, seg[2], body));
          return;
        }
        if (seg.length === 4 && seg[3] === 'action-items') {
          if (method === 'GET') {
            sendJson(res, 200, await handleListTaskActionItems(ws, seg[2]));
            return;
          }
          if (method === 'POST') {
            const body = await readBody(req);
            const result = await handleCreateActionItem(ws, seg[2], body);
            sendJson(res, result.status, result.payload);
            return;
          }
          throw new HttpError(405, 'Method not allowed');
        }
      }

      if (seg.length === 2 && seg[1] === 'queue') {
        if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
        sendJson(res, 200, await handleQueue(ws, url));
        return;
      }

      if (seg[1] === 'action-items' && seg.length === 4) {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const id = seg[2];
        const action = seg[3];
        const body = await readBody(req);
        if (action === 'answer') {
          sendJson(res, 200, await handleAnswerActionItem(ws, id, body));
          return;
        }
        if (action === 'defer') {
          sendJson(res, 200, await handleDeferActionItem(ws, id, body));
          return;
        }
        if (action === 'drop') {
          sendJson(res, 200, await handleDropActionItem(ws, id, body));
          return;
        }
        throw new HttpError(404, 'Unknown action item action');
      }

      if (seg.length === 2 && seg[1] === 'heartbeat') {
        if (method === 'GET') {
          sendJson(res, 200, await handleGetHeartbeat(ws));
          return;
        }
        if (method === 'POST') {
          const body = await readBody(req);
          sendJson(res, 201, await handlePostHeartbeat(ws, body));
          return;
        }
        throw new HttpError(405, 'Method not allowed');
      }

      if (seg.length === 2 && seg[1] === 'events') {
        if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
        sendJson(res, 200, await handleEvents(ws, url));
        return;
      }

      if (seg.length === 2 && seg[1] === 'export') {
        if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
        sendJson(res, 200, await handleExport(ws, workspace));
        return;
      }
    }

    if (seg[0] === 'ui') {
      if (
        seg.length === 4 &&
        seg[1] === 'action-items' &&
        ['answer', 'defer', 'drop'].includes(seg[3])
      ) {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        checkSameOrigin(req);
        const id = seg[2];
        const action = seg[3];
        const form = await readFormBody(req);
        const returnPath = safeReturnPath(form.return);
        try {
          if (action === 'answer') {
            const result = await handleAnswerActionItem(ws, id, {
              option: form.option ?? null,
              answer: form.answer ?? null,
              note: form.note ?? null,
              answered_by: 'owner',
              actor: 'owner',
            });
            const flash = result.action_item.kind === 'action'
              ? 'done'
              : result.action_item.answer_option
                ? 'answered'
                : 'answered_text';
            uiRedirect(res, returnPath, flash, id);
            return;
          }
          if (action === 'defer') {
            const rawHours = form.defer_hours;
            const hours = rawHours === undefined || rawHours === '' ? NaN : Number(rawHours);
            if (!Number.isFinite(hours) || hours < 1 || hours > 720) {
              throw new HttpError(400, 'defer_hours must be between 1 and 720', undefined, 'bad_defer');
            }
            const until = new Date(Date.now() + hours * 3600 * 1000).toISOString();
            await handleDeferActionItem(ws, id, { until, actor: 'owner' });
            uiRedirect(res, returnPath, 'deferred', id);
            return;
          }
          await handleDropActionItem(ws, id, { reason: form.reason, actor: 'owner' });
          uiRedirect(res, returnPath, 'dropped', id);
          return;
        } catch (err) {
          if (err instanceof HttpError) {
            let code;
            if (err.status === 409) code = 'already_answered';
            else if (err.status === 404) code = 'not_found';
            else if (err.status === 400) {
              code = err.code && FLASH_ERR_CODES.has(err.code) ? err.code : 'bad_request';
            } else {
              code = 'bad_request';
            }
            uiRedirect(res, returnPath, code, id);
            return;
          }
          throw err;
        }
      }
      throw new HttpError(404, 'Not found');
    }

    throw new HttpError(404, 'Not found');
  } catch (err) {
    if (err instanceof HttpError) {
      const payload = { error: err.message };
      if (err.details !== undefined) payload.details = err.details;
      sendJson(res, err.status, payload);
    } else {
      console.error('[tasks-service] unhandled error:', err);
      sendJson(res, 500, { error: 'Internal server error' });
    }
  }
});

server.listen(PORT, HOST, () => {
  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : PORT;
  console.log(`[tasks-service] listening on http://${HOST}:${actualPort} (store: ${STORE_KIND}${store.kind === 'sqlite' ? `, db: ${DB_PATH}` : ''})`);
});

export { server, db, runMigrations, store };

function shutdown(signal) {
  console.log(`[tasks-service] ${signal} received, shutting down`);
  server.close(async () => {
    try {
      await store.close();
    } catch {
      // ignore
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
