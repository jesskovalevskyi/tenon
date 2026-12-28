// Spaces M0.5 crew move UI — pure HTML contract tests for spaces/ui.mjs.
// No server or store needed; these assert the markup Bob's routes rely on.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SPACES_CSS,
  renderCrewMovePage,
  renderCrewMoveResult,
} from '../spaces/ui.mjs';

const ctx = {
  user: { email: 'kit@example.com', name: 'Kit' },
  csrf: 'csrf-test-token',
};

const source = { id: 'ws_source', name: 'Spaces Gate', slug: 'spaces-gate', role: 'owner' };
const target = { id: 'ws_target', name: 'Target Crew', slug: 'target-crew', role: 'owner' };
const occupied = { id: 'ws_occupied', name: 'Existing Crew', slug: 'existing-crew', role: 'admin', has_org: true };
const archived = { id: 'ws_old', name: 'Old Crew', slug: 'old-crew', role: 'owner', archived_at: '2026-12-01T00:00:00Z' };
const workspaces = [source, target, occupied, archived];

const preview = {
  dry_run: true,
  mode: 'move',
  from_workspace_id: 'ws_source',
  to_workspace_id: 'ws_target',
  name: 'Spaces Gate Crew',
  counts: { org: 1, teams: 6, positions: 14, employees: 14, edges: 20, edges_active: 13, edges_ended: 7 },
  stayed: { tasks: 14, goals: 3, action_items: 9, context_refs: 2, shared_agents: 1 },
  dangling_task_refs: 7,
  blockers: [],
  target: { has_org: false },
};

const blockingPreview = {
  ...preview,
  blockers: [
    { employee_id: 'emp_ava', name: 'Ava Chen', status: 'active' },
    { employee_id: 'emp_bob', name: 'Bob Smith', status: 'onboarding' },
  ],
  dangling_task_refs: 2,
};

const result = {
  ok: true,
  dry_run: false,
  mode: 'move',
  transfer_id: 'xfer_move_123',
  replayed: false,
  from_workspace_id: 'ws_source',
  to_workspace_id: 'ws_target',
  name: 'Spaces Gate Crew',
  counts: { org: 1, teams: 6, positions: 14, employees: 14, edges: 20, edges_active: 13, edges_ended: 7 },
  stayed: { tasks: 14, goals: 3, action_items: 9, context_refs: 2, shared_agents: 1 },
  dangling_task_refs: 7,
  workspace: target,
  from_workspace: source,
};

function assertSafeShell(html) {
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(html, /<img src="\/logo\.svg"/);
  assert.doesNotMatch(html, /fonts\.googleapis|fonts\.gstatic|use\.typekit/i);
  assert.doesNotMatch(html, /<link[^>]+rel="stylesheet"/i);
  assert.doesNotMatch(html, /<script[^>]+src=["']https?:/i);
  assert.doesNotMatch(html, /<img[^>]+src=["']https?:/i);
  assert.match(html, /<style>/);
  assert.match(html, /:focus-visible/);
  assert.match(html, /@media \(max-width: 640px\)/);
  // House style: no inline style attributes in our markup.
  assert.doesNotMatch(html, /\sstyle="/);
}

function radioValues(html) {
  return [...html.matchAll(/name="target_workspace_id" value="([^"]*)"/g)].map((m) => m[1]);
}

test('move page: target picker excludes current, marks occupied and archived targets disabled', () => {
  const html = renderCrewMovePage({ ctx, workspace: source, workspaces });
  assertSafeShell(html);
  assert.match(html, /<h1>Move crew<\/h1>/);
  assert.match(html, /Move the Workforce crew from Spaces Gate into another workspace\. Tasks and other data stay in Spaces Gate\./);
  assert.match(html, /<a class="back" href="\/w\/spaces-gate\/settings">← Spaces Gate<\/a>/);
  assert.match(html, /<form method="post" action="\/w\/spaces-gate\/crew\/move" class="form" id="crew-move-form">/);
  // Picker: current workspace excluded; other workspaces listed.
  assert.match(html, /<fieldset class="copy-targets"/);
  assert.match(html, /<legend>Target workspace<\/legend>/);
  const values = radioValues(html);
  assert.deepEqual(values, ['ws_target', 'ws_occupied', 'ws_old']);
  assert.ok(!values.includes('ws_source'));
  // Occupied target is marked and disabled.
  assert.match(html, /<label class="copy-target is-disabled" for="copy-target-ws_occupied">/);
  assert.match(html, /<input type="radio" id="copy-target-ws_occupied" name="target_workspace_id" value="ws_occupied" disabled aria-describedby="copy-target-ws_occupied-reason">/);
  assert.match(html, /<span class="badge badge-occupied" id="copy-target-ws_occupied-reason">Already has a crew<\/span>/);
  // Archived target is disabled too.
  assert.match(html, /<label class="copy-target is-disabled" for="copy-target-ws_old">/);
  assert.match(html, /<span class="badge badge-archived" id="copy-target-ws_old-reason">Archived<\/span>/);
  // Open target is selectable and required.
  assert.match(html, /<label class="copy-target" for="copy-target-ws_target">/);
  assert.match(html, /<input type="radio" id="copy-target-ws_target" name="target_workspace_id" value="ws_target" required>/);
  // Preview button and CSRF.
  assert.match(html, /<button type="submit" name="dry_run" value="1" class="btn primary">Preview move<\/button>/);
  assert.match(html, /name="_csrf" value="csrf-test-token"/);
  assert.match(html, /<meta name="csrf-token" content="csrf-test-token">/);
  // No confirm until a preview exists.
  assert.doesNotMatch(html, /crew-move-confirm-form/);
  assert.doesNotMatch(html, /move-stayed-warning/);
});

test('move page: what moves, what stays and warnings are readable before preview', () => {
  const html = renderCrewMovePage({ ctx, workspace: source, workspaces });
  assert.match(html, /<h2 id="move-includes-title">What gets moved<\/h2>/);
  assert.match(html, /Org, teams and positions/);
  assert.match(html, /same IDs; workspace_id is rewritten/);
  assert.match(html, /Employees/);
  assert.match(html, /Reporting edges/);
  assert.match(html, /Reviews, contracts and events/);
  assert.match(html, /<h2 id="move-stays-title">What stays in Spaces Gate<\/h2>/);
  const stays = html.slice(html.indexOf('id="move-stays-title"'), html.indexOf('id="move-warnings-title"'));
  for (const label of ['Tasks', 'Context packs', 'Shared agents', 'API keys', 'Members and invites', 'Audit', 'Public org slug']) {
    assert.match(stays, new RegExp(`<strong>${label}</strong>`));
  }
  assert.match(html, /<h2 id="move-warnings-title">Before you move<\/h2>/);
  assert.match(html, /The crew leaves Spaces Gate\. This is a move, not a copy\./);
  assert.match(html, /Tasks, goals and action items stay in Spaces Gate and are not moved\./);
  assert.match(html, /The crew must be quiesced: no employee may be onboarding, active or terminating\./);
  assert.match(html, /You must be an owner or admin in both workspaces; neither workspace may be archived\./);
  assert.match(html, /sync becomes pending until the target workspace has its own workspace key\./);
});

test('move page: preview shows counts, "N tasks stay in A" warning, stayed breakdown and typed confirm', () => {
  const html = renderCrewMovePage({ ctx, workspace: source, workspaces, preview });
  assertSafeShell(html);
  assert.match(html, /<h2 id="move-preview-title">Preview: move to Target Crew<\/h2>/);
  assert.match(html, /Target: <code class="ws-slug">target-crew<\/code>\. Nothing has been moved yet\./);
  // Counts.
  assert.match(html, /aria-label="Preview counts"/);
  assert.match(html, /data-count="employees" aria-label="14 employees"/);
  assert.match(html, /<strong class="copy-count-num">14<\/strong>\s*<span class="copy-count-label">employees<\/span>/);
  assert.match(html, /<span class="copy-count-detail">IDs preserved<\/span>/);
  assert.match(html, /data-count="teams" aria-label="6 teams"/);
  assert.match(html, /data-count="edges" aria-label="20 reporting edges"/);
  assert.match(html, /13 active · 7 ended/);
  assert.match(html, /data-count="positions" aria-label="14 positions"/);
  // "N tasks stay in A" warning with stayed breakdown and dangling refs.
  assert.match(html, /<div class="banner warn move-stayed" role="status" id="move-stayed-warning" data-tasks-stayed="14" data-dangling-task-refs="7">/);
  assert.match(html, /<strong>14 tasks stay in Spaces Gate<\/strong>/);
  assert.match(html, /<li data-stayed="goals"><strong>Goals<\/strong>: 3<\/li>/);
  assert.match(html, /<li data-stayed="action_items"><strong>Action items<\/strong>: 9<\/li>/);
  assert.match(html, /<li data-stayed="context_refs"><strong>Context refs<\/strong>: 2<\/li>/);
  assert.match(html, /<li data-stayed="shared_agents"><strong>Shared agents<\/strong>: 1<\/li>/);
  assert.match(html, /7 tasks stay in Spaces Gate with references to moved agents; those references will become dangling\./);
  // Preview selects the previewed target in the picker.
  assert.match(html, /<input type="radio" id="copy-target-ws_target" name="target_workspace_id" value="ws_target" checked required>/);
  // Typed source-slug confirm form.
  assert.match(html, /<form method="post" action="\/w\/spaces-gate\/crew\/move" class="copy-confirm" id="crew-move-confirm-form">/);
  assert.match(html, /name="target_workspace_id" value="ws_target"/);
  assert.match(html, /name="from_workspace_id" value="ws_source"/);
  assert.match(html, /name="dry_run" value="0"/);
  assert.match(html, /name="action" value="move"/);
  assert.match(html, /<label for="move-confirm-slug">Type the source workspace slug <code class="ws-slug">spaces-gate<\/code> to confirm<\/label>/);
  assert.match(html, /<input id="move-confirm-slug" name="confirm_slug" type="text" value="" required autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" aria-describedby="move-confirm-slug-hint">/);
  assert.match(html, /Type <code class="ws-slug">spaces-gate<\/code> exactly\./);
  assert.match(html, /<button type="submit" class="btn primary">Move crew to Target Crew<\/button>/);
  assert.match(html, /href="\/w\/spaces-gate\/crew\/move">Change target<\/a>/);
  // Stays panel carries preview counts.
  assert.match(html, /14 tasks, 3 goals and 9 action items stay in Spaces Gate; references to moved agents become dangling/);
  assert.match(html, /1 shared agent stays owned by Spaces Gate/);
  // No blocker panel when the crew is quiesced.
  assert.doesNotMatch(html, /move-blockers-panel/);
});

test('move page: quiesce blockers in preview name the blocking employees and hide confirm', () => {
  const html = renderCrewMovePage({ ctx, workspace: source, workspaces, preview: blockingPreview });
  assertSafeShell(html);
  assert.match(html, /<h2 id="move-blockers-title">Crew is still running<\/h2>/);
  assert.match(html, /2 employees are onboarding, active or terminating\. Quiesce the crew before moving it\./);
  assert.match(html, /<ul class="move-blockers" aria-label="Blocking employees">/);
  assert.match(html, /<li class="move-blocker" data-employee-id="emp_ava">/);
  assert.match(html, /<strong class="move-blocker-name">Ava Chen<\/strong>/);
  assert.match(html, /<code class="ws-slug">emp_ava<\/code>/);
  assert.match(html, /<span class="badge status-active">active<\/span>/);
  assert.match(html, /<li class="move-blocker" data-employee-id="emp_bob">/);
  assert.match(html, /<strong class="move-blocker-name">Bob Smith<\/strong>/);
  assert.match(html, /<span class="badge status-onboarding">onboarding<\/span>/);
  // No typed confirm while blockers remain.
  assert.doesNotMatch(html, /crew-move-confirm-form/);
  assert.doesNotMatch(html, /Move crew to Target Crew/);
  // Preview counts and stayed warning are still visible.
  assert.match(html, /14 tasks stay in Spaces Gate/);
  assert.match(html, /data-count="employees" aria-label="14 employees"/);
});

test('move page: quiesce_violation error lists blockers and leaves the source visible', () => {
  const html = renderCrewMovePage({
    ctx,
    workspace: source,
    workspaces,
    values: { target_workspace_id: 'ws_target' },
    error: {
      code: 'quiesce_violation',
      message: 'Crew has active employees',
      details: {
        blockers: [
          { employee_id: 'emp_ava', name: 'Ava Chen', status: 'active' },
          { employee_id: 'emp_cat', name: 'Cat Diaz', status: 'terminating' },
        ],
      },
    },
    status: 409,
  });
  assertSafeShell(html);
  assert.match(html, /role="alert">This crew is still running\. Quiesce onboarding, active and terminating employees before moving\.<\/div>/);
  assert.match(html, /<strong class="move-blocker-name">Ava Chen<\/strong>/);
  assert.match(html, /<strong class="move-blocker-name">Cat Diaz<\/strong>/);
  assert.match(html, /<span class="badge status-terminating">terminating<\/span>/);
  assert.doesNotMatch(html, /crew-move-confirm-form/);
  // Source remains visible: heading, back link and source name in the sub.
  assert.match(html, /<h1>Move crew<\/h1>/);
  assert.match(html, /<a class="back" href="\/w\/spaces-gate\/settings">← Spaces Gate<\/a>/);
  assert.match(html, /Move the Workforce crew from Spaces Gate into another workspace\./);
  assert.match(html, /<form method="post" action="\/w\/spaces-gate\/crew\/move" class="form" id="crew-move-form">/);
  // Chosen target stays selected.
  assert.match(html, /<input type="radio" id="copy-target-ws_target" name="target_workspace_id" value="ws_target" checked required>/);
});

test('move page: slug_mismatch preserves the typed value, marks the field invalid and keeps confirm', () => {
  const html = renderCrewMovePage({
    ctx,
    workspace: source,
    workspaces,
    preview,
    values: { target_workspace_id: 'ws_target', confirm_slug: 'wrong-slug' },
    error: 'confirm_slug does not match the source workspace',
    errorCode: 'slug_mismatch',
    status: 400,
  });
  assert.match(html, /role="alert">Type the source workspace slug exactly to confirm the move\.<\/div>/);
  assert.match(html, /value="wrong-slug"/);
  assert.match(html, /aria-invalid="true"/);
  assert.match(html, /aria-describedby="move-confirm-slug-hint move-confirm-slug-error"/);
  assert.match(html, /<p class="field-error" id="move-confirm-slug-error" role="alert">Type the source workspace slug exactly to confirm the move\.<\/p>/);
  assert.match(html, /crew-move-confirm-form/);
});

test('move page: occupied target preview shows an error and no confirm', () => {
  const html = renderCrewMovePage({
    ctx,
    workspace: source,
    workspaces,
    preview: {
      dry_run: true,
      mode: 'move',
      to_workspace_id: 'ws_occupied',
      counts: preview.counts,
      stayed: preview.stayed,
      dangling_task_refs: 7,
      blockers: [],
      target: { has_org: true },
    },
  });
  assertSafeShell(html);
  assert.match(html, /That workspace already has a crew\. Pick a different target\./);
  assert.doesNotMatch(html, /crew-move-confirm-form/);
  assert.match(html, /data-count="employees" aria-label="14 employees"/);
  assert.match(html, /<input type="radio" id="copy-target-ws_occupied" name="target_workspace_id" value="ws_occupied" disabled/);
});

test('move page: no other workspaces empty state disables preview', () => {
  const html = renderCrewMovePage({ ctx, workspace: source, workspaces: [source] });
  assertSafeShell(html);
  assert.match(html, /<p class="empty-title">No other workspaces<\/p>/);
  assert.match(html, /You need a second workspace to move this crew into\./);
  assert.match(html, /<a class="btn" href="\/new">Create workspace<\/a>/);
  assert.match(html, /<button type="submit" name="dry_run" value="1" class="btn primary" disabled>Preview move<\/button>/);
});

test('move page: all targets occupied or archived disables preview', () => {
  const html = renderCrewMovePage({ ctx, workspace: source, workspaces: [source, occupied, archived] });
  assertSafeShell(html);
  assert.match(html, /All your other workspaces already have a crew or are archived\./);
  assert.match(html, /to move this crew into\./);
  assert.match(html, /<button type="submit" name="dry_run" value="1" class="btn primary" disabled>Preview move<\/button>/);
});

test('move page: error states are readable, escaped and preserve the source and target', () => {
  const base = {
    ctx,
    workspace: source,
    workspaces,
    values: { target_workspace_id: 'ws_target' },
  };

  const forbidden = renderCrewMovePage({ ...base, error: 'Only workspace owners or admins can move a crew', errorCode: 'forbidden', status: 403 });
  assert.match(forbidden, /role="alert">Only workspace owners or admins can move a crew\.<\/div>/);
  assert.match(forbidden, /<a class="back" href="\/w\/spaces-gate\/settings">← Spaces Gate<\/a>/);
  assert.match(forbidden, /<input type="radio" id="copy-target-ws_target" name="target_workspace_id" value="ws_target" checked required>/);

  const archivedErr = renderCrewMovePage({ ...base, error: 'Source workspace is archived', errorCode: 'workspace_archived', status: 409 });
  assert.match(archivedErr, /role="alert">Archived workspaces can&#39;t move or receive a crew\.<\/div>/);

  const notFound = renderCrewMovePage({ ...base, error: 'Not found', errorCode: 'not_found', status: 404 });
  assert.match(notFound, /role="alert">That workspace isn&#39;t available\. Pick another target\.<\/div>/);

  const unavailable = renderCrewMovePage({ ...base, error: 'Workforce service is unavailable', errorCode: 'workforce_unavailable', status: 502 });
  assert.match(unavailable, /role="alert">Workforce is unavailable right now\. Try again\.<\/div>/);

  const csrfErr = renderCrewMovePage({ ...base, error: 'Invalid CSRF token', errorCode: 'csrf', status: 403 });
  assert.match(csrfErr, /role="alert">Your session expired\. Reload the page and try again\.<\/div>/);

  const mismatch = renderCrewMovePage({ ...base, error: 'to_workspace_id does not match the path workspace', errorCode: 'workspace_mismatch', status: 400 });
  assert.match(mismatch, /The selected target didn&#39;t match the request\. Try again\./);

  const explicit = renderCrewMovePage({ ...base, error: 'Missing target workspace', errorCode: 'invalid_request', status: 400 });
  assert.match(explicit, /role="alert">Missing target workspace<\/div>/);

  const noOrg = renderCrewMovePage({ ...base, error: 'Source has no Workforce org', errorCode: 'source_no_org', status: 404 });
  assert.match(noOrg, /role="alert">That workspace has no Workforce crew to move\.<\/div>/);
  assert.match(noOrg, /<a class="back" href="\/w\/spaces-gate\/settings">← Spaces Gate<\/a>/);

  const slugRequired = renderCrewMovePage({ ...base, error: 'confirm_slug is required', errorCode: 'confirm_slug_required', status: 400 });
  assert.match(slugRequired, /role="alert">Type the source workspace slug to confirm the move\.<\/div>/);

  // Error objects with a code work without an explicit errorCode argument.
  const fromObject = renderCrewMovePage({
    ...base,
    error: { code: 'target_has_org', message: 'Target workspace already has a Workforce org' },
    status: 409,
  });
  assert.match(fromObject, /That workspace already has a crew\. Pick a different target\./);

  // An unknown error string is shown escaped rather than swallowed.
  const unknown = renderCrewMovePage({ ...base, error: 'Something odd <b>happened</b>', status: 400 });
  assert.match(unknown, /Something odd &lt;b&gt;happened&lt;\/b&gt;/);
});

test('move page: top-level csrf works without ctx and the CSRF field is in the form', () => {
  const html = renderCrewMovePage({ workspace: source, workspaces, csrf: 'top-level-csrf' });
  assertSafeShell(html);
  assert.match(html, /<meta name="csrf-token" content="top-level-csrf">/);
  assert.match(html, /<form method="post" action="\/w\/spaces-gate\/crew\/move" class="form" id="crew-move-form">\s*<input type="hidden" name="_csrf" value="top-level-csrf">/);
});

test('move page: accepts the {workspaces} API wrapper', () => {
  const html = renderCrewMovePage({ ctx, workspace: source, workspaces: { workspaces: [source, target] } });
  assert.deepEqual(radioValues(html), ['ws_target']);
});

test('move page: escapes workspace names, slugs, values, blockers and errors', () => {
  const evilSource = { id: 'ws_src', name: '<img src=x onerror=alert(1)>', slug: 'src"><b>', role: 'owner' };
  const evilTarget = { id: 'ws_tgt', name: '<script>alert(2)</script>', slug: 'tgt" onmouseover="x', role: 'owner' };
  const evilPreview = {
    dry_run: true,
    mode: 'move',
    to_workspace_id: 'ws_tgt',
    counts: { employees: 1, teams: 1, positions: 1, edges: 1 },
    stayed: { tasks: 0, goals: 0, action_items: 0, context_refs: 0, shared_agents: 0 },
    dangling_task_refs: 0,
    blockers: [],
    target: { has_org: false },
  };
  const withConfirm = renderCrewMovePage({
    ctx,
    workspace: evilSource,
    workspaces: [evilSource, evilTarget],
    preview: evilPreview,
    values: { target_workspace_id: 'ws_tgt', confirm_slug: '"><script>alert(3)</script>' },
    error: '<script>alert(4)</script>',
  });
  assert.doesNotMatch(withConfirm, /<script>alert/);
  assert.doesNotMatch(withConfirm, /<img src=x/);
  assert.match(withConfirm, /&lt;script&gt;alert\(2\)&lt;\/script&gt;/);
  assert.match(withConfirm, /&lt;script&gt;alert\(4\)&lt;\/script&gt;/);
  assert.match(withConfirm, /value="&quot;&gt;&lt;script&gt;alert\(3\)&lt;\/script&gt;"/);
  assert.match(withConfirm, /id="copy-target-ws_tgt"/);

  const withBlockers = renderCrewMovePage({
    ctx,
    workspace: evilSource,
    workspaces: [evilSource, evilTarget],
    blockers: [{ employee_id: 'emp_"><img src=x>', name: '<b>Ava</b>', status: 'active"><script>alert(5)</script>' }],
  });
  assert.doesNotMatch(withBlockers, /<script>alert/);
  assert.doesNotMatch(withBlockers, /<img src=x/);
  assert.match(withBlockers, /<strong class="move-blocker-name">&lt;b&gt;Ava&lt;\/b&gt;<\/strong>/);
  assert.match(withBlockers, /data-employee-id="emp_&quot;&gt;&lt;img src=x&gt;"/);
});

test('move result: counts, IDs preserved, transfer id, source link and target link', () => {
  const html = renderCrewMoveResult({ ctx, workspace: source, workspaces, result });
  assertSafeShell(html);
  assert.match(html, /<h1>Crew moved<\/h1>/);
  assert.match(html, /The crew from Spaces Gate is now in Target Crew\. Tasks and other data stayed in Spaces Gate\./);
  assert.match(html, /<div class="banner ok" role="status">Crew moved to Target Crew\.<\/div>/);
  assert.match(html, /aria-label="Moved counts"/);
  assert.match(html, /data-count="employees" aria-label="14 employees"/);
  assert.match(html, /<span class="copy-count-detail">IDs preserved<\/span>/);
  assert.match(html, /data-count="teams" aria-label="6 teams"/);
  assert.match(html, /data-count="edges" aria-label="20 reporting edges"/);
  assert.match(html, /All 14 employees are now in Target Crew with their IDs preserved\./);
  assert.match(html, /Transfer ID: <code>xfer_move_123<\/code>/);
  assert.match(html, /<h2 id="move-stays-title">What stays in Spaces Gate<\/h2>/);
  assert.match(html, /14 tasks, 3 goals and 9 action items stay in Spaces Gate/);
  assert.match(html, /<a class="btn primary" href="\/w\/target-crew">Open Target Crew<\/a>/);
  assert.match(html, /<a class="btn" href="\/w\/spaces-gate">Open Spaces Gate<\/a>/);
  assert.match(html, /<a class="btn" href="\/w\/spaces-gate\/crew\/move">Move another crew<\/a>/);
  assert.match(html, /<a class="btn" href="\/">Your workspaces<\/a>/);
});

test('move page: result state renders the same result page', () => {
  const page = renderCrewMovePage({ ctx, workspace: source, workspaces, result });
  const direct = renderCrewMoveResult({ ctx, workspace: source, workspaces, result });
  assert.equal(page, direct);
  assert.match(page, /<h1>Crew moved<\/h1>/);
  assert.match(page, /href="\/w\/target-crew">Open Target Crew<\/a>/);
});

test('move result: resolves the target from result.workspace or workspaces by id and shows replay note', () => {
  const fromWorkspace = renderCrewMoveResult({
    ctx,
    workspace: source,
    result: { ...result, workspace: { id: 'ws_other', name: 'Other Crew', slug: 'other-crew' } },
  });
  assert.match(fromWorkspace, /href="\/w\/other-crew">Open Other Crew<\/a>/);

  const fromId = renderCrewMoveResult({
    ctx,
    workspace: source,
    workspaces,
    result: { ...result, workspace: undefined, to_workspace_id: 'ws_target' },
  });
  assert.match(fromId, /href="\/w\/target-crew">Open Target Crew<\/a>/);

  const replayed = renderCrewMoveResult({ ctx, workspace: source, workspaces, result: { ...result, replayed: true } });
  assert.match(replayed, /This move was already completed; showing the existing result\./);
});

test('move result: error state keeps the source visible and points back to the move page', () => {
  const html = renderCrewMoveResult({
    ctx,
    workspace: source,
    error: 'Workforce service is unavailable',
    errorCode: 'workforce_unavailable',
    status: 502,
  });
  assertSafeShell(html);
  assert.match(html, /<h1>Move crew<\/h1>/);
  assert.match(html, /role="alert">Workforce is unavailable right now\. Try again\.<\/div>/);
  assert.match(html, /<a class="back" href="\/w\/spaces-gate\/settings">← Spaces Gate<\/a>/);
  assert.match(html, /<a class="btn" href="\/w\/spaces-gate\/crew\/move">Back to move crew<\/a>/);
  assert.match(html, /Move the Workforce crew from Spaces Gate into another workspace\./);
});

test('move result: escapes target and source fields', () => {
  const html = renderCrewMoveResult({
    ctx,
    workspace: { id: 'ws_s', name: '<b>Source</b>', slug: 'src' },
    result: {
      ...result,
      workspace: { id: 'ws_t', name: '<script>alert(9)</script>', slug: 'tgt"><img src=x>' },
    },
  });
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;script&gt;alert\(9\)&lt;\/script&gt;/);
  assert.match(html, /href="\/w\/tgt%22%3E%3Cimg%20src%3Dx%3E"/);
});

test('move CSS: 320px layout assumptions and warning/blocker styles', () => {
  assert.match(SPACES_CSS, /\.banner\.warn\s*\{[^}]*background: #fef3c7/);
  assert.match(SPACES_CSS, /\.move-stayed-list\s*\{[^}]*display: flex[^}]*flex-wrap: wrap/);
  assert.match(SPACES_CSS, /\.move-stayed-list li\s*\{[^}]*min-width: 0[^}]*overflow-wrap: anywhere/);
  assert.match(SPACES_CSS, /\.move-blockers\s*\{[^}]*list-style: none/);
  assert.match(SPACES_CSS, /\.move-blocker\s*\{[^}]*display: flex[^}]*flex-wrap: wrap[^}]*min-width: 0/);
  assert.match(SPACES_CSS, /\.move-blocker-name\s*\{[^}]*overflow-wrap: anywhere|\.move-blocker\s*\{[^}]*overflow-wrap: anywhere/);
  assert.match(SPACES_CSS, /@media \(max-width: 640px\)\s*\{[\s\S]*?\.move-blocker \{ flex-direction: column; align-items: flex-start; \}/);
  assert.match(SPACES_CSS, /@media \(max-width: 360px\)\s*\{[\s\S]*?\.move-stayed-list \{ flex-direction: column; \}/);
  // No move layout rule sets a fixed width wide enough to overflow a 320px viewport.
  assert.doesNotMatch(SPACES_CSS, /\.move-[^{]*\{[^}]*[^-]width:\s*(?:3[0-9]{2}|[4-9][0-9]{2}|[0-9]{4,})px/);
});
