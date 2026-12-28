// Tenon Spaces — server-rendered HTML for the M0.1 UI slice.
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
// Response bodies are not fixed yet; renderers accept either a bare object/array or
// `{workspace}` / `{workspaces}` wrappers and only read fields named in the outline.
// M0.2 adds `/w/:slug/crew/copy` (renderCrewCopyPage / renderCrewCopyResult):
// `workspace` is the source workspace; the picker selects the target workspace.
// M0.5 adds `/w/:slug/crew/move` (renderCrewMovePage / renderCrewMoveResult):
// same picker, a preview with the "N tasks stay in A" warning and quiesce
// blockers, a typed source-slug confirm, and a result page.

import crypto from 'node:crypto';
import { esc, WORKSPACE_NAME_MAX, WORKSPACE_SLUG_MAX, WORKSPACE_SLUG_RE } from '../lib/core.mjs';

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
  .empty { background: #fff; border: 1px dashed #d1d5db; border-radius: 12px; padding: 16px; color: #6b7280; }
  .empty-title { font-weight: 700; color: #0F172A; margin: 0 0 4px; }
  .empty p { margin: 0 0 8px; }
  .empty p:last-child { margin-bottom: 0; }
  .banner { padding: 10px 12px; border-radius: 10px; margin: 10px 0; font-size: .9rem; }
  .banner.err { background: #fee2e2; color: #991b1b; border: 1px solid #fecaca; font-weight: 600; }
  .banner.ok { background: #dcfce7; color: #166534; border: 1px solid #bbf7d0; font-weight: 600; }
  .banner.warn { background: #fef3c7; color: #92400e; border: 1px solid #fde68a; font-weight: 600; }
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
  .badge-occupied { background: #fef3c7; color: #92400e; }
  .copy-targets { border: 0; padding: 0; margin: 0 0 14px; min-width: 0; }
  .copy-targets legend { display: block; font-weight: 700; font-size: .85rem; margin-bottom: 6px; padding: 0; color: #0F172A; }
  .copy-target { display: flex; align-items: flex-start; gap: 10px; min-height: 44px; margin-bottom: 8px; padding: 10px 12px; border: 1px solid #d1d5db; border-radius: 10px; background: #fff; cursor: pointer; min-width: 0; overflow-wrap: anywhere; }
  .copy-target input[type="radio"] { flex: 0 0 auto; width: 20px; height: 20px; margin: 2px 0 0; accent-color: #0F172A; }
  .copy-target-body { display: flex; flex-direction: column; gap: 3px; flex: 1 1 auto; min-width: 0; }
  .copy-target-name { font-weight: 700; color: #0F172A; overflow-wrap: anywhere; }
  .copy-target-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; color: #6b7280; font-size: .82rem; min-width: 0; }
  .copy-target.is-disabled { background: #f8fafc; color: #6b7280; cursor: not-allowed; }
  .copy-target.is-disabled .copy-target-name { color: #6b7280; }
  .copy-counts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(140px, 100%), 1fr)); gap: 8px; list-style: none; padding: 0; margin: 10px 0; }
  .copy-count { min-width: 0; padding: 10px 12px; border: 1px solid #e5e7eb; border-radius: 10px; background: #fff; overflow-wrap: anywhere; }
  .copy-count-num { display: block; font-size: 1.4rem; font-weight: 800; line-height: 1.1; color: #0F172A; }
  .copy-count-label { display: block; font-size: .82rem; color: #4b5563; }
  .copy-count-detail { display: block; margin-top: 2px; font-size: .75rem; color: #6b7280; }
  .copy-panel { min-width: 0; margin: 14px 0; padding: 14px; border: 1px solid #e5e7eb; border-radius: 12px; background: #fff; overflow-wrap: anywhere; }
  .copy-panel h2 { margin: 0 0 6px; }
  .copy-panel .sub { margin-bottom: 8px; }
  .copy-includes, .copy-what-stays, .copy-warnings { margin: 8px 0 0; padding-left: 20px; }
  .copy-includes li, .copy-what-stays li, .copy-warnings li { margin-bottom: 5px; }
  .copy-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 12px 0; }
  .copy-confirm { min-width: 0; }
  .copy-target-name, .copy-count-label { overflow-wrap: anywhere; }
  .field .optional { font-weight: 400; color: #6b7280; }
  .move-stayed p { margin: 6px 0 0; font-weight: 400; }
  .move-stayed-list { display: flex; flex-wrap: wrap; gap: 4px 12px; list-style: none; padding: 0; margin: 8px 0 0; font-weight: 400; }
  .move-stayed-list li { min-width: 0; overflow-wrap: anywhere; }
  .move-blockers { list-style: none; padding: 0; margin: 8px 0 0; }
  .move-blocker { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; min-width: 0; padding: 8px 0; border-top: 1px solid #f3f4f6; overflow-wrap: anywhere; }
  .move-blocker:first-child { border-top: 0; padding-top: 0; }
  .move-blocker-name { font-weight: 700; color: #0F172A; }
  .move-confirm-field label code { font-size: .82rem; }
  @media (max-width: 640px) {
    body { padding: 10px; }
    .site-header { gap: 8px; }
    .site-brand img { width: 140px; }
    .site-tabs { order: 3; width: 100%; flex-wrap: nowrap; overflow-x: auto; padding-bottom: 2px; }
    .site-tabs a { white-space: nowrap; }
    .site-user-email { max-width: 140px; }
    .page-head { align-items: flex-start; }
    .page-head .btn { width: 100%; }
    .ws-row { flex-direction: column; }
    .service-badges { width: 100%; }
    .copy-target { padding: 10px; }
    .copy-counts { grid-template-columns: minmax(0, 1fr); }
    .copy-actions { flex-direction: column; align-items: stretch; }
    .copy-actions .btn { width: 100%; }
    .move-blocker { flex-direction: column; align-items: flex-start; }
  }
  @media (max-width: 360px) {
    body { padding: 8px; }
    .copy-panel, .copy-count { padding: 10px; }
    .copy-count-num { font-size: 1.25rem; }
    .move-stayed-list { flex-direction: column; }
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
  }
  const message = typeof error === 'string'
    ? error
    : (error && typeof error === 'object' ? (error.message || error.error || '') : '');
  const code = errorCode || (error && typeof error === 'object' ? error.code : null);
  if (!out.slug) {
    if (code === 'slug_taken' || status === 409) {
      out.slug = 'That slug is already taken. Choose another.';
    } else if (code === 'invalid_slug' || code === 'bad_slug') {
      out.slug = 'Use lowercase letters, digits and hyphens; start with a letter or digit.';
    } else if (status === 400 && /slug/i.test(message) && !/name/i.test(message)) {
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
    const href = slug ? localHref(`/w/${encodeURIComponent(slug)}/settings`, ctx) : null;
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
    ? { name: values.name != null ? String(values.name) : '', slug: values.slug != null ? String(values.slug) : '' }
    : { name: String(workspace.name || ''), slug: String(workspace.slug || '') };
  const errs = normalizeFieldErrors({ error, errorCode, status, fieldErrors });
  const currentSlug = String(workspace.slug || v.slug || '');
  const action = localHref(`/w/${encodeURIComponent(currentSlug)}/settings`, ctx);
  const apiPrefix = typeof ctx.apiBase === 'string' ? ctx.apiBase.replace(/\/+$/, '') : '';
  const api = workspace.id ? `${apiPrefix}/api/workspaces/${encodeURIComponent(workspace.id)}` : '';
  const role = workspace.role ? `<span class="badge role-${esc(safeToken(workspace.role))}">${esc(workspace.role)}</span>` : '';
  const body = `<a class="back" href="${esc(localHref('/', ctx))}">← Your workspaces</a>
  <div class="page-head">
    <div>
      <h1>Workspace settings</h1>
      <div class="sub">${esc(workspace.name || v.name || 'Workspace')} · ${esc(currentSlug)} ${role}</div>
    </div>
  </div>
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
  </form>`;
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

// --- Crew copy (M0.2) -------------------------------------------------------

const COPY_STAYS = [
  { label: 'Tasks', detail: 'goals, tasks and action items stay in the source workspace' },
  { label: 'Context packs', detail: 'pointers are not copied as grants' },
  { label: 'API keys', detail: 'each workspace keeps its own keys' },
  { label: 'Members', detail: 'membership and invites stay per workspace' },
  { label: 'Reviews', detail: 'performance reviews are not copied' },
  { label: 'Contracts', detail: 'contracts are not copied' },
];

function withCsrf(ctx, csrf) {
  const base = ctx && typeof ctx === 'object' ? { ...ctx } : {};
  const token = csrf || base.csrf;
  if (token) base.csrf = token;
  return base;
}

function safeDomId(value, fallback = 'target') {
  const token = String(value || '').replace(/[^a-zA-Z0-9_-]/g, '-').replace(/^-+|-+$/g, '');
  return token || fallback;
}

function workspaceKey(ws) {
  if (!ws || typeof ws !== 'object') return '';
  return String(ws.id || ws.workspace_id || ws.slug || '');
}

function workspaceName(ws, fallback = 'Untitled workspace') {
  if (!ws || typeof ws !== 'object') return fallback;
  return String(ws.name || ws.slug || ws.id || fallback);
}

function sameWorkspace(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const aid = a.id || a.workspace_id;
  const bid = b.id || b.workspace_id;
  if (aid && bid) return String(aid) === String(bid);
  return Boolean(a.slug && b.slug && String(a.slug) === String(b.slug));
}

function targetMatches(ws, ref) {
  if (!ws || !ref) return false;
  if (typeof ref === 'object') return sameWorkspace(ws, ref);
  const token = String(ref).trim();
  if (!token) return false;
  return String(ws.id || ws.workspace_id || '') === token || String(ws.slug || '') === token;
}

function targetHasOrg(ws) {
  if (!ws || typeof ws !== 'object') return false;
  if (ws.has_org === true || ws.hasOrg === true || ws.has_workforce_org === true || ws.hasWorkforceOrg === true) return true;
  if (ws.workforce_has_org === true || ws.workforceHasOrg === true) return true;
  if (ws.org === true) return true;
  if (ws.org && typeof ws.org === 'object') {
    if (ws.org.exists === false || ws.org.has_org === false) return false;
    return true;
  }
  if (ws.workforce && typeof ws.workforce === 'object') {
    if (ws.workforce.has_org === true || ws.workforce.org === true) return true;
    if (ws.workforce.org && typeof ws.workforce.org === 'object') return true;
  }
  return false;
}

function copyTargetCandidates(workspace, workspaces) {
  return asList(workspaces, 'workspaces').filter((ws) => ws && typeof ws === 'object' && !sameWorkspace(ws, workspace));
}

function countValue(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'object') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

function pickCount(...values) {
  for (const value of values) {
    const n = countValue(value);
    if (n !== null) return n;
  }
  return 0;
}

function pickCountOrNull(...values) {
  for (const value of values) {
    const n = countValue(value);
    if (n !== null) return n;
  }
  return null;
}

function copyCountsFrom(input) {
  const root = input && typeof input === 'object' ? input : {};
  const counts = root.counts && typeof root.counts === 'object' ? root.counts : {};
  const source = root.source && typeof root.source === 'object' ? root.source : {};
  const summary = root.summary && typeof root.summary === 'object' && root.summary.counts && typeof root.summary.counts === 'object'
    ? root.summary.counts
    : {};
  const employeesObj = root.employees && typeof root.employees === 'object' ? root.employees : {};
  const employees = pickCount(counts.employees, source.employees, root.employees, employeesObj.total, summary.employees);
  const teams = pickCount(counts.teams, source.teams, root.teams, summary.teams);
  const positions = pickCount(counts.positions, source.positions, root.positions, summary.positions);
  const edges = pickCount(
    counts.reporting_edges,
    counts.edges,
    source.reporting_edges,
    source.edges,
    root.reporting_edges,
    root.edges,
    summary.reporting_edges,
  );
  const edgesActive = pickCountOrNull(counts.edges_active, source.edges_active, root.edges_active, summary.edges_active);
  const edgesEnded = pickCountOrNull(counts.edges_ended, source.edges_ended, root.edges_ended, summary.edges_ended);
  const draft = pickCountOrNull(counts.draft_employees, employeesObj.draft, summary.draft_employees, source.draft_employees);
  const org = pickCount(counts.org, source.org, root.org, 1);
  return {
    org,
    employees,
    teams,
    positions,
    edges,
    edges_active: edgesActive,
    edges_ended: edgesEnded,
    draft,
  };
}

function unwrapPreview(preview) {
  if (preview && typeof preview === 'object' && preview.preview && typeof preview.preview === 'object'
    && !preview.counts && !preview.dry_run && !preview.to_workspace_id) {
    return preview.preview;
  }
  return preview && typeof preview === 'object' ? preview : null;
}

function selectedTargetRef({ values = {}, preview = null } = {}) {
  const v = values && typeof values === 'object' ? values : {};
  const p = preview && typeof preview === 'object' ? preview : null;
  const pTarget = p && p.target && typeof p.target === 'object' ? p.target : null;
  const refs = [
    v.target_workspace_id,
    v.target,
    v.to_workspace_id,
    p && p.to_workspace_id,
    p && p.target_workspace_id,
    p && p.target_id,
    pTarget && (pTarget.id || pTarget.workspace_id || pTarget.slug),
    p && p.to_workspace_slug,
  ];
  for (const ref of refs) {
    if (ref !== undefined && ref !== null && String(ref).trim()) return String(ref).trim();
  }
  return '';
}

function resolvePreviewTarget(preview, workspaces, values) {
  const ref = selectedTargetRef({ values, preview });
  const list = asList(workspaces, 'workspaces');
  if (ref) {
    const found = list.find((ws) => targetMatches(ws, ref));
    if (found) return found;
  }
  const raw = preview && preview.target && typeof preview.target === 'object' ? preview.target : null;
  if (raw && (raw.id || raw.workspace_id || raw.slug || raw.name)) return raw;
  if (preview && preview.to_workspace && typeof preview.to_workspace === 'object') return preview.to_workspace;
  return ref ? { id: ref } : null;
}

function resolveResultTarget({ workspace, workspaces, result, target }) {
  if (target && typeof target === 'object') return target;
  if (typeof target === 'string' && target.trim()) {
    const ref = target.trim();
    const found = asList(workspaces, 'workspaces').find((ws) => targetMatches(ws, ref));
    return found || { id: ref, slug: ref };
  }
  const res = result && typeof result === 'object' ? result : {};
  const direct = res.workspace || res.target_workspace || res.to_workspace || res.target;
  if (direct && typeof direct === 'object') {
    const ref = direct.id || direct.workspace_id;
    if (ref && !direct.slug) {
      const found = asList(workspaces, 'workspaces').find((ws) => targetMatches(ws, ref));
      if (found) return { ...found, ...direct };
    }
    return direct;
  }
  const ref = (typeof direct === 'string' && direct.trim())
    || (res.to_workspace_id && String(res.to_workspace_id))
    || (res.target_workspace_id && String(res.target_workspace_id))
    || (res.to_workspace_slug && String(res.to_workspace_slug));
  if (!ref) return null;
  const found = asList(workspaces, 'workspaces').find((ws) => targetMatches(ws, ref));
  if (found) return found;
  const slug = res.to_workspace_slug ? String(res.to_workspace_slug) : '';
  return { id: String(ref), ...(slug ? { slug } : {}) };
}

function previewIsOccupied(preview, errorCode, target) {
  if (String(errorCode || '').toLowerCase() === 'target_has_org') return true;
  if (target && targetHasOrg(target)) return true;
  if (!preview || typeof preview !== 'object') return false;
  if (preview.target_has_org === true || preview.has_org === true) return true;
  if (preview.target && typeof preview.target === 'object' && preview.target.has_org === true) return true;
  return false;
}

function crewCopyErrorMessage(error, errorCode, status) {
  const obj = error && typeof error === 'object' ? error : {};
  const code = String(errorCode || obj.code || obj.errorCode || '').toLowerCase();
  const explicit = typeof error === 'string'
    ? error.trim()
    : String(obj.message || obj.error || '').trim();
  let message = '';
  switch (code) {
    case 'target_has_org':
      message = 'That workspace already has a crew. Pick a different target.';
      break;
    case 'workspace_archived':
      message = 'Archived workspaces can\'t copy or receive a crew.';
      break;
    case 'forbidden':
      message = 'Only workspace owners or admins can copy a crew.';
      break;
    case 'not_found':
      message = 'That workspace isn\'t available. Pick another target.';
      break;
    case 'same_workspace':
      message = 'Source and target workspaces must differ.';
      break;
    case 'workspace_mismatch':
      message = 'The selected target didn\'t match the request. Try again.';
      break;
    case 'invalid_request':
      message = explicit || 'Choose a target workspace and try again.';
      break;
    case 'workforce_unavailable':
      message = 'Workforce is unavailable right now. Try again.';
      break;
    case 'csrf':
      message = 'Your session expired. Reload the page and try again.';
      break;
    default:
      break;
  }
  if (!message) {
    if (explicit) message = explicit;
    else if (status === 403) message = 'Only workspace owners or admins can copy a crew.';
    else if (status === 404) message = 'That workspace isn\'t available. Pick another target.';
    else if (status === 409) message = 'That copy can\'t run right now. Check the target and try again.';
    else if (status === 400) message = 'Check the selected target and try again.';
    else if (status >= 500) message = 'Workforce is unavailable right now. Try again.';
  }
  return message;
}

function workspaceScopedPath(workspace, suffix, ctx) {
  const key = workspace && (workspace.slug || workspace.id || workspace.workspace_id);
  return localHref(key ? `/w/${encodeURIComponent(String(key))}${suffix}` : suffix, ctx);
}

function copyCountsHtml(counts, { result = false, mode = 'copy' } = {}) {
  const c = counts || {};
  const edgeDetail = c.edges_active !== null || c.edges_ended !== null
    ? [
      c.edges_active !== null ? `${c.edges_active} active` : '',
      c.edges_ended !== null ? `${c.edges_ended} ended` : '',
    ].filter(Boolean).join(' · ')
    : '';
  const employeeDetail = mode === 'move'
    ? 'IDs preserved'
    : (result
      ? (c.draft !== null && c.draft !== undefined ? `${c.draft} drafts` : 'all drafts')
      : 'all land as drafts');
  const items = [
    { key: 'employees', num: c.employees, label: 'employees', detail: employeeDetail },
    { key: 'teams', num: c.teams, label: 'teams', detail: '' },
    { key: 'edges', num: c.edges, label: 'reporting edges', detail: edgeDetail },
  ];
  if (c.positions) {
    items.push({ key: 'positions', num: c.positions, label: 'positions', detail: '' });
  }
  const rows = items.map((item) => `<li class="copy-count" data-count="${esc(item.key)}" aria-label="${esc(`${item.num} ${item.label}`)}">
        <strong class="copy-count-num">${esc(String(item.num))}</strong>
        <span class="copy-count-label">${esc(item.label)}</span>
        ${item.detail ? `<span class="copy-count-detail">${esc(item.detail)}</span>` : ''}
      </li>`).join('');
  const countsLabel = result
    ? (mode === 'move' ? 'Moved counts' : 'Copied counts')
    : 'Preview counts';
  return `<ul class="copy-counts" aria-label="${countsLabel}">${rows}</ul>`;
}

function copyTargetPickerHtml({ source, targets, selected, errorCode, ctx, verb = 'copy' }) {
  if (!targets.length) {
    return `<div class="empty">
      <p class="empty-title">No other workspaces</p>
      <p>You need a second workspace to ${esc(verb)} this crew into. Create one first, then come back.</p>
      <p><a class="btn" href="${esc(localHref('/new', ctx))}">Create workspace</a></p>
    </div>`;
  }
  const errorTargetOrg = String(errorCode || '').toLowerCase() === 'target_has_org';
  const items = targets.map((ws, index) => {
    const id = workspaceKey(ws) || `target-${index}`;
    const name = workspaceName(ws);
    const slug = ws.slug ? String(ws.slug) : '';
    const occupied = targetHasOrg(ws) || (errorTargetOrg && targetMatches(ws, selected));
    const archived = Boolean(ws.archived_at);
    const disabled = occupied || archived;
    const checked = !disabled && targetMatches(ws, selected);
    const inputId = `copy-target-${safeDomId(id, `target-${index}`)}`;
    const reasonId = `${inputId}-reason`;
    const reason = occupied ? 'Already has a crew' : (archived ? 'Archived' : '');
    const role = ws.role ? `<span class="badge role-${esc(safeToken(ws.role))}">${esc(String(ws.role))}</span>` : '';
    return `<label class="copy-target${disabled ? ' is-disabled' : ''}" for="${esc(inputId)}">
      <input type="radio" id="${esc(inputId)}" name="target_workspace_id" value="${esc(id)}"${checked ? ' checked' : ''}${disabled ? ' disabled' : ''}${disabled ? '' : ' required'}${reason ? ` aria-describedby="${esc(reasonId)}"` : ''}>
      <span class="copy-target-body">
        <span class="copy-target-name">${esc(name)}</span>
        <span class="copy-target-meta">
          ${slug ? `<code class="ws-slug">${esc(slug)}</code>` : ''}
          ${role}
          ${occupied ? `<span class="badge badge-occupied" id="${esc(reasonId)}">Already has a crew</span>` : ''}
          ${archived ? `<span class="badge badge-archived" id="${esc(reasonId)}">Archived</span>` : ''}
        </span>
      </span>
    </label>`;
  }).join('');
  const allDisabled = targets.every((ws) => targetHasOrg(ws) || Boolean(ws.archived_at));
  const note = allDisabled
    ? `<p class="form-note">All your other workspaces already have a crew or are archived. <a href="${esc(localHref('/new', ctx))}">Create a new workspace</a> to ${esc(verb)} this crew into.</p>`
    : (verb === 'copy'
      ? `<p class="form-note">Only workspaces without a Workforce crew can receive a copy.</p>`
      : `<p class="form-note">Only workspaces without a Workforce crew can receive the crew.</p>`);
  return `<fieldset class="copy-targets" aria-describedby="copy-target-note">
    <legend>Target workspace</legend>
    ${items}
    <p class="sr-only" id="copy-target-note">Choose a workspace without an existing Workforce crew.</p>
    ${note}
  </fieldset>`;
}

function copyNameFieldHtml({ value = '', sourceName = '' } = {}) {
  const placeholder = `${sourceName || 'Crew'} (copy)`;
  return `<div class="field">
      <label for="copy-org-name">New crew name <span class="optional">(optional)</span></label>
      <input id="copy-org-name" name="name" type="text" value="${esc(String(value || ''))}" maxlength="120" placeholder="${esc(placeholder)}" autocomplete="off">
      <p class="hint" id="copy-org-name-hint">Leave blank to use “${esc(placeholder)}”.</p>
    </div>`;
}

function copyIncludesHtml() {
  return `<section class="copy-panel" aria-labelledby="copy-includes-title">
    <h2 id="copy-includes-title">What gets copied</h2>
    <ul class="copy-includes">
      <li><strong>Org, teams and positions</strong> — new IDs with provenance back to the source.</li>
      <li><strong>Employees</strong> — prompts and spec fields copied byte-for-byte; everyone lands as a draft.</li>
      <li><strong>Reporting edges</strong> — all edges, active and ended, with dates.</li>
    </ul>
  </section>`;
}

function copyStaysHtml(sourceName) {
  const title = sourceName ? `What stays in ${sourceName}` : 'What stays in the source workspace';
  const items = COPY_STAYS.map((item) => `<li><strong>${esc(item.label)}</strong> — ${esc(item.detail)}</li>`).join('');
  return `<section class="copy-panel" aria-labelledby="copy-stays-title">
    <h2 id="copy-stays-title">${esc(title)}</h2>
    <p class="sub">Copying doesn't move or change anything in the source workspace.</p>
    <ul class="copy-what-stays">${items}</ul>
  </section>`;
}

function copyWarningsHtml() {
  return `<section class="copy-panel copy-warnings-panel" aria-labelledby="copy-warnings-title">
    <h2 id="copy-warnings-title">Before you copy</h2>
    <ul class="copy-warnings">
      <li>Copied employees land as <strong>drafts</strong>: no agent handle, no runtime state, and sync pending. Set them up in the target workspace before they can run.</li>
      <li>Tasks stay in the source workspace and are not linked to the copied crew.</li>
      <li>The source crew is not changed. This is a copy, not a move.</li>
    </ul>
  </section>`;
}

function copyPreviewCountsHtml({ preview, workspace, workspaces, values, errorCode, ctx }) {
  const counts = copyCountsFrom(preview);
  const target = resolvePreviewTarget(preview, workspaces, values);
  const targetName = target ? workspaceName(target, 'the selected workspace') : 'the selected workspace';
  const targetSlug = target && target.slug ? String(target.slug) : '';
  const occupied = previewIsOccupied(preview, errorCode, target);
  return `<section class="copy-panel" aria-labelledby="copy-preview-title">
    <h2 id="copy-preview-title">Preview: copy to ${esc(targetName)}</h2>
    <p class="sub">${targetSlug ? `Target: <code class="ws-slug">${esc(targetSlug)}</code>. ` : ''}Nothing has been copied yet.</p>
    ${copyCountsHtml(counts)}
    ${occupied ? '<div class="banner err" role="alert">That workspace already has a crew. Pick a different target.</div>' : ''}
  </section>`;
}

function copyConfirmHtml({ preview, workspace, workspaces, values, errorCode, ctx }) {
  if (!preview || typeof preview !== 'object') return '';
  const target = resolvePreviewTarget(preview, workspaces, values);
  if (previewIsOccupied(preview, errorCode, target)) return '';
  const targetId = target && (target.id || target.workspace_id)
    ? String(target.id || target.workspace_id)
    : String(preview.to_workspace_id || (values && values.target_workspace_id) || '');
  if (!targetId) return '';
  const targetName = target ? workspaceName(target, 'the target workspace') : 'the target workspace';
  const nameValue = preview.name != null ? String(preview.name) : String((values && values.name) || '');
  const action = workspaceScopedPath(workspace, '/crew/copy', ctx);
  return `<form method="post" action="${esc(action)}" class="copy-confirm" id="crew-copy-confirm-form">
    ${hiddenCsrf(ctx)}
    <input type="hidden" name="target_workspace_id" value="${esc(targetId)}">
    <input type="hidden" name="name" value="${esc(nameValue)}">
    <input type="hidden" name="dry_run" value="0">
    <input type="hidden" name="action" value="copy">
    <div class="copy-actions">
      <button type="submit" class="btn primary">Copy crew to ${esc(targetName)}</button>
      <a class="btn" href="${esc(action)}">Change target</a>
    </div>
  </form>`;
}

export function renderCrewCopyResult({
  ctx = {},
  workspace = {},
  result = null,
  target = null,
  workspaces = [],
  error = null,
  errorCode = null,
  status = null,
  csrf = null,
  flash = '',
} = {}) {
  const c = withCsrf(ctx, csrf);
  const source = workspace && typeof workspace === 'object' ? workspace : {};
  const sourceName = workspaceName(source, 'the source workspace');
  const sourcePath = workspaceScopedPath(source, '/crew/copy', c);
  const backHref = workspaceScopedPath(source, '/settings', c);
  const res = result && typeof result === 'object' ? result : {};
  const targetInfo = resolveResultTarget({ workspace: source, workspaces, result: res, target });
  const targetKey = targetInfo && (targetInfo.slug || targetInfo.id || targetInfo.workspace_id);
  const targetHref = targetKey ? localHref(`/w/${encodeURIComponent(String(targetKey))}`, c) : localHref('/', c);
  const targetName = targetInfo ? workspaceName(targetInfo, 'the new workspace') : 'the new workspace';
  const counts = copyCountsFrom(res);
  const hasResult = Boolean(result && typeof result === 'object' && Object.keys(result).length > 0);
  const message = crewCopyErrorMessage(error, errorCode, status);
  const errorHtml = message ? `<div class="banner err" role="alert">${esc(message)}</div>` : '';
  const resultHtml = hasResult ? `
    <div class="banner ok" role="status">Crew copied to ${esc(targetName)}.${res.replayed ? ' This copy was already completed; showing the existing result.' : ''}</div>
    <section class="copy-panel" aria-labelledby="copy-result-title">
      <h2 id="copy-result-title">What was copied</h2>
      ${copyCountsHtml(counts, { result: true })}
      <p class="form-note">All ${esc(String(counts.employees))} employees are drafts in ${esc(targetName)}. Set them up there before they can run.</p>
      ${res.transfer_id ? `<p class="form-note">Transfer ID: <code>${esc(String(res.transfer_id))}</code></p>` : ''}
    </section>
    ${copyStaysHtml(sourceName)}
    <div class="copy-actions">
      <a class="btn primary" href="${esc(targetHref)}">Open ${esc(targetName)}</a>
      <a class="btn" href="${esc(sourcePath)}">Copy another crew</a>
      <a class="btn" href="${esc(localHref('/', c))}">Your workspaces</a>
    </div>` : '';
  const body = `<a class="back" href="${esc(backHref)}">← ${esc(sourceName)}</a>
  <div class="page-head">
    <div>
      <h1>${hasResult ? 'Crew copied' : 'Copy crew'}</h1>
      <div class="sub">${hasResult
    ? `The crew from ${esc(sourceName)} is now in ${esc(targetName)}.`
    : `Copy the Workforce crew from ${esc(sourceName)} into another workspace.`}</div>
    </div>
  </div>
  ${errorHtml}
  ${resultHtml}
  ${hasResult ? '' : `<p><a class="btn" href="${esc(sourcePath)}">Back to copy crew</a></p>`}`;
  return shell({ title: hasResult ? 'Crew copied' : 'Copy crew', ctx: c, workspace: source, body, flash });
}

export function renderCrewCopyPage({
  ctx = {},
  workspace = {},
  workspaces = [],
  preview = null,
  result = null,
  values = {},
  error = null,
  errorCode = null,
  status = null,
  csrf = null,
  flash = '',
} = {}) {
  const c = withCsrf(ctx, csrf);
  if (result) {
    return renderCrewCopyResult({ ctx: c, workspace, result, workspaces, error, errorCode, status, flash });
  }
  const source = workspace && typeof workspace === 'object' ? workspace : {};
  const sourceName = workspaceName(source, 'this workspace');
  const sourcePath = workspaceScopedPath(source, '/crew/copy', c);
  const backHref = workspaceScopedPath(source, '/settings', c);
  const previewObj = unwrapPreview(preview);
  const valuesObj = values && typeof values === 'object' ? values : {};
  const selected = selectedTargetRef({ values: valuesObj, preview: previewObj });
  const nameValue = valuesObj.name != null
    ? String(valuesObj.name)
    : (previewObj && previewObj.name != null ? String(previewObj.name) : '');
  const code = errorCode || (error && typeof error === 'object' ? error.code : null);
  const message = crewCopyErrorMessage(error, code, status);
  const errorHtml = message ? `<div class="banner err" role="alert">${esc(message)}</div>` : '';
  const targets = copyTargetCandidates(source, workspaces);
  const hasEnabledTarget = targets.some((ws) => !targetHasOrg(ws) && !ws.archived_at);
  const body = `<a class="back" href="${esc(backHref)}">← ${esc(sourceName)}</a>
  <div class="page-head">
    <div>
      <h1>Copy crew</h1>
      <div class="sub">Copy the Workforce crew from ${esc(sourceName)} into another workspace. The source stays unchanged.</div>
    </div>
  </div>
  ${errorHtml}
  <form method="post" action="${esc(sourcePath)}" class="form" id="crew-copy-form">
    ${hiddenCsrf(c)}
    ${copyTargetPickerHtml({ source, targets, selected, errorCode: code, ctx: c })}
    ${copyNameFieldHtml({ value: nameValue, sourceName })}
    <div class="copy-actions">
      <button type="submit" name="dry_run" value="1" class="btn primary"${hasEnabledTarget ? '' : ' disabled'}>Preview copy</button>
      <a class="btn" href="${esc(backHref)}">Cancel</a>
    </div>
    <p class="form-note">Preview is free: it reads the source crew and shows counts without changing anything.</p>
  </form>
  ${previewObj ? copyPreviewCountsHtml({ preview: previewObj, workspace: source, workspaces: targets, values: valuesObj, errorCode: code, ctx: c }) : ''}
  ${copyIncludesHtml()}
  ${copyStaysHtml(sourceName)}
  ${copyWarningsHtml()}
  ${previewObj ? copyConfirmHtml({ preview: previewObj, workspace: source, workspaces: targets, values: valuesObj, errorCode: code, ctx: c }) : ''}`;
  return shell({ title: 'Copy crew', ctx: c, workspace: source, body, flash });
}

// --- M0.5 crew move ---------------------------------------------------------

function crewMoveErrorMessage(error, errorCode, status) {
  const obj = error && typeof error === 'object' ? error : {};
  const code = String(errorCode || obj.code || obj.errorCode || '').toLowerCase();
  const explicit = typeof error === 'string'
    ? error.trim()
    : String(obj.message || obj.error || '').trim();
  let message = '';
  switch (code) {
    case 'target_has_org':
      message = 'That workspace already has a crew. Pick a different target.';
      break;
    case 'quiesce_violation':
      message = 'This crew is still running. Quiesce onboarding, active and terminating employees before moving.';
      break;
    case 'workspace_archived':
      message = 'Archived workspaces can\'t move or receive a crew.';
      break;
    case 'source_no_org':
      message = 'That workspace has no Workforce crew to move.';
      break;
    case 'forbidden':
      message = 'Only workspace owners or admins can move a crew.';
      break;
    case 'not_found':
      message = 'That workspace isn\'t available. Pick another target.';
      break;
    case 'same_workspace':
      message = 'Source and target workspaces must differ.';
      break;
    case 'workspace_mismatch':
      message = 'The selected target didn\'t match the request. Try again.';
      break;
    case 'confirm_slug_mismatch':
    case 'invalid_confirm_slug':
    case 'slug_mismatch':
      message = 'Type the source workspace slug exactly to confirm the move.';
      break;
    case 'confirm_slug_required':
      message = 'Type the source workspace slug to confirm the move.';
      break;
    case 'idempotency_conflict':
      message = 'That move request conflicts with an earlier one. Reload and try again.';
      break;
    case 'invalid_request':
      message = explicit || 'Choose a target workspace and type the source slug to confirm.';
      break;
    case 'workforce_unavailable':
      message = 'Workforce is unavailable right now. Try again.';
      break;
    case 'csrf':
      message = 'Your session expired. Reload the page and try again.';
      break;
    default:
      break;
  }
  if (!message) {
    if (explicit) message = explicit;
    else if (status === 403) message = 'Only workspace owners or admins can move a crew.';
    else if (status === 404) message = 'That workspace isn\'t available. Pick another target.';
    else if (status === 409) message = 'That move can\'t run right now. Check the target and try again.';
    else if (status === 400) message = 'Check the selected target and typed slug, then try again.';
    else if (status >= 500) message = 'Workforce is unavailable right now. Try again.';
  }
  return message;
}

function normalizeMoveBlockers(input) {
  if (!Array.isArray(input)) return [];
  return input.map((blocker, index) => {
    if (typeof blocker === 'string') {
      return { employee_id: '', name: blocker, status: '' };
    }
    if (!blocker || typeof blocker !== 'object') return null;
    const employeeId = String(blocker.employee_id || blocker.id || blocker.employeeId || '');
    const name = String(blocker.name || blocker.display_name || blocker.employee_name || employeeId || `Employee ${index + 1}`);
    const status = String(blocker.status || blocker.state || blocker.desired_state || '');
    return { employee_id: employeeId, name, status };
  }).filter(Boolean);
}

function moveBlockersFrom({ preview = null, blockers = null, error = null, details = null } = {}) {
  const candidates = [
    blockers,
    preview && preview.blockers,
    details && details.blockers,
    error && error.details && error.details.blockers,
    error && error.blockers,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return normalizeMoveBlockers(candidate);
  }
  return [];
}

function moveStayedFrom(input) {
  const root = input && typeof input === 'object' ? input : {};
  const stayed = root.stayed && typeof root.stayed === 'object' ? root.stayed : {};
  return {
    tasks: pickCount(stayed.tasks, root.tasks_stayed),
    goals: pickCount(stayed.goals),
    action_items: pickCount(stayed.action_items, stayed.actionItems),
    context_refs: pickCount(stayed.context_refs, stayed.contextRefs),
    shared_agents: pickCount(stayed.shared_agents, stayed.sharedAgents),
    dangling_task_refs: pickCount(root.dangling_task_refs, root.danglingTaskRefs, stayed.dangling_task_refs),
  };
}

function moveBlockersHtml(blockers) {
  if (!Array.isArray(blockers) || !blockers.length) return '';
  const items = blockers.map((blocker) => {
    const id = blocker.employee_id ? `<code class="ws-slug">${esc(blocker.employee_id)}</code>` : '';
    const status = blocker.status
      ? `<span class="badge status-${esc(safeToken(blocker.status, 'unknown'))}">${esc(blocker.status)}</span>`
      : '';
    return `<li class="move-blocker"${blocker.employee_id ? ` data-employee-id="${esc(blocker.employee_id)}"` : ''}>
        <strong class="move-blocker-name">${esc(blocker.name)}</strong>
        ${id}
        ${status}
      </li>`;
  }).join('');
  const count = blockers.length;
  return `<section class="copy-panel move-blockers-panel" aria-labelledby="move-blockers-title">
    <h2 id="move-blockers-title">Crew is still running</h2>
    <p class="sub">${esc(String(count))} ${count === 1 ? 'employee is' : 'employees are'} onboarding, active or terminating. Quiesce the crew before moving it.</p>
    <ul class="move-blockers" aria-label="Blocking employees">${items}</ul>
  </section>`;
}

function moveStayedHtml({ stayed = null, sourceName = 'the source workspace' } = {}) {
  const s = stayed || moveStayedFrom(null);
  const tasks = s.tasks;
  const dangling = s.dangling_task_refs;
  const taskLine = `${tasks} ${tasks === 1 ? 'task stays' : 'tasks stay'} in ${sourceName}`;
  const danglingLine = dangling > 0
    ? `${dangling} ${dangling === 1 ? 'task stays' : 'tasks stay'} in ${sourceName} with references to moved agents; those references will become dangling.`
    : `No tasks in ${sourceName} reference moved agents.`;
  return `<div class="banner warn move-stayed" role="status" id="move-stayed-warning" data-tasks-stayed="${esc(String(tasks))}" data-dangling-task-refs="${esc(String(dangling))}">
    <strong>${esc(taskLine)}</strong>
    <p>Moving the crew does not move tasks, goals or action items. They remain in ${esc(sourceName)}.</p>
    <ul class="move-stayed-list">
      <li data-stayed="goals"><strong>Goals</strong>: ${esc(String(s.goals))}</li>
      <li data-stayed="action_items"><strong>Action items</strong>: ${esc(String(s.action_items))}</li>
      <li data-stayed="context_refs"><strong>Context refs</strong>: ${esc(String(s.context_refs))}</li>
      <li data-stayed="shared_agents"><strong>Shared agents</strong>: ${esc(String(s.shared_agents))}</li>
    </ul>
    <p class="form-note move-dangling-warning">${esc(danglingLine)}</p>
  </div>`;
}

function movePreviewHtml({ preview, workspace, workspaces, values, errorCode }) {
  const counts = copyCountsFrom(preview);
  const stayed = moveStayedFrom(preview);
  const target = resolvePreviewTarget(preview, workspaces, values);
  const targetName = target ? workspaceName(target, 'the selected workspace') : 'the selected workspace';
  const targetSlug = target && target.slug ? String(target.slug) : '';
  const occupied = previewIsOccupied(preview, errorCode, target);
  const sourceName = workspaceName(workspace, 'the source workspace');
  return `<section class="copy-panel" aria-labelledby="move-preview-title">
    <h2 id="move-preview-title">Preview: move to ${esc(targetName)}</h2>
    <p class="sub">${targetSlug ? `Target: <code class="ws-slug">${esc(targetSlug)}</code>. ` : ''}Nothing has been moved yet.</p>
    ${copyCountsHtml(counts, { mode: 'move' })}
    ${moveStayedHtml({ stayed, sourceName })}
    ${occupied ? '<div class="banner err" role="alert">That workspace already has a crew. Pick a different target.</div>' : ''}
  </section>`;
}

function moveIncludesHtml(targetName = 'the target workspace') {
  return `<section class="copy-panel" aria-labelledby="move-includes-title">
    <h2 id="move-includes-title">What gets moved</h2>
    <ul class="copy-includes">
      <li><strong>Org, teams and positions</strong> — same IDs; workspace_id is rewritten to ${esc(targetName)}.</li>
      <li><strong>Employees</strong> — prompts and spec fields preserved; agent handles preserved; sync becomes pending.</li>
      <li><strong>Reporting edges</strong> — all edges, active and ended, with dates.</li>
      <li><strong>Reviews, contracts and events</strong> — history moves with the crew.</li>
    </ul>
  </section>`;
}

function moveStaysHtml({ sourceName = 'the source workspace', stayed = null } = {}) {
  const s = stayed;
  const items = [
    {
      key: 'tasks',
      label: 'Tasks',
      detail: s
        ? `${s.tasks} tasks, ${s.goals} goals and ${s.action_items} action items stay in ${sourceName}; references to moved agents become dangling`
        : `goals, tasks and action items stay in ${sourceName}; references to moved agents become dangling`,
    },
    { key: 'context_refs', label: 'Context packs', detail: `pointers stay in ${sourceName}; packs are user-scoped` },
    {
      key: 'shared_agents',
      label: 'Shared agents',
      detail: s
        ? `${s.shared_agents} shared ${s.shared_agents === 1 ? 'agent stays' : 'agents stay'} owned by ${sourceName}`
        : `shared agents stay owned by ${sourceName}`,
    },
    { key: 'keys', label: 'API keys', detail: 'each workspace keeps its own keys' },
    { key: 'members', label: 'Members and invites', detail: 'membership and invites stay per workspace' },
    { key: 'audit', label: 'Audit', detail: `history stays in ${sourceName}; the move is recorded in both workspaces` },
    { key: 'public_slug', label: 'Public org slug', detail: `stays in ${sourceName}; re-publish in the target` },
  ];
  const rows = items.map((item) => `<li data-stays="${esc(item.key)}"><strong>${esc(item.label)}</strong> — ${esc(item.detail)}</li>`).join('');
  return `<section class="copy-panel" aria-labelledby="move-stays-title">
    <h2 id="move-stays-title">What stays in ${esc(sourceName)}</h2>
    <p class="sub">Moving takes the crew out of ${esc(sourceName)}. These stay behind.</p>
    <ul class="copy-what-stays">${rows}</ul>
  </section>`;
}

function moveWarningsHtml({ sourceName = 'the source workspace', targetName = 'the target workspace' } = {}) {
  return `<section class="copy-panel copy-warnings-panel" aria-labelledby="move-warnings-title">
    <h2 id="move-warnings-title">Before you move</h2>
    <ul class="copy-warnings">
      <li>The crew leaves ${esc(sourceName)}. This is a move, not a copy.</li>
      <li>Tasks, goals and action items stay in ${esc(sourceName)} and are not moved.</li>
      <li>The crew must be quiesced: no employee may be onboarding, active or terminating.</li>
      <li>You must be an owner or admin in both workspaces; neither workspace may be archived.</li>
      <li>Employees keep their agent handles, but sync becomes pending until ${esc(targetName)} has its own workspace key.</li>
    </ul>
  </section>`;
}

function moveConfirmHtml({ preview, workspace, workspaces, values, errorCode, blockers, ctx }) {
  if (!preview || typeof preview !== 'object') return '';
  const code = String(errorCode || '').toLowerCase();
  if (code === 'quiesce_violation') return '';
  if (Array.isArray(blockers) && blockers.length) return '';
  const target = resolvePreviewTarget(preview, workspaces, values);
  if (previewIsOccupied(preview, errorCode, target)) return '';
  const targetId = target && (target.id || target.workspace_id)
    ? String(target.id || target.workspace_id)
    : String(preview.to_workspace_id || (values && values.target_workspace_id) || '');
  if (!targetId) return '';
  const targetName = target ? workspaceName(target, 'the target workspace') : 'the target workspace';
  const source = workspace && typeof workspace === 'object' ? workspace : {};
  const sourceName = workspaceName(source, 'the source workspace');
  const sourceSlug = String(source.slug || '');
  const action = workspaceScopedPath(source, '/crew/move', ctx);
  const value = String((values && values.confirm_slug) || '');
  const slugError = ['confirm_slug_mismatch', 'invalid_confirm_slug', 'slug_mismatch'].includes(code);
  const describedBy = `move-confirm-slug-hint${slugError ? ' move-confirm-slug-error' : ''}`;
  return `<form method="post" action="${esc(action)}" class="copy-confirm" id="crew-move-confirm-form">
    ${hiddenCsrf(ctx)}
    <input type="hidden" name="target_workspace_id" value="${esc(targetId)}">
    ${source.id ? `<input type="hidden" name="from_workspace_id" value="${esc(String(source.id))}">` : ''}
    <input type="hidden" name="dry_run" value="0">
    <input type="hidden" name="action" value="move">
    <div class="field move-confirm-field">
      <label for="move-confirm-slug">Type the source workspace slug <code class="ws-slug">${esc(sourceSlug)}</code> to confirm</label>
      <input id="move-confirm-slug" name="confirm_slug" type="text" value="${esc(value)}" required autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" aria-describedby="${esc(describedBy)}"${slugError ? ' aria-invalid="true"' : ''}>
      <p class="hint" id="move-confirm-slug-hint">This moves the crew out of ${esc(sourceName)}. Type <code class="ws-slug">${esc(sourceSlug)}</code> exactly.</p>
      ${slugError ? '<p class="field-error" id="move-confirm-slug-error" role="alert">Type the source workspace slug exactly to confirm the move.</p>' : ''}
    </div>
    <div class="copy-actions">
      <button type="submit" class="btn primary">Move crew to ${esc(targetName)}</button>
      <a class="btn" href="${esc(action)}">Change target</a>
    </div>
  </form>`;
}

export function renderCrewMoveResult({
  ctx = {},
  workspace = {},
  result = null,
  target = null,
  workspaces = [],
  error = null,
  errorCode = null,
  status = null,
  blockers = null,
  details = null,
  csrf = null,
  flash = '',
} = {}) {
  const c = withCsrf(ctx, csrf);
  const source = workspace && typeof workspace === 'object' ? workspace : {};
  const sourceName = workspaceName(source, 'the source workspace');
  const sourcePath = workspaceScopedPath(source, '/crew/move', c);
  const backHref = workspaceScopedPath(source, '/settings', c);
  const res = result && typeof result === 'object' ? result : {};
  const targetInfo = resolveResultTarget({ workspace: source, workspaces, result: res, target });
  const targetKey = targetInfo && (targetInfo.slug || targetInfo.id || targetInfo.workspace_id);
  const targetHref = targetKey ? localHref(`/w/${encodeURIComponent(String(targetKey))}`, c) : localHref('/', c);
  const targetName = targetInfo ? workspaceName(targetInfo, 'the target workspace') : 'the target workspace';
  const counts = copyCountsFrom(res);
  const stayed = moveStayedFrom(res);
  const hasResult = Boolean(result && typeof result === 'object' && Object.keys(result).length > 0);
  const message = crewMoveErrorMessage(error, errorCode, status);
  const blockerList = moveBlockersFrom({ preview: res, blockers, error, details });
  const errorHtml = message ? `<div class="banner err" role="alert">${esc(message)}</div>` : '';
  const blockersHtml = blockerList.length ? moveBlockersHtml(blockerList) : '';
  const sourceKey = source.slug || source.id || source.workspace_id;
  const sourceHref = sourceKey ? localHref(`/w/${encodeURIComponent(String(sourceKey))}`, c) : localHref('/', c);
  const resultHtml = hasResult ? `
    <div class="banner ok" role="status">Crew moved to ${esc(targetName)}.${res.replayed ? ' This move was already completed; showing the existing result.' : ''}</div>
    <section class="copy-panel" aria-labelledby="move-result-title">
      <h2 id="move-result-title">What was moved</h2>
      ${copyCountsHtml(counts, { result: true, mode: 'move' })}
      <p class="form-note">All ${esc(String(counts.employees))} employees are now in ${esc(targetName)} with their IDs preserved. They keep their agent handles; sync is pending until ${esc(targetName)} has its own workspace key.</p>
      ${res.transfer_id ? `<p class="form-note">Transfer ID: <code>${esc(String(res.transfer_id))}</code></p>` : ''}
    </section>
    ${moveStaysHtml({ sourceName, stayed })}
    <div class="copy-actions">
      <a class="btn primary" href="${esc(targetHref)}">Open ${esc(targetName)}</a>
      <a class="btn" href="${esc(sourceHref)}">Open ${esc(sourceName)}</a>
      <a class="btn" href="${esc(sourcePath)}">Move another crew</a>
      <a class="btn" href="${esc(localHref('/', c))}">Your workspaces</a>
    </div>` : '';
  const body = `<a class="back" href="${esc(backHref)}">← ${esc(sourceName)}</a>
  <div class="page-head">
    <div>
      <h1>${hasResult ? 'Crew moved' : 'Move crew'}</h1>
      <div class="sub">${hasResult
    ? `The crew from ${esc(sourceName)} is now in ${esc(targetName)}. Tasks and other data stayed in ${esc(sourceName)}.`
    : `Move the Workforce crew from ${esc(sourceName)} into another workspace.`}</div>
    </div>
  </div>
  ${errorHtml}
  ${blockersHtml}
  ${resultHtml}
  ${hasResult ? '' : `<p><a class="btn" href="${esc(sourcePath)}">Back to move crew</a></p>`}`;
  return shell({ title: hasResult ? 'Crew moved' : 'Move crew', ctx: c, workspace: source, body, flash });
}

export function renderCrewMovePage({
  ctx = {},
  workspace = {},
  workspaces = [],
  preview = null,
  result = null,
  values = {},
  error = null,
  errorCode = null,
  status = null,
  blockers = null,
  details = null,
  csrf = null,
  flash = '',
} = {}) {
  const c = withCsrf(ctx, csrf);
  if (result) {
    return renderCrewMoveResult({
      ctx: c,
      workspace,
      result,
      workspaces,
      error,
      errorCode,
      status,
      blockers,
      details,
      flash,
    });
  }
  const source = workspace && typeof workspace === 'object' ? workspace : {};
  const sourceName = workspaceName(source, 'this workspace');
  const sourcePath = workspaceScopedPath(source, '/crew/move', c);
  const backHref = workspaceScopedPath(source, '/settings', c);
  const previewObj = unwrapPreview(preview);
  const valuesObj = values && typeof values === 'object' ? values : {};
  const selected = selectedTargetRef({ values: valuesObj, preview: previewObj });
  const code = errorCode || (error && typeof error === 'object' ? error.code : null);
  const message = crewMoveErrorMessage(error, code, status);
  const errorHtml = message ? `<div class="banner err" role="alert">${esc(message)}</div>` : '';
  const blockerList = moveBlockersFrom({ preview: previewObj, blockers, error, details });
  const blockersHtml = blockerList.length ? moveBlockersHtml(blockerList) : '';
  const targets = copyTargetCandidates(source, workspaces);
  const hasEnabledTarget = targets.some((ws) => !targetHasOrg(ws) && !ws.archived_at);
  const previewTarget = previewObj ? resolvePreviewTarget(previewObj, targets, valuesObj) : null;
  const targetName = previewTarget ? workspaceName(previewTarget, 'the target workspace') : 'the target workspace';
  const body = `<a class="back" href="${esc(backHref)}">← ${esc(sourceName)}</a>
  <div class="page-head">
    <div>
      <h1>Move crew</h1>
      <div class="sub">Move the Workforce crew from ${esc(sourceName)} into another workspace. Tasks and other data stay in ${esc(sourceName)}.</div>
    </div>
  </div>
  ${errorHtml}
  ${blockersHtml}
  <form method="post" action="${esc(sourcePath)}" class="form" id="crew-move-form">
    ${hiddenCsrf(c)}
    ${copyTargetPickerHtml({ source, targets, selected, errorCode: code, ctx: c, verb: 'move' })}
    <div class="copy-actions">
      <button type="submit" name="dry_run" value="1" class="btn primary"${hasEnabledTarget ? '' : ' disabled'}>Preview move</button>
      <a class="btn" href="${esc(backHref)}">Cancel</a>
    </div>
    <p class="form-note">Preview is free: it reads the source crew and shows what moves and what stays without changing anything.</p>
  </form>
  ${previewObj ? movePreviewHtml({ preview: previewObj, workspace: source, workspaces: targets, values: valuesObj, errorCode: code }) : ''}
  ${moveIncludesHtml(targetName)}
  ${moveStaysHtml({ sourceName, stayed: previewObj ? moveStayedFrom(previewObj) : null })}
  ${moveWarningsHtml({ sourceName, targetName })}
  ${previewObj ? moveConfirmHtml({ preview: previewObj, workspace: source, workspaces: targets, values: valuesObj, errorCode: code, blockers: blockerList, ctx: c }) : ''}`;
  return shell({ title: 'Move crew', ctx: c, workspace: source, body, flash });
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
