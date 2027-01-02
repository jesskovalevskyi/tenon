// Flows M1 UI (auth off, SQLite): nav tab, list states, new flow, editor,
// palette fallback, validation and save/delete.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-flows-ui-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, pathname, { headers = {}, form, json } = {}) {
  const h = { ...headers };
  let body;
  if (form !== undefined) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  } else if (json !== undefined) {
    h['content-type'] = 'application/json';
    body = JSON.stringify(json);
  }
  const res = await fetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, location: res.headers.get('location') };
}

const ws = store.forWorkspace('ws_default');
await ws.createGoal({
  id: 'goal_alpha',
  title: 'Keep Slava informed',
  outcome: 'Weekly brief',
  status_note: null,
  next_steps: null,
  state: 'active',
  owner_agent: 'jess',
  target_date: null,
  actor: 'seed',
  now: '2026-12-01T09:00:00.000Z',
});
await ws.createTask({
  id: 'tsk_seed_jess',
  fields: {
    title: 'Send brief', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: 'goal_alpha', owner_agent: 'jess', next_check_at: null, condition: null,
    timeout_at: null, needs_by: null, links: '[]', last_checked_at: null, created_by: 'seed',
  },
  actor: 'seed',
  now: '2026-12-01T09:00:00.000Z',
});
await ws.createTask({
  id: 'tsk_seed_researcher',
  fields: {
    title: 'Research news', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: 'goal_alpha', owner_agent: 'researcher', next_check_at: null, condition: null,
    timeout_at: null, needs_by: null, links: '[]', last_checked_at: null, created_by: 'seed',
  },
  actor: 'seed',
  now: '2026-12-01T09:00:00.000Z',
});

let flowId = null;

test('flows page has its own Flows + Runs nav and tasks nav has no Flows tab', async () => {
  const page = await req('GET', '/flows');
  assert.equal(page.status, 200, page.text);
  const navStart = page.text.indexOf('<nav class="site-tabs"');
  const nav = page.text.slice(navStart, page.text.indexOf('</nav>', navStart));
  const hrefs = [...nav.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(hrefs.slice(0, 2), ['/flows', '/flows/runs']);
  assert.match(nav, /<a href="\/flows" aria-current="page">Flows<\/a>/);
  assert.match(nav, /<a href="\/flows\/runs">Runs<\/a>/);
  for (const href of hrefs) {
    const target = await req('GET', href);
    assert.equal(target.status, 200, `${href} should not 404`);
  }
  const runs = await req('GET', '/flows/runs');
  assert.equal(runs.status, 200, runs.text);
  assert.match(runs.text, /<h1>Runs<\/h1>/);
  assert.match(runs.text, /<a href="\/flows\/runs" aria-current="page">Runs<\/a>/);
  assert.match(runs.text, /No runs reported yet\./);

  const tasks = await req('GET', '/');
  const taskNavStart = tasks.text.indexOf('<nav class="site-tabs"');
  const taskNav = tasks.text.slice(taskNavStart, tasks.text.indexOf('</nav>', taskNavStart));
  assert.doesNotMatch(taskNav, /href="\/flows"/, 'no Flows tab in the tasks workspace nav');
  assert.deepEqual([...taskNav.matchAll(/href="([^"]+)"/g)].map((m) => m[1]).slice(0, 4), ['/decisions', '/', '/work-log', '/next-work']);
});

test('flows list empty, loading and error states', async () => {
  const empty = await req('GET', '/flows');
  assert.equal(empty.status, 200, empty.text);
  assert.match(empty.text, /<h1>Flows<\/h1>/);
  assert.match(empty.text, /No flows yet\./);
  assert.match(empty.text, /Build one from your crew: drop an agent, write what it should do, connect the steps\./);
  assert.match(empty.text, /Build a flow to have your agents research, write and post on a schedule\./);
  assert.match(empty.text, /href="\/flows\/new"[^>]*>\+ New flow<\/a>/);

  const loading = await req('GET', '/flows?state=loading');
  assert.equal(loading.status, 200);
  assert.match(loading.text, /aria-busy="true"/);
  assert.equal((loading.text.match(/class="flows-skeleton"/g) || []).length, 3);
  assert.doesNotMatch(loading.text, /No flows yet\./);

  const error = await req('GET', '/flows?state=error');
  assert.equal(error.status, 200);
  assert.match(error.text, /Could not load flows\./);
  assert.match(error.text, /Couldn't load flows/);
  assert.match(error.text, /href="\/flows">Retry<\/a>/);
});

test('new flow form validates and creates a flow that opens in the editor', async () => {
  const form = await req('GET', '/flows/new');
  assert.equal(form.status, 200, form.text);
  assert.match(form.text, /<h1>New flow<\/h1>/);
  assert.match(form.text, /name="name"/);
  assert.match(form.text, /name="goal_id"/);
  assert.match(form.text, /name="runner_agent"/);
  assert.match(form.text, /Keep Slava informed/);
  assert.match(form.text, /researcher/);

  const invalid = await req('POST', '/flows/new', {
    headers: { origin: base },
    form: { name: '', goal_id: 'goal_alpha' },
  });
  assert.equal(invalid.status, 400, invalid.text);
  assert.match(invalid.text, /Name is required\./);

  const created = await req('POST', '/flows/new', {
    headers: { origin: base },
    form: { name: 'Weekly news analysis', goal_id: 'goal_alpha', runner_agent: 'jess', description: 'Weekly brief' },
  });
  assert.equal(created.status, 303, created.text);
  assert.match(created.location, /^\/flows\/flw_/);
  flowId = created.location.split('/').pop();

  const list = await req('GET', '/flows');
  assert.equal(list.status, 200, list.text);
  assert.match(list.text, /Weekly news analysis/);
  assert.match(list.text, /0 steps/);
  assert.match(list.text, /runner: jess/);
  assert.match(list.text, /Not registered/);
  assert.match(list.text, /Last run: no runs reported yet/);
  assert.match(list.text, /Next run: —/);
  assert.match(list.text, /Manual/);
});

test('editor renders palette fallback, empty canvas, step panel and save gating', async () => {
  const page = await req('GET', `/flows/${flowId}`);
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /data-flows-editor/);
  // FLOWS-EDGE-01: the shell rule `img, svg, video, canvas { max-width: 100%; height: auto; }`
  // caps the edge SVG, so the flows override must exist and come after it in the page CSS.
  assert.match(page.text, /img, svg, video, canvas \{ max-width: 100%; height: auto; \}/);
  assert.match(page.text, /\.flows-edges \{ position: absolute; left: 0; top: 0; max-width: none; height: auto; pointer-events: none; overflow: visible; \}/);
  assert.ok(page.text.indexOf('.flows-edges { position: absolute; left: 0; top: 0; max-width: none;')
    > page.text.indexOf('img, svg, video, canvas { max-width: 100%; height: auto; }'), 'override must follow the global svg rule');
  assert.match(page.text, /data-state="/);
  assert.match(page.text, /Add your first step/);
  assert.match(page.text, /Drag an agent here to add the first step/);
  assert.match(page.text, /Crew is not connected\. Showing agents from tasks\./);
  assert.match(page.text, /data-agent-handle="researcher"/);
  assert.match(page.text, /data-agent-handle="jess"/);
  assert.match(page.text, /Connection unknown/);
  assert.match(page.text, /Run by/);
  assert.match(page.text, /data-step-agent/);
  assert.match(page.text, /data-step-name/);
  assert.match(page.text, /data-step-prompt/);
  assert.match(page.text, /data-step-timeout/);
  assert.match(page.text, /value="24"/);
  assert.match(page.text, /Delete step/);
  // Canvas editor: the Connect bar is gone; Tidy up + inspector Connections replace it.
  assert.doesNotMatch(page.text, /data-connect-bar|Connect steps|data-remove-edge|data-step-input-from/);
  assert.match(page.text, /data-connections/);
  assert.match(page.text, /Inputs <span data-inputs-count>/);
  assert.match(page.text, /Outputs <span data-outputs-count>/);
  assert.match(page.text, /data-save-flow disabled/);
  assert.match(page.text, /Add at least one step\./);
});

test('editor Save and Delete flow are the same height (44px base button, not small)', async () => {
  const page = await req('GET', `/flows/${flowId}`);
  assert.equal(page.status, 200, page.text);
  const save = page.text.match(/<button[^>]*data-save-flow[^>]*>/);
  const del = page.text.match(/<button[^>]*data-delete-flow[^>]*>/);
  assert.ok(save && del, 'both buttons render');
  const classes = (tag) => (tag[0].match(/class="([^"]*)"/) || ['', ''])[1].split(/\s+/).filter(Boolean);
  const saveClasses = classes(save);
  const delClasses = classes(del);
  assert.ok(saveClasses.includes('flows-btn') && delClasses.includes('flows-btn'), 'both are flows-btn');
  assert.ok(!saveClasses.includes('small'), 'Save is not small');
  assert.ok(!delClasses.includes('small'), 'Delete flow is not small');
  // The base button is 44px; `small` is the 32px variant that made Delete flow shorter.
  assert.match(page.text, /\.flows-btn \{ display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 44px;/);
  assert.match(page.text, /\.flows-btn\.small \{ min-height: 32px;/);
  assert.doesNotMatch(page.text, /class="flows-btn danger small"/);
});

test('save accepts a valid DAG and rejects invalid graphs with reasons', async () => {
  const bad = await req('POST', `/flows/${flowId}/save`, {
    headers: { origin: base },
    json: {
      flow: {
        name: 'Weekly news analysis',
        goal_id: 'goal_alpha',
        runner_agent: 'jess',
        definition_json: {
          steps: [
            { id: 'stp_a', name: 'Research', agent_handle: 'researcher', prompt: 'Find news', timeout_hours: 24 },
            { id: 'stp_b', name: 'Brief', agent_handle: 'jess', prompt: 'Write brief', timeout_hours: 24 },
          ],
          edges: [
            { from_step_id: 'stp_a', to_step_id: 'stp_b' },
            { from_step_id: 'stp_b', to_step_id: 'stp_a' },
          ],
        },
      },
    },
  });
  assert.equal(bad.status, 422, bad.text);
  assert.match(bad.text, /Connections cannot form a loop\./);

  const ok = await req('POST', `/flows/${flowId}/save`, {
    headers: { origin: base },
    json: {
      flow: {
        name: 'Weekly news analysis',
        goal_id: 'goal_alpha',
        runner_agent: 'jess',
        definition_json: {
          steps: [
            { id: 'stp_research', name: 'Research', agent_handle: 'researcher', prompt: 'Find news', timeout_hours: 24 },
            { id: 'stp_brief', name: 'Brief', agent_handle: 'jess', prompt: 'Write brief', timeout_hours: 24 },
          ],
          edges: [{ from_step_id: 'stp_research', to_step_id: 'stp_brief' }],
        },
      },
    },
  });
  assert.equal(ok.status, 200, ok.text);
  const saved = JSON.parse(ok.text);
  assert.equal(saved.ok, true);
  assert.equal(saved.version, 2);
  assert.ok(saved.saved_at);

  const page = await req('GET', `/flows/${flowId}`);
  assert.match(page.text, /data-step-id="stp_research"/);
  assert.match(page.text, /data-step-id="stp_brief"/);
  assert.match(page.text, /Research/);
  assert.match(page.text, /Find news/);
  assert.match(page.text, /Saved /);
  assert.doesNotMatch(page.text, /data-save-flow disabled/);

  const list = await req('GET', '/flows');
  assert.match(list.text, /2 steps · Research → Brief/);
  assert.match(list.text, /runner: jess/);
});

test('flows editor JS asset parses and carries the interaction copy', async () => {
  const res = await req('GET', '/assets/flows-ui.js');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/javascript/);
  assert.doesNotThrow(() => new vm.Script(res.text));
  assert.match(res.text, /This would create a loop\./);
  assert.doesNotMatch(res.text, /already has an input\./, 'fan-in is allowed: no single-input error');
  assert.match(res.text, /A step cannot connect to itself\./);
  assert.match(res.text, /That connection already exists\./);
  // Canvas editor copy: connections, edge chip, layout save failures, Tidy up.
  assert.match(res.text, /Connected /);
  assert.match(res.text, /Connection removed\./);
  assert.match(res.text, /Remove connection from /);
  assert.match(res.text, /No inputs\. This step starts the flow\./);
  assert.match(res.text, /All inputs are passed in this order\./);
  assert.match(res.text, /Add another step to connect\./);
  assert.match(res.text, /Choose a step…/);
  assert.match(res.text, / — loop/);
  assert.match(res.text, / — connected/);
  assert.match(res.text, /Couldn't save layout\./);
  assert.match(res.text, /Layout too large \(max 16 KB\)\./);
  assert.match(res.text, /Reset layout/);
  assert.match(res.text, /Steps rearranged\./);
  assert.match(res.text, /Could not save\. Your changes are still here\./);
  assert.match(res.text, /Unsaved changes/);
  assert.match(res.text, /added\./);
  assert.match(res.text, /Connected /);
  assert.match(res.text, /beforeunload/);
  assert.match(res.text, /You have unsaved changes\. Leave without saving\?/);
  assert.match(res.text, /document\.activeElement !== prompt/);
  assert.match(res.text, /is duplicated\./);
  assert.match(res.text, /timeout must be a positive number\./);
});

test('new flow rejects an unknown goal and an empty runner (FLOWS-03, FLOWS-04)', async () => {
  const bogusGoal = await req('POST', '/flows/new', {
    headers: { origin: base },
    form: { name: 'Bogus goal flow', goal_id: 'goal_nope', runner_agent: 'jess' },
  });
  assert.equal(bogusGoal.status, 400, bogusGoal.text);
  assert.match(bogusGoal.text, /Choose an active goal\./);

  const noRunner = await req('POST', '/flows/new', {
    headers: { origin: base },
    form: { name: 'No runner flow', goal_id: 'goal_alpha' },
  });
  assert.equal(noRunner.status, 400, noRunner.text);
  assert.match(noRunner.text, /Choose a runner agent\./);

  const list = await req('GET', '/flows');
  assert.doesNotMatch(list.text, /Bogus goal flow/);
  assert.doesNotMatch(list.text, /No runner flow/);
});

test('save rejects duplicate step ids and non-positive timeout (FLOWS-05)', async () => {
  const dup = await req('POST', `/flows/${flowId}/save`, {
    headers: { origin: base },
    json: {
      flow: {
        name: 'Weekly news analysis',
        goal_id: 'goal_alpha',
        runner_agent: 'jess',
        definition_json: {
          steps: [
            { id: 'stp_dup', name: 'One', agent_handle: 'researcher', prompt: 'Find news', timeout_hours: 24 },
            { id: 'stp_dup', name: 'Two', agent_handle: 'jess', prompt: 'Write brief', timeout_hours: 24 },
          ],
          edges: [],
        },
      },
    },
  });
  assert.equal(dup.status, 422, dup.text);
  assert.match(dup.text, /Step id \\"stp_dup\\" is duplicated\./);

  const negative = await req('POST', `/flows/${flowId}/save`, {
    headers: { origin: base },
    json: {
      flow: {
        name: 'Weekly news analysis',
        goal_id: 'goal_alpha',
        runner_agent: 'jess',
        definition_json: {
          steps: [
            { id: 'stp_research', name: 'Research', agent_handle: 'researcher', prompt: 'Find news', timeout_hours: -5 },
          ],
          edges: [],
        },
      },
    },
  });
  assert.equal(negative.status, 422, negative.text);
  assert.match(negative.text, /timeout must be a positive number\./);
});

test('list shows the last reported run (FLOWS-02)', async () => {
  await ws.upsertFlowExecution(flowId, 'agent_run_ui_1', {
    flow_version: 2,
    schedule_id: null,
    trigger: 'manual',
    state: 'done',
    started_at: '2026-12-31T00:59:00Z',
    finished_at: '2026-12-31T01:00:00Z',
    reported_at: '2026-12-31T01:00:05Z',
    error: null,
    reported_by: 'jess',
    request_task_id: null,
    steps: [
      { step_id: 'stp_research', state: 'done', started_at: '2026-12-31T00:59:00Z', finished_at: '2026-12-31T00:59:30Z', output: 'Five stories', output_chars: 12, output_truncated: false, error: null, task_id: null },
      { step_id: 'stp_brief', state: 'done', started_at: '2026-12-31T00:59:30Z', finished_at: '2026-12-31T01:00:00Z', output: 'Brief', output_chars: 5, output_truncated: false, error: null, task_id: null },
    ],
  }, { now: '2026-12-31T01:00:06Z' });
  const list = await req('GET', '/flows');
  assert.equal(list.status, 200, list.text);
  assert.match(list.text, /Last run: Dec 31, 2026 01:00 UTC · done/);
});

test('editor exposes connection controls: ports on cards, Connections in the inspector (FLOWS-10)', async () => {
  const page = await req('GET', `/flows/${flowId}`);
  assert.equal(page.status, 200, page.text);
  // No Connect bar and no Input from select: the canvas and the inspector do it.
  assert.doesNotMatch(page.text, /data-connect-bar|data-remove-edge|data-step-input-from|Connect steps/);
  // The card is a div with tabindex + aria-label, never a button wrapping buttons.
  assert.doesNotMatch(page.text, /<button[^>]*class="flows-step-card/);
  // Research is the start (no in port); Brief is not.
  assert.match(page.text, /<div class="flows-step-card is-start"[^>]*data-step-id="stp_research"[^>]*aria-label="Step: Research \(start\)">/);
  assert.match(page.text, /<div class="flows-step-card has-start-set"[^>]*data-step-id="stp_brief"[^>]*aria-label="Step: Brief">/);
  // Real port buttons, out of the tab order, aria-hidden (the inspector is the keyboard path).
  assert.match(page.text, /<button type="button" class="flows-port flows-port-out" data-port="out" data-step-id="stp_research" aria-hidden="true" tabindex="-1">/);
  assert.match(page.text, /<button type="button" class="flows-port flows-port-in" data-port="in" data-step-id="stp_brief" aria-hidden="true" tabindex="-1">/);
  // One edge on each side: count badges exist but are hidden.
  assert.match(page.text, /data-count-in hidden>1</);
  assert.match(page.text, /data-count-out hidden>1</);
  assert.match(page.text, /data-connections/);
  assert.match(page.text, /data-add-input/);
  assert.match(page.text, /data-add-output/);
  assert.match(page.text, /data-tidy-up/);

  const res = await req('GET', '/assets/flows-ui.js');
  assert.equal(res.status, 200);
  assert.match(res.text, /function removeEdge\(fromId, toId\)/);
  assert.match(res.text, /Connection removed\./);
  assert.match(res.text, /data-remove-input/);
  assert.match(res.text, /data-remove-output/);
  assert.match(res.text, /Remove connection from /);
  assert.match(res.text, /selectedEdge\.from_step_id === fromId && selectedEdge\.to_step_id === toId/);
  assert.match(res.text, /function startConnect\(stepId, port, ev\)/);
  assert.match(res.text, /function startCardDrag\(id, ev\)/);
  assert.match(res.text, /flows-edge-ghost/);
  assert.match(res.text, /data-edge-chip/);
  assert.match(res.text, /function tidyUp\(\)/);
});

test('delete flow soft-deletes and returns to the list', async () => {
  const missing = await req('POST', '/flows/flw_nope/delete', {
    headers: { origin: base },
    form: {},
  });
  assert.equal(missing.status, 404, missing.text);
  assert.match(missing.text, /No flow with id/);

  const del = await req('POST', `/flows/${flowId}/delete`, {
    headers: { origin: base },
    form: {},
  });
  assert.equal(del.status, 303, del.text);
  assert.equal(del.location, '/flows');
  const list = await req('GET', '/flows');
  assert.doesNotMatch(list.text, /Weekly news analysis/);
  assert.match(list.text, /No flows yet\./);
});
