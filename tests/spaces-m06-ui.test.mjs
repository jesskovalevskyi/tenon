// Spaces M0.6 UI: settings danger zone — export POST download, purge confirmation
// (typed slug, "I have exported", delete-now for non-archived workspaces,
// re-auth link), error states and the 320px layout.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { SPACES_CSS, SPACES_UI_SCRIPT_BODY, renderSettingsPage } from '../spaces/ui.mjs';

const ctx = {
  user: { email: 'kit@example.com', name: 'Kit' },
  csrf: 'csrf-test-token',
};

const ownerWs = { id: 'ws_alpha', name: 'Alpha', slug: 'alpha', role: 'owner' };
const archivedOwnerWs = {
  id: 'ws_alpha', name: 'Alpha', slug: 'alpha', role: 'owner',
  archived_at: '2026-12-28T00:00:00.000Z',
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

test('settings: owner sees export, permanent-purge copy and disabled purge button', () => {
  const html = renderSettingsPage({ ctx, workspace: ownerWs });
  assertSafeShell(html);
  // Export link for owner/admin.
  assert.match(html, /id="export-workspace-section"/);
  assert.match(html, /id="export-workspace-button" data-export-button data-export-url="\/api\/workspaces\/ws_alpha\/export" data-export-filename="spaces-export-alpha\.json"/);
  assert.doesNotMatch(html, /href="\/api\/workspaces\/ws_alpha\/export"/);
  // Purge is permanent; archive/restore is the reversible path.
  assert.match(html, /id="purge-workspace-section"/);
  assert.match(html, /<h2 id="purge-workspace-heading">Permanently delete workspace<\/h2>/);
  assert.match(html, /Purging is permanent and cannot be undone\./);
  assert.match(html, /archive it instead/);
  assert.match(html, /archive and restore is the reversible path/);
  // Confirmation form wiring and disabled initial state.
  assert.match(html, /<form method="post" action="\/w\/alpha\/settings" class="form purge-form" id="purge-workspace-form" data-purge-form data-workspace-slug="alpha" data-workspace-id="ws_alpha" data-api="\/api\/workspaces\/ws_alpha" data-export-url="\/api\/workspaces\/ws_alpha\/export" data-export-filename="spaces-export-alpha\.json" data-reauth-url="\/auth\/reauth\?redirect_to=\/w\/alpha\/settings" data-requires-delete-now="true" data-purging="false" novalidate>/);
  assert.match(html, /id="purge-export-button" data-export-button data-export-url="\/api\/workspaces\/ws_alpha\/export" data-export-filename="spaces-export-alpha\.json" data-export-error-for="purge-export-error">Download export<\/button>/);
  assert.match(html, /id="purge-exported" name="exported" value="1"/);
  assert.match(html, /I have exported a copy of this workspace's data\./);
  assert.match(html, /<label for="purge-confirm-slug">Type the workspace slug to confirm<\/label>/);
  assert.match(html, /id="purge-confirm-slug" name="confirm_slug"/);
  assert.match(html, /Type <strong>alpha<\/strong> to confirm purging this workspace\./);
  assert.match(html, /id="purge-delete-now" name="delete_now" value="1"/);
  assert.match(html, /Delete now without archiving\./);
  assert.match(html, /id="purge-reauth-link" href="\/auth\/reauth\?redirect_to=\/w\/alpha\/settings">Sign in again to authorise the purge<\/a>/);
  assert.match(html, /id="purge-workspace-button" data-purge-submit disabled>Permanently delete workspace<\/button>/);
  // Archive remains the reversible path and is still present.
  assert.match(html, /id="archive-workspace-form"/);
  // Result panel starts hidden.
  assert.match(html, /id="purge-result" data-purge-result tabindex="-1" role="status" aria-live="polite" hidden/);
});

test('settings: archived owner sees purge without delete-now; restore remains', () => {
  const html = renderSettingsPage({ ctx, workspace: archivedOwnerWs });
  assert.match(html, /id="purge-workspace-form"/);
  assert.match(html, /data-requires-delete-now="false"/);
  assert.doesNotMatch(html, /id="purge-delete-now"/);
  assert.doesNotMatch(html, /Delete now without archiving\./);
  assert.match(html, /id="purge-workspace-button" data-purge-submit disabled/);
  assert.match(html, /id="restore-workspace-form"/);
  assert.doesNotMatch(html, /id="archive-workspace-form"/);
});

test('settings: admin gets export but no purge; member gets neither', () => {
  const adminHtml = renderSettingsPage({
    ctx,
    workspace: { id: 'ws_alpha', name: 'Alpha', slug: 'alpha', role: 'admin' },
  });
  assert.match(adminHtml, /id="export-workspace-button" data-export-button data-export-url="\/api\/workspaces\/ws_alpha\/export"/);
  assert.doesNotMatch(adminHtml, /href="\/api\/workspaces\/ws_alpha\/export"/);
  assert.doesNotMatch(adminHtml, /id="purge-workspace-form"/);
  assert.doesNotMatch(adminHtml, /id="purge-workspace-button"/);
  assert.doesNotMatch(adminHtml, /id="purge-reauth-link"/);
  assert.match(adminHtml, /id="archive-workspace-form"/);

  const memberHtml = renderSettingsPage({
    ctx,
    workspace: { id: 'ws_alpha', name: 'Alpha', slug: 'alpha', role: 'member' },
  });
  assert.doesNotMatch(memberHtml, /id="export-workspace-section"/);
  assert.doesNotMatch(memberHtml, /id="purge-workspace-section"/);
  assert.doesNotMatch(memberHtml, /id="purge-workspace-form"/);
  assert.doesNotMatch(memberHtml, /id="archive-workspace-form"/);
  assert.doesNotMatch(memberHtml, /id="restore-workspace-form"/);
});

test('settings: purging workspace shows status and disables all purge controls', () => {
  const html = renderSettingsPage({
    ctx,
    workspace: {
      id: 'ws_alpha', name: 'Alpha', slug: 'alpha', role: 'owner',
      purging_at: '2026-12-28T00:00:00.000Z',
    },
  });
  assert.match(html, /class="banner warn" role="status">This workspace is already being purged\./);
  assert.match(html, /data-purging="true"/);
  assert.match(html, /id="purge-exported"[^>]*disabled/);
  assert.match(html, /id="purge-delete-now"[^>]*disabled/);
  assert.match(html, /id="purge-confirm-slug"[^>]*disabled/);
  assert.match(html, /id="purge-workspace-button" data-purge-submit disabled/);
});

test('settings: purge error codes render clear messages and re-auth/export links', () => {
  const reauth = renderSettingsPage({
    ctx, workspace: ownerWs, errorCode: 'reauth_required', status: 403,
  });
  assert.match(reauth, /Confirm it is you again before purging this workspace\./);
  assert.match(reauth, /href="\/auth\/reauth\?redirect_to=\/w\/alpha\/settings">Sign in again<\/a>/);

  const exportRequired = renderSettingsPage({
    ctx, workspace: ownerWs, errorCode: 'export_required', status: 409,
  });
  assert.match(exportRequired, /Export this workspace before purging it\./);
  assert.match(exportRequired, /data-export-button data-export-url="\/api\/workspaces\/ws_alpha\/export"[^>]*>Download export<\/button>/);
  assert.doesNotMatch(exportRequired, /href="\/api\/workspaces\/ws_alpha\/export"/);

  const notArchived = renderSettingsPage({
    ctx, workspace: ownerWs, errorCode: 'workspace_not_archived', status: 409,
  });
  assert.match(notArchived, /This workspace is not archived\. Tick delete-now to purge it, or archive it first if you may want to restore it\./);

  const purging = renderSettingsPage({
    ctx, workspace: ownerWs, errorCode: 'workspace_purging', status: 409,
  });
  assert.match(purging, /This workspace is already being purged\./);

  const protectedWs = renderSettingsPage({
    ctx, workspace: ownerWs, errorCode: 'protected_workspace', status: 409,
  });
  assert.match(protectedWs, /This workspace is protected and cannot be purged\./);

  const incomplete = renderSettingsPage({
    ctx, workspace: ownerWs, errorCode: 'purge_incomplete', status: 502,
  });
  assert.match(incomplete, /The purge started but did not finish\. Retry to resume\./);

  const mismatch = renderSettingsPage({
    ctx, workspace: ownerWs, errorCode: 'slug_mismatch', status: 400,
  });
  assert.match(mismatch, /That does not match the workspace slug\./);
  assert.match(mismatch, /data-error-for="confirm_slug" role="alert">That does not match the workspace slug\.<\/p>/);
});

test('purge CSS: 320px layout, tap targets and wrapping', () => {
  assert.match(SPACES_CSS, /\.checkbox-row \{[^}]*min-height: 44px/);
  assert.match(SPACES_CSS, /\.checkbox-row \{[^}]*overflow-wrap: anywhere/);
  assert.match(SPACES_CSS, /\.purge-counts \{[^}]*minmax\(min\(140px, 100%\), 1fr\)/);
  const narrow = SPACES_CSS.slice(SPACES_CSS.indexOf('@media (max-width: 360px)'));
  assert.match(narrow, /\.purge-step \{ flex-direction: column; align-items: stretch; \}/);
  assert.match(narrow, /\.purge-step \.btn \{ width: 100%; \}/);
  assert.match(narrow, /\.purge-form \{ padding: 10px; \}/);
  assert.match(narrow, /\.form-actions \.btn \{ width: 100%; \}/);
  const html = renderSettingsPage({ ctx, workspace: ownerWs });
  assert.match(html, /@media \(max-width: 360px\)/);
});

test('purge script parses and carries the M0.6 contract codes', () => {
  assert.doesNotThrow(() => new vm.Script(SPACES_UI_SCRIPT_BODY));
  assert.match(SPACES_UI_SCRIPT_BODY, /data-purge-form/);
  assert.match(SPACES_UI_SCRIPT_BODY, /data-export-button/);
  assert.match(SPACES_UI_SCRIPT_BODY, /method: 'POST'/);
  assert.match(SPACES_UI_SCRIPT_BODY, /method: 'DELETE'/);
  assert.match(SPACES_UI_SCRIPT_BODY, /credentials: 'same-origin'/);
  assert.match(SPACES_UI_SCRIPT_BODY, /'x-csrf-token'/);
  assert.match(SPACES_UI_SCRIPT_BODY, /createObjectURL/);
  assert.match(SPACES_UI_SCRIPT_BODY, /revokeObjectURL/);
  assert.match(SPACES_UI_SCRIPT_BODY, /download/);
  assert.match(SPACES_UI_SCRIPT_BODY, /delete_now/);
  assert.match(SPACES_UI_SCRIPT_BODY, /reauth_required/);
  assert.match(SPACES_UI_SCRIPT_BODY, /export_required/);
  assert.match(SPACES_UI_SCRIPT_BODY, /workspace_not_archived/);
  assert.match(SPACES_UI_SCRIPT_BODY, /workspace_purging/);
  assert.match(SPACES_UI_SCRIPT_BODY, /protected_workspace/);
  assert.match(SPACES_UI_SCRIPT_BODY, /slug_mismatch/);
  assert.match(SPACES_UI_SCRIPT_BODY, /purge_incomplete/);
});

// --- DOM-simulated confirmation flow ---------------------------------------

function makeNode(tag = 'div') {
  const listeners = {};
  const node = {
    tagName: String(tag).toUpperCase(),
    attrs: {},
    children: [],
    textContent: '',
    className: '',
    hidden: false,
    disabled: false,
    checked: false,
    value: '',
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    },
    setAttribute(name, value) { this.attrs[name] = String(value); },
    removeAttribute(name) { delete this.attrs[name]; },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    dispatch(type, event = {}) {
      for (const fn of listeners[type] || []) fn(event);
    },
    appendChild(child) { this.children.push(child); return child; },
    focus() { this.focused = true; },
    querySelector() { return null; },
  };
  return node;
}

function makePurgeHarness() {
  const form = makeNode('form');
  form.attrs = {
    'data-workspace-slug': 'alpha',
    'data-api': '/api/workspaces/ws_alpha',
    'data-requires-delete-now': 'true',
    'data-purging': 'false',
    'data-reauth-url': '/auth/reauth?redirect_to=/w/alpha/settings',
    'data-export-url': '/api/workspaces/ws_alpha/export',
    'data-export-filename': 'spaces-export-alpha.json',
  };
  const input = makeNode('input');
  input.value = '';
  const exported = makeNode('input');
  const deleteNow = makeNode('input');
  const button = makeNode('button');
  button.disabled = true;
  const banner = makeNode('div');
  banner.setAttribute('hidden', '');
  const fieldErr = makeNode('p');
  fieldErr.setAttribute('hidden', '');
  form.querySelector = (sel) => ({
    '[name="confirm_slug"]': input,
    '[name="exported"]': exported,
    '[name="delete_now"]': deleteNow,
    '[data-purge-submit]': button,
    '[data-purge-error]': banner,
    '[data-error-for="confirm_slug"]': fieldErr,
  })[sel] || null;

  const renameForm = makeNode('form');
  const result = makeNode('div');
  result.hidden = true;
  const meta = { getAttribute: () => 'csrf-test-token' };
  const document = {
    querySelectorAll(sel) {
      if (sel === 'form[data-purge-form]') return [form];
      if (sel === '[data-export-button]') return [];
      if (sel.includes('#workspace-settings-form')) return [renameForm];
      return [];
    },
    querySelector(sel) {
      if (sel === 'meta[name="csrf-token"]') return meta;
      if (sel === '[data-purge-result]') return result;
      return null;
    },
    createElement(tag) { return makeNode(tag); },
    createTextNode(text) { return { nodeType: 3, textContent: String(text) }; },
    addEventListener() {},
  };
  const fetchCalls = [];
  let response = null;
  const window = {
    fetch(url, opts) {
      fetchCalls.push({ url, opts });
      return Promise.resolve({
        ok: response.ok,
        status: response.status,
        json: () => Promise.resolve(response.body),
      });
    },
    location: { assign() {} },
  };
  const sandbox = { document, window, navigator: {}, setTimeout, console };
  vm.runInNewContext(SPACES_UI_SCRIPT_BODY, sandbox);
  return {
    form, input, exported, deleteNow, button, banner, fieldErr, renameForm, result,
    fetchCalls,
    setResponse(ok, status, body) { response = { ok, status, body }; },
  };
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

test('purge flow: button enables only when slug, exported and delete-now are all set', () => {
  const h = makePurgeHarness();
  assert.equal(h.button.disabled, true);
  h.input.value = 'alpha';
  h.input.dispatch('input');
  assert.equal(h.button.disabled, true, 'needs exported checkbox');
  h.exported.checked = true;
  h.exported.dispatch('change');
  assert.equal(h.button.disabled, true, 'non-archived workspace needs delete-now');
  h.deleteNow.checked = true;
  h.deleteNow.dispatch('change');
  assert.equal(h.button.disabled, false);
  h.input.value = 'beta';
  h.input.dispatch('input');
  assert.equal(h.button.disabled, true, 'slug must match');
  h.input.value = ' ALPHA ';
  h.input.dispatch('input');
  assert.equal(h.button.disabled, false, 'slug is trimmed and lowercased');
});

test('purge flow: submit sends DELETE with CSRF, slug confirm and delete_now', async () => {
  const h = makePurgeHarness();
  h.input.value = 'alpha';
  h.exported.checked = true;
  h.deleteNow.checked = true;
  h.input.dispatch('input');
  h.setResponse(false, 403, { error: 'Confirm it is you again', code: 'reauth_required' });
  let prevented = false;
  h.form.dispatch('submit', { preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  await flush();
  assert.equal(h.fetchCalls.length, 1);
  const call = h.fetchCalls[0];
  assert.equal(call.url, '/api/workspaces/ws_alpha?confirm=alpha');
  assert.equal(call.opts.method, 'DELETE');
  assert.equal(call.opts.headers['x-csrf-token'], 'csrf-test-token');
  assert.equal(call.opts.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(call.opts.body), { confirm_slug: 'alpha', delete_now: true });
  // 403 reauth_required renders the message and the re-auth link, then re-enables.
  assert.equal(h.banner.attrs.hidden, undefined);
  assert.equal(h.banner.children[0].textContent, 'Confirm it is you again');
  const link = h.banner.children.find((child) => child.tagName === 'A');
  assert.ok(link);
  assert.equal(link.attrs.href, '/auth/reauth?redirect_to=/w/alpha/settings');
  assert.equal(link.textContent, 'Sign in again');
  assert.equal(h.button.disabled, false);
});

test('purge flow: 409 export_required links the export; 400 mismatch marks the field', async () => {
  const h = makePurgeHarness();
  h.input.value = 'alpha';
  h.exported.checked = true;
  h.deleteNow.checked = true;
  h.input.dispatch('input');
  h.setResponse(false, 409, { error: 'Export the workspace first', code: 'export_required' });
  h.form.dispatch('submit', { preventDefault() {} });
  await flush();
  const exportButton = h.banner.children.find((child) => child.tagName === 'BUTTON');
  assert.equal(exportButton.attrs['data-export-url'], '/api/workspaces/ws_alpha/export');
  assert.equal(exportButton.textContent, 'Download export');

  h.setResponse(false, 400, { error: 'Typed slug does not match', code: 'slug_mismatch' });
  h.form.dispatch('submit', { preventDefault() {} });
  await flush();
  assert.equal(h.input.attrs['aria-invalid'], 'true');
  assert.equal(h.fieldErr.textContent, 'Typed slug does not match');
});

test('purge flow: success replaces the form with a result panel and counts', async () => {
  const h = makePurgeHarness();
  h.input.value = 'alpha';
  h.exported.checked = true;
  h.deleteNow.checked = true;
  h.input.dispatch('input');
  h.setResponse(true, 200, {
    ok: true,
    purged: true,
    workspace_slug: 'alpha',
    purged_at: '2026-12-30T12:00:00.000Z',
    counts: {
      tasks: { tasks: 4, goals: 1, action_items: 2 },
      workforce: { employees: 3, teams: 1 },
      members: 2,
      invites: 1,
      slugs: 2,
    },
  });
  h.form.dispatch('submit', { preventDefault() {} });
  await flush();
  assert.equal(h.form.hidden, true);
  assert.equal(h.renameForm.hidden, true);
  assert.equal(h.result.hidden, false);
  assert.equal(h.result.children[0].textContent, 'Workspace purged');
  assert.match(h.result.children[1].textContent, /Workspace alpha was permanently deleted at 2026-12-30T12:00:00\.000Z\./);
  const list = h.result.children.find((child) => child.className === 'purge-counts');
  assert.ok(list);
  const values = list.children.map((li) => li.children[0].textContent);
  assert.deepEqual(values, ['4', '1', '2', '3', '1', '2', '1', '2']);
  const back = h.result.children.find((child) => child.tagName === 'A');
  assert.equal(back.attrs.href, '/');
});

test('purge flow: retry after purge_incomplete sends the server purge_id', async () => {
  const h = makePurgeHarness();
  h.input.value = 'alpha';
  h.exported.checked = true;
  h.deleteNow.checked = true;
  h.input.dispatch('input');
  h.setResponse(false, 409, {
    error: 'Purge did not finish',
    code: 'purge_incomplete',
    details: { purge_id: 'purge_srv_1', retryable: true, remaining: { workforce: 1, tenon: 2 } },
  });
  h.form.dispatch('submit', { preventDefault() {} });
  await flush();
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.button.disabled, false);
  assert.equal(h.banner.attrs.hidden, undefined);

  h.setResponse(true, 200, { ok: true, purged: true, workspace_slug: 'alpha', counts: {} });
  h.form.dispatch('submit', { preventDefault() {} });
  await flush();
  assert.equal(h.fetchCalls.length, 2);
  assert.deepEqual(JSON.parse(h.fetchCalls[1].opts.body), {
    confirm_slug: 'alpha',
    delete_now: true,
    purge_id: 'purge_srv_1',
  });
});

// --- DOM-simulated export flow ---------------------------------------------

function makeExportHarness() {
  const button = makeNode('button');
  button.attrs = {
    'data-export-url': '/api/workspaces/ws_alpha/export',
    'data-export-filename': 'spaces-export-alpha.json',
    'data-export-error-for': 'export-workspace-error',
  };
  const errorEl = makeNode('div');
  errorEl.setAttribute('hidden', '');
  const meta = { getAttribute: () => 'csrf-test-token' };
  const anchors = [];
  const appended = [];
  const revoked = [];
  const timers = [];
  const document = {
    querySelectorAll(sel) {
      if (sel === '[data-export-button]') return [button];
      if (sel === 'form[data-purge-form]') return [];
      return [];
    },
    querySelector(sel) {
      if (sel === 'meta[name="csrf-token"]') return meta;
      if (sel === '[data-export-error="export-workspace-error"]') return errorEl;
      if (sel === '[data-export-error="purge-export-error"]') return null;
      return null;
    },
    createElement(tag) {
      const node = makeNode(tag);
      if (String(tag).toLowerCase() === 'a') {
        node.click = () => {
          anchors.push({ href: node.attrs.href, download: node.attrs.download });
        };
      }
      return node;
    },
    createTextNode(text) { return { nodeType: 3, textContent: String(text) }; },
    body: {
      appendChild(node) {
        appended.push(node);
        node.parentNode = this;
        return node;
      },
      removeChild(node) {
        const i = appended.indexOf(node);
        if (i >= 0) appended.splice(i, 1);
      },
    },
    addEventListener() {},
  };
  const fetchCalls = [];
  const redirects = [];
  let response = null;
  const window = {
    fetch(url, opts) {
      fetchCalls.push({ url, opts });
      return Promise.resolve({
        ok: response.ok,
        status: response.status,
        json: () => Promise.resolve(response.body),
        blob: () => Promise.resolve(response.blob),
      });
    },
    location: { assign(url) { redirects.push(url); } },
    URL: {
      createObjectURL(blob) {
        return `blob:test-${blob && blob.size ? blob.size : 0}`;
      },
      revokeObjectURL(url) { revoked.push(url); },
    },
  };
  const sandbox = {
    document,
    window,
    navigator: {},
    setTimeout(fn) { timers.push(fn); return 1; },
    console,
  };
  vm.runInNewContext(SPACES_UI_SCRIPT_BODY, sandbox);
  return {
    button, errorEl, fetchCalls, anchors, appended, revoked, timers, redirects,
    setResponse(ok, status, body, blob = { size: 24, type: 'application/json' }) {
      response = { ok, status, body, blob };
    },
    runTimers() {
      while (timers.length) timers.shift()();
    },
  };
}

test('export flow: button POSTs with CSRF and downloads the JSON bundle as a file', async () => {
  const h = makeExportHarness();
  h.setResponse(true, 200, null, { size: 24, type: 'application/json' });
  h.button.dispatch('click');
  await flush();
  assert.equal(h.fetchCalls.length, 1);
  const call = h.fetchCalls[0];
  assert.equal(call.url, '/api/workspaces/ws_alpha/export');
  assert.equal(call.opts.method, 'POST');
  assert.equal(call.opts.credentials, 'same-origin');
  assert.equal(call.opts.headers['content-type'], 'application/json');
  assert.equal(call.opts.headers['accept'], 'application/json');
  assert.equal(call.opts.headers['x-csrf-token'], 'csrf-test-token');
  assert.equal(h.anchors.length, 1);
  assert.equal(h.anchors[0].href, 'blob:test-24');
  assert.equal(h.anchors[0].download, 'spaces-export-alpha.json');
  assert.equal(h.revoked.length, 0, 'object URL is revoked after the download starts');
  h.runTimers();
  assert.deepEqual(h.revoked, ['blob:test-24']);
  assert.equal(h.button.disabled, false);
  assert.equal(h.errorEl.attrs.hidden, '');
});

test('export flow: error codes show a message, 401 redirects and button re-enables', async () => {
  const h = makeExportHarness();
  h.setResponse(false, 403, { error: 'Invalid CSRF token', code: 'csrf' });
  h.button.dispatch('click');
  await flush();
  assert.equal(h.errorEl.attrs.hidden, undefined);
  assert.equal(h.errorEl.textContent, 'Invalid CSRF token');
  assert.equal(h.anchors.length, 0);
  assert.equal(h.button.disabled, false);

  h.setResponse(false, 429, { code: 'rate_limited' });
  h.button.dispatch('click');
  await flush();
  assert.match(h.errorEl.textContent, /Too many export attempts\. Wait a minute and try again\./);
  assert.equal(h.anchors.length, 0);

  h.setResponse(false, 401, { error: 'Unauthorized' });
  h.button.dispatch('click');
  await flush();
  assert.deepEqual(h.redirects, ['/login']);
  assert.equal(h.anchors.length, 0);
});
