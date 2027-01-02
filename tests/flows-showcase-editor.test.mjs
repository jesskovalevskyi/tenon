// Flows showcase editor (tsk_1d4aa79e4222): start node marker + Set as start,
// User node, validation copy, public toggle. Spec pm/initiatives/tenon/2027-01-01-flows-showcase-spec.md,
// design designer/plans/2027-01-02-flows-showcase-design.md.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-flows-showcase-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';

const { server, store } = await import('../server.mjs');
const { FLOWS_CSS, FLOWS_UI_JS, validateFlow, normalizeDefinition } = await import('../lib/flows-ui.mjs');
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
  id: 'tsk_seed_researcher',
  fields: {
    title: 'Research news', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: 'goal_alpha', owner_agent: 'researcher', next_check_at: null, condition: null,
    timeout_at: null, needs_by: null, links: '[]', last_checked_at: null, created_by: 'seed',
  },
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
  form: { name: 'Showcase flow', goal_id: 'goal_alpha', runner_agent: 'jess' },
});
assert.equal(created.status, 303, created.text);
const flowId = created.location.split('/').pop();

// Research (start) -> Brief -> User (terminal delivery).
const showcaseDef = {
  steps: [
    { id: 'stp_research', kind: 'agent', name: 'Research', agent_handle: 'researcher', prompt: 'Find news', timeout_hours: 24 },
    { id: 'stp_brief', kind: 'agent', name: 'Brief', agent_handle: 'jess', prompt: 'Write brief', timeout_hours: 24 },
    { id: 'stp_user', kind: 'user', name: 'User' },
  ],
  edges: [
    { from_step_id: 'stp_research', to_step_id: 'stp_brief' },
    { from_step_id: 'stp_brief', to_step_id: 'stp_user' },
  ],
  start_step_id: 'stp_research',
};

async function saveDef(def, name = 'Showcase flow') {
  return req('POST', `/flows/${flowId}/save`, {
    headers: { origin: base },
    json: { flow: { name, goal_id: 'goal_alpha', runner_agent: 'jess', definition_json: def } },
  });
}

test('normalizeDefinition keeps kind and start_step_id; User step has no agent fields', () => {
  const def = normalizeDefinition({ definition_json: showcaseDef });
  assert.equal(def.start_step_id, 'stp_research');
  assert.equal(def.steps[0].kind, 'agent');
  assert.deepEqual(def.steps[2], { id: 'stp_user', kind: 'user', name: 'User' });
});

test('validateFlow: start/user rules with Mira copy', () => {
  // Valid showcase definition.
  assert.deepEqual(validateFlow({ name: 'x', goal_id: 'g', runner_agent: 'jess', definition_json: showcaseDef }), []);
  // Unreachable second root.
  const twoRoots = {
    steps: [
      { id: 'a', kind: 'agent', name: 'A', agent_handle: 'jess', prompt: 'p', timeout_hours: 24 },
      { id: 'b', kind: 'agent', name: 'B', agent_handle: 'jess', prompt: 'p', timeout_hours: 24 },
    ],
    edges: [], start_step_id: 'a',
  };
  assert.ok(validateFlow({ name: 'x', goal_id: 'g', runner_agent: 'jess', definition_json: twoRoots })
    .includes('"B" isn\'t reachable from the start. Connect it or set it as start.'));
  // Legacy save without start_step_id defaults to the first root (backend rule).
  const legacy = { steps: twoRoots.steps, edges: [{ from_step_id: 'a', to_step_id: 'b' }] };
  assert.deepEqual(validateFlow({ name: 'x', goal_id: 'g', runner_agent: 'jess', definition_json: legacy }), []);
  // User as start.
  const userStart = {
    steps: [
      { id: 'a', kind: 'agent', name: 'A', agent_handle: 'jess', prompt: 'p', timeout_hours: 24 },
      { id: 'u', kind: 'user', name: 'User' },
    ],
    edges: [{ from_step_id: 'a', to_step_id: 'u' }],
    start_step_id: 'u',
  };
  assert.ok(validateFlow({ name: 'x', goal_id: 'g', runner_agent: 'jess', definition_json: userStart }).includes("A User step can't be the start."));
  // Start with incoming edge.
  const startInput = {
    steps: [
      { id: 'a', kind: 'agent', name: 'A', agent_handle: 'jess', prompt: 'p', timeout_hours: 24 },
      { id: 'b', kind: 'agent', name: 'B', agent_handle: 'jess', prompt: 'p', timeout_hours: 24 },
    ],
    edges: [{ from_step_id: 'a', to_step_id: 'b' }],
    start_step_id: 'b',
  };
  assert.ok(validateFlow({ name: 'x', goal_id: 'g', runner_agent: 'jess', definition_json: startInput }).includes("The start step can't have incoming connections."));
  // User without input.
  const userNoInput = {
    steps: [
      { id: 'a', kind: 'agent', name: 'A', agent_handle: 'jess', prompt: 'p', timeout_hours: 24 },
      { id: 'u', kind: 'user', name: 'User' },
    ],
    edges: [],
    start_step_id: 'a',
  };
  assert.ok(validateFlow({ name: 'x', goal_id: 'g', runner_agent: 'jess', definition_json: userNoInput }).includes('"User" needs at least one input.'));
  // User with outgoing edge.
  const userOut = {
    steps: [
      { id: 'a', kind: 'agent', name: 'A', agent_handle: 'jess', prompt: 'p', timeout_hours: 24 },
      { id: 'u', kind: 'user', name: 'User' },
      { id: 'b', kind: 'agent', name: 'B', agent_handle: 'jess', prompt: 'p', timeout_hours: 24 },
    ],
    edges: [{ from_step_id: 'a', to_step_id: 'u' }, { from_step_id: 'u', to_step_id: 'b' }],
    start_step_id: 'a',
  };
  assert.ok(validateFlow({ name: 'x', goal_id: 'g', runner_agent: 'jess', definition_json: userOut }).includes('User is the end of the flow.'));
  // Non-empty flow with no valid start (all steps have inputs).
  const noStart = {
    steps: [
      { id: 'a', kind: 'agent', name: 'A', agent_handle: 'jess', prompt: 'p', timeout_hours: 24 },
      { id: 'b', kind: 'agent', name: 'B', agent_handle: 'jess', prompt: 'p', timeout_hours: 24 },
    ],
    edges: [{ from_step_id: 'a', to_step_id: 'b' }, { from_step_id: 'b', to_step_id: 'a' }],
    start_step_id: null,
  };
  assert.ok(validateFlow({ name: 'x', goal_id: 'g', runner_agent: 'jess', definition_json: noStart }).length > 0);
});

test('save stores start_step_id and the User step; GET renders start/User cards with the design markup', async () => {
  const ok = await saveDef(showcaseDef);
  assert.equal(ok.status, 200, ok.text);
  const saved = JSON.parse(ok.text);
  assert.equal(saved.flow.definition.start_step_id, 'stp_research');
  assert.equal(saved.flow.definition.steps[2].kind, 'user');

  const page = await req('GET', `/flows/${flowId}`);
  assert.equal(page.status, 200, page.text);
  const html = page.text;
  // Start card: is-start, aria-label (start), START pill, entry marker, no in port, out port, no flag.
  assert.match(html, /<div class="flows-step-card is-start" data-step-id="stp_research"[^>]*data-start="1"[^>]*aria-label="Step: Research \(start\)">/);
  assert.match(html, /<span class="flows-start-pill">START<\/span><span class="flows-start-entry" aria-hidden="true"><\/span>/);
  assert.doesNotMatch(html, /class="flows-port flows-port-in" data-port="in" data-step-id="stp_research"/);
  assert.match(html, /class="flows-port flows-port-out" data-port="out" data-step-id="stp_research"/);
  assert.doesNotMatch(html, /data-set-start="stp_research"/);
  // Non-start agent card: has-start-set + flag button with exact aria-label.
  assert.match(html, /<div class="flows-step-card has-start-set"[^>]*data-step-id="stp_brief"[^>]*aria-label="Step: Brief">/);
  assert.match(html, /<button type="button" class="flows-start-set" data-set-start="stp_brief" aria-label="Set Brief as start" title="Set as start">/);
  // User card: teal class, aria-label (delivers to user), badge, note, in port only, no flag.
  assert.match(html, /<div class="flows-step-card is-user" data-step-id="stp_user"[^>]*data-step-kind="user"[^>]*aria-label="Step: User \(delivers to user\)">/);
  assert.match(html, /<span class="flows-avatar user" aria-hidden="true"><svg/);
  assert.match(html, /<span class="flows-user-badge">Delivers to user<\/span>\s*<span class="flows-user-note">Terminal step · no agent runs<\/span>/);
  assert.match(html, /class="flows-port flows-port-in" data-port="in" data-step-id="stp_user"/);
  assert.doesNotMatch(html, /class="flows-port flows-port-out" data-port="out" data-step-id="stp_user"/);
  assert.doesNotMatch(html, /data-set-start="stp_user"/);
  // Palette: Special group with User row above the agent groups.
  assert.match(html, /<div class="flows-palette-group">Special<\/div>\s*<div class="flows-palette-list"><button type="button" class="flows-palette-row flows-palette-user" draggable="true" data-add-user-step[^>]*>\s*<span class="flows-avatar user"[^>]*><svg[\s\S]*?<span class="flows-palette-name">User<\/span><span class="flows-palette-meta">Delivers to the user<\/span>/);
  assert.ok(html.indexOf('flows-palette-group">Special') < html.indexOf('data-agent-handle="researcher"'), 'User row above agent groups');
  // Showcase dialogs: set-as-start confirm, publish confirm, public link.
  assert.match(html, /data-set-start-dialog role="dialog" aria-modal="true" aria-labelledby="flows-set-start-title"/);
  assert.match(html, /data-publish-dialog[^>]*>[\s\S]*?Anyone with the link can read this flow — steps, connections, prompts, agent handles, and metadata — and import a copy\. They can't run it or change it\.[\s\S]*?data-publish-error hidden>Couldn't publish this flow\. Try again\.<\/div>[\s\S]*?data-publish-confirm>Publish flow<\/button>/);
  assert.match(html, /data-public-dialog[^>]*>[\s\S]*?data-copy-public-link>Copy link<\/button>[\s\S]*?data-open-public-page>Open public page<\/a>[\s\S]*?data-unpublish-error hidden>Couldn't make the flow private\. Try again\.<\/div>[\s\S]*?data-make-private>Make private<\/button>[\s\S]*?data-public-close>Close<\/button>/);
  // Inspector: Start step row + user helper + outputs helper.
  assert.match(html, /<div class="flows-start-row" data-start-row>[\s\S]*?<span class="flows-start-row-label">Start step<\/span>[\s\S]*?<button type="button" class="flows-btn small" data-set-start-inspector>Set as start<\/button>/);
  assert.match(html, /data-user-helper hidden>When every input is done, their outputs are joined and delivered to you\. No agent runs\.<\/p>/);
  assert.match(html, /data-outputs-help hidden>User is the end of the flow\.<\/p>/);
  // List view: START pill next to the start name, User row read-only.
  assert.match(html, /<tr data-list-step-id="stp_research" data-list-kind="agent">\s*<td><input class="flows-input"[^>]*data-list-field="name"[^>]*> <span class="flows-start-pill">START<\/span><\/td>/);
  assert.match(html, /<tr data-list-step-id="stp_user" data-list-kind="user">\s*<td><input[^>]*data-list-field="name"[^>]*><\/td>\s*<td class="flows-list-user">User · delivers to you<\/td>\s*<td>—<\/td>/);
  // Mobile list: start and User cards marked.
  assert.match(html, /<div class="flows-mobile-step is-start"><span class="flows-start-pill">START<\/span><strong>1\. Research<\/strong>/);
  assert.match(html, /<div class="flows-mobile-step is-user"><strong>3\. User<\/strong><span class="flows-user-badge">Delivers to user<\/span>/);
  // Save reasons list is empty for a valid flow; Save enabled.
  assert.doesNotMatch(html, /data-save-flow disabled/);
});

test('save rejects invalid showcase graphs with the exact copy (422)', async () => {
  const twoRoots = {
    steps: [
      { id: 'a', kind: 'agent', name: 'A', agent_handle: 'jess', prompt: 'p', timeout_hours: 24 },
      { id: 'b', kind: 'agent', name: 'B', agent_handle: 'jess', prompt: 'p', timeout_hours: 24 },
    ],
    edges: [], start_step_id: 'a',
  };
  const bad = await saveDef(twoRoots);
  assert.equal(bad.status, 422, bad.text);
  assert.match(bad.text, /isn't reachable from the start\. Connect it or set it as start\./);
  const userStart = {
    steps: [
      { id: 'a', kind: 'agent', name: 'A', agent_handle: 'jess', prompt: 'p', timeout_hours: 24 },
      { id: 'u', kind: 'user', name: 'User' },
    ],
    edges: [{ from_step_id: 'a', to_step_id: 'u' }], start_step_id: 'u',
  };
  const badUser = await saveDef(userStart);
  assert.equal(badUser.status, 422, badUser.text);
  assert.match(badUser.text, /A User step can't be the start\./);
  // The valid definition is still the stored one.
  const page = await req('GET', `/flows/${flowId}`);
  assert.match(page.text, /data-step-id="stp_user"/);
});

test('public toggle: POST /flows/:id/visibility sets is_public without a version bump; public page follows', async () => {
  const row0 = await ws.getFlowRow(flowId);
  const pub = await req('POST', `/flows/${flowId}/visibility`, {
    headers: { origin: base },
    json: { is_public: true },
  });
  assert.equal(pub.status, 200, pub.text);
  assert.equal(JSON.parse(pub.text).is_public, true);
  const row1 = await ws.getFlowRow(flowId);
  assert.equal(row1.is_public, true);
  assert.equal(row1.version, row0.version, 'publish does not bump version');
  assert.notEqual(row1.updated_at, row0.updated_at, 'publish bumps updated_at');
  assert.ok(row1.published_at);

  const page = await req('GET', `/flows/${flowId}`);
  assert.match(page.text, /class="flows-btn flows-visibility-btn is-public" data-visibility-toggle>/);
  assert.match(page.text, /Public<\/button>/);
  assert.match(page.text, /&quot;isPublic&quot;:true/);
  assert.match(page.text, /&quot;publicUrl&quot;:&quot;https:\/\/tenon\.page\/public\/flows\/flw_[^&]+&quot;/);

  // The public page is served (unauthenticated) and the API returns the payload.
  const publicPage = await req('GET', `/public/flows/${flowId}`);
  assert.equal(publicPage.status, 200, publicPage.text);
  assert.match(publicPage.headers.get('cache-control'), /max-age=60/);
  assert.match(publicPage.text, /Public flow/);
  const publicApi = await req('GET', `/api/public/flows/${flowId}`);
  assert.equal(publicApi.status, 200, publicApi.text);
  const payload = JSON.parse(publicApi.text);
  assert.equal(payload.definition.start_step_id, 'stp_research');
  assert.equal(payload.definition.steps[2].kind, 'user');
  // Public payload never carries is_public/workspace ids/goal/runner; it carries published_at.
  assert.equal(payload.is_public, undefined);
  assert.equal(payload.workspace_id, undefined);
  assert.equal(payload.goal_id, undefined);
  assert.ok(payload.published_at);

  // Bad value -> 400 is_public_invalid.
  const bad = await req('POST', `/flows/${flowId}/visibility`, {
    headers: { origin: base },
    json: { is_public: 'yes' },
  });
  assert.equal(bad.status, 400, bad.text);

  // Unpublish is immediate: public page 404, button Private.
  const unpub = await req('POST', `/flows/${flowId}/visibility`, {
    headers: { origin: base },
    json: { is_public: false },
  });
  assert.equal(unpub.status, 200, unpub.text);
  assert.equal(JSON.parse(unpub.text).is_public, false);
  const gone = await req('GET', `/public/flows/${flowId}`);
  assert.equal(gone.status, 404, gone.text);
  const page2 = await req('GET', `/flows/${flowId}`);
  assert.match(page2.text, /class="flows-btn flows-visibility-btn" data-visibility-toggle>/);
  assert.match(page2.text, /Private<\/button>/);
});

test('CSS and JS carry the showcase editor contract', () => {
  // CSS tokens and states (Mira §1/§2).
  assert.match(FLOWS_CSS, /\.flows-step-card\.is-start \{ border-color: #F5A524; box-shadow: 0 0 0 2px #F5A524, 0 0 0 6px rgba\(245,165,36,\.18\), 0 1px 2px rgba\(0,0,0,\.06\); \}/);
  assert.match(FLOWS_CSS, /\.flows-step-card\.is-start\.selected \{ border: 2px solid #0F172A; box-shadow: 0 0 0 2px #F5A524, 0 0 0 6px rgba\(245,165,36,\.30\), 0 1px 2px rgba\(0,0,0,\.06\); \}/);
  assert.match(FLOWS_CSS, /\.flows-start-pill \{ position: absolute; left: 12px; top: -11px; z-index: 5; height: 20px;/);
  assert.match(FLOWS_CSS, /\.flows-start-entry \{ position: absolute; left: -12px; top: 50%;/);
  assert.match(FLOWS_CSS, /\.flows-start-set \{ position: absolute; top: 8px; right: 8px; width: 32px; height: 32px;/);
  assert.match(FLOWS_CSS, /\.flows-step-card\.has-start-set \.flows-step-card-top \{ padding-right: 26px; \}/);
  assert.match(FLOWS_CSS, /\.flows-step-card\.is-unreachable \{ outline: 1px dashed #F59E0B; outline-offset: 2px; \}/);
  assert.match(FLOWS_CSS, /\.flows-unreachable-pill \{ position: absolute; left: 12px; top: -11px; z-index: 5; height: 20px;/);
  assert.match(FLOWS_CSS, /\.flows-step-card\.is-user \{ border: 2px solid #0D9488; background: #F0FDFA; padding: 11px; \}/);
  assert.match(FLOWS_CSS, /\.flows-step-card\.is-user\.selected \{ border-color: #0F172A;/);
  assert.match(FLOWS_CSS, /\.flows-avatar\.user \{ background: #CCFBF1; color: #0F766E; \}/);
  assert.match(FLOWS_CSS, /\.flows-user-badge \{ display: inline-flex; align-items: center; height: 22px;/);
  assert.match(FLOWS_CSS, /\.flows-user-note \{ display: block; color: #0F766E; font-size: \.76rem; margin-top: 6px; \}/);
  assert.match(FLOWS_CSS, /\.flows-visibility-btn\.is-public \{ background: #FFFBEB; border-color: #F5A524; \}/);
  // Mobile read-only list: start ring + pill visible, User teal.
  assert.match(FLOWS_CSS, /\.flows-mobile-step\.is-start \{ border-color: #F5A524; box-shadow: 0 0 0 2px #F5A524; \}/);
  assert.match(FLOWS_CSS, /\.flows-mobile-step\.is-start \.flows-start-pill \{ position: static;/);
  assert.match(FLOWS_CSS, /\.flows-mobile-step\.is-user \{ border: 2px solid #0D9488; background: #F0FDFA; \}/);
  // JS: set as start + confirm copy + new canConnect rules + visibility handlers.
  assert.doesNotThrow(() => new vm.Script(FLOWS_UI_JS));
  assert.match(FLOWS_UI_JS, /function requestSetStart\(id, trigger\)/);
  assert.match(FLOWS_UI_JS, /Set ".*" as start\?/);
  // The client source escapes the apostrophe inside single-quoted strings.
  assert.match(FLOWS_UI_JS, /has 1 incoming connection\. It\\'ll be removed, and any steps that depended on it may become unreachable\./);
  assert.match(FLOWS_UI_JS, /incoming connections\. They\\'ll be removed, and any steps that depended on it may become unreachable\./);
  assert.match(FLOWS_UI_JS, /is now the start step\./);
  assert.match(FLOWS_UI_JS, /The start step can't have inputs\./);
  assert.match(FLOWS_UI_JS, /User is the end of the flow\./);
  assert.match(FLOWS_UI_JS, /User steps can't be the start\./);
  assert.match(FLOWS_UI_JS, /This step starts the flow\./);
  assert.match(FLOWS_UI_JS, /Make this step the entry point\./);
  assert.match(FLOWS_UI_JS, /Not reachable/);
  assert.match(FLOWS_UI_JS, /Terminal step · no agent runs/);
  assert.match(FLOWS_UI_JS, /function postVisibility\(value\)/);
  assert.match(FLOWS_UI_JS, /Flow is public\./);
  assert.match(FLOWS_UI_JS, /Flow is private\. The public link no longer works\./);
  assert.match(FLOWS_UI_JS, /Link copied\./);
  // Delete the start picks the first zero-input agent step.
  assert.match(FLOWS_UI_JS, /Deleting the start: pick the first remaining zero-input agent step/);
});

test('palette User row is disabled when the flow has no agent steps yet', async () => {
  const created2 = await req('POST', '/flows/new', {
    headers: { origin: base },
    form: { name: 'Empty flow', goal_id: 'goal_alpha', runner_agent: 'jess' },
  });
  const id2 = created2.location.split('/').pop();
  const page = await req('GET', `/flows/${id2}`);
  assert.match(page.text, /class="flows-palette-row flows-palette-user" draggable="false" data-add-user-step[^>]*disabled title="Add an agent step first"/);
  assert.match(page.text, /<span class="flows-palette-meta">Add an agent step first<\/span>/);
});

// FLOWS-SHOWCASE-UI-01: the Private/Public toggle rendered in .flows-editor-header
// sits OUTSIDE <div class="flows-editor" data-flows-editor>, so the UI script must
// look it up on document; root.querySelector('[data-visibility-toggle]') returned
// null and the click listener never attached (the toggle did nothing in a browser).
test('visibility toggle: the header button is outside [data-flows-editor] and is bound document-level', async () => {
  const created = await req('POST', '/flows/new', {
    headers: { origin: base },
    form: { name: 'Toggle flow', goal_id: 'goal_alpha', runner_agent: 'jess' },
  });
  assert.equal(created.status, 303, created.text);
  const id = created.location.split('/').pop();
  const page = await req('GET', `/flows/${id}`);
  assert.equal(page.status, 200, page.text);
  const html = page.text;
  const toggleAt = html.indexOf('data-visibility-toggle');
  const editorAt = html.indexOf('<div class="flows-editor" data-flows-editor');
  assert.ok(toggleAt > 0, 'toggle button is rendered');
  assert.ok(editorAt > 0, 'editor root is rendered');
  assert.ok(toggleAt < editorAt, 'toggle is a sibling before the editor root, not inside it');

  // The selector must therefore be document-level, and the click handler must post
  // is_public to the flow's visibility URL.
  assert.match(FLOWS_UI_JS, /var visibilityBtn = document\.querySelector\('\[data-visibility-toggle\]'\)/);
  assert.doesNotMatch(FLOWS_UI_JS, /root\.querySelector\('\[data-visibility-toggle\]'\)/);
  assert.match(FLOWS_UI_JS, /fetch\(state\.visibilityUrl, \{/);
  assert.match(FLOWS_UI_JS, /JSON\.stringify\(\{ _csrf: csrf, is_public: value \}\)/);
  assert.match(FLOWS_UI_JS, /visibilityBtn\.addEventListener\('click', function \(\) \{/);
});
