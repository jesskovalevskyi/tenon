// Spaces M0.1 UI — pure HTML contract tests for spaces/ui.mjs.
// No server or store needed; these assert the markup a user and Bob's routes rely on.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  SPACES_CSS,
  PAGE_CSS,
  SPACES_UI_SCRIPT_BODY,
  SPACES_UI_SCRIPT_SHA256,
  TENON_LOGIN_URL,
  renderWorkspacesPage,
  renderCreateWorkspacePage,
  renderSettingsPage,
  renderMessagePage,
  renderLoginRedirectPage,
  loginRedirectUrl,
  suggestSlug,
} from '../spaces/ui.mjs';

const ctx = {
  user: { email: 'kit@example.com', name: 'Kit' },
  csrf: 'csrf-test-token',
};

function assertSafeShell(html) {
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  // Host-only assets; no third-party fonts/scripts.
  assert.match(html, /<img src="\/logo\.svg"/);
  assert.match(html, /<link rel="icon" href="\/favicon\.svg"/);
  assert.match(html, /<link rel="icon" href="\/favicon\.ico"/);
  assert.match(html, /<link rel="apple-touch-icon" href="\/apple-touch-icon\.png"/);
  assert.doesNotMatch(html, /fonts\.googleapis|fonts\.gstatic|use\.typekit/i);
  assert.doesNotMatch(html, /<link[^>]+rel="stylesheet"/i);
  assert.doesNotMatch(html, /<script[^>]+src=["']https?:/i);
  assert.doesNotMatch(html, /<img[^>]+src=["']https?:/i);
  // Inline CSS is present, including focus rings and the narrow layout.
  assert.match(html, /<style>/);
  assert.match(html, /:focus-visible/);
  assert.match(html, /@media \(max-width: 640px\)/);
  // House style: no inline style attributes in our markup.
  assert.doesNotMatch(html, /\sstyle="/);
}

test('shell: header, product switcher and host-only assets', () => {
  const html = renderWorkspacesPage({ ctx, workspaces: [] });
  assertSafeShell(html);
  assert.match(html, /<header class="site-header">/);
  assert.match(html, /aria-label="Tenon Spaces home"/);
  assert.match(html, /<span class="brand-product">Spaces<\/span>/);
  assert.match(html, /<details class="product-menu">/);
  assert.match(html, /<summary class="product-toggle">Products<\/summary>/);
  assert.match(html, /href="https:\/\/tasks\.tenon\.page">Tasks<\/a>/);
  assert.match(html, /href="https:\/\/flows\.tenon\.page">Flows<\/a>/);
  assert.match(html, /href="https:\/\/crew\.tenon\.page">Crew<\/a>/);
  assert.match(html, /href="https:\/\/spaces\.tenon\.page" aria-current="page">Spaces<\/a>/);
  assert.match(html, /href="https:\/\/context4\.tenon\.page">Context<\/a>/);
  const panel = /<div class="product-panel">([\s\S]*?)<\/div>/.exec(html);
  assert.ok(panel, 'product panel present');
  const labels = [...panel[1].matchAll(/>([^<]+)<\/a>/g)].map((m) => m[1].trim());
  assert.deepEqual(labels, ['Tasks', 'Flows', 'Crew', 'Spaces', 'Context']);
  assert.doesNotMatch(panel[1], /Current/);
  assert.match(html, /<nav class="site-tabs" aria-label="Primary">/);
  assert.match(html, /<a href="\/" aria-current="page">Workspaces<\/a>/);
  assert.match(html, /kit@example\.com/);
  assert.match(html, /name="_csrf" value="csrf-test-token"/);
});

test('shell: page CSS is exported for reuse', () => {
  assert.equal(typeof SPACES_CSS, 'string');
  assert.equal(PAGE_CSS, SPACES_CSS);
  assert.match(SPACES_CSS, /\.site-header/);
  assert.match(SPACES_CSS, /\.product-menu/);
  assert.match(SPACES_CSS, /min-height: 44px/);
});

test('workspaces page: name, slug, role, service badges placeholder and create button', () => {
  const html = renderWorkspacesPage({
    ctx,
    workspaces: [
      { id: 'ws_alpha', name: 'Alpha Workspace', slug: 'alpha', role: 'owner' },
      { id: 'ws_beta', name: 'Beta Workspace', slug: 'beta', role: 'member', services: [{ service: 'tasks', status: '12 goals' }, 'workforce'] },
    ],
  });
  assertSafeShell(html);
  assert.match(html, /<h1>Your workspaces<\/h1>/);
  assert.match(html, /Signed in as kit@example\.com/);
  assert.match(html, /href="\/new"[^>]*>Create workspace<\/a>/);
  assert.match(html, /<ul class="ws-list">/);
  assert.match(html, /href="\/w\/alpha">Alpha Workspace<\/a>/);
  assert.match(html, /<code class="ws-slug">alpha<\/code>/);
  assert.match(html, /class="badge role-owner">owner<\/span>/);
  assert.match(html, /href="\/w\/beta">Beta Workspace<\/a>/);
  assert.match(html, /class="badge role-member">member<\/span>/);
  // Placeholder badges when service usage is not wired yet.
  assert.match(html, /class="service-badge is-placeholder"/);
  assert.match(html, /Tasks<span class="sr-only"> usage not available yet<\/span>/);
  // Real service entries when the API provides them.
  assert.match(html, /class="service-badge">Tasks <span class="service-status">12 goals<\/span><\/span>/);
  assert.match(html, /class="service-badge">Workforce<\/span>/);
});

test('workspaces page: accepts the {workspaces} API wrapper', () => {
  const html = renderWorkspacesPage({
    ctx,
    workspaces: { workspaces: [{ id: 'ws_one', name: 'One', slug: 'one', role: 'admin' }] },
  });
  assert.match(html, /href="\/w\/one">One<\/a>/);
  assert.match(html, /class="badge role-admin">admin<\/span>/);
});

test('workspaces page: empty state', () => {
  const html = renderWorkspacesPage({ ctx, workspaces: [] });
  assertSafeShell(html);
  assert.match(html, /<div class="empty">/);
  assert.match(html, /No workspaces yet/);
  assert.match(html, /Create your first workspace/);
  assert.doesNotMatch(html, /<ul class="ws-list">/);
});

test('workspaces page: escapes workspace fields', () => {
  const html = renderWorkspacesPage({
    ctx,
    workspaces: [{ id: 'ws_x', name: '<script>alert(1)</script>', slug: 'x', role: 'owner"><b>' }],
  });
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /role-owner"><b>/);
});

test('workspaces page: archived badge when archived_at is present', () => {
  const html = renderWorkspacesPage({
    ctx,
    workspaces: [{ id: 'ws_old', name: 'Old', slug: 'old', role: 'owner', archived_at: '2026-12-27T00:00:00Z' }],
  });
  assert.match(html, /class="badge badge-archived">Archived<\/span>/);
});

test('create page: name + slug form wired to POST /api/workspaces', () => {
  const html = renderCreateWorkspacePage({ ctx });
  assertSafeShell(html);
  assert.match(html, /<h1>Create workspace<\/h1>/);
  assert.match(html, /<form method="post" action="\/new" class="form" id="create-workspace-form" data-suggest-slug data-api="\/api\/workspaces" data-api-method="POST"/);
  assert.match(html, /<label for="workspace-name">Workspace name<\/label>/);
  assert.match(html, /<input id="workspace-name" name="name" type="text" value="" required maxlength="100"/);
  assert.match(html, /<label for="workspace-slug">Workspace slug<\/label>/);
  assert.match(html, /<input id="workspace-slug" name="slug" type="text" value="" required maxlength="63" pattern="\[a-z0-9\]\[a-z0-9-\]\*"/);
  assert.match(html, /autocapitalize="none" autocorrect="off" spellcheck="false"/);
  assert.match(html, /Suggested from the name/);
  assert.match(html, /name="_csrf" value="csrf-test-token"/);
  assert.match(html, /<button type="submit" class="btn primary">Create workspace<\/button>/);
  assert.match(html, /href="\/">Cancel<\/a>/);
});

test('create page: duplicate slug 409 state', () => {
  const html = renderCreateWorkspacePage({
    ctx,
    values: { name: 'Alpha', slug: 'alpha' },
    error: 'slug already taken',
    errorCode: 'slug_taken',
    status: 409,
  });
  assert.match(html, /role="alert">slug already taken<\/div>/);
  assert.match(html, /id="workspace-slug"[^>]*aria-invalid="true"/);
  assert.match(html, /id="workspace-slug-error" data-error-for="slug" role="alert">That slug is already taken\. Choose another\.<\/p>/);
  assert.match(html, /value="Alpha"/);
  assert.match(html, /value="alpha"/);
});

test('create page: bad slug 400 state', () => {
  const html = renderCreateWorkspacePage({
    ctx,
    values: { name: 'Alpha', slug: 'Bad Slug' },
    error: 'Workspace slug must match ^[a-z0-9][a-z0-9-]*$',
    errorCode: 'invalid_slug',
    status: 400,
  });
  assert.match(html, /id="workspace-slug"[^>]*aria-invalid="true"/);
  assert.match(html, /Use lowercase letters, digits and hyphens; start with a letter or digit\./);
  assert.match(html, /value="Bad Slug"/);
});

test('create page: fieldErrors override and name error', () => {
  const html = renderCreateWorkspacePage({
    ctx,
    values: { name: '', slug: '' },
    errorCode: 'invalid_name',
    status: 400,
    fieldErrors: { name: 'Workspace name is required', slug: 'Pick a slug' },
  });
  assert.match(html, /id="workspace-name"[^>]*aria-invalid="true"/);
  assert.match(html, /data-error-for="name" role="alert">Workspace name is required<\/p>/);
  assert.match(html, /data-error-for="slug" role="alert">Pick a slug<\/p>/);
});

test('settings page: rename name and slug, wired to PATCH /api/workspaces/:id', () => {
  const html = renderSettingsPage({
    ctx,
    workspace: { id: 'ws_alpha', name: 'Alpha', slug: 'alpha', role: 'owner' },
  });
  assertSafeShell(html);
  assert.match(html, /href="\/">Workspaces<\/a>/);
  assert.match(html, /href="\/w\/alpha\/settings" aria-current="page">Settings<\/a>/);
  assert.match(html, /<h1>Workspace settings<\/h1>/);
  assert.match(html, /<form method="post" action="\/w\/alpha\/settings" class="form" id="workspace-settings-form" data-api="\/api\/workspaces\/ws_alpha" data-api-method="PATCH"/);
  assert.match(html, /value="Alpha"/);
  assert.match(html, /value="alpha"/);
  assert.match(html, /Changing the slug changes the workspace URL\. Existing links to the old slug will stop working\./);
  assert.match(html, /<button type="submit" class="btn primary">Save changes<\/button>/);
});

test('settings page: duplicate slug 409 and bad slug 400 states preserve submitted values', () => {
  const taken = renderSettingsPage({
    ctx,
    workspace: { id: 'ws_alpha', name: 'Alpha', slug: 'alpha', role: 'owner' },
    values: { name: 'Alpha Two', slug: 'taken' },
    error: 'slug already taken',
    errorCode: 'slug_taken',
    status: 409,
  });
  assert.match(taken, /id="workspace-slug"[^>]*aria-invalid="true"/);
  assert.match(taken, /That slug is already taken\. Choose another\./);
  assert.match(taken, /value="Alpha Two"/);
  assert.match(taken, /value="taken"/);
  // The form still posts to the current workspace URL.
  assert.match(taken, /action="\/w\/alpha\/settings"/);

  const bad = renderSettingsPage({
    ctx,
    workspace: { id: 'ws_alpha', name: 'Alpha', slug: 'alpha', role: 'owner' },
    values: { name: 'Alpha', slug: 'BAD' },
    error: 'invalid slug',
    errorCode: 'invalid_slug',
    status: 400,
  });
  assert.match(bad, /id="workspace-slug"[^>]*aria-invalid="true"/);
  assert.match(bad, /Use lowercase letters, digits and hyphens/);
});

test('settings page: no data-api when workspace id is absent (native form fallback)', () => {
  const html = renderSettingsPage({ ctx, workspace: { name: 'Alpha', slug: 'alpha', role: 'owner' } });
  assert.match(html, /data-api="" data-api-method="PATCH"/);
});

test('message page renders a safe shell and back link', () => {
  const html = renderMessagePage({ ctx, title: 'Not found', message: 'No such workspace.', link: '/', linkLabel: 'Your workspaces' });
  assertSafeShell(html);
  assert.match(html, /<h1>Not found<\/h1>/);
  assert.match(html, /No such workspace\./);
  assert.match(html, /href="\/">Your workspaces<\/a>/);
});

test('login: redirects to tenon.page login', () => {
  assert.equal(TENON_LOGIN_URL, 'https://tenon.page/login');
  assert.equal(loginRedirectUrl(), 'https://tenon.page/login');
  assert.equal(
    loginRedirectUrl({ returnTo: '/w/alpha/settings' }),
    'https://tenon.page/login?redirect_to=%2Fw%2Falpha%2Fsettings',
  );
  // External or protocol-relative return paths are ignored.
  assert.equal(loginRedirectUrl({ returnTo: '//evil.example' }), 'https://tenon.page/login');
  assert.equal(loginRedirectUrl({ returnTo: 'https://evil.example' }), 'https://tenon.page/login');
  assert.equal(loginRedirectUrl({ returnTo: '/w/../evil' }), 'https://tenon.page/login');

  const html = renderLoginRedirectPage({ ctx });
  assert.match(html, /<meta http-equiv="refresh" content="0;url=https:\/\/tenon\.page\/login">/);
  assert.match(html, /href="https:\/\/tenon\.page\/login"/);
});

test('slug suggestion matches the slug rule', () => {
  assert.equal(suggestSlug('My Cool Workspace!'), 'my-cool-workspace');
  assert.equal(suggestSlug('  --Hello__World--  '), 'hello-world');
  assert.equal(suggestSlug('Café Crew'), 'cafe-crew');
  assert.equal(suggestSlug('---'), '');
  assert.equal(suggestSlug(''), '');
  const long = suggestSlug(`${'a'.repeat(60)}-tail`);
  assert.equal(long.length, 63);
  assert.doesNotMatch(long, /-$/);
  assert.match(long, /^[a-z0-9][a-z0-9-]*$/);
});

test('inline UI script parses and hashes for CSP', () => {
  assert.doesNotThrow(() => new vm.Script(SPACES_UI_SCRIPT_BODY));
  assert.match(SPACES_UI_SCRIPT_BODY, /data-suggest-slug/);
  assert.match(SPACES_UI_SCRIPT_BODY, /data-api/);
  assert.match(SPACES_UI_SCRIPT_BODY, /slug_taken/);
  assert.match(SPACES_UI_SCRIPT_BODY, /Escape/);
  assert.equal(typeof SPACES_UI_SCRIPT_SHA256, 'string');
  assert.ok(SPACES_UI_SCRIPT_SHA256.length > 20);
});

test('ctx.scriptSrc uses a host-only script path when provided', () => {
  const html = renderWorkspacesPage({ ctx: { ...ctx, scriptSrc: '/assets/spaces-ui.js' }, workspaces: [] });
  assert.match(html, /<script src="\/assets\/spaces-ui\.js" defer><\/script>/);
  assert.doesNotMatch(html, /data-suggest-slug/);
  // Absolute URLs are ignored in favour of the inline script.
  const external = renderWorkspacesPage({ ctx: { ...ctx, scriptSrc: 'https://cdn.example/x.js' }, workspaces: [] });
  assert.doesNotMatch(external, /cdn\.example/);
  assert.match(external, /<script>\(function \(\)/);
});
