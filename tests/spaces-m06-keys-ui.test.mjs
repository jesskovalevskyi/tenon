// Spaces M0.6 keys cutover UI: the Spaces /w/:slug/settings/keys page renders
// tenon's API-keys parity (list, create with label, new key shown once, revoke),
// archived/purging/member read-only states, and overview/settings keys links
// point at the Spaces route for owner/admin while Workforce stays external.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SPACES_CSS,
  renderKeysPage,
  renderWorkspaceOverviewPage,
  renderSettingsPage,
} from '../spaces/ui.mjs';

const ctx = {
  user: { email: 'kit@example.com', name: 'Kit' },
  csrf: 'csrf-test-token',
  urls: { tenon: 'https://tenon.example.test', workforce: 'https://crew.example.test' },
};
const ownerWs = { id: 'ws_alpha', name: 'Alpha', slug: 'alpha', role: 'owner' };
const adminWs = { ...ownerWs, role: 'admin' };
const memberWs = { ...ownerWs, role: 'member' };

const activeKey = {
  id: 'key_active',
  prefix: 'tnn_abc',
  label: 'chief-of-staff',
  created_by: 'kit@example.com',
  created_at: '2026-12-28T10:00:00.000Z',
  last_used_at: '2026-12-29T11:30:00.000Z',
  revoked_at: null,
};
const revokedKey = {
  id: 'key_revoked',
  prefix: 'tnn_def',
  label: 'old-bot',
  created_by: 'kit@example.com',
  created_at: '2026-12-20T09:00:00.000Z',
  last_used_at: null,
  revoked_at: '2026-12-27T12:00:00.000Z',
};

function assertSafeShell(html) {
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(html, /<img src="\/logo\.svg"/);
  assert.doesNotMatch(html, /<link[^>]+rel="stylesheet"/i);
  assert.doesNotMatch(html, /<script[^>]+src=["']https?:/i);
  assert.match(html, /:focus-visible/);
  assert.match(html, /@media \(max-width: 640px\)/);
  assert.doesNotMatch(html, /\sstyle="/);
}

test('keys page: owner sees parity header, create form, key table and revoke forms', () => {
  const html = renderKeysPage({ ctx, workspace: ownerWs, keys: [activeKey, revokedKey] });
  assertSafeShell(html);
  assert.match(html, /<title>API keys — Tenon Spaces<\/title>/);
  assert.match(html, /<h1>API keys<\/h1>/);
  assert.match(html, /href="\/w\/alpha\/settings">← Workspace settings<\/a>/);
  // Sub line names the workspace, bearer attribution and the onboarding doc.
  assert.match(html, /Workspace Alpha · agents use <code>Authorization: Bearer &lt;key&gt;<\/code>/);
  assert.match(html, /writes are attributed to <code>key:&lt;prefix&gt;<\/code>/);
  assert.match(html, /<a href="https:\/\/tenon\.example\.test\/agents\.md">\/agents\.md<\/a>/);
  // Create form: POST to the Spaces route, CSRF, required label max 100.
  assert.match(html, /<form method="post" action="\/w\/alpha\/settings\/keys" class="form key-create-form" id="create-key-form">/);
  assert.match(html, /<input type="hidden" name="_csrf" value="csrf-test-token">/);
  assert.match(html, /<label for="key-label">Key label<\/label>/);
  assert.match(html, /id="key-label" name="label" type="text" required maxlength="100"/);
  assert.match(html, /<button type="submit" class="btn primary">Create key<\/button>/);
  // Table columns match tenon's keys page.
  assert.match(html, /<table class="keys-table">/);
  for (const heading of ['Prefix', 'Label', 'Created by', 'Created', 'Last used', 'Status']) {
    assert.match(html, new RegExp(`<th scope="col">${heading}</th>`));
  }
  // Active key row.
  assert.match(html, /<td><code>tnn_abc<\/code><\/td>/);
  assert.match(html, /<td>chief-of-staff<\/td>/);
  assert.match(html, /<td>kit@example\.com<\/td>/);
  assert.match(html, /<td>2026-12-28 10:00 UTC<\/td>/);
  assert.match(html, /<td>2026-12-29 11:30 UTC<\/td>/);
  assert.match(html, /<td>active<\/td>/);
  assert.match(html, /<form method="post" action="\/w\/alpha\/settings\/keys\/key_active\/revoke" class="key-revoke-form">/);
  assert.match(html, /<button type="submit" class="btn danger" aria-label="Revoke key chief-of-staff">Revoke<\/button>/);
  // Revoked key row: status carries the revoked time and no revoke form.
  assert.match(html, /<td>revoked 2026-12-27 12:00 UTC<\/td>/);
  assert.doesNotMatch(html, /\/w\/alpha\/settings\/keys\/key_revoked\/revoke/);
  // Two revoke forms only (one active key, one create form).
  assert.equal((html.match(/class="key-revoke-form"/g) || []).length, 1);
});

test('keys page: created key banner is shown once and only when createdKey is passed', () => {
  const created = renderKeysPage({
    ctx,
    workspace: ownerWs,
    keys: [activeKey],
    createdKey: 'tnn_secret_one_time_value',
  });
  assert.match(created, /id="new-api-key-banner" role="status"/);
  assert.match(created, /New API key \(shown once — copy it now\):/);
  assert.match(created, /<pre class="key-secret">tnn_secret_one_time_value<\/pre>/);

  const plain = renderKeysPage({ ctx, workspace: ownerWs, keys: [activeKey] });
  assert.doesNotMatch(plain, /id="new-api-key-banner"/);
  assert.doesNotMatch(plain, /tnn_secret_one_time_value/);
});

test('keys page: prefill label autofocuses and errors render a clear banner', () => {
  const prefilled = renderKeysPage({
    ctx,
    workspace: ownerWs,
    keys: [],
    prefillLabel: 'my-agent',
  });
  assert.match(prefilled, /value="my-agent" autofocus>/);

  const invalid = renderKeysPage({
    ctx,
    workspace: ownerWs,
    keys: [],
    error: 'invalid_label',
  });
  assert.match(invalid, /<div class="banner err" role="alert">Enter a key label \(100 characters or fewer\)\.<\/div>/);

  const explicit = renderKeysPage({
    ctx,
    workspace: ownerWs,
    keys: [],
    error: 'Could not reach the tenon service.',
  });
  assert.match(explicit, /<div class="banner err" role="alert">Could not reach the tenon service\.<\/div>/);
});

test('keys page: empty state and no keys table', () => {
  const html = renderKeysPage({ ctx, workspace: ownerWs, keys: [] });
  assert.match(html, /id="keys-empty"/);
  assert.match(html, /No API keys yet/);
  assert.doesNotMatch(html, /<table class="keys-table">/);
  // The create form is still available in the empty state.
  assert.match(html, /id="create-key-form"/);
});

test('keys page: archived and purging workspaces are read-only', () => {
  const archived = renderKeysPage({
    ctx,
    workspace: { ...ownerWs, archived_at: '2026-12-28T00:00:00.000Z' },
    keys: [activeKey],
  });
  assert.match(archived, /class="banner archived" role="status">/);
  assert.match(archived, /This workspace is archived\./);
  assert.doesNotMatch(archived, /id="create-key-form"/);
  assert.doesNotMatch(archived, /class="key-revoke-form"/);
  assert.match(archived, /<td>active<\/td>/);

  const purging = renderKeysPage({
    ctx,
    workspace: { ...ownerWs, purging_at: '2026-12-28T00:00:00.000Z' },
    keys: [activeKey],
  });
  assert.match(purging, /id="keys-purging-notice"/);
  assert.match(purging, /This workspace is already being purged\. API keys are read-only\./);
  assert.doesNotMatch(purging, /id="create-key-form"/);
  assert.doesNotMatch(purging, /class="key-revoke-form"/);
});

test('keys page: member/no-admin sees a read-only list and no manage controls', () => {
  const html = renderKeysPage({ ctx, workspace: memberWs, keys: [activeKey, revokedKey] });
  assert.match(html, /id="keys-forbidden-notice"/);
  assert.match(html, /Only workspace owners or admins can manage API keys\./);
  assert.doesNotMatch(html, /id="create-key-form"/);
  assert.doesNotMatch(html, /class="key-revoke-form"/);
  assert.doesNotMatch(html, /\/w\/alpha\/settings\/keys\/key_active\/revoke/);
  // Read-only list is still rendered.
  assert.match(html, /<code>tnn_abc<\/code>/);
  assert.match(html, /<code>tnn_def<\/code>/);
});

test('keys page: admin can create and revoke active keys; ctx.base is honoured', () => {
  const html = renderKeysPage({
    ctx: { ...ctx, base: '/w/alpha' },
    workspace: adminWs,
    keys: [activeKey],
  });
  assert.match(html, /action="\/w\/alpha\/settings\/keys"/);
  assert.match(html, /action="\/w\/alpha\/settings\/keys\/key_active\/revoke"/);
  assert.match(html, /id="create-key-form"/);
  assert.match(html, /class="key-revoke-form"/);
});

test('keys page: flash and escaping are safe', () => {
  const html = renderKeysPage({
    ctx,
    workspace: ownerWs,
    keys: [{ ...activeKey, label: '<script>alert(1)</script>' }],
    flash: 'key_created',
  });
  assert.match(html, /<div class="banner ok" role="status">API key created\.<\/div>/);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('overview and settings keys links point at the Spaces route for owner/admin; member sees none', () => {
  for (const ws of [ownerWs, adminWs]) {
    for (const html of [
      renderWorkspaceOverviewPage({ ctx, workspace: ws }),
      renderSettingsPage({ ctx, workspace: ws }),
    ]) {
      assert.match(html, /id="api-keys-section"/);
      assert.match(html, /id="tenon-keys-link" href="\/w\/alpha\/settings\/keys"/);
      assert.match(html, /id="workforce-keys-link" href="https:\/\/crew\.example\.test\/w\/alpha\/keys"/);
    }
  }
  for (const html of [
    renderWorkspaceOverviewPage({ ctx, workspace: memberWs }),
    renderSettingsPage({ ctx, workspace: memberWs }),
  ]) {
    assert.doesNotMatch(html, /id="api-keys-section"/);
    assert.doesNotMatch(html, /\/settings\/keys/);
  }
});

test('keys page CSS: wrapping table and 360px create form', () => {
  assert.match(SPACES_CSS, /\.table-wrap \{[^}]*overflow-x: auto/);
  assert.match(SPACES_CSS, /\.keys-table \{[^}]*min-width: 640px/);
  assert.match(SPACES_CSS, /\.key-created pre \{[^}]*white-space: pre-wrap/);
  const narrow = SPACES_CSS.slice(SPACES_CSS.indexOf('@media (max-width: 640px)'));
  assert.match(narrow, /\.key-create-form \{ flex-direction: column; align-items: stretch; \}/);
  assert.match(narrow, /\.key-create-form \.btn \{ width: 100%; \}/);
});
