#!/usr/bin/env node
// Tenon Flows runner (agent side). PRD v1 §5.1/§5.3, plans/flows/runner-contract.md.
// Tenon never runs or schedules a flow; this script runs one flow, reports the
// execution snapshot to Tenon, and can register the agent-owned schedule.
//
// Usage:
//   node scripts/flows-runner.mjs --flow <flow_id> [--trigger manual|schedule]
//        [--request-task-id tsk_...] [--agent <handle>] [--schedule-id fls_...]
//   node scripts/flows-runner.mjs --flow <flow_id> --register-schedule "<cadence text>"
//        [--next-run-at <iso>] [--timezone <iana>] [--agent <handle>]
//
// Env: TENON_API_URL, TENON_API_KEY, TENON_AGENT (optional self handle).

import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const API_URL = (process.env.TENON_API_URL || '').replace(/\/+$/, '');
const API_KEY = process.env.TENON_API_KEY || '';
const SELF_AGENT = process.env.TENON_AGENT || '';
const MAX_OUTPUT = 20000;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      out[key] = true;
    } else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const flowId = typeof args.flow === 'string' ? args.flow : '';

// The agent call between reports can outlive the server's keepAliveTimeout, so
// a reused keep-alive socket may be closed while the runner is busy and the
// next request fails with EPIPE/ECONNRESET. Every API call asks for a fresh
// connection and retries transient network failures.
const RETRY_DELAYS_MS = [1000, 3000];

function errorCode(err) {
  return err?.code || err?.cause?.code || '';
}

export function describeError(err) {
  if (!err) return 'unknown error';
  const head = err.name && err.message ? `${err.name}: ${err.message}` : String(err.message || err);
  const cause = err.cause;
  if (!cause) return head;
  const parts = [];
  if (cause.code) parts.push(cause.code);
  if (cause.message && cause.message !== err.message) parts.push(cause.message);
  return parts.length ? `${head} (cause: ${parts.join(' ')})` : head;
}

export function isRetryableNetworkError(err) {
  const codes = new Set([
    'EPIPE',
    'ECONNRESET',
    'ECONNABORTED',
    'ETIMEDOUT',
    'ESOCKETTIMEDOUT',
    'UND_ERR_SOCKET',
    'UND_ERR_CLOSED',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
  ]);
  if (codes.has(errorCode(err))) return true;
  const text = `${err?.message || ''} ${err?.cause?.message || ''}`.toLowerCase();
  return /socket hang up|other side closed|econnreset|epipe|etimedout|timed out|timeout/.test(text);
}

export async function fetchWithRetry(fetchImpl, url, init = {}, options = {}) {
  const delays = options.delays || RETRY_DELAYS_MS;
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const attempts = delays.length + 1;
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fetchImpl(url, init);
    } catch (err) {
      lastError = err;
      if (!isRetryableNetworkError(err) || attempt === attempts) throw err;
      const waitMs = delays[attempt - 1];
      console.error(`flows-runner: network error on ${init.method || 'GET'} ${url} (attempt ${attempt}/${attempts}): ${describeError(err)}; retrying in ${waitMs}ms`);
      await sleep(waitMs);
    }
  }
  throw lastError;
}

export async function api(method, pathname, body, options = {}) {
  const baseUrl = options.baseUrl ?? API_URL;
  const apiKey = options.apiKey ?? API_KEY;
  const headers = { authorization: `Bearer ${apiKey}`, connection: 'close' };
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const res = await fetchWithRetry(
    fetchImpl,
    `${baseUrl}${pathname}`,
    { method, headers, body: payload },
    options,
  );
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text };
}

export const SCHEDULE_FORMS_HINT = 'pass a cron expression like "0 9 * * *" or a duration like 24h';

// The openclaw CLI (2026.12.22) has no --schedule flag: automations add takes --cron <expr>
// (5- or 6-field) or --every <duration>. Anything else is rejected before the CLI sees it.
export function parseScheduleSpec(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const fields = raw.split(/\s+/);
  const looksCron = (fields.length === 5 || fields.length === 6)
    && fields.every((f) => /^[0-9*\/,\-?LW#]+$/i.test(f));
  if (looksCron) return { flag: '--cron', value: fields.join(' ') };
  const dur = /^(?:every\s+)?(\d+)\s*(s|m|h|d)$/i.exec(raw);
  if (dur) return { flag: '--every', value: `${dur[1]}${dur[2].toLowerCase()}` };
  return null;
}

export function buildAutomationAddArgs({ flowId, cadenceText, runnerPath }) {
  const spec = parseScheduleSpec(cadenceText);
  if (!spec) {
    return { error: `unsupported schedule "${String(cadenceText ?? '')}": ${SCHEDULE_FORMS_HINT}` };
  }
  return {
    args: [
      'automations', 'add',
      '--name', `flow:${flowId}`,
      spec.flag, spec.value,
      '--command', `node ${runnerPath} --flow ${flowId} --trigger schedule`,
      '--json',
    ],
    spec,
  };
}

// The CLI answers exit 0 with {ok:false, error:{message}} for rejected input, so a non-zero
// status alone is not enough: any cli_error must be reported as a failure.
export function interpretAutomationAdd({ status, stdout, stderr }) {
  const out = String(stdout || '').trim();
  let parsed = null;
  try { parsed = JSON.parse(out); } catch { parsed = null; }
  if (parsed && (parsed.ok === false || parsed.error)) {
    const msg = (parsed.error && (parsed.error.message || parsed.error)) || out;
    return { ok: false, error: String(msg) };
  }
  if (status !== 0) {
    const err = String(stderr || '').trim();
    return { ok: false, error: `automations add exited ${status}${err ? `: ${err}` : (out ? `: ${out}` : '')}` };
  }
  if (!parsed) return { ok: false, error: `automations add returned no JSON${out ? `: ${out.slice(0, 200)}` : ''}` };
  const id = parsed.id || parsed.automation_id || parsed.schedule_id || parsed.automation?.id || parsed.name || null;
  if (!id) return { ok: false, error: `automations add returned no id: ${out.slice(0, 200)}` };
  return { ok: true, id: String(id) };
}

function fail(message) {
  console.error(`flows-runner: ${message}`);
  process.exit(1);
}

function selfAgent(flow) {
  const explicit = typeof args.agent === 'string' ? args.agent : SELF_AGENT;
  if (explicit && explicit !== flow.runner_agent) {
    console.log(`flows-runner: ${explicit} is not the runner (${flow.runner_agent}); exiting 0`);
    process.exit(0);
  }
  return flow.runner_agent;
}

function activeScheduleFor(flow, handle) {
  const rows = Array.isArray(flow.schedules) ? flow.schedules : [];
  return rows.find((s) => s.status === 'active' && s.agent_handle === handle) || null;
}

async function revokeSchedules(flow, handle) {
  const rows = Array.isArray(flow.schedules) ? flow.schedules : [];
  const active = rows.filter((s) => s.status === 'active' && s.agent_handle === handle);
  for (const s of active) {
    await api('DELETE', `/api/flows/${encodeURIComponent(flow.id)}/schedules/${encodeURIComponent(s.id)}`);
  }
  return active.length;
}

function pauseAutomation(scheduleRow) {
  const automationId = typeof args['agent-schedule-id'] === 'string'
    ? args['agent-schedule-id']
    : (scheduleRow ? scheduleRow.agent_schedule_id : null);
  if (!automationId) {
    console.log('flows-runner: desired_schedule is off; no automation id known to pause');
    return;
  }
  const res = spawnSync('openclaw', ['automations', 'pause', automationId], { encoding: 'utf8' });
  if (res.status !== 0) {
    console.log(`flows-runner: desired_schedule is off; pause automation ${automationId} failed: ${(res.stderr || '').trim()}`);
  } else {
    console.log(`flows-runner: desired_schedule is off; paused automation ${automationId}`);
  }
}

function topoSort(definition, { startStepId = null, legacyAllRoots = false } = {}) {
  const steps = Array.isArray(definition?.steps) ? definition.steps : [];
  const edges = Array.isArray(definition?.edges) ? definition.edges : [];
  const byId = new Map(steps.map((s) => [s.id, s]));
  const stepOrder = new Map(steps.map((s, i) => [s.id, i]));
  const incoming = new Map(steps.map((s) => [s.id, []]));
  const outgoing = new Map(steps.map((s) => [s.id, []]));
  for (const e of edges) {
    if (!byId.has(e.from_step_id) || !byId.has(e.to_step_id)) {
      console.error(`flows-runner: edge references an unknown step: ${e.from_step_id} -> ${e.to_step_id}`);
      process.exit(2);
    }
    incoming.get(e.to_step_id).push(e.from_step_id);
    outgoing.get(e.from_step_id).push(e.to_step_id);
  }
  for (const list of incoming.values()) {
    list.sort((a, b) => stepOrder.get(a) - stepOrder.get(b));
  }
  const indeg = new Map(steps.map((s) => [s.id, incoming.get(s.id).length]));
  let queue;
  if (legacyAllRoots || !startStepId) {
    // Legacy flow without a stored start_step_id: today's all-roots start.
    queue = steps.filter((s) => indeg.get(s.id) === 0).map((s) => s.id);
  } else {
    if (!byId.has(startStepId)) {
      console.error(`flows-runner: start_step_id "${startStepId}" is not a step`);
      process.exit(2);
    }
    queue = [startStepId];
  }
  const order = [];
  while (queue.length) {
    const id = queue.shift();
    order.push(id);
    for (const next of outgoing.get(id) || []) {
      indeg.set(next, indeg.get(next) - 1);
      if (indeg.get(next) === 0) queue.push(next);
    }
  }
  if (order.length !== steps.length) {
    console.error('flows-runner: flow graph is not a DAG');
    process.exit(2);
  }
  return { steps: order.map((id) => byId.get(id)), incoming, byId };
}

export function extractReply(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return '';
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed === 'string') return parsed;
    if (parsed && typeof parsed === 'object') {
      // `openclaw agent --json` returns {result: {payloads: [{text}, ...]}}.
      // Join the payload texts so the stored step output is the reply, not the envelope.
      const payloads = [
        ...(Array.isArray(parsed.payloads) ? parsed.payloads : []),
        ...(parsed.result && Array.isArray(parsed.result.payloads) ? parsed.result.payloads : []),
      ];
      const payloadTexts = payloads
        .map((p) => (typeof p === 'string' ? p : (p && typeof p.text === 'string' ? p.text : '')))
        .filter((t) => t.trim().length > 0);
      if (payloadTexts.length) return payloadTexts.join('\n\n');
      for (const key of ['text', 'reply', 'result', 'output', 'message', 'content']) {
        const v = parsed[key];
        if (typeof v === 'string') return v;
        if (v && typeof v === 'object') {
          for (const k2 of ['text', 'content', 'reply']) {
            if (typeof v[k2] === 'string') return v[k2];
          }
        }
      }
    }
  } catch {
    // Not JSON: use stdout as the reply text.
  }
  return text;
}

function runAgent(step, message) {
  const timeoutHours = Number.isFinite(Number(step.timeout_hours)) && Number(step.timeout_hours) > 0
    ? Number(step.timeout_hours)
    : 24;
  const timeoutMs = Math.min(timeoutHours * 3600 * 1000, 2147483647);
  const res = spawnSync(
    'openclaw',
    ['agent', '--agent', step.agent_handle, '-m', message, '--json'],
    { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 50 * 1024 * 1024 },
  );
  if (res.error) {
    return { ok: false, error: res.error.code === 'ETIMEDOUT' ? `timed out after ${timeoutHours}h` : String(res.error.message || res.error) };
  }
  if (res.status !== 0) {
    const stderr = String(res.stderr || '').trim();
    const stdout = String(res.stdout || '').trim();
    return { ok: false, error: `agent ${step.agent_handle} exited ${res.status}${stderr ? `: ${stderr}` : (stdout ? `: ${stdout}` : '')}` };
  }
  return { ok: true, output: extractReply(res.stdout) };
}

function stepSnapshot(step, state, extra = {}) {
  const full = extra.output === undefined ? null : extra.output;
  const output = full !== null && full.length > MAX_OUTPUT ? full.slice(0, MAX_OUTPUT) : full;
  return {
    step_id: step.id,
    state,
    started_at: extra.started_at ?? null,
    finished_at: extra.finished_at ?? null,
    output,
    output_chars: full === null ? 0 : full.length,
    error: extra.error ?? null,
    task_id: extra.task_id ?? null,
    delivered_at: extra.delivered_at ?? null,
    delivery_ref: extra.delivery_ref ?? null,
  };
}

// User node delivery: the runner delivers the concatenated input text through its own
// channel (openclaw message send). Channel/target come from --deliver-channel/--deliver-target
// or FLOWS_DELIVER_CHANNEL/FLOWS_DELIVER_TARGET when the host needs them explicitly.
function deliverToUser(text) {
  const channel = typeof args['deliver-channel'] === 'string'
    ? args['deliver-channel']
    : (process.env.FLOWS_DELIVER_CHANNEL || '');
  const target = typeof args['deliver-target'] === 'string'
    ? args['deliver-target']
    : (process.env.FLOWS_DELIVER_TARGET || '');
  const cliArgs = ['message', 'send', '--message', text, '--json'];
  if (channel) cliArgs.push('--channel', channel);
  if (target) cliArgs.push('--target', target);
  const res = spawnSync('openclaw', cliArgs, {
    encoding: 'utf8',
    maxBuffer: 50 * 1024 * 1024,
  });
  if (res.error) {
    return { ok: false, error: `delivery failed: ${String(res.error.message || res.error)}` };
  }
  if (res.status !== 0) {
    const stderr = String(res.stderr || '').trim();
    const stdout = String(res.stdout || '').trim();
    return {
      ok: false,
      error: `delivery failed: openclaw message send exited ${res.status}${stderr ? `: ${stderr}` : (stdout ? `: ${stdout}` : '')}`,
    };
  }
  let deliveryRef = null;
  try {
    const parsed = JSON.parse(String(res.stdout || '').trim());
    deliveryRef = parsed.id || parsed.message_id || parsed.messageId
      || parsed.result?.id || parsed.result?.message_id || null;
  } catch {
    const textOut = String(res.stdout || '').trim();
    deliveryRef = textOut || null;
  }
  return { ok: true, delivery_ref: deliveryRef === null ? null : String(deliveryRef) };
}

let lastReportedMs = 0;
function nextReportedAt() {
  const now = Date.now();
  lastReportedMs = Math.max(now, lastReportedMs + 1);
  return new Date(lastReportedMs).toISOString();
}

async function putReport(flow, executionId, snapshot) {
  let res;
  try {
    res = await api('PUT', `/api/flows/${encodeURIComponent(flow.id)}/executions/${encodeURIComponent(executionId)}`, {
      ...snapshot,
      reported_at: nextReportedAt(),
    });
  } catch (err) {
    console.error(`flows-runner: report failed for execution ${executionId}: ${describeError(err)}`);
    process.exit(1);
  }
  if (res.status === 422) {
    console.error(`flows-runner: report rejected for execution ${executionId} (422): ${res.text}`);
    process.exit(1);
  }
  if (res.status !== 200) {
    console.error(`flows-runner: report failed for execution ${executionId} (${res.status}): ${res.text}`);
    process.exit(1);
  }
  if (res.json && res.json.applied === false) {
    console.error(`flows-runner: report not applied for execution ${executionId} (applied:false, older reported_at); not resending`);
    process.exit(1);
  }
  return res.json;
}

async function main() {
  if (!flowId) {
    console.error('flows-runner: --flow <flow_id> is required');
    process.exit(2);
  }
  if (!API_URL) {
    console.error('flows-runner: TENON_API_URL is required');
    process.exit(2);
  }

  // --- Schedule registration -------------------------------------------------

  if (args['register-schedule']) {
    const cadenceText = typeof args['register-schedule'] === 'string' ? args['register-schedule'] : '';
    if (!cadenceText) fail('--register-schedule requires a cadence text');
    const flowRes = await api('GET', `/api/flows/${encodeURIComponent(flowId)}`);
    if (flowRes.status === 404) {
      console.log('flows-runner: flow not found (archived or deleted); nothing to register');
      process.exit(0);
    }
    if (flowRes.status !== 200 || !flowRes.json?.flow) fail(`GET flow failed (${flowRes.status}): ${flowRes.text}`);
    const flow = flowRes.json.flow;
    if (flow.archived_at) {
      console.log('flows-runner: flow is archived; nothing to register');
      process.exit(0);
    }
    const handle = selfAgent(flow);
    const timezone = (typeof args.timezone === 'string' && args.timezone)
      || flow.desired_schedule?.timezone
      || 'UTC';
    const runnerPath = process.argv[1];
    const built = buildAutomationAddArgs({ flowId: flow.id, cadenceText, runnerPath });
    if (built.error) fail(built.error);
    const addRes = spawnSync('openclaw', built.args, { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
    if (addRes.error) fail(`could not create the agent-side automation: ${addRes.error.message}`);
    const added = interpretAutomationAdd(addRes);
    if (!added.ok) fail(`could not create the agent-side automation: ${added.error}`);
    const automationId = added.id;

    const body = {
      agent_handle: handle,
      agent_schedule_id: String(automationId),
      cadence_text: cadenceText,
      timezone,
      next_run_at: typeof args['next-run-at'] === 'string' ? args['next-run-at'] : null,
    };
    const reg = await api('POST', `/api/flows/${encodeURIComponent(flow.id)}/schedules`, body);
    if (reg.status !== 200 && reg.status !== 201) {
      fail(`schedule registration failed (${reg.status}): ${reg.text}`);
    }
    console.log(JSON.stringify({ registered: true, schedule: reg.json.schedule, superseded: reg.json.superseded || [] }));
    process.exit(0);
  }

  // --- Run one flow ----------------------------------------------------------

  const flowRes = await api('GET', `/api/flows/${encodeURIComponent(flowId)}`);
  if (flowRes.status === 404) {
    const scheduleRowId = typeof args['schedule-id'] === 'string'
      ? args['schedule-id']
      : (process.env.FLOWS_SCHEDULE_ROW_ID || '');
    if (scheduleRowId) {
      await api('DELETE', `/api/flows/${encodeURIComponent(flowId)}/schedules/${encodeURIComponent(scheduleRowId)}`);
    }
    console.log('flows-runner: flow not found (archived or deleted); stopping');
    process.exit(0);
  }
  if (flowRes.status !== 200 || !flowRes.json?.flow) fail(`GET flow failed (${flowRes.status}): ${flowRes.text}`);
  const flow = flowRes.json.flow;
  const handle = selfAgent(flow);
  const trigger = typeof args.trigger === 'string' && args.trigger ? args.trigger : 'manual';
  if (!['manual', 'schedule', 'agent'].includes(trigger)) fail(`invalid --trigger: ${trigger}`);

  if (flow.archived_at) {
    const count = await revokeSchedules(flow, handle);
    console.log(`flows-runner: flow is archived; revoked ${count} schedule registration(s); stopping`);
    process.exit(0);
  }

  if (trigger === 'schedule' && flow.desired_schedule && flow.desired_schedule.enabled === false) {
    pauseAutomation(activeScheduleFor(flow, handle));
    process.exit(0);
  }

  const definition = flow.definition || { steps: [], edges: [] };
  const legacyAllRoots = flow.start_defaulted === true || !definition.start_step_id;
  const { steps, incoming, byId } = topoSort(definition, {
    startStepId: definition.start_step_id || null,
    legacyAllRoots,
  });
  if (!steps.length) fail('flow has no steps');

  // No concurrent runs of the same flow: report skipped if one is already running.
  const recent = await api('GET', `/api/flows/${encodeURIComponent(flow.id)}/executions?limit=10`);
  if (recent.status === 200 && Array.isArray(recent.json?.executions)) {
    const active = recent.json.executions.find((e) => e.state === 'running');
    if (active) {
      const now = new Date().toISOString();
      const skippedId = `flw_${flow.id}_${Date.now()}`;
      const skippedSnapshot = {
        agent_handle: handle,
        schedule_id: null,
        trigger,
        flow_version: flow.version,
        state: 'skipped',
        started_at: now,
        finished_at: now,
        error: null,
        steps: steps.map((s) => stepSnapshot(s, 'skipped', { finished_at: now })),
        request_task_id: trigger === 'manual' && typeof args['request-task-id'] === 'string' ? args['request-task-id'] : null,
      };
      await putReport(flow, skippedId, skippedSnapshot);
      console.log(`flows-runner: run ${active.id} is already running; reported skipped`);
      process.exit(0);
    }
  }

  const startedMs = Date.now();
  const executionId = `flw_${flow.id}_${startedMs}`;
  const startedAt = new Date(startedMs).toISOString();
  const requestTaskId = trigger === 'manual' && typeof args['request-task-id'] === 'string'
    ? args['request-task-id']
    : null;
  const activeSchedule = activeScheduleFor(flow, handle);
  const scheduleId = trigger === 'schedule' && activeSchedule ? activeSchedule.id : null;

  const stepState = new Map(steps.map((s) => [s.id, {
    state: 'pending', started_at: null, finished_at: null, output: null, error: null,
    delivered_at: null, delivery_ref: null,
  }]));

  function snapshot(state, extra = {}) {
    return {
      agent_handle: handle,
      schedule_id: scheduleId,
      trigger,
      flow_version: flow.version,
      state,
      started_at: startedAt,
      finished_at: extra.finished_at ?? null,
      error: extra.error ?? null,
      steps: steps.map((s) => stepSnapshot(s, stepState.get(s.id).state, stepState.get(s.id))),
      request_task_id: requestTaskId,
    };
  }

  await putReport(flow, executionId, snapshot('running'));

  const outputs = new Map();
  let failureError = null;
  let failureStepId = null;
  for (const step of steps) {
    const inputIds = incoming.get(step.id) || [];
    const blocked = inputIds.some((sourceId) => {
      const state = stepState.get(sourceId);
      return state && (state.state === 'failed' || state.state === 'skipped');
    });
    if (blocked) {
      const finished = new Date().toISOString();
      stepState.set(step.id, {
        state: 'skipped', started_at: null, finished_at: finished, output: null, error: 'input_failed',
      });
      await putReport(flow, executionId, snapshot('running'));
      continue;
    }
    if (step.kind === 'user') {
      const stepStarted = new Date().toISOString();
      const text = inputIds.map((sourceId) => outputs.get(sourceId) ?? '').join('\n\n');
      stepState.set(step.id, {
        state: 'running', started_at: stepStarted, finished_at: null, output: null, error: null,
        delivered_at: null, delivery_ref: null,
      });
      await putReport(flow, executionId, snapshot('running'));
      const delivery = deliverToUser(text);
      const finished = new Date().toISOString();
      if (!delivery.ok) {
        stepState.set(step.id, {
          state: 'failed', started_at: stepStarted, finished_at: finished, output: null,
          error: delivery.error, delivered_at: null, delivery_ref: null,
        });
        if (failureError === null) {
          failureError = delivery.error;
          failureStepId = step.id;
        }
        await putReport(flow, executionId, snapshot('running'));
        continue;
      }
      outputs.set(step.id, text);
      stepState.set(step.id, {
        state: 'done', started_at: stepStarted, finished_at: finished, output: text,
        error: null, delivered_at: finished, delivery_ref: delivery.delivery_ref ?? null,
      });
      await putReport(flow, executionId, snapshot('running'));
      continue;
    }
    const stepStarted = new Date().toISOString();
    let message = step.prompt || '';
    for (const sourceId of inputIds) {
      const source = byId.get(sourceId);
      const sourceOutput = outputs.get(sourceId) ?? '';
      message += `\n\nInput from ${source?.name || source?.id || sourceId} (${sourceId}):\n${sourceOutput}`;
    }
    stepState.set(step.id, { state: 'running', started_at: stepStarted, finished_at: null, output: null, error: null });
    await putReport(flow, executionId, snapshot('running'));

    const result = runAgent(step, message);
    const finished = new Date().toISOString();
    if (!result.ok) {
      stepState.set(step.id, { state: 'failed', started_at: stepStarted, finished_at: finished, output: null, error: result.error });
      if (failureError === null) {
        failureError = result.error;
        failureStepId = step.id;
      }
      // Independent branches may still finish; dependents are skipped below
      // with error input_failed (AND-join), and the run ends failed.
      await putReport(flow, executionId, snapshot('running'));
      continue;
    }
    outputs.set(step.id, result.output ?? '');
    stepState.set(step.id, { state: 'done', started_at: stepStarted, finished_at: finished, output: result.output ?? '', error: null });
    await putReport(flow, executionId, snapshot('running'));
  }

  const finishedAt = new Date().toISOString();
  if (failureError !== null) {
    await putReport(flow, executionId, snapshot('failed', { finished_at: finishedAt, error: failureError }));
    console.log(JSON.stringify({
      execution_id: executionId, state: 'failed', failed_step: failureStepId, error: failureError,
    }));
    process.exit(1);
  }
  await putReport(flow, executionId, snapshot('done', { finished_at: finishedAt }));
  console.log(JSON.stringify({ execution_id: executionId, state: 'done', steps: steps.length }));
  process.exit(0);
  }

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  main().catch((err) => {
    console.error(`flows-runner: ${describeError(err)}`);
    process.exit(1);
  });
}
