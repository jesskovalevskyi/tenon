// Periodic work-log report core (M0): schedule validation, calendar period math
// in IANA timezones (with DST rules), deterministic data pack and renderer.
// Pure helpers here; storage lives in store-sqlite.mjs / store-firestore.mjs.

import { HttpError, nowIso, parseJson, sha256Hex } from './core.mjs';

export const WORK_LOG_CADENCES = ['daily', 'weekly', 'monthly', 'quarterly'];
export const GOAL_SCOPE_MODES = ['all', 'selected'];
export const KPI_DIRECTIONS = ['increase', 'decrease'];
export const REPORT_RUN_STATUSES = ['due', 'rendered', 'sent', 'partial', 'failed', 'skipped_no_goals'];
export const REPORT_RETRY_WINDOW_MS = 2 * 60 * 60 * 1000;

export const EMPTY_LABELS = {
  landings: 'No landings recorded in this period.',
  kpi_none: 'No KPI defined for this goal',
  kpi_start_missing: 'start not recorded',
  kpi_end_missing: 'end not recorded',
  evidence_missing: 'no evidence recorded',
  highlights: 'No highlights recorded.',
  lowlights: 'No lowlights recorded.',
  plan: 'No plan recorded for this goal.',
};

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SEND_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

// ---------------------------------------------------------------------------
// Timezone / DST math (no external dependency; uses Intl)
// ---------------------------------------------------------------------------

const formatterCache = new Map();

function partsFormatter(timeZone) {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

export function isIanaTimeZone(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    partsFormatter(value.trim()).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

export function validateCadence(cadence) {
  if (!WORK_LOG_CADENCES.includes(cadence)) {
    throw new HttpError(
      400,
      `cadence must be one of: ${WORK_LOG_CADENCES.join(', ')}`,
      undefined,
      'invalid_cadence',
    );
  }
  return cadence;
}

export function validateTimezone(timeZone) {
  if (!isIanaTimeZone(timeZone)) {
    throw new HttpError(400, 'timezone must be a valid IANA time zone name', undefined, 'invalid_timezone');
  }
  return timeZone.trim();
}

export function validateSendTime(sendTime) {
  if (typeof sendTime !== 'string' || !SEND_TIME_RE.test(sendTime)) {
    throw new HttpError(400, 'send_time must be HH:MM (24-hour)', undefined, 'invalid_send_time');
  }
  return sendTime;
}

export function parseSendTime(sendTime) {
  const m = SEND_TIME_RE.exec(String(sendTime || ''));
  if (!m) throw new HttpError(400, 'send_time must be HH:MM (24-hour)', undefined, 'invalid_send_time');
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

export function localParts(ms, timeZone) {
  const parts = partsFormatter(timeZone).formatToParts(new Date(ms));
  const out = {};
  for (const part of parts) {
    if (part.type === 'literal') continue;
    out[part.type] = Number(part.value);
  }
  // Some engines emit 24 for midnight even with h23; normalize defensively.
  if (out.hour === 24) {
    out.hour = 0;
    const next = new Date(ms + HOUR_MS);
    const p = localParts(next.getTime(), timeZone);
    return { ...p, hour: 0 };
  }
  return {
    year: out.year,
    month: out.month,
    day: out.day,
    hour: out.hour,
    minute: out.minute,
    second: out.second,
  };
}

function localPartsAsUtcMs(parts) {
  return Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour || 0,
    parts.minute || 0,
    parts.second || 0,
  );
}

function offsetAt(ms, timeZone) {
  const wholeSecond = Math.floor(ms / 1000) * 1000;
  return localPartsAsUtcMs(localParts(wholeSecond, timeZone)) - wholeSecond;
}

function sameLocalParts(a, b) {
  return a.year === b.year && a.month === b.month && a.day === b.day
    && a.hour === b.hour && a.minute === b.minute && a.second === b.second;
}

function normalizeWallParts(parts) {
  const d = new Date(Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour || 0,
    parts.minute || 0,
    parts.second || 0,
  ));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
  };
}

function tryLocalWallParts(parts, timeZone) {
  const normalized = normalizeWallParts(parts);
  const target = localPartsAsUtcMs(normalized);
  const offsets = new Set();
  for (let h = -48; h <= 48; h += 6) {
    offsets.add(offsetAt(target + h * HOUR_MS, timeZone));
  }
  // Include the offsets immediately around the target too.
  offsets.add(offsetAt(target, timeZone));
  offsets.add(offsetAt(target - HOUR_MS, timeZone));
  offsets.add(offsetAt(target + HOUR_MS, timeZone));
  const matches = [];
  for (const offset of offsets) {
    const candidate = target - offset;
    const local = localParts(candidate, timeZone);
    if (sameLocalParts(local, normalized)) matches.push(candidate);
  }
  matches.sort((a, b) => a - b);
  return matches;
}

// Convert a local wall-clock time in `timeZone` to a UTC instant.
// - nonexistent local time (spring-forward gap): next valid minute
// - repeated local time (fall-back): first occurrence
export function localToUtcMs(parts, timeZone) {
  const normalized = normalizeWallParts(parts);
  const matches = tryLocalWallParts(normalized, timeZone);
  if (matches.length > 0) return matches[0];
  // Nonexistent local time: walk forward minute by minute to the next valid wall time.
  const base = localPartsAsUtcMs(normalized);
  for (let i = 1; i <= 24 * 60 + 1; i += 1) {
    const d = new Date(base + i * MINUTE_MS);
    const wall = {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      second: 0,
    };
    const next = tryLocalWallParts(wall, timeZone);
    if (next.length > 0) return next[0];
  }
  // Should be unreachable for real IANA zones.
  return base;
}

export function addLocalDays(parts, days) {
  const d = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  d.setUTCDate(d.getUTCDate() + days);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

export function addLocalMonths(parts, months) {
  const total = parts.year * 12 + (parts.month - 1) + months;
  const year = Math.floor(total / 12);
  const month = total - year * 12 + 1;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const day = Math.min(parts.day, lastDay);
  return { year, month, day };
}

function weekdayOf(parts) {
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function dateOnlyInTz(ms, timeZone) {
  const p = localParts(ms, timeZone);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

function localMidnightMs(dateParts, timeZone) {
  return localToUtcMs({
    year: dateParts.year,
    month: dateParts.month,
    day: dateParts.day,
    hour: 0,
    minute: 0,
    second: 0,
  }, timeZone);
}

// Last fully completed calendar period for a cadence at `nowMs`, in `timeZone`.
export function lastCompletedPeriod(cadence, timeZone, nowMs = Date.now()) {
  validateCadence(cadence);
  validateTimezone(timeZone);
  const local = localParts(nowMs, timeZone);
  const today = { year: local.year, month: local.month, day: local.day };
  let startDate;
  let endDate;
  if (cadence === 'daily') {
    endDate = today;
    startDate = addLocalDays(today, -1);
  } else if (cadence === 'weekly') {
    const dow = weekdayOf(today);
    const daysSinceMonday = (dow + 6) % 7;
    const monday = addLocalDays(today, -daysSinceMonday);
    endDate = monday;
    startDate = addLocalDays(monday, -7);
  } else if (cadence === 'monthly') {
    endDate = { year: today.year, month: today.month, day: 1 };
    startDate = addLocalMonths(endDate, -1);
  } else {
    const quarterMonth = Math.floor((today.month - 1) / 3) * 3 + 1;
    endDate = { year: today.year, month: quarterMonth, day: 1 };
    startDate = addLocalMonths(endDate, -3);
  }
  const startMs = localMidnightMs(startDate, timeZone);
  const endMs = localMidnightMs(endDate, timeZone);
  return {
    cadence,
    timezone: timeZone,
    period_start: new Date(startMs).toISOString(),
    period_end: new Date(endMs).toISOString(),
    start_ms: startMs,
    end_ms: endMs,
  };
}

// The period immediately after the one ending at `periodEndMs`.
export function nextPeriod(cadence, timeZone, periodEndMs) {
  validateCadence(cadence);
  validateTimezone(timeZone);
  const local = localParts(periodEndMs, timeZone);
  const boundary = { year: local.year, month: local.month, day: local.day };
  let nextDate;
  if (cadence === 'daily') {
    nextDate = addLocalDays(boundary, 1);
  } else if (cadence === 'weekly') {
    nextDate = addLocalDays(boundary, 7);
  } else if (cadence === 'monthly') {
    nextDate = addLocalMonths({ ...boundary, day: 1 }, 1);
  } else {
    nextDate = addLocalMonths({ ...boundary, day: 1 }, 3);
  }
  const endMs = localMidnightMs(nextDate, timeZone);
  return {
    cadence,
    timezone: timeZone,
    period_start: new Date(periodEndMs).toISOString(),
    period_end: new Date(endMs).toISOString(),
    start_ms: periodEndMs,
    end_ms: endMs,
  };
}

function isSendDay(cadence, dateParts) {
  if (cadence === 'daily') return true;
  if (cadence === 'weekly') return weekdayOf(dateParts) === 1; // Monday
  if (cadence === 'monthly') return dateParts.day === 1;
  if (cadence === 'quarterly') return dateParts.day === 1 && [1, 4, 7, 10].includes(dateParts.month);
  return false;
}

// Next send slot for a cadence/send_time/timezone at or after (or strictly after) now.
export function nextSendAt(cadence, sendTime, timeZone, nowMs = Date.now(), { strict = true } = {}) {
  validateCadence(cadence);
  validateTimezone(timeZone);
  const { hour, minute } = parseSendTime(sendTime);
  const local = localParts(nowMs, timeZone);
  const today = { year: local.year, month: local.month, day: local.day };
  for (let i = 0; i <= 800; i += 1) {
    const date = addLocalDays(today, i);
    if (!isSendDay(cadence, date)) continue;
    const instant = localToUtcMs({
      year: date.year,
      month: date.month,
      day: date.day,
      hour,
      minute,
      second: 0,
    }, timeZone);
    if (strict ? instant > nowMs : instant >= nowMs) {
      return new Date(instant).toISOString();
    }
  }
  throw new Error('nextSendAt: no send slot found within 800 days');
}

// Most recent send slot at or before `nowMs`, together with the calendar period
// that slot reports on (the full preceding period, ending at the slot's local midnight).
export function lastSendSlotBefore(cadence, sendTime, timeZone, nowMs = Date.now()) {
  validateCadence(cadence);
  validateTimezone(timeZone);
  const { hour, minute } = parseSendTime(sendTime);
  const local = localParts(nowMs, timeZone);
  const today = { year: local.year, month: local.month, day: local.day };
  for (let i = 0; i <= 800; i += 1) {
    const date = addLocalDays(today, -i);
    if (!isSendDay(cadence, date)) continue;
    const instant = localToUtcMs({
      year: date.year,
      month: date.month,
      day: date.day,
      hour,
      minute,
      second: 0,
    }, timeZone);
    if (instant <= nowMs) {
      const period = lastCompletedPeriod(cadence, timeZone, instant);
      return { slot_ms: instant, slot_at: new Date(instant).toISOString(), ...period };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Schedule validation / normalization
// ---------------------------------------------------------------------------

export function defaultReportSchedule({ ownerEmail = null } = {}) {
  return {
    enabled: false,
    cadence: 'weekly',
    send_time: '09:00',
    timezone: 'UTC',
    goal_scope: { mode: 'all', goal_ids: [] },
    channels: {
      mail: { enabled: true, to: ownerEmail ? [ownerEmail] : [] },
      chat: { enabled: false, target: null },
    },
  };
}

export function normalizeScheduleRow(row) {
  if (!row) return null;
  const goalScope = typeof row.goal_scope === 'string'
    ? parseJson(row.goal_scope, { mode: 'all', goal_ids: [] })
    : (row.goal_scope || { mode: 'all', goal_ids: [] });
  const channels = typeof row.channels === 'string'
    ? parseJson(row.channels, {})
    : (row.channels || {});
  const mail = channels.mail || {};
  const chat = channels.chat || {};
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    enabled: Boolean(row.enabled),
    cadence: row.cadence || 'weekly',
    send_time: row.send_time || '09:00',
    timezone: row.timezone || 'UTC',
    goal_scope: {
      mode: goalScope.mode === 'selected' ? 'selected' : 'all',
      goal_ids: Array.isArray(goalScope.goal_ids) ? [...goalScope.goal_ids] : [],
    },
    channels: {
      mail: {
        enabled: Boolean(mail.enabled),
        to: Array.isArray(mail.to) ? [...mail.to] : [],
      },
      chat: {
        enabled: Boolean(chat.enabled),
        target: chat.target ?? null,
      },
    },
    enabled_at: row.enabled_at ?? null,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
  };
}

function validateEmailList(list) {
  if (!Array.isArray(list)) {
    throw new HttpError(400, 'channels.mail.to must be an array of email addresses', undefined, 'invalid_mail_to');
  }
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string' || !EMAIL_RE.test(raw.trim())) {
      throw new HttpError(400, `channels.mail.to contains an invalid email address: ${String(raw)}`, undefined, 'invalid_mail_to');
    }
    const addr = raw.trim().toLowerCase();
    if (!out.includes(addr)) out.push(addr);
  }
  return out;
}

function validateGoalIds(value) {
  if (!Array.isArray(value)) {
    throw new HttpError(400, 'goal_scope.goal_ids must be an array of goal IDs', undefined, 'invalid_goal_ids');
  }
  const out = [];
  for (const raw of value) {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new HttpError(400, 'goal_scope.goal_ids entries must be non-empty strings', undefined, 'invalid_goal_ids');
    }
    const id = raw.trim();
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

// Merge input over existing/defaults and validate. `replace` = PUT semantics.
export function validateScheduleInput(input, { existing = null, replace = false, ownerEmail = null, requireOwnerRecipient = false } = {}) {
  const body = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const base = replace
    ? defaultReportSchedule({ ownerEmail })
    : (existing ? normalizeScheduleRow(existing) : defaultReportSchedule({ ownerEmail }));

  const out = {
    enabled: base.enabled,
    cadence: base.cadence,
    send_time: base.send_time,
    timezone: base.timezone,
    goal_scope: { ...base.goal_scope, goal_ids: [...(base.goal_scope?.goal_ids || [])] },
    channels: {
      mail: { ...(base.channels?.mail || {}), to: [...(base.channels?.mail?.to || [])] },
      chat: { ...(base.channels?.chat || {}) },
    },
  };

  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') {
      throw new HttpError(400, 'enabled must be a boolean', undefined, 'invalid_enabled');
    }
    out.enabled = body.enabled;
  }
  if (body.cadence !== undefined) out.cadence = validateCadence(body.cadence);
  if (body.send_time !== undefined) out.send_time = validateSendTime(body.send_time);
  if (body.timezone !== undefined) out.timezone = validateTimezone(body.timezone);

  if (body.goal_scope !== undefined) {
    if (!body.goal_scope || typeof body.goal_scope !== 'object' || Array.isArray(body.goal_scope)) {
      throw new HttpError(400, 'goal_scope must be an object', undefined, 'invalid_goal_scope');
    }
    if (body.goal_scope.mode !== undefined) {
      if (!GOAL_SCOPE_MODES.includes(body.goal_scope.mode)) {
        throw new HttpError(400, 'goal_scope.mode must be "all" or "selected"', undefined, 'invalid_goal_scope_mode');
      }
      out.goal_scope.mode = body.goal_scope.mode;
    }
    if (body.goal_scope.goal_ids !== undefined) {
      out.goal_scope.goal_ids = validateGoalIds(body.goal_scope.goal_ids);
    }
  }

  if (body.channels !== undefined) {
    if (!body.channels || typeof body.channels !== 'object' || Array.isArray(body.channels)) {
      throw new HttpError(400, 'channels must be an object', undefined, 'invalid_channels');
    }
    const mailIn = body.channels.mail;
    if (mailIn !== undefined) {
      if (!mailIn || typeof mailIn !== 'object' || Array.isArray(mailIn)) {
        throw new HttpError(400, 'channels.mail must be an object', undefined, 'invalid_mail_channel');
      }
      if (mailIn.enabled !== undefined) {
        if (typeof mailIn.enabled !== 'boolean') {
          throw new HttpError(400, 'channels.mail.enabled must be a boolean', undefined, 'invalid_mail_channel');
        }
        out.channels.mail.enabled = mailIn.enabled;
      }
      if (mailIn.to !== undefined) out.channels.mail.to = validateEmailList(mailIn.to);
    }
    const chatIn = body.channels.chat;
    if (chatIn !== undefined) {
      if (!chatIn || typeof chatIn !== 'object' || Array.isArray(chatIn)) {
        throw new HttpError(400, 'channels.chat must be an object', undefined, 'invalid_chat_channel');
      }
      if (chatIn.enabled !== undefined) {
        if (typeof chatIn.enabled !== 'boolean') {
          throw new HttpError(400, 'channels.chat.enabled must be a boolean', undefined, 'invalid_chat_channel');
        }
        out.channels.chat.enabled = chatIn.enabled;
      }
      if (chatIn.target !== undefined) {
        if (chatIn.target !== null && typeof chatIn.target !== 'string') {
          throw new HttpError(400, 'channels.chat.target must be a string or null', undefined, 'invalid_chat_channel');
        }
        out.channels.chat.target = chatIn.target === null ? null : chatIn.target.trim() || null;
      }
    }
  }

  // Normalize mail addresses (also validates pre-existing ones after a merge).
  out.channels.mail.to = validateEmailList(out.channels.mail.to);
  // Fill the owner's account email only on first setup (replace) when mail is enabled and no address was supplied.
  if (replace && out.channels.mail.enabled && out.channels.mail.to.length === 0 && ownerEmail && EMAIL_RE.test(ownerEmail)) {
    out.channels.mail.to = [ownerEmail.toLowerCase()];
  }
  // v1: one schedule, one recipient — the workspace owner. No extra or arbitrary addresses.
  if (out.channels.mail.to.length > 1) {
    throw new HttpError(
      400,
      'channels.mail.to allows exactly one recipient (the workspace owner)',
      undefined,
      'mail_to_single_recipient',
    );
  }
  if (requireOwnerRecipient && out.channels.mail.to.length === 1) {
    const expected = ownerEmail && EMAIL_RE.test(String(ownerEmail).trim())
      ? String(ownerEmail).trim().toLowerCase()
      : null;
    if (!expected || out.channels.mail.to[0] !== expected) {
      throw new HttpError(
        400,
        'channels.mail.to must be the current workspace owner email',
        undefined,
        'mail_to_not_owner',
      );
    }
  }

  // Always validate formats and explicit channel settings.
  validateCadence(out.cadence);
  validateSendTime(out.send_time);
  validateTimezone(out.timezone);
  if (out.channels.mail.enabled && out.channels.mail.to.length === 0) {
    throw new HttpError(
      400,
      'channels.mail.to requires at least one email address when mail is enabled',
      undefined,
      'mail_to_required',
    );
  }
  if (out.channels.chat.enabled && !out.channels.chat.target) {
    throw new HttpError(
      400,
      'channels.chat.target is required when chat is enabled',
      undefined,
      'chat_target_required',
    );
  }

  if (out.enabled) {
    if (!out.channels.mail.enabled && !out.channels.chat.enabled) {
      throw new HttpError(400, 'enabled requires at least one enabled channel', undefined, 'channel_required');
    }
    if (out.goal_scope.mode === 'selected' && out.goal_scope.goal_ids.length === 0) {
      throw new HttpError(
        400,
        'goal_scope.goal_ids requires at least one goal when mode is selected',
        undefined,
        'goal_scope_required',
      );
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// KPI validation
// ---------------------------------------------------------------------------

export function parseKpiNumber(value, field, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new HttpError(400, `${field} is required`, undefined, 'invalid_kpi_value');
    return null;
  }
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) {
    throw new HttpError(400, `${field} must be a finite number`, undefined, 'invalid_kpi_value');
  }
  return n;
}

export function parseKpiDirection(value, fallback = 'increase') {
  if (value === undefined || value === null || value === '') return fallback;
  if (!KPI_DIRECTIONS.includes(value)) {
    throw new HttpError(400, 'direction must be "increase" or "decrease"', undefined, 'invalid_kpi_direction');
  }
  return value;
}

export function parseKpiAsOf(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, 'as_of is required and must be an ISO date or timestamp', undefined, 'as_of_required');
  }
  const raw = value.trim();
  // A bare calendar date is treated as 00:00:00 UTC.
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00.000Z` : raw;
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) {
    throw new HttpError(400, 'as_of must be an ISO date or timestamp', undefined, 'invalid_as_of');
  }
  return d.toISOString();
}

export function parseKpiSource(value, field = 'source') {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, `${field} is required and must be a non-empty string`, undefined, 'source_required');
  }
  if (value.trim().length > 300) {
    throw new HttpError(400, `${field} is too long (max 300 chars)`, undefined, 'invalid_source');
  }
  return value.trim();
}

export function normalizeKpiRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    goal_id: row.goal_id,
    name: row.name,
    unit: row.unit ?? null,
    direction: row.direction || 'increase',
    baseline: row.baseline === null || row.baseline === undefined ? null : Number(row.baseline),
    target: row.target === null || row.target === undefined ? null : Number(row.target),
    current: row.current === null || row.current === undefined ? null : Number(row.current),
    current_as_of: row.current_as_of ?? null,
    source: row.source ?? null,
    source_url: row.source_url ?? null,
    updated_by: row.updated_by ?? null,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
  };
}

export function normalizeKpiSnapshotRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    goal_id: row.goal_id,
    kpi_id: row.kpi_id,
    value: Number(row.value),
    as_of: row.as_of,
    source: row.source,
    recorded_by: row.recorded_by ?? null,
    recorded_at: row.recorded_at,
  };
}

export function normalizeReportRunRow(row) {
  if (!row) return null;
  const parseObj = (value, fallback) => {
    if (value === null || value === undefined) return fallback;
    if (typeof value === 'string') return parseJson(value, fallback);
    return value;
  };
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    schedule_id: row.schedule_id ?? null,
    period_start: row.period_start,
    period_end: row.period_end,
    cadence: row.cadence || 'weekly',
    timezone: row.timezone || 'UTC',
    goal_scope: parseObj(row.goal_scope, { mode: 'all', goal_ids: [] }),
    channels: parseObj(row.channels, {
      mail: { enabled: false, to: [] },
      chat: { enabled: false, target: null },
    }),
    status: row.status || 'due',
    force: Boolean(row.force),
    first_report: Boolean(row.first_report),
    quiet: Boolean(row.quiet),
    fallback: Boolean(row.fallback),
    narrative_json: parseObj(row.narrative_json, null),
    pack: parseObj(row.pack_json, null),
    data_pack_hash: row.data_pack_hash ?? null,
    body_md: row.body_md ?? null,
    body_html: row.body_html ?? null,
    delivered_mail_at: row.delivered_mail_at ?? null,
    delivered_mail_id: row.delivered_mail_id ?? null,
    delivered_chat_at: row.delivered_chat_at ?? null,
    delivered_chat_id: row.delivered_chat_id ?? null,
    delivered_chat_ids: parseObj(row.delivered_chat_ids, null),
    failed_mail_at: row.failed_mail_at ?? null,
    failed_chat_at: row.failed_chat_at ?? null,
    failed_channel: row.failed_channel ?? null,
    delivery_attempts: Number(row.delivery_attempts || 0),
    error: row.error ?? null,
    fallback_reason: row.fallback_reason ?? null,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
  };
}

// ---------------------------------------------------------------------------
// Deterministic pack helpers
// ---------------------------------------------------------------------------

function stableStringify(value) {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function packHash(pack) {
  const { generated_at: _ignored, ...rest } = pack || {};
  return sha256Hex(stableStringify(rest));
}

function parseEventData(row) {
  if (!row) return {};
  if (row.data && typeof row.data === 'object') return row.data;
  return parseJson(row.data, {}) || {};
}

function evidenceText(value) {
  if (value === null || value === undefined) return EMPTY_LABELS.evidence_missing;
  if (typeof value === 'string') {
    const t = value.trim();
    return t || EMPTY_LABELS.evidence_missing;
  }
  if (Array.isArray(value)) {
    const parts = value.map((v) => evidenceText(v)).filter((v) => v && v !== EMPTY_LABELS.evidence_missing);
    return parts.length ? parts.join('; ') : EMPTY_LABELS.evidence_missing;
  }
  if (typeof value === 'object') {
    for (const key of ['text', 'summary', 'note', 'description', 'evidence']) {
      if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim();
    }
    try {
      const s = JSON.stringify(value);
      return s && s !== '{}' ? s : EMPTY_LABELS.evidence_missing;
    } catch {
      return EMPTY_LABELS.evidence_missing;
    }
  }
  const s = String(value).trim();
  return s || EMPTY_LABELS.evidence_missing;
}

function roundNumber(n) {
  if (n === null || n === undefined) return null;
  return Number(Number(n).toFixed(10));
}

function refList(refs) {
  const out = [];
  for (const ref of refs) {
    if (!ref || !ref.id) continue;
    if (out.some((r) => r.type === ref.type && r.id === ref.id)) continue;
    out.push(ref);
  }
  return out;
}

function inRange(iso, startMs, endMs) {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms >= startMs && ms < endMs;
}

function goalIsInScope(goalId, scope) {
  if (!goalId) return scope.mode === 'all';
  return scope.goal_ids.includes(goalId);
}

// Build the deterministic data pack. `schedule` supplies cadence/timezone/goal_scope.
export async function buildWorkLogDataPack({
  ws,
  workspace,
  cadence,
  timezone,
  goalScope = { mode: 'all', goal_ids: [] },
  periodStartMs,
  periodEndMs,
  nowMs = Date.now(),
  generatedAt = nowIso(),
}) {
  validateCadence(cadence);
  validateTimezone(timezone);
  const startMs = periodStartMs;
  const endMs = periodEndMs;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    throw new HttpError(400, 'period_end must be after period_start', undefined, 'invalid_period');
  }

  const [allGoals, allTasks, taskEventRows, goalEventRows, openActionItems] = await Promise.all([
    ws.listGoals(),
    ws.listTasks({}),
    ws.listTaskEventsInRange ? ws.listTaskEventsInRange({ start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString() }) : [],
    ws.listGoalEventsInRange ? ws.listGoalEventsInRange({ start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString() }) : [],
    ws.listOpenActionItems ? ws.listOpenActionItems() : [],
  ]);

  const taskEvents = taskEventRows.map((e) => ({ ...e, dataObj: parseEventData(e) }));
  const goalEvents = goalEventRows.map((e) => ({ ...e, dataObj: parseEventData(e) }));
  const tasksById = new Map(allTasks.map((t) => [t.id, t]));
  const goalsById = new Map(allGoals.map((g) => [g.id, g]));
  const reportableGoals = allGoals.filter((g) => !g.is_misc);

  const taskActivityGoalIds = new Set();
  for (const ev of taskEvents) {
    const task = ev.task_id ? tasksById.get(ev.task_id) : null;
    if (task && task.goal_id) taskActivityGoalIds.add(task.goal_id);
  }
  const goalActivityIds = new Set(goalEvents.map((e) => e.goal_id));

  // --- scope resolution ----------------------------------------------------
  const requestedGoalIds = Array.isArray(goalScope.goal_ids) ? goalScope.goal_ids : [];
  const scope = {
    mode: goalScope.mode === 'selected' ? 'selected' : 'all',
    requested_goal_ids: [...requestedGoalIds],
    resolved_goal_ids: [],
    removed_goal_ids: [],
    goals: [],
  };
  let scopeGoals = [];
  if (scope.mode === 'selected') {
    for (const id of requestedGoalIds) {
      const goal = goalsById.get(id);
      if (!goal || goal.is_misc) {
        scope.removed_goal_ids.push(id);
        continue;
      }
      if (!scopeGoals.some((g) => g.id === goal.id)) scopeGoals.push(goal);
    }
  } else {
    scopeGoals = reportableGoals.filter((g) => {
      if (g.state !== 'dropped') return true;
      return taskActivityGoalIds.has(g.id) || goalActivityIds.has(g.id);
    });
  }
  scope.goals = scopeGoals.map((g) => ({
    id: g.id,
    title: g.title,
    state: g.state,
    target_date: g.target_date ?? null,
    dropped: g.state === 'dropped',
  }));
  scope.resolved_goal_ids = scopeGoals.map((g) => g.id);
  scope.count = scopeGoals.length;
  const scopeGoalIds = new Set(scopeGoals.map((g) => g.id));
  const scopeIdList = scopeGoals.map((g) => g.id);
  const goalOrder = new Map(scopeIdList.map((id, i) => [id, i]));
  const scopeGoalIdSet = scopeGoalIds;

  // --- landings ------------------------------------------------------------
  const latestDoneByTask = new Map();
  for (const ev of taskEvents) {
    if (ev.type !== 'task_transitioned') continue;
    if (ev.dataObj?.to !== 'done') continue;
    const prev = latestDoneByTask.get(ev.task_id);
    if (!prev
      || String(ev.created_at) > String(prev.created_at)
      || (String(ev.created_at) === String(prev.created_at) && String(ev.id) > String(prev.id))) {
      latestDoneByTask.set(ev.task_id, ev);
    }
  }

  const landingTasks = [];
  for (const [taskId, ev] of latestDoneByTask.entries()) {
    const task = tasksById.get(taskId);
    if (!task) continue;
    if (task.parent_id) continue; // subtasks are collapsed under their parent below
    if (scope.mode === 'selected' && !scopeGoalIdSet.has(task.goal_id)) continue;
    landingTasks.push({ task, ev });
  }
  landingTasks.sort((a, b) => {
    const ga = a.task.goal_id ? (goalOrder.get(a.task.goal_id) ?? 9999) : 9998;
    const gb = b.task.goal_id ? (goalOrder.get(b.task.goal_id) ?? 9999) : 9998;
    if (ga !== gb) return ga - gb;
    const da = Date.parse(a.ev.created_at) - Date.parse(b.ev.created_at);
    if (da !== 0) return da;
    return a.task.id < b.task.id ? -1 : a.task.id > b.task.id ? 1 : 0;
  });

  const landings = [];
  for (const { task, ev } of landingTasks) {
    const goal = task.goal_id ? goalsById.get(task.goal_id) : null;
    const subtasks = [];
    for (const [subTaskId, subEv] of latestDoneByTask.entries()) {
      const subTask = tasksById.get(subTaskId);
      if (!subTask || subTask.parent_id !== task.id) continue;
      subtasks.push({
        task_id: subTask.id,
        title: subTask.title,
        owner_agent: subTask.owner_agent ?? null,
        done_at: subEv.created_at,
        evidence: subEv.dataObj?.evidence ?? null,
        evidence_text: evidenceText(subEv.dataObj?.evidence),
      });
    }
    subtasks.sort((a, b) => (a.done_at < b.done_at ? -1 : a.done_at > b.done_at ? 1 : (a.task_id < b.task_id ? -1 : 1)));
    landings.push({
      task_id: task.id,
      title: task.title,
      goal_id: task.goal_id ?? null,
      goal_title: goal ? goal.title : null,
      goal_dropped: goal ? goal.state === 'dropped' : false,
      owner_agent: task.owner_agent ?? null,
      done_at: ev.created_at,
      evidence: ev.dataObj?.evidence ?? null,
      evidence_text: evidenceText(ev.dataObj?.evidence),
      subtasks,
    });
  }

  const landingsByGoal = [];
  for (const goal of scopeGoals) {
    const items = landings.filter((l) => l.goal_id === goal.id);
    if (items.length > 0) {
      landingsByGoal.push({ goal_id: goal.id, goal_title: goal.title, goal_dropped: goal.state === 'dropped', landings: items });
    }
  }
  if (scope.mode === 'all') {
    const noGoal = landings.filter((l) => !l.goal_id);
    if (noGoal.length > 0) {
      landingsByGoal.push({ goal_id: null, goal_title: null, goal_dropped: false, landings: noGoal });
    }
  }

  // --- KPI progress --------------------------------------------------------
  const kpiProgress = [];
  const kpiRowsForCandidates = [];
  for (const goal of scopeGoals) {
    const kpis = ws.listGoalKpis ? await ws.listGoalKpis(goal.id) : [];
    const rows = [];
    for (const rawKpi of kpis) {
      const kpi = normalizeKpiRow(rawKpi);
      const startSnap = ws.getLatestGoalKpiSnapshotAtOrBefore
        ? normalizeKpiSnapshotRow(await ws.getLatestGoalKpiSnapshotAtOrBefore(kpi.id, new Date(startMs).toISOString()))
        : null;
      const endSnap = ws.getLatestGoalKpiSnapshotAtOrBefore
        ? normalizeKpiSnapshotRow(await ws.getLatestGoalKpiSnapshotAtOrBefore(kpi.id, new Date(endMs).toISOString()))
        : null;
      const change = startSnap && endSnap ? roundNumber(endSnap.value - startSnap.value) : null;
      const stale = Boolean(endSnap && Date.parse(endSnap.as_of) < endMs);
      const row = {
        kpi_id: kpi.id,
        goal_id: goal.id,
        name: kpi.name,
        unit: kpi.unit,
        direction: kpi.direction,
        baseline: kpi.baseline,
        target: kpi.target,
        start_value: startSnap ? startSnap.value : null,
        start_as_of: startSnap ? startSnap.as_of : null,
        start_source: startSnap ? startSnap.source : null,
        end_value: endSnap ? endSnap.value : null,
        end_as_of: endSnap ? endSnap.as_of : null,
        end_source: endSnap ? endSnap.source : null,
        change,
        missing_start: !startSnap,
        missing_end: !endSnap,
        start_label: startSnap ? null : EMPTY_LABELS.kpi_start_missing,
        end_label: endSnap ? null : EMPTY_LABELS.kpi_end_missing,
        stale,
        stale_label: stale ? `last reported ${String(endSnap.as_of).slice(0, 10)}` : null,
      };
      rows.push(row);
      kpiRowsForCandidates.push(row);
    }
    kpiProgress.push({
      goal_id: goal.id,
      goal_title: goal.title,
      kpis: rows,
    });
  }

  // --- highlights candidates ----------------------------------------------
  const highlights = [];
  for (const ev of goalEvents) {
    if (ev.type !== 'goal_status_updated') continue;
    if (ev.dataObj?.to !== 'done') continue;
    const goal = goalsById.get(ev.goal_id);
    if (!goal || goal.is_misc) continue;
    if (scope.mode === 'selected' && !scopeGoalIdSet.has(goal.id)) continue;
    highlights.push({
      kind: 'goal_done',
      text: `Goal "${goal.title}" moved to done`,
      refs: refList([{ type: 'goal', id: goal.id }]),
    });
  }
  for (const row of kpiRowsForCandidates) {
    if (row.change === null) continue;
    const improved = (row.direction === 'increase' && row.change > 0)
      || (row.direction === 'decrease' && row.change < 0);
    if (!improved) continue;
    highlights.push({
      kind: 'kpi_improvement',
      text: `${row.name} improved from ${row.start_value} to ${row.end_value}`,
      refs: refList([{ type: 'kpi', id: row.kpi_id }, { type: 'goal', id: row.goal_id }]),
    });
  }
  for (const landing of landings) {
    const refs = [{ type: 'task', id: landing.task_id }];
    if (landing.goal_id) refs.push({ type: 'goal', id: landing.goal_id });
    highlights.push({
      kind: 'landing',
      text: `${landing.title} done${landing.goal_title ? ` for ${landing.goal_title}` : ''}`,
      refs: refList(refs),
    });
  }

  // --- lowlights candidates -----------------------------------------------
  const lowlights = [];
  const blockedByTask = new Map();
  for (const ev of taskEvents) {
    if (ev.type !== 'task_transitioned') continue;
    if (ev.dataObj?.to !== 'blocked_on_owner') continue;
    const prev = blockedByTask.get(ev.task_id);
    if (!prev
      || String(ev.created_at) > String(prev.created_at)
      || (String(ev.created_at) === String(prev.created_at) && String(ev.id) > String(prev.id))) {
      blockedByTask.set(ev.task_id, ev);
    }
  }
  for (const [taskId] of blockedByTask.entries()) {
    const task = tasksById.get(taskId);
    if (!task) continue;
    if (scope.mode === 'selected' && !scopeGoalIdSet.has(task.goal_id)) continue;
    lowlights.push({
      kind: 'blocked_task',
      text: `"${task.title}" blocked on owner`,
      refs: refList([{ type: 'task', id: task.id }, ...(task.goal_id ? [{ type: 'goal', id: task.goal_id }] : [])]),
    });
  }
  for (const item of openActionItems) {
    const task = tasksById.get(item.task_id);
    if (scope.mode === 'selected' && !(task && scopeGoalIdSet.has(task.goal_id))) continue;
    lowlights.push({
      kind: 'open_action_item',
      text: `Open action item: ${item.headline}`,
      refs: refList([
        ...(task ? [{ type: 'task', id: task.id }] : []),
        ...(task && task.goal_id ? [{ type: 'goal', id: task.goal_id }] : []),
      ]),
    });
  }
  for (const task of allTasks) {
    if (task.state === 'done' || task.state === 'dropped') continue;
    if (!task.needs_by) continue;
    if (!(Date.parse(task.needs_by) < endMs)) continue;
    if (scope.mode === 'selected' && !scopeGoalIdSet.has(task.goal_id)) continue;
    lowlights.push({
      kind: 'overdue_task',
      text: `"${task.title}" needs by ${task.needs_by}`,
      refs: refList([{ type: 'task', id: task.id }, ...(task.goal_id ? [{ type: 'goal', id: task.goal_id }] : [])]),
    });
  }
  const endLocalDate = dateOnlyInTz(endMs, timezone);
  for (const goal of scopeGoals) {
    if (goal.state !== 'active' || !goal.target_date) continue;
    if (goal.target_date < endLocalDate) {
      lowlights.push({
        kind: 'goal_overdue',
        text: `Goal "${goal.title}" target date ${goal.target_date} has passed`,
        refs: refList([{ type: 'goal', id: goal.id }]),
      });
    }
  }
  for (const row of kpiRowsForCandidates) {
    if (row.change === null) continue;
    const regressed = (row.direction === 'increase' && row.change < 0)
      || (row.direction === 'decrease' && row.change > 0);
    if (!regressed) continue;
    lowlights.push({
      kind: 'kpi_regression',
      text: `${row.name} moved from ${row.start_value} to ${row.end_value}`,
      refs: refList([{ type: 'kpi', id: row.kpi_id }, { type: 'goal', id: row.goal_id }]),
    });
  }
  for (const ev of goalEvents) {
    if (ev.type !== 'goal_status_updated') continue;
    const to = ev.dataObj?.to;
    if (to !== 'paused' && to !== 'dropped') continue;
    const goal = goalsById.get(ev.goal_id);
    if (!goal || goal.is_misc) continue;
    if (scope.mode === 'selected' && !scopeGoalIdSet.has(goal.id)) continue;
    lowlights.push({
      kind: 'goal_state',
      text: `Goal "${goal.title}" moved to ${to}`,
      refs: refList([{ type: 'goal', id: goal.id }]),
    });
  }

  // --- plan for next period ----------------------------------------------
  const next = nextPeriod(cadence, timezone, endMs);
  const nextStartDate = dateOnlyInTz(next.start_ms, timezone);
  const nextEndDate = dateOnlyInTz(next.end_ms, timezone);
  const openStates = new Set(['scheduled', 'waiting_on_condition', 'blocked_on_owner']);
  const plan = [];
  for (const goal of scopeGoals) {
    let nextStepsText = null;
    let nextStepsSource = 'none';
    if (ws.derivedNextSteps) {
      const derived = await ws.derivedNextSteps(goal.id);
      nextStepsText = derived?.text ?? null;
      nextStepsSource = derived?.source ?? 'none';
    }
    if (!nextStepsText && typeof goal.next_steps === 'string' && goal.next_steps.trim()) {
      nextStepsText = goal.next_steps.trim();
      nextStepsSource = 'explicit';
    }
    const scheduledTasks = allTasks
      .filter((t) => t.goal_id === goal.id && openStates.has(t.state) && t.next_check_at)
      .filter((t) => inRange(t.next_check_at, next.start_ms, next.end_ms))
      .map((t) => ({
        task_id: t.id,
        title: t.title,
        owner_agent: t.owner_agent ?? null,
        next_check_at: t.next_check_at,
        state: t.state,
      }))
      .sort((a, b) => (a.next_check_at < b.next_check_at ? -1 : a.next_check_at > b.next_check_at ? 1 : (a.task_id < b.task_id ? -1 : 1)));
    const openAsks = openActionItems
      .filter((item) => {
        const task = tasksById.get(item.task_id);
        return task && task.goal_id === goal.id && item.needs_by && inRange(item.needs_by, next.start_ms, next.end_ms);
      })
      .map((item) => ({
        action_item_id: item.id,
        task_id: item.task_id,
        task_title: tasksById.get(item.task_id)?.title ?? null,
        headline: item.headline,
        needs_by: item.needs_by,
      }))
      .sort((a, b) => (a.needs_by < b.needs_by ? -1 : a.needs_by > b.needs_by ? 1 : (a.action_item_id < b.action_item_id ? -1 : 1)));
    const targetInNext = Boolean(
      goal.target_date && goal.target_date >= nextStartDate && goal.target_date < nextEndDate,
    );
    const nextStepsMentionedTasks = nextStepsText
      ? scheduledTasks.filter((t) => nextStepsText.includes(t.task_id) || nextStepsText.includes(t.title)).map((t) => t.task_id)
      : [];
    plan.push({
      goal_id: goal.id,
      goal_title: goal.title,
      next_steps: nextStepsText,
      next_steps_source: nextStepsSource,
      scheduled_tasks: scheduledTasks,
      open_asks: openAsks,
      target_date: targetInNext ? goal.target_date : null,
      next_steps_mentions_task_ids: nextStepsMentionedTasks,
      empty: !nextStepsText && scheduledTasks.length === 0 && openAsks.length === 0 && !targetInNext,
    });
  }

  // A quiet period: goals exist in scope, but no landings, candidates or KPI
  // readings were recorded in the period.
  const quiet = scope.count > 0
    && landings.length === 0
    && highlights.length === 0
    && lowlights.length === 0
    && kpiProgress.every((g) => g.kpis.every((k) => k.missing_start && k.missing_end));

  const pack = {
    version: 1,
    generated_at: generatedAt,
    workspace: {
      id: workspace?.id ?? ws.workspaceId ?? null,
      name: workspace?.name ?? workspace?.slug ?? 'Workspace',
      slug: workspace?.slug ?? null,
    },
    cadence,
    timezone,
    period_start: new Date(startMs).toISOString(),
    period_end: new Date(endMs).toISOString(),
    next_period_start: next.period_start,
    next_period_end: next.period_end,
    scope,
    landings,
    landings_by_goal: landingsByGoal,
    kpi_progress: kpiProgress,
    highlights,
    lowlights,
    plan,
    counts: {
      goals: scope.count,
      landings: landings.length,
      kpis: kpiProgress.reduce((n, g) => n + g.kpis.length, 0),
      highlights: highlights.length,
      lowlights: lowlights.length,
      open_tasks: allTasks.filter((t) => openStates.has(t.state)).length,
      open_action_items: openActionItems.length,
    },
    missing: {
      landings: landings.length === 0,
      kpis: kpiProgress.every((g) => g.kpis.length === 0),
      highlights: highlights.length === 0,
      lowlights: lowlights.length === 0,
      plan: plan.every((p) => p.empty),
    },
    quiet,
  };
  pack.pack_hash = packHash(pack);
  return pack;
}

// ---------------------------------------------------------------------------
// Narrative validation (numbers, dates, refs) and deterministic fallback
// ---------------------------------------------------------------------------

const ISO_DATE_RE = /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g;
const NUMBER_RE = /(?<![\w.-])-?\d+(?:,\d{3})*(?:\.\d+)?%?/g;

function extractNumbersFromText(text) {
  const stripped = String(text ?? '').replace(ISO_DATE_RE, ' ');
  const out = [];
  for (const match of stripped.matchAll(NUMBER_RE)) {
    const raw = match[0].replace(/%$/, '').replace(/,/g, '');
    const n = Number(raw);
    if (Number.isFinite(n)) out.push(roundNumber(n));
  }
  return out;
}

function extractDatesFromText(text) {
  const out = [];
  for (const match of String(text ?? '').matchAll(ISO_DATE_RE)) {
    const d = match[0].slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) out.push(d);
  }
  return out;
}

function addNumbersFromValue(value, out, skipKeys = new Set(), key = null) {
  if (key && skipKeys.has(key)) return;
  if (typeof value === 'number' && Number.isFinite(value)) {
    out.add(roundNumber(value));
  } else if (typeof value === 'string') {
    for (const n of extractNumbersFromText(value)) out.add(n);
  } else if (Array.isArray(value)) {
    for (const v of value) addNumbersFromValue(v, out, skipKeys, null);
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) addNumbersFromValue(v, out, skipKeys, k);
  }
}

function addDatesFromValue(value, out, skipKeys = new Set(), key = null) {
  if (key && skipKeys.has(key)) return;
  if (typeof value === 'string') {
    for (const d of extractDatesFromText(value)) out.add(d);
  } else if (Array.isArray(value)) {
    for (const v of value) addDatesFromValue(v, out, skipKeys, null);
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) addDatesFromValue(v, out, skipKeys, k);
  }
}

export function collectPackRefs(pack) {
  const refs = new Set();
  const add = (type, id) => { if (id) refs.add(`${type}:${id}`); };
  for (const g of pack.scope?.goals || []) add('goal', g.id);
  for (const l of pack.landings || []) {
    add('task', l.task_id);
    add('goal', l.goal_id);
    for (const sub of l.subtasks || []) add('task', sub.task_id);
  }
  for (const group of pack.kpi_progress || []) {
    add('goal', group.goal_id);
    for (const k of group.kpis || []) add('kpi', k.kpi_id);
  }
  for (const goal of pack.plan || []) {
    add('goal', goal.goal_id);
    for (const t of goal.scheduled_tasks || []) add('task', t.task_id);
    for (const ask of goal.open_asks || []) add('task', ask.task_id);
    for (const id of goal.next_steps_mentions_task_ids || []) add('task', id);
  }
  for (const c of [...(pack.highlights || []), ...(pack.lowlights || [])]) {
    for (const ref of c.refs || []) add(ref.type, ref.id);
  }
  return refs;
}

export function validateReportNarrative(input, pack) {
  const errors = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['narrative must be an object'], narrative: null };
  }
  let intro = null;
  if (input.intro !== undefined && input.intro !== null) {
    if (typeof input.intro !== 'string') {
      errors.push('intro must be a string');
    } else {
      const trimmed = input.intro.trim();
      if (trimmed.length > 2000) errors.push('intro is too long (max 2000 chars)');
      else if (trimmed) intro = trimmed;
    }
  }
  const normalizeBullets = (name, raw) => {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) {
      errors.push(`${name} must be an array`);
      return [];
    }
    if (raw.length > 3) {
      errors.push(`${name} may contain at most 3 bullets`);
      return [];
    }
    const out = [];
    raw.forEach((bullet, i) => {
      if (!bullet || typeof bullet !== 'object' || Array.isArray(bullet)) {
        errors.push(`${name}[${i}] must be an object`);
        return;
      }
      const text = typeof bullet.text === 'string' ? bullet.text.trim() : '';
      if (!text) errors.push(`${name}[${i}].text is required`);
      else if (text.length > 500) errors.push(`${name}[${i}].text is too long (max 500 chars)`);
      const refs = [];
      if (!Array.isArray(bullet.refs) || bullet.refs.length === 0) {
        errors.push(`${name}[${i}].refs must contain at least one ref`);
      } else {
        for (const ref of bullet.refs) {
          if (!ref || typeof ref !== 'object' || Array.isArray(ref)
            || !['task', 'goal', 'kpi'].includes(ref.type)
            || typeof ref.id !== 'string' || !ref.id.trim()) {
            errors.push(`${name}[${i}] has an invalid ref`);
            continue;
          }
          refs.push({ type: ref.type, id: ref.id.trim() });
        }
      }
      out.push({ text, refs });
    });
    return out;
  };
  const highlights = normalizeBullets('highlights', input.highlights);
  const lowlights = normalizeBullets('lowlights', input.lowlights);

  const knownRefs = collectPackRefs(pack);
  for (const [name, list] of [['highlights', highlights], ['lowlights', lowlights]]) {
    list.forEach((bullet, i) => {
      for (const ref of bullet.refs) {
        if (!knownRefs.has(`${ref.type}:${ref.id}`)) {
          errors.push(`${name}[${i}] references unknown ${ref.type} ${ref.id}`);
        }
      }
    });
  }

  const allowedNumbers = new Set();
  addNumbersFromValue(pack, allowedNumbers, new Set(['pack_hash']));
  const allowedDates = new Set();
  addDatesFromValue(pack, allowedDates);
  for (const d of [pack.period_start, pack.period_end, pack.next_period_start, pack.next_period_end]) {
    if (d) allowedDates.add(String(d).slice(0, 10));
  }
  const texts = [intro, ...highlights.map((b) => b.text), ...lowlights.map((b) => b.text)]
    .filter((t) => typeof t === 'string' && t);
  for (const text of texts) {
    for (const n of extractNumbersFromText(text)) {
      if (!allowedNumbers.has(n)) errors.push(`number ${n} is not in the data pack`);
    }
    for (const d of extractDatesFromText(text)) {
      if (!allowedDates.has(d)) errors.push(`date ${d} is not a period or source date`);
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors: [...new Set(errors)], narrative: null };
  }
  return { ok: true, errors: [], narrative: { intro, highlights, lowlights } };
}

export function buildFallbackNarrative(pack) {
  const pick = (list) => (list || []).slice(0, 3).map((c) => ({
    text: c.text,
    refs: Array.isArray(c.refs) ? c.refs.map((r) => ({ type: r.type, id: r.id })) : [],
  }));
  return { intro: null, highlights: pick(pack.highlights), lowlights: pick(pack.lowlights) };
}

// ---------------------------------------------------------------------------
// Deterministic renderer (six sections, always present, exact empty labels)
// ---------------------------------------------------------------------------

function cadenceLabel(cadence) {
  return cadence.charAt(0).toUpperCase() + cadence.slice(1);
}

function headerLines(pack, { firstReport = false } = {}) {
  const scopeLine = pack.scope.mode === 'selected' && pack.scope.removed_goal_ids.length > 0
    ? `Scope: ${pack.scope.count} goals (selected; goal removed: ${pack.scope.removed_goal_ids.join(', ')})`
    : `Scope: ${pack.scope.count} goals (${pack.scope.mode})`;
  const lines = [
    `# Tenon work log — ${pack.workspace.name}`,
    `Cadence: ${pack.cadence}`,
    `Period: ${pack.period_start} to ${pack.period_end} (${pack.timezone})`,
    `Generated: ${pack.generated_at}`,
    scopeLine,
  ];
  if (firstReport) lines.push('First report');
  return lines;
}

function refsSuffix(refs) {
  if (!Array.isArray(refs) || refs.length === 0) return '';
  return ` (refs: ${refs.map((r) => `${r.type} ${r.id}`).join(', ')})`;
}

function kpiValueLabel(value, missingLabel) {
  return value === null || value === undefined ? missingLabel : String(value);
}

function renderLandingsMd(pack) {
  const lines = ['## Landings'];
  if (pack.landings.length === 0) {
    lines.push(EMPTY_LABELS.landings);
    return lines;
  }
  for (const group of pack.landings_by_goal) {
    const title = group.goal_title
      ? `${group.goal_title}${group.goal_dropped ? ' (dropped)' : ''}`
      : 'No goal';
    lines.push(`### ${title}`);
    for (const l of group.landings) {
      lines.push(`- ${l.title} — owner ${l.owner_agent || 'unowned'} — done ${l.done_at} — ${l.evidence_text}`);
      for (const sub of l.subtasks || []) {
        lines.push(`  - subtask: ${sub.title} — done ${sub.done_at} — ${sub.evidence_text}`);
      }
    }
  }
  return lines;
}

function renderKpiMd(pack) {
  const lines = ['## KPI progress'];
  for (const group of pack.kpi_progress) {
    lines.push(`### ${group.goal_title}`);
    if (!group.kpis.length) {
      lines.push(EMPTY_LABELS.kpi_none);
      continue;
    }
    for (const k of group.kpis) {
      const start = kpiValueLabel(k.start_value, EMPTY_LABELS.kpi_start_missing);
      const end = kpiValueLabel(k.end_value, EMPTY_LABELS.kpi_end_missing);
      const target = k.target === null || k.target === undefined ? '—' : String(k.target);
      const change = k.change === null || k.change === undefined ? '—' : String(k.change);
      const asOf = k.end_as_of || '—';
      const source = k.end_source || k.start_source || '—';
      let line = `- ${k.name}: start ${start}; end ${end}; target ${target}; change ${change}; as of ${asOf}; source ${source}`;
      if (k.stale_label) line += ` (${k.stale_label})`;
      lines.push(line);
    }
  }
  return lines;
}

function renderCandidatesMd(heading, emptyLabel, candidates) {
  const lines = [`## ${heading}`];
  if (!candidates || candidates.length === 0) {
    lines.push(emptyLabel);
    return lines;
  }
  for (const c of candidates.slice(0, 3)) {
    lines.push(`- ${c.text}${refsSuffix(c.refs)}`);
  }
  return lines;
}

function renderPlanMd(pack) {
  const lines = ['## Plan for next period'];
  for (const goal of pack.plan) {
    lines.push(`### ${goal.goal_title}`);
    if (goal.empty) {
      lines.push(EMPTY_LABELS.plan);
      continue;
    }
    // Dedupe: a scheduled task already mentioned in next_steps is printed once,
    // as the scheduled line with owner and next_check_at.
    const mentioned = new Set(goal.next_steps_mentions_task_ids || []);
    if (goal.next_steps && mentioned.size === 0) {
      lines.push(`Next steps: ${goal.next_steps}`);
    }
    for (const t of goal.scheduled_tasks) {
      lines.push(`Scheduled: ${t.title} — owner ${t.owner_agent || 'unowned'} — next check ${t.next_check_at}`);
    }
    for (const ask of goal.open_asks) {
      lines.push(`Open ask: ${ask.headline} — needs by ${ask.needs_by}`);
    }
    if (goal.target_date) {
      lines.push(`Target date: ${goal.target_date}`);
    }
  }
  return lines;
}

function mdEscape(text) {
  // Keep markdown readable: only escape characters that would create structure.
  return String(text ?? '');
}

function reportLines(pack, opts = {}) {
  if (opts.quiet) {
    const next = opts.nextSendAt ? ` Next send: ${opts.nextSendAt}.` : '';
    return [
      ...headerLines(pack, opts),
      '',
      `No recorded activity for ${pack.period_start} to ${pack.period_end}.`,
      `Goals in scope: ${pack.counts.goals}. Open tasks: ${pack.counts.open_tasks}.${next}`,
    ];
  }
  const narrative = opts.narrative || null;
  const highlights = narrative ? narrative.highlights : pack.highlights;
  const lowlights = narrative ? narrative.lowlights : pack.lowlights;
  const introLines = narrative && narrative.intro ? ['', narrative.intro] : [];
  return [
    ...headerLines(pack, opts),
    ...introLines,
    '',
    ...renderLandingsMd(pack),
    '',
    ...renderKpiMd(pack),
    '',
    ...renderCandidatesMd('Highlights', EMPTY_LABELS.highlights, highlights),
    '',
    ...renderCandidatesMd('Lowlights', EMPTY_LABELS.lowlights, lowlights),
    '',
    ...renderPlanMd(pack),
  ];
}

export function renderWorkLogMarkdown(pack, opts = {}) {
  const lines = reportLines(pack, opts);
  return lines.map(mdEscape).join('\n');
}

function htmlEsc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function htmlLinesToBody(lines) {
  const out = [];
  let inList = false;
  const closeList = () => { if (inList) { out.push('</ul>'); inList = false; } };
  for (const raw of lines) {
    const line = raw;
    if (!line) { closeList(); continue; }
    if (line.startsWith('# ')) { closeList(); out.push(`<h1>${htmlEsc(line.slice(2))}</h1>`); continue; }
    if (line.startsWith('## ')) { closeList(); out.push(`<h2>${htmlEsc(line.slice(3))}</h2>`); continue; }
    if (line.startsWith('### ')) { closeList(); out.push(`<h3>${htmlEsc(line.slice(4))}</h3>`); continue; }
    if (line.startsWith('  - ')) { closeList(); out.push(`<p class="sub">${htmlEsc(line.slice(4))}</p>`); continue; }
    if (line.startsWith('- ')) {
      if (!inList) { out.push('<ul>'); inList = true; }
      out.push(`<li>${htmlEsc(line.slice(2))}</li>`);
      continue;
    }
    closeList();
    out.push(`<p>${htmlEsc(line)}</p>`);
  }
  closeList();
  return out.join('\n');
}

export function renderWorkLog(pack, opts = {}) {
  const lines = reportLines(pack, opts);
  const body_md = lines.map(mdEscape).join('\n');
  const body_html = htmlLinesToBody(lines);
  return { body_md, body_html };
}

// Chat delivery format: one message when the report fits in `limit` characters;
// otherwise one message per section plus the report-page link appended to the
// final message (never a link without content).
export function buildChatReportMessages(bodyMd, { reportUrl = null, limit = 3500 } = {}) {
  const body = String(bodyMd || '');
  if (!body) return [];
  const withLink = (text) => (reportUrl ? `${text}\n\nFull report: ${reportUrl}` : text);
  if (body.length <= limit) {
    return [{ section: 'report', text: withLink(body) }];
  }
  const sections = [];
  let current = { section: 'header', lines: [] };
  for (const line of body.split('\n')) {
    if (line.startsWith('## ')) {
      if (current.lines.some((l) => l.trim())) sections.push(current);
      current = { section: line.slice(3).trim(), lines: [line] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.lines.some((l) => l.trim())) sections.push(current);
  const messages = sections.map((s) => ({ section: s.section, text: s.lines.join('\n').trim() }));
  if (messages.length > 0) {
    const last = messages[messages.length - 1];
    last.text = withLink(last.text);
  }
  return messages;
}
