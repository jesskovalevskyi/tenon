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
//   GET  /api/workspaces/:id/export   -> JSON export bundle (M0.6, owner/admin)
//   DELETE /api/workspaces/:id?confirm=<slug> -> purge (M0.6, owner, re-auth + export record)
// Response bodies are not fixed yet; renderers accept either a bare object/array or
// `{workspace}` / `{workspaces}` wrappers and only read fields named in the outline.
// M0.2 adds `/w/:slug/crew/copy` (renderCrewCopyPage / renderCrewCopyResult):
// `workspace` is the source workspace; the picker selects the target workspace.
// M0.5 adds `/w/:slug/crew/move` (renderCrewMovePage / renderCrewMoveResult):
// same picker, a preview with the "N tasks stay in A" warning and quiesce
// blockers, a typed source-slug confirm, and a result page.

import crypto from 'node:crypto';
import { esc, WORKSPACE_NAME_MAX, WORKSPACE_SLUG_MAX, WORKSPACE_SLUG_RE } from '../lib/core.mjs';
import { canGrantRole, isAdminRole, isOwnerRole } from '../lib/spaces-core.mjs';

export const TENON_LOGIN_URL = 'https://tenon.page/login';

export const PRODUCT_LINKS = [
  { label: 'Tasks', href: 'https://tasks.tenon.page' },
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
  invite_created: 'Invite created. Copy the link and send it to the invited person.',
  invite_revoked: 'Invite revoked.',
  role_updated: 'Member role updated.',
  member_removed: 'Member removed.',
  crew_imported: 'Crew imported into your workspace.',
  key_created: 'API key created.',
  key_revoked: 'API key revoked.',
  key_rotated: 'API key rotated. Copy the new key now; it is shown once.',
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
  .btn:focus-visible, a:focus-visible, button:focus-visible, summary:focus-visible, input:focus-visible, select:focus-visible { outline: 2px solid #F5A524; outline-offset: 2px; }
  .card { background: #fff; border-radius: 12px; padding: 12px 14px; margin-bottom: 10px; box-shadow: 0 1px 2px rgba(0,0,0,.06); border: 1px solid #e5e7eb; min-width: 0; overflow-wrap: anywhere; }
  .kicker { margin: 0 0 4px; color: #6b7280; font-size: .72rem; font-weight: 800; letter-spacing: .08em; text-transform: uppercase; }
  .public-crew-intro { margin: 0 0 14px; max-width: 720px; }
  .import-form { max-width: 720px; }
  .import-form .section-note { margin: 0 0 12px; }
  .import-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
  .import-actions .form-note { flex: 1 1 220px; margin: 0; min-width: 0; }
  .team-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(240px, 100%), 1fr)); gap: 10px; margin-bottom: 10px; }
  .team-list .team-card { margin-bottom: 0; }
  .team-head, .role-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 4px 10px; }
  .team-name, .role-name { margin: 0; font-size: 1rem; line-height: 1.25; color: #0F172A; }
  .team-charter { margin: 6px 0 0; color: #374151; font-size: .84rem; line-height: 1.45; }
  .role-title { margin: 2px 0 0; color: #4b5563; font-size: .88rem; }
  .badge-team { background: #eef2ff; color: #3730a3; }
  .role-meta { display: flex; flex-wrap: wrap; gap: 2px 14px; margin: 8px 0 0; color: #6b7280; font-size: .82rem; }
  .role-meta div { display: flex; flex-wrap: wrap; gap: 4px; min-width: 0; }
  .role-meta dt { font-weight: 600; }
  .role-meta dd { margin: 0; color: #374151; }
  .role-brief-preview { margin: 8px 0 0; color: #374151; font-size: .86rem; line-height: 1.45; }
  .role-brief-empty { color: #6b7280; }
  .role-brief { margin-top: 4px; }
  .role-brief summary { display: flex; align-items: center; min-height: 44px; cursor: pointer; color: #1d4ed8; font-size: .84rem; font-weight: 600; }
  .brief { margin: 4px 0 0; padding: 10px 12px; background: #f8fafc; border: 1px solid #e5e7eb; border-radius: 8px; color: #374151; font: inherit; font-size: .82rem; line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; }
  .role-extra { margin: 8px 0 0; color: #6b7280; font-size: .78rem; }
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
  .purge-form { max-width: 720px; }
  .purge-form .form-note { margin: 0 0 10px; }
  .purge-step { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin: 0 0 10px; min-width: 0; }
  .purge-step .form-note { margin: 0; flex: 1 1 220px; min-width: 0; }
  .checkbox-row { display: flex; align-items: flex-start; gap: 10px; min-height: 44px; padding: 8px 0; font-size: .9rem; color: #1f2937; cursor: pointer; min-width: 0; overflow-wrap: anywhere; }
  .checkbox-row input[type="checkbox"] { flex: 0 0 auto; width: 20px; height: 20px; margin: 2px 0 0; accent-color: #991b1b; }
  .purge-reauth { margin: 8px 0 4px; }
  .purge-result { margin-top: 10px; border-color: #bbf7d0; }
  .purge-result h3 { margin: 0 0 6px; font-size: 1rem; color: #0F172A; }
  .purge-result p { margin: 0 0 8px; }
  .purge-counts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(140px, 100%), 1fr)); gap: 8px; list-style: none; padding: 0; margin: 10px 0; }
  .purge-count { min-width: 0; padding: 8px 10px; border: 1px solid #e5e7eb; border-radius: 8px; overflow-wrap: anywhere; }
  .purge-count strong { display: block; font-size: 1.1rem; color: #0F172A; }
  .purge-count span { display: block; font-size: .78rem; color: #4b5563; }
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
  .banner.warn { background: #fef3c7; color: #92400e; border: 1px solid #fde68a; font-weight: 600; }
  form.form { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 14px; max-width: 720px; }
  .field { margin-bottom: 14px; }
  .field label { display: block; font-weight: 700; font-size: .85rem; margin-bottom: 4px; color: #0F172A; }
  .field input[type="text"] { width: 100%; min-height: 44px; padding: 8px 10px; border: 1px solid #d1d5db; border-radius: 8px; font: inherit; background: #fff; color: #1f2937; }
  .field input[type="email"], .field select { width: 100%; min-height: 44px; padding: 8px 10px; border: 1px solid #d1d5db; border-radius: 8px; font: inherit; background: #fff; color: #1f2937; }
  .field input[type="text"][aria-invalid="true"], .field input[type="email"][aria-invalid="true"], .field select[aria-invalid="true"] { border-color: #b91c1c; box-shadow: 0 0 0 1px #b91c1c; }
  .field .hint { color: #6b7280; font-size: .78rem; margin: 4px 0 0; }
  .field .field-error { color: #b91c1c; font-size: .82rem; font-weight: 600; margin: 4px 0 0; }
  .field .field-error[hidden] { display: none; }
  .form-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 4px; }
  .form-note { color: #6b7280; font-size: .82rem; margin: 10px 0 0; }
  .section-note { color: #6b7280; font-size: .85rem; margin: 4px 0 10px; }
  .btn.danger { color: #991b1b; border-color: #fecaca; }
  .btn.danger:hover { background: #fef2f2; }
  .member-list, .invite-list { list-style: none; padding: 0; margin: 12px 0 0; }
  .member-row, .invite-row { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 8px 16px; }
  .member-email, .invite-email { font-weight: 700; color: #0F172A; overflow-wrap: anywhere; }
  .member-actions { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 8px; min-width: 0; }
  .member-actions form { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 8px; margin: 0; min-width: 0; }
  .member-actions .field { margin-bottom: 0; min-width: 150px; }
  .member-actions .banner { flex: 1 1 100%; margin: 0; }
  .member-legacy { color: #92400e; font-size: .78rem; margin-top: 4px; }
  .badge-legacy { background: #fef3c7; color: #92400e; border: 1px dashed #f59e0b; }
  .invite-link-card { margin-top: 10px; }
  .invite-link-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 8px; }
  .invite-link { flex: 1 1 220px; min-width: 0; min-height: 44px; padding: 8px 10px; border: 1px solid #d1d5db; border-radius: 8px; font: inherit; font-size: .85rem; background: #f9fafb; color: #1f2937; }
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
  .table-wrap { overflow-x: auto; border: 1px solid #e5e7eb; border-radius: 12px; background: #fff; margin-bottom: 10px; }
  .keys-table { width: 100%; min-width: 640px; border-collapse: collapse; font-size: .86rem; }
  .keys-table th, .keys-table td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #e5e7eb; vertical-align: top; overflow-wrap: anywhere; }
  .keys-table tr:last-child td { border-bottom: 0; }
  .keys-table th { color: #6b7280; font-size: .75rem; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; }
  .keys-table code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .8rem; }
  .keys-table form { margin: 0; }
  .key-created { border: 2px solid #2e7d32; }
  .key-created pre { white-space: pre-wrap; word-break: break-all; margin: 8px 0 0; padding: 10px; background: #f8fafc; border: 1px solid #e5e7eb; border-radius: 8px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .85rem; }
  .key-create-form { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 8px; }
  .key-create-form .field { flex: 1 1 240px; margin-bottom: 0; min-width: 0; }
  .key-create-form-stack { display: block; }
  .key-create-form-stack .field { margin-bottom: 14px; }
  .scope-group { margin: 0 0 14px; padding: 12px 14px; border: 1px solid #e5e7eb; border-radius: 10px; min-width: 0; }
  .scope-group legend { padding: 0 6px; font-weight: 700; color: #0F172A; }
  .scope-group .checkbox-row { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; padding: 6px 0; font-weight: 600; cursor: pointer; }
  .scope-group .checkbox-row input { width: 18px; height: 18px; margin: 0; flex: 0 0 auto; }
  .scope-group .scope-hint { flex: 1 1 220px; font-weight: 400; color: #6b7280; font-size: .85rem; }
  .scope-group .scope-token { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .8rem; font-weight: 400; color: #4b5563; }
  .key-scopes { display: flex; flex-wrap: wrap; gap: 4px; margin: 0; padding: 0; list-style: none; }
  .key-scopes li { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .78rem; padding: 2px 6px; border-radius: 6px; background: #f1f5f9; color: #334155; }
  .key-actions { display: flex; flex-wrap: wrap; gap: 6px; }
  .key-actions form { margin: 0; }
  .key-actions .btn { padding: 6px 10px; min-height: 36px; font-size: .85rem; }
  .key-status-active { color: #166534; font-weight: 700; }
  .key-status-revoked { color: #6b7280; }
  .key-summary { margin: 0 0 16px; }
  .key-summary dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 14px; margin: 0; }
  .key-summary dt { color: #6b7280; font-size: .85rem; }
  .key-summary dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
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
    .member-row, .invite-row { flex-direction: column; align-items: stretch; }
    .member-actions, .member-actions form { width: 100%; }
    .member-actions .field { flex: 1 1 100%; width: 100%; }
    .member-actions .btn { width: 100%; }
    .invite-link-row { flex-direction: column; align-items: stretch; }
    .invite-link-row .btn, .invite-link { width: 100%; }
    .service-badges { width: 100%; }
    .copy-target { padding: 10px; }
    .copy-counts { grid-template-columns: minmax(0, 1fr); }
    .copy-actions { flex-direction: column; align-items: stretch; }
    .copy-actions .btn { width: 100%; }
    .import-actions { flex-direction: column; align-items: stretch; }
    .import-actions .btn { width: 100%; }
    .import-actions .form-note { flex: 0 0 auto; }
    .team-list { grid-template-columns: minmax(0, 1fr); }
    .service-counts { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .move-blocker { flex-direction: column; align-items: flex-start; }
    .purge-step { flex-direction: column; align-items: stretch; }
    .purge-step .btn { width: 100%; }
    .key-create-form { flex-direction: column; align-items: stretch; }
    .key-create-form .btn { width: 100%; }
    .key-actions { flex-direction: column; align-items: stretch; }
    .key-actions .btn { width: 100%; }
    .key-summary dl { grid-template-columns: minmax(0, 1fr); }
  }
  @media (max-width: 360px) {
    body { padding: 8px; }
    .copy-panel, .copy-count { padding: 10px; }
    .copy-count-num { font-size: 1.25rem; }
    .member-row, .invite-row { flex-direction: column; align-items: stretch; }
    .member-actions, .member-actions form { width: 100%; }
    .member-actions .field { flex: 1 1 100%; width: 100%; }
    .member-actions .btn { width: 100%; }
    .invite-link-row { flex-direction: column; align-items: stretch; }
    .invite-link-row .btn, .invite-link { width: 100%; }
    .service-head { align-items: flex-start; }
    .service-counts { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .form-actions .btn { width: 100%; }
    .move-stayed-list { flex-direction: column; }
    .purge-step { flex-direction: column; align-items: stretch; }
    .purge-step .btn { width: 100%; }
    .purge-form { padding: 10px; }
  }
.consent-banner { position: fixed; left: 0; right: 0; bottom: 0; z-index: 1000; display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 10px 14px; background: #fff; border-top: 1px solid #d1d5db; box-shadow: 0 -2px 8px rgba(0,0,0,.08); font-size: .85rem; }
.consent-banner[hidden] { display: none; }
.consent-banner p { margin: 0; flex: 1 1 260px; }
.consent-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.consent-banner .btn { background: #fff; border: 1px solid #D1D5DB; color: #0F172A; font-weight: 600; min-height: 44px; }
.consent-banner .btn:hover { background: #F9FAFB; }
.consent-banner a { display: inline-flex; align-items: center; min-height: 44px; }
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
    fieldError(form, 'email', '');
    fieldError(form, 'role', '');
    bannerError(form, '');
  }
  function validate(form) {
    var nameInput = form.querySelector('[name="name"]');
    var slugInput = form.querySelector('[name="slug"]');
    var emailInput = form.querySelector('[name="email"]');
    var roleInput = form.querySelector('[name="role"]');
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
    if (emailInput) {
      var email = String(emailInput.value || '').trim();
      if (!email) { fieldError(form, 'email', 'Enter an email address.'); ok = false; first = first || emailInput; }
      else if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email)) { fieldError(form, 'email', 'Enter a valid email address.'); ok = false; first = first || emailInput; }
    }
    if (roleInput && roleInput.tagName === 'SELECT') {
      var role = String(roleInput.value || '').trim();
      if (!role) { fieldError(form, 'role', 'Choose a role.'); ok = false; first = first || roleInput; }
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
              var flash = form.getAttribute('data-success-flash') || 'saved';
              var target = form.getAttribute('data-success-url');
              if (!target) {
                var ws = data && data.workspace ? data.workspace : (data || {});
                var slug = ws.slug || payload.slug || '';
                var kind = form.getAttribute('data-success-kind') || 'settings';
                target = kind === 'settings' ? '/w/' + encodeURIComponent(slug) + '/settings' : '/';
              }
              window.location.assign(target + (target.indexOf('?') === -1 ? '?' : '&') + 'flash=' + encodeURIComponent(flash));
              return;
            }
            if (res.status === 401) { window.location.assign('/login'); return; }
            var message = (data && (data.error || data.message)) || 'Something went wrong. Try again.';
            if (data && data.code === 'invite_exists') {
              fieldError(form, 'email', message || 'There is already a pending invite for that email.');
              bannerError(form, message);
            } else if (data && data.code === 'invalid_email') {
              fieldError(form, 'email', message);
              bannerError(form, message);
            } else if (data && data.code === 'invalid_role') {
              fieldError(form, 'role', message);
              bannerError(form, message);
            } else if (res.status === 409 || (data && data.code === 'slug_taken')) {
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
  var copyButtons = document.querySelectorAll('[data-copy-link]');
  for (var c = 0; c < copyButtons.length; c += 1) {
    (function (button) {
      button.addEventListener('click', function () {
        var value = button.getAttribute('data-copy-link') || '';
        var status = button.parentNode ? button.parentNode.querySelector('[data-copy-status]') : null;
        function done() {
          if (status) {
            status.textContent = 'Copied';
            setTimeout(function () { status.textContent = ''; }, 2000);
          }
        }
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(value).then(done, function () {});
        } else {
          var input = button.parentNode ? button.parentNode.querySelector('input') : null;
          if (input) {
            input.select();
            try { document.execCommand('copy'); done(); } catch (e) { /* ignore */ }
          }
        }
      });
    })(copyButtons[c]);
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
  var purgeMessages = {
    reauth_required: 'Confirm it is you again before purging this workspace. Re-authentication expires after 5 minutes and can only be used once.',
    export_required: 'Export this workspace first. A fresh export from the last 24 hours is required before purging.',
    workspace_not_archived: 'This workspace is not archived. Tick delete-now to purge it without archiving, or archive it first if you may want to restore it.',
    workspace_purging: 'This workspace is already being purged. Reload the page to check its status.',
    protected_workspace: 'This workspace is protected and cannot be purged.',
    slug_mismatch: 'That does not match the workspace slug.',
    confirm_slug_required: 'Type the workspace slug to confirm.',
    forbidden: 'Only the workspace owner can purge this workspace.',
    purge_incomplete: 'The purge started but did not finish. Nothing was removed from the workspace registry; retry to resume.',
    rate_limited: 'Too many attempts. Wait a minute and try again.'
  };
  var exportMessages = {
    csrf: 'Your session security token expired. Reload the page and try again.',
    forbidden: 'You do not have permission to export this workspace.',
    not_found: 'Workspace not found.',
    rate_limited: 'Too many export attempts. Wait a minute and try again.',
    workspace_purging: 'This workspace is already being purged.',
    tenon_unavailable: 'The Tasks service is unavailable. Try again.',
    workforce_unavailable: 'The Workforce service is unavailable. Try again.'
  };
  function startWorkspaceExport(button, url, filename, errorTarget) {
    if (!url || typeof window.fetch !== 'function') return;
    if (errorTarget) {
      errorTarget.textContent = '';
      errorTarget.setAttribute('hidden', '');
    }
    if (button) button.disabled = true;
    var meta = document.querySelector('meta[name="csrf-token"]');
    var csrf = meta ? meta.getAttribute('content') : '';
    var headers = { 'content-type': 'application/json', 'accept': 'application/json' };
    if (csrf) headers['x-csrf-token'] = csrf;
    function showError(message) {
      if (!errorTarget) return;
      errorTarget.textContent = message;
      errorTarget.removeAttribute('hidden');
    }
    window.fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: headers,
      body: '{}'
    }).then(function (res) {
      if (res.status === 401) { window.location.assign('/login'); return null; }
      if (!res.ok) {
        return res.json().catch(function () { return null; }).then(function (data) {
          var code = data && data.code;
          var message = (data && (data.error || data.message)) || exportMessages[code] || 'Could not export the workspace. Try again.';
          showError(message);
        });
      }
      return res.blob().then(function (blob) {
        var objectUrl = window.URL && typeof window.URL.createObjectURL === 'function'
          ? window.URL.createObjectURL(blob)
          : '';
        if (!objectUrl) { showError('Could not download the export in this browser.'); return; }
        var link = document.createElement('a');
        link.setAttribute('href', objectUrl);
        link.setAttribute('download', filename || 'spaces-export.json');
        link.setAttribute('hidden', '');
        if (document.body) document.body.appendChild(link);
        if (typeof link.click === 'function') link.click();
        if (typeof link.remove === 'function') link.remove();
        else if (link.parentNode && link.parentNode.removeChild) link.parentNode.removeChild(link);
        setTimeout(function () {
          if (window.URL && typeof window.URL.revokeObjectURL === 'function') window.URL.revokeObjectURL(objectUrl);
        }, 1000);
      });
    }).catch(function () {
      showError('Could not reach the server. Try again.');
    }).then(function () {
      if (button) button.disabled = false;
    });
  }
  var exportButtons = document.querySelectorAll('[data-export-button]');
  for (var x = 0; x < exportButtons.length; x += 1) {
    (function (button) {
      button.addEventListener('click', function () {
        var url = button.getAttribute('data-export-url') || '';
        var filename = button.getAttribute('data-export-filename') || 'spaces-export.json';
        var targetId = button.getAttribute('data-export-error-for') || '';
        var target = targetId ? document.querySelector('[data-export-error="' + targetId + '"]') : null;
        startWorkspaceExport(button, url, filename, target);
      });
    })(exportButtons[x]);
  }
  var purgeForms = document.querySelectorAll('form[data-purge-form]');
  for (var p = 0; p < purgeForms.length; p += 1) {
    (function (form) {
      var slug = String(form.getAttribute('data-workspace-slug') || '');
      var api = form.getAttribute('data-api') || '';
      var requiresDeleteNow = form.getAttribute('data-requires-delete-now') === 'true';
      var purging = form.getAttribute('data-purging') === 'true';
      var reauthHref = form.getAttribute('data-reauth-url') || '/auth/reauth';
      var exportHref = form.getAttribute('data-export-url') || '';
      var exportFilename = form.getAttribute('data-export-filename') || 'spaces-export.json';
      var purgeId = '';
      var input = form.querySelector('[name="confirm_slug"]');
      var exported = form.querySelector('[name="exported"]');
      var deleteNow = form.querySelector('[name="delete_now"]');
      var button = form.querySelector('[data-purge-submit]');
      var banner = form.querySelector('[data-purge-error]');
      var fieldErr = form.querySelector('[data-error-for="confirm_slug"]');
      function norm(value) { return String(value || '').trim().toLowerCase(); }
      function slugMatches() {
        return norm(slug) !== '' && norm(input && input.value) === norm(slug);
      }
      function ready() {
        if (purging) return false;
        var exportedOk = !!(exported && exported.checked);
        var deleteNowOk = !requiresDeleteNow || !!(deleteNow && deleteNow.checked);
        return slugMatches() && exportedOk && deleteNowOk;
      }
      function clearFieldError() {
        if (fieldErr) {
          fieldErr.textContent = '';
          fieldErr.setAttribute('hidden', '');
        }
        if (input) input.removeAttribute('aria-invalid');
      }
      function clearError() {
        clearFieldError();
        if (banner) {
          banner.textContent = '';
          banner.setAttribute('hidden', '');
        }
      }
      function sync() {
        if (!button) return;
        button.disabled = !ready();
      }
      function showError(code, message) {
        if (!banner) return;
        banner.textContent = '';
        banner.appendChild(document.createTextNode(message || 'Something went wrong. Try again.'));
        var href = '';
        var label = '';
        if (code === 'reauth_required') { href = reauthHref; label = 'Sign in again'; }
        else if (code === 'export_required' && exportHref) {
          banner.appendChild(document.createTextNode(' '));
          var exportButton = document.createElement('button');
          exportButton.setAttribute('type', 'button');
          exportButton.setAttribute('class', 'btn');
          exportButton.setAttribute('data-export-button', '');
          exportButton.setAttribute('data-export-url', exportHref);
          exportButton.setAttribute('data-export-filename', exportFilename);
          exportButton.setAttribute('data-export-error-for', 'purge-export-error');
          exportButton.textContent = 'Download export';
          exportButton.addEventListener('click', function () {
            var target = document.querySelector('[data-export-error="purge-export-error"]');
            startWorkspaceExport(exportButton, exportHref, exportFilename, target);
          });
          banner.appendChild(exportButton);
        }
        if (href && label) {
          banner.appendChild(document.createTextNode(' '));
          var link = document.createElement('a');
          link.setAttribute('href', href);
          link.textContent = label;
          banner.appendChild(link);
        }
        banner.removeAttribute('hidden');
      }
      function showFieldError(message) {
        if (fieldErr) {
          fieldErr.textContent = message;
          fieldErr.removeAttribute('hidden');
        }
        if (input) input.setAttribute('aria-invalid', 'true');
      }
      function el(tag, cls, text) {
        var node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text != null) node.textContent = text;
        return node;
      }
      function showResult(data) {
        var result = document.querySelector('[data-purge-result]');
        if (!result) { window.location.assign('/'); return; }
        form.hidden = true;
        var hide = document.querySelectorAll('#workspace-settings-form, #archive-workspace-section, #restore-workspace-section, #export-workspace-section');
        for (var i = 0; i < hide.length; i += 1) hide[i].hidden = true;
        result.hidden = false;
        result.textContent = '';
        result.appendChild(el('h3', '', 'Workspace purged'));
        var at = data && data.purged_at ? String(data.purged_at) : '';
        result.appendChild(el('p', '', 'Workspace ' + ((data && data.workspace_slug) || slug) + ' was permanently deleted' + (at ? ' at ' + at : '') + '.'));
        var counts = (data && data.counts) || {};
        var tasks = counts.tasks || {};
        var workforce = counts.workforce || {};
        var rows = [
          ['Tasks', tasks.tasks],
          ['Goals', tasks.goals],
          ['Action items', tasks.action_items],
          ['Employees', workforce.employees],
          ['Teams', workforce.teams],
          ['Members', counts.members],
          ['Invites', counts.invites],
          ['Slugs', counts.slugs]
        ];
        var list = el('ul', 'purge-counts');
        for (var r = 0; r < rows.length; r += 1) {
          var li = el('li', 'purge-count');
          li.appendChild(el('strong', '', String(rows[r][1] == null ? 0 : rows[r][1])));
          li.appendChild(el('span', '', rows[r][0]));
          list.appendChild(li);
        }
        result.appendChild(list);
        var back = el('a', 'btn', 'Back to your workspaces');
        back.setAttribute('href', '/');
        result.appendChild(back);
        if (typeof result.focus === 'function') result.focus();
      }
      if (input) input.addEventListener('input', function () { clearFieldError(); sync(); });
      if (exported) exported.addEventListener('change', sync);
      if (deleteNow) deleteNow.addEventListener('change', sync);
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        clearError();
        if (!ready()) {
          if (!slugMatches()) {
            var msg = norm(input && input.value) ? purgeMessages.slug_mismatch : purgeMessages.confirm_slug_required;
            showFieldError(msg);
            showError('slug_mismatch', msg);
            if (input) input.focus();
          } else if (exported && !exported.checked) {
            showError('export_required', 'Tick "I have exported" to confirm you have a copy before purging.');
          } else if (deleteNow && !deleteNow.checked) {
            showError('workspace_not_archived', purgeMessages.workspace_not_archived);
          }
          sync();
          return;
        }
        if (!api || typeof window.fetch !== 'function') return;
        if (button) button.disabled = true;
        var confirmSlug = norm(input.value);
        var payload = { confirm_slug: confirmSlug };
        if (deleteNow && deleteNow.checked) payload.delete_now = true;
        if (purgeId) payload.purge_id = purgeId;
        var meta = document.querySelector('meta[name="csrf-token"]');
        var csrf = meta ? meta.getAttribute('content') : '';
        var headers = { 'content-type': 'application/json', 'accept': 'application/json' };
        if (csrf) headers['x-csrf-token'] = csrf;
        window.fetch(api + '?confirm=' + encodeURIComponent(confirmSlug), {
          method: 'DELETE',
          credentials: 'same-origin',
          headers: headers,
          body: JSON.stringify(payload)
        }).then(function (res) {
          return res.json().catch(function () { return null; }).then(function (data) {
            if (data && data.purge_id) purgeId = String(data.purge_id);
            if (data && data.details && data.details.purge_id) purgeId = String(data.details.purge_id);
            if (res.ok && data && data.purged) { showResult(data); return; }
            if (res.status === 401) { window.location.assign('/login'); return; }
            var code = data && data.code;
            var message = (data && (data.error || data.message)) || purgeMessages[code] || 'Something went wrong. Try again.';
            if (code === 'slug_mismatch' || code === 'confirm_slug_required') showFieldError(message);
            showError(code, message);
            sync();
          });
        }).catch(function () {
          showError('network', 'Could not reach the server. Try again.');
          sync();
        });
      });
      sync();
    })(purgeForms[p]);
  }
  var publicImportForms = document.querySelectorAll('form[data-public-import]');
  for (var pf = 0; pf < publicImportForms.length; pf += 1) {
    (function (form) {
      var select = form.querySelector('[name="target_workspace_id"]');
      var nameField = form.querySelector('[data-new-workspace-field]');
      var nameInput = form.querySelector('[name="name"]');
      var submit = form.querySelector('[data-import-submit]');
      function syncTarget() {
        var creating = !select || !select.value;
        if (nameField) nameField.hidden = !creating;
        if (nameInput) nameInput.disabled = !creating;
        if (submit) submit.textContent = creating ? 'Import this crew' : 'Import into this workspace';
      }
      if (select) select.addEventListener('change', syncTarget);
      syncTarget();
      form.addEventListener('submit', function () {
        if (!submit || submit.disabled) return;
        submit.disabled = true;
        submit.textContent = 'Importing…';
      });
    })(publicImportForms[pf]);
  }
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

function keysLinksHtml({ ctx = {}, workspace = {} } = {}) {
  const slug = String(workspace.slug || '');
  if (!slug || !isAdminRole(workspace.role)) return '';
  const keysHref = localHref(`/w/${encodeURIComponent(slug)}/keys`, ctx);
  return `<section class="card" id="api-keys-section" aria-labelledby="api-keys-heading">
    <h2 id="api-keys-heading">Workspace keys</h2>
    <p class="section-note">One workspace key works in tenon and Crew. Create, rotate and revoke keys in Spaces.</p>
    <div class="form-actions">
      <a class="btn" id="workspace-keys-link" href="${esc(keysHref)}">Manage workspace keys</a>
    </div>
  </section>`;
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
      id: 'keys',
      href: localHref(`/w/${encodeURIComponent(workspace.slug)}/keys`, ctx),
      label: 'Keys',
    });
    tabs.push({
      id: 'settings',
      href: localHref(`/w/${encodeURIComponent(workspace.slug)}/settings`, ctx),
      label: 'Settings',
    });
    tabs.push({
      id: 'members',
      href: localHref(`/w/${encodeURIComponent(workspace.slug)}/members`, ctx),
      label: 'Members',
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

function errorBanner(error, errorCode, status, { link = null } = {}) {
  if (!error && !errorCode && !status) return '';
  let message = '';
  if (typeof error === 'string') message = error;
  else if (error && typeof error === 'object') message = error.message || error.error || '';
  if (!message) {
    if (errorCode === 'slug_taken') message = 'That slug is already taken. Choose another.';
    else if (errorCode === 'invalid_slug' || errorCode === 'bad_slug') message = 'Workspace slug must use lowercase letters, digits and hyphens.';
    else if (errorCode === 'invalid_name' || errorCode === 'bad_name') message = 'Enter a workspace name (100 characters or fewer).';
    else if (errorCode === 'last_owner') message = 'A workspace must keep at least one owner.';
    else if (errorCode === 'invite_exists') message = 'There is already a pending invite for that email.';
    else if (errorCode === 'invalid_email') message = 'Enter a valid email address.';
    else if (errorCode === 'invalid_role') message = 'Choose owner, admin or member.';
    else if (errorCode === 'invalid_label' || errorCode === 'label_required') message = 'Enter a key label (100 characters or fewer).';
    else if (errorCode === 'label_too_long') message = 'Key label must be 100 characters or fewer.';
    else if (errorCode === 'workspace_archived') message = 'This workspace is archived. Restore it before making changes.';
    else if (errorCode === 'reauth_required') message = 'Confirm it is you again before purging this workspace.';
    else if (errorCode === 'export_required') message = 'Export this workspace before purging it.';
    else if (errorCode === 'workspace_not_archived') message = 'This workspace is not archived. Tick delete-now to purge it, or archive it first if you may want to restore it.';
    else if (errorCode === 'workspace_purging') message = 'This workspace is already being purged.';
    else if (errorCode === 'protected_workspace') message = 'This workspace is protected and cannot be purged.';
    else if (errorCode === 'purge_incomplete') message = 'The purge started but did not finish. Retry to resume.';
    else if (errorCode === 'tenon_unavailable') message = 'Could not reach the tenon service. Try again.';
    else if (errorCode === 'slug_mismatch') message = 'That does not match the workspace slug.';
    else if (errorCode === 'confirm_slug_required') message = 'Type the workspace slug to confirm.';
    else if (errorCode === 'forbidden') message = 'You do not have permission to do that.';
    else if (status === 409) message = 'That slug is already taken. Choose another.';
    else if (status === 400) message = 'Check the highlighted fields and try again.';
    else if (status === 403) message = 'You do not have permission to do that.';
  }
  if (!message) return '';
  let linkHtml = '';
  if (link && link.label) {
    if (link.exportUrl) {
      linkHtml = ` <button type="button" class="btn" data-export-button data-export-url="${esc(link.exportUrl)}" data-export-filename="${esc(link.exportFilename || '')}" data-export-error-for="error-banner-export">${esc(link.label)}</button><span data-export-error="error-banner-export" role="alert" hidden></span>`;
    } else if (link.href) {
      linkHtml = ` <a href="${esc(link.href)}">${esc(link.label)}</a>`;
    }
  }
  return `<div class="banner err" role="alert">${esc(message)}${linkHtml}</div>`;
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
  </section>
  ${keysLinksHtml({ ctx, workspace })}`;
  return shell({ title: name, ctx, active: 'overview', workspace, body, flash });
}

function briefPreview(text, max = 180) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= max) return clean;
  let cut = clean.slice(0, max);
  const space = cut.lastIndexOf(' ');
  if (space > max * 0.6) cut = cut.slice(0, space);
  return `${cut.replace(/[\s,.;:]+$/, '')}…`;
}

function publicImportErrorMessage(error, errorCode, status) {
  const obj = error && typeof error === 'object' ? error : {};
  const code = String(errorCode || obj.code || '').toLowerCase();
  const explicit = typeof error === 'string'
    ? error.trim()
    : String(obj.message || obj.error || '').trim();
  switch (code) {
    case 'target_has_org':
      return 'That workspace already has a crew. Choose another workspace or create a new one.';
    case 'forbidden':
      return 'Only workspace owners or admins can import a crew into that workspace.';
    case 'not_found':
      return 'That workspace isn\'t available. Choose another target.';
    case 'workspace_archived':
      return 'Archived workspaces can\'t receive a crew.';
    case 'workspace_purging':
      return 'That workspace is being purged. Choose another target.';
    case 'same_workspace':
      return 'Choose a workspace other than the public crew.';
    case 'idempotency_conflict':
      return 'That import conflicts with an earlier request. Reload the page and try again.';
    case 'idempotency_key_required':
      return 'Reload the page and try again.';
    case 'csrf':
      return 'Your session expired. Reload the page and try again.';
    case 'invalid_request':
      return explicit || 'Check the form and try again.';
    default:
      break;
  }
  if (explicit) return explicit;
  if (status === 403) return 'You do not have permission to do that.';
  if (status === 404) return 'That workspace isn\'t available. Choose another target.';
  if (status === 409) return 'That import can\'t run right now. Check the target and try again.';
  if (status === 400) return 'Check the form and try again.';
  if (status >= 500) return 'The crew service is unavailable right now. Try again.';
  return '';
}

// Public crew preview at /w/public: readable by any signed-in user, read-only,
// with a one-click import into a workspace they own (or a new one).
export function renderPublicCrewPage({
  ctx = {},
  crew = {},
  workspaces = [],
  csrf = null,
  idempotencyKey = '',
  values = {},
  error = null,
  errorCode = null,
  status = null,
  flash = '',
} = {}) {
  const c = withCsrf(ctx, csrf);
  const employees = Array.isArray(crew.employees) ? crew.employees : [];
  const teams = Array.isArray(crew.teams) ? crew.teams : [];
  const positions = Array.isArray(crew.positions) ? crew.positions : [];
  const edges = Array.isArray(crew.reporting_edges) ? crew.reporting_edges : [];
  const teamName = new Map(teams.map((t) => [t.id, t.name || t.slug || t.id]));
  const empName = new Map(employees.map((e) => [e.id, e.display_name || e.agent_handle || e.id]));
  const managerByEmployee = new Map();
  for (const edge of edges) {
    if (!edge || !edge.employee_id || !edge.manager_employee_id) continue;
    if (edge.kind && edge.kind !== 'line') continue;
    if (!managerByEmployee.has(edge.employee_id)) {
      managerByEmployee.set(edge.employee_id, edge.manager_employee_id);
    }
  }
  const name = String(crew.name || crew.org?.name || 'Public crew');
  const valuesObj = values && typeof values === 'object' ? values : {};
  const code = errorCode || (error && typeof error === 'object' ? error.code : null);
  const message = publicImportErrorMessage(error, errorCode, status);
  const errorHtml = message
    ? `<div class="banner err" role="alert"${code ? ` data-error-code="${esc(code)}"` : ''}>${esc(message)}</div>`
    : '';
  const targets = (Array.isArray(workspaces) ? workspaces : []).filter((ws) => (
    ws && ws.id && isAdminRole(ws.role) && !ws.archived_at
    && String(ws.slug || '').toLowerCase() !== 'public'
  ));
  const selected = String(valuesObj.target_workspace_id || '');
  const targetOptions = [
    '<option value="">Create a new workspace</option>',
    ...targets.map((ws) => `<option value="${esc(ws.id)}"${ws.id === selected ? ' selected' : ''}>${esc(ws.name || ws.slug || ws.id)}</option>`),
  ].join('');
  const teamRoleCounts = new Map();
  for (const e of employees) {
    if (!e || !e.team_id) continue;
    teamRoleCounts.set(e.team_id, (teamRoleCounts.get(e.team_id) || 0) + 1);
  }
  const teamCards = teams.length
    ? teams.map((t) => {
        const teamLabel = t.name || t.slug || t.id;
        const count = teamRoleCounts.get(t.id) || 0;
        const lead = t.lead_employee_id
          ? (empName.get(t.lead_employee_id) || t.lead_employee_id)
          : '—';
        return `<article class="card team-card" data-team-id="${esc(t.id)}">
        <div class="team-head">
          <h3 class="team-name">${esc(teamLabel)}</h3>
          <span class="badge">${esc(String(count))} ${count === 1 ? 'role' : 'roles'}</span>
        </div>
        ${t.charter ? `<p class="team-charter">${esc(t.charter)}</p>` : ''}
        <dl class="role-meta"><div><dt>Lead</dt><dd>${esc(lead)}</dd></div></dl>
      </article>`;
      }).join('')
    : '<p class="empty">No teams in the public crew yet.</p>';
  const employeeCards = employees.length
    ? employees.map((e) => {
        const displayName = e.display_name || e.agent_handle || e.id;
        const title = e.title ? String(e.title) : '';
        const team = teamName.get(e.team_id) || '—';
        const managerId = e.reports_to_employee_id || managerByEmployee.get(e.id) || null;
        const manager = managerId ? (empName.get(managerId) || managerId) : '—';
        const brief = String(e.instructions || '').trim();
        const preview = briefPreview(brief);
        const briefHtml = brief
          ? `<p class="role-brief-preview">${esc(preview)}</p>${
            brief !== preview
              ? `<details class="role-brief"><summary>Read full brief</summary><pre class="brief">${esc(brief)}</pre></details>`
              : ''
          }`
          : '<p class="role-brief-preview role-brief-empty">No brief yet.</p>';
        const model = e.model ? String(e.model) : '—';
        const tools = Array.isArray(e.tools) && e.tools.length ? e.tools.join(', ') : 'none';
        return `<article class="card role-card" data-employee-id="${esc(e.id)}">
        <div class="role-head">
          <div>
            <h3 class="role-name">${esc(displayName)}</h3>
            ${title ? `<p class="role-title">${esc(title)}</p>` : ''}
          </div>
          <span class="badge badge-team">${esc(team)}</span>
        </div>
        <dl class="role-meta">
          <div><dt>Reports to</dt><dd>${esc(manager)}</dd></div>
        </dl>
        ${briefHtml}
        <p class="role-extra">Model: ${esc(model)} · Tools: ${esc(tools)}</p>
      </article>`;
      }).join('')
    : '<p class="empty">No roles in the public crew yet.</p>';
  const body = `<a class="back" href="${esc(localHref('/', c))}">← Your workspaces</a>
  <div class="page-head">
    <div>
      <div class="kicker">Public crew · Read-only preview</div>
      <h1>${esc(name)}</h1>
      <div class="sub">${employees.length} roles · ${teams.length} teams · ${positions.length} positions · ${edges.length} reporting lines</div>
    </div>
  </div>
  <p class="section-note public-crew-intro">Preview the teams, roles, reporting lines and briefs in the public crew. Import a copy into a workspace you own to make it yours.</p>
  ${errorHtml}
  <section aria-labelledby="import-heading">
    <div class="section-head"><h2 id="import-heading">Import this crew</h2></div>
    <form method="post" action="${esc(localHref('/w/public/import', c))}" class="form import-form" id="public-crew-import-form" data-public-import>
      ${hiddenCsrf(c)}
      <input type="hidden" name="_idempotency_key" value="${esc(idempotencyKey)}">
      <p class="section-note">Copy ${employees.length} ${employees.length === 1 ? 'role' : 'roles'} and ${teams.length} ${teams.length === 1 ? 'team' : 'teams'} into a workspace you own. Imported roles start as drafts; the public crew stays unchanged.</p>
      <div class="field">
        <label for="target_workspace_id">Target workspace</label>
        <select id="target_workspace_id" name="target_workspace_id" aria-describedby="target-workspace-hint">${targetOptions}</select>
        <p class="hint" id="target-workspace-hint">Choose a workspace you own or administer, or create a new one.</p>
      </div>
      <div class="field" data-new-workspace-field>
        <label for="name">New workspace name</label>
        <input id="name" name="name" type="text" maxlength="120" value="${esc(valuesObj.name ?? 'My Crew')}" aria-describedby="name-hint">
        <p class="hint" id="name-hint">Used only when creating a new workspace.</p>
      </div>
      <div class="form-actions import-actions">
        <button type="submit" class="btn primary" data-import-submit>Import this crew</button>
        <span class="form-note">Read-only preview. Import copies the crew as drafts; the public crew is not changed.</span>
      </div>
    </form>
  </section>
  <section aria-labelledby="teams-heading">
    <div class="section-head"><h2 id="teams-heading">Teams</h2></div>
    ${teams.length ? `<div class="team-list">${teamCards}</div>` : teamCards}
  </section>
  <section aria-labelledby="roles-heading">
    <div class="section-head"><h2 id="roles-heading">Roles</h2></div>
    ${employeeCards}
  </section>`;
  return shell({ title: 'Public crew', ctx: c, body, flash });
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
  const purging = Boolean(workspace.purging_at);
  const archivedBadge = archived ? ' <span class="badge badge-archived">Archived</span>' : '';
  const canManage = isAdminRole(workspace.role);
  const isOwner = isOwnerRole(workspace.role);
  const exportUrl = workspace.id
    ? `${apiPrefix}/api/workspaces/${encodeURIComponent(workspace.id)}/export`
    : '';
  const exportFilename = currentSlug ? `spaces-export-${currentSlug}.json` : 'spaces-export.json';
  const settingsPath = `/w/${encodeURIComponent(currentSlug)}/settings`;
  const reauthHref = `/auth/reauth?redirect_to=/w/${encodeURIComponent(currentSlug)}/settings`;
  let errorLink = null;
  if (errorCode === 'reauth_required') errorLink = { href: reauthHref, label: 'Sign in again' };
  else if (errorCode === 'export_required' && exportUrl) errorLink = { exportUrl, exportFilename, label: 'Download export' };
  const exportHtml = canManage && exportUrl
    ? `<section class="card" id="export-workspace-section" aria-labelledby="export-workspace-heading">
    <h2 id="export-workspace-heading">Export workspace</h2>
    <p class="section-note">Download a JSON bundle of this workspace's tasks, goals, Workforce data, service usage and Context4 pointer references. Exports do not include tokens, passwords or member emails.</p>
    <p><button type="button" class="btn" id="export-workspace-button" data-export-button data-export-url="${esc(exportUrl)}" data-export-filename="${esc(exportFilename)}" data-export-error-for="export-workspace-error">Download workspace export</button></p>
    <div class="banner err" id="export-workspace-error" data-export-error="export-workspace-error" role="alert" hidden></div>
    <p class="form-note">Purging requires a fresh export made in the last 24 hours.</p>
  </section>`
    : '';
  const archiveHtml = `<section class="card danger-zone" id="archive-workspace-section" aria-labelledby="archive-workspace-heading">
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
  const restoreHtml = `<section class="card danger-zone" id="restore-workspace-section" aria-labelledby="restore-workspace-heading">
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
  const purgeDisabled = purging ? ' disabled' : '';
  const purgeHtml = isOwner
    ? `<section class="card danger-zone" id="purge-workspace-section" aria-labelledby="purge-workspace-heading">
    <h2 id="purge-workspace-heading">Permanently delete workspace</h2>
    <p class="section-note"><strong>Purging is permanent and cannot be undone.</strong> It deletes this workspace's tasks, goals, Workforce data, members and invites, and unlists shared agents. If you might need the workspace again, <strong>archive it instead</strong> — archive and restore is the reversible path.</p>
    ${purging ? '<div class="banner warn" role="status">This workspace is already being purged. Reload the page to check its status.</div>' : ''}
    <form method="post" action="${esc(localHref(settingsPath, ctx))}" class="form purge-form" id="purge-workspace-form" data-purge-form data-workspace-slug="${esc(currentSlug)}" data-workspace-id="${esc(workspace.id || '')}" data-api="${esc(api)}" data-export-url="${esc(exportUrl)}" data-export-filename="${esc(exportFilename)}" data-reauth-url="${esc(reauthHref)}" data-requires-delete-now="${archived ? 'false' : 'true'}" data-purging="${purging ? 'true' : 'false'}" novalidate>
      ${hiddenCsrf(ctx)}
      <div class="banner err" data-purge-error role="alert" hidden></div>
      <div class="purge-step">
        ${exportUrl ? `<button type="button" class="btn" id="purge-export-button" data-export-button data-export-url="${esc(exportUrl)}" data-export-filename="${esc(exportFilename)}" data-export-error-for="purge-export-error">Download export</button>` : ''}
        <p class="form-note">Export the workspace before purging. A fresh export within the last 24 hours is required.</p>
      </div>
      <div class="banner err" id="purge-export-error" data-export-error="purge-export-error" role="alert" hidden></div>
      <label class="checkbox-row" for="purge-exported">
        <input type="checkbox" id="purge-exported" name="exported" value="1"${purgeDisabled}>
        <span>I have exported a copy of this workspace's data.</span>
      </label>
      ${fieldHtml({
        id: 'purge-confirm-slug',
        name: 'confirm_slug',
        label: 'Type the workspace slug to confirm',
        value: '',
        maxlength: WORKSPACE_SLUG_MAX,
        hint: `Type <strong>${esc(currentSlug)}</strong> to confirm purging this workspace.`,
        extra: `autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false"${purging ? ' disabled' : ''}`,
      })}
      ${archived ? '' : `<label class="checkbox-row" for="purge-delete-now">
        <input type="checkbox" id="purge-delete-now" name="delete_now" value="1"${purgeDisabled}>
        <span>Delete now without archiving. I understand this workspace is not archived.</span>
      </label>`}
      <div class="purge-reauth">
        <p class="form-note">For security, purging asks you to sign in again. <a id="purge-reauth-link" href="${esc(reauthHref)}">Sign in again to authorise the purge</a>. Re-authentication expires after 5 minutes and works for one purge.</p>
      </div>
      <div class="form-actions">
        <button type="submit" class="btn danger" id="purge-workspace-button" data-purge-submit disabled>Permanently delete workspace</button>
      </div>
      <noscript><p class="form-note">Permanent deletion requires JavaScript in this build.</p></noscript>
    </form>
    <div class="card purge-result" id="purge-result" data-purge-result tabindex="-1" role="status" aria-live="polite" hidden></div>
  </section>`
    : '';
  const body = `<a class="back" href="${esc(localHref('/', ctx))}">← Your workspaces</a>
  <div class="page-head">
    <div>
      <h1>Workspace settings</h1>
      <div class="sub">${esc(workspace.name || v.name || 'Workspace')} · ${esc(currentSlug)} ${role}${archivedBadge}</div>
    </div>
  </div>
  ${archivedBannerHtml(workspace, { canManage })}
  ${errorBanner(error, errorCode, status, { link: errorLink })}
  ${canManage ? `<form method="post" action="${esc(action)}" class="form" id="workspace-settings-form" data-api="${esc(api)}" data-api-method="PATCH" data-success-kind="settings" data-success-flash="renamed" novalidate>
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
  </form>` : ''}
  ${keysLinksHtml({ ctx, workspace })}
  ${exportHtml}
  ${lifecycleHtml}
  ${purgeHtml}`;
  return shell({ title: 'Workspace settings', ctx, active: 'settings', workspace, body, flash });
}

function formatUtc(iso) {
  const raw = String(iso || '');
  if (!raw) return '';
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) return raw;
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

export function renderKeysPage({
  ctx = {},
  workspace = {},
  keys = [],
  createdKey = null,
  prefillLabel = '',
  error = null,
  flash = '',
} = {}) {
  const list = asList(keys, 'keys');
  const slug = String(workspace.slug || '');
  const name = String(workspace.name || slug || 'Workspace');
  const encodedSlug = encodeURIComponent(slug);
  const base = (typeof ctx.base === 'string' && ctx.base
    ? ctx.base
    : localHref(`/w/${encodedSlug}`, ctx)).replace(/\/+$/, '');
  const createAction = `${base}/settings/keys`;
  const settingsHref = localHref(`/w/${encodedSlug}/settings`, ctx);
  const urls = ctx && typeof ctx.urls === 'object' && ctx.urls ? ctx.urls : {};
  const tenonBase = String(urls.tenon || 'https://tenon.page').replace(/\/+$/, '');
  const agentsHref = `${tenonBase}/agents.md`;
  const canManage = isAdminRole(workspace.role);
  const archived = Boolean(workspace.archived_at);
  const purging = Boolean(workspace.purging_at);
  const readOnly = archived || purging || !canManage;
  const timeOrDash = (value) => (value ? formatUtc(value) : '—');

  const errorCode = error && typeof error === 'object'
    ? (error.code || null)
    : (typeof error === 'string' && /^[a-z0-9_]+$/.test(error) ? error : null);
  const errorValue = typeof error === 'string' && errorCode ? null : error;
  const errorHtml = errorBanner(
    errorValue,
    errorCode,
    error && typeof error === 'object' ? error.status : null,
  );

  const archivedHtml = archivedBannerHtml(workspace, { canManage });
  const purgingHtml = purging
    ? '<div class="banner warn" id="keys-purging-notice" role="status">This workspace is already being purged. API keys are read-only.</div>'
    : '';
  const forbiddenHtml = !canManage
    ? '<div class="banner warn" id="keys-forbidden-notice" role="status">Only workspace owners or admins can manage API keys.</div>'
    : '';
  const createdHtml = createdKey
    ? `<div class="card key-created" id="new-api-key-banner" role="status">
        <strong>New API key (shown once — copy it now):</strong>
        <pre class="key-secret">${esc(createdKey)}</pre>
      </div>`
    : '';
  const createHtml = readOnly
    ? ''
    : `<form method="post" action="${esc(createAction)}" class="form key-create-form" id="create-key-form">
        ${hiddenCsrf(ctx)}
        <div class="field">
          <label for="key-label">Key label</label>
          <input id="key-label" name="label" type="text" required maxlength="100" placeholder="Key label (e.g. chief-of-staff)" value="${esc(prefillLabel)}"${prefillLabel ? ' autofocus' : ''}>
        </div>
        <button type="submit" class="btn primary">Create key</button>
      </form>`;

  const canRevoke = !readOnly;
  const rows = list.map((k) => {
    const id = String(k.id || '');
    const active = !k.revoked_at;
    const status = active ? 'active' : `revoked ${esc(timeOrDash(k.revoked_at))}`;
    const label = String(k.label || k.prefix || id);
    const revokeHtml = active && canRevoke
      ? `<form method="post" action="${esc(`${base}/settings/keys/${encodeURIComponent(id)}/revoke`)}" class="key-revoke-form">
          ${hiddenCsrf(ctx)}
          <button type="submit" class="btn danger" aria-label="Revoke key ${esc(label)}">Revoke</button>
        </form>`
      : '';
    return `<tr>
      <td><code>${esc(k.prefix || '')}</code></td>
      <td>${esc(k.label || '')}</td>
      <td>${esc(k.created_by || '')}</td>
      <td>${esc(timeOrDash(k.created_at))}</td>
      <td>${esc(timeOrDash(k.last_used_at))}</td>
      <td>${status}</td>
      <td>${revokeHtml}</td>
    </tr>`;
  }).join('');
  const tableHtml = list.length
    ? `<div class="table-wrap"><table class="keys-table">
        <thead><tr><th scope="col">Prefix</th><th scope="col">Label</th><th scope="col">Created by</th><th scope="col">Created</th><th scope="col">Last used</th><th scope="col">Status</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`
    : '<div class="empty" id="keys-empty"><p class="empty-title">No API keys yet</p><p>Create a key to let an agent call the tenon API for this workspace.</p></div>';

  const body = `<a class="back" href="${esc(settingsHref)}">← Workspace settings</a>
  <div class="page-head">
    <div>
      <h1>API keys</h1>
      <div class="sub">Workspace ${esc(name)} · agents use <code>Authorization: Bearer &lt;key&gt;</code> · writes are attributed to <code>key:&lt;prefix&gt;</code>; the label is metadata · give them the onboarding doc: <a href="${esc(agentsHref)}">/agents.md</a></div>
    </div>
  </div>
  ${archivedHtml}
  ${purgingHtml}
  ${forbiddenHtml}
  ${errorHtml}
  ${createdHtml}
  ${createHtml}
  ${tableHtml}`;
  return shell({ title: 'API keys', ctx, active: 'settings', workspace, body, flash });
}

// --- Keys M0: unified workspace keys (/w/:slug/keys) -------------------------
// One workspace key for tenon and Crew. Plaintext is shown once on create or
// rotate; the list is metadata only (prefix, label, scopes, created, last used).
// M0 offers the tasks, workforce, flows and reports scopes; spaces:read/write stay hidden
// until a keyed Spaces API exists (Keys M1).
export const WORKSPACE_KEY_SCOPE_GROUPS = [
  {
    service: 'tasks',
    legend: 'Tasks (tenon.page)',
    scopes: [
      { value: 'tasks:read', label: 'Read tasks', hint: 'Read the task list and read MCP tools.' },
      { value: 'tasks:write', label: 'Write tasks', hint: 'Create, update and delete tasks. Requires Read tasks.' },
    ],
  },
  {
    service: 'workforce',
    legend: 'Crew (crew.tenon.page)',
    scopes: [
      { value: 'workforce:read', label: 'Read crew', hint: 'Org snapshot, change feed and sync status.' },
      { value: 'workforce:sync', label: 'Sync crew', hint: 'Sync and usage tools. Requires Read crew.' },
    ],
  },
  {
    service: 'flows',
    legend: 'Flows (tenon.page)',
    scopes: [
      { value: 'flows:read', label: 'Read flows', hint: 'List flows, runs and execution history.' },
      { value: 'flows:write', label: 'Write flows', hint: 'Create and edit flows, register schedules and report executions. Requires Read flows.' },
    ],
  },
  {
    service: 'reports',
    legend: 'Reports (tenon.page)',
    scopes: [
      { value: 'reports:read', label: 'Read reports', hint: 'Read the work-log report pack and run history.' },
      { value: 'reports:write', label: 'Write reports', hint: 'Save report schedules and send reports. Requires Read reports.' },
    ],
  },
];

const WORKSPACE_KEY_DEFAULT_SELECTED = ['tasks:read', 'workforce:read'];

function scopeLabelMap() {
  const out = {};
  for (const group of WORKSPACE_KEY_SCOPE_GROUPS) {
    for (const scope of group.scopes) out[scope.value] = scope.label;
  }
  return out;
}

function keyScopesHtml(scopes) {
  const list = Array.isArray(scopes) ? scopes : [];
  if (!list.length) return '—';
  const labels = scopeLabelMap();
  return `<ul class="key-scopes">${list.map((scope) => (
    `<li><span class="sr-only">${esc(labels[scope] ? `${labels[scope]} (` : '')}</span>${esc(scope)}<span class="sr-only">${esc(labels[scope] ? ')' : '')}</span></li>`
  )).join('')}</ul>`;
}

function workspaceKeysTableHtml(list, { slug, base, canManage, ctx }) {
  const rows = list.map((k) => {
    const id = String(k.id || '');
    const active = !k.revoked_at;
    const label = String(k.label || k.prefix || id);
    const status = active
      ? '<span class="key-status-active">active</span>'
      : `<span class="key-status-revoked">revoked ${esc(k.revoked_at ? formatUtc(k.revoked_at) : '')}</span>`;
    const actions = active && canManage
      ? `<div class="key-actions">
          <a class="btn" href="${esc(`${base}/keys/${encodeURIComponent(id)}/rotate`)}" aria-label="Rotate key ${esc(label)}">Rotate</a>
          <a class="btn danger" href="${esc(`${base}/keys/${encodeURIComponent(id)}/revoke`)}" aria-label="Revoke key ${esc(label)}">Revoke</a>
        </div>`
      : '';
    return `<tr>
      <td><code>${esc(k.prefix || '')}</code></td>
      <td>${esc(k.label || '')}</td>
      <td>${keyScopesHtml(k.scopes)}</td>
      <td>${esc(k.created_by || '')}</td>
      <td>${esc(k.created_at ? formatUtc(k.created_at) : '—')}</td>
      <td>${esc(k.last_used_at ? formatUtc(k.last_used_at) : '—')}</td>
      <td>${status}</td>
      <td>${actions}</td>
    </tr>`;
  }).join('');
  return `<div class="table-wrap"><table class="keys-table">
        <thead><tr><th scope="col">Prefix</th><th scope="col">Label</th><th scope="col">Scopes</th><th scope="col">Created by</th><th scope="col">Created</th><th scope="col">Last used</th><th scope="col">Status</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`;
}

export function renderWorkspaceKeysPage({
  ctx = {},
  workspace = {},
  keys = [],
  createdKey = null,
  values = null,
  error = null,
  errorCode = null,
  status = null,
  fieldErrors = {},
  flash = '',
} = {}) {
  const list = asList(keys, 'keys');
  const slug = String(workspace.slug || '');
  const name = String(workspace.name || slug || 'Workspace');
  const encodedSlug = encodeURIComponent(slug);
  const base = (typeof ctx.base === 'string' && ctx.base ? ctx.base : `/w/${encodedSlug}`).replace(/\/+$/, '');
  const settingsHref = `${base}/settings`;
  const createAction = `${base}/keys`;
  const archived = Boolean(workspace.archived_at);
  const purging = Boolean(workspace.purging_at);
  const readOnly = archived || purging;

  const selected = new Set(
    values && Array.isArray(values.scopes)
      ? values.scopes.map(String)
      : (values && typeof values.scopes === 'string' && values.scopes ? [values.scopes] : WORKSPACE_KEY_DEFAULT_SELECTED),
  );
  const labelValue = values && values.label != null ? String(values.label) : '';
  const labelError = (fieldErrors && fieldErrors.label) || '';
  const scopesError = (fieldErrors && fieldErrors.scopes) || '';

  const archivedHtml = archivedBannerHtml(workspace, { canManage: true });
  const purgingHtml = purging
    ? '<div class="banner warn" id="keys-purging-notice" role="status">This workspace is already being purged. Workspace keys are read-only.</div>'
    : '';
  const createdHtml = createdKey
    ? `<div class="card key-created" id="new-api-key-banner" role="status">
        <strong>New API key (shown once — copy it now):</strong>
        <pre class="key-secret" id="new-key-value">${esc(createdKey)}</pre>
        <p class="form-note">Copy it now; it is stored hashed and will not be shown again.</p>
        <div class="invite-link-row">
          <button class="btn" type="button" data-copy-link="${esc(createdKey)}">Copy key</button>
          <span class="sr-only" aria-live="polite" data-copy-status></span>
        </div>
      </div>`
    : '';

  const scopeGroupsHtml = WORKSPACE_KEY_SCOPE_GROUPS.map((group) => {
    const items = group.scopes.map((scope) => {
      const id = `key-scope-${scope.value.replace(/[^a-z0-9]+/gi, '-')}`;
      return `<label class="checkbox-row" for="${esc(id)}">
          <input type="checkbox" id="${esc(id)}" name="scopes" value="${esc(scope.value)}"${selected.has(scope.value) ? ' checked' : ''}>
          <span>${esc(scope.label)} <span class="scope-token">${esc(scope.value)}</span></span>
          <span class="scope-hint">${esc(scope.hint)}</span>
        </label>`;
    }).join('');
    return `<fieldset class="scope-group">
        <legend>${esc(group.legend)}</legend>
        ${items}
      </fieldset>`;
  }).join('');

  const createHtml = readOnly
    ? ''
    : `<form method="post" action="${esc(createAction)}" class="form key-create-form-stack" id="create-key-form" novalidate>
        ${hiddenCsrf(ctx)}
        <div class="field">
          <label for="key-label">Label</label>
          <input id="key-label" name="label" type="text" required maxlength="100" placeholder="e.g. chief-of-staff" value="${esc(labelValue)}" aria-describedby="key-label-hint${labelError ? ' key-label-error' : ''}"${labelError ? ' aria-invalid="true"' : ''}>
          <p class="hint" id="key-label-hint">1–100 characters. A name for you; the key itself is shown once.</p>
          <p class="field-error" id="key-label-error" data-error-for="label"${labelError ? ' role="alert"' : ' hidden'}>${esc(labelError)}</p>
        </div>
        <fieldset class="scope-fields" aria-describedby="key-scopes-hint${scopesError ? ' key-scopes-error' : ''}">
          <legend class="sr-only">Scopes</legend>
          ${scopeGroupsHtml}
          <p class="hint" id="key-scopes-hint">Reads are selected by default. Writes are explicit and require the matching read scope.</p>
          <p class="field-error" id="key-scopes-error" data-error-for="scopes"${scopesError ? ' role="alert"' : ' hidden'}>${esc(scopesError)}</p>
        </fieldset>
        <div class="form-actions">
          <button type="submit" class="btn primary">Create key</button>
        </div>
      </form>`;

  const listHtml = list.length
    ? workspaceKeysTableHtml(list, { slug, base, canManage: !readOnly, ctx })
    : '<div class="empty" id="keys-empty"><p class="empty-title">No workspace keys yet</p><p>Create a key to let an agent call tenon and Crew for this workspace.</p></div>';

  const body = `<a class="back" href="${esc(settingsHref)}">← Workspace settings</a>
  <div class="page-head">
    <div>
      <h1>Keys</h1>
      <div class="sub">Workspace ${esc(name)} · one key for tenon and Crew · agents send <code>Authorization: Bearer &lt;key&gt;</code> · reads and writes are attributed to <code>key:&lt;prefix&gt;</code></div>
    </div>
  </div>
  ${archivedHtml}
  ${purgingHtml}
  ${errorBanner(error, errorCode, status)}
  ${createdHtml}
  ${createHtml}
  <h2 id="keys-heading">Workspace keys (${list.length})</h2>
  ${listHtml}`;
  return shell({ title: 'Keys', ctx, active: 'keys', workspace, body, flash });
}

export function renderKeyConfirmPage({
  ctx = {},
  workspace = {},
  key = {},
  action = 'revoke',
  error = null,
  errorCode = null,
  status = null,
  flash = '',
} = {}) {
  const slug = String(workspace.slug || '');
  const encodedSlug = encodeURIComponent(slug);
  const id = encodeURIComponent(String(key.id || ''));
  const isRotate = action === 'rotate';
  const label = String(key.label || key.prefix || key.id || 'this key');
  const base = (typeof ctx.base === 'string' && ctx.base ? ctx.base : `/w/${encodedSlug}`).replace(/\/+$/, '');
  const keysHref = `${base}/keys`;
  const actionHref = `${base}/keys/${id}/${isRotate ? 'rotate' : 'revoke'}`;
  const verb = isRotate ? 'Rotate' : 'Revoke';
  const heading = isRotate ? 'Rotate key' : 'Revoke key';
  const explanation = isRotate
    ? 'Rotating revokes this key immediately and creates a replacement with the same label and scopes. The old key stops working on the next request in tenon and Crew. The new key is shown once — copy it when it appears.'
    : 'Revoking stops this key on the next request in tenon and Crew. This cannot be undone.';
  const body = `<a class="back" href="${esc(keysHref)}">← Keys</a>
  <div class="page-head">
    <div>
      <h1>${esc(heading)}</h1>
      <div class="sub">${esc(workspace.name || slug)}</div>
    </div>
  </div>
  ${errorBanner(error, errorCode, status)}
  <div class="card key-summary" id="key-confirm-summary">
    <dl>
      <dt>Prefix</dt><dd><code>${esc(key.prefix || '')}</code></dd>
      <dt>Label</dt><dd>${esc(key.label || '')}</dd>
      <dt>Scopes</dt><dd>${keyScopesHtml(key.scopes)}</dd>
    </dl>
  </div>
  <p>${esc(explanation)}</p>
  <form method="post" action="${esc(actionHref)}" class="form" id="key-confirm-form">
    ${hiddenCsrf(ctx)}
    <div class="form-actions">
      <button type="submit" class="btn ${isRotate ? 'primary' : 'danger'}">${esc(verb)} key</button>
      <a class="btn" href="${esc(keysHref)}">Cancel</a>
    </div>
  </form>`;
  return shell({ title: heading, ctx, active: 'keys', workspace, body, flash });
}

function roleBadgeHtml(role) {
  const label = role ? String(role) : 'no access';
  return `<span class="badge role-${esc(safeToken(role || 'unknown'))}">${esc(label)}</span>`;
}

function inviteLinkFor({ ctx, workspace, inviteLink }) {
  if (typeof inviteLink === 'string' && inviteLink) return inviteLink;
  const base = typeof ctx.publicUrl === 'string' ? ctx.publicUrl.replace(/\/+$/, '') : '';
  if (base && workspace && workspace.slug) {
    return `${base}/login?redirect_to=${encodeURIComponent(`/w/${workspace.slug}/members`)}`;
  }
  return TENON_LOGIN_URL;
}

export function renderMembersPage({
  ctx = {},
  workspace = {},
  viewerRole = null,
  members,
  invites,
  inviteLink = '',
  values = null,
  error = null,
  errorCode = null,
  status = null,
  fieldErrors = {},
  flash = '',
  inviteEmailEnabled = false,
} = {}) {
  const list = asList(members, 'members');
  const pending = asList(invites, 'invites');
  const slug = String(workspace.slug || '');
  const workspaceId = String(workspace.id || '');
  const role = viewerRole || workspace.role || null;
  const admin = isAdminRole(role);
  const apiPrefix = typeof ctx.apiBase === 'string' ? ctx.apiBase.replace(/\/+$/, '') : '';
  const wsApi = workspaceId ? `${apiPrefix}/api/workspaces/${encodeURIComponent(workspaceId)}` : '';
  const membersHref = localHref(`/w/${encodeURIComponent(slug)}/members`, ctx);
  const errorMessage = typeof error === 'string'
    ? error
    : (error && typeof error === 'object' ? (error.message || error.error || '') : '');
  const emailError = fieldErrors.email
    || (errorCode === 'invalid_email' ? (errorMessage || 'Enter a valid email address.') : '');
  const roleError = fieldErrors.role
    || (errorCode === 'invalid_role' ? (errorMessage || 'Choose owner, admin or member.') : '');
  const v = {
    email: values && values.email != null ? String(values.email) : '',
    role: values && values.role != null ? String(values.role).toLowerCase() : 'member',
  };

  const rows = list.map((m, index) => {
    const memberRole = m.role ? String(m.role) : null;
    const rawRole = m.raw_role != null ? String(m.raw_role) : null;
    const legacy = Boolean(m.legacy_role) && rawRole !== null && rawRole !== memberRole;
    const email = m.email || m.user_id || 'Unknown user';
    const name = m.name && m.name !== email ? `<span class="member-name">${esc(m.name)}</span>` : '';
    const legacyBadge = legacy ? `<span class="badge badge-legacy">stored as ${esc(rawRole)}</span>` : '';
    const legacyNote = legacy
      ? `<div class="member-legacy">Stored role “${esc(rawRole)}” is ${
        memberRole ? `treated as ${esc(memberRole)}` : 'not a valid Spaces role; no access is granted'
      }.</div>`
      : '';
    const canManage = admin && (memberRole !== 'owner' || role === 'owner');
    let controls = '';
    if (canManage) {
      const options = [];
      if (!memberRole) options.push('<option value="" selected disabled>Select role</option>');
      for (const optionRole of ['owner', 'admin', 'member']) {
        if (optionRole === 'owner' && !canGrantRole(role, 'owner')) continue;
        const label = optionRole.charAt(0).toUpperCase() + optionRole.slice(1);
        options.push(`<option value="${optionRole}"${memberRole === optionRole ? ' selected' : ''}>${label}</option>`);
      }
      const uid = encodeURIComponent(String(m.user_id || ''));
      const roleAction = localHref(`/w/${encodeURIComponent(slug)}/members/${uid}/role`, ctx);
      const removeAction = localHref(`/w/${encodeURIComponent(slug)}/members/${uid}/remove`, ctx);
      const memberApi = wsApi ? `${wsApi}/members/${uid}` : '';
      controls = `<div class="member-actions">
        <form method="post" action="${esc(roleAction)}" class="member-role-form" data-api="${esc(memberApi)}" data-api-method="PATCH" data-success-url="${esc(membersHref)}" data-success-flash="role_updated" novalidate>
          ${hiddenCsrf(ctx)}
          <div class="banner err" data-form-error role="alert" hidden></div>
          <div class="field">
            <label class="sr-only" for="member-role-${index}">Role for ${esc(email)}</label>
            <select id="member-role-${index}" name="role" data-role-select>${options.join('')}</select>
          </div>
          <button type="submit" class="btn">Update role</button>
        </form>
        <form method="post" action="${esc(removeAction)}" class="member-remove-form" data-api="${esc(memberApi)}" data-api-method="DELETE" data-success-url="${esc(membersHref)}" data-success-flash="member_removed" novalidate>
          ${hiddenCsrf(ctx)}
          <div class="banner err" data-form-error role="alert" hidden></div>
          <button type="submit" class="btn danger" data-remove-member aria-label="Remove ${esc(email)}">Remove</button>
        </form>
      </div>`;
    }
    return `<li class="card member-row">
      <div class="ws-main">
        <div class="ws-head">
          <span class="member-email">${esc(email)}</span>
          ${roleBadgeHtml(memberRole)}
          ${legacyBadge}
        </div>
        <div class="ws-meta">
          ${name}
          <span class="member-id">${esc(m.user_id || '')}</span>
        </div>
        ${legacyNote}
      </div>
      ${controls}
    </li>`;
  }).join('');

  const inviteRows = pending.map((inv) => {
    const inviteId = encodeURIComponent(String(inv.id || ''));
    const expires = inv.expires_at
      ? `<span class="invite-expiry">Expires <time datetime="${esc(inv.expires_at)}">${esc(formatUtc(inv.expires_at))}</time></span>`
      : '';
    const invitedBy = inv.invited_by ? `<span>Invited by ${esc(inv.invited_by)}</span>` : '';
    const revokeAction = localHref(`/w/${encodeURIComponent(slug)}/members/invites/${inviteId}/revoke`, ctx);
    const inviteApi = wsApi ? `${wsApi}/invites/${inviteId}` : '';
    return `<li class="card invite-row">
      <div class="ws-main">
        <div class="ws-head">
          <span class="invite-email">${esc(inv.email || '')}</span>
          ${roleBadgeHtml(inv.role || null)}
        </div>
        <div class="ws-meta">
          ${expires}
          ${invitedBy}
        </div>
      </div>
      <form method="post" action="${esc(revokeAction)}" class="member-revoke-form" data-api="${esc(inviteApi)}" data-api-method="DELETE" data-success-url="${esc(membersHref)}" data-success-flash="invite_revoked" novalidate>
        ${hiddenCsrf(ctx)}
        <div class="banner err" data-form-error role="alert" hidden></div>
        <button type="submit" class="btn danger" data-revoke-invite aria-label="Revoke invite for ${esc(inv.email || '')}">Revoke invite</button>
      </form>
    </li>`;
  }).join('');

  const inviteRoleOptions = ['member', 'admin']
    .concat(canGrantRole(role, 'owner') ? ['owner'] : [])
    .map((optionRole) => {
      const label = optionRole.charAt(0).toUpperCase() + optionRole.slice(1);
      return `<option value="${optionRole}"${v.role === optionRole ? ' selected' : ''}>${label}</option>`;
    }).join('');
  const inviteAction = localHref(`/w/${encodeURIComponent(slug)}/members/invites`, ctx);
  const inviteApi = wsApi ? `${wsApi}/invites` : '';
  const link = inviteLinkFor({ ctx, workspace, inviteLink });
  const inviteSection = admin
    ? `<section class="invite-section" aria-labelledby="invite-heading">
  <h2 id="invite-heading">Invite a member</h2>
  <p class="section-note">Invites expire after 14 days. The invited person must sign in with this exact Google email.</p>
  <form method="post" action="${esc(inviteAction)}" class="form invite-form" id="invite-form" data-api="${esc(inviteApi)}" data-api-method="POST" data-success-url="${esc(membersHref)}" data-success-flash="invite_created" novalidate>
    ${hiddenCsrf(ctx)}
    <div class="banner err" data-form-error role="alert" hidden></div>
    <div class="field">
      <label for="invite-email">Email</label>
      <input id="invite-email" name="email" type="email" value="${esc(v.email)}" required maxlength="320" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="invite-email-hint invite-email-error"${emailError ? ' aria-invalid="true"' : ''}>
      <p class="hint" id="invite-email-hint">The invite matches this email exactly; Gmail dots and plus aliases are not folded.</p>
      <p class="field-error" id="invite-email-error" data-error-for="email"${emailError ? ' role="alert"' : ' hidden'}>${esc(emailError)}</p>
    </div>
    <div class="field">
      <label for="invite-role">Role</label>
      <select id="invite-role" name="role" aria-describedby="invite-role-hint invite-role-error"${roleError ? ' aria-invalid="true"' : ''}>${inviteRoleOptions}</select>
      <p class="hint" id="invite-role-hint">Admins can manage members and invites. Only owners can grant the owner role.</p>
      <p class="field-error" id="invite-role-error" data-error-for="role"${roleError ? ' role="alert"' : ' hidden'}>${esc(roleError)}</p>
    </div>
    <div class="form-actions">
      <button type="submit" class="btn primary">Create invite</button>
    </div>
  </form>
  <div class="card invite-link-card">
    <p class="form-note">${inviteEmailEnabled
      ? 'We will email the invitee a sign-in link. You can still copy this link and send it yourself.'
      : 'No email is sent. Copy this link and send it to the invited person.'}</p>
    <div class="invite-link-row">
      <label class="sr-only" for="invite-link">Invite link</label>
      <input id="invite-link" class="invite-link" type="text" readonly value="${esc(link)}">
      <button class="btn" type="button" data-copy-link="${esc(link)}">Copy invite link</button>
      <span class="sr-only" aria-live="polite" data-copy-status></span>
    </div>
  </div>
  <h2 id="pending-invites-heading">Pending invites (${pending.length})</h2>
  ${pending.length
    ? `<ul class="invite-list" aria-labelledby="pending-invites-heading">${inviteRows}</ul>`
    : '<div class="empty"><p>No pending invites.</p></div>'}
</section>`
    : '<p class="section-note">Only workspace owners and admins can invite people or change roles.</p>';

  const body = `<a class="back" href="${esc(localHref(`/w/${encodeURIComponent(slug)}/settings`, ctx))}">← Workspace settings</a>
  <div class="page-head">
    <div>
      <h1>Members</h1>
      <div class="sub">${esc(workspace.name || slug)} · ${esc(slug)} ${roleBadgeHtml(role)}</div>
    </div>
  </div>
  ${errorBanner(error, errorCode, status)}
  <h2 id="members-heading">Members (${list.length})</h2>
  ${list.length
    ? `<ul class="member-list" aria-labelledby="members-heading">${rows}</ul>`
    : '<div class="empty"><p>No members yet.</p></div>'}
  ${inviteSection}`;
  const pageFlash = flash === 'invite_created' && inviteEmailEnabled
    ? { type: 'ok', message: 'Invite created. We emailed the sign-in link to the invitee; you can also copy it below.' }
    : flash;
  return shell({ title: 'Members', ctx, active: 'members', workspace, body, flash: pageFlash });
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
