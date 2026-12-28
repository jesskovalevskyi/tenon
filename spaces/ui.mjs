// Tenon Spaces — server-rendered HTML for the M0 UI slices (M0.1/M0.4).
//
// Pure render functions + inline CSS/JS. `spaces/server.mjs` owns routing, auth,
// CSRF checks, store calls and HTTP status codes; it passes data in and sends the
// returned HTML. No external fonts, scripts or images: assets are host-only paths
// served by the Spaces app (`/logo.svg`, `/favicon.svg`, ...).
//
// API contract (outline §5):
//   GET  /api/workspaces          -> workspaces the caller belongs to (with role + service badges)
//   POST /api/workspaces          -> create workspace ({name, slug})
//   GET  /api/workspaces/:id      -> read workspace
//   PATCH /api/workspaces/:id     -> rename ({name, slug})
//   GET  /api/workspaces/:id/services -> service usage cards (M0.4)
//   POST /api/workspaces/:id/archive  -> archive ({confirm_slug}) (M0.4)
//   POST /api/workspaces/:id/restore  -> restore (M0.4)
// Response bodies are not fixed yet; renderers accept either a bare object/array or
// `{workspace}` / `{workspaces}` wrappers and only read fields named in the outline.

import crypto from 'node:crypto';
import { esc, WORKSPACE_NAME_MAX, WORKSPACE_SLUG_MAX, WORKSPACE_SLUG_RE } from '../lib/core.mjs';
import { isAdminRole } from '../lib/spaces-core.mjs';

export const TENON_LOGIN_URL = 'https://tenon.page/login';

export const PRODUCT_LINKS = [
  { label: 'Tenon', href: 'https://tenon.page' },
  { label: 'Context4', href: 'https://context4.tenon.page' },
  { label: 'Tenon Crew', href: 'https://crew.tenon.page' },
  { label: 'Spaces', href: 'https://spaces.tenon.page', current: true },
];

// M0.1 shows placeholders for the services the registry will report in M0.4.
export const SERVICE_PLACEHOLDERS = ['tasks', 'workforce', 'context4'];
const SERVICE_LABELS = {
  tasks: 'Tasks',
  workforce: 'Workforce',
  context4: 'Context4',
  workflows: 'Workflows',
  boxwith: 'BoxWith',
};

export const FLASH_MESSAGES = {
  created: 'Workspace created.',
  renamed: 'Workspace updated.',
  archived: 'Workspace archived.',
  restored: 'Workspace restored.',
  saved: 'Saved.',
  signed_out: 'Signed out.',
};

const FAVICON_LINKS = `<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="theme-color" content="#0F172A">`;

export const SPACES_CSS = `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  html, body { max-width: 100%; overflow-x: hidden; }
  body { margin: 0; padding: 16px; font: 16px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f4f5f7; color: #1f2937; overflow-wrap: anywhere; }
  main { max-width: 860px; width: 100%; min-width: 0; margin: 0 auto; }
  img, svg, video, canvas { max-width: 100%; height: auto; }
  h1 { font-size: 1.35rem; margin: 0 0 4px; }
  h2 { font-size: 1.05rem; margin: 22px 0 8px; }
  a { color: #1d4ed8; }
  .sub { color: #6b7280; font-size: .85rem; margin-bottom: 12px; }
  .site-header { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 18px; margin: 0 0 18px; padding: 0 0 10px; border-bottom: 1px solid #e5e7eb; }
  .site-brand { display: inline-flex; align-items: center; gap: 8px; flex: 0 0 auto; text-decoration: none; }
  .site-brand img { display: block; width: 170px; height: auto; }
  .brand-product { font-size: .72rem; font-weight: 800; letter-spacing: .06em; text-transform: uppercase; color: #0F172A; background: #FEF3C7; border: 1px solid #FDE68A; border-radius: 999px; padding: 2px 8px; }
  .site-tabs { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; }
  .site-tabs a { display: inline-flex; align-items: center; min-height: 44px; padding: 7px 10px; border-radius: 8px; border-bottom: 3px solid transparent; color: #475569; font-size: .92rem; font-weight: 600; text-decoration: none; }
  .site-tabs a:hover { color: #0F172A; background: #eef2f7; }
  .site-tabs a[aria-current="page"] { color: #0F172A; background: #fff; border-bottom-color: #F5A524; }
  .header-actions { display: flex; align-items: center; gap: 8px; margin-left: auto; flex-wrap: wrap; }
  .product-menu { position: relative; margin: 0; }
  .product-toggle { list-style: none; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; margin: 0; padding: 7px 12px; min-height: 44px; border: 1px solid #d1d5db; border-radius: 8px; background: #fff; color: #0F172A; font-size: .88rem; font-weight: 600; }
  .product-toggle::-webkit-details-marker { display: none; }
  .product-toggle::after { content: "▾"; font-size: .75rem; color: #475569; }
  .product-menu[open] .product-toggle::after { content: "▴"; }
  .product-panel { position: absolute; right: 0; top: calc(100% + 6px); z-index: 110; min-width: 190px; max-width: calc(100vw - 24px); display: flex; flex-direction: column; padding: 6px; background: #fff; border: 1px solid #e5e7eb; border-radius: 10px; box-shadow: 0 10px 28px rgba(15,23,42,.16); }
  .product-panel a { display: flex; align-items: center; min-height: 44px; padding: 8px 10px; border-radius: 8px; color: #0F172A; font-size: .88rem; text-decoration: none; }
  .product-panel a:hover { background: #f1f5f9; }
  .product-panel a[aria-current="page"] { font-weight: 700; background: #f8fafc; }
  .site-user { display: flex; align-items: center; gap: 8px; min-width: 0; color: #6b7280; font-size: .8rem; }
  .site-user-email { max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .site-signout { margin: 0; }
  .link-button { border: 0; background: none; color: #1d4ed8; font: inherit; cursor: pointer; padding: 6px 2px; min-height: 44px; text-decoration: underline; }
  .page-head { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 10px 16px; margin-bottom: 4px; }
  .page-head .sub { margin-bottom: 0; }
  .btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 44px; padding: 9px 14px; border: 1px solid #d1d5db; border-radius: 8px; background: #fff; color: #1f2937; font: inherit; font-size: .9rem; font-weight: 600; text-decoration: none; cursor: pointer; }
  .btn:hover { background: #f9fafb; }
  .btn.primary { background: #0F172A; border-color: #0F172A; color: #fff; }
  .btn.primary:hover { background: #1e293b; }
  .btn:disabled { opacity: .55; cursor: default; }
  .btn:focus-visible, a:focus-visible, button:focus-visible, summary:focus-visible, input:focus-visible { outline: 2px solid #F5A524; outline-offset: 2px; }
  .card { background: #fff; border-radius: 12px; padding: 12px 14px; margin-bottom: 10px; box-shadow: 0 1px 2px rgba(0,0,0,.06); border: 1px solid #e5e7eb; min-width: 0; overflow-wrap: anywhere; }
  .ws-list { list-style: none; padding: 0; margin: 12px 0 0; }
  .ws-row { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 8px 16px; }
  .ws-main { flex: 1 1 260px; min-width: 0; }
  .ws-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }
  .ws-name { font-weight: 700; font-size: 1.05rem; color: #0F172A; text-decoration: none; }
  .ws-name:hover { text-decoration: underline; }
  .ws-meta { color: #6b7280; font-size: .82rem; margin-top: 3px; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
  .ws-slug { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .8rem; background: #f1f5f9; border: 1px solid #e5e7eb; border-radius: 6px; padding: 1px 6px; overflow-wrap: anywhere; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: .72rem; font-weight: 700; white-space: nowrap; background: #e5e7eb; color: #374151; }
  .role-owner { background: #fef3c7; color: #92400e; }
  .role-admin { background: #dbeafe; color: #1e40af; }
  .role-member { background: #f3f4f6; color: #4b5563; }
  .badge-archived { background: #fee2e2; color: #991b1b; }
  .service-badges { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
  .service-badge { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px; font-size: .72rem; font-weight: 600; background: #eef2ff; color: #3730a3; white-space: nowrap; }
  .service-badge.is-placeholder { background: #f8fafc; color: #6b7280; border: 1px dashed #cbd5e1; }
  .service-list { list-style: none; padding: 0; margin: 12px 0 0; display: grid; gap: 10px; }
  .service-card { margin-bottom: 0; }
  .service-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 10px; }
  .service-name { margin: 0; font-size: 1rem; color: #0F172A; }
  .service-state { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: .72rem; font-weight: 700; white-space: nowrap; background: #e5e7eb; color: #374151; }
  .service-state.is-used { background: #dcfce7; color: #166534; }
  .service-state.is-referenced_only { background: #e0e7ff; color: #3730a3; }
  .service-state.is-not_used { background: #f3f4f6; color: #4b5563; }
  .service-counts { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 6px 12px; margin: 10px 0 0; }
  .service-count { min-width: 0; }
  .service-count dt { color: #6b7280; font-size: .75rem; }
  .service-count dd { margin: 0; font-weight: 700; font-size: 1rem; color: #0F172A; }
  .service-meta { color: #6b7280; font-size: .78rem; margin: 8px 0 0; overflow-wrap: anywhere; }
  .service-link { display: inline-flex; align-items: center; min-height: 44px; margin-top: 2px; font-size: .86rem; font-weight: 600; }
  .section-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; }
  .section-note { color: #6b7280; font-size: .85rem; margin: 4px 0 10px; }
  .danger-zone { border-color: #fecaca; }
  .banner.archived { background: #fef3c7; color: #92400e; border: 1px solid #fde68a; }
  .btn.danger { color: #991b1b; border-color: #fecaca; }
  .btn.danger:hover { background: #fef2f2; }
  .empty { background: #fff; border: 1px dashed #d1d5db; border-radius: 12px; padding: 16px; color: #6b7280; }
  .empty-title { font-weight: 700; color: #0F172A; margin: 0 0 4px; }
  .empty p { margin: 0 0 8px; }
  .empty p:last-child { margin-bottom: 0; }
  .banner { padding: 10px 12px; border-radius: 10px; margin: 10px 0; font-size: .9rem; }
  .banner.err { background: #fee2e2; color: #991b1b; border: 1px solid #fecaca; font-weight: 600; }
  .banner.ok { background: #dcfce7; color: #166534; border: 1px solid #bbf7d0; font-weight: 600; }
  form.form { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 14px; max-width: 720px; }
  .field { margin-bottom: 14px; }
  .field label { display: block; font-weight: 700; font-size: .85rem; margin-bottom: 4px; color: #0F172A; }
  .field input[type="text"] { width: 100%; min-height: 44px; padding: 8px 10px; border: 1px solid #d1d5db; border-radius: 8px; font: inherit; background: #fff; color: #1f2937; }
  .field input[type="text"][aria-invalid="true"] { border-color: #b91c1c; box-shadow: 0 0 0 1px #b91c1c; }
  .field .hint { color: #6b7280; font-size: .78rem; margin: 4px 0 0; }
  .field .field-error { color: #b91c1c; font-size: .82rem; font-weight: 600; margin: 4px 0 0; }
  .field .field-error[hidden] { display: none; }
  .form-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 4px; }
  .form-note { color: #6b7280; font-size: .82rem; margin: 10px 0 0; }
  .back { display: inline-flex; align-items: center; min-height: 44px; margin-bottom: 4px; font-size: .86rem; text-decoration: none; }
  .back:hover { text-decoration: underline; }
  .message-card { max-width: 560px; }
  footer { margin: 26px 0 8px; padding-top: 10px; border-top: 1px solid #e5e7eb; color: #6b7280; font-size: .8rem; display: flex; flex-wrap: wrap; gap: 4px 12px; }
  footer a { color: #4b5563; display: inline-flex; align-items: center; min-height: 44px; }
  .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
  @media (max-width: 640px) {
    body { padding: 10px; }
    .site-header { gap: 8px; }
    .site-brand img { width: 140px; }
    .site-tabs { order: 3; width: 100%; flex-wrap: nowrap; overflow-x: auto; padding-bottom: 2px; }
    .site-tabs a { white-space: nowrap; }
    .site-user-email { max-width: 140px; }
    .page-head { align-items: flex-start; }
    .page-head .btn { width: 100%; }
    .section-head .btn { width: 100%; }
    .ws-row { flex-direction: column; }
    .service-badges { width: 100%; }
    .service-counts { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  @media (max-width: 360px) {
    body { padding: 8px; }
    .service-head { align-items: flex-start; }
    .service-counts { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .form-actions .btn { width: 100%; }
  }
`;

export const PAGE_CSS = SPACES_CSS;

// Inline enhancement: slug suggestion, client validation, JSON fetch to the
// outline API endpoints with a native form-post fallback, and menu dismissal.
// Kept as one constant so server.mjs can hash it for CSP (`SPACES_UI_SCRIPT_SHA256`)
// or serve it at a host-only path and pass `ctx.scriptSrc`.
export const SPACES_UI_SCRIPT_BODY = `(function () {
  'use strict';
  var SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
  function slugify(value) {
    return String(value || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-').slice(0, 63).replace(/-+$/g, '');
  }
  function fieldError(form, name, message) {
    var input = form.querySelector('[name="' + name + '"]');
    var node = form.querySelector('[data-error-for="' + name + '"]');
    if (input) {
      if (message) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
    }
    if (node) {
      node.textContent = message || '';
      if (message) node.removeAttribute('hidden');
      else node.setAttribute('hidden', '');
    }
  }
  function bannerError(form, message) {
    var banner = form.querySelector('[data-form-error]');
    if (!banner) return;
    banner.textContent = message || '';
    if (message) banner.removeAttribute('hidden');
    else banner.setAttribute('hidden', '');
  }
  function clearErrors(form) {
    fieldError(form, 'name', '');
    fieldError(form, 'slug', '');
    bannerError(form, '');
  }
  function validate(form) {
    var nameInput = form.querySelector('[name="name"]');
    var slugInput = form.querySelector('[name="slug"]');
    var ok = true;
    var first = null;
    if (nameInput) {
      var name = String(nameInput.value || '').trim();
      if (!name) { fieldError(form, 'name', 'Enter a workspace name.'); ok = false; first = first || nameInput; }
      else if (name.length > 100) { fieldError(form, 'name', 'Workspace name must be 100 characters or fewer.'); ok = false; first = first || nameInput; }
    }
    if (slugInput) {
      var slug = String(slugInput.value || '').trim();
      if (!slug) { fieldError(form, 'slug', 'Enter a workspace slug.'); ok = false; first = first || slugInput; }
      else if (slug.length > 63) { fieldError(form, 'slug', 'Slug must be 63 characters or fewer.'); ok = false; first = first || slugInput; }
      else if (!SLUG_RE.test(slug)) { fieldError(form, 'slug', 'Use lowercase letters, digits and hyphens; start with a letter or digit.'); ok = false; first = first || slugInput; }
    }
    if (first) first.focus();
    return ok;
  }
  var suggestForms = document.querySelectorAll('form[data-suggest-slug]');
  for (var i = 0; i < suggestForms.length; i += 1) {
    (function (form) {
      var name = form.querySelector('[name="name"]');
      var slug = form.querySelector('[name="slug"]');
      if (!name || !slug) return;
      var edited = slug.value.length > 0;
      slug.addEventListener('input', function () { edited = slug.value.length > 0; });
      name.addEventListener('input', function () {
        if (edited) return;
        slug.value = slugify(name.value);
      });
    })(suggestForms[i]);
  }
  var forms = document.querySelectorAll('form[data-api]');
  for (var j = 0; j < forms.length; j += 1) {
    (function (form) {
      form.addEventListener('submit', function (event) {
        clearErrors(form);
        if (!validate(form)) { event.preventDefault(); return; }
        var api = form.getAttribute('data-api');
        if (!api || typeof window.fetch !== 'function') return;
        event.preventDefault();
        var submit = form.querySelector('button[type="submit"]');
        if (submit) submit.disabled = true;
        var payload = {};
        var fd = new FormData(form);
        fd.forEach(function (value, key) { if (key !== '_csrf') payload[key] = value; });
        var meta = document.querySelector('meta[name="csrf-token"]');
        var csrf = meta ? meta.getAttribute('content') : '';
        var headers = { 'content-type': 'application/json', 'accept': 'application/json' };
        if (csrf) headers['x-csrf-token'] = csrf;
        fetch(api, {
          method: form.getAttribute('data-api-method') || 'POST',
          credentials: 'same-origin',
          headers: headers,
          body: JSON.stringify(payload)
        }).then(function (res) {
          if (res.status === 404 || res.status === 405 || res.status === 415) {
            if (submit) submit.disabled = false;
            form.submit();
            return null;
          }
          return res.json().catch(function () { return null; }).then(function (data) {
            if (res.ok) {
              var ws = data && data.workspace ? data.workspace : (data || {});
              var slug = ws.slug || payload.slug || '';
              var kind = form.getAttribute('data-success-kind') || 'settings';
              var flash = form.getAttribute('data-success-flash') || 'saved';
              var target = kind === 'settings' ? '/w/' + encodeURIComponent(slug) + '/settings' : '/';
              window.location.assign(target + '?flash=' + encodeURIComponent(flash));
              return;
            }
            if (res.status === 401) { window.location.assign('/login'); return; }
            var message = (data && (data.error || data.message)) || 'Something went wrong. Try again.';
            if (res.status === 409 || (data && data.code === 'slug_taken')) {
              fieldError(form, 'slug', 'That slug is already taken. Choose another.');
              bannerError(form, message || 'That slug is already taken.');
            } else if (res.status === 400) {
              if (data && data.code === 'invalid_name') fieldError(form, 'name', message);
              else if (data && data.code === 'invalid_slug') fieldError(form, 'slug', message);
              else if (/name/i.test(message) && !/slug/i.test(message)) fieldError(form, 'name', message);
              else if (/slug/i.test(message)) fieldError(form, 'slug', message);
              else bannerError(form, message);
            } else {
              bannerError(form, message);
            }
            if (submit) submit.disabled = false;
          });
        }).catch(function () {
          if (submit) submit.disabled = false;
          form.submit();
        });
      });
    })(forms[j]);
  }
  var menus = document.querySelectorAll('details.product-menu');
  document.addEventListener('pointerdown', function (event) {
    for (var k = 0; k < menus.length; k += 1) {
      if (!menus[k].contains(event.target)) menus[k].open = false;
    }
  });
  document.addEventListener('keydown', function (event) {
    if (event.key !== 'Escape') return;
    for (var k = 0; k < menus.length; k += 1) {
      if (menus[k].open) {
        menus[k].open = false;
        var summary = menus[k].querySelector('summary');
        if (summary) summary.focus();
      }
    }
  });
})();`;

export const SPACES_UI_SCRIPT_SHA256 = crypto
  .createHash('sha256')
  .update(SPACES_UI_SCRIPT_BODY, 'utf8')
  .digest('base64');

// --- Small helpers ----------------------------------------------------------

function asList(input, key) {
  if (Array.isArray(input)) return input;
  if (input && typeof input === 'object' && Array.isArray(input[key])) return input[key];
  return [];
}

function safeToken(value, fallback = 'member') {
  const token = String(value ?? '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return token || fallback;
}

function hiddenCsrf(ctx) {
  return ctx && ctx.csrf ? `<input type="hidden" name="_csrf" value="${esc(ctx.csrf)}">` : '';
}

function localHref(path, ctx = {}) {
  const base = typeof ctx.base === 'string' ? ctx.base.replace(/\/+$/, '') : '';
  return `${base}${path}`;
}

function productSwitcherHtml() {
  const links = PRODUCT_LINKS.map((item) => (
    `<a href="${esc(item.href)}"${item.current ? ' aria-current="page"' : ''}>${esc(item.label)}</a>`
  )).join('\n      ');
  return `<details class="product-menu">
    <summary class="product-toggle">Products</summary>
    <div class="product-panel">
      ${links}
    </div>
  </details>`;
}

function siteHeaderHtml({ ctx = {}, active = '', workspace = null } = {}) {
  const tabs = [{ id: 'workspaces', href: localHref('/', ctx), label: 'Workspaces' }];
  if (workspace && workspace.slug) {
    tabs.push({
      id: 'overview',
      href: localHref(`/w/${encodeURIComponent(workspace.slug)}`, ctx),
      label: 'Overview',
    });
    tabs.push({
      id: 'services',
      href: localHref(`/w/${encodeURIComponent(workspace.slug)}/services`, ctx),
      label: 'Services',
    });
    tabs.push({
      id: 'settings',
      href: localHref(`/w/${encodeURIComponent(workspace.slug)}/settings`, ctx),
      label: 'Settings',
    });
  }
  const tabHtml = tabs.map((tab) => (
    `<a href="${esc(tab.href)}"${tab.id === active ? ' aria-current="page"' : ''}>${esc(tab.label)}</a>`
  )).join('\n      ');
  const user = ctx.user && (ctx.user.email || ctx.user.name)
    ? `<div class="site-user"><span class="site-user-email">${esc(ctx.user.email || ctx.user.name)}</span>${
      ctx.csrf
        ? `<form method="post" action="${esc(localHref('/logout', ctx))}" class="site-signout">${hiddenCsrf(ctx)}<button class="link-button" type="submit">Sign out</button></form>`
        : ''
    }</div>`
    : '';
  return `<header class="site-header">
  <a class="site-brand" href="${esc(localHref('/', ctx))}" aria-label="Tenon Spaces home"><img src="/logo.svg" alt="" width="240" height="64"><span class="brand-product">Spaces</span></a>
  <nav class="site-tabs" aria-label="Primary">
      ${tabHtml}
  </nav>
  <div class="header-actions">
    ${productSwitcherHtml()}
    ${user}
  </div>
</header>`;
}

export function renderFlash(flash) {
  if (!flash) return '';
  if (typeof flash === 'string') {
    const isError = flash === 'error';
    const message = FLASH_MESSAGES[flash] || flash;
    const cls = isError ? 'err' : 'ok';
    return `<div class="banner ${cls}" role="${isError ? 'alert' : 'status'}">${esc(message)}</div>`;
  }
  if (typeof flash === 'object') {
    const cls = flash.type === 'error' || flash.type === 'err' ? 'err' : 'ok';
    const message = flash.message || FLASH_MESSAGES[flash.code] || flash.code || '';
    if (!message) return '';
    return `<div class="banner ${cls}" role="${cls === 'err' ? 'alert' : 'status'}">${esc(message)}</div>`;
  }
  return '';
}

function errorBanner(error, errorCode, status) {
  if (!error && !errorCode && !status) return '';
  let message = '';
  if (typeof error === 'string') message = error;
  else if (error && typeof error === 'object') message = error.message || error.error || '';
  if (!message) {
    if (errorCode === 'slug_taken' || status === 409) message = 'That slug is already taken. Choose another.';
    else if (errorCode === 'invalid_slug' || errorCode === 'bad_slug') message = 'Workspace slug must use lowercase letters, digits and hyphens.';
    else if (errorCode === 'invalid_name' || errorCode === 'bad_name') message = 'Enter a workspace name (100 characters or fewer).';
    else if (status === 400) message = 'Check the highlighted fields and try again.';
    else if (status === 403) message = 'You do not have permission to do that.';
  }
  if (!message) return '';
  return `<div class="banner err" role="alert">${esc(message)}</div>`;
}

function normalizeFieldErrors({ error = null, errorCode = null, status = null, fieldErrors = {} } = {}) {
  const out = {};
  if (fieldErrors && typeof fieldErrors === 'object') {
    if (fieldErrors.name) out.name = String(fieldErrors.name);
    if (fieldErrors.slug) out.slug = String(fieldErrors.slug);
    if (fieldErrors.confirm_slug) out.confirm_slug = String(fieldErrors.confirm_slug);
  }
  const message = typeof error === 'string'
    ? error
    : (error && typeof error === 'object' ? (error.message || error.error || '') : '');
  const code = errorCode || (error && typeof error === 'object' ? error.code : null);
  if (!out.slug) {
    if (code === 'slug_taken') {
      out.slug = 'That slug is already taken. Choose another.';
    } else if (code === 'invalid_slug' || code === 'bad_slug') {
      out.slug = 'Use lowercase letters, digits and hyphens; start with a letter or digit.';
    } else if (
      status === 400
      && code !== 'slug_mismatch'
      && code !== 'confirm_slug_required'
      && /slug/i.test(message)
      && !/name/i.test(message)
    ) {
      out.slug = 'Use lowercase letters, digits and hyphens; start with a letter or digit.';
    }
  }
  if (!out.name) {
    if (code === 'invalid_name' || code === 'bad_name') {
      out.name = 'Enter a workspace name (100 characters or fewer).';
    } else if (status === 400 && /name/i.test(message) && !/slug/i.test(message)) {
      out.name = 'Enter a workspace name (100 characters or fewer).';
    }
  }
  if (!out.confirm_slug) {
    if (code === 'confirm_slug_required') {
      out.confirm_slug = 'Type the workspace slug to confirm.';
    } else if (code === 'slug_mismatch') {
      out.confirm_slug = 'That does not match the workspace slug.';
    }
  }
  return out;
}

function fieldHtml({
  id,
  name,
  label,
  value,
  type = 'text',
  maxlength,
  pattern = null,
  hint = '',
  error = '',
  autocomplete = null,
  extra = '',
}) {
  const describedBy = `${id}-hint ${id}-error`;
  const attrs = [
    `id="${esc(id)}"`,
    `name="${esc(name)}"`,
    `type="${esc(type)}"`,
    `value="${esc(value)}"`,
    'required',
    maxlength ? `maxlength="${esc(maxlength)}"` : '',
    pattern ? `pattern="${esc(pattern)}"` : '',
    autocomplete ? `autocomplete="${esc(autocomplete)}"` : '',
    error ? 'aria-invalid="true"' : '',
    `aria-describedby="${esc(describedBy)}"`,
    extra,
  ].filter(Boolean).join(' ');
  return `<div class="field">
      <label for="${esc(id)}">${esc(label)}</label>
      <input ${attrs}>
      <p class="hint" id="${esc(id)}-hint">${hint}</p>
      <p class="field-error" id="${esc(id)}-error" data-error-for="${esc(name)}"${error ? '' : ' hidden'}${error ? ' role="alert"' : ''}>${esc(error)}</p>
    </div>`;
}

function serviceEntries(ws) {
  const raw = ws && (ws.services ?? ws.service_badges ?? ws.badges);
  if (Array.isArray(raw)) {
    return raw.map((entry) => {
      if (typeof entry === 'string') return { service: entry };
      if (!entry || typeof entry !== 'object') return null;
      return {
        service: String(entry.service || entry.name || entry.id || ''),
        status: entry.status || entry.state || entry.badge || '',
        used: entry.used,
      };
    }).filter((entry) => entry && entry.service);
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw).map(([service, value]) => {
      if (value && typeof value === 'object') {
        return {
          service,
          status: value.status || value.state || value.badge || '',
          used: value.used,
        };
      }
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        return { service, status: String(value) };
      }
      return { service };
    });
  }
  return [];
}

function serviceBadgesHtml(ws) {
  const entries = serviceEntries(ws);
  if (entries.length) {
    const badges = entries.map((entry) => {
      const key = String(entry.service || '').toLowerCase();
      const label = SERVICE_LABELS[key] || key.replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase());
      let status = entry.status ? String(entry.status) : '';
      if (!status && entry.used === false) status = 'not used';
      return `<span class="service-badge">${esc(label)}${status ? ` <span class="service-status">${esc(status)}</span>` : ''}</span>`;
    }).join('');
    return `<div class="service-badges" aria-label="Services">${badges}</div>`;
  }
  const placeholders = SERVICE_PLACEHOLDERS.map((service) => (
    `<span class="service-badge is-placeholder" title="Service usage is not connected yet">${esc(SERVICE_LABELS[service] || service)}<span class="sr-only"> usage not available yet</span> <span aria-hidden="true">—</span></span>`
  )).join('');
  return `<div class="service-badges" aria-label="Services">${placeholders}</div>`;
}

const SERVICE_COUNT_LABELS = {
  tasks: 'Tasks',
  goals: 'Goals',
  open_action_items: 'Open action items',
  queue: 'Queue',
  employees: 'Employees',
  teams: 'Teams',
  positions: 'Positions',
  reporting_edges: 'Reporting edges',
  draft_employees: 'Draft employees',
  contracts: 'Contracts',
};

function countLabel(service, key) {
  if (service === 'context4') {
    if (key === 'goals') return 'Goals with context';
    if (key === 'employees') return 'Employees with context';
    if (key === 'total') return 'Total pointers';
  }
  return SERVICE_COUNT_LABELS[key] || String(key).replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase());
}

function externalHref(value) {
  const href = typeof value === 'string' ? value.trim() : '';
  return /^https?:\/\//i.test(href) ? href : null;
}

function serviceStatusText(card, status) {
  if (card && card.note) return String(card.note);
  if (status === 'used') return 'Used';
  return status.replace(/_/g, ' ');
}

function serviceCardHtml(card, { detail = false } = {}) {
  const service = String(card && card.service || '').toLowerCase();
  const name = (card && card.name) || SERVICE_LABELS[service]
    || service.replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase());
  const rawStatus = String(card && card.status || (card && card.used === false ? 'not_used' : 'used')).toLowerCase();
  const status = safeToken(rawStatus, 'not_used');
  const statusText = serviceStatusText(card, rawStatus);
  const counts = card && card.counts && typeof card.counts === 'object' && !Array.isArray(card.counts)
    ? Object.entries(card.counts).filter(([, value]) => typeof value === 'number' && Number.isFinite(value))
    : [];
  const countsHtml = counts.length
    ? `<dl class="service-counts">${counts.map(([key, value]) => (
      `<div class="service-count"><dt>${esc(countLabel(service, key))}</dt><dd>${esc(String(value))}</dd></div>`
    )).join('')}</dl>`
    : '';
  const link = externalHref(card && card.link_url);
  const linkHtml = link
    ? `<a class="service-link" href="${esc(link)}" rel="noopener">Open ${esc(name)}</a>`
    : '';
  const metaHtml = [];
  if (detail && card && card.last_activity_at) {
    const iso = String(card.last_activity_at);
    metaHtml.push(`<p class="service-meta">Last activity: <time datetime="${esc(iso)}">${esc(iso)}</time></p>`);
  }
  if (!counts.length && rawStatus === 'not_used') {
    metaHtml.push('<p class="service-meta">This service is not used in this workspace.</p>');
  }
  return `<li class="card service-card" data-service="${esc(service)}" data-status="${esc(rawStatus)}">
      <div class="service-head">
        <h3 class="service-name">${esc(name)}</h3>
        <span class="service-state is-${esc(status)}">${esc(statusText)}</span>
      </div>
      ${countsHtml}
      ${metaHtml.join('\n      ')}
      ${linkHtml}
    </li>`;
}

function serviceCardsHtml(services, { detail = false } = {}) {
  const cards = asList(services, 'services');
  if (!cards.length) {
    return `<div class="empty">
        <p class="empty-title">Service usage is not available yet</p>
        <p>Usage counts will appear here when the service registry reports them.</p>
      </div>`;
  }
  return `<ul class="service-list${detail ? ' service-list-detail' : ''}" aria-label="Service usage">${cards.map((card) => serviceCardHtml(card, { detail })).join('')}</ul>`;
}

function archivedBannerHtml(workspace, { canManage = false } = {}) {
  if (!workspace || !workspace.archived_at) return '';
  return `<div class="banner archived" role="status">
    <strong>This workspace is archived.</strong> It is hidden from the workspace list and is read-only until restored.${canManage ? ' Restore it from workspace settings.' : ''}
  </div>`;
}

function shell({ title, ctx = {}, active = '', workspace = null, body = '', flash = '' }) {
  const scriptHtml = ctx.scriptSrc && String(ctx.scriptSrc).startsWith('/')
    ? `<script src="${esc(ctx.scriptSrc)}" defer></script>`
    : `<script>${SPACES_UI_SCRIPT_BODY}</script>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${FAVICON_LINKS}
<title>${esc(title)} — Tenon Spaces</title>
<style>
${SPACES_CSS}
</style>
${ctx.csrf ? `<meta name="csrf-token" content="${esc(ctx.csrf)}">` : ''}
</head>
<body>
<main>
${siteHeaderHtml({ ctx, active, workspace })}
${renderFlash(flash)}
${body}
<footer>
  <a href="https://tenon.page/">Tenon</a>
  <a href="https://tenon.page/privacy">Privacy</a>
  <a href="https://tenon.page/terms">Terms</a>
  <a href="https://tenon.page/support">Support</a>
</footer>
</main>
${scriptHtml}
</body>
</html>`;
}

// --- Pages ------------------------------------------------------------------

export function renderWorkspacesPage({ ctx = {}, workspaces, flash = '', error = null } = {}) {
  const list = asList(workspaces, 'workspaces');
  const email = ctx.user && (ctx.user.email || ctx.user.name);
  const sub = email ? `Signed in as ${esc(email)}` : 'Every workspace you belong to.';
  const rows = list.map((ws) => {
    const slug = ws && ws.slug ? String(ws.slug) : '';
    const name = (ws && (ws.name || slug)) || 'Untitled workspace';
    const href = slug ? localHref(`/w/${encodeURIComponent(slug)}`, ctx) : null;
    const role = safeToken(ws && ws.role, 'member');
    const nameHtml = href
      ? `<a class="ws-name" href="${esc(href)}">${esc(name)}</a>`
      : `<span class="ws-name">${esc(name)}</span>`;
    const archived = ws && ws.archived_at ? '<span class="badge badge-archived">Archived</span>' : '';
    return `<li class="card ws-row">
      <div class="ws-main">
        <div class="ws-head">
          ${nameHtml}
          <span class="badge role-${esc(role)}">${esc(role)}</span>
          ${archived}
        </div>
        <div class="ws-meta">${slug ? `<code class="ws-slug">${esc(slug)}</code>` : '<span class="ws-slug">no slug</span>'}</div>
      </div>
      ${serviceBadgesHtml(ws || {})}
    </li>`;
  }).join('');
  const body = `<div class="page-head">
    <div>
      <h1>Your workspaces</h1>
      <div class="sub">${sub}</div>
    </div>
    <a class="btn primary" href="${esc(localHref('/new', ctx))}">Create workspace</a>
  </div>
  ${errorBanner(error)}
  ${list.length
    ? `<ul class="ws-list">${rows}</ul>`
    : `<div class="empty">
        <p class="empty-title">No workspaces yet</p>
        <p>You don't belong to any workspace. Create one to get started.</p>
        <p><a class="btn primary" href="${esc(localHref('/new', ctx))}">Create your first workspace</a></p>
      </div>`}`;
  return shell({ title: 'Your workspaces', ctx, active: 'workspaces', body, flash });
}

export function renderWorkspaceOverviewPage({
  ctx = {},
  workspace = {},
  services = [],
  memberCount = 0,
  flash = '',
} = {}) {
  const slug = String(workspace.slug || '');
  const name = String(workspace.name || slug || 'Workspace');
  const role = safeToken(workspace.role, 'member');
  const archived = Boolean(workspace.archived_at);
  const canManage = isAdminRole(workspace.role);
  const count = Number.isFinite(Number(memberCount)) ? Math.max(0, Number(memberCount)) : 0;
  const overviewPath = `/w/${encodeURIComponent(slug)}`;
  const servicesPath = `${overviewPath}/services`;
  const settingsPath = `${overviewPath}/settings`;
  const body = `<a class="back" href="${esc(localHref('/', ctx))}">← Your workspaces</a>
  <div class="page-head">
    <div>
      <div class="ws-head">
        <h1>${esc(name)}</h1>
        ${archived ? '<span class="badge badge-archived">Archived</span>' : ''}
      </div>
      <div class="sub">Your role: <span class="badge role-${esc(role)}">${esc(workspace.role || role)}</span> · ${count} ${count === 1 ? 'member' : 'members'} · <code class="ws-slug">${esc(slug)}</code></div>
    </div>
    <a class="btn" href="${esc(localHref(settingsPath, ctx))}">Workspace settings</a>
  </div>
  ${archivedBannerHtml(workspace, { canManage })}
  <section aria-labelledby="services-heading">
    <div class="section-head">
      <h2 id="services-heading">Services</h2>
      <a class="btn" href="${esc(localHref(servicesPath, ctx))}">Service usage details</a>
    </div>
    ${serviceCardsHtml(services)}
  </section>`;
  return shell({ title: name, ctx, active: 'overview', workspace, body, flash });
}

export function renderServicesPage({
  ctx = {},
  workspace = {},
  services = [],
  flash = '',
} = {}) {
  const slug = String(workspace.slug || '');
  const name = String(workspace.name || slug || 'Workspace');
  const archived = Boolean(workspace.archived_at);
  const canManage = isAdminRole(workspace.role);
  const overviewPath = `/w/${encodeURIComponent(slug)}`;
  const body = `<a class="back" href="${esc(localHref(overviewPath, ctx))}">← Workspace overview</a>
  <div class="page-head">
    <div>
      <div class="ws-head">
        <h1>Services</h1>
        ${archived ? '<span class="badge badge-archived">Archived</span>' : ''}
      </div>
      <div class="sub">${esc(name)} · <code class="ws-slug">${esc(slug)}</code></div>
    </div>
  </div>
  ${archivedBannerHtml(workspace, { canManage })}
  ${serviceCardsHtml(services, { detail: true })}
  <p class="form-note">Usage counts only — no names, emails, titles or records. Context4 pointers are counted, not exported.</p>`;
  return shell({ title: 'Services', ctx, active: 'services', workspace, body, flash });
}

export function renderCreateWorkspacePage({
  ctx = {},
  values = {},
  error = null,
  errorCode = null,
  status = null,
  fieldErrors = {},
  flash = '',
} = {}) {
  const v = { name: values && values.name != null ? String(values.name) : '', slug: values && values.slug != null ? String(values.slug) : '' };
  const errs = normalizeFieldErrors({ error, errorCode, status, fieldErrors });
  const action = ctx.createAction || localHref('/new', ctx);
  const api = `${typeof ctx.apiBase === 'string' ? ctx.apiBase.replace(/\/+$/, '') : ''}/api/workspaces`;
  const body = `<a class="back" href="${esc(localHref('/', ctx))}">← Your workspaces</a>
  <h1>Create workspace</h1>
  <div class="sub">A workspace holds your goals, tasks, agents and crew. You can rename it later.</div>
  ${errorBanner(error, errorCode, status)}
  <form method="post" action="${esc(action)}" class="form" id="create-workspace-form" data-suggest-slug data-api="${esc(api)}" data-api-method="POST" data-success-kind="settings" data-success-flash="created" novalidate>
    ${hiddenCsrf(ctx)}
    <div class="banner err" data-form-error role="alert" hidden></div>
    ${fieldHtml({
      id: 'workspace-name',
      name: 'name',
      label: 'Workspace name',
      value: v.name,
      maxlength: WORKSPACE_NAME_MAX,
      hint: 'Shown in the workspace chooser and settings.',
      error: errs.name || '',
      autocomplete: 'organization',
    })}
    ${fieldHtml({
      id: 'workspace-slug',
      name: 'slug',
      label: 'Workspace slug',
      value: v.slug,
      maxlength: WORKSPACE_SLUG_MAX,
      pattern: WORKSPACE_SLUG_RE.source.replace(/^\^|\$$/g, ''),
      hint: 'Lowercase letters, digits and hyphens; must start with a letter or digit. Suggested from the name — edit it if you like. Used in the URL: spaces.tenon.page/w/<strong>your-slug</strong>.',
      error: errs.slug || '',
      extra: 'autocapitalize="none" autocorrect="off" spellcheck="false"',
    })}
    <div class="form-actions">
      <button type="submit" class="btn primary">Create workspace</button>
      <a class="btn" href="${esc(localHref('/', ctx))}">Cancel</a>
    </div>
  </form>`;
  return shell({ title: 'Create workspace', ctx, active: 'workspaces', body, flash });
}

export function renderSettingsPage({
  ctx = {},
  workspace = {},
  values = null,
  error = null,
  errorCode = null,
  status = null,
  fieldErrors = {},
  flash = '',
} = {}) {
  const v = values
    ? {
        name: values.name != null ? String(values.name) : '',
        slug: values.slug != null ? String(values.slug) : '',
        confirm_slug: values.confirm_slug != null ? String(values.confirm_slug) : '',
      }
    : { name: String(workspace.name || ''), slug: String(workspace.slug || ''), confirm_slug: '' };
  const errs = normalizeFieldErrors({ error, errorCode, status, fieldErrors });
  const currentSlug = String(workspace.slug || v.slug || '');
  const action = localHref(`/w/${encodeURIComponent(currentSlug)}/settings`, ctx);
  const apiPrefix = typeof ctx.apiBase === 'string' ? ctx.apiBase.replace(/\/+$/, '') : '';
  const api = workspace.id ? `${apiPrefix}/api/workspaces/${encodeURIComponent(workspace.id)}` : '';
  const role = workspace.role ? `<span class="badge role-${esc(safeToken(workspace.role))}">${esc(workspace.role)}</span>` : '';
  const archived = Boolean(workspace.archived_at);
  const archivedBadge = archived ? ' <span class="badge badge-archived">Archived</span>' : '';
  const canManage = isAdminRole(workspace.role);
  const archiveHtml = `<section class="card danger-zone" aria-labelledby="archive-workspace-heading">
    <h2 id="archive-workspace-heading">Archive workspace</h2>
    <p class="section-note">Archiving hides this workspace from the workspace list, revokes pending invites and makes it read-only. You can restore it later.</p>
    <form method="post" action="${esc(localHref(`/w/${encodeURIComponent(currentSlug)}/archive`, ctx))}" class="form" id="archive-workspace-form" novalidate>
      ${hiddenCsrf(ctx)}
      ${fieldHtml({
        id: 'archive-confirm-slug',
        name: 'confirm_slug',
        label: 'Type the workspace slug to confirm',
        value: v.confirm_slug,
        maxlength: WORKSPACE_SLUG_MAX,
        hint: `Type <strong>${esc(currentSlug)}</strong> to confirm archiving this workspace.`,
        error: errs.confirm_slug || '',
        extra: 'autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false"',
      })}
      <div class="form-actions">
        <button type="submit" class="btn danger">Archive workspace</button>
      </div>
    </form>
  </section>`;
  const restoreHtml = `<section class="card danger-zone" aria-labelledby="restore-workspace-heading">
    <h2 id="restore-workspace-heading">Restore workspace</h2>
    <p class="section-note">This workspace is archived. Restoring makes it active again; revoked invites stay revoked.</p>
    <form method="post" action="${esc(localHref(`/w/${encodeURIComponent(currentSlug)}/restore`, ctx))}" class="form" id="restore-workspace-form">
      ${hiddenCsrf(ctx)}
      <div class="form-actions">
        <button type="submit" class="btn primary">Restore workspace</button>
      </div>
    </form>
  </section>`;
  const lifecycleHtml = canManage ? (archived ? restoreHtml : archiveHtml) : '';
  const body = `<a class="back" href="${esc(localHref('/', ctx))}">← Your workspaces</a>
  <div class="page-head">
    <div>
      <h1>Workspace settings</h1>
      <div class="sub">${esc(workspace.name || v.name || 'Workspace')} · ${esc(currentSlug)} ${role}${archivedBadge}</div>
    </div>
  </div>
  ${archivedBannerHtml(workspace, { canManage })}
  ${errorBanner(error, errorCode, status)}
  <form method="post" action="${esc(action)}" class="form" id="workspace-settings-form" data-api="${esc(api)}" data-api-method="PATCH" data-success-kind="settings" data-success-flash="renamed" novalidate>
    ${hiddenCsrf(ctx)}
    <div class="banner err" data-form-error role="alert" hidden></div>
    ${fieldHtml({
      id: 'workspace-name',
      name: 'name',
      label: 'Workspace name',
      value: v.name,
      maxlength: WORKSPACE_NAME_MAX,
      hint: 'Shown in the workspace chooser and settings.',
      error: errs.name || '',
      autocomplete: 'organization',
    })}
    ${fieldHtml({
      id: 'workspace-slug',
      name: 'slug',
      label: 'Workspace slug',
      value: v.slug,
      maxlength: WORKSPACE_SLUG_MAX,
      pattern: WORKSPACE_SLUG_RE.source.replace(/^\^|\$$/g, ''),
      hint: 'Lowercase letters, digits and hyphens; must start with a letter or digit.',
      error: errs.slug || '',
      extra: 'autocapitalize="none" autocorrect="off" spellcheck="false"',
    })}
    <p class="form-note">Changing the slug changes the workspace URL. Existing links to the old slug will stop working.</p>
    <div class="form-actions">
      <button type="submit" class="btn primary">Save changes</button>
      <a class="btn" href="${esc(localHref('/', ctx))}">Cancel</a>
    </div>
  </form>
  ${lifecycleHtml}`;
  return shell({ title: 'Workspace settings', ctx, active: 'settings', workspace, body, flash });
}

export function renderMessagePage({
  ctx = {},
  title = 'Not found',
  message = '',
  link = null,
  linkLabel = 'Back',
  flash = '',
} = {}) {
  const href = link || localHref('/', ctx);
  const body = `<div class="card message-card">
    <h1>${esc(title)}</h1>
    <p>${esc(message)}</p>
    <p><a class="btn" href="${esc(href)}">${esc(linkLabel)}</a></p>
  </div>`;
  return shell({ title, ctx, body, flash });
}

// --- Slug suggestion / login ------------------------------------------------

export function suggestSlug(name) {
  return String(name || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, WORKSPACE_SLUG_MAX)
    .replace(/-+$/g, '');
}

export function loginRedirectUrl({ returnTo = null } = {}) {
  const url = new URL(TENON_LOGIN_URL);
  if (typeof returnTo === 'string' && returnTo.startsWith('/') && !returnTo.startsWith('//') && !returnTo.includes('\\') && !returnTo.includes('..')) {
    url.searchParams.set('redirect_to', returnTo);
  }
  return url.toString();
}

export function renderLoginRedirectPage({ ctx = {}, returnTo = null } = {}) {
  const href = ctx.tenonLoginUrl || loginRedirectUrl({ returnTo });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="0;url=${esc(href)}">
${FAVICON_LINKS}
<title>Sign in — Tenon Spaces</title>
<style>
${SPACES_CSS}
</style>
</head>
<body>
<main>
${siteHeaderHtml({ ctx, active: '' })}
<div class="card message-card">
  <h1>Sign in</h1>
  <p>Tenon Spaces uses your Tenon account. Redirecting to Tenon sign in…</p>
  <p><a class="btn primary" href="${esc(href)}">Continue to Tenon sign in</a></p>
</div>
</main>
</body>
</html>`;
}
