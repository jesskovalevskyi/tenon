// Spaces M0.2 crew copy UI — pure HTML contract tests for spaces/ui.mjs.
// No server or store needed; these assert the markup Bob's routes rely on.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SPACES_CSS,
  renderCrewCopyPage,
  renderCrewCopyResult,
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
  mode: 'copy',
  from_workspace_id: 'ws_source',
  to_workspace_id: 'ws_target',
  name: 'Spaces Gate Crew (copy)',
  counts: { org: 1, teams: 6, positions: 14, employees: 14, reporting_edges: 20, edges_active: 13, edges_ended: 7 },
  source: { employees: 14, teams: 6, positions: 14, reporting_edges: 20, edges_active: 13, edges_ended: 7 },
  target: { has_org: false },
};

const result = {
  ok: true,
  dry_run: false,
  mode: 'copy',
  transfer_id: 'xfer_test_123',
  replayed: false,
  from_workspace_id: 'ws_source',
  to_workspace_id: 'ws_target',
  name: 'Spaces Gate Crew (copy)',
  counts: { org: 1, teams: 6, positions: 14, employees: 14, reporting_edges: 20, edges_active: 13, edges_ended: 7 },
  employees: { total: 14, draft: 14 },
  summary: { version: 1, counts: { teams: 6, employees: 14, draft_employees: 14, reporting_edges: 20 } },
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

test('copy page: target picker excludes current, marks occupied and archived targets disabled', () => {
  const html = renderCrewCopyPage({ ctx, workspace: source, workspaces });
  assertSafeShell(html);
  assert.match(html, /<h1>Copy crew<\/h1>/);
  assert.match(html, /Copy the Workforce crew from Spaces Gate into another workspace\. The source stays unchanged\./);
  assert.match(html, /<a class="back" href="\/w\/spaces-gate\/settings">← Spaces Gate<\/a>/);
  assert.match(html, /<form method="post" action="\/w\/spaces-gate\/crew\/copy" class="form" id="crew-copy-form">/);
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
  assert.match(html, /<input type="radio" id="copy-target-ws_old" name="target_workspace_id" value="ws_old" disabled aria-describedby="copy-target-ws_old-reason">/);
  assert.match(html, /<span class="badge badge-archived" id="copy-target-ws_old-reason">Archived<\/span>/);
  // Open target is selectable and required.
  assert.match(html, /<label class="copy-target" for="copy-target-ws_target">/);
  assert.match(html, /<input type="radio" id="copy-target-ws_target" name="target_workspace_id" value="ws_target" required>/);
  // Optional crew name, preview button and CSRF.
  assert.match(html, /<label for="copy-org-name">New crew name <span class="optional">\(optional\)<\/span><\/label>/);
  assert.match(html, /<input id="copy-org-name" name="name" type="text" value="" maxlength="120" placeholder="Spaces Gate \(copy\)" autocomplete="off">/);
  assert.match(html, /<button type="submit" name="dry_run" value="1" class="btn primary">Preview copy<\/button>/);
  assert.match(html, /name="_csrf" value="csrf-test-token"/);
  assert.match(html, /<meta name="csrf-token" content="csrf-test-token">/);
  // No confirm until a preview exists.
  assert.doesNotMatch(html, /crew-copy-confirm-form/);
  assert.doesNotMatch(html, /Copy crew to /);
});

test('copy page: what stays, what gets copied and warnings are readable before preview', () => {
  const html = renderCrewCopyPage({ ctx, workspace: source, workspaces });
  assert.match(html, /<h2 id="copy-includes-title">What gets copied<\/h2>/);
  assert.match(html, /Org, teams and positions/);
  assert.match(html, /prompts and spec fields copied byte-for-byte/);
  assert.match(html, /Reporting edges/);
  assert.match(html, /<h2 id="copy-stays-title">What stays in Spaces Gate<\/h2>/);
  const stays = html.slice(html.indexOf('id="copy-stays-title"'), html.indexOf('id="copy-warnings-title"'));
  for (const label of ['Tasks', 'Context packs', 'API keys', 'Members', 'Reviews', 'Contracts']) {
    assert.match(stays, new RegExp(`<strong>${label}</strong>`));
  }
  assert.match(html, /<h2 id="copy-warnings-title">Before you copy<\/h2>/);
  assert.match(html, /Copied employees land as <strong>drafts<\/strong>/);
  assert.match(html, /Tasks stay in the source workspace and are not linked to the copied crew\./);
  assert.match(html, /The source crew is not changed\. This is a copy, not a move\./);
});

test('copy page: preview shows 14 employees / 6 teams / 20 reporting edges and confirm', () => {
  const html = renderCrewCopyPage({ ctx, workspace: source, workspaces, preview });
  assertSafeShell(html);
  assert.match(html, /<h2 id="copy-preview-title">Preview: copy to Target Crew<\/h2>/);
  assert.match(html, /Nothing has been copied yet\./);
  // Counts (including edge breakdown and positions).
  assert.match(html, /data-count="employees" aria-label="14 employees"/);
  assert.match(html, /<strong class="copy-count-num">14<\/strong>\s*<span class="copy-count-label">employees<\/span>/);
  assert.match(html, /data-count="teams" aria-label="6 teams"/);
  assert.match(html, /<strong class="copy-count-num">6<\/strong>\s*<span class="copy-count-label">teams<\/span>/);
  assert.match(html, /data-count="edges" aria-label="20 reporting edges"/);
  assert.match(html, /<strong class="copy-count-num">20<\/strong>\s*<span class="copy-count-label">reporting edges<\/span>/);
  assert.match(html, /13 active · 7 ended/);
  assert.match(html, /data-count="positions" aria-label="14 positions"/);
  assert.match(html, /all land as drafts/);
  // Preview selects the previewed target in the picker.
  assert.match(html, /<input type="radio" id="copy-target-ws_target" name="target_workspace_id" value="ws_target" checked required>/);
  // Confirm form carries target, name and CSRF with dry_run=0.
  assert.match(html, /<form method="post" action="\/w\/spaces-gate\/crew\/copy" class="copy-confirm" id="crew-copy-confirm-form">/);
  assert.match(html, /name="target_workspace_id" value="ws_target"/);
  assert.match(html, /name="name" value="Spaces Gate Crew \(copy\)"/);
  assert.match(html, /name="dry_run" value="0"/);
  assert.match(html, /name="action" value="copy"/);
  assert.match(html, /<button type="submit" class="btn primary">Copy crew to Target Crew<\/button>/);
  assert.match(html, /href="\/w\/spaces-gate\/crew\/copy">Change target<\/a>/);
  // What stays and warnings are still shown alongside the preview.
  assert.match(html, /What stays in Spaces Gate/);
  assert.match(html, /Before you copy/);
});

test('copy page: disabled target with an org; all-occupied state disables preview', () => {
  const onlyOccupied = [source, occupied, archived];
  const html = renderCrewCopyPage({ ctx, workspace: source, workspaces: onlyOccupied });
  assertSafeShell(html);
  assert.match(html, /<input type="radio" id="copy-target-ws_occupied" name="target_workspace_id" value="ws_occupied" disabled/);
  assert.match(html, /<button type="submit" name="dry_run" value="1" class="btn primary" disabled>Preview copy<\/button>/);
  assert.match(html, /All your other workspaces already have a crew or are archived\./);
  assert.match(html, /href="\/new">Create a new workspace<\/a>/);
});

test('copy page: preview of an occupied target shows a readable error and no confirm', () => {
  const html = renderCrewCopyPage({
    ctx,
    workspace: source,
    workspaces,
    preview: {
      dry_run: true,
      to_workspace_id: 'ws_occupied',
      counts: preview.counts,
      target: { has_org: true },
    },
  });
  assert.match(html, /That workspace already has a crew\. Pick a different target\./);
  assert.doesNotMatch(html, /crew-copy-confirm-form/);
  assert.match(html, /data-count="employees" aria-label="14 employees"/);
  assert.match(html, /<input type="radio" id="copy-target-ws_occupied" name="target_workspace_id" value="ws_occupied" disabled/);
});

test('copy page: no other workspaces empty state', () => {
  const html = renderCrewCopyPage({ ctx, workspace: source, workspaces: [source] });
  assertSafeShell(html);
  assert.match(html, /<p class="empty-title">No other workspaces<\/p>/);
  assert.match(html, /You need a second workspace to copy this crew into\./);
  assert.match(html, /<a class="btn" href="\/new">Create workspace<\/a>/);
  assert.match(html, /<button type="submit" name="dry_run" value="1" class="btn primary" disabled>Preview copy<\/button>/);
});

test('copy page: error states are readable and preserve the chosen target and name', () => {
  const base = {
    ctx,
    workspace: source,
    workspaces,
    values: { target_workspace_id: 'ws_target', name: 'My copied crew' },
  };

  const hasOrg = renderCrewCopyPage({
    ...base,
    values: { target_workspace_id: 'ws_occupied', name: 'My copied crew' },
    error: 'Target workspace already has a Workforce org',
    errorCode: 'target_has_org',
    status: 409,
  });
  assert.match(hasOrg, /role="alert">That workspace already has a crew\. Pick a different target\.<\/div>/);
  assert.match(hasOrg, /<input type="radio" id="copy-target-ws_occupied" name="target_workspace_id" value="ws_occupied" disabled/);
  assert.match(hasOrg, /value="My copied crew"/);
  assert.doesNotMatch(hasOrg, /crew-copy-confirm-form/);

  const forbidden = renderCrewCopyPage({ ...base, error: 'Only workspace owners or admins can copy a crew', errorCode: 'forbidden', status: 403 });
  assert.match(forbidden, /role="alert">Only workspace owners or admins can copy a crew\.<\/div>/);

  const notFound = renderCrewCopyPage({ ...base, error: 'Not found', errorCode: 'not_found', status: 404 });
  assert.match(notFound, /role="alert">That workspace isn&#39;t available\. Pick another target\.<\/div>/);

  const archivedErr = renderCrewCopyPage({ ...base, error: 'Source workspace is archived', errorCode: 'workspace_archived', status: 409 });
  assert.match(archivedErr, /role="alert">Archived workspaces can&#39;t copy or receive a crew\.<\/div>/);

  const unavailable = renderCrewCopyPage({ ...base, error: 'Workforce service is unavailable', errorCode: 'workforce_unavailable', status: 502 });
  assert.match(unavailable, /role="alert">Workforce is unavailable right now\. Try again\.<\/div>/);

  const csrfErr = renderCrewCopyPage({ ...base, error: 'Invalid CSRF token', errorCode: 'csrf', status: 403 });
  assert.match(csrfErr, /role="alert">Your session expired\. Reload the page and try again\.<\/div>/);

  const mismatch = renderCrewCopyPage({ ...base, error: 'to_workspace_id does not match the path workspace', errorCode: 'workspace_mismatch', status: 400 });
  assert.match(mismatch, /The selected target didn&#39;t match the request\. Try again\./);

  // Error objects with a code work without an explicit errorCode argument.
  const fromObject = renderCrewCopyPage({
    ...base,
    error: { code: 'target_has_org', message: 'Target workspace already has a Workforce org' },
    status: 409,
  });
  assert.match(fromObject, /That workspace already has a crew\. Pick a different target\./);

  // An unknown error string is shown escaped rather than swallowed.
  const unknown = renderCrewCopyPage({ ...base, error: 'Something odd <b>happened</b>', status: 400 });
  assert.match(unknown, /Something odd &lt;b&gt;happened&lt;\/b&gt;/);
});

test('copy page: top-level csrf works without ctx and the CSRF field is in the form', () => {
  const html = renderCrewCopyPage({ workspace: source, workspaces, csrf: 'top-level-csrf' });
  assertSafeShell(html);
  assert.match(html, /<meta name="csrf-token" content="top-level-csrf">/);
  assert.match(html, /<form method="post" action="\/w\/spaces-gate\/crew\/copy" class="form" id="crew-copy-form">\s*<input type="hidden" name="_csrf" value="top-level-csrf">/);
});

test('copy page: accepts the {workspaces} API wrapper and defaults the crew name', () => {
  const html = renderCrewCopyPage({ ctx, workspace: source, workspaces: { workspaces: [source, target] } });
  assert.deepEqual(radioValues(html), ['ws_target']);
  assert.match(html, /placeholder="Spaces Gate \(copy\)"/);
  assert.match(html, /Leave blank to use “Spaces Gate \(copy\)”\./);
});

test('copy page: escapes workspace names, slugs, values and errors', () => {
  const evilSource = { id: 'ws_src', name: '<img src=x onerror=alert(1)>', slug: 'src"><b>', role: 'owner' };
  const evilTarget = { id: 'ws_tgt', name: '<script>alert(2)</script>', slug: 'tgt" onmouseover="x', role: 'owner' };
  const html = renderCrewCopyPage({
    ctx,
    workspace: evilSource,
    workspaces: [evilSource, evilTarget],
    values: { target_workspace_id: 'ws_tgt', name: '"><script>alert(3)</script>' },
    error: '<script>alert(4)</script>',
  });
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;script&gt;alert\(2\)&lt;\/script&gt;/);
  assert.match(html, /&lt;script&gt;alert\(4\)&lt;\/script&gt;/);
  assert.match(html, /value="&quot;&gt;&lt;script&gt;alert\(3\)&lt;\/script&gt;"/);
  assert.match(html, /id="copy-target-ws_tgt"/);
});

test('copy result: counts, draft note, transfer id and link to the new workspace', () => {
  const html = renderCrewCopyResult({ ctx, workspace: source, workspaces, result });
  assertSafeShell(html);
  assert.match(html, /<h1>Crew copied<\/h1>/);
  assert.match(html, /The crew from Spaces Gate is now in Target Crew\./);
  assert.match(html, /<div class="banner ok" role="status">Crew copied to Target Crew\.<\/div>/);
  assert.match(html, /data-count="employees" aria-label="14 employees"/);
  assert.match(html, /data-count="teams" aria-label="6 teams"/);
  assert.match(html, /data-count="edges" aria-label="20 reporting edges"/);
  assert.match(html, /14 drafts/);
  assert.match(html, /All 14 employees are drafts in Target Crew\./);
  assert.match(html, /Transfer ID: <code>xfer_test_123<\/code>/);
  assert.match(html, /<a class="btn primary" href="\/w\/target-crew">Open Target Crew<\/a>/);
  assert.match(html, /<a class="btn" href="\/w\/spaces-gate\/crew\/copy">Copy another crew<\/a>/);
  assert.match(html, /<a class="btn" href="\/">Your workspaces<\/a>/);
  // Source stays list is still shown so the user knows what was left behind.
  assert.match(html, /What stays in Spaces Gate/);
  assert.match(html, /<strong>Reviews<\/strong>/);
});

test('copy page: result state renders the same result page', () => {
  const page = renderCrewCopyPage({ ctx, workspace: source, workspaces, result });
  const direct = renderCrewCopyResult({ ctx, workspace: source, workspaces, result });
  assert.equal(page, direct);
  assert.match(page, /<h1>Crew copied<\/h1>/);
  assert.match(page, /href="\/w\/target-crew">Open Target Crew<\/a>/);
});

test('copy result: resolves the target from result.workspace or workspaces by id', () => {
  const fromWorkspace = renderCrewCopyResult({
    ctx,
    workspace: source,
    result: { ...result, workspace: { id: 'ws_other', name: 'Other Crew', slug: 'other-crew' } },
  });
  assert.match(fromWorkspace, /href="\/w\/other-crew">Open Other Crew<\/a>/);

  const fromId = renderCrewCopyResult({
    ctx,
    workspace: source,
    workspaces,
    result: { ...result, workspace: undefined, to_workspace_id: 'ws_target' },
  });
  assert.match(fromId, /href="\/w\/target-crew">Open Target Crew<\/a>/);

  const replayed = renderCrewCopyResult({ ctx, workspace: source, workspaces, result: { ...result, replayed: true } });
  assert.match(replayed, /This copy was already completed; showing the existing result\./);
});

test('copy result: error state points back to the copy page', () => {
  const html = renderCrewCopyResult({
    ctx,
    workspace: source,
    error: 'Workforce service is unavailable',
    errorCode: 'workforce_unavailable',
    status: 502,
  });
  assertSafeShell(html);
  assert.match(html, /<h1>Copy crew<\/h1>/);
  assert.match(html, /role="alert">Workforce is unavailable right now\. Try again\.<\/div>/);
  assert.match(html, /<a class="btn" href="\/w\/spaces-gate\/crew\/copy">Back to copy crew<\/a>/);
});

test('copy result: escapes target and source fields', () => {
  const html = renderCrewCopyResult({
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

test('copy CSS: 320px layout assumptions (wrap, stack, no fixed widths)', () => {
  assert.match(SPACES_CSS, /\.copy-targets\s*\{[^}]*min-width: 0/);
  assert.match(SPACES_CSS, /\.copy-target\s*\{[^}]*display: flex[^}]*flex-wrap|\.copy-target\s*\{[^}]*display: flex/);
  assert.match(SPACES_CSS, /\.copy-target-body\s*\{[^}]*min-width: 0/);
  assert.match(SPACES_CSS, /\.copy-target-meta\s*\{[^}]*flex-wrap: wrap[^}]*min-width: 0/);
  assert.match(SPACES_CSS, /\.copy-counts\s*\{[^}]*grid-template-columns: repeat\(auto-fit, minmax\(min\(140px, 100%\), 1fr\)\)/);
  assert.match(SPACES_CSS, /\.copy-count\s*\{[^}]*min-width: 0/);
  assert.match(SPACES_CSS, /\.copy-panel\s*\{[^}]*min-width: 0/);
  assert.match(SPACES_CSS, /@media \(max-width: 640px\)\s*\{[\s\S]*?\.copy-counts \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  assert.match(SPACES_CSS, /@media \(max-width: 640px\)\s*\{[\s\S]*?\.copy-actions \{ flex-direction: column; align-items: stretch; \}/);
  assert.match(SPACES_CSS, /@media \(max-width: 640px\)\s*\{[\s\S]*?\.copy-actions \.btn \{ width: 100%; \}/);
  assert.match(SPACES_CSS, /@media \(max-width: 360px\)/);
  assert.match(SPACES_CSS, /html, body \{ max-width: 100%; overflow-x: hidden; \}/);
  assert.match(SPACES_CSS, /body \{[^}]*overflow-wrap: anywhere;/);
  // No copy layout rule sets a fixed width wide enough to overflow a 320px viewport.
  assert.doesNotMatch(SPACES_CSS, /\.copy-[^{]*\{[^}]*[^-]width:\s*(?:3[0-9]{2}|[4-9][0-9]{2}|[0-9]{4,})px/);
  // Long names wrap instead of pushing the picker wide.
  assert.match(SPACES_CSS, /\.copy-target-name \{[^}]*overflow-wrap: anywhere/);
});
