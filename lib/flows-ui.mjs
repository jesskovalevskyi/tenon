// Flows M1 UI: list, new-flow form, canvas editor and its client behaviour.
// Field names follow Flows PRD v1 §5.2 / §5.3:
//   flow: id, workspace_id, name, goal_id, description, runner_agent, version,
//         definition_json { steps[], edges[] }, desired_schedule, created_by,
//         created_at, updated_at, archived_at
//   step: id, name, agent_handle, prompt, timeout_hours
//   edge: from_step_id, to_step_id
// The server routes own persistence; this module only renders and validates.

import { normalizeDesiredSchedule } from './flows-core.mjs';

export function escHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const esc = escHtml;

export const FLOWS_CSS = `
  .flows-main { max-width: 1120px; }
  .flows-main.wide { max-width: 1480px; }
  .flows-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 6px; }
  .flows-head h1 { margin: 0; }
  .flows-sub { color: #4B5563; font-size: .9rem; margin: 0 0 14px; }
  .flows-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 44px; padding: 10px 16px; border: 1px solid #D1D5DB; border-radius: 8px; background: #fff; color: #0F172A; font: inherit; font-size: .95rem; font-weight: 600; text-decoration: none; cursor: pointer; white-space: nowrap; }
  .flows-btn[hidden] { display: none; }
  .flows-btn:hover { background: #F9FAFB; }
  .flows-btn.primary { background: #F5A524; border-color: #F5A524; color: #0F172A; }
  .flows-btn.primary:hover { background: #E0961A; }
  .flows-btn.quiet { border-color: transparent; background: transparent; color: #0F172A; padding-left: 8px; padding-right: 8px; }
  .flows-btn.danger { color: #B91C1C; border-color: #FECACA; background: #fff; }
  .flows-btn.small { min-height: 32px; padding: 4px 10px; font-size: .82rem; }
  .flows-btn:disabled, .flows-btn[aria-disabled="true"] { opacity: .5; cursor: not-allowed; }
  .flows-btn:focus-visible, .flows-link:focus-visible, .flows-input:focus-visible, .flows-select:focus-visible, .flows-textarea:focus-visible, .flows-palette-row:focus-visible, .flows-step-card:focus-visible, .flows-edge-hit:focus-visible, .flows-icon-btn:focus-visible { outline: 2px solid #0F172A; outline-offset: 2px; }
  .flows-banner { padding: 10px 12px; border-radius: 10px; margin: 10px 0; font-size: .9rem; font-weight: 600; }
  .flows-banner.err { background: #FEE2E2; color: #991B1B; border: 1px solid #FECACA; }
  .flows-banner.ok { background: #DCFCE7; color: #166534; border: 1px solid #BBF7D0; }
  .flows-banner.info { background: #FEF3C7; color: #92400E; border: 1px solid #FDE68A; }
  .flows-list { display: flex; flex-direction: column; gap: 10px; }
  .flows-row { display: block; background: #fff; border: 1px solid #E5E7EB; border-radius: 12px; padding: 14px 16px; box-shadow: 0 1px 2px rgba(0,0,0,.06); color: #0F172A; text-decoration: none; }
  .flows-row:hover { border-color: #CBD5E1; }
  .flows-row-top { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .flows-row-name { font-size: 1.05rem; font-weight: 700; }
  .flows-row-status { font-size: .78rem; font-weight: 700; border-radius: 999px; padding: 2px 9px; background: #E5E7EB; color: #374151; }
  .flows-row-status.active { background: #DCFCE7; color: #166534; }
  .flows-row-status.paused { background: #FEF3C7; color: #92400E; }
  .flows-row-status.requested { background: #FEF3C7; color: #92400E; }
  .flows-row-status.manual { background: #E5E7EB; color: #374151; }
  .flows-badge { display: inline-flex; align-items: center; gap: 4px; font-size: .76rem; font-weight: 700; border-radius: 999px; padding: 2px 9px; background: #FEF3C7; color: #92400E; border: 1px solid #FDE68A; }
  .flows-row-badges { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .flows-row-meta { color: #4B5563; font-size: .85rem; margin-top: 4px; }
  .flows-row-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 4px 16px; margin-top: 8px; color: #4B5563; font-size: .82rem; }
  .flows-empty { background: #fff; border: 1px dashed #D1D5DB; border-radius: 12px; padding: 20px; color: #4B5563; }
  .flows-empty strong { display: block; color: #0F172A; font-size: 1rem; margin-bottom: 4px; }
  .flows-empty .flows-btn { margin-top: 12px; }
  .flows-skeleton { background: #fff; border: 1px solid #E5E7EB; border-radius: 12px; padding: 14px 16px; min-height: 92px; }
  .flows-skeleton span { display: block; height: 12px; border-radius: 6px; background: #E5E7EB; margin: 8px 0; }
  .flows-skeleton span:nth-child(1) { width: 32%; height: 16px; }
  .flows-skeleton span:nth-child(2) { width: 58%; }
  .flows-skeleton span:nth-child(3) { width: 42%; }
  .flows-form { background: #fff; border: 1px solid #E5E7EB; border-radius: 12px; padding: 16px; display: flex; flex-direction: column; gap: 14px; max-width: 680px; }
  .flows-field { display: flex; flex-direction: column; gap: 5px; font-size: .86rem; font-weight: 700; color: #374151; }
  .flows-field small { font-weight: 400; color: #4B5563; }
  .flows-input, .flows-select, .flows-textarea { width: 100%; min-height: 44px; padding: 9px 10px; border: 1px solid #D1D5DB; border-radius: 8px; background: #fff; color: #0F172A; font: inherit; font-size: .95rem; font-weight: 400; }
  .flows-textarea { min-height: 120px; resize: vertical; line-height: 1.45; }
  .flows-error { color: #B91C1C; font-size: .82rem; font-weight: 600; }
  .flows-form-actions { display: flex; gap: 8px; flex-wrap: wrap; }

  /* Editor */
  .flows-editor-header { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding-bottom: 10px; border-bottom: 1px solid #E5E7EB; }
  .flows-back { display: inline-flex; align-items: center; min-height: 44px; color: #0F172A; font-weight: 600; text-decoration: none; }
  .flows-back:hover { text-decoration: underline; }
  .flows-name-input { min-height: 40px; padding: 6px 8px; border: 1px solid transparent; border-radius: 8px; background: transparent; color: #0F172A; font: inherit; font-size: 1.05rem; font-weight: 700; flex: 1 1 220px; min-width: 140px; }
  .flows-name-input:hover, .flows-name-input:focus { border-color: #D1D5DB; background: #fff; }
  .flows-tabs { display: flex; gap: 2px; }
  .flows-tab { display: inline-flex; align-items: center; min-height: 44px; padding: 8px 10px; border-bottom: 3px solid transparent; color: #4B5563; font-size: .9rem; font-weight: 600; text-decoration: none; }
  .flows-tab[aria-current="page"] { color: #0F172A; border-bottom-color: #F5A524; }
  .flows-save-state { color: #4B5563; font-size: .82rem; margin-left: auto; }
  .flows-save-wrap { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .flows-save-wrap form { display: flex; margin: 0; }
  .flows-save-reasons { margin: 0; padding-left: 18px; color: #B91C1C; font-size: .78rem; }
  .flows-save-reasons:empty { display: none; }
  .flows-strip { display: flex; align-items: center; gap: 8px 14px; flex-wrap: wrap; padding: 10px 0; color: #374151; font-size: .86rem; border-bottom: 1px solid #E5E7EB; }
  .flows-runner-field { display: flex; align-items: center; gap: 8px; margin-left: auto; font-size: .86rem; font-weight: 600; color: #374151; }
  .flows-runner-field select { min-height: 36px; padding: 4px 8px; border: 1px solid #D1D5DB; border-radius: 8px; background: #fff; font: inherit; font-size: .86rem; }
  .flows-editor { display: grid; grid-template-columns: 280px minmax(0, 1fr) 360px; gap: 0; border: 1px solid #E5E7EB; border-radius: 12px; overflow: hidden; background: #fff; margin-top: 12px; min-height: 560px; }
  .flows-editor:has(.flows-inspector[hidden]) { grid-template-columns: 280px minmax(0, 1fr); }
  .flows-palette { border-right: 1px solid #E5E7EB; padding: 12px; background: #fff; min-width: 0; }
  .flows-palette-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
  .flows-palette-head h2 { margin: 0; font-size: .95rem; }
  .flows-palette-note { color: #4B5563; font-size: .78rem; margin: 6px 0 10px; }
  .flows-palette-group { margin: 12px 0 4px; font-size: .72rem; font-weight: 700; letter-spacing: .05em; text-transform: uppercase; color: #4B5563; }
  .flows-palette-list { display: flex; flex-direction: column; gap: 4px; }
  .flows-palette-row { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 56px; padding: 7px 8px; border: 1px solid transparent; border-radius: 8px; background: #fff; color: #0F172A; text-align: left; font: inherit; cursor: grab; }
  .flows-palette-row:hover { background: #F8FAFC; border-color: #E5E7EB; }
  .flows-palette-row:active { cursor: grabbing; }
  .flows-avatar { flex: 0 0 32px; width: 32px; height: 32px; border-radius: 999px; background: #E2E8F0; color: #0F172A; display: inline-flex; align-items: center; justify-content: center; font-size: .72rem; font-weight: 700; }
  .flows-palette-main { min-width: 0; flex: 1; }
  .flows-palette-name { display: block; font-size: .88rem; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .flows-palette-meta { display: block; color: #4B5563; font-size: .76rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .flows-conn { display: inline-flex; align-items: center; gap: 4px; font-size: .72rem; color: #4B5563; white-space: nowrap; }
  .flows-dot { width: 8px; height: 8px; border-radius: 999px; border: 1px solid #94A3B8; background: transparent; display: inline-block; flex: 0 0 8px; }
  .flows-dot.connected { background: #16A34A; border-color: #16A34A; }
  .flows-dot.unknown { border-color: #94A3B8; }
  .flows-palette-empty { color: #4B5563; font-size: .84rem; line-height: 1.45; }
  .flows-palette-empty strong { display: block; color: #0F172A; margin-bottom: 4px; }
  .flows-palette-empty a { color: #0F172A; font-weight: 600; }
  .flows-palette-skeleton { display: flex; flex-direction: column; gap: 8px; }
  .flows-skeleton-row { display: flex; align-items: center; gap: 8px; min-height: 56px; padding: 7px 8px; border: 1px solid #E5E7EB; border-radius: 8px; }
  .flows-skeleton-row span { display: block; height: 12px; border-radius: 6px; background: #E5E7EB; }
  .flows-skeleton-row span:first-child { width: 32px; height: 32px; border-radius: 999px; flex: 0 0 32px; }
  .flows-skeleton-row span:last-child { width: 60%; }
  .flows-canvas-wrap { position: relative; min-width: 0; background: #F8FAFC; overflow: auto; }
  .flows-view-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; background: #fff; border-bottom: 1px solid #E5E7EB; }
  .flows-view-actions { display: flex; align-items: center; gap: 6px; }
  .flows-list-view { background: #fff; padding: 12px; overflow: auto; }
  .flows-list-view[hidden] { display: none; }
  .flows-list-table { width: 100%; border-collapse: collapse; font-size: .84rem; }
  .flows-list-table th { text-align: left; font-size: .72rem; letter-spacing: .04em; text-transform: uppercase; color: #4B5563; padding: 6px 8px; border-bottom: 1px solid #E5E7EB; }
  .flows-list-table td { padding: 6px 8px; border-bottom: 1px solid #F1F5F9; vertical-align: top; }
  .flows-list-table .flows-input, .flows-list-table .flows-select, .flows-list-table .flows-textarea { min-height: 36px; padding: 5px 7px; font-size: .84rem; }
  .flows-list-table .flows-textarea { min-height: 64px; }
  .flows-list-table .flows-start-pill { position: static; margin-left: 6px; }
  .flows-list-user { color: #0F766E; font-weight: 600; }
  .flows-canvas { position: relative; min-width: 100%; min-height: 560px; background-image: radial-gradient(#CBD5E1 1px, transparent 1px); background-size: 16px 16px; }
  .flows-canvas:focus { outline: none; }
  .flows-canvas:focus-visible { outline: 2px solid #0F172A; outline-offset: -2px; }
  .flows-canvas-hint { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); width: 320px; max-width: calc(100% - 32px); padding: 20px; border: 1px dashed #94A3B8; border-radius: 12px; background: rgba(255,255,255,.92); text-align: center; color: #4B5563; }
  .flows-canvas-hint strong { display: block; color: #0F172A; font-size: 1rem; margin-bottom: 4px; }
  .flows-canvas-hint .flows-btn { margin-top: 10px; }
  .flows-canvas-hint[hidden] { display: none; }
  .flows-canvas-note { position: absolute; left: 12px; bottom: 12px; max-width: 360px; padding: 8px 10px; border-radius: 8px; background: #fff; border: 1px solid #E5E7EB; color: #4B5563; font-size: .78rem; box-shadow: 0 1px 2px rgba(0,0,0,.06); }
  .flows-canvas-note[hidden] { display: none; }
  .flows-connect-error { position: absolute; left: 12px; top: 12px; z-index: 7; padding: 7px 10px; border-radius: 8px; background: #FEE2E2; color: #991B1B; border: 1px solid #FECACA; font-size: .82rem; font-weight: 600; pointer-events: none; }
  .flows-connect-error[hidden] { display: none; }
  .flows-edges { position: absolute; left: 0; top: 0; max-width: none; height: auto; pointer-events: none; overflow: visible; }
  .flows-edge { fill: none; stroke: #64748B; stroke-width: 2; pointer-events: stroke; cursor: pointer; }
  .flows-edge:hover, .flows-edge.selected { stroke: #0F172A; stroke-width: 3; }
  .flows-edge.selected { filter: drop-shadow(0 0 4px #F5A524); }
  .flows-edge-hit { fill: none; stroke: transparent; stroke-width: 18; pointer-events: stroke; cursor: pointer; }
  .flows-edge-ghost { fill: none; stroke: #0F172A; stroke-width: 2; stroke-dasharray: 6 4; pointer-events: none; }
  .flows-edge-chip { position: absolute; transform: translate(-50%, -50%); z-index: 6; display: inline-flex; align-items: center; height: 32px; padding: 0 4px 0 12px; background: #fff; border: 1px solid #CBD5E1; border-radius: 999px; box-shadow: 0 1px 2px rgba(0,0,0,.06); font-size: 12px; font-weight: 600; color: #0F172A; white-space: nowrap; }
  .flows-edge-chip-label { max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .flows-edge-chip button { height: 32px; padding: 0 10px; border: 0; background: transparent; color: #B91C1C; font: inherit; font-size: 12px; font-weight: 700; border-radius: 999px; cursor: pointer; }
  .flows-edge-chip button:hover { background: #FEE2E2; }
  .flows-edge-chip button:focus-visible { outline: 2px solid #0F172A; outline-offset: 2px; }
  .flows-step-card { position: absolute; width: 264px; min-height: 112px; padding: 12px; border: 1px solid #E5E7EB; border-radius: 12px; background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,.06); color: #0F172A; text-align: left; font: inherit; cursor: pointer; z-index: 2; touch-action: none; user-select: none; }
  .flows-step-card.selected { border: 2px solid #0F172A; box-shadow: 0 0 0 4px rgba(245,165,36,.55), 0 1px 2px rgba(0,0,0,.06); }
  .flows-step-card.disconnected { border-left: 4px solid #F5A524; }
  .flows-step-card.start { border-color: #F5A524; box-shadow: 0 0 0 3px rgba(245,165,36,.4), 0 1px 2px rgba(0,0,0,.06); }
  .flows-step-card.user { border: 2px solid #14B8A6; }
  .flows-start-pill { position: absolute; top: -11px; left: 12px; display: inline-flex; align-items: center; height: 20px; padding: 0 8px; border-radius: 999px; background: #F5A524; color: #0F172A; font-size: .66rem; font-weight: 800; letter-spacing: .06em; }
  .flows-start-marker { position: absolute; left: -16px; top: 44px; color: #B45309; font-size: 1rem; font-weight: 800; }
  .flows-user-icon { background: #CCFBF1; color: #0F766E; }
  .flows-user-badge { display: inline-flex; align-items: center; gap: 4px; font-size: .7rem; font-weight: 700; border-radius: 999px; padding: 1px 7px; background: #CCFBF1; color: #0F766E; border: 1px solid #99F6E4; }
  .flows-public-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; padding: 8px 0 14px; border-bottom: 1px solid #E5E7EB; }
  .flows-public-head h1 { margin: 6px 0 4px; }
  .flows-public-meta { color: #4B5563; font-size: .86rem; margin: 0; }
  .flows-public-canvas-wrap { position: relative; overflow: auto; border: 1px solid #E5E7EB; border-radius: 12px; background: #F8FAFC; margin-top: 14px; }
  .flows-public-canvas { position: relative; min-height: 420px; background-image: radial-gradient(#CBD5E1 1px, transparent 1px); background-size: 16px 16px; }
  .flows-public-edges { position: absolute; left: 0; top: 0; max-width: none; height: auto; pointer-events: none; overflow: visible; }
  .flows-public-edges path { fill: none; stroke: #64748B; stroke-width: 2; }
  .flows-public-steps { margin: 18px 0 0; padding-left: 20px; }
  .flows-public-steps li { margin-bottom: 10px; }
  .flows-public-steps .flows-step-prompt { display: block; }
  .flows-step-card.move-mode { outline: 2px dashed #0F172A; outline-offset: 3px; }
  .flows-step-card.dragging { cursor: grabbing; box-shadow: 0 8px 20px rgba(15,23,42,.16); z-index: 4; user-select: none; }
  .flows-step-card.drop-ok { box-shadow: 0 0 0 2px #F5A524; }
  .flows-step-card.drop-no { opacity: .55; cursor: not-allowed; }
  .flows-step-card.is-start { border-color: #F5A524; box-shadow: 0 0 0 2px #F5A524, 0 0 0 6px rgba(245,165,36,.18), 0 1px 2px rgba(0,0,0,.06); }
  .flows-step-card.is-start.selected { border: 2px solid #0F172A; box-shadow: 0 0 0 2px #F5A524, 0 0 0 6px rgba(245,165,36,.30), 0 1px 2px rgba(0,0,0,.06); }
  .flows-start-pill { position: absolute; left: 12px; top: -11px; z-index: 5; height: 20px; display: inline-flex; align-items: center; padding: 0 8px; border-radius: 999px; background: #F5A524; color: #0F172A; font-size: 10px; font-weight: 800; letter-spacing: .06em; box-shadow: 0 0 0 2px #F8FAFC; }
  .flows-start-entry { position: absolute; left: -12px; top: 50%; width: 0; height: 0; transform: translateY(-50%); border-top: 6px solid transparent; border-bottom: 6px solid transparent; border-left: 8px solid #F5A524; }
  .flows-start-set { position: absolute; top: 8px; right: 8px; width: 32px; height: 32px; border: 0; border-radius: 8px; background: transparent; color: #64748B; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; z-index: 4; }
  .flows-start-set:hover { background: #FEF3C7; color: #0F172A; }
  .flows-start-set:focus-visible { outline: 2px solid #0F172A; outline-offset: 2px; }
  .flows-step-card.has-start-set .flows-step-card-top { padding-right: 26px; }
  .flows-step-card.is-unreachable { outline: 1px dashed #F59E0B; outline-offset: 2px; }
  .flows-unreachable-pill { position: absolute; left: 12px; top: -11px; z-index: 5; height: 20px; display: inline-flex; align-items: center; padding: 0 8px; border-radius: 999px; background: #FEF3C7; color: #92400E; border: 1px solid #FDE68A; font-size: 10px; font-weight: 800; box-shadow: 0 0 0 2px #F8FAFC; }
  .flows-step-card.is-user { border: 2px solid #0D9488; background: #F0FDFA; padding: 11px; }
  .flows-step-card.is-user.selected { border-color: #0F172A; box-shadow: 0 0 0 4px rgba(245,165,36,.55), 0 1px 2px rgba(0,0,0,.06); }
  .flows-avatar.user { background: #CCFBF1; color: #0F766E; }
  .flows-user-badge { display: inline-flex; align-items: center; height: 22px; padding: 0 8px; margin-top: 8px; border-radius: 999px; background: #CCFBF1; color: #115E59; border: 1px solid #99F6E4; font-size: .72rem; font-weight: 700; }
  .flows-user-note { display: block; color: #0F766E; font-size: .76rem; margin-top: 6px; }
  .flows-palette-row.flows-palette-user { background: #F0FDFA; border-color: #CCFBF1; }
  .flows-palette-row.flows-palette-user:disabled { opacity: .55; cursor: not-allowed; }
  .flows-start-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px; border: 1px solid #E5E7EB; border-radius: 8px; margin-bottom: 12px; }
  .flows-start-row-label { font-size: .86rem; font-weight: 700; color: #0F172A; }
  .flows-start-row-help { display: block; color: #4B5563; font-size: .78rem; margin-top: 2px; }
  .flows-visibility-btn.is-public { background: #FFFBEB; border-color: #F5A524; }
  .flows-public-link-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .flows-public-link-input { flex: 1 1 260px; }
  .flows-modal-card .flows-banner.err { margin: 10px 0 0; }
  .flows-step-card-top { display: flex; align-items: center; gap: 8px; }
  .flows-step-card-top .flows-avatar { flex-basis: 28px; width: 28px; height: 28px; }
  .flows-step-title { flex: 1; min-width: 0; font-size: .92rem; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .flows-step-meta { color: #4B5563; font-size: .78rem; margin-top: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .flows-step-meta.warn { color: #92400E; font-weight: 600; }
  .flows-step-prompt { color: #374151; font-size: .82rem; line-height: 1.35; margin-top: 6px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .flows-port { position: absolute; width: 40px; height: 40px; border: 0; padding: 0; margin: 0; background: transparent; cursor: crosshair; display: inline-flex; align-items: center; justify-content: center; z-index: 3; touch-action: none; }
  .flows-port::after { content: ""; width: 12px; height: 12px; border-radius: 999px; border: 2px solid #64748B; background: #fff; box-sizing: border-box; }
  .flows-port-out::after { background: #64748B; }
  .flows-port-in { left: -20px; top: 36px; }
  .flows-port-out { right: -20px; top: 36px; }
  .flows-port:hover::after, .flows-port.valid::after { width: 16px; height: 16px; border-color: #0F172A; background: #F5A524; }
  .flows-port.invalid::after { border-color: #B91C1C; background: #fff; }
  .flows-port-count { position: absolute; left: 50%; top: -22px; transform: translateX(-50%); height: 18px; padding: 1px 6px; border-radius: 999px; background: #0F172A; color: #fff; font-size: 10px; font-weight: 800; line-height: 16px; pointer-events: none; }
  .flows-port-count[hidden] { display: none; }
  .flows-inspector { border-left: 1px solid #E5E7EB; background: #fff; padding: 12px 14px; min-width: 0; overflow: auto; }
  .flows-inspector[hidden] { display: none; }
  .flows-inspector-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
  .flows-inspector-head h2 { margin: 0; font-size: .78rem; letter-spacing: .06em; text-transform: uppercase; color: #4B5563; }
  .flows-icon-btn { width: 44px; height: 44px; border: 0; border-radius: 8px; background: transparent; color: #0F172A; font-size: 1.2rem; cursor: pointer; }
  .flows-icon-btn:hover { background: #F1F5F9; }
  .flows-inspector .flows-field { margin-bottom: 12px; }
  .flows-inspector .flows-field small { display: block; margin-top: 3px; line-height: 1.4; }
  .flows-inspector-agent { display: flex; align-items: center; gap: 8px; padding: 8px; border: 1px solid #E5E7EB; border-radius: 8px; margin-bottom: 12px; }
  .flows-inspector-agent .flows-palette-main { flex: 1; }
  .flows-inspector-danger { margin-top: 14px; }
  .flows-layout-error { position: absolute; left: 12px; bottom: 12px; z-index: 7; display: flex; align-items: center; gap: 8px; padding: 7px 10px; border-radius: 8px; background: #FEE2E2; color: #991B1B; border: 1px solid #FECACA; font-size: .82rem; font-weight: 600; }
  .flows-layout-error[hidden] { display: none; }
  .flows-connections { margin: 12px 0; }
  .flows-connections:focus { outline: none; }
  .flows-connections:focus-visible { outline: 2px solid #0F172A; outline-offset: 2px; }
  .flows-connections h3 { margin: 0 0 4px; font-size: .72rem; letter-spacing: .06em; text-transform: uppercase; color: #4B5563; }
  .flows-conn-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin-top: 10px; }
  .flows-conn-head h4 { margin: 0; font-size: .84rem; font-weight: 700; color: #0F172A; }
  .flows-conn-help { color: #4B5563; font-size: .76rem; margin: 2px 0 6px; line-height: 1.35; }
  .flows-conn-list { list-style: none; margin: 0 0 6px; padding: 0; display: flex; flex-direction: column; gap: 2px; }
  .flows-conn-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 32px; font-size: .84rem; color: #0F172A; }
  .flows-conn-row span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .flows-conn-remove { width: 32px; height: 32px; flex: 0 0 32px; border: 0; border-radius: 8px; background: transparent; color: #4B5563; font-size: 1rem; cursor: pointer; }
  .flows-conn-remove:hover { background: #FEE2E2; color: #B91C1C; }
  .flows-conn-remove:focus-visible { outline: 2px solid #0F172A; outline-offset: 2px; }
  .flows-conn-add { min-height: 36px; font-size: .84rem; }
  .flows-list-conn { border: 0; background: transparent; padding: 0; font: inherit; color: #0F172A; text-align: left; text-decoration: underline; cursor: pointer; }
  .flows-list-conn:focus-visible { outline: 2px solid #0F172A; outline-offset: 2px; }
  @media (prefers-reduced-motion: reduce) { .flows-step-card, .flows-edge-chip { transition: none; } }
  .flows-live { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0, 0, 0, 0); }
  .flows-run-bar { display: flex; align-items: center; gap: 8px 12px; flex-wrap: wrap; padding: 10px 0; border-bottom: 1px solid #E5E7EB; }
  .flows-run-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-left: auto; }
  .flows-request-state { color: #92400E; font-size: .86rem; font-weight: 600; }
  .flows-ask-reason { color: #4B5563; font-size: .8rem; }
  .flows-ask-reason:empty { display: none; }
  .flows-schedule { border: 1px solid #E5E7EB; border-radius: 12px; background: #fff; padding: 14px 16px; margin-top: 12px; }
  .flows-schedule h2 { margin: 0 0 4px; font-size: 1rem; }
  .flows-schedule h3 { margin: 0 0 4px; font-size: .9rem; }
  .flows-sched-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 14px; margin-top: 10px; }
  .flows-sched-block { border: 1px solid #E5E7EB; border-radius: 10px; padding: 12px; min-width: 0; }
  .flows-sched-block[hidden] { display: none; }
  .flows-sched-row { display: flex; gap: 10px; flex-wrap: wrap; }
  .flows-sched-row .flows-field { flex: 1 1 130px; }
  .flows-sched-row[hidden] { display: none; }
  .flows-sched-check { display: inline-flex; align-items: center; gap: 8px; min-height: 44px; font-size: .88rem; font-weight: 600; color: #374151; }
  .flows-sched-check input { width: 20px; height: 20px; }
  .flows-sched-dl { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px 14px; margin: 8px 0 0; font-size: .84rem; }
  .flows-sched-dl dt { color: #4B5563; font-size: .72rem; text-transform: uppercase; letter-spacing: .04em; }
  .flows-sched-dl dd { margin: 2px 0 0; color: #0F172A; overflow-wrap: anywhere; }
  .flows-sched-empty { color: #4B5563; font-size: .86rem; line-height: 1.45; margin: 8px 0 0; }
  .flows-muted { color: #4B5563; font-size: .78rem; margin: 0; }
  .flows-modal { position: fixed; inset: 0; background: rgba(15,23,42,.45); display: flex; align-items: center; justify-content: center; padding: 16px; z-index: 100; }
  .flows-modal[hidden] { display: none; }
  .flows-modal-card { background: #fff; border-radius: 12px; padding: 18px; max-width: 480px; width: 100%; box-shadow: 0 10px 28px rgba(15,23,42,.16); }
  .flows-modal-card h2 { margin: 0 0 8px; font-size: 1.05rem; }
  .flows-modal-card p { margin: 0 0 10px; color: #374151; font-size: .9rem; line-height: 1.45; }
  .flows-modal-actions { display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap; margin-top: 12px; }
  .flows-mobile-note { display: none; }
  .flows-mobile-list { display: none; }
  @media (max-width: 1279px) {
    .flows-editor { grid-template-columns: 280px minmax(0, 1fr); }
    .flows-inspector { position: fixed; right: 0; top: 0; bottom: 0; width: 360px; max-width: 100vw; z-index: 50; box-shadow: 0 10px 28px rgba(15,23,42,.16); }
  }
  @media (max-width: 767px) {
    .flows-editor { display: none; }
    .flows-mobile-note { display: block; background: #FEF3C7; color: #92400E; border: 1px solid #FDE68A; border-radius: 10px; padding: 10px 12px; font-size: .88rem; margin: 12px 0; }
    .flows-mobile-list { display: block; }
    .flows-mobile-step { background: #fff; border: 1px solid #E5E7EB; border-radius: 10px; padding: 10px 12px; margin-bottom: 8px; }
    .flows-mobile-step.is-start { border-color: #F5A524; box-shadow: 0 0 0 2px #F5A524; }
    .flows-mobile-step.is-start .flows-start-pill { position: static; display: inline-flex; margin-right: 6px; box-shadow: none; vertical-align: middle; }
    .flows-mobile-step.is-user { border: 2px solid #0D9488; background: #F0FDFA; }
    .flows-mobile-step .flows-user-badge { margin-top: 6px; }
    .flows-mobile-step strong { display: block; }
    .flows-mobile-step .meta { color: #4B5563; font-size: .82rem; margin-top: 3px; }
    .flows-row { padding: 12px; }
    .flows-head .flows-btn { width: 100%; }
  }

  /* M3: run history, run detail, live view */
  .flows-badge.agent-missing { background: #FEF3C7; color: #92400E; border: 1px solid #FDE68A; }
  .flows-badge.run-running { background: #DBEAFE; color: #1E40AF; }
  .flows-badge.run-done { background: #DCFCE7; color: #166534; }
  .flows-badge.run-failed { background: #FEE2E2; color: #991B1B; }
  .flows-badge.run-cancelled, .flows-badge.run-skipped { background: #E5E7EB; color: #374151; }
  .flows-runs-table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #E5E7EB; border-radius: 12px; overflow: hidden; font-size: .88rem; }
  .flows-runs-table th { text-align: left; font-size: .74rem; text-transform: uppercase; letter-spacing: .04em; color: #4B5563; padding: 10px 12px; border-bottom: 1px solid #E5E7EB; background: #F8FAFC; }
  .flows-runs-table td { padding: 11px 12px; border-bottom: 1px solid #F1F5F9; vertical-align: top; }
  .flows-runs-table tr:last-child td { border-bottom: 0; }
  .flows-runs-table a { color: #0F172A; font-weight: 600; }
  .flows-runs-failure { color: #991B1B; font-size: .82rem; margin-top: 3px; }
  .flows-runs-more { margin-top: 12px; }
  .flows-run-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; padding: 12px 0; border-bottom: 1px solid #E5E7EB; font-size: .88rem; color: #374151; }
  .flows-run-head strong { color: #0F172A; }
  .flows-run-canvas-wrap { overflow: auto; border: 1px solid #E5E7EB; border-radius: 12px; background: #F8FAFC; margin-top: 12px; }
  .flows-run-canvas { position: relative; min-width: 100%; min-height: 420px; height: 100%; background-image: radial-gradient(#CBD5E1 1px, transparent 1px); background-size: 16px 16px; }
  .flows-run-card { position: absolute; width: 264px; min-height: 112px; padding: 12px; border: 1px solid #E5E7EB; border-left: 4px solid #94A3B8; border-radius: 12px; background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,.06); color: #0F172A; text-align: left; font: inherit; cursor: pointer; z-index: 2; }
  .flows-run-card.done { border-left-color: #16A34A; }
  .flows-run-card.failed { border-left-color: #DC2626; }
  .flows-run-card.running { border-left-color: #2563EB; }
  .flows-run-card.waiting { border-left-color: #D97706; }
  .flows-run-card.skipped, .flows-run-card.pending { border-left-color: #94A3B8; }
  .flows-run-card.selected { border-top-color: #0F172A; border-right-color: #0F172A; border-bottom-color: #0F172A; box-shadow: 0 0 0 4px rgba(245,165,36,.55), 0 1px 2px rgba(0,0,0,.06); }
  .flows-run-card-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .flows-run-card-name { font-size: .92rem; font-weight: 700; }
  .flows-run-card-meta { color: #4B5563; font-size: .78rem; margin-top: 4px; }
  .flows-run-card-out { color: #374151; font-size: .82rem; line-height: 1.35; margin-top: 6px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .flows-run-edges { position: absolute; left: 0; top: 0; max-width: none; height: auto; pointer-events: none; overflow: visible; }
  .flows-run-edge { fill: none; stroke: #64748B; stroke-width: 2; stroke-dasharray: 6 5; }
  .flows-run-edge.passed { stroke: #0F172A; stroke-dasharray: none; }
  .flows-run-edge-chip { position: absolute; transform: translate(-50%, -50%); z-index: 4; padding: 3px 7px; border-radius: 999px; border: 1px solid #E5E7EB; background: #fff; color: #374151; font-size: .72rem; font-weight: 600; white-space: nowrap; box-shadow: 0 1px 2px rgba(0,0,0,.06); }
  .flows-run-edge-chip.passed { border-color: #CBD5E1; color: #0F172A; }
  .flows-run-timeline { margin-top: 12px; }
  .flows-run-timeline-row { background: #fff; border: 1px solid #E5E7EB; border-left: 4px solid #94A3B8; border-radius: 10px; padding: 12px 14px; margin-bottom: 8px; }
  .flows-run-timeline-row.done { border-left-color: #16A34A; }
  .flows-run-timeline-row.failed { border-left-color: #DC2626; }
  .flows-run-timeline-row.running { border-left-color: #2563EB; }
  .flows-run-timeline-row.waiting { border-left-color: #D97706; }
  .flows-run-timeline-row strong { display: block; }
  .flows-run-timeline-row .meta { color: #4B5563; font-size: .82rem; margin-top: 3px; }
  .flows-run-panel { border: 1px solid #E5E7EB; border-radius: 12px; background: #fff; padding: 14px 16px; margin-top: 12px; }
  .flows-run-panel[hidden] { display: none; }
  .flows-run-panel h2 { margin: 0 0 4px; font-size: 1rem; }
  .flows-run-panel .meta { color: #4B5563; font-size: .84rem; margin: 4px 0 10px; }
  .flows-run-panel h3 { margin: 14px 0 4px; font-size: .78rem; text-transform: uppercase; letter-spacing: .04em; color: #4B5563; }
  .flows-run-panel pre { margin: 0; padding: 10px; border-radius: 8px; background: #F8FAFC; border: 1px solid #E5E7EB; white-space: pre-wrap; word-break: break-word; max-height: 320px; overflow: auto; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .8rem; }
  .flows-run-panel details pre { max-height: 180px; margin-top: 6px; }
  .flows-run-panel-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 6px; }
  .flows-run-char-count { color: #4B5563; font-size: .78rem; }
  .flows-run-empty-panel { color: #4B5563; font-size: .88rem; }
  @media (max-width: 767px) {
    .flows-runs-table { display: block; overflow-x: auto; }
    .flows-run-head .flows-btn { width: auto; }
    .flows-run-canvas-wrap { display: none; }
    .flows-run-timeline { display: block; }
  }
`;

// Minimal stylesheet for the unauthenticated public flow page: same visual language
// without the editor/run CSS (and without any control labels the page must never show).
export const PUBLIC_FLOWS_CSS = `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #0F172A; background: #fff; }
  a { color: inherit; }
  .flows-main { max-width: 1120px; margin: 0 auto; padding: 24px 16px 48px; }
  .flows-main.wide { max-width: 1480px; }
  .site-header { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; padding: 8px 16px; border-bottom: 1px solid #E5E7EB; }
  .site-brand { display: inline-flex; align-items: center; }
  .site-brand img { height: 32px; width: auto; }
  .site-tabs { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
  .site-tabs a { display: inline-flex; align-items: center; min-height: 44px; padding: 0 10px; color: #374151; text-decoration: none; font-size: .92rem; font-weight: 600; }
  .site-tabs a:hover { color: #0F172A; }
  .site-tabs a[aria-current="page"] { color: #0F172A; }
  .header-actions { margin-left: auto; display: flex; align-items: center; gap: 8px; }
  .flows-public-footer { display: flex; flex-wrap: wrap; gap: 8px 16px; padding: 16px; border-top: 1px solid #E5E7EB; color: #4B5563; font-size: .84rem; max-width: 1120px; margin: 24px auto 0; }
  .flows-public-footer a { color: #4B5563; }
  .flows-public { max-width: 1120px; margin: 0 auto; }
  .flows-public-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 24px; flex-wrap: wrap; padding: 20px 0 16px; }
  .flows-public-headmain { min-width: 0; flex: 1 1 320px; }
  .flows-public-kicker { margin: 0 0 6px; display: flex; align-items: center; gap: 8px; }
  .flows-public-version { color: #4B5563; font-size: .84rem; }
  .flows-public h1 { margin: 0 0 8px; font-size: 1.65rem; line-height: 1.2; overflow-wrap: anywhere; }
  .flows-public-desc { margin: 0 0 8px; color: #374151; font-size: .95rem; line-height: 1.5; max-width: 70ch; }
  .flows-public-meta { margin: 0; color: #4B5563; font-size: .84rem; }
  .flows-public-cta { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; flex: 0 0 auto; }
  .flows-public-cta .flows-btn { min-width: 170px; }
  .flows-public-cta-note { margin: 0; color: #4B5563; font-size: .76rem; text-align: right; max-width: 240px; }
  .flows-badge { display: inline-flex; align-items: center; gap: 4px; font-size: .76rem; font-weight: 700; border-radius: 999px; padding: 2px 9px; background: #FEF3C7; color: #92400E; border: 1px solid #FDE68A; }
  .flows-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 44px; padding: 10px 16px; border: 1px solid #D1D5DB; border-radius: 8px; background: #fff; color: #0F172A; font: inherit; font-size: .95rem; font-weight: 600; text-decoration: none; cursor: pointer; white-space: nowrap; }
  .flows-btn.primary { background: #F5A524; border-color: #F5A524; color: #0F172A; }
  .flows-btn.primary:hover { background: #E0961A; }
  .flows-btn:disabled, .flows-btn[aria-disabled="true"] { opacity: .5; cursor: not-allowed; }
  .flows-btn:focus-visible, .flows-modal a:focus-visible, .flows-modal select:focus-visible, .flows-modal button:focus-visible { outline: 2px solid #0F172A; outline-offset: 2px; }
  .flows-public-canvas-wrap { border: 1px solid #E5E7EB; border-radius: 12px; background: #fff; overflow: hidden; }
  .flows-public-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; border-bottom: 1px solid #E5E7EB; background: #fff; }
  .flows-public-bar-label { font-size: .84rem; font-weight: 600; color: #374151; }
  .flows-public-bar-mode { font-size: .84rem; color: #4B5563; }
  .flows-public-canvas-scroll { overflow-x: auto; background: #F8FAFC; }
  .flows-public-canvas { position: relative; min-width: 100%; background-image: radial-gradient(#CBD5E1 1px, transparent 1px); background-size: 16px 16px; }
  .flows-public-edges { position: absolute; left: 0; top: 0; max-width: none; height: auto; pointer-events: none; overflow: visible; }
  .flows-public-edges path { fill: none; stroke: #64748B; stroke-width: 2; }
  .flows-step-card { position: absolute; width: 264px; min-height: 112px; padding: 12px; border: 1px solid #E5E7EB; border-radius: 12px; background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,.06); color: #0F172A; z-index: 2; }
  .flows-step-card.is-start { border-color: #F5A524; box-shadow: 0 0 0 2px #F5A524, 0 0 0 6px rgba(245,165,36,.18), 0 1px 2px rgba(0,0,0,.06); }
  .flows-step-card.is-user { border: 2px solid #0D9488; background: #F0FDFA; padding: 11px; }
  .flows-step-card-top { display: flex; align-items: center; gap: 8px; }
  .flows-avatar { flex: 0 0 28px; width: 28px; height: 28px; border-radius: 999px; background: #E2E8F0; color: #0F172A; display: inline-flex; align-items: center; justify-content: center; font-size: .72rem; font-weight: 700; }
  .flows-avatar.user { background: #CCFBF1; color: #0F766E; }
  .flows-step-title { flex: 1; min-width: 0; font-size: .92rem; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .flows-step-meta { display: block; color: #4B5563; font-size: .78rem; margin-top: 4px; }
  .flows-step-prompt { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; color: #374151; font-size: .82rem; line-height: 1.35; margin-top: 6px; }
  .flows-start-pill { position: absolute; left: 12px; top: -11px; z-index: 5; height: 20px; display: inline-flex; align-items: center; padding: 0 8px; border-radius: 999px; background: #F5A524; color: #0F172A; font-size: 10px; font-weight: 800; letter-spacing: .06em; box-shadow: 0 0 0 2px #F8FAFC; }
  .flows-start-pill-static { position: static; box-shadow: none; }
  .flows-start-entry { position: absolute; left: -12px; top: 50%; width: 0; height: 0; transform: translateY(-50%); border-top: 6px solid transparent; border-bottom: 6px solid transparent; border-left: 8px solid #F5A524; }
  .flows-user-badge { display: inline-flex; align-items: center; height: 22px; padding: 0 8px; margin-top: 8px; border-radius: 999px; background: #CCFBF1; color: #115E59; border: 1px solid #99F6E4; font-size: .72rem; font-weight: 700; }
  .flows-user-note { display: block; color: #0F766E; font-size: .76rem; margin-top: 6px; }
  .flows-public-empty { margin: 16px 0; padding: 20px; border: 1px dashed #D1D5DB; border-radius: 12px; color: #4B5563; background: #F8FAFC; }
  .flows-public-steps-wrap { margin-top: 20px; border: 1px solid #E5E7EB; border-radius: 12px; background: #fff; padding: 16px; }
  .flows-public-steps-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
  .flows-public-steps-head h2 { margin: 0; font-size: 1.05rem; }
  .flows-public-steps-count { color: #4B5563; font-size: .84rem; }
  .flows-public-steps { list-style: none; margin: 12px 0 0; padding: 0; display: flex; flex-direction: column; gap: 14px; }
  .flows-public-steps li { border-top: 1px solid #F1F5F9; padding-top: 12px; }
  .flows-public-steps li:first-child { border-top: 0; padding-top: 0; }
  .flows-public-step-head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
  .flows-public-step-num { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; border-radius: 999px; background: #E2E8F0; color: #0F172A; font-size: .72rem; font-weight: 700; }
  .flows-public-step-name { font-size: .95rem; }
  .flows-public-step-agent { color: #4B5563; font-size: .82rem; }
  .flows-public-step-head .flows-user-badge { margin-top: 0; }
  .flows-public-step-prompt { margin: 6px 0 4px; color: #374151; font-size: .88rem; line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; }
  .flows-public-step-meta { margin: 0; color: #4B5563; font-size: .8rem; }
  .flows-modal { position: fixed; inset: 0; z-index: 100; display: flex; align-items: center; justify-content: center; padding: 16px; background: rgba(15,23,42,.45); }
  .flows-modal[hidden] { display: none; }
  .flows-modal-card { width: 100%; max-width: 480px; background: #fff; border-radius: 12px; padding: 20px; box-shadow: 0 12px 32px rgba(15,23,42,.25); }
  .flows-modal-card h2 { margin: 0 0 8px; font-size: 1.1rem; }
  .flows-modal-card p { margin: 0 0 12px; color: #374151; font-size: .9rem; line-height: 1.45; }
  .flows-modal label.flows-field { display: flex; flex-direction: column; gap: 5px; font-size: .86rem; font-weight: 700; color: #374151; margin-bottom: 12px; }
  .flows-modal label.flows-field small { font-weight: 400; color: #4B5563; }
  .flows-modal .flows-select { width: 100%; min-height: 44px; padding: 9px 10px; border: 1px solid #D1D5DB; border-radius: 8px; background: #fff; color: #0F172A; font: inherit; font-size: .95rem; font-weight: 400; }
  .flows-modal-actions { display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap; margin-top: 12px; }
  .flows-banner { padding: 10px 12px; border-radius: 10px; margin: 10px 0; font-size: .9rem; font-weight: 600; }
  .flows-banner.err { background: #FEE2E2; color: #991B1B; border: 1px solid #FECACA; }
  .flows-banner.ok { background: #DCFCE7; color: #166534; border: 1px solid #BBF7D0; }
  .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; border: 0; }
  @media (max-width: 767px) {
    .flows-public-head { flex-direction: column; gap: 14px; }
    .flows-public-headmain { flex: 0 0 auto; }
    .flows-public-cta { flex: 0 0 auto; align-items: stretch; width: 100%; }
    .flows-public-cta .flows-btn { width: 100%; }
    .flows-public-cta-note { text-align: left; max-width: none; }
    .flows-public-canvas-wrap { display: none; }
    .site-brand img { height: 28px; }
  }
`;

const PERSON_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"></circle><path d="M4 21c0-4 3.6-7 8-7s8 3 8 7"></path></svg>';
const FLAG_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 21V4"></path><path d="M5 4h11l-2 4 2 4H5"></path></svg>';
const LOCK_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2"></rect><path d="M8 11V7a4 4 0 0 1 8 0v4"></path></svg>';
const GLOBE_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M3 12h18"></path><path d="M12 3c2.5 2.6 4 5.7 4 9s-1.5 6.4-4 9c-2.5-2.6-4-5.7-4-9s1.5-6.4 4-9z"></path></svg>';

function agentInitials(name) {
  const parts = String(name || '').trim().split(/[\s_-]+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

export function agentDisplayName(agent) {
  if (!agent) return 'Unassigned';
  return agent.display_name || agent.name || agent.agent_handle || agent.handle || 'Unassigned';
}

export function agentHandle(agent) {
  if (!agent) return '';
  return agent.agent_handle || agent.handle || agent.id || '';
}

export function connectionState(agent) {
  if (!agent) return 'unknown';
  if (agent.connected === true || agent.connection === 'connected') return 'connected';
  if (agent.connected === false || agent.connection === 'not_connected' || agent.connection === 'disconnected') return 'not_connected';
  return 'unknown';
}

export function connectionLabel(agent) {
  const state = connectionState(agent);
  if (state === 'connected') return 'Connected';
  if (state === 'not_connected') return 'Not connected';
  return 'Connection unknown';
}

function connectionDotHtml(agent) {
  const state = connectionState(agent);
  const cls = state === 'connected' ? 'connected' : state === 'not_connected' ? 'not-connected' : 'unknown';
  return `<span class="flows-conn"><span class="flows-dot ${cls}" aria-hidden="true"></span>${esc(connectionLabel(agent))}</span>`;
}

export function normalizeDefinition(flow) {
  let def = flow?.definition_json ?? flow?.definition ?? {};
  if (typeof def === 'string') {
    try { def = JSON.parse(def); } catch { def = {}; }
  }
  const steps = Array.isArray(def.steps) ? def.steps.map((s) => {
    if (s && s.kind === 'user') {
      // User step shape is { id, kind: "user", name } (showcase spec §2): no agent fields.
      return { id: String(s.id || ''), kind: 'user', name: String(s.name || '') };
    }
    return {
      id: String(s.id || ''),
      kind: 'agent',
      name: String(s.name || ''),
      agent_handle: String(s.agent_handle || ''),
      prompt: String(s.prompt || ''),
      timeout_hours: s.timeout_hours === undefined || s.timeout_hours === null ? 24 : Number(s.timeout_hours),
    };
  }) : [];
  const edges = Array.isArray(def.edges) ? def.edges.map((e) => ({
    from_step_id: String(e.from_step_id || ''),
    to_step_id: String(e.to_step_id || ''),
  })) : [];
  const start = def.start_step_id === undefined || def.start_step_id === null || def.start_step_id === ''
    ? null
    : String(def.start_step_id);
  return { steps, edges, start_step_id: start };
}

export function isUserStep(step) {
  return step?.kind === 'user';
}

// Reachable step ids from start (edges only). Used for the editor's Not reachable state.
export function reachableFrom(def) {
  const start = def?.start_step_id;
  const reach = new Set();
  if (!start) return reach;
  const ids = new Set((def.steps || []).map((s) => s.id));
  if (!ids.has(start)) return reach;
  const out = new Map((def.steps || []).map((s) => [s.id, []]));
  for (const e of def.edges || []) if (out.has(e.from_step_id)) out.get(e.from_step_id).push(e.to_step_id);
  const queue = [start];
  reach.add(start);
  while (queue.length) {
    const id = queue.shift();
    for (const next of out.get(id) || []) {
      if (!reach.has(next)) { reach.add(next); queue.push(next); }
    }
  }
  return reach;
}

export function stepLabel(step) {
  return step?.name || step?.agent_handle || step?.id || 'Untitled step';
}

// Saved canvas layout: top-level `layout` on the flow detail, { "<step_id>": { x, y } }.
// Read defensively: the API prunes bad entries, but a stale/absent layout falls back to
// the depth layout for any step without an entry (Mira's note §1).
export function normalizeLayout(layout) {
  let src = layout;
  if (typeof src === 'string') { try { src = JSON.parse(src); } catch { src = null; } }
  if (!src || typeof src !== 'object' || Array.isArray(src)) return {};
  const out = {};
  for (const [id, pos] of Object.entries(src)) {
    if (!pos || typeof pos !== 'object' || Array.isArray(pos)) continue;
    const x = Number(pos.x);
    const y = Number(pos.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    out[id] = { x: Math.round(x), y: Math.round(y) };
  }
  return out;
}

// Depth layout used when a step has no saved position (the pre-layout behaviour).
export function depthPositions(def) {
  const steps = (def && def.steps) || [];
  const edges = (def && def.edges) || [];
  const col = {};
  function depth(id, guard = 0) {
    if (col[id] !== undefined) return col[id];
    if (guard > steps.length) return 0;
    let max = 0;
    for (const s of steps) {
      for (const ed of edges) {
        if (ed.to_step_id === id && ed.from_step_id === s.id) max = Math.max(max, depth(s.id, guard + 1) + 1);
      }
    }
    col[id] = max;
    return max;
  }
  const rowByCol = {};
  const pos = {};
  for (const step of steps) {
    const c = depth(step.id, 0);
    const r = rowByCol[c] || 0;
    rowByCol[c] = r + 1;
    pos[step.id] = { x: 24 + c * 300, y: 64 + r * 150 };
  }
  return pos;
}

export function validateFlow(flow, { requireGoal = true } = {}) {
  const reasons = [];
  const name = String(flow?.name || '').trim();
  if (!name) reasons.push('Flow name is required.');
  if (requireGoal && !flow?.goal_id) reasons.push('Choose a goal.');
  if (!String(flow?.runner_agent || '').trim()) reasons.push('Choose a runner agent.');
  const { steps, edges, start_step_id } = normalizeDefinition(flow);
  if (steps.length === 0) reasons.push('Add at least one step.');
  const ids = new Set(steps.map((s) => s.id));
  const idCounts = new Map();
  for (const step of steps) {
    const id = String(step.id || '');
    idCounts.set(id, (idCounts.get(id) || 0) + 1);
    if (!id) reasons.push('Every step needs an id.');
    if (isUserStep(step)) continue; // User steps have no agent, prompt or timeout (spec §2).
    if (!step.agent_handle) reasons.push(`${stepLabel(step)} needs an agent.`);
    if (!String(step.prompt || '').trim()) reasons.push(`${stepLabel(step)} needs a prompt.`);
    if (!(Number.isFinite(Number(step.timeout_hours)) && Number(step.timeout_hours) > 0)) {
      reasons.push(`${stepLabel(step)} timeout must be a positive number.`);
    }
  }
  for (const [id, count] of idCounts) {
    if (count > 1) reasons.push(`Step id "${id}" is duplicated.`);
  }
  const seen = new Set();
  const incoming = new Map();
  const outgoing = new Map();
  for (const step of steps) { incoming.set(step.id, []); outgoing.set(step.id, []); }
  for (const edge of edges) {
    const key = `${edge.from_step_id}->${edge.to_step_id}`;
    if (!ids.has(edge.from_step_id) || !ids.has(edge.to_step_id)) {
      reasons.push('A connection points at a step that no longer exists.');
      continue;
    }
    if (seen.has(key)) {
      reasons.push('Duplicate connection.');
      continue;
    }
    seen.add(key);
    if (edge.from_step_id === edge.to_step_id) {
      reasons.push('A step cannot connect to itself.');
      continue;
    }
    incoming.get(edge.to_step_id).push(edge.from_step_id);
    outgoing.get(edge.from_step_id).push(edge.to_step_id);
  }
  // Fan-in is allowed (spec §1, Bob's backend): many inputs into one step are valid.
  // Cycle detection (three-colour DFS).
  const colour = new Map();
  let hasCycle = false;
  const visit = (id) => {
    if (colour.get(id) === 1) { hasCycle = true; return; }
    if (colour.get(id) === 2) return;
    colour.set(id, 1);
    for (const next of outgoing.get(id) || []) visit(next);
    colour.set(id, 2);
  };
  for (const step of steps) visit(step.id);
  if (hasCycle) reasons.push('Connections cannot form a loop.');

  // Start node + User node rules (showcase spec §1/§2, Mira's copy §7).
  if (steps.length > 0 && !hasCycle) {
    for (const step of steps) {
      if (isUserStep(step) && (outgoing.get(step.id) || []).length > 0) {
        reasons.push('User is the end of the flow.');
      }
    }
    // No stored start (legacy / save without the field): the backend defaults to the first
    // root agent step, so validate against that (showcase spec §1).
    let startId = start_step_id;
    if (!startId) {
      const root = steps.find((st) => !isUserStep(st) && (incoming.get(st.id) || []).length === 0);
      if (root) startId = root.id;
    }
    const startStep = startId && ids.has(startId) ? steps.find((s) => s.id === startId) : null;
    if (!startStep) {
      reasons.push('Choose a start step.');
    } else {
      if (isUserStep(startStep)) reasons.push("A User step can't be the start.");
      if ((incoming.get(startStep.id) || []).length > 0) reasons.push("The start step can't have incoming connections.");
      const reach = reachableFrom({ steps, edges, start_step_id: startStep.id });
      for (const step of steps) {
        if (step.id === startStep.id) continue;
        const label = stepLabel(step);
        if (isUserStep(step) && (incoming.get(step.id) || []).length === 0) {
          reasons.push(`"${label}" needs at least one input.`);
          continue;
        }
        if (!reach.has(step.id)) {
          reasons.push(`"${label}" isn't reachable from the start. Connect it or set it as start.`);
        }
      }
    }
  }
  return reasons;
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const IANA_ZONES = (() => {
  try {
    if (typeof Intl.supportedValuesOf === 'function') return Intl.supportedValuesOf('timeZone');
  } catch { /* fall through */ }
  return ['UTC', 'America/Los_Angeles', 'America/New_York', 'Europe/London', 'Europe/Berlin', 'Asia/Tokyo', 'Australia/Sydney'];
})();

export function normalizeDesiredScheduleObj(flow) {
  let desired = flow?.desired_schedule ?? null;
  if (typeof desired === 'string') {
    try { desired = JSON.parse(desired); } catch { desired = null; }
  }
  return desired && typeof desired === 'object' ? desired : null;
}

export function schedulesFor(flow) {
  const schedules = Array.isArray(flow?.schedules) ? flow.schedules
    : Array.isArray(flow?.flow_schedules) ? flow.flow_schedules : [];
  const active = schedules.find((s) => s.status === 'active') || schedules.find((s) => !s.status) || null;
  const paused = schedules.find((s) => s.status === 'paused') || null;
  const revoked = schedules.find((s) => s.status === 'revoked') || null;
  return { schedules, active, paused, revoked, latest: active || paused || revoked || null };
}

export function cadenceMatches(cadence, cadenceText) {
  if (!cadence || !cadenceText) return true;
  return String(cadenceText).toLowerCase().includes(String(cadence).toLowerCase());
}

export function normalizeRequests(flow) {
  let list = Array.isArray(flow?.requests) ? flow.requests : [];
  if (!list.length && flow?.open_request) list = [flow.open_request];
  if (!list.length && flow?.last_request) list = [flow.last_request];
  const out = list.filter(Boolean).map((r) => {
    const rawStatus = String(r.status ?? r.state ?? '').toLowerCase();
    let status = r.status ?? null;
    if (status === null || status === undefined || status === '') {
      if (['open', 'pending', 'requested', 'active'].includes(rawStatus)) status = 'open';
      else if (rawStatus) status = 'done';
      else if (r.task_state && !['done', 'dropped'].includes(r.task_state)) status = 'open';
      else status = 'done';
    }
    if (['open', 'pending', 'requested', 'active'].includes(String(status).toLowerCase())) status = 'open';
    const kind = String(r.kind || r.type || 'run').toLowerCase() === 'stop' ? 'stop' : 'run';
    return {
      ...r,
      kind,
      status,
      requested_at: r.requested_at || r.created_at || r.task_created_at || null,
      task_id: r.task_id || (r.kind ? r.id : null) || null,
      task_title: r.task_title || r.title || null,
      next_check_at: r.next_check_at || null,
    };
  });
  out.sort((a, b) => (Date.parse(b.requested_at || 0) || 0) - (Date.parse(a.requested_at || 0) || 0));
  return out;
}

function requestIsOverdue(request, now) {
  if (!request || request.status !== 'open') return false;
  if (request.overdue === true) return true;
  if (request.next_check_at) {
    const ms = Date.parse(request.next_check_at);
    if (Number.isFinite(ms) && ms + 3600 * 1000 < now) return true;
  }
  return false;
}

export function requestStateText(flow, now = Date.now()) {
  const last = flow?.last_execution || flow?.last_run || null;
  const requests = normalizeRequests(flow);
  const openRun = requests.find((r) => r.kind === 'run' && r.status === 'open');
  const openStop = requests.find((r) => r.kind === 'stop' && r.status === 'open');
  if (openStop) {
    const stopAt = openStop.requested_at;
    if (last && last.state === 'done' && last.finished_at) {
      return `Stop requested at ${fmtShort(stopAt)}; agent reported done at ${fmtShort(last.finished_at)}.`;
    }
    if (last && last.state === 'cancelled' && last.finished_at) {
      return `Stop requested at ${fmtShort(stopAt)}; agent reported cancelled at ${fmtShort(last.finished_at)}.`;
    }
    return `Stop requested at ${fmtShort(stopAt)}; waiting for the agent`;
  }
  if (openRun) {
    return requestIsOverdue(openRun, now)
      ? `Requested ${fmtShort(openRun.requested_at)}, not picked up`
      : `Requested ${fmtShort(openRun.requested_at)}, waiting for the agent`;
  }
  const stop = requests.find((r) => r.kind === 'stop') || null;
  const stopAt = last?.cancel_requested_at || stop?.requested_at || null;
  if (stopAt && last) {
    if (last.state === 'done') return `Stop requested at ${fmtShort(stopAt)}; agent reported done at ${fmtShort(last.finished_at)}.`;
    if (last.state === 'cancelled') return `Stop requested at ${fmtShort(stopAt)}; agent reported cancelled at ${fmtShort(last.finished_at)}.`;
  }
  return '';
}

export function flowStatusSummary(flow, now = Date.now()) {
  const desired = normalizeDesiredScheduleObj(flow);
  const desiredEnabled = desired ? desired.enabled !== false : null;
  const { schedules, active, paused, revoked } = schedulesFor(flow);
  const last = flow?.last_execution || flow?.last_run || null;
  const running = flow?.running_execution || flow?.active_execution
    || (last && last.state === 'running' ? last : null);
  const requests = normalizeRequests(flow);
  const openRequests = requests.filter((r) => r.status === 'open');
  const openRun = openRequests.find((r) => r.kind === 'run') || null;
  const openStop = openRequests.find((r) => r.kind === 'stop') || null;

  let status = 'Manual';
  let statusClass = 'manual';
  if (active && active.status === 'active') {
    if (desiredEnabled === false) { status = 'Pause requested'; statusClass = 'paused'; }
    else { status = 'Active'; statusClass = 'active'; }
  } else if (paused) {
    status = 'Paused';
    statusClass = 'paused';
  } else if (desiredEnabled === true) {
    status = 'Requested';
    statusClass = 'requested';
  }

  const registered = active || paused;
  const regText = registered
    ? `registered by ${registered.agent_handle || flow?.runner_agent || 'agent'}`
    : 'Not registered';
  let line = 'Not registered';
  if (desired && desiredEnabled !== false) {
    const cadence = desired.cadence || 'schedule';
    const time = desired.time || '';
    const tz = desired.timezone || '';
    line = `Requested ${[cadence, time, tz].filter(Boolean).join(' ')} · ${regText}`;
  } else if (desired && desiredEnabled === false) {
    if (active) line = `Pause requested · ${regText}`;
    else if (paused) line = `Paused by agent · ${regText}`;
    else line = 'Manual only';
  } else if (registered) {
    line = registered.cadence_text ? `${registered.cadence_text} · ${regText}` : regText;
  }

  // Derived flags per PRD §5.2/§5.6. Prefer server-reported flags when present.
  let overdue = flow?.overdue === true || flow?.derived?.overdue === true;
  let overdueText = '';
  let stale = flow?.stale === true || flow?.derived?.stale === true;
  let staleText = '';
  const agentMissing = flow?.derived?.agent_missing === true;
  const agentMissingText = 'Runner agent is not in this workspace';
  const lastReceived = last
    ? Date.parse(last.received_at || last.last_reported_at || last.finished_at || last.started_at || '')
    : NaN;
  if (active && active.status === 'active' && active.next_run_at) {
    const nextMs = Date.parse(active.next_run_at);
    if (Number.isFinite(nextMs) && now > nextMs + 3600 * 1000) {
      if (!Number.isFinite(lastReceived) || lastReceived < nextMs) {
        overdue = true;
        overdueText = `No run reported since ${fmtShort(active.next_run_at)}`;
      }
    }
  }
  if (running) {
    const reportedAt = running.last_reported_at || running.received_at || running.started_at || null;
    const reportedMs = Date.parse(reportedAt || '');
    if (Number.isFinite(reportedMs) && now - reportedMs > 2 * 3600 * 1000) {
      stale = true;
      staleText = `No report since ${fmtShort(reportedAt)}`;
    }
  }

  const def = normalizeDefinition(flow);
  const stepCount = Number.isFinite(Number(flow?.step_count)) && Number(flow.step_count) > 0
    ? Number(flow.step_count) : def.steps.length;
  const canAsk = stepCount > 0 && !running && openRequests.length === 0;
  let askReason = '';
  if (stepCount === 0) askReason = 'Add at least one step and save first.';
  else if (running) askReason = 'A run is in progress.';
  else if (openRun) askReason = 'A request is already open. Waiting for the agent.';
  else if (openStop) askReason = 'A stop request is already open. Waiting for the agent.';
  const canStop = Boolean(running) && !openStop;
  const stopReason = openStop ? 'Stop already requested.' : '';

  return {
    desired,
    desiredEnabled,
    schedules,
    active,
    paused,
    revoked,
    lastExecution: last,
    running,
    runningExecutionId: running?.id || null,
    requests,
    openRequests,
    openRunRequest: openRun,
    openStopRequest: openStop,
    status,
    statusClass,
    line,
    regText,
    nextRun: active?.next_run_at || null,
    overdue,
    overdueText,
    stale,
    staleText,
    agentMissing,
    agentMissingText,
    requestText: requestStateText(flow, now),
    canAsk,
    askReason,
    canStop,
    stopReason,
    stepCount,
  };
}

export function scheduleSummary(flow) {
  const s = flowStatusSummary(flow);
  return {
    line: s.line,
    status: s.status,
    statusClass: s.statusClass,
    active: s.active,
    desired: s.desired,
    nextRun: s.nextRun,
    overdue: s.overdue,
    overdueText: s.overdueText,
    stale: s.stale,
    staleText: s.staleText,
    agentMissing: s.agentMissing,
    agentMissingText: s.agentMissingText,
    requestText: s.requestText,
  };
}

export function validateScheduleInput(input) {
  const raw = {
    enabled: input?.enabled === true || input?.enabled === 'true' || input?.enabled === '1' || input?.enabled === 'on',
    cadence: input?.cadence,
    time: input?.time,
    day_of_week: input?.day_of_week === '' || input?.day_of_week === undefined || input?.day_of_week === null
      ? null : Number(input.day_of_week),
    day_of_month: input?.day_of_month === '' || input?.day_of_month === undefined || input?.day_of_month === null
      ? null : Number(input.day_of_month),
    timezone: input?.timezone,
  };
  const { value, errors } = normalizeDesiredSchedule(raw);
  const fieldErrors = {};
  for (const msg of errors || []) {
    let field = 'form';
    if (msg.includes('enabled')) field = 'enabled';
    else if (msg.includes('day_of_week')) field = 'day_of_week';
    else if (msg.includes('day_of_month')) field = 'day_of_month';
    else if (msg.includes('timezone')) field = 'timezone';
    else if (msg.includes('time')) field = 'time';
    else if (msg.includes('cadence')) field = 'cadence';
    fieldErrors[field] = fieldErrors[field] || msg.replace('desired_schedule.', '');
  }
  return { value, errors: fieldErrors, valid: Object.keys(fieldErrors).length === 0 };
}

function fmtShort(iso) {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return String(iso);
  const d = new Date(ms);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${months[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()} ${hh}:${mm} UTC`;
}

export function lastRunSummary(flow) {
  const run = flow?.last_execution || flow?.last_run || null;
  if (!run) return { line: 'Last run: no runs reported yet', state: null };
  const state = run.state || run.status || 'reported';
  const when = run.finished_at || run.started_at || run.received_at || run.updated_at || null;
  const by = run.reported_by ? ` · reported by ${run.reported_by}` : '';
  return { line: `Last run: ${fmtShort(when)} · ${state}${by}`, state };
}

export function renderFlowsListBody({ ctx, flows = [], error = false, loading = false, flash = '', createError = false } = {}) {
  const base = ctx.base || '';
  const createHref = `${base}/flows/new`;
  const flashHtml = createError
    ? '<div class="flows-banner err" role="alert">Could not create the flow. Try again.</div>'
    : (flash ? `<div class="flows-banner ok" role="status">${esc(flash)}</div>` : '');
  const errorHtml = error
    ? `<div class="flows-banner err" role="alert" aria-label="Couldn't load flows">Could not load flows. <a href="${esc(base)}/flows">Retry</a></div>`
    : '';
  let content = '';
  if (loading) {
    content = `<div class="flows-list" aria-busy="true" aria-label="Loading flows">
      <div class="flows-skeleton" role="status"><span></span><span></span><span></span></div>
      <div class="flows-skeleton" aria-hidden="true"><span></span><span></span><span></span></div>
      <div class="flows-skeleton" aria-hidden="true"><span></span><span></span><span></span></div>
    </div>`;
  } else if (!flows.length) {
    content = `${errorHtml}<div class="flows-empty">
      <strong>No flows yet.</strong>
      Build one from your crew: drop an agent, write what it should do, connect the steps.
      <div>Build a flow to have your agents research, write and post on a schedule.</div>
      <a class="flows-btn primary" href="${esc(createHref)}">New flow</a>
    </div>`;
  } else {
    content = `${errorHtml}<div class="flows-list">${flows.map((flow) => {
      const { steps } = normalizeDefinition(flow);
      const stepCount = Number.isFinite(Number(flow.step_count)) ? Number(flow.step_count) : steps.length;
      const chain = steps.map((s) => stepLabel(s)).join(' → ');
      const sched = flowStatusSummary(flow);
      const last = lastRunSummary(flow);
      const runner = flow.runner_agent || 'unassigned';
      const href = `${base}/flows/${encodeURIComponent(flow.id)}`;
      const badges = [
        flow.is_public ? '<span class="flows-badge">Public</span>' : '',
        sched.overdue ? `<span class="flows-badge overdue" data-overdue-badge>Overdue · ${esc(sched.overdueText)}</span>` : '',
        sched.stale ? `<span class="flows-badge stale" data-stale-badge>Stale · ${esc(sched.staleText)}</span>` : '',
        sched.agentMissing ? `<span class="flows-badge agent-missing" data-agent-missing-badge>${esc(sched.agentMissingText)}</span>` : '',
      ].join('');
      return `<a class="flows-row" href="${esc(href)}" data-flow-id="${esc(flow.id)}">
        <div class="flows-row-top">
          <span class="flows-row-name">${esc(flow.name || 'Untitled flow')}</span>
          <span class="flows-row-badges">
            ${badges}
            <span class="flows-row-status ${esc(sched.statusClass)}">${esc(sched.status)}</span>
          </span>
        </div>
        <div class="flows-row-meta">${stepCount} ${stepCount === 1 ? 'step' : 'steps'}${chain ? ` · ${esc(chain)}` : ''} · runner: ${esc(runner)}</div>
        <div class="flows-row-grid">
          <span>${esc(sched.line)}</span>
          <span>${esc(last.line)}</span>
          <span>${sched.nextRun ? `Next run: ${esc(fmtShort(sched.nextRun))} · reported by agent` : 'Next run: —'}</span>
          ${sched.requestText ? `<span class="flows-request-state" data-request-state>${esc(sched.requestText)}</span>` : ''}
        </div>
      </a>`;
    }).join('')}</div>`;
  }
  if (error && loading) content = errorHtml + content;
  return `<div class="flows-head">
    <div>
      <h1>Flows</h1>
      <div class="flows-sub">Workflows your agents run on a schedule.</div>
    </div>
    <a class="flows-btn primary" href="${esc(createHref)}">+ New flow</a>
  </div>
  ${flashHtml}
  ${content}`;
}

export function renderNewFlowBody({ ctx, goals = [], agents = [], values = {}, errors = {}, createError = false } = {}) {
  const base = ctx.base || '';
  const val = (name, fallback = '') => esc(values[name] ?? fallback);
  const err = (name) => errors[name] ? `<span class="flows-error" id="flow-${esc(name)}-error">${esc(errors[name])}</span>` : '';
  const errAttr = (name) => errors[name] ? ` aria-invalid="true" aria-describedby="flow-${esc(name)}-error"` : '';
  const goalOptions = goals.filter((g) => !g.is_misc && g.state === 'active').map((g) => {
    const selected = String(values.goal_id || '') === g.id ? ' selected' : '';
    return `<option value="${esc(g.id)}"${selected}>${esc(g.title || g.id)}</option>`;
  }).join('');
  const agentOptions = ['<option value="">Choose a runner…</option>'].concat(agents.map((a) => {
    const h = agentHandle(a);
    const selected = String(values.runner_agent || '') === h ? ' selected' : '';
    return `<option value="${esc(h)}"${selected}>${esc(agentDisplayName(a))}${h && h !== agentDisplayName(a) ? ` (${esc(h)})` : ''}</option>`;
  })).join('');
  const banner = createError
    ? '<div class="flows-banner err" role="alert">Could not create the flow. Try again.</div>'
    : (errors._form ? `<div class="flows-banner err" role="alert">${esc(errors._form)}</div>` : '');
  return `<div class="flows-head">
    <div>
      <a class="flows-back" href="${esc(base)}/flows">← Flows</a>
      <h1>New flow</h1>
      <div class="flows-sub">Name it, choose a goal and a runner. You'll add steps in the editor.</div>
    </div>
  </div>
  ${banner}
  <form class="flows-form" method="post" action="${esc(base)}/flows/new" novalidate>
    ${ctx.csrf ? `<input type="hidden" name="_csrf" value="${esc(ctx.csrf)}">` : ''}
    <label class="flows-field" for="flow-name">Name
      <input class="flows-input" id="flow-name" name="name" type="text" required maxlength="200" value="${val('name')}"${errAttr('name')} autofocus>
      ${err('name')}
    </label>
    <label class="flows-field" for="flow-goal">Goal
      <select class="flows-select" id="flow-goal" name="goal_id" required${errAttr('goal_id')}>
        <option value="">Choose a goal…</option>
        ${goalOptions}
      </select>
      ${err('goal_id')}
    </label>
    <label class="flows-field" for="flow-runner">Runner agent
      <select class="flows-select" id="flow-runner" name="runner_agent"${errAttr('runner_agent')}>
        ${agentOptions}
      </select>
      <small>Required for a new flow. Changing it does not change the steps.</small>
      ${err('runner_agent')}
    </label>
    <label class="flows-field" for="flow-description">Description <small>(optional)</small>
      <textarea class="flows-textarea" id="flow-description" name="description" rows="3" maxlength="2000">${val('description')}</textarea>
      ${err('description')}
    </label>
    <div class="flows-form-actions">
      <button class="flows-btn primary" type="submit">Create flow</button>
      <a class="flows-btn" href="${esc(base)}/flows">Cancel</a>
    </div>
  </form>`;
}

function agentOptionHtml(agent, selected) {
  const h = agentHandle(agent);
  const name = agentDisplayName(agent);
  return `<option value="${esc(h)}"${h === selected ? ' selected' : ''}>${esc(name)}${h && h !== name ? ` (${esc(h)})` : ''}</option>`;
}

function paletteHtml(agents, crewFallback, crewError = false, loading = false, opts = {}) {
  if (loading) {
    return `<div class="flows-palette-skeleton" role="status" aria-busy="true" aria-label="Loading agents">
      <div class="flows-skeleton-row"><span></span><span></span></div>
      <div class="flows-skeleton-row"><span></span><span></span></div>
      <div class="flows-skeleton-row"><span></span><span></span></div>
      <div class="flows-skeleton-row"><span></span><span></span></div>
    </div>`;
  }
  if (crewError) {
    return `<div class="flows-palette-empty" role="alert">
      <strong>Could not load your crew.</strong>
      The canvas is still editable. Existing steps keep their agent handle.
      <p><a href="">Retry</a></p>
    </div>`;
  }
  if (!agents.length) {
    return `<div class="flows-palette-empty">
      <strong>No agents in this workspace</strong>
      Flows are built from your crew. Add an agent in Crew, then come back.
      <p>No agents in this workspace. Import the public crew or add an agent.</p>
      <a href="https://crew.tenon.page" target="_blank" rel="noopener">Open Crew ↗</a>
    </div>`;
  }
  const groups = new Map();
  for (const agent of agents) {
    const team = agent.team || agent.role_key || agent.role || 'No team';
    if (!groups.has(team)) groups.set(team, []);
    groups.get(team).push(agent);
  }
  const sorted = [...groups.entries()].sort(([a], [b]) => {
    if (a === 'No team') return 1;
    if (b === 'No team') return -1;
    return a.localeCompare(b);
  });
  const html = sorted.map(([team, list]) => `<div class="flows-palette-group">${esc(team)}</div>
    <div class="flows-palette-list">${list.map((agent) => {
      const h = agentHandle(agent);
      const name = agentDisplayName(agent);
      const meta = [agent.role || agent.role_key, agent.title].filter(Boolean).join(' · ');
      return `<button type="button" class="flows-palette-row" draggable="true" data-agent-handle="${esc(h)}" data-agent-name="${esc(name)}" data-agent-role="${esc(agent.role || agent.role_key || '')}" data-agent-title="${esc(agent.title || '')}" data-connected="${esc(connectionState(agent))}">
        <span class="flows-avatar" aria-hidden="true">${esc(agentInitials(name))}</span>
        <span class="flows-palette-main">
          <span class="flows-palette-name">${esc(name)}</span>
          <span class="flows-palette-meta">${esc(meta || h)}</span>
        </span>
        ${connectionDotHtml(agent)}
      </button>`;
    }).join('')}</div>`).join('');
  const fallbackNote = crewFallback
    ? '<div class="flows-palette-note">Crew is not connected. Showing agents from tasks.</div>'
    : '';
  // Showcase spec §2: a Special group with the terminal User step, above the agent groups.
  const canAddUser = Boolean(opts.canAddUser);
  const userRow = `<div class="flows-palette-group">Special</div>
    <div class="flows-palette-list"><button type="button" class="flows-palette-row flows-palette-user" draggable="${canAddUser ? 'true' : 'false'}" data-add-user-step data-agent-handle="user" data-agent-name="User" data-agent-role="User" data-agent-title="Delivers to the user"${canAddUser ? '' : ' disabled title="Add an agent step first"'}>
      <span class="flows-avatar user" aria-hidden="true">${PERSON_SVG}</span>
      <span class="flows-palette-main"><span class="flows-palette-name">User</span><span class="flows-palette-meta">${canAddUser ? 'Delivers to the user' : 'Add an agent step first'}</span></span>
    </button></div>`;
  return `${fallbackNote}${userRow}${html}`;
}

function scheduleErrorSpan(errors, field) {
  const msg = errors && errors[field] ? errors[field] : '';
  return `<span class="flows-error" id="sched-${esc(field)}-error" data-schedule-error="${esc(field)}"${msg ? '' : ' hidden'}>${esc(msg)}</span>`;
}

export function renderSchedulePanel({
  ctx = {},
  flow,
  runner,
  defaultTimezone = 'UTC',
  values = null,
  errors = {},
  flash = '',
  now = Date.now(),
} = {}) {
  const base = ctx.base || '';
  const id = encodeURIComponent(flow.id);
  const desired = normalizeDesiredScheduleObj(flow);
  const defaults = desired
    ? { ...desired }
    : { enabled: false, cadence: 'daily', time: '09:00', day_of_week: 1, day_of_month: 1, timezone: defaultTimezone || 'UTC' };
  const v = { ...defaults, ...(values || {}) };
  const sched = flowStatusSummary(flow, now);
  const active = sched.active;
  const paused = sched.paused;
  const revoked = sched.revoked;
  const reg = active || paused;
  const runnerName = runner || flow.runner_agent || 'the runner';
  const cadenceOptions = ['daily', 'weekly', 'monthly'].map((c) => {
    const label = c.charAt(0).toUpperCase() + c.slice(1);
    return `<option value="${c}"${String(v.cadence || 'daily') === c ? ' selected' : ''}>${label}</option>`;
  }).join('');
  const dayOptions = DAY_NAMES.map((d, i) => `<option value="${i}"${Number(v.day_of_week) === i ? ' selected' : ''}>${d}</option>`).join('');
  const tzOptions = IANA_ZONES.map((z) => `<option value="${esc(z)}"></option>`).join('');
  const flashHtml = flash ? `<div class="flows-banner ok" role="status">${esc(flash)}</div>` : '';
  const errAttr = (field) => (errors && errors[field]
    ? ` aria-invalid="true" aria-describedby="sched-${esc(field)}-error"` : '');

  let registeredHtml = '';
  if (reg) {
    const mismatch = sched.desired && sched.desired.enabled !== false && reg.cadence_text
      && !cadenceMatches(sched.desired.cadence, reg.cadence_text);
    const pauseRequested = sched.desired && sched.desired.enabled === false && reg.status === 'active';
    registeredHtml = `<dl class="flows-sched-dl">
      <div><dt>Agent</dt><dd>${esc(reg.agent_handle || runnerName)}</dd></div>
      <div><dt>Agent schedule id</dt><dd><code>${esc(reg.agent_schedule_id || '—')}</code></dd></div>
      <div><dt>Cadence</dt><dd>${esc(reg.cadence_text || '—')}</dd></div>
      <div><dt>Timezone</dt><dd>${esc(reg.timezone || '—')}</dd></div>
      <div><dt>Next run at</dt><dd>${esc(reg.next_run_at ? fmtShort(reg.next_run_at) : '—')} <span class="flows-muted">reported by agent</span></dd></div>
      <div><dt>Last seen</dt><dd>${esc(reg.last_seen_at ? fmtShort(reg.last_seen_at) : '—')}</dd></div>
      <div><dt>Status</dt><dd>${esc(reg.status === 'paused' ? 'Paused by agent' : 'Active')}</dd></div>
    </dl>`;
    if (mismatch) {
      registeredHtml += `<p class="flows-banner info" data-cadence-mismatch>Cadence differs: you requested <strong>${esc(sched.desired.cadence)}</strong>; the agent registered <strong>${esc(reg.cadence_text)}</strong>. Ask ${esc(runnerName)} to update the schedule.</p>`;
    }
    if (pauseRequested) {
      registeredHtml += '<p class="flows-banner info" data-pause-requested>Pause requested. The agent may still fire once before it picks up the pause request.</p>';
    }
  } else if (revoked) {
    registeredHtml = `<p class="flows-banner info" data-schedule-revoked>${revoked.revoked_reason === 'agent_revoked'
      ? 'Schedule revoked by agent. No further runs will be reported.'
      : `Schedule revoked${revoked.revoked_reason ? ` (${esc(revoked.revoked_reason)})` : ''}.`}</p>`;
  } else if (sched.desired && sched.desired.enabled !== false) {
    registeredHtml = `<p class="flows-sched-empty" data-not-registered>Not registered yet. Ask ${esc(runnerName)} to pick up this schedule.</p>`;
  } else {
    registeredHtml = '<p class="flows-sched-empty" data-manual-only><strong>Manual only</strong><br>No schedule requested and no agent registration.</p>';
  }

  return `<section class="flows-schedule" aria-labelledby="flows-schedule-title">
    <h2 id="flows-schedule-title">Schedule</h2>
    <p class="flows-muted">Tenon stores your request and shows the agent's registration. Tenon never fires the schedule.</p>
    <div class="flows-sched-grid">
      <form class="flows-sched-block" data-schedule-form data-schedule-url="${esc(base)}/flows/${id}/schedule" method="post" action="${esc(base)}/flows/${id}/schedule" novalidate>
        <h3>Requested schedule</h3>
        <p class="flows-muted">What you want to happen. The agent picks it up and registers its own schedule.</p>
        ${flashHtml}
        <label class="flows-sched-check" for="sched-enabled">
          <input type="checkbox" id="sched-enabled" name="enabled" value="1"${v.enabled ? ' checked' : ''} data-sched-enabled> Schedule on
        </label>
        <div class="flows-sched-row">
          <label class="flows-field" for="sched-cadence">Cadence
            <select class="flows-select" id="sched-cadence" name="cadence" data-sched-cadence${errAttr('cadence')}>${cadenceOptions}</select>
            ${scheduleErrorSpan(errors, 'cadence')}
          </label>
          <label class="flows-field" for="sched-time">Time (HH:MM)
            <input class="flows-input" id="sched-time" name="time" type="time" value="${esc(v.time || '09:00')}" data-sched-time${errAttr('time')}>
            ${scheduleErrorSpan(errors, 'time')}
          </label>
        </div>
        <div class="flows-sched-row" data-sched-day-of-week-wrap${String(v.cadence) === 'weekly' ? '' : ' hidden'}>
          <label class="flows-field" for="sched-day-of-week">Day of week
            <select class="flows-select" id="sched-day-of-week" name="day_of_week" data-sched-day-of-week${errAttr('day_of_week')}>${dayOptions}</select>
            ${scheduleErrorSpan(errors, 'day_of_week')}
          </label>
        </div>
        <div class="flows-sched-row" data-sched-day-of-month-wrap${String(v.cadence) === 'monthly' ? '' : ' hidden'}>
          <label class="flows-field" for="sched-day-of-month">Day of month
            <input class="flows-input" id="sched-day-of-month" name="day_of_month" type="number" min="1" max="31" step="1" value="${esc(v.day_of_month || 1)}" data-sched-day-of-month${errAttr('day_of_month')}>
            ${scheduleErrorSpan(errors, 'day_of_month')}
          </label>
        </div>
        <label class="flows-field" for="sched-timezone">Timezone (IANA)
          <input class="flows-input" id="sched-timezone" name="timezone" type="text" list="flows-tz-list" value="${esc(v.timezone || defaultTimezone)}" data-sched-timezone autocomplete="off"${errAttr('timezone')}>
          <datalist id="flows-tz-list">${tzOptions}</datalist>
          ${scheduleErrorSpan(errors, 'timezone')}
        </label>
        ${ctx.csrf ? `<input type="hidden" name="_csrf" value="${esc(ctx.csrf)}">` : ''}
        <div class="flows-form-actions">
          <button type="submit" class="flows-btn primary" data-schedule-save>Save schedule</button>
        </div>
        <div data-schedule-banner></div>
      </form>
      <div class="flows-sched-block">
        <h3>Registered schedule</h3>
        <p class="flows-muted">Read-only. The agent owns this schedule and reports it here.</p>
        <div data-registered-block data-has-registration="${reg ? '1' : '0'}" data-registered-status="${esc(reg ? reg.status : 'none')}">${registeredHtml}</div>
      </div>
    </div>
  </section>`;
}

function requestDialogsHtml({ flow, runner, runnerConnected, csrf }) {
  const runnerName = runner || flow.runner_agent || 'the runner';
  const warning = `${runnerName} is not connected. The request will wait in its task list.`;
  return `<div class="flows-modal" data-ask-dialog role="dialog" aria-modal="true" aria-labelledby="flows-ask-title" hidden>
    <div class="flows-modal-card">
      <h2 id="flows-ask-title">Ask ${esc(runnerName)} to run this flow?</h2>
      <p>Tenon cannot run a flow. This creates one request task for ${esc(runnerName)}. A run appears only when the agent reports it.</p>
      <p class="flows-banner info" data-not-connected-warning${runnerConnected === false ? '' : ' hidden'}>${esc(warning)}</p>
      <div class="flows-modal-actions">
        <button type="button" class="flows-btn primary" data-dialog-confirm>Send request</button>
        <button type="button" class="flows-btn" data-ask-cancel>Cancel</button>
      </div>
    </div>
  </div>
  <div class="flows-modal" data-stop-dialog role="dialog" aria-modal="true" aria-labelledby="flows-stop-title" hidden>
    <div class="flows-modal-card">
      <h2 id="flows-stop-title">Stop this run?</h2>
      <p>Tenon cannot stop an agent-side run. This creates one request task for ${esc(runnerName)}; the run stays running until the agent reports cancelled.</p>
      <div class="flows-modal-actions">
        <button type="button" class="flows-btn primary" data-dialog-confirm>Send stop request</button>
        <button type="button" class="flows-btn" data-stop-cancel>Cancel</button>
      </div>
    </div>
  </div>
  <div class="flows-modal" data-tidy-dialog role="dialog" aria-modal="true" aria-labelledby="flows-tidy-title" hidden>
    <div class="flows-modal-card">
      <h2 id="flows-tidy-title">Rearrange all steps?</h2>
      <p>This replaces the positions you set.</p>
      <div class="flows-modal-actions">
        <button type="button" class="flows-btn primary" data-tidy-confirm>Rearrange</button>
        <button type="button" class="flows-btn" data-tidy-cancel>Cancel</button>
      </div>
    </div>
  </div>`;
}

// Showcase dialogs: set-as-start confirm, publish confirm, public link (Mira §3/§7).
function showcaseDialogsHtml({ flow, publicUrl }) {
  return `<div class="flows-modal" data-set-start-dialog role="dialog" aria-modal="true" aria-labelledby="flows-set-start-title" hidden>
    <div class="flows-modal-card">
      <h2 id="flows-set-start-title" data-set-start-title>Set as start?</h2>
      <p data-set-start-body></p>
      <div class="flows-modal-actions">
        <button type="button" class="flows-btn primary" data-set-start-confirm>Set as start</button>
        <button type="button" class="flows-btn" data-set-start-cancel>Cancel</button>
      </div>
    </div>
  </div>
  <div class="flows-modal" data-publish-dialog role="dialog" aria-modal="true" aria-labelledby="flows-publish-title" hidden>
    <div class="flows-modal-card">
      <h2 id="flows-publish-title" data-publish-title>Publish this flow?</h2>
      <p>Anyone with the link can read this flow — steps, connections, prompts, agent handles, and metadata — and import a copy. They can't run it or change it.</p>
      <div class="flows-banner err" data-publish-error hidden>Couldn't publish this flow. Try again.</div>
      <div class="flows-modal-actions">
        <button type="button" class="flows-btn primary" data-publish-confirm>Publish flow</button>
        <button type="button" class="flows-btn" data-publish-cancel>Cancel</button>
      </div>
    </div>
  </div>
  <div class="flows-modal" data-public-dialog role="dialog" aria-modal="true" aria-labelledby="flows-public-title" hidden>
    <div class="flows-modal-card">
      <h2 id="flows-public-title">Public flow</h2>
      <div class="flows-public-link-row">
        <label class="sr-only" for="flows-public-url">Public link</label>
        <input class="flows-input flows-public-link-input" id="flows-public-url" type="text" readonly value="${esc(publicUrl)}" data-public-url>
        <button type="button" class="flows-btn small" data-copy-public-link>Copy link</button>
      </div>
      <p class="flows-conn-help"><a href="${esc(publicUrl)}" target="_blank" rel="noopener" data-open-public-page>Open public page</a></p>
      <div class="flows-banner err" data-unpublish-error hidden>Couldn't make the flow private. Try again.</div>
      <div class="flows-modal-actions">
        <button type="button" class="flows-btn danger" data-make-private>Make private</button>
        <button type="button" class="flows-btn" data-public-close>Close</button>
      </div>
    </div>
  </div>`;
}

// Inputs in runner order: the order of the source steps in definition.steps (spec §1).
function stepInputs(def, stepId) {
  const edges = def.edges || [];
  return (def.steps || [])
    .filter((s) => edges.some((e) => e.to_step_id === stepId && e.from_step_id === s.id))
    .map((s) => s);
}

function listViewHtml(def, agents) {
  const rows = def.steps.map((step) => {
    const inputs = stepInputs(def, step.id).map((s) => stepLabel(s));
    const isUser = isUserStep(step);
    const isStart = !isUser && def.start_step_id === step.id;
    const outgoing = isUser ? [] : def.edges.filter((e) => e.from_step_id === step.id)
      .map((e) => stepLabel(def.steps.find((s) => s.id === e.to_step_id))).filter(Boolean);
    const agentOpts = agents.map((a) => {
      const h = agentHandle(a);
      return `<option value="${esc(h)}"${h === step.agent_handle ? ' selected' : ''}>${esc(agentDisplayName(a))}</option>`;
    }).join('');
    const agentExtra = step.agent_handle && !agents.some((a) => agentHandle(a) === step.agent_handle)
      ? `<option value="${esc(step.agent_handle)}" selected>${esc(step.agent_handle)}</option>` : '';
    const nameCell = `<td><input class="flows-input" type="text" data-list-field="name" value="${esc(step.name || '')}" aria-label="Step name">${isStart ? ' <span class="flows-start-pill">START</span>' : ''}</td>`;
    const agentCell = isUser
      ? '<td class="flows-list-user">User · delivers to you</td>'
      : `<td><select class="flows-select" data-list-field="agent" aria-label="Agent">${agentExtra}${agentOpts}</select></td>`;
    const promptCell = isUser
      ? '<td>—</td>'
      : `<td><textarea class="flows-textarea" data-list-field="prompt" aria-label="Prompt">${esc(step.prompt || '')}</textarea></td>`;
    return `<tr data-list-step-id="${esc(step.id)}" data-list-kind="${isUser ? 'user' : 'agent'}">
      ${nameCell}
      ${agentCell}
      ${promptCell}
      <td><button type="button" class="flows-list-conn" data-list-connections="${esc(step.id)}" aria-label="Connections for ${esc(stepLabel(step))}">${esc(inputs.length ? inputs.join(', ') : '—')}</button></td>
      <td>${esc(outgoing.length ? outgoing.join(', ') : '—')}</td>
    </tr>`;
  }).join('');
  return `<div class="flows-list-view" data-list-view hidden>
    <table class="flows-list-table">
      <thead><tr><th>Step</th><th>Agent</th><th>Prompt</th><th>Inputs</th><th>Outputs</th></tr></thead>
      <tbody data-list-body>${rows}</tbody>
    </table>
  </div>`;
}

function stepCardHtml(step, index, agents = [], opts = {}) {
  const label = stepLabel(step);
  const isUser = isUserStep(step);
  const isStart = !isUser && opts.startId === step.id;
  const unreachable = Boolean(opts.unreachable && opts.unreachable.has(step.id));
  const agent = isUser ? null : (agents.find((a) => agentHandle(a) === step.agent_handle) || null);
  const conn = agent ? connectionLabel(agent) : 'Agent no longer in this workspace';
  const warn = agent && connectionState(agent) === 'not_connected';
  const pos = (opts.positions && opts.positions[step.id]) || { x: 24, y: 64 };
  const edges = opts.edges || [];
  const inCount = edges.filter((e) => e.to_step_id === step.id).length;
  const outCount = edges.filter((e) => e.from_step_id === step.id).length;
  const classes = ['flows-step-card'];
  if (isUser) classes.push('is-user');
  else if (isStart) classes.push('is-start');
  else classes.push('has-start-set');
  if (unreachable) classes.push('is-unreachable');
  if (warn) classes.push('disconnected');
  const aria = isUser ? `Step: ${label} (delivers to user)` : isStart ? `Step: ${label} (start)` : `Step: ${label}`;
  // Card is a plain div with tabindex (not a button): ports and the start flag are real
  // buttons and a button inside a button is invalid HTML (Quinn's a11y correction).
  let ports = '';
  if (!opts.readOnly) {
    if (!isStart) {
      ports += `<button type="button" class="flows-port flows-port-in" data-port="in" data-step-id="${esc(step.id)}" aria-hidden="true" tabindex="-1"><span class="flows-port-count" data-count-in${inCount > 1 ? '' : ' hidden'}>${inCount}</span></button>`;
    }
    if (!isUser) {
      ports += `<button type="button" class="flows-port flows-port-out" data-port="out" data-step-id="${esc(step.id)}" aria-hidden="true" tabindex="-1"><span class="flows-port-count" data-count-out${outCount > 1 ? '' : ' hidden'}>${outCount}</span></button>`;
    }
  }
  const flag = !opts.readOnly && !isUser && !isStart
    ? `<button type="button" class="flows-start-set" data-set-start="${esc(step.id)}" aria-label="Set ${esc(label)} as start" title="Set as start">${FLAG_SVG}</button>`
    : '';
  const pills = `${isStart ? '<span class="flows-start-pill">START</span><span class="flows-start-entry" aria-hidden="true"></span>' : ''}${unreachable ? '<span class="flows-unreachable-pill">Not reachable</span>' : ''}`;
  const inner = isUser
    ? `<span class="flows-step-card-top"><span class="flows-avatar user" aria-hidden="true">${PERSON_SVG}</span><span class="flows-step-title">${esc(label)}</span></span>
    <span class="flows-user-badge">Delivers to user</span>
    <span class="flows-user-note">Terminal step · no agent runs</span>`
    : `<span class="flows-step-card-top"><span class="flows-avatar" aria-hidden="true">${esc(agentInitials(step.agent_handle || label))}</span><span class="flows-step-title">${esc(label)}</span></span>
    <span class="flows-step-meta${warn ? ' warn' : ''}">${esc(step.agent_handle || 'No agent')} · ${esc(conn)}</span>
    <span class="flows-step-prompt">${esc(step.prompt || 'No prompt yet.')}</span>`;
  return `<div class="${classes.join(' ')}" data-step-id="${esc(step.id)}" data-step-index="${index}" data-step-kind="${isUser ? 'user' : 'agent'}"${isStart ? ' data-start="1"' : ''} style="left:${pos.x}px;top:${pos.y}px" tabindex="0" aria-label="${esc(aria)}">${pills}${inner}${ports}${flag}</div>`;
}

export function renderFlowEditorBody({
  ctx,
  flow,
  agents = [],
  crewFallback = false,
  crewError = false,
  savedAt = null,
  readOnly = false,
  scheduleValues = null,
  scheduleErrors = {},
  scheduleFlash = '',
  paletteLoading = false,
  defaultTimezone = 'UTC',
  now = Date.now(),
  canPublish = true,
  publicUrl = '',
  imported = false,
} = {}) {
  const base = ctx.base || '';
  const def = normalizeDefinition(flow);
  const reasons = validateFlow(flow);
  const valid = reasons.length === 0;
  const sched = flowStatusSummary(flow, now);
  const runner = flow.runner_agent || '';
  const runnerAgent = agents.find((a) => agentHandle(a) === runner) || null;
  const runnerConnected = runnerAgent
    ? (connectionState(runnerAgent) === 'connected' ? true : connectionState(runnerAgent) === 'not_connected' ? false : null)
    : (crewError ? null : false);
  const state = {
    flow: {
      id: flow.id,
      name: flow.name || '',
      goal_id: flow.goal_id || '',
      description: flow.description || '',
      runner_agent: flow.runner_agent || '',
      version: flow.version || 1,
      definition_json: def,
      desired_schedule: sched.desired,
    },
    layout: normalizeLayout(flow.layout),
    layoutUrl: `${base}/flows/${encodeURIComponent(flow.id)}/layout`,
    isPublic: Boolean(flow.is_public),
    canPublish: Boolean(canPublish),
    visibilityUrl: `${base}/flows/${encodeURIComponent(flow.id)}/visibility`,
    publicUrl: publicUrl || '',
    agents: agents.map((a) => ({
      agent_handle: agentHandle(a),
      display_name: agentDisplayName(a),
      role: a.role || a.role_key || '',
      title: a.title || '',
      team: a.team || '',
      connected: connectionState(a) === 'connected' ? true : connectionState(a) === 'not_connected' ? false : null,
    })),
    savedAt: savedAt || null,
    saveUrl: `${base}/flows/${encodeURIComponent(flow.id)}/save`,
    scheduleUrl: `${base}/flows/${encodeURIComponent(flow.id)}/schedule`,
    requestUrl: `${base}/flows/${encodeURIComponent(flow.id)}/requests`,
    csrf: ctx.csrf || '',
    requests: sched.requests,
    runner,
    runnerConnected,
    runningExecutionId: sched.runningExecutionId,
    canAsk: sched.canAsk,
    askReason: sched.askReason,
    canStop: sched.canStop,
    stopReason: sched.stopReason,
    requestText: sched.requestText,
    stepCount: sched.stepCount,
  };
  const layout = normalizeLayout(flow.layout);
  const depth = depthPositions(def);
  const positions = {};
  for (const step of def.steps) positions[step.id] = layout[step.id] || depth[step.id] || { x: 24, y: 64 };
  const reach = reachableFrom(def);
  const unreachable = new Set(def.steps.filter((st) => st.id !== def.start_step_id && !reach.has(st.id)).map((st) => st.id));
  const canAddUser = def.steps.some((st) => !isUserStep(st));
  const stateJson = esc(JSON.stringify(state));
  const agentOptions = ['<option value="">Choose a runner…</option>'].concat(agents.map((a) => agentOptionHtml(a, flow.runner_agent || ''))).join('');
  const agentList = agents.map((a) => `<option value="${esc(agentHandle(a))}">${esc(agentDisplayName(a))}</option>`).join('');
  const noneConnected = agents.length > 0 && agents.every((a) => connectionState(a) === 'not_connected');
  const last = lastRunSummary(flow);
  const strip = `<div class="flows-strip">
    <span>${esc(sched.line)}</span>
    ${sched.nextRun ? `<span>Next run: ${esc(fmtShort(sched.nextRun))} · reported by agent</span>` : ''}
    <span>${esc(last.line)}</span>
    ${sched.overdue ? `<span class="flows-badge overdue" data-overdue-badge>Overdue · ${esc(sched.overdueText)}</span>` : ''}
    ${sched.stale ? `<span class="flows-badge stale" data-stale-badge>Stale · ${esc(sched.staleText)}</span>` : ''}
    ${sched.agentMissing ? `<span class="flows-badge agent-missing" data-agent-missing-badge>${esc(sched.agentMissingText)}</span>` : ''}
    ${noneConnected ? '<span class="flows-banner info" style="margin:0">No agents are connected. You can build the flow now; runs start once an agent is connected.</span>' : ''}
    <label class="flows-runner-field" for="flow-runner-agent">Run by
      <select id="flow-runner-agent" name="runner_agent" data-runner-select>${agentOptions}</select>
    </label>
  </div>
  <div class="flows-run-bar">
    <span class="flows-request-state" data-request-state role="status" aria-live="polite">${esc(sched.requestText)}</span>
    <div class="flows-run-actions">
      <button type="button" class="flows-btn" data-stop-run${sched.running ? '' : ' hidden'}${sched.canStop ? '' : ' disabled'}${sched.stopReason ? ' aria-describedby="flows-stop-reason"' : ''}>Stop run</button>
      <button type="button" class="flows-btn primary" data-ask-run${sched.canAsk ? '' : ' disabled'}${sched.askReason ? ' aria-describedby="flows-ask-reason"' : ''}>Ask agent to run</button>
    </div>
    <span class="flows-ask-reason" id="flows-ask-reason" data-ask-reason>${esc(sched.askReason)}</span>
    <span class="flows-ask-reason" id="flows-stop-reason" data-stop-reason>${esc(sched.stopReason)}</span>
  </div>
  <div data-run-banner></div>`;
  const schedulePanel = renderSchedulePanel({
    ctx,
    flow,
    runner: runner || 'the runner',
    defaultTimezone,
    values: scheduleValues,
    errors: scheduleErrors,
    flash: scheduleFlash,
    now,
  });
  const reasonsHtml = reasons.map((r) => `<li>${esc(r)}</li>`).join('');
  return `<div class="flows-editor-header">
    <a class="flows-back" href="${esc(base)}/flows">← Flows</a>
    <input class="flows-name-input" type="text" name="name" value="${esc(flow.name || '')}" aria-label="Flow name" data-flow-name maxlength="200">
    <div class="flows-tabs" role="tablist" aria-label="Flow views">
      <a class="flows-tab" href="${esc(base)}/flows/${encodeURIComponent(flow.id)}" aria-current="page">Editor</a>
      <a class="flows-tab" href="${esc(base)}/flows/${encodeURIComponent(flow.id)}/runs">Runs</a>
    </div>
    <span class="flows-save-state" data-save-state aria-live="polite">${savedAt ? `Saved ${esc(fmtShort(savedAt))}` : 'Not saved yet'}</span>
    <div class="flows-save-wrap">
      <ul class="flows-save-reasons" data-save-reasons aria-live="polite">${reasonsHtml}</ul>
      <button type="button" class="flows-btn flows-visibility-btn${flow.is_public ? ' is-public' : ''}" data-visibility-toggle${canPublish ? '' : ' disabled title="Only workspace owners and admins can publish."'}>${flow.is_public ? `${GLOBE_SVG} Public` : `${LOCK_SVG} Private`}</button>
      <button type="button" class="flows-btn primary" data-save-flow${valid ? '' : ' disabled'}>Save</button>
      <form method="post" action="${esc(base)}/flows/${encodeURIComponent(flow.id)}/delete" style="margin:0">
        ${ctx.csrf ? `<input type="hidden" name="_csrf" value="${esc(ctx.csrf)}">` : ''}
        <button type="submit" class="flows-btn danger" data-delete-flow>Delete flow</button>
      </form>
    </div>
  </div>
  ${imported ? '<div class="flows-banner ok" role="status" data-import-flash>Flow imported. It\'s private until you publish it.</div>' : ''}
  ${strip}
  ${schedulePanel}
  <div class="flows-mobile-note">Editing flows is available on a larger screen.</div>
  <div class="flows-mobile-list" data-mobile-steps>
    ${def.steps.length ? def.steps.map((step, i) => {
    if (isUserStep(step)) {
      return `<div class="flows-mobile-step is-user"><strong>${i + 1}. ${esc(stepLabel(step))}</strong><span class="flows-user-badge">Delivers to user</span><div class="meta">Terminal step · no agent runs</div></div>`;
    }
    const isStart = def.start_step_id === step.id;
    return `<div class="flows-mobile-step${isStart ? ' is-start' : ''}">${isStart ? '<span class="flows-start-pill">START</span>' : ''}<strong>${i + 1}. ${esc(stepLabel(step))}</strong><div class="meta">${esc(step.agent_handle || 'No agent')}</div><div class="meta">${esc(step.prompt || 'No prompt yet.')}</div></div>`;
  }).join('') : '<div class="flows-empty">Drag an agent here to add the first step</div>'}
  </div>
  <div class="flows-editor" data-flows-editor data-state="${stateJson}" data-read-only="${readOnly ? '1' : '0'}">
    <aside class="flows-palette" aria-label="Agents">
      <div class="flows-palette-head">
        <h2>Agents</h2>
        <button type="button" class="flows-btn small" data-add-step${agents.length && !paletteLoading ? '' : ' disabled'}>+ Add step</button>
      </div>
      <label class="sr-only" for="flows-agent-search">Search agents</label>
      <input class="flows-input" id="flows-agent-search" type="search" placeholder="Search agents" data-agent-search>
      <div class="flows-palette-empty" data-search-empty hidden>No agents match. <button type="button" class="flows-btn small" data-clear-search>Clear</button></div>
      <div data-palette-list>${paletteHtml(agents, crewFallback, crewError, paletteLoading, { canAddUser })}</div>
      <p class="flows-palette-note"><a href="https://crew.tenon.page" target="_blank" rel="noopener">Manage agents in Crew ↗</a></p>
    </aside>
    <section class="flows-canvas-wrap" aria-label="Flow canvas">
      <div class="flows-view-bar">
        <span class="flows-muted">Canvas</span>
        <div class="flows-view-actions">
          ${def.steps.length ? `<button type="button" class="flows-btn small" data-tidy-up${def.steps.length < 2 ? ' disabled' : ''}>Tidy up</button>` : ''}
          <button type="button" class="flows-btn small" data-toggle-list-view aria-pressed="false">List view</button>
        </div>
      </div>
      <div class="flows-canvas" data-canvas tabindex="0">
        <div class="flows-canvas-hint" data-canvas-empty${def.steps.length ? ' hidden' : ''}>
          <strong>Add your first step</strong>
          Drag an agent here to add the first step, or use Add step.
          <button type="button" class="flows-btn primary" data-add-step${agents.length && !paletteLoading ? '' : ' disabled'}>Add step</button>
        </div>
        <div class="flows-connect-error" data-connection-error role="alert" hidden></div>
        <svg class="flows-edges" data-edges aria-hidden="true"></svg>
        <div data-step-layer>${def.steps.map((step, i) => stepCardHtml(step, i, agents, { positions, edges: def.edges, readOnly, startId: def.start_step_id, unreachable })).join('')}</div>
        <div class="flows-canvas-note" data-canvas-hint${def.edges.length ? ' hidden' : ''}>Drag from a step's right edge to connect it to the next step.</div>
        <div class="flows-layout-error" data-layout-error role="alert" hidden></div>
      </div>
      ${listViewHtml(def, agents)}
    </section>
    <aside class="flows-inspector" data-inspector hidden aria-label="Step panel">
      <div class="flows-inspector-head">
        <h2>Step</h2>
        <button type="button" class="flows-icon-btn" data-close-inspector aria-label="Close step panel">×</button>
      </div>
      <div class="flows-inspector-agent" data-inspector-agent-block>
        <span class="flows-avatar" data-inspector-avatar aria-hidden="true">?</span>
        <span class="flows-palette-main">
          <span class="flows-palette-name" data-inspector-agent-name>No agent</span>
          <span class="flows-palette-meta" data-inspector-agent-meta></span>
        </span>
      </div>
      <div class="flows-start-row" data-start-row>
        <span><span class="flows-start-row-label">Start step</span><span class="flows-start-row-help" data-start-row-help>Make this step the entry point.</span></span>
        <button type="button" class="flows-btn small" data-set-start-inspector>Set as start</button>
      </div>
      <label class="flows-field" for="step-agent" data-field="agent">Agent
        <select class="flows-select" id="step-agent" data-step-agent>${agentList}</select>
      </label>
      <label class="flows-field" for="step-name">Name <small>(optional)</small>
        <input class="flows-input" id="step-name" type="text" data-step-name maxlength="200" placeholder="Agent display name">
      </label>
      <p class="flows-conn-help" data-user-helper hidden>When every input is done, their outputs are joined and delivered to you. No agent runs.</p>
      <label class="flows-field" for="step-prompt" data-field="prompt">Prompt
        <textarea class="flows-textarea" id="step-prompt" data-step-prompt rows="6" placeholder="Research the last 24h of news on &lt;topic&gt; and summarize"></textarea>
        <small>This is what the agent is asked to do. If steps connect into this one, their outputs are added below your prompt as context, in the order listed under Connections.</small>
      </label>
      <label class="flows-field" for="step-timeout" data-field="timeout">Timeout (hours)
        <input class="flows-input" id="step-timeout" type="number" data-step-timeout min="1" max="720" step="1" value="24">
      </label>
      <section class="flows-connections" data-connections aria-label="Connections" tabindex="-1">
        <h3>Connections</h3>
        <div class="flows-conn-head"><h4>Inputs <span data-inputs-count>(0)</span></h4></div>
        <p class="flows-conn-help" data-inputs-help>No inputs. This step starts the flow.</p>
        <ul class="flows-conn-list" data-inputs-list></ul>
        <label class="sr-only" for="step-add-input">Add input</label>
        <select class="flows-select flows-conn-add" id="step-add-input" data-add-input></select>
        <div class="flows-conn-head"><h4>Outputs <span data-outputs-count>(0)</span></h4></div>
        <p class="flows-conn-help" data-outputs-help hidden>User is the end of the flow.</p>
        <ul class="flows-conn-list" data-outputs-list></ul>
        <label class="sr-only" for="step-add-output">Add output</label>
        <select class="flows-select flows-conn-add" id="step-add-output" data-add-output></select>
      </section>
      <button type="button" class="flows-btn danger flows-inspector-danger" data-delete-step>Delete step</button>
    </aside>
  </div>
  ${requestDialogsHtml({ flow, runner, runnerConnected, csrf: ctx.csrf || '' })}
  ${showcaseDialogsHtml({ flow, publicUrl: publicUrl || '' })}
  <div class="flows-live" aria-live="polite" data-live></div>`;
}

export const FLOWS_UI_JS = `(function () {
  'use strict';
  var root = document.querySelector('[data-flows-editor]');
  if (!root) return;
  var state = {};
  try { state = JSON.parse(root.getAttribute('data-state') || '{}'); } catch (e) { state = {}; }
  var flow = state.flow || { definition_json: { steps: [], edges: [] } };
  if (!flow.definition_json) flow.definition_json = { steps: [], edges: [] };
  if (!Array.isArray(flow.definition_json.steps)) flow.definition_json.steps = [];
  if (!Array.isArray(flow.definition_json.edges)) flow.definition_json.edges = [];
  if (flow.definition_json.start_step_id === undefined) flow.definition_json.start_step_id = null;
  var agents = Array.isArray(state.agents) ? state.agents : [];
  var dirty = false;
  var selectedStepId = null;
  var selectedEdge = null;
  var positions = {};
  var seq = 0;
  var saveUrl = state.saveUrl || '';
  var scheduleUrl = state.scheduleUrl || '';
  var requestUrl = state.requestUrl || '';
  var layoutUrl = state.layoutUrl || '';
  var csrf = state.csrf || '';
  var moveModeStepId = null;
  var listViewOn = false;
  var base = (root.closest('main') ? '' : '');
  var readOnly = root.getAttribute('data-read-only') === '1';
  var CARD_W = 264;
  var CARD_H = 112;
  var CARD_CY = 56;
  var PERSON_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"></circle><path d="M4 21c0-4 3.6-7 8-7s8 3 8 7"></path></svg>';
  var FLAG_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 21V4"></path><path d="M5 4h11l-2 4 2 4H5"></path></svg>';
  var LOCK_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2"></rect><path d="M8 11V7a4 4 0 0 1 8 0v4"></path></svg>';
  var GLOBE_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M3 12h18"></path><path d="M12 3c2.5 2.6 4 5.7 4 9s-1.5 6.4-4 9c-2.5-2.6-4-5.7-4-9s1.5-6.4 4-9z"></path></svg>';
  var SNAP = 16;
  var CLAMP = 24;
  var suppressClick = false;
  var layoutSaveTimer = null;
  var savedLayout = state.layout && typeof state.layout === 'object' ? state.layout : {};
  for (var lk in savedLayout) {
    if (!Object.prototype.hasOwnProperty.call(savedLayout, lk)) continue;
    var lp0 = savedLayout[lk];
    if (!lp0 || typeof lp0 !== 'object') continue;
    var lx = Number(lp0.x), ly = Number(lp0.y);
    if (!Number.isFinite(lx) || !Number.isFinite(ly)) continue;
    positions[lk] = { x: Math.round(lx), y: Math.round(ly) };
  }

  var canvas = root.querySelector('[data-canvas]');
  var stepLayer = root.querySelector('[data-step-layer]');
  var edgesSvg = root.querySelector('[data-edges]');
  var inspector = root.querySelector('[data-inspector]');
  var live = document.querySelector('[data-live]');
  var saveBtn = document.querySelector('[data-save-flow]');
  var saveState = document.querySelector('[data-save-state]');
  var saveReasons = document.querySelector('[data-save-reasons]');
  var nameInput = document.querySelector('[data-flow-name]');
  var runnerSelect = document.querySelector('[data-runner-select]');
  var paletteList = root.querySelector('[data-palette-list]');
  var searchInput = root.querySelector('[data-agent-search]');
  var searchEmpty = root.querySelector('[data-search-empty]');
  var canvasEmpty = root.querySelector('[data-canvas-empty]');
  var canvasHint = document.querySelector('[data-canvas-hint]');
  var connectError = root.querySelector('[data-connection-error]');
  var layoutError = root.querySelector('[data-layout-error]');
  var tidyBtn = root.querySelector('[data-tidy-up]');
  var tidyDialog = document.querySelector('[data-tidy-dialog]');
  var setStartDialog = document.querySelector('[data-set-start-dialog]');
  var publishDialog = document.querySelector('[data-publish-dialog]');
  var publicDialog = document.querySelector('[data-public-dialog]');
  // The Private/Public toggle is rendered in .flows-editor-header, a sibling of
  // [data-flows-editor], so it must be looked up on document (root.querySelector
  // returned null and the click listener never attached — FLOWS-SHOWCASE-UI-01).
  var visibilityBtn = document.querySelector('[data-visibility-toggle]');
  var pendingStartId = null;
  var startDialogTrigger = null;
  var mobileSteps = document.querySelector('[data-mobile-steps]');
  var listViewEl = root.querySelector('[data-list-view]');
  var listBody = root.querySelector('[data-list-body]');
  var toggleListViewBtn = root.querySelector('[data-toggle-list-view]');
  var askBtn = document.querySelector('[data-ask-run]');
  var stopBtn = document.querySelector('[data-stop-run]');
  var requestState = document.querySelector('[data-request-state]');
  var askReasonEl = document.querySelector('[data-ask-reason]');
  var stopReasonEl = document.querySelector('[data-stop-reason]');
  var runBanner = document.querySelector('[data-run-banner]');
  var askDialog = document.querySelector('[data-ask-dialog]');
  var stopDialog = document.querySelector('[data-stop-dialog]');

  function escHtml(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function agentFor(handle) {
    for (var i = 0; i < agents.length; i++) if (agents[i].agent_handle === handle) return agents[i];
    return null;
  }
  function initials(name) {
    var parts = String(name || '').trim().split(/[\\s_-]+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  function stepById(id) {
    for (var i = 0; i < flow.definition_json.steps.length; i++) if (flow.definition_json.steps[i].id === id) return flow.definition_json.steps[i];
    return null;
  }
  function labelOf(step) { return step.name || step.agent_handle || step.id || 'Untitled step'; }
  function isUserStep(step) { return !!step && step.kind === 'user'; }
  function startId() { return flow.definition_json.start_step_id || null; }
  function reachableIds() {
    var out = {};
    var start = startId();
    var steps = flow.definition_json.steps;
    var edges = flow.definition_json.edges;
    var ids = {};
    for (var i = 0; i < steps.length; i++) ids[steps[i].id] = true;
    if (!start) {
      // Legacy/defaulted start: first root agent step (same rule as the backend).
      for (var r = 0; r < steps.length; r++) {
        var hasIn = false;
        for (var e0 = 0; e0 < edges.length; e0++) if (edges[e0].to_step_id === steps[r].id) hasIn = true;
        if (!isUserStep(steps[r]) && !hasIn) { start = steps[r].id; break; }
      }
    }
    if (!start || !ids[start]) return out;
    out[start] = true;
    var queue = [start];
    while (queue.length) {
      var cur = queue.shift();
      for (var j = 0; j < edges.length; j++) {
        if (edges[j].from_step_id === cur && !out[edges[j].to_step_id] && ids[edges[j].to_step_id]) {
          out[edges[j].to_step_id] = true;
          queue.push(edges[j].to_step_id);
        }
      }
    }
    return out;
  }
  function incomingEdges(id) {
    var out = [];
    for (var i = 0; i < flow.definition_json.edges.length; i++) {
      if (flow.definition_json.edges[i].to_step_id === id) out.push(flow.definition_json.edges[i]);
    }
    return out;
  }
  function fmtShort(iso) {
    var ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return iso || '';
    var d = new Date(ms);
    var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    function pad(n) { return String(n).padStart(2, '0'); }
    return months[d.getUTCMonth()] + ' ' + d.getUTCDate() + ', ' + d.getUTCFullYear() + ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ' UTC';
  }
  function announce(text) { if (live) live.textContent = text; }
  function markDirty() { dirty = true; updateSaveState(); updateAskEnabled(); }
  function updateSaveState() {
    if (!saveState) return;
    saveState.textContent = dirty ? 'Unsaved changes' : (state.savedAt ? 'Saved ' + fmtShort(state.savedAt) : 'Not saved yet');
  }
  function updateAskEnabled() {
    if (!askBtn) return;
    var reason = '';
    if (dirty) reason = 'Save your changes first.';
    else if (!state.canAsk) reason = state.askReason || '';
    if (reason) {
      askBtn.disabled = true;
      askBtn.setAttribute('aria-describedby', 'flows-ask-reason');
    } else {
      askBtn.disabled = false;
      askBtn.removeAttribute('aria-describedby');
    }
    if (askReasonEl) askReasonEl.textContent = reason;
  }
  function validate() {
    var reasons = [];
    if (!String(flow.name || '').trim()) reasons.push('Flow name is required.');
    if (!String(flow.goal_id || '').trim()) reasons.push('Choose a goal.');
    if (!String(flow.runner_agent || '').trim()) reasons.push('Choose a runner agent.');
    var steps = flow.definition_json.steps;
    var edges = flow.definition_json.edges;
    if (!steps.length) reasons.push('Add at least one step.');
    var ids = {};
    for (var i = 0; i < steps.length; i++) {
      if (!steps[i].id) reasons.push('Every step needs an id.');
      if (ids[steps[i].id]) reasons.push('Step id "' + steps[i].id + '" is duplicated.');
      ids[steps[i].id] = true;
      if (isUserStep(steps[i])) continue;
      if (!steps[i].agent_handle) reasons.push(labelOf(steps[i]) + ' needs an agent.');
      if (!String(steps[i].prompt || '').trim()) reasons.push(labelOf(steps[i]) + ' needs a prompt.');
      var th = Number(steps[i].timeout_hours);
      if (!Number.isFinite(th) || th <= 0) reasons.push(labelOf(steps[i]) + ' timeout must be a positive number.');
    }
    var seen = {};
    var incoming = {};
    var outgoing = {};
    for (var j = 0; j < steps.length; j++) { incoming[steps[j].id] = []; outgoing[steps[j].id] = []; }
    for (var k = 0; k < edges.length; k++) {
      var e = edges[k];
      var key = e.from_step_id + '->' + e.to_step_id;
      if (!ids[e.from_step_id] || !ids[e.to_step_id]) { reasons.push('A connection points at a step that no longer exists.'); continue; }
      if (seen[key]) { reasons.push('Duplicate connection.'); continue; }
      seen[key] = true;
      if (e.from_step_id === e.to_step_id) { reasons.push('A step cannot connect to itself.'); continue; }
      incoming[e.to_step_id].push(e.from_step_id);
      outgoing[e.from_step_id].push(e.to_step_id);
    }
    // Fan-in is allowed (spec §1): no single-input rule here.
    var colour = {};
    var cycle = false;
    function visit(id) {
      if (colour[id] === 1) { cycle = true; return; }
      if (colour[id] === 2) return;
      colour[id] = 1;
      var next = outgoing[id] || [];
      for (var n = 0; n < next.length; n++) visit(next[n]);
      colour[id] = 2;
    }
    for (var p = 0; p < steps.length; p++) visit(steps[p].id);
    if (cycle) reasons.push('Connections cannot form a loop.');
    // Start node + User node rules (showcase spec §1/§2, Mira's copy §7).
    if (steps.length && !cycle) {
      for (var u = 0; u < steps.length; u++) {
        if (isUserStep(steps[u]) && (outgoing[steps[u].id] || []).length) reasons.push('User is the end of the flow.');
      }
      var start = startId();
      if (!start) {
        for (var r0 = 0; r0 < steps.length; r0++) {
          if (!isUserStep(steps[r0]) && !(incoming[steps[r0].id] || []).length) { start = steps[r0].id; break; }
        }
      }
      var startStep = start && ids[start] ? stepById(start) : null;
      if (!startStep) {
        reasons.push('Choose a start step.');
      } else {
        if (isUserStep(startStep)) reasons.push("A User step can't be the start.");
        if ((incoming[start] || []).length) reasons.push("The start step can't have incoming connections.");
        var reach = reachableIds();
        for (var q = 0; q < steps.length; q++) {
          var st = steps[q];
          if (st.id === start) continue;
          var lab = labelOf(st);
          if (isUserStep(st) && !(incoming[st.id] || []).length) {
            reasons.push('"' + lab + '" needs at least one input.');
            continue;
          }
          if (!reach[st.id]) reasons.push('"' + lab + '" isn\\'t reachable from the start. Connect it or set it as start.');
        }
      }
    }
    return reasons;
  }
  function refreshValidation() {
    var reasons = validate();
    if (saveReasons) saveReasons.innerHTML = reasons.map(function (r) { return '<li>' + escHtml(r) + '</li>'; }).join('');
    if (saveBtn) saveBtn.disabled = reasons.length > 0;
    return reasons;
  }
  function computeDepthPositions() {
    var steps = flow.definition_json.steps;
    var edges = flow.definition_json.edges;
    var col = {};
    function depth(id, guard) {
      if (col[id] !== undefined) return col[id];
      if (guard > steps.length) return 0;
      var max = 0;
      for (var a = 0; a < steps.length; a++) {
        for (var b = 0; b < edges.length; b++) {
          if (edges[b].to_step_id === id && edges[b].from_step_id === steps[a].id) max = Math.max(max, depth(steps[a].id, guard + 1) + 1);
        }
      }
      col[id] = max;
      return max;
    }
    var rowByCol = {};
    var out = {};
    for (var k = 0; k < steps.length; k++) {
      var c = depth(steps[k].id, 0);
      var r = rowByCol[c] || 0;
      rowByCol[c] = r + 1;
      out[steps[k].id] = { x: 24 + c * 300, y: 64 + r * 150 };
    }
    return out;
  }
  function ensurePositions() {
    var depth = computeDepthPositions();
    for (var i = 0; i < flow.definition_json.steps.length; i++) {
      var id = flow.definition_json.steps[i].id;
      if (!positions[id]) positions[id] = depth[id] || { x: 24, y: 64 };
    }
  }
  function sizeCanvas() {
    if (!canvas) return;
    var wrap = canvas.parentNode;
    var maxX = 0, maxY = 0;
    for (var id in positions) {
      if (!Object.prototype.hasOwnProperty.call(positions, id) || !positions[id]) continue;
      maxX = Math.max(maxX, positions[id].x + CARD_W);
      maxY = Math.max(maxY, positions[id].y + CARD_H);
    }
    var contentW = Math.max(maxX + 64, 560);
    var contentH = Math.max(maxY + 64, 560);
    var wrapW = wrap && wrap.clientWidth ? wrap.clientWidth : 0;
    var bar = wrap && wrap.querySelector ? wrap.querySelector('.flows-view-bar') : null;
    var barH = bar ? (bar.offsetHeight || 0) : 0;
    var wrapH = (wrap && wrap.clientHeight ? wrap.clientHeight : 0) - barH;
    canvas.style.width = Math.max(wrapW, contentW) + 'px';
    canvas.style.height = Math.max(wrapH, contentH) + 'px';
  }
  function layoutPayload() {
    var out = {};
    for (var id in positions) {
      if (!Object.prototype.hasOwnProperty.call(positions, id) || !positions[id]) continue;
      if (!stepById(id)) continue;
      out[id] = { x: Math.round(positions[id].x), y: Math.round(positions[id].y) };
    }
    return out;
  }
  function showLayoutError(kind) {
    if (!layoutError) return;
    layoutError.innerHTML = '';
    if (!kind) { layoutError.hidden = true; return; }
    layoutError.hidden = false;
    var msg = document.createElement('span');
    msg.textContent = kind === 'too_large' ? 'Layout too large (max 16 KB).' : "Couldn't save layout.";
    layoutError.appendChild(msg);
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'flows-btn small';
    btn.textContent = kind === 'too_large' ? 'Reset layout' : 'Retry';
    btn.addEventListener('click', function () {
      if (kind === 'too_large') tidyUp();
      else saveLayout(true);
    });
    layoutError.appendChild(btn);
    if (canvasHint) canvasHint.hidden = true;
  }
  function saveLayout(now) {
    if (!layoutUrl || readOnly) return;
    if (layoutSaveTimer) { clearTimeout(layoutSaveTimer); layoutSaveTimer = null; }
    var run = function () {
      layoutSaveTimer = null;
      fetch(layoutUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
        credentials: 'same-origin',
        body: JSON.stringify({ _csrf: csrf, layout: layoutPayload() }),
      }).then(function (res) {
        if (res.ok) { showLayoutError(''); return; }
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (res.status === 413 && data && data.code === 'layout_too_large') showLayoutError('too_large');
          else showLayoutError('failed');
        });
      }).catch(function () { showLayoutError('failed'); });
    };
    if (now) run();
    else layoutSaveTimer = setTimeout(run, 400);
  }
  function tidyUp() {
    var fresh = computeDepthPositions();
    positions = {};
    for (var i = 0; i < flow.definition_json.steps.length; i++) {
      var id = flow.definition_json.steps[i].id;
      positions[id] = fresh[id] || { x: 24, y: 64 };
    }
    renderAll();
    saveLayout(true);
    announce('Steps rearranged.');
  }
  function renderPalette() {
    if (!paletteList) return;
    var q = String(searchInput && searchInput.value || '').trim().toLowerCase();
    var rows = paletteList.querySelectorAll('.flows-palette-row');
    var shown = 0;
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var hay = (row.getAttribute('data-agent-name') + ' ' + row.getAttribute('data-agent-role') + ' ' + row.getAttribute('data-agent-title') + ' ' + row.getAttribute('data-agent-handle')).toLowerCase();
      var match = !q || hay.indexOf(q) !== -1;
      row.hidden = !match;
      if (match) shown++;
    }
    var groups = paletteList.querySelectorAll('.flows-palette-group');
    for (var g = 0; g < groups.length; g++) {
      var group = groups[g];
      var next = group.nextElementSibling;
      var any = false;
      if (next) {
        var groupRows = next.querySelectorAll('.flows-palette-row');
        for (var r = 0; r < groupRows.length; r++) if (!groupRows[r].hidden) any = true;
      }
      group.hidden = !any;
      if (next) next.hidden = !any;
    }
    if (searchEmpty) {
      searchEmpty.hidden = shown > 0 || !q;
      if (!shown && q) {
        searchEmpty.innerHTML = 'No agents match &#39;' + escHtml(searchInput.value.trim()) + '&#39;. <button type="button" class="flows-btn small" data-clear-search>Clear</button>';
        var clearBtn = searchEmpty.querySelector('[data-clear-search]');
        if (clearBtn) clearBtn.addEventListener('click', function () { searchInput.value = ''; renderPalette(); searchInput.focus(); });
      }
    }
  }
  function stepCardHtml(step) {
    var label = labelOf(step);
    var isUser = isUserStep(step);
    var isStart = !isUser && startId() === step.id;
    var reach = reachableIds();
    var unreachable = !isStart && !reach[step.id];
    var agent = isUser ? null : agentFor(step.agent_handle);
    var conn = agent ? (agent.connected === true ? 'Connected' : agent.connected === false ? 'Not connected' : 'Connection unknown') : 'Agent no longer in this workspace';
    var warn = agent && agent.connected === false;
    var pos = positions[step.id] || { x: 24, y: 64 };
    var inCount = 0, outCount = 0;
    for (var i = 0; i < flow.definition_json.edges.length; i++) {
      var e = flow.definition_json.edges[i];
      if (e.to_step_id === step.id) inCount++;
      if (e.from_step_id === step.id) outCount++;
    }
    var classes = ['flows-step-card'];
    if (selectedStepId === step.id) classes.push('selected');
    if (isUser) classes.push('is-user');
    else if (isStart) classes.push('is-start');
    else classes.push('has-start-set');
    if (unreachable) classes.push('is-unreachable');
    if (warn) classes.push('disconnected');
    if (moveModeStepId === step.id) classes.push('move-mode');
    var aria = isUser ? ('Step: ' + label + ' (delivers to user)') : isStart ? ('Step: ' + label + ' (start)') : ('Step: ' + label);
    var ports = '';
    if (!readOnly) {
      if (!isStart) ports += '<button type="button" class="flows-port flows-port-in" data-port="in" data-step-id="' + escHtml(step.id) + '" aria-hidden="true" tabindex="-1"><span class="flows-port-count" data-count-in' + (inCount > 1 ? '' : ' hidden') + '>' + inCount + '</span></button>';
      if (!isUser) ports += '<button type="button" class="flows-port flows-port-out" data-port="out" data-step-id="' + escHtml(step.id) + '" aria-hidden="true" tabindex="-1"><span class="flows-port-count" data-count-out' + (outCount > 1 ? '' : ' hidden') + '>' + outCount + '</span></button>';
    }
    var flag = !readOnly && !isUser && !isStart
      ? '<button type="button" class="flows-start-set" data-set-start="' + escHtml(step.id) + '" aria-label="Set ' + escHtml(label) + ' as start" title="Set as start">' + FLAG_SVG + '</button>'
      : '';
    var pills = (isStart ? '<span class="flows-start-pill">START</span><span class="flows-start-entry" aria-hidden="true"></span>' : '') + (unreachable ? '<span class="flows-unreachable-pill">Not reachable</span>' : '');
    var inner = isUser
      ? '<span class="flows-step-card-top"><span class="flows-avatar user" aria-hidden="true">' + PERSON_SVG + '</span><span class="flows-step-title">' + escHtml(label) + '</span></span>' +
        '<span class="flows-user-badge">Delivers to user</span>' +
        '<span class="flows-user-note">Terminal step · no agent runs</span>'
      : '<span class="flows-step-card-top"><span class="flows-avatar" aria-hidden="true">' + escHtml(initials(step.agent_handle || label)) + '</span><span class="flows-step-title">' + escHtml(label) + '</span></span>' +
        '<span class="flows-step-meta' + (warn ? ' warn' : '') + '">' + escHtml(step.agent_handle || 'No agent') + ' · ' + escHtml(conn) + '</span>' +
        '<span class="flows-step-prompt">' + escHtml(step.prompt || 'No prompt yet.') + '</span>';
    return '<div class="' + classes.join(' ') + '" data-step-id="' + escHtml(step.id) + '" data-step-kind="' + (isUser ? 'user' : 'agent') + '"' + (isStart ? ' data-start="1"' : '') + ' style="left:' + pos.x + 'px;top:' + pos.y + 'px" tabindex="0" aria-label="' + escHtml(aria) + '">' + pills + inner + ports + flag + '</div>';
  }
  function edgeAnchors() {
    var steps = flow.definition_json.steps;
    var edges = flow.definition_json.edges;
    var order = {};
    for (var i = 0; i < steps.length; i++) order[steps[i].id] = i;
    var ins = {}, outs = {};
    for (var s = 0; s < steps.length; s++) { ins[steps[s].id] = []; outs[steps[s].id] = []; }
    for (var j = 0; j < edges.length; j++) {
      var e = edges[j];
      if (ins[e.to_step_id]) ins[e.to_step_id].push(e);
      if (outs[e.from_step_id]) outs[e.from_step_id].push(e);
    }
    for (var k = 0; k < steps.length; k++) {
      ins[steps[k].id].sort(function (a, b) { return (order[a.from_step_id] || 0) - (order[b.from_step_id] || 0); });
    }
    function slotY(baseY, index, total) {
      if (total <= 1) return baseY;
      var pitch = Math.min(10, 32 / Math.max(1, total - 1));
      return baseY + (index - (total - 1) / 2) * pitch;
    }
    var map = {};
    for (var m = 0; m < steps.length; m++) {
      var sid = steps[m].id;
      var pa = positions[sid] || { x: 24, y: 64 };
      var list = ins[sid];
      for (var n = 0; n < list.length; n++) {
        var ie = list[n];
        var pb = positions[ie.from_step_id] || { x: 24, y: 64 };
        var outList = outs[ie.from_step_id] || [];
        var outIdx = outList.indexOf(ie);
        map[ie.from_step_id + '->' + ie.to_step_id] = {
          x1: pb.x + CARD_W,
          y1: slotY(pb.y + CARD_CY, outIdx < 0 ? 0 : outIdx, outList.length),
          x2: pa.x,
          y2: slotY(pa.y + CARD_CY, n, list.length)
        };
      }
    }
    return map;
  }
  function edgePath(a) {
    var dx = Math.min(180, Math.max(48, Math.abs(a.x2 - a.x1) / 2));
    return 'M ' + a.x1 + ' ' + a.y1 + ' C ' + (a.x1 + dx) + ' ' + a.y1 + ', ' + (a.x2 - dx) + ' ' + a.y2 + ', ' + a.x2 + ' ' + a.y2;
  }
  function renderEdges() {
    if (!edgesSvg) return;
    var boxW = 560;
    var boxH = 560;
    for (var pid in positions) {
      if (!Object.prototype.hasOwnProperty.call(positions, pid) || !positions[pid]) continue;
      boxW = Math.max(boxW, positions[pid].x + CARD_W + 64);
      boxH = Math.max(boxH, positions[pid].y + CARD_H + 64);
    }
    edgesSvg.setAttribute('width', boxW);
    edgesSvg.setAttribute('height', boxH);
    edgesSvg.setAttribute('viewBox', '0 0 ' + boxW + ' ' + boxH);
    edgesSvg.setAttribute('preserveAspectRatio', 'none');
    var html = '<defs><marker id="flows-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#64748B"></path></marker></defs>';
    var anchors = edgeAnchors();
    for (var i = 0; i < flow.definition_json.edges.length; i++) {
      var e = flow.definition_json.edges[i];
      var a = anchors[e.from_step_id + '->' + e.to_step_id];
      if (!a) continue;
      var d = edgePath(a);
      var selected = selectedEdge && selectedEdge.from_step_id === e.from_step_id && selectedEdge.to_step_id === e.to_step_id;
      html += '<path class="flows-edge' + (selected ? ' selected' : '') + '" data-edge-from="' + escHtml(e.from_step_id) + '" data-edge-to="' + escHtml(e.to_step_id) + '" d="' + d + '" marker-end="url(#flows-arrow)"></path>';
      html += '<path class="flows-edge-hit" data-edge-hit data-edge-from="' + escHtml(e.from_step_id) + '" data-edge-to="' + escHtml(e.to_step_id) + '" d="' + d + '"></path>';
    }
    edgesSvg.innerHTML = html;
    var paths = edgesSvg.querySelectorAll('[data-edge-hit]');
    for (var p = 0; p < paths.length; p++) {
      (function (el) {
        el.addEventListener('click', function () {
          selectedEdge = { from_step_id: el.getAttribute('data-edge-from'), to_step_id: el.getAttribute('data-edge-to') };
          selectedStepId = null;
          renderAll();
        });
      })(paths[p]);
    }
  }
  function renderEdgeChip() {
    if (!canvas) return;
    var oldChip = canvas.querySelector('[data-edge-chip]');
    if (oldChip && oldChip.parentNode) oldChip.parentNode.removeChild(oldChip);
    if (!selectedEdge || readOnly) return;
    var fromId = selectedEdge.from_step_id;
    var toId = selectedEdge.to_step_id;
    var a = stepById(fromId), b = stepById(toId);
    if (!a || !b) return;
    var anchors = edgeAnchors()[fromId + '->' + toId];
    if (!anchors) return;
    var chip = document.createElement('div');
    chip.className = 'flows-edge-chip';
    chip.setAttribute('data-edge-chip', fromId + '->' + toId);
    chip.style.left = Math.round((anchors.x1 + anchors.x2) / 2) + 'px';
    chip.style.top = Math.round((anchors.y1 + anchors.y2) / 2) + 'px';
    var label = document.createElement('span');
    label.className = 'flows-edge-chip-label';
    label.textContent = labelOf(a) + ' → ' + labelOf(b);
    chip.appendChild(label);
    var remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = 'Remove';
    remove.setAttribute('aria-label', 'Remove connection from ' + labelOf(a) + ' to ' + labelOf(b));
    remove.addEventListener('click', function (ev) {
      ev.stopPropagation();
      removeEdge(fromId, toId);
      if (canvas) { try { canvas.focus(); } catch (err) {} }
    });
    chip.appendChild(remove);
    canvas.appendChild(chip);
  }
  function renderSteps() {
    if (!stepLayer) return;
    stepLayer.innerHTML = flow.definition_json.steps.map(stepCardHtml).join('');
    var cards = stepLayer.querySelectorAll('.flows-step-card');
    for (var i = 0; i < cards.length; i++) {
      (function (card) {
        card.addEventListener('click', function (ev) {
          if (suppressClick) { suppressClick = false; return; }
          if (ev.target && ev.target.closest && (ev.target.closest('.flows-port') || ev.target.closest('.flows-start-set'))) return;
          selectStep(card.getAttribute('data-step-id'));
        });
        card.addEventListener('pointerdown', function (ev) {
          if (readOnly) return;
          if (ev.button !== undefined && ev.button !== 0) return;
          if (ev.target && ev.target.closest && (ev.target.closest('.flows-port') || ev.target.closest('.flows-start-set'))) return;
          startCardDrag(card.getAttribute('data-step-id'), ev);
        });
        card.addEventListener('keydown', function (ev) {
          if (ev.target && ev.target.closest && ev.target.closest('button')) return;
          if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); selectStep(card.getAttribute('data-step-id')); return; }
          if (ev.key === 'Delete' || ev.key === 'Backspace') { ev.preventDefault(); deleteStep(card.getAttribute('data-step-id')); return; }
          var sid = card.getAttribute('data-step-id');
          if ((ev.key === 'm' || ev.key === 'M') && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
            ev.preventDefault();
            moveModeStepId = sid;
            renderAll();
            announce('Move mode. Use arrow keys to move ' + labelOf(stepById(sid)) + '. Escape to finish.');
            return;
          }
          if (moveModeStepId === sid && (ev.key === 'ArrowUp' || ev.key === 'ArrowDown' || ev.key === 'ArrowLeft' || ev.key === 'ArrowRight')) {
            ev.preventDefault();
            var stepSize = ev.shiftKey ? 32 : 8;
            var p = positions[sid] || { x: 24, y: 64 };
            if (ev.key === 'ArrowLeft') p.x = Math.max(CLAMP, p.x - stepSize);
            if (ev.key === 'ArrowRight') p.x += stepSize;
            if (ev.key === 'ArrowUp') p.y = Math.max(CLAMP, p.y - stepSize);
            if (ev.key === 'ArrowDown') p.y += stepSize;
            positions[sid] = { x: Math.max(CLAMP, p.x), y: Math.max(CLAMP, p.y) };
            renderAll();
            saveLayout();
            announce(labelOf(stepById(sid)) + ' moved.');
            return;
          }
          if (ev.key === 'Escape' && moveModeStepId) {
            ev.preventDefault();
            moveModeStepId = null;
            renderAll();
            announce('Move mode ended.');
          }
        });
      })(cards[i]);
    }
    var ports = stepLayer.querySelectorAll('.flows-port');
    for (var h = 0; h < ports.length; h++) {
      (function (port) {
        port.addEventListener('pointerdown', function (ev) {
          if (readOnly) return;
          ev.preventDefault();
          ev.stopPropagation();
          startConnect(port.getAttribute('data-step-id'), port.getAttribute('data-port'), ev);
        });
      })(ports[h]);
    }
    var flags = stepLayer.querySelectorAll('[data-set-start]');
    for (var f = 0; f < flags.length; f++) {
      (function (flagBtn) {
        flagBtn.addEventListener('click', function (ev) {
          ev.stopPropagation();
          requestSetStart(flagBtn.getAttribute('data-set-start'), flagBtn);
        });
      })(flags[f]);
    }
  }
  function connectionLists(stepId) {
    var steps = flow.definition_json.steps;
    var edges = flow.definition_json.edges;
    var inputs = [];
    for (var i = 0; i < steps.length; i++) {
      for (var j = 0; j < edges.length; j++) {
        if (edges[j].to_step_id === stepId && edges[j].from_step_id === steps[i].id) inputs.push(steps[i]);
      }
    }
    var outputs = [];
    for (var k = 0; k < edges.length; k++) {
      if (edges[k].from_step_id === stepId) {
        var t = stepById(edges[k].to_step_id);
        if (t) outputs.push(t);
      }
    }
    return { inputs: inputs, outputs: outputs };
  }
  function connectSuffix(err) {
    if (!err) return '';
    if (err === 'This would create a loop.') return ' — loop';
    if (err === 'That connection already exists.') return ' — connected';
    if (err === 'A step cannot connect to itself.') return ' — cannot connect to itself';
    if (err === "The start step can't have inputs.") return ' — start';
    if (err === 'User is the end of the flow.') return ' — end of flow';
    return '';
  }
  function addOptionsHtml(stepId, direction) {
    var steps = flow.definition_json.steps;
    var opts = '<option value="">Choose a step…</option>';
    var others = 0;
    for (var i = 0; i < steps.length; i++) {
      var s = steps[i];
      if (s.id === stepId) continue;
      others++;
      var err = direction === 'in' ? canConnect(s.id, stepId) : canConnect(stepId, s.id);
      opts += '<option value="' + escHtml(s.id) + '"' + (err ? ' disabled' : '') + '>' + escHtml(labelOf(s) + connectSuffix(err)) + '</option>';
    }
    return { html: opts, hasOthers: others > 0 };
  }
  function renderInspector() {
    if (!inspector) return;
    if (!selectedStepId) { inspector.hidden = true; return; }
    var step = stepById(selectedStepId);
    if (!step) { selectedStepId = null; inspector.hidden = true; return; }
    inspector.hidden = false;
    var isUser = isUserStep(step);
    var isStart = !isUser && startId() === step.id;
    var agent = isUser ? null : agentFor(step.agent_handle);
    var nameEl = inspector.querySelector('[data-inspector-agent-name]');
    var metaEl = inspector.querySelector('[data-inspector-agent-meta]');
    var avatarEl = inspector.querySelector('[data-inspector-avatar]');
    if (isUser) {
      if (avatarEl) { avatarEl.classList.add('user'); avatarEl.innerHTML = PERSON_SVG; }
      if (nameEl) nameEl.textContent = 'User';
      if (metaEl) metaEl.textContent = 'Delivers to user';
    } else {
      var display = agent ? (agent.display_name || step.agent_handle) : (step.agent_handle || 'No agent');
      if (avatarEl) { avatarEl.classList.remove('user'); avatarEl.textContent = initials(display); }
      if (nameEl) nameEl.textContent = display;
      if (metaEl) metaEl.textContent = agent ? (agent.connected === true ? 'Connected' : agent.connected === false ? 'Not connected' : 'Connection unknown') : 'Agent no longer in this workspace';
    }
    // Start step row (showcase spec §1, Mira's copy §7).
    var startHelp = inspector.querySelector('[data-start-row-help]');
    var startBtn = inspector.querySelector('[data-set-start-inspector]');
    if (startHelp) {
      if (isUser) startHelp.textContent = "User steps can't be the start.";
      else if (isStart) startHelp.innerHTML = '<span class="flows-start-pill">START</span> This step starts the flow.';
      else startHelp.textContent = 'Make this step the entry point.';
    }
    if (startBtn) {
      startBtn.hidden = isUser || isStart;
      startBtn.disabled = readOnly || isUser || isStart;
    }
    var fields = inspector.querySelectorAll('[data-field]');
    for (var fi = 0; fi < fields.length; fi++) {
      var fname = fields[fi].getAttribute('data-field');
      fields[fi].hidden = isUser && (fname === 'agent' || fname === 'prompt' || fname === 'timeout');
    }
    var userHelper = inspector.querySelector('[data-user-helper]');
    if (userHelper) userHelper.hidden = !isUser;
    var agentSel = inspector.querySelector('[data-step-agent]');
    if (agentSel) { agentSel.value = step.agent_handle || ''; agentSel.disabled = readOnly; }
    var nameIn = inspector.querySelector('[data-step-name]');
    if (nameIn) { if (document.activeElement !== nameIn) nameIn.value = step.name || ''; nameIn.disabled = readOnly; }
    var prompt = inspector.querySelector('[data-step-prompt]');
    if (prompt) { if (document.activeElement !== prompt) prompt.value = step.prompt || ''; prompt.disabled = readOnly; }
    var timeout = inspector.querySelector('[data-step-timeout]');
    if (timeout) { timeout.value = step.timeout_hours === undefined || step.timeout_hours === null ? 24 : step.timeout_hours; timeout.disabled = readOnly; }
    var delBtn = inspector.querySelector('[data-delete-step]');
    if (delBtn) delBtn.disabled = readOnly;
    var conns = connectionLists(step.id);
    var inCount = inspector.querySelector('[data-inputs-count]');
    if (inCount) inCount.textContent = '(' + conns.inputs.length + ')';
    var outCount = inspector.querySelector('[data-outputs-count]');
    if (outCount) outCount.textContent = '(' + conns.outputs.length + ')';
    var inList = inspector.querySelector('[data-inputs-list]');
    if (inList) inList.innerHTML = conns.inputs.map(function (s) {
      return '<li class="flows-conn-row"><span>' + escHtml(labelOf(s)) + '</span>' + (readOnly ? '' : '<button type="button" class="flows-conn-remove" data-remove-input="' + escHtml(s.id) + '" aria-label="Remove input from ' + escHtml(labelOf(s)) + '">×</button>') + '</li>';
    }).join('');
    var outList = inspector.querySelector('[data-outputs-list]');
    if (outList) outList.innerHTML = conns.outputs.map(function (s) {
      return '<li class="flows-conn-row"><span>' + escHtml(labelOf(s)) + '</span>' + (readOnly ? '' : '<button type="button" class="flows-conn-remove" data-remove-output="' + escHtml(s.id) + '" aria-label="Remove output to ' + escHtml(labelOf(s)) + '">×</button>') + '</li>';
    }).join('');
    var addIn = inspector.querySelector('[data-add-input]');
    var addOut = inspector.querySelector('[data-add-output]');
    var inOpts = addOptionsHtml(step.id, 'in');
    var outOpts = addOptionsHtml(step.id, 'out');
    if (addIn) {
      addIn.innerHTML = inOpts.html;
      addIn.value = '';
      addIn.hidden = readOnly || !inOpts.hasOthers;
    }
    if (addOut) {
      addOut.innerHTML = outOpts.html;
      addOut.value = '';
      addOut.hidden = readOnly || isUser || !outOpts.hasOthers;
    }
    var outputsHelp = inspector.querySelector('[data-outputs-help]');
    if (outputsHelp) outputsHelp.hidden = !isUser;
    var inHelp = inspector.querySelector('[data-inputs-help]');
    if (inHelp) {
      if (!inOpts.hasOthers) inHelp.textContent = 'Add another step to connect.';
      else if (!conns.inputs.length) inHelp.textContent = isUser ? 'User needs at least one input.' : 'No inputs. This step starts the flow.';
      else inHelp.textContent = 'All inputs are passed in this order.';
    }
  }
  function renderMobile() {
    if (!mobileSteps) return;
    if (!flow.definition_json.steps.length) { mobileSteps.innerHTML = '<div class="flows-empty">Drag an agent here to add the first step</div>'; return; }
    mobileSteps.innerHTML = flow.definition_json.steps.map(function (step, i) {
      if (isUserStep(step)) {
        return '<div class="flows-mobile-step is-user"><strong>' + (i + 1) + '. ' + escHtml(labelOf(step)) + '</strong><span class="flows-user-badge">Delivers to user</span><div class="meta">Terminal step · no agent runs</div></div>';
      }
      var isStart = startId() === step.id;
      return '<div class="flows-mobile-step' + (isStart ? ' is-start' : '') + '">' + (isStart ? '<span class="flows-start-pill">START</span>' : '') + '<strong>' + (i + 1) + '. ' + escHtml(labelOf(step)) + '</strong><div class="meta">' + escHtml(step.agent_handle || 'No agent') + '</div><div class="meta">' + escHtml(step.prompt || 'No prompt yet.') + '</div></div>';
    }).join('');
  }
  function renderListView() {
    if (!listViewEl || !listBody) return;
    if (!listViewOn) { listViewEl.hidden = true; return; }
    listViewEl.hidden = false;
    var steps = flow.definition_json.steps;
    listBody.innerHTML = steps.map(function (step) {
      var inputs = connectionLists(step.id).inputs.map(function (s) { return labelOf(s); });
      var isUser = isUserStep(step);
      var isStart = !isUser && startId() === step.id;
      var outgoing = isUser ? [] : flow.definition_json.edges.filter(function (e) { return e.from_step_id === step.id; }).map(function (e) {
        var t = stepById(e.to_step_id); return t ? labelOf(t) : '';
      }).filter(Boolean);
      var agentOpts = agents.map(function (a) {
        var h = a.agent_handle || '';
        return '<option value="' + escHtml(h) + '"' + (h === step.agent_handle ? ' selected' : '') + '>' + escHtml(a.display_name || h) + '</option>';
      }).join('');
      if (step.agent_handle && !agentFor(step.agent_handle)) {
        agentOpts = '<option value="' + escHtml(step.agent_handle) + '" selected>' + escHtml(step.agent_handle) + '</option>' + agentOpts;
      }
      var nameCell = '<td><input class="flows-input" type="text" data-list-field="name" value="' + escHtml(step.name || '') + '" aria-label="Step name"' + (readOnly ? ' disabled' : '') + '>' + (isStart ? ' <span class="flows-start-pill">START</span>' : '') + '</td>';
      var agentCell = isUser
        ? '<td class="flows-list-user">User · delivers to you</td>'
        : '<td><select class="flows-select" data-list-field="agent" aria-label="Agent"' + (readOnly ? ' disabled' : '') + '>' + agentOpts + '</select></td>';
      var promptCell = isUser
        ? '<td>—</td>'
        : '<td><textarea class="flows-textarea" data-list-field="prompt" aria-label="Prompt"' + (readOnly ? ' disabled' : '') + '>' + escHtml(step.prompt || '') + '</textarea></td>';
      return '<tr data-list-step-id="' + escHtml(step.id) + '" data-list-kind="' + (isUser ? 'user' : 'agent') + '">' +
        nameCell + agentCell + promptCell +
        '<td><button type="button" class="flows-list-conn" data-list-connections="' + escHtml(step.id) + '" aria-label="Connections for ' + escHtml(labelOf(step)) + '">' + escHtml(inputs.length ? inputs.join(', ') : '—') + '</button></td>' +
        '<td>' + escHtml(outgoing.length ? outgoing.join(', ') : '—') + '</td>' +
        '</tr>';
    }).join('');
  }
  function renderAll() {
    ensurePositions();
    sizeCanvas();
    renderSteps();
    renderEdges();
    renderEdgeChip();
    renderInspector();
    renderMobile();
    renderListView();
    if (canvasEmpty) canvasEmpty.hidden = flow.definition_json.steps.length > 0;
    if (canvasHint) canvasHint.hidden = flow.definition_json.edges.length > 0 || (layoutError && !layoutError.hidden);
    if (tidyBtn) tidyBtn.disabled = flow.definition_json.steps.length < 2;
    refreshValidation();
    updateSaveState();
    updateAskEnabled();
    if (moveModeStepId && stepLayer) {
      var mc = stepLayer.querySelector('[data-step-id="' + moveModeStepId + '"]');
      if (mc) { try { mc.focus(); } catch (e) {} }
    }
  }
  function selectStep(id) {
    selectedStepId = id;
    selectedEdge = null;
    renderAll();
    var prompt = inspector && inspector.querySelector('[data-step-prompt]');
    if (prompt) { try { prompt.focus(); } catch (e) {} }
  }
  function nextFreePosition() {
    if (selectedStepId && positions[selectedStepId]) {
      var sel = positions[selectedStepId];
      return { x: sel.x + 300, y: sel.y };
    }
    var maxX = 0;
    var maxY = 0;
    for (var i = 0; i < flow.definition_json.steps.length; i++) {
      var p = positions[flow.definition_json.steps[i].id];
      if (p) { maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y); }
    }
    if (!flow.definition_json.steps.length) return { x: 24, y: 64 };
    var last = flow.definition_json.steps[flow.definition_json.steps.length - 1];
    var lp = positions[last.id] || { x: 24, y: 64 };
    return { x: lp.x + 300, y: lp.y };
  }
  function addStep(handle, opts) {
    opts = opts || {};
    if (!handle) return;
    var isUserAdd = handle === '__user__' || opts.kind === 'user';
    if (isUserAdd) {
      // A flow can never start as a lone User step (Mira §2: row disabled until an agent step exists).
      var hasAgent = false;
      for (var ai = 0; ai < flow.definition_json.steps.length; ai++) if (!isUserStep(flow.definition_json.steps[ai])) hasAgent = true;
      if (!hasAgent) return;
    }
    var agent = isUserAdd ? null : agentFor(handle);
    var display = isUserAdd ? 'User' : (agent ? (agent.display_name || handle) : handle);
    var id = 'stp_' + Date.now().toString(36) + '_' + (++seq);
    var pos = opts.position || nextFreePosition();
    positions[id] = { x: Math.max(16, Math.round(pos.x)), y: Math.max(16, Math.round(pos.y)) };
    if (isUserAdd) {
      flow.definition_json.steps.push({ id: id, kind: 'user', name: 'User' });
    } else {
      flow.definition_json.steps.push({ id: id, kind: 'agent', name: '', agent_handle: handle, prompt: '', timeout_hours: 24 });
      if (!flow.definition_json.start_step_id) flow.definition_json.start_step_id = id;
      if (!flow.runner_agent) {
        flow.runner_agent = handle;
        if (runnerSelect) runnerSelect.value = handle;
      }
    }
    selectedStepId = id;
    selectedEdge = null;
    markDirty();
    renderAll();
    saveLayout(true);
    var focusEl = inspector && inspector.querySelector(isUserAdd ? '[data-step-name]' : '[data-step-prompt]');
    if (focusEl) { try { focusEl.focus(); } catch (e) {} }
    announce(display + ' added.');
  }
  function deleteStep(id) {
    var step = stepById(id);
    if (!step) return;
    var downstream = 0;
    for (var i = 0; i < flow.definition_json.edges.length; i++) if (flow.definition_json.edges[i].from_step_id === id) downstream++;
    if (downstream > 0 && !window.confirm('Delete "' + labelOf(step) + '"? ' + downstream + ' step' + (downstream === 1 ? '' : 's') + ' will lose their input.')) return;
    flow.definition_json.steps = flow.definition_json.steps.filter(function (s) { return s.id !== id; });
    flow.definition_json.edges = flow.definition_json.edges.filter(function (e) { return e.from_step_id !== id && e.to_step_id !== id; });
    delete positions[id];
    if (selectedStepId === id) selectedStepId = null;
    if (selectedEdge && (selectedEdge.from_step_id === id || selectedEdge.to_step_id === id)) selectedEdge = null;
    if (flow.runner_agent === step.agent_handle && !flow.definition_json.steps.some(function (s) { return s.agent_handle === flow.runner_agent; })) {
      flow.runner_agent = flow.definition_json.steps.length ? flow.definition_json.steps[0].agent_handle : '';
      if (runnerSelect) runnerSelect.value = flow.runner_agent;
    }
    // Deleting the start: pick the first remaining zero-input agent step; else clear start.
    if (flow.definition_json.start_step_id === id || !flow.definition_json.start_step_id) {
      var remaining = flow.definition_json.steps;
      var inc = {};
      for (var ri = 0; ri < remaining.length; ri++) inc[remaining[ri].id] = 0;
      for (var ei = 0; ei < flow.definition_json.edges.length; ei++) {
        var ed = flow.definition_json.edges[ei];
        if (inc[ed.to_step_id] !== undefined) inc[ed.to_step_id]++;
      }
      var nextStart = null;
      for (var ni = 0; ni < remaining.length; ni++) {
        if (!isUserStep(remaining[ni]) && inc[remaining[ni].id] === 0) { nextStart = remaining[ni].id; break; }
      }
      flow.definition_json.start_step_id = nextStart;
    }
    markDirty();
    renderAll();
    saveLayout(true);
    announce(labelOf(step) + ' deleted.');
  }
  function removeEdge(fromId, toId) {
    var before = flow.definition_json.edges.length;
    flow.definition_json.edges = flow.definition_json.edges.filter(function (e) {
      return !(e.from_step_id === fromId && e.to_step_id === toId);
    });
    if (flow.definition_json.edges.length === before) return;
    if (selectedEdge && selectedEdge.from_step_id === fromId && selectedEdge.to_step_id === toId) selectedEdge = null;
    showConnectError('');
    markDirty();
    renderAll();
    announce('Connection removed.');
  }
  function addConnection(fromId, toId) {
    var err = canConnect(fromId, toId);
    if (err) { showConnectError(err); return; }
    flow.definition_json.edges.push({ from_step_id: fromId, to_step_id: toId });
    showConnectError('');
    markDirty();
    renderAll();
    announce('Connected ' + labelOf(stepById(fromId)) + ' to ' + labelOf(stepById(toId)) + '.');
  }
  function canConnect(fromId, toId) {
    if (fromId === toId) return 'A step cannot connect to itself.';
    for (var i = 0; i < flow.definition_json.edges.length; i++) {
      var e = flow.definition_json.edges[i];
      if (e.from_step_id === fromId && e.to_step_id === toId) return 'That connection already exists.';
    }
    if (toId === flow.definition_json.start_step_id) return "The start step can't have inputs.";
    var fromStep = stepById(fromId);
    if (fromStep && isUserStep(fromStep)) return 'User is the end of the flow.';
    // cycle check: adding from->to creates a cycle if to reaches from.
    var stack = [toId];
    var seen = {};
    while (stack.length) {
      var cur = stack.pop();
      if (cur === fromId) return 'This would create a loop.';
      if (seen[cur]) continue;
      seen[cur] = true;
      for (var j = 0; j < flow.definition_json.edges.length; j++) {
        if (flow.definition_json.edges[j].from_step_id === cur) stack.push(flow.definition_json.edges[j].to_step_id);
      }
    }
    return null;
  }
  function showConnectError(msg) {
    if (!connectError) return;
    connectError.textContent = msg || '';
    connectError.hidden = !msg;
    if (msg) announce(msg);
  }
  function startCardDrag(id, ev) {
    showConnectError('');
    var startX = ev.clientX;
    var startY = ev.clientY;
    var orig = positions[id] || { x: 24, y: 64 };
    var origX = orig.x;
    var origY = orig.y;
    var moved = false;
    var card = stepLayer ? stepLayer.querySelector('.flows-step-card[data-step-id="' + id + '"]') : null;
    function move(e) {
      var dx = e.clientX - startX;
      var dy = e.clientY - startY;
      if (!moved && Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
      if (!moved) {
        moved = true;
        if (card) card.classList.add('dragging');
      }
      var nx = Math.max(CLAMP, Math.round((origX + dx) / SNAP) * SNAP);
      var ny = Math.max(CLAMP, Math.round((origY + dy) / SNAP) * SNAP);
      positions[id] = { x: nx, y: ny };
      if (card) { card.style.left = nx + 'px'; card.style.top = ny + 'px'; }
      renderEdges();
      renderEdgeChip();
      sizeCanvas();
    }
    function cleanup() {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('keydown', key);
    }
    function up() {
      cleanup();
      if (!moved) return;
      if (card) card.classList.remove('dragging');
      saveLayout(true);
      suppressClick = true;
      window.setTimeout(function () { suppressClick = false; }, 0);
      if (card) { try { card.focus(); } catch (err) {} }
    }
    function key(e) {
      if (e.key !== 'Escape') return;
      cleanup();
      positions[id] = { x: origX, y: origY };
      if (card) {
        card.classList.remove('dragging');
        card.style.left = origX + 'px';
        card.style.top = origY + 'px';
        try { card.focus(); } catch (err) {}
      }
      suppressClick = true;
      window.setTimeout(function () { suppressClick = false; }, 0);
      renderEdges();
      renderEdgeChip();
      sizeCanvas();
    }
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('keydown', key);
  }
  function startConnect(stepId, port, ev) {
    showConnectError('');
    var canvasRect = canvas.getBoundingClientRect();
    var steps = flow.definition_json.steps;
    var reasons = {};
    for (var i = 0; i < steps.length; i++) {
      var sid = steps[i].id;
      if (sid === stepId) continue;
      var from = port === 'in' ? sid : stepId;
      var to = port === 'in' ? stepId : sid;
      reasons[sid] = canConnect(from, to);
    }
    var startPos = positions[stepId] || { x: 24, y: 64 };
    var x1 = port === 'in' ? startPos.x : startPos.x + CARD_W;
    var y1 = startPos.y + CARD_CY;
    var ghost = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    ghost.setAttribute('class', 'flows-edge-ghost');
    ghost.setAttribute('marker-end', 'url(#flows-arrow)');
    edgesSvg.appendChild(ghost);
    var cards = stepLayer ? stepLayer.querySelectorAll('.flows-step-card') : [];
    for (var c = 0; c < cards.length; c++) {
      var cid = cards[c].getAttribute('data-step-id');
      if (cid === stepId) continue;
      if (reasons[cid]) cards[c].classList.add('drop-no');
      else cards[c].classList.add('drop-ok');
    }
    var hoverCard = null;
    function clearHover() {
      if (!hoverCard) return;
      var p = hoverCard.querySelector('.flows-port');
      if (p) p.classList.remove('valid', 'invalid');
      hoverCard = null;
    }
    function canvasPoint(e) {
      return { x: e.clientX - canvasRect.left + canvas.scrollLeft, y: e.clientY - canvasRect.top + canvas.scrollTop };
    }
    function setGhost(x, y) {
      var dx = Math.min(180, Math.max(48, Math.abs(x - x1) / 2));
      ghost.setAttribute('d', 'M ' + x1 + ' ' + y1 + ' C ' + (x1 + dx) + ' ' + y1 + ', ' + (x - dx) + ' ' + y + ', ' + x + ' ' + y);
    }
    function move(e) {
      var pt = canvasPoint(e);
      setGhost(pt.x, pt.y);
      var el = document.elementFromPoint(e.clientX, e.clientY);
      var card = el && el.closest ? el.closest('.flows-step-card') : null;
      if (card === hoverCard) return;
      clearHover();
      if (!card) { showConnectError(''); return; }
      hoverCard = card;
      var cid = card.getAttribute('data-step-id');
      var reason = cid === stepId ? 'A step cannot connect to itself.' : reasons[cid];
      var portEl = card.querySelector(port === 'in' ? '.flows-port-out' : '.flows-port-in');
      if (reason) {
        if (portEl) portEl.classList.add('invalid');
        showConnectError(reason);
      } else {
        if (portEl) portEl.classList.add('valid');
        showConnectError('');
      }
    }
    function cleanup() {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('keydown', key);
      if (ghost.parentNode) ghost.parentNode.removeChild(ghost);
      clearHover();
      for (var c2 = 0; c2 < cards.length; c2++) cards[c2].classList.remove('drop-ok', 'drop-no');
    }
    function up(e) {
      var el = document.elementFromPoint(e.clientX, e.clientY);
      var card = el && el.closest ? el.closest('.flows-step-card') : null;
      cleanup();
      if (!card) { showConnectError(''); return; }
      var cid = card.getAttribute('data-step-id');
      var fromId = port === 'in' ? cid : stepId;
      var toId = port === 'in' ? stepId : cid;
      var err = canConnect(fromId, toId);
      if (err) { showConnectError(err); return; }
      flow.definition_json.edges.push({ from_step_id: fromId, to_step_id: toId });
      selectedEdge = { from_step_id: fromId, to_step_id: toId };
      selectedStepId = null;
      showConnectError('');
      markDirty();
      renderAll();
      announce('Connected ' + labelOf(stepById(fromId)) + ' to ' + labelOf(stepById(toId)) + '.');
    }
    function key(e) {
      if (e.key !== 'Escape') return;
      cleanup();
      showConnectError('');
    }
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('keydown', key);
  }

  // Set as start (showcase spec §1): confirm when the step has incoming edges.
  function requestSetStart(id, trigger) {
    if (readOnly) return;
    var step = stepById(id);
    if (!step || isUserStep(step) || startId() === id) return;
    var inc = incomingEdges(id);
    if (!inc.length) { applySetStart(id); return; }
    pendingStartId = id;
    startDialogTrigger = trigger || null;
    var name = labelOf(step);
    var title = setStartDialog && setStartDialog.querySelector('[data-set-start-title]');
    var bodyEl = setStartDialog && setStartDialog.querySelector('[data-set-start-body]');
    if (title) title.textContent = 'Set "' + name + '" as start?';
    if (bodyEl) {
      bodyEl.textContent = inc.length === 1
        ? '"' + name + '" has 1 incoming connection. It\\'ll be removed, and any steps that depended on it may become unreachable.'
        : '"' + name + '" has ' + inc.length + ' incoming connections. They\\'ll be removed, and any steps that depended on it may become unreachable.';
    }
    if (setStartDialog) {
      setStartDialog.hidden = false;
      var okBtn = setStartDialog.querySelector('[data-set-start-confirm]');
      if (okBtn) { try { okBtn.focus(); } catch (e) {} }
    }
  }
  function applySetStart(id) {
    var step = stepById(id);
    if (!step) return;
    flow.definition_json.edges = flow.definition_json.edges.filter(function (e) { return e.to_step_id !== id; });
    flow.definition_json.start_step_id = id;
    markDirty();
    renderAll();
    announce(labelOf(step) + ' is now the start step.');
  }
  function closeSetStartDialog() {
    if (!setStartDialog) return;
    setStartDialog.hidden = true;
    pendingStartId = null;
    if (startDialogTrigger && startDialogTrigger.focus) { try { startDialogTrigger.focus(); } catch (e) {} }
    startDialogTrigger = null;
  }

  // Public toggle (showcase spec §3): Private/Public button + publish/public-link dialogs.
  function paintVisibility(isPublic) {
    if (!visibilityBtn) return;
    visibilityBtn.classList.toggle('is-public', isPublic);
    visibilityBtn.innerHTML = isPublic ? GLOBE_SVG + ' Public' : LOCK_SVG + ' Private';
  }
  function postVisibility(value) {
    return fetch(state.visibilityUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      credentials: 'same-origin',
      body: JSON.stringify({ _csrf: csrf, is_public: value }),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) { return { ok: res.ok, status: res.status, data: data }; });
    });
  }
  function openPublicDialog() {
    if (!publicDialog) return;
    var unpubErr = publicDialog.querySelector('[data-unpublish-error]');
    if (unpubErr) unpubErr.hidden = true;
    publicDialog.hidden = false;
    var closeBtn = publicDialog.querySelector('[data-public-close]');
    if (closeBtn) { try { closeBtn.focus(); } catch (e) {} }
  }
  if (visibilityBtn) {
    visibilityBtn.addEventListener('click', function () {
      if (readOnly || visibilityBtn.disabled) return;
      if (state.isPublic) { openPublicDialog(); return; }
      if (!publishDialog) return;
      var errEl = publishDialog.querySelector('[data-publish-error]');
      if (errEl) errEl.hidden = true;
      var title = publishDialog.querySelector('[data-publish-title]');
      if (title) title.textContent = 'Publish "' + (flow.name || 'this flow') + '"?';
      publishDialog.hidden = false;
      var okBtn = publishDialog.querySelector('[data-publish-confirm]');
      if (okBtn) { okBtn.disabled = false; okBtn.textContent = 'Publish flow'; try { okBtn.focus(); } catch (e) {} }
    });
  }
  if (publishDialog) {
    var publishCancel = publishDialog.querySelector('[data-publish-cancel]');
    if (publishCancel) publishCancel.addEventListener('click', function () {
      publishDialog.hidden = true;
      if (visibilityBtn) { try { visibilityBtn.focus(); } catch (e) {} }
    });
    var publishConfirm = publishDialog.querySelector('[data-publish-confirm]');
    if (publishConfirm) publishConfirm.addEventListener('click', function () {
      var errEl = publishDialog.querySelector('[data-publish-error]');
      if (errEl) errEl.hidden = true;
      publishConfirm.disabled = true;
      publishConfirm.textContent = 'Publishing…';
      postVisibility(true).then(function (result) {
        if (!result.ok) throw new Error('publish failed');
        state.isPublic = true;
        flow.is_public = true;
        paintVisibility(true);
        publishDialog.hidden = true;
        publishConfirm.disabled = false;
        publishConfirm.textContent = 'Publish flow';
        announce('Flow is public.');
        openPublicDialog();
      }).catch(function () {
        if (errEl) errEl.hidden = false;
        publishConfirm.disabled = false;
        publishConfirm.textContent = 'Publish flow';
      });
    });
  }
  if (publicDialog) {
    var publicClose = publicDialog.querySelector('[data-public-close]');
    if (publicClose) publicClose.addEventListener('click', function () {
      publicDialog.hidden = true;
      if (visibilityBtn) { try { visibilityBtn.focus(); } catch (e) {} }
    });
    var copyLink = publicDialog.querySelector('[data-copy-public-link]');
    if (copyLink) copyLink.addEventListener('click', function () {
      var url = state.publicUrl || '';
      function done() {
        copyLink.textContent = 'Link copied.';
        window.setTimeout(function () { copyLink.textContent = 'Copy link'; }, 2000);
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(done, function () { done(); });
      } else {
        var input = publicDialog.querySelector('[data-public-url]');
        if (input) { input.select(); try { document.execCommand('copy'); } catch (e) {} }
        done();
      }
    });
    var makePrivate = publicDialog.querySelector('[data-make-private]');
    if (makePrivate) makePrivate.addEventListener('click', function () {
      var errEl = publicDialog.querySelector('[data-unpublish-error]');
      if (errEl) errEl.hidden = true;
      makePrivate.disabled = true;
      postVisibility(false).then(function (result) {
        if (!result.ok) throw new Error('unpublish failed');
        state.isPublic = false;
        flow.is_public = false;
        paintVisibility(false);
        makePrivate.disabled = false;
        publicDialog.hidden = true;
        announce('Flow is private. The public link no longer works.');
        if (visibilityBtn) { try { visibilityBtn.focus(); } catch (e) {} }
      }).catch(function () {
        makePrivate.disabled = false;
        if (errEl) errEl.hidden = false;
      });
    });
  }

  // Palette interactions.
  var paletteRows = root.querySelectorAll('.flows-palette-row');
  for (var pr = 0; pr < paletteRows.length; pr++) {
    (function (row) {
      row.addEventListener('click', function () {
        if (row.hasAttribute('data-add-user-step')) addStep('__user__');
        else addStep(row.getAttribute('data-agent-handle'));
      });
      row.addEventListener('dragstart', function (ev) {
        if (ev.dataTransfer) {
          ev.dataTransfer.setData('text/plain', row.hasAttribute('data-add-user-step') ? '__user__' : row.getAttribute('data-agent-handle'));
          ev.dataTransfer.effectAllowed = 'copy';
        }
      });
    })(paletteRows[pr]);
  }
  if (searchInput) searchInput.addEventListener('input', renderPalette);
  var clearSearch = document.querySelector('[data-clear-search]');
  if (clearSearch) clearSearch.addEventListener('click', function () {
    if (searchInput) { searchInput.value = ''; renderPalette(); searchInput.focus(); }
  });
  function firstVisibleAgent() {
    for (var i = 0; i < paletteRows.length; i++) {
      if (!paletteRows[i].hidden) return paletteRows[i].getAttribute('data-agent-handle');
    }
    return paletteRows.length ? paletteRows[0].getAttribute('data-agent-handle') : '';
  }
  var addStepButtons = document.querySelectorAll('[data-add-step]');
  for (var ab = 0; ab < addStepButtons.length; ab++) {
    addStepButtons[ab].addEventListener('click', function () {
      var handle = firstVisibleAgent();
      if (handle) addStep(handle);
    });
  }
  // Tidy up: confirm, reset positions to the depth layout, save.
  if (tidyBtn && tidyDialog) {
    tidyBtn.addEventListener('click', function () {
      if (flow.definition_json.steps.length < 2) return;
      tidyDialog.hidden = false;
      var okBtn = tidyDialog.querySelector('[data-tidy-confirm]');
      if (okBtn) { try { okBtn.focus(); } catch (err) {} }
    });
    var tidyConfirm = tidyDialog.querySelector('[data-tidy-confirm]');
    if (tidyConfirm) tidyConfirm.addEventListener('click', function () {
      tidyDialog.hidden = true;
      tidyUp();
      if (tidyBtn) { try { tidyBtn.focus(); } catch (err) {} }
    });
    var tidyCancel = tidyDialog.querySelector('[data-tidy-cancel]');
    if (tidyCancel) tidyCancel.addEventListener('click', function () {
      tidyDialog.hidden = true;
      if (tidyBtn) { try { tidyBtn.focus(); } catch (err) {} }
    });
    tidyDialog.addEventListener('click', function (ev) {
      if (ev.target !== tidyDialog) return;
      tidyDialog.hidden = true;
      if (tidyBtn) { try { tidyBtn.focus(); } catch (err) {} }
    });
  }
  document.addEventListener('keydown', function (ev) {
    if (ev.key !== 'Delete' && ev.key !== 'Backspace') return;
    if (!selectedEdge) return;
    var target = ev.target;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
    if (target && target.closest && target.closest('.flows-step-card')) return;
    ev.preventDefault();
    removeEdge(selectedEdge.from_step_id, selectedEdge.to_step_id);
  });
  if (canvas) {
    canvas.addEventListener('click', function (ev) {
      var t = ev.target;
      if (t === canvas || t === stepLayer || (t && t.classList && t.classList.contains('flows-edges'))) {
        if (selectedEdge) { selectedEdge = null; renderAll(); }
      }
    });
    canvas.addEventListener('dragover', function (ev) { ev.preventDefault(); });
    canvas.addEventListener('drop', function (ev) {
      ev.preventDefault();
      var handle = ev.dataTransfer ? ev.dataTransfer.getData('text/plain') : '';
      if (!handle) return;
      var rect = canvas.getBoundingClientRect();
      addStep(handle, { position: { x: ev.clientX - rect.left + canvas.scrollLeft - 132, y: ev.clientY - rect.top + canvas.scrollTop - 56 }, kind: handle === '__user__' ? 'user' : 'agent' });
    });
  }

  // Inspector fields.
  if (inspector) {
    var closeBtn = inspector.querySelector('[data-close-inspector]');
    if (closeBtn) closeBtn.addEventListener('click', function () { selectedStepId = null; renderAll(); });
    var agentSel = inspector.querySelector('[data-step-agent]');
    if (agentSel) agentSel.addEventListener('change', function () {
      var step = stepById(selectedStepId); if (!step) return;
      step.agent_handle = agentSel.value;
      if (!flow.runner_agent) { flow.runner_agent = step.agent_handle; if (runnerSelect) runnerSelect.value = flow.runner_agent; }
      markDirty(); renderAll();
    });
    var nameIn = inspector.querySelector('[data-step-name]');
    if (nameIn) nameIn.addEventListener('input', function () {
      var step = stepById(selectedStepId); if (!step) return;
      step.name = nameIn.value; markDirty(); renderAll();
    });
    var promptIn = inspector.querySelector('[data-step-prompt]');
    if (promptIn) promptIn.addEventListener('input', function () {
      var step = stepById(selectedStepId); if (!step) return;
      step.prompt = promptIn.value; markDirty(); renderAll();
    });
    var timeoutIn = inspector.querySelector('[data-step-timeout]');
    if (timeoutIn) timeoutIn.addEventListener('input', function () {
      var step = stepById(selectedStepId); if (!step) return;
      step.timeout_hours = Number(timeoutIn.value);
      markDirty(); refreshValidation();
    });
    var connsEl = inspector.querySelector('[data-connections]');
    if (connsEl) connsEl.addEventListener('click', function (ev) {
      var btn = ev.target && ev.target.closest ? ev.target.closest('[data-remove-input], [data-remove-output]') : null;
      if (!btn || !selectedStepId) return;
      var inId = btn.getAttribute('data-remove-input');
      var outId = btn.getAttribute('data-remove-output');
      if (inId) removeEdge(inId, selectedStepId);
      else if (outId) removeEdge(selectedStepId, outId);
      var addSel = inspector.querySelector('[data-add-input]');
      if (addSel) { try { addSel.focus(); } catch (err) {} }
    });
    var addInputSel = inspector.querySelector('[data-add-input]');
    if (addInputSel) addInputSel.addEventListener('change', function () {
      if (!selectedStepId || !addInputSel.value) return;
      addConnection(addInputSel.value, selectedStepId);
    });
    var addOutputSel = inspector.querySelector('[data-add-output]');
    if (addOutputSel) addOutputSel.addEventListener('change', function () {
      if (!selectedStepId || !addOutputSel.value) return;
      addConnection(selectedStepId, addOutputSel.value);
    });
    var delBtn = inspector.querySelector('[data-delete-step]');
    if (delBtn) delBtn.addEventListener('click', function () { if (selectedStepId) deleteStep(selectedStepId); });
    var startBtn = inspector.querySelector('[data-set-start-inspector]');
    if (startBtn) startBtn.addEventListener('click', function () {
      if (!selectedStepId) return;
      requestSetStart(selectedStepId, startBtn);
    });
  }
  // Set-as-start confirm dialog.
  if (setStartDialog) {
    var ssConfirm = setStartDialog.querySelector('[data-set-start-confirm]');
    if (ssConfirm) ssConfirm.addEventListener('click', function () {
      var id = pendingStartId;
      setStartDialog.hidden = true;
      pendingStartId = null;
      startDialogTrigger = null;
      if (id) applySetStart(id);
      var card = id && stepLayer ? stepLayer.querySelector('.flows-step-card[data-step-id="' + id + '"]') : null;
      if (card) { try { card.focus(); } catch (e) {} }
    });
    var ssCancel = setStartDialog.querySelector('[data-set-start-cancel]');
    if (ssCancel) ssCancel.addEventListener('click', closeSetStartDialog);
    setStartDialog.addEventListener('click', function (ev) { if (ev.target === setStartDialog) closeSetStartDialog(); });
  }
  if (nameInput) nameInput.addEventListener('input', function () { flow.name = nameInput.value; markDirty(); refreshValidation(); });
  if (runnerSelect) runnerSelect.addEventListener('change', function () { flow.runner_agent = runnerSelect.value; markDirty(); refreshValidation(); });

  window.addEventListener('beforeunload', function (ev) {
    if (!dirty) return;
    ev.preventDefault();
    ev.returnValue = '';
  });
  document.addEventListener('click', function (ev) {
    if (!dirty) return;
    var target = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
    if (!target) return;
    if (target.target === '_blank' || target.hasAttribute('download')) return;
    var href = target.getAttribute('href') || '';
    if (!href || href.charAt(0) === '#' || href.indexOf('javascript:') === 0) return;
    if (!window.confirm('You have unsaved changes. Leave without saving?')) ev.preventDefault();
  });

  if (saveBtn) saveBtn.addEventListener('click', function () {
    var reasons = refreshValidation();
    if (reasons.length) return;
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';
    fetch(saveUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ _csrf: csrf, flow: { name: flow.name, goal_id: flow.goal_id, description: flow.description, runner_agent: flow.runner_agent, definition_json: flow.definition_json } }),
    }).then(function (res) {
      if (!res.ok) throw new Error('save failed');
      return res.json();
    }).then(function (data) {
      dirty = false;
      state.savedAt = data.saved_at || new Date().toISOString();
      flow.version = data.version || flow.version;
      saveLayout(true);
      if (data.flow) { state.flow = data.flow; }
      state.canAsk = flow.definition_json.steps.length > 0 && !state.runningExecutionId && !(state.requests || []).some(function (r) { return r.status === 'open'; });
      state.askReason = !state.canAsk ? (state.runningExecutionId ? 'A run is in progress.' : 'A request is already open. Waiting for the agent.') : '';
      state.stepCount = flow.definition_json.steps.length;
      saveBtn.textContent = 'Save';
      saveBtn.disabled = false;
      updateSaveState();
      updateAskEnabled();
      var oldSaveError = document.querySelector('[data-save-error]');
      if (oldSaveError) oldSaveError.remove();
      announce('Saved.');
    }).catch(function () {
      saveBtn.textContent = 'Save';
      saveBtn.disabled = false;
      var existing = document.querySelector('[data-save-error]');
      if (existing) existing.remove();
      var banner = document.createElement('div');
      banner.className = 'flows-banner err';
      banner.setAttribute('role', 'alert');
      banner.setAttribute('data-save-error', '1');
      banner.textContent = 'Could not save. Your changes are still here.';
      var retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'flows-btn small';
      retry.textContent = 'Retry';
      retry.addEventListener('click', function () { banner.remove(); saveBtn.click(); });
      banner.appendChild(document.createTextNode(' '));
      banner.appendChild(retry);
      var head = document.querySelector('.flows-editor-header');
      if (head && head.parentNode) head.parentNode.insertBefore(banner, head.nextSibling);
    });
  });

  var deleteFlowBtn = document.querySelector('[data-delete-flow]');
  if (deleteFlowBtn) deleteFlowBtn.addEventListener('click', function (ev) {
    var msg = 'Delete "' + (flow.name || 'Untitled flow') + '"? Your agent may finish the current run. Its schedule registration will be revoked. Run history is kept for 30 days.';
    if (!window.confirm(msg)) ev.preventDefault();
    else dirty = false;
  });

  // Schedule request form.
  var scheduleForm = document.querySelector('[data-schedule-form]');
  var scheduleSave = scheduleForm ? scheduleForm.querySelector('[data-schedule-save]') : null;
  var scheduleBanner = scheduleForm ? scheduleForm.querySelector('[data-schedule-banner]') : null;
  var schedEnabled = scheduleForm ? scheduleForm.querySelector('[data-sched-enabled]') : null;
  var schedCadence = scheduleForm ? scheduleForm.querySelector('[data-sched-cadence]') : null;
  var schedTime = scheduleForm ? scheduleForm.querySelector('[data-sched-time]') : null;
  var schedDow = scheduleForm ? scheduleForm.querySelector('[data-sched-day-of-week]') : null;
  var schedDom = scheduleForm ? scheduleForm.querySelector('[data-sched-day-of-month]') : null;
  var schedTz = scheduleForm ? scheduleForm.querySelector('[data-sched-timezone]') : null;
  var schedDowWrap = scheduleForm ? scheduleForm.querySelector('[data-sched-day-of-week-wrap]') : null;
  var schedDomWrap = scheduleForm ? scheduleForm.querySelector('[data-sched-day-of-month-wrap]') : null;
  function setScheduleError(field, msg) {
    if (!scheduleForm) return;
    var el = scheduleForm.querySelector('[data-schedule-error="' + field + '"]');
    if (el) { el.textContent = msg || ''; el.hidden = !msg; }
    var input = scheduleForm.querySelector('[data-sched-' + field.replace(/_/g, '-') + ']');
    if (input) {
      if (msg) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
    }
  }
  function clearScheduleErrors() {
    if (!scheduleForm) return;
    var els = scheduleForm.querySelectorAll('[data-schedule-error]');
    for (var i = 0; i < els.length; i++) { els[i].textContent = ''; els[i].hidden = true; }
    var inv = scheduleForm.querySelectorAll('[aria-invalid="true"]');
    for (var j = 0; j < inv.length; j++) inv[j].removeAttribute('aria-invalid');
  }
  function toggleScheduleDays() {
    if (!schedCadence) return;
    var c = schedCadence.value;
    if (schedDowWrap) schedDowWrap.hidden = c !== 'weekly';
    if (schedDomWrap) schedDomWrap.hidden = c !== 'monthly';
  }
  function validateSchedule() {
    var errs = {};
    if (!schedCadence || ['daily', 'weekly', 'monthly'].indexOf(schedCadence.value) === -1) errs.cadence = 'Choose a cadence.';
    if (!schedTime || !/^([01]\d|2[0-3]):[0-5]\d$/.test(schedTime.value || '')) errs.time = 'Enter a time as HH:MM (24h).';
    var tz = schedTz ? schedTz.value.trim() : '';
    var tzOk = false;
    if (tz) { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); tzOk = true; } catch (e) { tzOk = false; } }
    if (!tzOk) errs.timezone = 'Enter a valid IANA timezone.';
    if (schedCadence && schedCadence.value === 'weekly') {
      var d = schedDow ? Number(schedDow.value) : NaN;
      if (!Number.isInteger(d) || d < 0 || d > 6) errs.day_of_week = 'Choose a day of the week.';
    }
    if (schedCadence && schedCadence.value === 'monthly') {
      var m = schedDom ? Number(schedDom.value) : NaN;
      if (!Number.isInteger(m) || m < 1 || m > 31) errs.day_of_month = 'Enter a day from 1 to 31.';
    }
    return errs;
  }
  function showScheduleBanner(text, cls, retry) {
    if (!scheduleBanner) return;
    scheduleBanner.innerHTML = '';
    if (!text) return;
    var b = document.createElement('div');
    b.className = 'flows-banner ' + (cls || 'err');
    b.setAttribute('role', cls === 'ok' ? 'status' : 'alert');
    b.setAttribute('data-schedule-banner-msg', '1');
    b.textContent = text;
    if (retry) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'flows-btn small';
      btn.textContent = 'Retry';
      btn.addEventListener('click', function () { if (scheduleSave) scheduleSave.click(); });
      b.appendChild(document.createTextNode(' '));
      b.appendChild(btn);
    }
    scheduleBanner.appendChild(b);
  }
  function updateRegisteredAfterSave(enabled) {
    var block = document.querySelector('[data-registered-block]');
    if (!block) return;
    var hasReg = block.getAttribute('data-has-registration') === '1';
    var regStatus = block.getAttribute('data-registered-status');
    var runnerName = state.runner || 'the runner';
    var existingPause = block.querySelector('[data-pause-requested]');
    if (existingPause) existingPause.remove();
    if (!hasReg && !enabled) {
      block.innerHTML = '<p class="flows-sched-empty" data-manual-only><strong>Manual only</strong><br>No schedule requested and no agent registration.</p>';
    } else if (!hasReg && enabled) {
      block.innerHTML = '<p class="flows-sched-empty" data-not-registered>Not registered yet. Ask ' + escHtml(runnerName) + ' to pick up this schedule.</p>';
    } else if (hasReg && regStatus === 'active' && !enabled) {
      if (!block.querySelector('[data-pause-requested]')) {
        block.innerHTML += '<p class="flows-banner info" data-pause-requested>Pause requested. The agent may still fire once before it picks up the pause request.</p>';
      }
    }
  }
  if (schedCadence) schedCadence.addEventListener('change', toggleScheduleDays);
  if (scheduleForm) scheduleForm.addEventListener('submit', function (ev) {
    ev.preventDefault();
    clearScheduleErrors();
    var errs = validateSchedule();
    var keys = Object.keys(errs);
    if (keys.length) {
      for (var k = 0; k < keys.length; k++) setScheduleError(keys[k], errs[keys[k]]);
      var first = scheduleForm.querySelector('[aria-invalid="true"]');
      if (first) { try { first.focus(); } catch (e) {} }
      announce('Check the schedule fields.');
      return;
    }
    var enabled = !!(schedEnabled && schedEnabled.checked);
    var cadence = schedCadence.value;
    var payload = {
      _csrf: csrf,
      desired_schedule: {
        enabled: enabled,
        cadence: cadence,
        time: schedTime.value,
        day_of_week: cadence === 'weekly' ? Number(schedDow.value) : null,
        day_of_month: cadence === 'monthly' ? Number(schedDom.value) : null,
        timezone: schedTz.value.trim(),
      },
    };
    if (scheduleSave) { scheduleSave.disabled = true; scheduleSave.textContent = 'Saving…'; }
    fetch(scheduleUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(payload),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) { return { ok: res.ok, status: res.status, data: data }; });
    }).then(function (result) {
      if (scheduleSave) { scheduleSave.disabled = false; scheduleSave.textContent = 'Save schedule'; }
      if (result.ok) {
        clearScheduleErrors();
        showScheduleBanner('Schedule request saved.', 'ok', false);
        updateRegisteredAfterSave(enabled);
        announce('Schedule request saved.');
        return;
      }
      var data = result.data || {};
      if (data.errors) {
        Object.keys(data.errors).forEach(function (field) { setScheduleError(field, data.errors[field]); });
      }
      showScheduleBanner('Could not save the schedule request.', 'err', true);
    }).catch(function () {
      if (scheduleSave) { scheduleSave.disabled = false; scheduleSave.textContent = 'Save schedule'; }
      showScheduleBanner('Could not save the schedule request.', 'err', true);
    });
  });

  // Ask agent to run / Stop run.
  function openDialog(dlg, trigger) {
    if (!dlg) return;
    dlg.hidden = false;
    dlg.setAttribute('data-trigger', trigger === stopBtn ? 'stop' : 'ask');
    var btn = dlg.querySelector('[data-dialog-confirm]');
    if (btn) { try { btn.focus(); } catch (e) {} }
  }
  function closeDialog(dlg, trigger) {
    if (!dlg) return;
    dlg.hidden = true;
    if (trigger && trigger.focus) { try { trigger.focus(); } catch (e) {} }
  }
  function showRunBanner(text, cls, retryKind) {
    if (!runBanner) return;
    runBanner.innerHTML = '';
    if (!text) return;
    var b = document.createElement('div');
    b.className = 'flows-banner ' + (cls || 'err');
    b.setAttribute('role', cls === 'ok' ? 'status' : 'alert');
    b.setAttribute('data-run-error', '1');
    b.textContent = text;
    if (retryKind) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'flows-btn small';
      btn.textContent = 'Retry';
      btn.addEventListener('click', function () { showRunBanner('', null); sendRequest(retryKind); });
      b.appendChild(document.createTextNode(' '));
      b.appendChild(btn);
    }
    runBanner.appendChild(b);
  }
  function sendRequest(kind) {
    var dlg = kind === 'stop' ? stopDialog : askDialog;
    var confirmBtn = dlg ? dlg.querySelector('[data-dialog-confirm]') : null;
    var trigger = kind === 'stop' ? stopBtn : askBtn;
    if (confirmBtn) {
      confirmBtn.disabled = true;
      confirmBtn.textContent = kind === 'stop' ? 'Sending stop request…' : 'Creating the request task…';
    }
    var payload = { _csrf: csrf, kind: kind };
    if (kind === 'stop' && state.runningExecutionId) payload.execution_id = state.runningExecutionId;
    fetch(requestUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(payload),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) { return { ok: res.ok, status: res.status, data: data }; });
    }).then(function (result) {
      if (confirmBtn) {
        confirmBtn.disabled = false;
        confirmBtn.textContent = kind === 'stop' ? 'Send stop request' : 'Send request';
      }
      if (!result.ok) {
        closeDialog(dlg, trigger);
        showRunBanner('Could not send the request. No task is left behind.', 'err', kind);
        return;
      }
      closeDialog(dlg, trigger);
      var data = result.data || {};
      if (requestState) {
        requestState.textContent = data.request_text || (kind === 'stop'
          ? 'Stop requested at ' + fmtShort(new Date().toISOString()) + '; waiting for the agent'
          : 'Requested ' + fmtShort(new Date().toISOString()) + ', waiting for the agent');
      }
      showRunBanner('', null);
      if (kind === 'run') {
        state.canAsk = false;
        state.askReason = 'A request is already open. Waiting for the agent.';
        updateAskEnabled();
      } else {
        state.canStop = false;
        state.stopReason = 'Stop already requested.';
        if (stopBtn) stopBtn.disabled = true;
        if (stopReasonEl) stopReasonEl.textContent = state.stopReason;
      }
      announce(kind === 'stop' ? 'Stop requested.' : 'Request sent.');
    }).catch(function () {
      if (confirmBtn) {
        confirmBtn.disabled = false;
        confirmBtn.textContent = kind === 'stop' ? 'Send stop request' : 'Send request';
      }
      closeDialog(dlg, trigger);
      showRunBanner('Could not send the request. No task is left behind.', 'err', kind);
    });
  }
  if (askBtn) askBtn.addEventListener('click', function () {
    if (askBtn.disabled) return;
    var warn = askDialog ? askDialog.querySelector('[data-not-connected-warning]') : null;
    if (warn) warn.hidden = state.runnerConnected !== false;
    openDialog(askDialog, askBtn);
  });
  if (stopBtn) stopBtn.addEventListener('click', function () {
    if (stopBtn.disabled) return;
    openDialog(stopDialog, stopBtn);
  });
  if (askDialog) {
    var askConfirm = askDialog.querySelector('[data-dialog-confirm]');
    if (askConfirm) askConfirm.addEventListener('click', function () { sendRequest('run'); });
    var askCancel = askDialog.querySelector('[data-ask-cancel]');
    if (askCancel) askCancel.addEventListener('click', function () { closeDialog(askDialog, askBtn); });
    askDialog.addEventListener('click', function (ev) { if (ev.target === askDialog) closeDialog(askDialog, askBtn); });
  }
  if (stopDialog) {
    var stopConfirm = stopDialog.querySelector('[data-dialog-confirm]');
    if (stopConfirm) stopConfirm.addEventListener('click', function () { sendRequest('stop'); });
    var stopCancel = stopDialog.querySelector('[data-stop-cancel]');
    if (stopCancel) stopCancel.addEventListener('click', function () { closeDialog(stopDialog, stopBtn); });
    stopDialog.addEventListener('click', function (ev) { if (ev.target === stopDialog) closeDialog(stopDialog, stopBtn); });
  }
  document.addEventListener('keydown', function (ev) {
    if (ev.key !== 'Escape') return;
    if (askDialog && !askDialog.hidden) closeDialog(askDialog, askBtn);
    if (stopDialog && !stopDialog.hidden) closeDialog(stopDialog, stopBtn);
    if (tidyDialog && !tidyDialog.hidden) { tidyDialog.hidden = true; if (tidyBtn) tidyBtn.focus(); return; }
    if (setStartDialog && !setStartDialog.hidden) { closeSetStartDialog(); return; }
    if (publishDialog && !publishDialog.hidden) { publishDialog.hidden = true; if (visibilityBtn) visibilityBtn.focus(); return; }
    if (publicDialog && !publicDialog.hidden) { publicDialog.hidden = true; if (visibilityBtn) visibilityBtn.focus(); return; }
    if (selectedEdge) { selectedEdge = null; renderAll(); }
  });

  // List view toggle and edits.
  if (toggleListViewBtn) toggleListViewBtn.addEventListener('click', function () {
    listViewOn = !listViewOn;
    toggleListViewBtn.setAttribute('aria-pressed', listViewOn ? 'true' : 'false');
    toggleListViewBtn.textContent = listViewOn ? 'Canvas view' : 'List view';
    if (canvas) canvas.hidden = listViewOn;
    renderListView();
  });
  if (listViewEl) listViewEl.addEventListener('change', function (ev) {
    var el = ev.target;
    if (!el || !el.getAttribute) return;
    var row = el.closest ? el.closest('[data-list-step-id]') : null;
    if (!row) return;
    var step = stepById(row.getAttribute('data-list-step-id'));
    if (!step) return;
    var field = el.getAttribute('data-list-field');
    if (field === 'name') step.name = el.value;
    else if (field === 'agent') {
      step.agent_handle = el.value;
      if (!flow.runner_agent) { flow.runner_agent = step.agent_handle; if (runnerSelect) runnerSelect.value = flow.runner_agent; }
    } else if (field === 'prompt') step.prompt = el.value;
    markDirty();
    renderAll();
  });
  if (listBody) listBody.addEventListener('click', function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest('[data-list-connections]') : null;
    if (!btn) return;
    var id = btn.getAttribute('data-list-connections');
    if (!id || !stepById(id)) return;
    selectedStepId = id;
    selectedEdge = null;
    renderAll();
    var conns = inspector && inspector.querySelector('[data-connections]');
    if (conns) { try { conns.focus(); } catch (err) {} }
  });

  if (canvas && canvas.parentNode && typeof ResizeObserver !== 'undefined') {
    var ro = new ResizeObserver(function () { sizeCanvas(); });
    ro.observe(canvas.parentNode);
  }

  renderAll();
})();`;

// --- M3: run history, run detail and live view ---------------------------------

function fmtDuration(startIso, endIso, now = Date.now()) {
  if (!startIso) return '—';
  const start = Date.parse(startIso);
  if (!Number.isFinite(start)) return '—';
  const end = endIso ? Date.parse(endIso) : now;
  if (!Number.isFinite(end)) return '—';
  const sec = Math.max(0, Math.round((end - start) / 1000));
  if (sec < 60) return `0 min ${sec} s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return `${min} min ${rem} s`;
  const hr = Math.floor(min / 60);
  return `${hr} h ${min % 60} min`;
}

function fmtChars(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return '0';
  if (num >= 1000) {
    const k = (num / 1000).toFixed(1).replace(/\.0$/, '');
    return `${k}k`;
  }
  return String(num);
}

function runStateLabel(state) {
  const s = String(state || '').toLowerCase();
  if (s === 'done') return 'Done';
  if (s === 'failed') return 'Failed';
  if (s === 'cancelled') return 'Cancelled';
  if (s === 'skipped') return 'Skipped';
  if (s === 'running') return 'Running';
  return 'Reported';
}

function runStateClass(state) {
  const s = String(state || '').toLowerCase();
  return ['done', 'failed', 'cancelled', 'skipped', 'running'].includes(s) ? s : 'pending';
}

function stepStateLabel(state, hasRow = true) {
  if (!hasRow) return 'Not run';
  const s = String(state || '').toLowerCase();
  if (s === 'done') return 'Done';
  if (s === 'failed') return 'Failed';
  if (s === 'skipped') return 'Skipped';
  if (s === 'running') return 'Running';
  if (s === 'waiting' || s === 'waiting_on_you') return 'Waiting on you';
  if (s === 'pending') return 'Pending';
  return 'Pending';
}

function triggerLabel(trigger) {
  const t = String(trigger || '').toLowerCase();
  if (t === 'schedule') return 'Schedule';
  if (t === 'manual') return 'Manual';
  if (t === 'agent') return 'Agent';
  return t ? t[0].toUpperCase() + t.slice(1) : '—';
}

// Edge geometry shared by the editor (client, mirrored) and the run view (server).
// The SVG must be sized in px to the same box as its viewBox; a 100%-wide SVG
// with a wider viewBox scales the paths down (xMidYMid meet) and floats them
// below the cards. Cards are 264x112, so the anchor is the vertical centre (56).
export const FLOWS_CARD_W = 264;
export const FLOWS_CARD_H = 112;
export const FLOWS_CARD_CENTRE_Y = FLOWS_CARD_H / 2;

export function flowsEdgeBox(positions, { minWidth = 560, minHeight = 560 } = {}) {
  const values = positions instanceof Map ? [...positions.values()] : Object.values(positions || {});
  let maxX = 0;
  let maxY = 0;
  for (const p of values) {
    if (!p) continue;
    maxX = Math.max(maxX, Number(p.x) + FLOWS_CARD_W);
    maxY = Math.max(maxY, Number(p.y) + FLOWS_CARD_H);
  }
  return {
    width: Math.max(maxX + 64, minWidth),
    height: Math.max(maxY + 64, minHeight),
  };
}

export function flowsEdgeGeometry(a, b) {
  const x1 = a.x + FLOWS_CARD_W;
  const y1 = a.y + FLOWS_CARD_CENTRE_Y;
  const x2 = b.x;
  const y2 = b.y + FLOWS_CARD_CENTRE_Y;
  const dx = Math.max(40, Math.abs(x2 - x1) / 2);
  return { x1, y1, x2, y2, d: `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}` };
}

function layoutRunSteps(def) {
  const steps = def.steps || [];
  const edges = def.edges || [];
  const incoming = new Map();
  const outgoing = new Map();
  for (const s of steps) { incoming.set(s.id, []); outgoing.set(s.id, []); }
  for (const e of edges) {
    if (outgoing.has(e.from_step_id)) outgoing.get(e.from_step_id).push(e.to_step_id);
    if (incoming.has(e.to_step_id)) incoming.get(e.to_step_id).push(e.from_step_id);
  }
  const memo = new Map();
  function depth(id, guard = 0) {
    if (memo.has(id)) return memo.get(id);
    if (guard > steps.length) return 0;
    let max = 0;
    for (const p of incoming.get(id) || []) max = Math.max(max, depth(p, guard + 1) + 1);
    memo.set(id, max);
    return max;
  }
  const rowByCol = new Map();
  const pos = new Map();
  for (const s of steps) {
    const c = depth(s.id);
    const r = rowByCol.get(c) || 0;
    rowByCol.set(c, r + 1);
    pos.set(s.id, { x: 24 + c * 300, y: 64 + r * 150 });
  }
  return pos;
}

export function buildRunDetailModel(flow, detail, now = Date.now()) {
  const def = normalizeDefinition({ definition: detail?.definition || flow?.definition || flow?.definition_json });
  const execution = detail?.execution || {};
  const reported = Array.isArray(detail?.steps) ? detail.steps : [];
  const byId = new Map();
  for (const s of reported) byId.set(s.step_id || s.id, s);
  const steps = def.steps.map((s) => {
    const report = byId.get(s.id) || null;
    return { ...s, report, state: report ? (report.state || 'pending') : 'pending', hasRow: Boolean(report) };
  });
  const edges = (def.edges || []).map((e) => {
    const up = byId.get(e.from_step_id) || null;
    const down = byId.get(e.to_step_id) || null;
    const chars = up
      ? (Number.isFinite(Number(up.output_chars)) ? Number(up.output_chars) : String(up.output || '').length)
      : 0;
    const passed = Boolean(down && (down.started_at || down.finished_at
      || ['done', 'running', 'failed', 'skipped'].includes(String(down.state || '').toLowerCase())));
    const at = (down && (down.started_at || down.finished_at)) || (up && up.finished_at) || null;
    return {
      from_step_id: e.from_step_id,
      to_step_id: e.to_step_id,
      chars,
      passed,
      at,
      text: passed ? `passed ${fmtChars(chars)} chars${at ? ` at ${fmtShort(at)}` : ''}` : 'not passed yet',
    };
  });
  return { def, execution, reported, byId, steps, edges, positions: layoutRunSteps(def) };
}

function flowBadgesHtml(sched) {
  return [
    sched.overdue ? `<span class="flows-badge overdue" data-overdue-badge>Overdue · ${esc(sched.overdueText)}</span>` : '',
    sched.stale ? `<span class="flows-badge stale" data-stale-badge>Stale · ${esc(sched.staleText)}</span>` : '',
    sched.agentMissing ? `<span class="flows-badge agent-missing" data-agent-missing-badge>${esc(sched.agentMissingText)}</span>` : '',
  ].filter(Boolean).join(' ');
}

function runsHeaderHtml(flow, ctx, active = 'runs') {
  const base = ctx.base || '';
  const flowId = encodeURIComponent(flow.id);
  return `<div class="flows-editor-header">
    <a class="flows-back" href="${esc(base)}/flows">← Flows</a>
    <strong class="flows-row-name">${esc(flow.name || 'Untitled flow')}</strong>
    <div class="flows-tabs" role="tablist" aria-label="Flow views">
      <a class="flows-tab" href="${esc(base)}/flows/${flowId}"${active === 'editor' ? ' aria-current="page"' : ''}>Editor</a>
      <a class="flows-tab" href="${esc(base)}/flows/${flowId}/runs"${active === 'runs' ? ' aria-current="page"' : ''}>Runs</a>
    </div>
  </div>`;
}

export function renderFlowRunsBody({
  ctx, flow, executions = [], nextCursor = null, loading = false, error = false, now = Date.now(),
} = {}) {
  const base = ctx.base || '';
  const flowId = encodeURIComponent(flow.id);
  const runner = flow.runner_agent || 'the runner';
  const sched = flowStatusSummary(flow, now);
  const badges = flowBadgesHtml(sched);
  let content = '';
  if (error) {
    content = `<div class="flows-banner err" role="alert" aria-label="Couldn't load runs">Could not load runs. <a href="${esc(base)}/flows/${flowId}/runs">Retry</a></div>`;
  } else if (loading) {
    content = `<div class="flows-list" aria-busy="true" aria-label="Loading runs">
      <div class="flows-skeleton" role="status"><span></span><span></span><span></span></div>
      <div class="flows-skeleton" aria-hidden="true"><span></span><span></span><span></span></div>
      <div class="flows-skeleton" aria-hidden="true"><span></span><span></span><span></span></div>
    </div>`;
  } else if (!executions.length) {
    content = `<div class="flows-empty">
      <strong>No runs reported yet.</strong>
      Ask ${esc(runner)} to run this flow or register a schedule.
    </div>`;
  } else {
    const rows = executions.map((ex) => {
      const state = ex.state || ex.status || 'reported';
      const cls = runStateClass(state);
      const href = `${base}/flows/${flowId}/runs/${encodeURIComponent(ex.id)}`;
      const done = Number.isFinite(Number(ex.steps_done)) ? Number(ex.steps_done) : 0;
      const total = Number.isFinite(Number(ex.steps_total)) ? Number(ex.steps_total) : 0;
      return `<tr data-run-row="${esc(ex.id)}">
        <td><a href="${esc(href)}">${esc(fmtShort(ex.started_at))}</a></td>
        <td>${esc(fmtShort(ex.received_at))}</td>
        <td>${esc(triggerLabel(ex.trigger))}</td>
        <td><span class="flows-badge run-${esc(cls)}">${esc(runStateLabel(state))}</span>${ex.stale ? ' <span class="flows-badge stale">Stale</span>' : ''}</td>
        <td>${esc(fmtDuration(ex.started_at, ex.finished_at, now))}</td>
        <td>${done}/${total}</td>
        <td>${esc(ex.reported_by || '—')}</td>
        <td>${ex.error ? `<div class="flows-runs-failure">${esc(ex.error)}</div>` : '—'}</td>
      </tr>`;
    }).join('');
    content = `<table class="flows-runs-table">
      <thead><tr>
        <th scope="col">Started</th><th scope="col">Received</th><th scope="col">Trigger</th>
        <th scope="col">Status</th><th scope="col">Duration</th><th scope="col">Steps</th>
        <th scope="col">Reported by</th><th scope="col">Failure</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
    if (nextCursor) {
      content += `<div class="flows-runs-more"><a class="flows-btn" href="${esc(base)}/flows/${flowId}/runs?cursor=${encodeURIComponent(nextCursor)}">Load more</a></div>`;
    }
  }
  return `${runsHeaderHtml(flow, ctx, 'runs')}
  ${badges ? `<div class="flows-strip">${badges}</div>` : ''}
  <div class="flows-head"><div><h1>Runs</h1>
    <div class="flows-sub">Reported by ${esc(runner)}. Tenon did not run this flow.</div>
  </div></div>
  ${content}`;
}

function runPanelHtml({ flow, step, stepLabelText, byId, base, now }) {
  const rep = step.report;
  const state = rep ? rep.state : 'pending';
  const cls = runStateClass(state);
  const incoming = (flow.definition_json?.edges || []).find((e) => e.to_step_id === step.id);
  // Prefer the pinned definition passed by the caller via step.definitionEdges.
  const edgeList = step.definitionEdges || [];
  const inEdge = edgeList.find((e) => e.to_step_id === step.id) || incoming;
  const up = inEdge ? byId.get(inEdge.from_step_id) : null;
  const upLabel = up ? (step.byIdLabels?.get(inEdge.from_step_id) || inEdge.from_step_id) : null;
  const outEdges = edgeList.filter((e) => e.from_step_id === step.id);
  const chars = up ? (Number.isFinite(Number(up.output_chars)) ? Number(up.output_chars) : String(up.output || '').length) : 0;
  const output = rep && rep.output !== null && rep.output !== undefined ? String(rep.output) : '';
  const outputChars = rep && Number.isFinite(Number(rep.output_chars)) ? Number(rep.output_chars) : output.length;
  const passedTo = outEdges.map((e) => {
    const down = byId.get(e.to_step_id);
    const downLabel = step.byIdLabels?.get(e.to_step_id) || e.to_step_id;
    const at = down && (down.started_at || down.finished_at);
    return `<li>${esc(downLabel)}${at ? ` (${esc(fmtShort(at))})` : ' (not yet)'}</li>`;
  }).join('');
  let taskHtml = '';
  if (rep && rep.task_id) {
    const href = flow.goal_id
      ? `${base}/goals/${encodeURIComponent(flow.goal_id)}#task-${encodeURIComponent(rep.task_id)}`
      : `${base}/#task-${encodeURIComponent(rep.task_id)}`;
    taskHtml = `<h3>Human task</h3><p><a href="${esc(href)}">Open task ${esc(rep.task_id)}</a></p>`;
  }
  const inputHtml = inEdge
    ? `<p class="flows-run-char-count">from ${esc(upLabel || inEdge.from_step_id)} · ${esc(fmtChars(chars))} characters</p>
       ${up && up.output ? `<details><summary>Show input received</summary><pre data-input-text>${esc(up.output)}</pre></details>` : '<p class="flows-run-empty-panel">No input output reported yet.</p>'}`
    : '<p class="flows-run-empty-panel">None.</p>';
  const outputHtml = rep
    ? (output
      ? `<div class="flows-run-panel-actions"><span class="flows-run-char-count">${esc(String(outputChars))} characters${rep.output_truncated ? ' · truncated at 20,000 characters' : ''}</span><button type="button" class="flows-btn small" data-copy-output>Copy</button></div><pre data-output-text>${esc(output)}</pre>`
      : '<p class="flows-run-empty-panel">No output reported yet.</p>')
    : '<p class="flows-run-empty-panel">No report for this step.</p>';
  return `<section class="flows-run-panel" data-run-panel="${esc(step.id)}" hidden aria-label="${esc(stepLabelText)} output">
    <h2>${esc(stepLabelText)} · <span class="flows-badge run-${esc(cls)}">${esc(stepStateLabel(state, step.hasRow))}</span></h2>
    <div class="meta">Agent: ${esc(step.agent_handle || 'No agent')} · Started: ${esc(rep && rep.started_at ? fmtShort(rep.started_at) : '—')} · Duration: ${esc(fmtDuration(rep && rep.started_at, rep && rep.finished_at, now))}</div>
    ${rep && rep.error ? `<div class="flows-banner err" role="alert">${esc(rep.error)}</div>` : ''}
    <h3>Input received</h3>
    ${inputHtml}
    <h3>Output</h3>
    ${outputHtml}
    <h3>Passed to</h3>
    ${passedTo ? `<ul>${passedTo}</ul>` : '<p class="flows-run-empty-panel">Nothing downstream.</p>'}
    ${taskHtml}
  </section>`;
}

export function renderRunDetailBody({ ctx, flow, detail, now = Date.now() } = {}) {
  const base = ctx.base || '';
  const flowId = encodeURIComponent(flow.id);
  const model = buildRunDetailModel(flow, detail, now);
  const ex = model.execution;
  const execId = encodeURIComponent(ex.id || '');
  const state = ex.state || ex.status || 'reported';
  const cls = runStateClass(state);
  const sched = flowStatusSummary(flow, now);
  const badges = flowBadgesHtml(sched);
  const labels = new Map(model.steps.map((s) => [s.id, stepLabel(s)]));
  const agent = ex.reported_by || flow.runner_agent || 'the agent';
  const edgesByStep = model.def.edges || [];
  const positions = model.positions;
  const edgeBox = flowsEdgeBox(positions, { minWidth: 560, minHeight: 420 });
  const svgParts = [];
  const chipParts = [];
  for (const edge of model.edges) {
    const a = positions.get(edge.from_step_id);
    const b = positions.get(edge.to_step_id);
    if (!a || !b) continue;
    const { x1, y1, x2, y2, d } = flowsEdgeGeometry(a, b);
    svgParts.push(`<path class="flows-run-edge${edge.passed ? ' passed' : ''}" d="${d}" marker-end="url(#flows-run-arrow)"></path>`);
    chipParts.push(`<span class="flows-run-edge-chip${edge.passed ? ' passed' : ''}" data-edge-chip="${esc(edge.from_step_id)}->${esc(edge.to_step_id)}" style="left:${Math.round((x1 + x2) / 2)}px;top:${Math.round((y1 + y2) / 2)}px">${esc(edge.text)}</span>`);
  }
  const cards = model.steps.map((step) => {
    const rep = step.report;
    const st = step.state;
    const sc = runStateClass(st);
    const pos = positions.get(step.id) || { x: 24, y: 64 };
    const outPreview = rep && rep.output ? String(rep.output) : (rep ? 'No output reported yet.' : 'Not run');
    return `<button type="button" class="flows-run-card ${esc(sc)}" data-run-step="${esc(step.id)}" data-step-state="${esc(st)}" data-step-label="${esc(stepLabel(step))}" style="left:${pos.x}px;top:${pos.y}px">
      <span class="flows-run-card-top"><span class="flows-run-card-name">${esc(stepLabel(step))}</span><span class="flows-badge run-${esc(sc)}">${esc(stepStateLabel(st, step.hasRow))}</span></span>
      <span class="flows-run-card-meta">${esc(step.agent_handle || 'No agent')}${rep && rep.started_at ? ` · ${esc(fmtShort(rep.started_at))}` : ''}</span>
      <span class="flows-run-card-out">${esc(outPreview)}</span>
    </button>`;
  }).join('');
  const timelineRows = model.steps.map((step) => {
    const rep = step.report;
    const sc = runStateClass(step.state);
    return `<div class="flows-run-timeline-row ${esc(sc)}" data-timeline-step="${esc(step.id)}">
      <strong>${esc(stepLabel(step))} · ${esc(stepStateLabel(step.state, step.hasRow))}</strong>
      <div class="meta">${esc(step.agent_handle || 'No agent')}${rep && rep.started_at ? ` · ${esc(fmtShort(rep.started_at))}` : ''}${rep ? ` · ${esc(fmtDuration(rep.started_at, rep.finished_at, now))}` : ''}</div>
      <div class="meta">${esc(rep && rep.output ? String(rep.output) : (rep ? 'No output reported yet.' : 'Not run'))}</div>
    </div>`;
  }).join('');
  const panels = model.steps.map((step) => {
    const enriched = { ...step, definitionEdges: edgesByStep, byIdLabels: labels };
    return runPanelHtml({ flow, step: enriched, stepLabelText: stepLabel(step), byId: model.byId, base, now });
  }).join('');
  return `${runsHeaderHtml(flow, ctx, 'runs')}
  ${badges ? `<div class="flows-strip">${badges}</div>` : ''}
  <div class="flows-run-head">
    <span class="flows-badge run-${esc(cls)}" data-run-status>${esc(runStateLabel(state))}</span>
    <strong>${esc(fmtShort(ex.started_at))}</strong>
    <span>${esc(fmtDuration(ex.started_at, ex.finished_at, now))}</span>
    <span>Trigger: ${esc(triggerLabel(ex.trigger))}</span>
    <span data-run-steps>${esc(String(model.reported.filter((s) => s.state === 'done').length))}/${esc(String(model.steps.length))} steps</span>
    ${ex.stale ? '<span class="flows-badge stale" data-stale-badge>Stale</span>' : ''}
    <button type="button" class="flows-btn small" data-timeline-toggle aria-pressed="false">Timeline</button>
  </div>
  <div class="flows-banner info" data-reported-banner>Reported by ${esc(agent)}. Tenon did not run this flow.</div>
  <div class="flows-banner err" data-reconnecting hidden role="status">Reconnecting… keeping the last reported state.</div>
  <div data-run-detail data-poll-url="${esc(base)}/flows/${flowId}/runs/${execId}" data-run-state="${esc(state)}">
    <div class="flows-run-canvas-wrap" data-run-canvas-wrap>
      <div class="flows-run-canvas">
        <svg class="flows-run-edges" aria-hidden="true" width="${edgeBox.width}" height="${edgeBox.height}" viewBox="0 0 ${edgeBox.width} ${edgeBox.height}" preserveAspectRatio="none">
          <defs><marker id="flows-run-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#64748B"></path></marker></defs>
          ${svgParts.join('')}
        </svg>
        ${cards}
        ${chipParts.join('')}
      </div>
    </div>
    <div class="flows-run-timeline" data-run-timeline hidden>${timelineRows}</div>
    ${panels}
  </div>
  <div class="flows-live" aria-live="polite" data-live></div>`;
}

export const FLOWS_RUN_JS = `(function () {
  'use strict';
  var detail = document.querySelector('[data-run-detail]');
  if (!detail) return;
  var live = document.querySelector('[data-live]');
  var reconnect = document.querySelector('[data-reconnecting]');
  var toggle = document.querySelector('[data-timeline-toggle]');
  var timeline = document.querySelector('[data-run-timeline]');
  var canvasWrap = document.querySelector('[data-run-canvas-wrap]');
  var selectedStepId = null;
  var timer = null;
  var pollUrl = detail.getAttribute('data-poll-url') || '';
  function announce(text) { if (live) live.textContent = text; }
  function runState() { return detail ? detail.getAttribute('data-run-state') || '' : ''; }
  function collectStates(root) {
    var out = {};
    var cards = root.querySelectorAll('[data-run-step]');
    for (var i = 0; i < cards.length; i++) {
      var id = cards[i].getAttribute('data-run-step');
      out[id] = { state: cards[i].getAttribute('data-step-state') || '', label: cards[i].getAttribute('data-step-label') || id };
    }
    return out;
  }
  function applySelection() {
    var cards = document.querySelectorAll('[data-run-step]');
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      var id = card.getAttribute('data-run-step');
      card.classList.toggle('selected', id === selectedStepId);
    }
    var panels = document.querySelectorAll('[data-run-panel]');
    for (var j = 0; j < panels.length; j++) {
      panels[j].hidden = panels[j].getAttribute('data-run-panel') !== selectedStepId;
    }
  }
  function setTimeline(show) {
    if (!timeline || !canvasWrap) return;
    timeline.hidden = !show;
    canvasWrap.hidden = show;
    if (toggle) {
      toggle.setAttribute('aria-pressed', show ? 'true' : 'false');
      toggle.textContent = show ? 'Diagram' : 'Timeline';
    }
  }
  if (toggle) toggle.addEventListener('click', function () { setTimeline(timeline ? timeline.hidden : false); });
  document.addEventListener('click', function (ev) {
    var card = ev.target && ev.target.closest ? ev.target.closest('[data-run-step]') : null;
    if (card) {
      selectedStepId = card.getAttribute('data-run-step');
      applySelection();
      var panel = document.querySelector('[data-run-panel="' + selectedStepId + '"]');
      if (panel) { panel.hidden = false; var heading = panel.querySelector('h2'); if (heading) { try { heading.setAttribute('tabindex', '-1'); heading.focus(); } catch (e) {} } }
      return;
    }
    var copy = ev.target && ev.target.closest ? ev.target.closest('[data-copy-output]') : null;
    if (copy) {
      var panelEl = copy.closest('[data-run-panel]');
      var pre = panelEl ? panelEl.querySelector('[data-output-text]') : null;
      if (pre && navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(pre.textContent || '').then(function () { announce('Copied.'); }, function () {});
      }
    }
  });
  function poll() {
    if (!pollUrl) return;
    fetch(pollUrl, { credentials: 'same-origin', headers: { accept: 'text/html' } }).then(function (res) {
      if (!res.ok) throw new Error('poll failed');
      return res.text();
    }).then(function (html) {
      var doc = new DOMParser().parseFromString(html, 'text/html');
      var next = doc.querySelector('[data-run-detail]');
      if (!next) throw new Error('missing run detail');
      if (reconnect) reconnect.hidden = true;
      var before = collectStates(detail);
      detail.replaceWith(next);
      detail = next;
      pollUrl = detail.getAttribute('data-poll-url') || pollUrl;
      applySelection();
      var after = collectStates(detail);
      Object.keys(after).forEach(function (id) {
        if (!before[id] || before[id].state !== after[id].state) {
          announce(after[id].label + ' ' + after[id].state + '.');
        }
      });
      if (runState() !== 'running') stopPolling();
    }).catch(function () {
      if (reconnect) {
        reconnect.hidden = false;
        reconnect.textContent = 'Reconnecting… keeping the last reported state.';
      }
    });
  }
  function startPolling() {
    if (timer || document.hidden) return;
    if (runState() !== 'running') return;
    timer = setInterval(poll, 5000);
  }
  function stopPolling() {
    if (timer) { clearInterval(timer); timer = null; }
  }
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) stopPolling();
    else if (runState() === 'running') { poll(); startPolling(); }
  });
  if (window.matchMedia && window.matchMedia('(max-width: 767px)').matches) setTimeline(true);
  startPolling();
})();`;

// Public read-only flow page body (Flows showcase spec §3). Renders the latest saved
// definition with start marker, User nodes, agents and prompts, version, publisher and
// the Import CTA. Never renders editor/run controls or raw metadata.
// Import dialog on the public page (showcase design §3/§7). Workspaces are the ones the
// signed-in visitor owns or administers; each workspace option carries its goals.
export function renderImportDialogHtml({ name = 'flow', publicFlowId = '', csrf = '', importUrl = '', workspaces = [] } = {}) {
  const title = `Import "${name}"`;
  const attrs = `data-public-flow-id="${esc(publicFlowId)}" data-csrf="${esc(csrf)}" data-import-url="${esc(importUrl)}"`;
  if (!workspaces.length) {
    return `<div class="flows-modal" data-import-dialog role="dialog" aria-modal="true" aria-labelledby="flows-import-title" hidden ${attrs}>
    <div class="flows-modal-card">
      <h2 id="flows-import-title">${esc(title)}</h2>
      <p>Ask a workspace owner to import this flow.</p>
      <div class="flows-modal-actions"><button type="button" class="flows-btn" data-import-cancel>Close</button></div>
    </div>
  </div>`;
  }
  const wsOptions = workspaces.map((w) => `<option value="${esc(w.id)}" data-slug="${esc(w.slug || '')}" data-goals-url="${esc(w.goalsUrl || '/')}" data-goals="${esc(JSON.stringify(w.goals || []))}">${esc(w.name)}</option>`).join('');
  return `<div class="flows-modal" data-import-dialog role="dialog" aria-modal="true" aria-labelledby="flows-import-title" hidden ${attrs}>
    <div class="flows-modal-card">
      <h2 id="flows-import-title">${esc(title)}</h2>
      <p>This copies the flow into your workspace as a private flow. Schedules and run history aren't copied.</p>
      <label class="flows-field" for="flows-import-workspace">Workspace
        <select class="flows-select" id="flows-import-workspace" data-import-workspace>${wsOptions}</select>
      </label>
      <label class="flows-field" for="flows-import-goal">Goal
        <select class="flows-select" id="flows-import-goal" data-import-goal></select>
        <small data-import-goal-help>The imported flow is saved under this goal.</small>
      </label>
      <p class="flows-conn-help"><a href="${esc(workspaces[0].goalsUrl || '/')}" target="_blank" rel="noopener" data-import-open-goals hidden>Open Goals</a></p>
      <div class="flows-banner err" data-import-error hidden>Couldn't import this flow. Try again.</div>
      <div class="flows-modal-actions">
        <button type="button" class="flows-btn" data-import-cancel>Cancel</button>
        <button type="button" class="flows-btn primary" data-import-confirm disabled>Import flow</button>
      </div>
    </div>
  </div>`;
}

export function renderPublicFlowBody({ flow, signedIn = false, loginUrl = '/login' } = {}) {
  const def = {
    steps: Array.isArray(flow?.definition?.steps) ? flow.definition.steps : [],
    edges: Array.isArray(flow?.definition?.edges) ? flow.definition.edges : [],
    start_step_id: flow?.definition?.start_step_id ?? null,
  };
  const layout = normalizeLayout(flow?.layout);
  const depth = depthPositions(def);
  const positions = {};
  for (const step of def.steps) {
    positions[step.id] = layout[step.id] || depth[step.id] || { x: 24, y: 64 };
  }
  // Edge anchors with the editor's per-side slots so fan-in reads correctly.
  const order = new Map(def.steps.map((s, i) => [s.id, i]));
  const ins = new Map(def.steps.map((s) => [s.id, []]));
  const outs = new Map(def.steps.map((s) => [s.id, []]));
  for (const e of def.edges) {
    if (ins.has(e.to_step_id)) ins.get(e.to_step_id).push(e);
    if (outs.has(e.from_step_id)) outs.get(e.from_step_id).push(e);
  }
  for (const list of ins.values()) list.sort((a, b) => (order.get(a.from_step_id) ?? 0) - (order.get(b.from_step_id) ?? 0));
  const slotY = (base, i, total) => {
    if (total <= 1) return base;
    const pitch = Math.min(10, 32 / Math.max(1, total - 1));
    return base + (i - (total - 1) / 2) * pitch;
  };
  const anchors = new Map();
  for (const step of def.steps) {
    const pa = positions[step.id];
    const list = ins.get(step.id) || [];
    list.forEach((e, n) => {
      const pb = positions[e.from_step_id] || { x: 24, y: 64 };
      const outList = outs.get(e.from_step_id) || [];
      const outIdx = Math.max(0, outList.indexOf(e));
      anchors.set(`${e.from_step_id}->${e.to_step_id}`, {
        x1: pb.x + FLOWS_CARD_W,
        y1: slotY(pb.y + FLOWS_CARD_CENTRE_Y, outIdx, outList.length),
        x2: pa.x,
        y2: slotY(pa.y + FLOWS_CARD_CENTRE_Y, n, list.length),
      });
    });
  }
  let maxX = 0;
  let maxY = 0;
  for (const step of def.steps) {
    const p = positions[step.id];
    maxX = Math.max(maxX, p.x + FLOWS_CARD_W);
    maxY = Math.max(maxY, p.y + FLOWS_CARD_H);
  }
  const boxW = Math.max(maxX + 64, 320);
  const boxH = Math.max(maxY + 48, 260);
  const svgParts = [];
  for (const edge of def.edges) {
    const a = anchors.get(`${edge.from_step_id}->${edge.to_step_id}`);
    if (!a) continue;
    const dx = Math.min(180, Math.max(48, Math.abs(a.x2 - a.x1) / 2));
    const d = `M ${a.x1} ${a.y1} C ${a.x1 + dx} ${a.y1}, ${a.x2 - dx} ${a.y2}, ${a.x2} ${a.y2}`;
    svgParts.push(`<path d="${d}" marker-end="url(#flows-public-arrow)"></path>`);
  }
  const cards = def.steps.map((step) => {
    const isUser = isUserStep(step);
    const isStart = !isUser && step.id === def.start_step_id;
    const pos = positions[step.id] || { x: 24, y: 64 };
    const label = stepLabel(step);
    const cls = `flows-step-card${isStart ? ' is-start' : ''}${isUser ? ' is-user' : ''}`;
    const pills = isStart ? '<span class="flows-start-pill">START</span><span class="flows-start-entry" aria-hidden="true"></span>' : '';
    const inner = isUser
      ? `<span class="flows-step-card-top"><span class="flows-avatar user" aria-hidden="true">${PERSON_SVG}</span><span class="flows-step-title">${esc(label)}</span></span>
      <span class="flows-user-badge">Delivers to user</span>
      <span class="flows-user-note">Terminal step · no agent runs</span>`
      : `<span class="flows-step-card-top"><span class="flows-avatar" aria-hidden="true">${esc(agentInitials(step.agent_handle || label))}</span><span class="flows-step-title">${esc(label)}</span></span>
      <span class="flows-step-meta">${esc(step.agent_handle || 'No agent')}</span>
      <span class="flows-step-prompt">${esc(step.prompt || '')}</span>`;
    return `<div class="${cls}" data-step-id="${esc(step.id)}" data-step-kind="${isUser ? 'user' : 'agent'}"${isStart ? ' data-start="1"' : ''} style="left:${pos.x}px;top:${pos.y}px">${pills}${inner}</div>`;
  }).join('');
  const inputsOf = (stepId) => def.steps.filter((s) => def.edges.some((e) => e.to_step_id === stepId && e.from_step_id === s.id)).map((s) => stepLabel(s));
  const outputsOf = (stepId) => def.edges.filter((e) => e.from_step_id === stepId)
    .map((e) => stepLabel(def.steps.find((s) => s.id === e.to_step_id))).filter(Boolean);
  const stepItems = def.steps.map((step, i) => {
    const isUser = isUserStep(step);
    const isStart = !isUser && step.id === def.start_step_id;
    const inputs = inputsOf(step.id);
    const outputs = isUser ? [] : outputsOf(step.id);
    const fromText = isStart ? 'start' : (inputs.length ? inputs.join(', ') : '—');
    const toText = isUser ? 'End of flow' : (outputs.length ? `To: ${outputs.join(', ')}` : 'To: —');
    return `<li data-public-step="${esc(step.id)}" data-step-kind="${isUser ? 'user' : 'agent'}">
      <div class="flows-public-step-head">
        <span class="flows-public-step-num" aria-hidden="true">${i + 1}</span>
        <strong class="flows-public-step-name">${esc(stepLabel(step))}</strong>
        ${isStart ? '<span class="flows-start-pill flows-start-pill-static">START</span>' : ''}
        ${isUser ? '<span class="flows-user-badge">Delivers to user</span>' : `<span class="flows-public-step-agent">${esc(step.agent_handle || 'No agent')}</span>`}
      </div>
      <p class="flows-public-step-prompt">${isUser ? 'Delivers the combined input text to the user.' : esc(step.prompt || '')}</p>
      <p class="flows-public-step-meta">From: ${esc(fromText)} · ${esc(toText)}</p>
    </li>`;
  }).join('');
  const workspaceName = flow?.author?.workspace_name || 'Unknown workspace';
  const version = flow?.version ?? 1;
  let updatedText = '';
  const updatedMs = Date.parse(flow?.updated_at || '');
  if (Number.isFinite(updatedMs)) {
    const d = new Date(updatedMs);
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    updatedText = ` · Updated ${months[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
  }
  const importCta = signedIn
    ? '<button type="button" class="flows-btn primary" data-open-import>Import flow</button>'
    : `<a class="flows-btn primary" href="${esc(loginUrl)}">Import flow</a>`;
  const flowView = def.steps.length
    ? `<div class="flows-public-canvas-wrap">
      <div class="flows-public-bar"><span class="flows-public-bar-label">Flow</span><span class="flows-public-bar-mode">Read-only</span></div>
      <div class="flows-public-canvas-scroll">
        <div class="flows-public-canvas" aria-hidden="true" style="width:${boxW}px;height:${boxH}px">
          <svg class="flows-public-edges" width="${boxW}" height="${boxH}" viewBox="0 0 ${boxW} ${boxH}" preserveAspectRatio="none" aria-hidden="true">
            <defs><marker id="flows-public-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#64748B"></path></marker></defs>
            ${svgParts.join('')}
          </svg>
          ${cards}
        </div>
      </div>
    </div>
    <section class="flows-public-steps-wrap" aria-labelledby="flows-public-steps-title">
      <div class="flows-public-steps-head"><h2 id="flows-public-steps-title">Steps</h2><span class="flows-public-steps-count">${def.steps.length} ${def.steps.length === 1 ? 'step' : 'steps'}</span></div>
      <ol class="flows-public-steps">${stepItems}</ol>
    </section>`
    : '<p class="flows-public-empty">This flow has no steps yet.</p>';
  return `<div class="flows-public" data-public-flow="${esc(flow?.id || '')}">
    <header class="flows-public-head">
      <div class="flows-public-headmain">
        <p class="flows-public-kicker"><span class="flows-badge">Public flow</span> <span class="flows-public-version">v${esc(String(version))}</span></p>
        <h1>${esc(flow?.name || 'Flow')}</h1>
        ${flow?.description ? `<p class="flows-public-desc">${esc(flow.description)}</p>` : ''}
        <p class="flows-public-meta">Published by ${esc(workspaceName)}${esc(updatedText)}</p>
      </div>
      <div class="flows-public-cta">
        ${importCta}
        <p class="flows-public-cta-note">Copies into your workspace as a private flow.</p>
      </div>
    </header>
    ${flowView}
  </div>`;
}