// Standing-goals M1 UI helpers (read-only).
// Field names follow the spec (pm/initiatives/tenon/2026-12-29-standing-goals.md)
// and are kept tolerant of small contract variations until the backend contract lands:
//   kind: 'dated' | 'standing'
//   condition, cadence_days, last_checked_at, last_result, last_check_note,
//   last_check_evidence (evidence links/text), standing_checks / goal history events.

const RESULT_LABELS = {
  ok: 'OK',
  at_risk: 'At risk',
  broken: 'Broken',
  never: 'Never checked',
};

const RESULT_RANK = { broken: 0, at_risk: 1, ok: 2, never: 3 };

export function escHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function isStandingGoal(goal) {
  return Boolean(goal) && goal.kind === 'standing';
}

export function normalizeResult(value) {
  if (value === null || value === undefined) return null;
  const key = String(value).trim().toLowerCase().replace(/[-\s]+/g, '_');
  if (key === 'ok' || key === 'at_risk' || key === 'broken') return key;
  return null;
}

function safeHttpUrl(raw) {
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw);
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.href;
  } catch {
    // not a URL
  }
  return null;
}

export function normalizeEvidenceItem(item) {
  if (item === null || item === undefined) return null;
  if (typeof item === 'string') {
    const text = item.trim();
    if (!text) return null;
    const url = safeHttpUrl(text);
    return { url, label: text };
  }
  if (typeof item === 'object') {
    const rawUrl = item.url || item.href || null;
    const url = safeHttpUrl(rawUrl);
    const label = item.label || item.title || item.name || item.text || rawUrl || null;
    if (!url && !label) return null;
    return { url, label: String(label) };
  }
  return null;
}

export function normalizeEvidence(value) {
  if (value === null || value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  const out = [];
  for (const item of list) {
    if (typeof item === 'string' && item.includes('\n')) {
      for (const line of item.split('\n')) {
        const normalized = normalizeEvidenceItem(line);
        if (normalized) out.push(normalized);
      }
      continue;
    }
    const normalized = normalizeEvidenceItem(item);
    if (normalized) out.push(normalized);
  }
  return out;
}

export function standingFields(row) {
  if (!row || row.kind !== 'standing') return { kind: row?.kind || 'dated' };
  const cadence = Number(row.cadence_days);
  const checks = normalizeChecks(row.standing_checks || row.check_history || row.checks || null);
  return {
    kind: 'standing',
    condition: row.condition ?? '',
    cadence_days: Number.isFinite(cadence) && cadence > 0 ? Math.floor(cadence) : null,
    last_checked_at: row.last_checked_at ?? null,
    last_result: normalizeResult(row.last_result),
    last_check_note: row.last_check_note ?? null,
    last_check_evidence: normalizeEvidence(
      row.last_check_evidence ?? row.last_evidence ?? row.evidence ?? null
    ),
    last_check_error: row.last_check_error ?? row.check_error ?? row.last_error ?? null,
    last_check_error_at: row.last_check_error_at ?? row.check_error_at ?? null,
    consecutive_check_errors: Number.isFinite(Number(row.consecutive_check_errors))
      ? Number(row.consecutive_check_errors) : 0,
    broken_task_id: row.broken_task_id ?? row.open_fix_task_id ?? null,
    broken_action_item_id: row.broken_action_item_id ?? null,
    standing_checks: checks,
  };
}

export function standingCheckError(goal, events = []) {
  if (!isStandingGoal(goal)) return null;
  let message = goal.last_check_error ?? goal.check_error ?? goal.last_error ?? null;
  let at = goal.last_check_error_at ?? goal.check_error_at ?? null;
  if (typeof message === 'string') message = message.trim();
  if (!message && Array.isArray(events)) {
    for (const event of events) {
      if (!event || typeof event !== 'object') continue;
      const type = String(event.type || '').toLowerCase();
      let data = event.data;
      if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch { data = {}; }
      }
      if (!data || typeof data !== 'object') data = {};
      if (!type.includes('error')) continue;
      if (!type.includes('check') && !type.includes('standing') && !type.includes('heartbeat')) continue;
      const msg = data.error ?? data.message ?? data.note ?? null;
      if (typeof msg === 'string' && msg.trim()) {
        message = msg.trim();
        at = at || data.checked_at || event.created_at || null;
        break;
      }
    }
  }
  if (!message) return null;
  return { message: String(message), at };
}

export function standingCheckErrorHtml(goal, events = [], nowMs = Date.now()) {
  const error = standingCheckError(goal, events);
  if (!error) return '';
  const checkedMs = goal.last_checked_at ? Date.parse(goal.last_checked_at) : NaN;
  const unchanged = Number.isFinite(checkedMs)
    ? `Last checked ${formatAgeShort(nowMs - checkedMs)} ago is unchanged.`
    : 'Not checked yet.';
  const count = Number(goal.consecutive_check_errors) > 0
    ? ` (${Number(goal.consecutive_check_errors)} consecutive)`
    : '';
  return `<div class="standing-check-error" role="alert" data-standing-check-error><strong>Check error${escHtml(count)}:</strong> ${escHtml(error.message)} ${escHtml(unchanged)}</div>`;
}

export function standingBrokenFixHtml(goal, tasks = [], actionItems = [], { base = '' } = {}) {
  if (!isStandingGoal(goal) || normalizeResult(goal.last_result) !== 'broken') return '';
  const terminal = new Set(['done', 'dropped']);
  const allTasks = Array.isArray(tasks) ? tasks : [];
  const openTasks = allTasks.filter((t) => t && !terminal.has(t.state));
  let task = null;
  const wantedId = goal.broken_task_id || goal.open_fix_task_id || null;
  if (wantedId) task = allTasks.find((t) => t.id === wantedId) || null;
  if (!task) task = openTasks.find((t) => String(t.created_by || '').includes('standing')) || null;
  if (!task) task = openTasks[0] || null;
  const items = Array.isArray(actionItems) ? actionItems : [];
  let item = null;
  const wantedItem = goal.broken_action_item_id || null;
  if (wantedItem) item = items.find((i) => i.id === wantedItem) || null;
  if (!item && task) item = items.find((i) => i.task_id === task.id) || null;
  if (!item && wantedItem) item = items.find((i) => i.id === wantedItem) || null;
  const goalHref = `${base}/goals/${encodeURIComponent(goal.id)}`;
  const parts = [];
  if (task) {
    const href = `${goalHref}#progress-task-${encodeURIComponent(task.id)}`;
    parts.push(`<a href="${escHtml(href)}">${escHtml(task.title || task.id)}</a>`);
  }
  if (item) {
    const href = `${goalHref}#item-${encodeURIComponent(item.id)}`;
    parts.push(`action item: <a href="${escHtml(href)}">${escHtml(item.headline || item.id)}</a>`);
  }
  if (!parts.length) parts.push('<span>No open fix task yet.</span>');
  return `<div class="standing-broken-fix" data-standing-broken-fix><span class="standing-broken-label">Broken — fix in progress:</span> ${parts.join(' · ')}</div>`;
}

function formatAgeShort(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

function formatTimestamp(iso) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${d.toISOString().slice(0, 10)} ${hh}:${mm} UTC`;
}

export function resultLabel(result) {
  return RESULT_LABELS[normalizeResult(result) || 'never'];
}

export function standingBadgeHtml(goal) {
  if (!isStandingGoal(goal)) return '';
  const paused = goal.state === 'paused';
  return `<span class="badge standing-badge${paused ? ' is-paused' : ''}"${
    paused ? ' title="Paused"' : ''
  }>Standing</span>`;
}

export function standingStatusLineHtml(goal, nowMs = Date.now()) {
  if (!isStandingGoal(goal)) return '';
  const condition = goal.condition
    ? `<span class="standing-condition">${escHtml(goal.condition)}</span>`
    : '';
  const cadence = Number.isFinite(Number(goal.cadence_days)) && Number(goal.cadence_days) > 0
    ? `every ${Number(goal.cadence_days)}d`
    : '';
  const result = normalizeResult(goal.last_result);
  const checkedMs = goal.last_checked_at ? Date.parse(goal.last_checked_at) : NaN;
  const hasChecked = Number.isFinite(checkedMs);
  const resultKey = result || 'never';
  const label = result ? RESULT_LABELS[result] : (hasChecked ? 'No result' : 'Never checked');
  const resultHtml = `<span class="standing-result result-${resultKey}">${escHtml(label)}</span>`;

  const parts = [];
  if (hasChecked) {
    const age = formatAgeShort(nowMs - checkedMs);
    parts.push(`<span class="standing-checked">Checked ${escHtml(age)} ago</span>`);
    if (cadence) parts.push(escHtml(cadence));
    parts.push(resultHtml);
  } else {
    parts.push(resultHtml);
    if (cadence) parts.push(escHtml(cadence));
  }
  const status = parts.join(' · ');
  const body = condition ? `${condition} ${status}` : status;
  return `<div class="standing-line">${body}</div>`;
}

function normalizeChecks(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const result = normalizeResult(raw.result ?? raw.last_result);
    const note = raw.note ?? raw.last_check_note ?? null;
    const evidence = normalizeEvidence(
      raw.evidence ?? raw.links ?? raw.last_check_evidence ?? raw.last_evidence ?? null
    );
    const checkedAt = raw.checked_at ?? raw.at ?? raw.created_at ?? null;
    if (!result && !note && !evidence.length && !checkedAt) continue;
    out.push({ result, note, evidence, checked_at: checkedAt });
  }
  return sortChecksNewestFirst(out);
}

function isCheckEvent(event) {
  if (!event || typeof event !== 'object') return false;
  const type = String(event.type || '').toLowerCase();
  if (type.includes('check')) return true;
  const data = event.data && typeof event.data === 'object' ? event.data : null;
  if (!data) return false;
  return (
    data.result !== undefined ||
    data.last_result !== undefined ||
    data.checked_at !== undefined ||
    data.last_check_note !== undefined ||
    data.evidence !== undefined
  );
}

export function checksFromGoalEvents(events) {
  if (!Array.isArray(events)) return [];
  const out = [];
  for (const event of events) {
    let raw = event.data;
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw);
      } catch {
        raw = null;
      }
    }
    if (!raw || typeof raw !== 'object') raw = {};
    if (!isCheckEvent({ ...event, data: raw })) continue;
    const data = raw.check && typeof raw.check === 'object' ? raw.check : raw;
    const result = normalizeResult(data.result ?? data.last_result);
    const note = data.note ?? data.last_check_note ?? null;
    const evidence = normalizeEvidence(
      data.evidence ?? data.links ?? data.last_check_evidence ?? data.last_evidence ?? null
    );
    const checkedAt = data.checked_at ?? data.at ?? event.created_at ?? null;
    out.push({ id: event.id ?? null, result, note, evidence, checked_at: checkedAt });
  }
  return sortChecksNewestFirst(out);
}

function sortChecksNewestFirst(checks) {
  return checks.slice().sort((a, b) => {
    const at = Date.parse(a.checked_at || '');
    const bt = Date.parse(b.checked_at || '');
    const av = Number.isFinite(at) ? at : -Infinity;
    const bv = Number.isFinite(bt) ? bt : -Infinity;
    if (av !== bv) return bv - av;
    return String(b.checked_at || '').localeCompare(String(a.checked_at || ''));
  });
}

export function standingChecksFromGoal(goal) {
  if (!isStandingGoal(goal)) return [];
  if (Array.isArray(goal.standing_checks) && goal.standing_checks.length) {
    return sortChecksNewestFirst(goal.standing_checks);
  }
  const result = normalizeResult(goal.last_result);
  const note = goal.last_check_note ?? null;
  const evidence = normalizeEvidence(goal.last_check_evidence ?? null);
  if (!result && !note && !evidence.length && !goal.last_checked_at) return [];
  return [{
    result,
    note,
    evidence,
    checked_at: goal.last_checked_at ?? null,
  }];
}

function evidenceHtml(evidence) {
  const items = normalizeEvidence(evidence);
  if (!items.length) return '';
  const parts = [];
  for (const item of items) {
    if (item.url) {
      parts.push(
        `<a href="${escHtml(item.url)}" target="_blank" rel="noopener noreferrer">${escHtml(item.label || item.url)}</a>`
      );
    } else if (item.label) {
      parts.push(`<span>${escHtml(item.label)}</span>`);
    }
  }
  return parts.length
    ? `<div class="standing-evidence">Evidence: ${parts.join(' · ')}</div>`
    : '';
}

export function standingHistoryHtml(checks) {
  const list = sortChecksNewestFirst(normalizeChecks(checks));
  if (!list.length) return '';
  const rows = list.map((check) => {
    const resultKey = check.result || 'never';
    const label = check.result ? RESULT_LABELS[check.result] : 'Never checked';
    const when = check.checked_at ? formatTimestamp(check.checked_at) : '';
    const note = check.note
      ? `<div class="standing-check-note">${escHtml(check.note)}</div>`
      : '';
    return `<li class="standing-check">
      <div class="standing-check-head"><span class="standing-result result-${resultKey}">${escHtml(label)}</span>${
        when ? ` <span class="meta">${escHtml(when)}</span>` : ''
      }</div>
      ${note}
      ${evidenceHtml(check.evidence)}
    </li>`;
  }).join('');
  return `<div class="standing-history">
    <h3 class="standing-history-title">Check history</h3>
    <ul class="standing-check-list">${rows}</ul>
  </div>`;
}

export function compareStandingGoals(a, b) {
  const ar = RESULT_RANK[normalizeResult(a.last_result) || 'never'];
  const br = RESULT_RANK[normalizeResult(b.last_result) || 'never'];
  if (ar !== br) return ar - br;
  const at = a.last_checked_at ? Date.parse(a.last_checked_at) : -Infinity;
  const bt = b.last_checked_at ? Date.parse(b.last_checked_at) : -Infinity;
  const av = Number.isFinite(at) ? at : -Infinity;
  const bv = Number.isFinite(bt) ? bt : -Infinity;
  if (av !== bv) return av - bv; // stalest first
  return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
}

export function compareGoalsForList(a, b) {
  const am = a.is_misc ? 1 : 0;
  const bm = b.is_misc ? 1 : 0;
  if (am !== bm) return am - bm;
  const as = isStandingGoal(a) ? 1 : 0;
  const bs = isStandingGoal(b) ? 1 : 0;
  if (as !== bs) return as - bs;
  if (as) return compareStandingGoals(a, b);
  const ad = a.target_date || '';
  const bd = b.target_date || '';
  if (ad !== bd) {
    if (!ad) return 1;
    if (!bd) return -1;
    return ad < bd ? -1 : 1;
  }
  return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
}

export function sortGoalsForList(goals) {
  return goals.slice().sort(compareGoalsForList);
}
