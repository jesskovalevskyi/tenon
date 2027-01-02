// Flows canvas editor (tsk_35e7817df948, Mira's designer/plans/flows-canvas-editor.md):
// ports, drag-move with persisted layout, drag-connect with valid/invalid feedback,
// edge slots + in-place chip, inspector Connections, Tidy up, list view Inputs/Outputs,
// read-only state, and the layout PATCH path against Bob's backend (feat/flows-layout).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-flows-canvas-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';

const { server, store } = await import('../server.mjs');
const { renderFlowEditorBody, FLOWS_CSS, FLOWS_UI_JS } = await import('../lib/flows-ui.mjs');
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

const created = await req('POST', '/flows/new', {
  headers: { origin: base },
  form: { name: 'Canvas flow', goal_id: 'goal_alpha', runner_agent: 'jess' },
});
assert.equal(created.status, 303, created.text);
const flowId = created.location.split('/').pop();

// Four steps, one root (Research), fan-in into Brief (two inputs), then Brief -> Send.
const def = {
  steps: [
    { id: 'stp_research', name: 'Research', agent_handle: 'researcher', prompt: 'Find news', timeout_hours: 24 },
    { id: 'stp_digest', name: 'Digest', agent_handle: 'jess', prompt: 'Summarize', timeout_hours: 24 },
    { id: 'stp_brief', name: 'Brief', agent_handle: 'jess', prompt: 'Write brief', timeout_hours: 24 },
    { id: 'stp_send', name: 'Send', agent_handle: 'jess', prompt: 'Send it', timeout_hours: 24 },
  ],
  edges: [
    { from_step_id: 'stp_research', to_step_id: 'stp_digest' },
    { from_step_id: 'stp_research', to_step_id: 'stp_brief' },
    { from_step_id: 'stp_digest', to_step_id: 'stp_brief' },
    { from_step_id: 'stp_brief', to_step_id: 'stp_send' },
  ],
};
const saved = await req('POST', `/flows/${flowId}/save`, {
  headers: { origin: base },
  json: { flow: { name: 'Canvas flow', goal_id: 'goal_alpha', runner_agent: 'jess', definition_json: def } },
});
assert.equal(saved.status, 200, saved.text);

test('cards are divs with real port buttons, no button inside a button, counts over one edge', async () => {
  const page = await req('GET', `/flows/${flowId}`);
  assert.equal(page.status, 200, page.text);
  assert.doesNotMatch(page.text, /<button[^>]*class="flows-step-card/, 'card is not a button');
  assert.doesNotMatch(page.text, /role="button"/, 'no button role on the card');
  // Research is the start: aria-label ends (start), START pill, entry marker, no in port.
  assert.match(page.text, /<div class="flows-step-card is-start"[^>]*data-step-id="stp_research"[^>]*data-start="1"[^>]*aria-label="Step: Research \(start\)">/);
  assert.match(page.text, /<span class="flows-start-pill">START<\/span><span class="flows-start-entry" aria-hidden="true"><\/span>/);
  assert.match(page.text, /<div class="flows-step-card has-start-set"[^>]*data-step-id="stp_brief"[^>]*aria-label="Step: Brief">/);
  // Ports are buttons, aria-hidden and out of the tab order (keyboard path is the inspector).
  for (const [port, step] of [['out', 'stp_research'], ['in', 'stp_digest'], ['out', 'stp_digest'], ['in', 'stp_brief'], ['out', 'stp_brief']]) {
    assert.match(page.text, new RegExp(`<button type="button" class="flows-port flows-port-${port}" data-port="${port}" data-step-id="${step}" aria-hidden="true" tabindex="-1">`));
  }
  assert.doesNotMatch(page.text, /class="flows-port flows-port-in" data-port="in" data-step-id="stp_research"/, 'start card has no in port');
  // Brief has two inputs -> in count badge visible with 2; Research has two outs -> 2; Digest out hidden 1.
  assert.match(page.text, /data-count-in>2</);
  assert.match(page.text, /data-count-out>2</);
  assert.match(page.text, /data-count-out hidden>1</);
  // Non-start agent cards carry the Set as start flag; the start card does not.
  assert.match(page.text, /<button type="button" class="flows-start-set" data-set-start="stp_brief" aria-label="Set Brief as start" title="Set as start">/);
  assert.doesNotMatch(page.text, /data-set-start="stp_research"/);
  // No Connect bar, no Input from select.
  assert.doesNotMatch(page.text, /data-connect-bar|data-step-input-from|Connect steps|Remove connection/);
  assert.match(page.text, /data-tidy-up/);
  // CSS: 40x40 port hit areas, 12px dot, slot/chip tokens, no 100%-wide edge SVG.
  assert.match(FLOWS_CSS, /\.flows-port \{ position: absolute; width: 40px; height: 40px;/);
  assert.match(FLOWS_CSS, /\.flows-port::after \{ content: ""; width: 12px; height: 12px;/);
  assert.match(FLOWS_CSS, /\.flows-port-in \{ left: -20px; top: 36px; \}/);
  assert.match(FLOWS_CSS, /\.flows-port-out \{ right: -20px; top: 36px; \}/);
  assert.match(FLOWS_CSS, /\.flows-edge-hit \{ fill: none; stroke: transparent; stroke-width: 18;/);
  assert.match(FLOWS_CSS, /\.flows-edge-chip \{ position: absolute; transform: translate\(-50%, -50%\);/);
  assert.match(FLOWS_CSS, /\.flows-step-card\.dragging \{/);
  assert.match(FLOWS_CSS, /\.flows-step-card\.drop-ok \{ box-shadow: 0 0 0 2px #F5A524; \}/);
  assert.match(FLOWS_CSS, /\.flows-step-card\.drop-no \{ opacity: \.55; cursor: not-allowed; \}/);
  assert.match(FLOWS_CSS, /\.flows-layout-error \{/);
  // FLOWS-CANVAS-01: the reason chip must not intercept elementFromPoint during a drag.
  assert.match(FLOWS_CSS, /\.flows-connect-error \{ position: absolute; left: 12px; top: 12px; z-index: 7;[^}]*pointer-events: none; \}/);
  assert.doesNotMatch(FLOWS_CSS, /\.flows-handle/);
  assert.doesNotMatch(FLOWS_CSS, /\.flows-connect-bar/);
  // Read-only: no ports rendered.
  const ro = renderFlowEditorBody({ ctx: { base: '' }, flow: { id: 'flw_ro', name: 'RO', goal_id: 'g', runner_agent: 'jess', definition_json: def }, agents: [], readOnly: true });
  assert.match(ro, /data-read-only="1"/);
  assert.doesNotMatch(ro, /class="flows-port flows-port-/);
});

test('saved layout positions are rendered on load; steps without an entry fall back to the depth layout', async () => {
  // Bob's layout field (plan §8): layout-only PATCH keeps version/updated_at.
  const before = await ws.getFlowRow(flowId);
  await ws.patchFlow(flowId, { layout: { stp_research: { x: 400, y: 208 }, stp_brief: { x: 1008, y: 96 } }, now: new Date().toISOString() });
  const after = await ws.getFlowRow(flowId);
  assert.equal(after.version, before.version, 'layout-only patch does not bump version');
  assert.equal(after.updated_at, before.updated_at, 'layout-only patch does not bump updated_at');

  const page = await req('GET', `/flows/${flowId}`);
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /data-step-id="stp_research"[^>]*style="left:400px;top:208px"/);
  assert.match(page.text, /data-step-id="stp_brief"[^>]*style="left:1008px;top:96px"/);
  // Digest has no layout entry: depth layout (col 1, row 0 -> x=324, y=64).
  assert.match(page.text, /data-step-id="stp_digest"[^>]*style="left:324px;top:64px"/);
  // Send has no layout entry: depth 3 -> x=924, y=64.
  assert.match(page.text, /data-step-id="stp_send"[^>]*style="left:924px;top:64px"/);
  // The state JSON carries the layout and the PATCH URL for the client.
  assert.match(page.text, /&quot;layoutUrl&quot;:&quot;\/flows\/flw_[^&]+\/layout&quot;/);
  assert.match(page.text, /&quot;layout&quot;:\{&quot;stp_research&quot;:\{&quot;x&quot;:400,&quot;y&quot;:208\}/);
});

test('inspector Connections replaces Input from: lists in runner order, add selects with disabled reasons', async () => {
  const page = await req('GET', `/flows/${flowId}`);
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<section class="flows-connections" data-connections aria-label="Connections" tabindex="-1">/);
  assert.match(page.text, /<h3>Connections<\/h3>/);
  assert.match(page.text, /Inputs <span data-inputs-count>\(0\)<\/span>/);
  assert.match(page.text, /Outputs <span data-outputs-count>\(0\)<\/span>/);
  assert.match(page.text, /data-inputs-help>No inputs\. This step starts the flow\.<\/p>/);
  assert.match(page.text, /data-inputs-list/);
  assert.match(page.text, /data-outputs-list/);
  assert.match(page.text, /<label class="sr-only" for="step-add-input">Add input<\/label>/);
  assert.match(page.text, /<label class="sr-only" for="step-add-output">Add output<\/label>/);
  assert.match(page.text, /their outputs are added below your prompt as context, in the order listed under Connections\./);
});

test('list view shows read-only Inputs and Outputs columns; Inputs cell opens the inspector', async () => {
  const page = await req('GET', `/flows/${flowId}`);
  assert.match(page.text, /<thead><tr><th>Step<\/th><th>Agent<\/th><th>Prompt<\/th><th>Inputs<\/th><th>Outputs<\/th><\/tr><\/thead>/);
  assert.match(page.text, /data-list-connections="stp_brief"[^>]*>Research, Digest<\/button>/);
  assert.match(page.text, /data-list-connections="stp_research"[^>]*>—<\/button>/);
  assert.match(page.text, /data-list-connections="stp_send"[^>]*>Brief<\/button>/);
  assert.doesNotMatch(page.text, /data-list-field="input_from"/);
  // Outputs column: Brief's output is Send.
  assert.match(page.text, /<td>Send<\/td>/);
});

test('editor JS carries the canvas interactions: drag-move, drag-connect, slots, chip, layout save, tidy', async () => {
  const res = await req('GET', '/assets/flows-ui.js');
  assert.equal(res.status, 200);
  assert.doesNotThrow(() => new vm.Script(res.text));
  // Drag-move: threshold, snap, clamp, escape restore, layout save on release.
  assert.match(res.text, /function startCardDrag\(id, ev\)/);
  assert.match(res.text, /Math\.abs\(dx\) < 4 && Math\.abs\(dy\) < 4/);
  assert.match(res.text, /Math\.round\(\(origX \+ dx\) \/ SNAP\) \* SNAP/);
  assert.match(res.text, /Math\.max\(CLAMP, Math\.round/);
  assert.match(res.text, /card\.classList\.add\('dragging'\)/);
  assert.match(res.text, /positions\[id\] = \{ x: origX, y: origY \}/);
  assert.match(res.text, /saveLayout\(true\)/);
  // Drag-connect from either port with valid/invalid targets and a ghost path.
  assert.match(res.text, /function startConnect\(stepId, port, ev\)/);
  assert.match(res.text, /var x1 = port === 'in' \? startPos\.x : startPos\.x \+ CARD_W;/);
  assert.match(res.text, /flows-edge-ghost/);
  assert.match(res.text, /stroke-dasharray|flows-edge-ghost/);
  assert.match(res.text, /classList\.add\('drop-ok'\)/);
  assert.match(res.text, /classList\.add\('drop-no'\)/);
  assert.match(res.text, /A step cannot connect to itself\./);
  assert.match(res.text, /classList\.add\('valid'\)/);
  assert.match(res.text, /classList\.add\('invalid'\)/);
  assert.match(res.text, /ev\.key !== 'Escape'/);
  // Fan-in allowed: canConnect has self, duplicate and loop only.
  assert.match(res.text, /function canConnect\(fromId, toId\)/);
  assert.doesNotMatch(res.text, /already has an input/);
  // Slots: pitch min(10, 32/(N-1)), anchors at CARD_CY, dx clamp 48..180.
  assert.match(res.text, /var pitch = Math\.min\(10, 32 \/ Math\.max\(1, total - 1\)\);/);
  assert.match(res.text, /var dx = Math\.min\(180, Math\.max\(48, Math\.abs\(a\.x2 - a\.x1\) \/ 2\)\);/);
  assert.match(res.text, /CARD_CY = 56/);
  // Edge chip at the bezier midpoint with a real Remove button + aria-label.
  assert.match(res.text, /function renderEdgeChip\(\)/);
  assert.match(res.text, /Math\.round\(\(anchors\.x1 \+ anchors\.x2\) \/ 2\)/);
  assert.match(res.text, /Remove connection from ' \+ labelOf\(a\) \+ ' to ' \+ labelOf\(b\)/);
  // Layout save: layout-only POST to /flows/:id/layout (session+CSRF UI route that calls
  // handlePatchFlow({layout})), 400/413 copy, reset/retry, debounce 400.
  assert.match(res.text, /method: 'POST'/);
  assert.match(res.text, /body: JSON\.stringify\(\{ _csrf: csrf, layout: layoutPayload\(\) \}\)/);
  assert.match(res.text, /'x-csrf-token': csrf/);
  assert.match(res.text, /setTimeout\(run, 400\)/);
  assert.match(res.text, /res\.status === 413 && data && data\.code === 'layout_too_large'/);
  assert.match(res.text, /Layout too large \(max 16 KB\)\./);
  assert.match(res.text, /Couldn't save layout\./);
  assert.match(res.text, /btn\.textContent = kind === 'too_large' \? 'Reset layout' : 'Retry';/);
  assert.match(res.text, /function tidyUp\(\)/);
  // Inspector Connections: remove buttons, disabled invalid options, add handlers.
  assert.match(res.text, /Remove input from /);
  assert.match(res.text, /Remove output to /);
  assert.match(res.text, /connectSuffix/);
  assert.match(res.text, / — loop/);
  assert.match(res.text, / — connected/);
  assert.match(res.text, /\(err \? ' disabled' : ''\) \+ '>' \+ escHtml\(labelOf\(s\) \+ connectSuffix\(err\)\)/);
  assert.match(res.text, /addConnection\(addInputSel\.value, selectedStepId\)/);
  assert.match(res.text, /addConnection\(selectedStepId, addOutputSel\.value\)/);
  // List view Inputs cell opens the inspector at Connections.
  assert.match(res.text, /data-list-connections/);
  assert.match(res.text, /conns\.focus\(\)/);
  // Keyboard: M + arrows clamp to CLAMP, debounced layout save, move announce.
  assert.match(res.text, /Math\.max\(CLAMP, p\.x - stepSize\)/);
  assert.match(res.text, /announce\(labelOf\(stepById\(sid\)\) \+ ' moved\.'\)/);
  // Resize observer keeps the canvas sized without moving cards.
  assert.match(res.text, /new ResizeObserver\(function \(\) \{ sizeCanvas\(\); \}\)/);
  // Tidy dialog copy lives in the page markup, not JS.
  const page = await req('GET', `/flows/${flowId}`);
  assert.match(page.text, /<h2 id="flows-tidy-title">Rearrange all steps\?<\/h2>\s*<p>This replaces the positions you set\.<\/p>/);
  assert.match(page.text, /data-tidy-confirm>Rearrange<\/button>/);
  assert.match(page.text, /data-tidy-cancel>Cancel<\/button>/);
});

test('POST /flows/:id/layout saves layout only: no version bump, 400 layout_invalid, unknown ids dropped', async () => {
  const row0 = await ws.getFlowRow(flowId);
  const ok = await req('POST', `/flows/${flowId}/layout`, {
    headers: { origin: base },
    json: { layout: { stp_research: { x: 112, y: 96 }, stp_brief: { x: 720, y: 160 } } },
  });
  assert.equal(ok.status, 200, ok.text);
  const body = JSON.parse(ok.text);
  assert.equal(body.ok, true);
  assert.deepEqual(body.layout, { stp_research: { x: 112, y: 96 }, stp_brief: { x: 720, y: 160 } });
  const row1 = await ws.getFlowRow(flowId);
  assert.equal(row1.version, row0.version, 'layout save does not bump version');
  assert.equal(row1.updated_at, row0.updated_at, 'layout save does not bump updated_at');

  // Invalid shape -> 400 layout_invalid (Bob's code).
  const bad = await req('POST', `/flows/${flowId}/layout`, {
    headers: { origin: base },
    json: { layout: [1, 2, 3] },
  });
  assert.equal(bad.status, 400, bad.text);
  assert.equal(JSON.parse(bad.text).code, 'layout_invalid');

  // Unknown step ids are dropped by the backend (not 413 here: the size check runs
  // after pruning to existing steps, so 16384 bytes needs hundreds of real steps).
  const unknown = await req('POST', `/flows/${flowId}/layout`, {
    headers: { origin: base },
    json: { layout: { stp_nope: { x: 1, y: 2 }, stp_research: { x: 112, y: 96 } } },
  });
  assert.equal(unknown.status, 200, unknown.text);
  assert.deepEqual(JSON.parse(unknown.text).layout, { stp_research: { x: 112, y: 96 } });

  // The page renders the saved layout; the replaced-away entry falls back to depth.
  const page = await req('GET', `/flows/${flowId}`);
  assert.match(page.text, /data-step-id="stp_research"[^>]*style="left:112px;top:96px"/);
  // Brief depth is 2 (research -> digest -> brief) -> x = 24 + 2*300 = 624.
  assert.match(page.text, /data-step-id="stp_brief"[^>]*style="left:624px;top:64px"/);
});

test('editor JS markup state: layout url and depth fallback positions are emitted', async () => {
  const page = await req('GET', `/flows/${flowId}`);
  assert.match(page.text, /data-state="/);
  assert.match(page.text, /&quot;saveUrl&quot;:&quot;\/flows\/flw_[^&]+\/save&quot;/);
  assert.match(page.text, /&quot;layoutUrl&quot;:&quot;\/flows\/flw_[^&]+\/layout&quot;/);
});
