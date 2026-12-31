// Flows M1 UI: list, new-flow form, canvas editor and its client behaviour.
// Field names follow Flows PRD v1 §5.2 / §5.3:
//   flow: id, workspace_id, name, goal_id, description, runner_agent, version,
//         definition_json { steps[], edges[] }, desired_schedule, created_by,
//         created_at, updated_at, archived_at
//   step: id, name, agent_handle, prompt, timeout_hours
//   edge: from_step_id, to_step_id
// The server routes own persistence; this module only renders and validates.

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
  .flows-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 44px; padding: 10px 16px; border: 1px solid #D1D5DB; border-radius: 8px; background: #fff; color: #0F172A; font: inherit; font-size: .95rem; font-weight: 600; text-decoration: none; cursor: pointer; }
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
  .flows-canvas-wrap { position: relative; min-width: 0; background: #F8FAFC; overflow: auto; }
  .flows-connect-bar { display: flex; align-items: center; gap: 8px; padding: 8px 12px; background: #fff; border-bottom: 1px solid #E5E7EB; font-size: .84rem; }
  .flows-connect-bar[hidden] { display: none; }
  .flows-connect-bar .flows-select { min-height: 36px; width: auto; max-width: 220px; }
  .flows-connect-label { font-weight: 600; color: #374151; }
  .flows-canvas { position: relative; min-width: 100%; min-height: 560px; height: 100%; background-image: radial-gradient(#CBD5E1 1px, transparent 1px); background-size: 16px 16px; }
  .flows-canvas-hint { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); width: 320px; max-width: calc(100% - 32px); padding: 20px; border: 1px dashed #94A3B8; border-radius: 12px; background: rgba(255,255,255,.92); text-align: center; color: #4B5563; }
  .flows-canvas-hint strong { display: block; color: #0F172A; font-size: 1rem; margin-bottom: 4px; }
  .flows-canvas-hint .flows-btn { margin-top: 10px; }
  .flows-canvas-hint[hidden] { display: none; }
  .flows-canvas-note { position: absolute; left: 12px; bottom: 12px; max-width: 360px; padding: 8px 10px; border-radius: 8px; background: #fff; border: 1px solid #E5E7EB; color: #4B5563; font-size: .78rem; box-shadow: 0 1px 2px rgba(0,0,0,.06); }
  .flows-canvas-note[hidden] { display: none; }
  .flows-connect-error { position: absolute; left: 12px; top: 12px; padding: 7px 10px; border-radius: 8px; background: #FEE2E2; color: #991B1B; border: 1px solid #FECACA; font-size: .82rem; font-weight: 600; }
  .flows-connect-error[hidden] { display: none; }
  .flows-edges { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; overflow: visible; }
  .flows-edge { fill: none; stroke: #64748B; stroke-width: 2; pointer-events: stroke; cursor: pointer; }
  .flows-edge:hover, .flows-edge.selected { stroke: #0F172A; stroke-width: 3; }
  .flows-edge.selected { filter: drop-shadow(0 0 4px #F5A524); }
  .flows-edge-hit { fill: none; stroke: transparent; stroke-width: 16; pointer-events: stroke; cursor: pointer; }
  .flows-step-card { position: absolute; width: 264px; min-height: 112px; padding: 12px; border: 1px solid #E5E7EB; border-radius: 12px; background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,.06); color: #0F172A; text-align: left; font: inherit; cursor: pointer; z-index: 2; }
  .flows-step-card.selected { border: 2px solid #0F172A; box-shadow: 0 0 0 4px rgba(245,165,36,.55), 0 1px 2px rgba(0,0,0,.06); }
  .flows-step-card.disconnected { border-left: 4px solid #F5A524; }
  .flows-step-card-top { display: flex; align-items: center; gap: 8px; }
  .flows-step-card-top .flows-avatar { flex-basis: 28px; width: 28px; height: 28px; }
  .flows-step-title { flex: 1; min-width: 0; font-size: .92rem; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .flows-step-meta { color: #4B5563; font-size: .78rem; margin-top: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .flows-step-meta.warn { color: #92400E; font-weight: 600; }
  .flows-step-prompt { color: #374151; font-size: .82rem; line-height: 1.35; margin-top: 6px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .flows-handle { position: absolute; width: 32px; height: 32px; border: 0; padding: 0; background: transparent; cursor: crosshair; display: inline-flex; align-items: center; justify-content: center; z-index: 3; }
  .flows-handle::after { content: ""; width: 10px; height: 10px; border-radius: 999px; border: 2px solid #64748B; background: #fff; }
  .flows-handle:hover::after, .flows-handle:focus-visible::after { border-color: #0F172A; background: #F5A524; }
  .flows-handle-out { right: -16px; top: 50%; transform: translateY(-50%); }
  .flows-handle-in { left: -16px; top: 50%; transform: translateY(-50%); opacity: 0; }
  .flows-step-card:hover .flows-handle-in, .flows-step-card.selected .flows-handle-in, .flows-handle-in:focus-visible { opacity: 1; }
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
  .flows-live { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0, 0, 0, 0); }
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
    .flows-mobile-step strong { display: block; }
    .flows-mobile-step .meta { color: #4B5563; font-size: .82rem; margin-top: 3px; }
    .flows-row { padding: 12px; }
    .flows-head .flows-btn { width: 100%; }
  }
`;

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
  const steps = Array.isArray(def.steps) ? def.steps.map((s) => ({
    id: String(s.id || ''),
    name: String(s.name || ''),
    agent_handle: String(s.agent_handle || ''),
    prompt: String(s.prompt || ''),
    timeout_hours: s.timeout_hours === undefined || s.timeout_hours === null ? 24 : Number(s.timeout_hours),
  })) : [];
  const edges = Array.isArray(def.edges) ? def.edges.map((e) => ({
    from_step_id: String(e.from_step_id || ''),
    to_step_id: String(e.to_step_id || ''),
  })) : [];
  return { steps, edges };
}

export function stepLabel(step) {
  return step?.name || step?.agent_handle || step?.id || 'Untitled step';
}

export function validateFlow(flow, { requireGoal = true } = {}) {
  const reasons = [];
  const name = String(flow?.name || '').trim();
  if (!name) reasons.push('Flow name is required.');
  if (requireGoal && !flow?.goal_id) reasons.push('Choose a goal.');
  if (!String(flow?.runner_agent || '').trim()) reasons.push('Choose a runner agent.');
  const { steps, edges } = normalizeDefinition(flow);
  if (steps.length === 0) reasons.push('Add at least one step.');
  const ids = new Set(steps.map((s) => s.id));
  const idCounts = new Map();
  for (const step of steps) {
    const id = String(step.id || '');
    idCounts.set(id, (idCounts.get(id) || 0) + 1);
    if (!id) reasons.push('Every step needs an id.');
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
  for (const step of steps) {
    if (incoming.get(step.id).length > 1) {
      reasons.push(`${stepLabel(step)} has more than one input.`);
    }
  }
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
  return reasons;
}

export function scheduleSummary(flow) {
  const desired = flow?.desired_schedule || null;
  let desiredObj = desired;
  if (typeof desiredObj === 'string') {
    try { desiredObj = JSON.parse(desiredObj); } catch { desiredObj = null; }
  }
  const schedules = Array.isArray(flow?.schedules) ? flow.schedules
    : Array.isArray(flow?.flow_schedules) ? flow.flow_schedules : [];
  const active = schedules.find((s) => s.status === 'active') || schedules.find((s) => !s.status) || null;
  const regText = active
    ? `registered by ${active.agent_handle || flow?.runner_agent || 'agent'}`
    : 'Not registered';
  let line = 'Not registered';
  if (desiredObj && desiredObj.enabled !== false) {
    const cadence = desiredObj.cadence || 'schedule';
    const time = desiredObj.time || '';
    const tz = desiredObj.timezone || '';
    line = `Requested ${[cadence, time, tz].filter(Boolean).join(' ')} · ${regText}`;
  } else if (desiredObj && desiredObj.enabled === false) {
    line = `Pause requested · ${regText}`;
  } else if (active) {
    line = active.cadence_text ? `${active.cadence_text} · ${regText}` : regText;
  }
  let status = 'Manual';
  if (desiredObj && desiredObj.enabled !== false) status = 'Active';
  if (desiredObj && desiredObj.enabled === false) status = 'Paused';
  if (!desiredObj && active) status = 'Active';
  const nextRun = active?.next_run_at || null;
  return { line, status, active, desired: desiredObj, nextRun };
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
  return { line: `Last run: ${fmtShort(when)} · ${state}`, state };
}

export function renderFlowsListBody({ ctx, flows = [], error = false, loading = false, flash = '', createError = false } = {}) {
  const base = ctx.base || '';
  const createHref = `${base}/flows/new`;
  const flashHtml = createError
    ? '<div class="flows-banner err" role="alert">Could not create the flow. Try again.</div>'
    : (flash ? `<div class="flows-banner ok" role="status">${esc(flash)}</div>` : '');
  let content = '';
  if (error) {
    content = `<div class="flows-banner err" role="alert" aria-label="Couldn't load flows">Could not load flows. <a href="${esc(base)}/flows">Retry</a></div>`;
  } else if (loading) {
    content = `<div class="flows-list" aria-busy="true" aria-label="Loading flows">
      <div class="flows-skeleton" role="status"><span></span><span></span><span></span></div>
      <div class="flows-skeleton" aria-hidden="true"><span></span><span></span><span></span></div>
      <div class="flows-skeleton" aria-hidden="true"><span></span><span></span><span></span></div>
    </div>`;
  } else if (!flows.length) {
    content = `<div class="flows-empty">
      <strong>No flows yet.</strong>
      Build one from your crew: drop an agent, write what it should do, connect the steps.
      <div>Build a flow to have your agents research, write and post on a schedule.</div>
      <a class="flows-btn primary" href="${esc(createHref)}">New flow</a>
    </div>`;
  } else {
    content = `<div class="flows-list">${flows.map((flow) => {
      const { steps } = normalizeDefinition(flow);
      const stepCount = Number.isFinite(Number(flow.step_count)) ? Number(flow.step_count) : steps.length;
      const chain = steps.map((s) => stepLabel(s)).join(' → ');
      const sched = scheduleSummary(flow);
      const last = lastRunSummary(flow);
      const runner = flow.runner_agent || 'unassigned';
      const href = `${base}/flows/${encodeURIComponent(flow.id)}`;
      return `<a class="flows-row" href="${esc(href)}" data-flow-id="${esc(flow.id)}">
        <div class="flows-row-top">
          <span class="flows-row-name">${esc(flow.name || 'Untitled flow')}</span>
          <span class="flows-row-status ${esc(String(sched.status).toLowerCase())}">${esc(sched.status)}</span>
        </div>
        <div class="flows-row-meta">${stepCount} ${stepCount === 1 ? 'step' : 'steps'}${chain ? ` · ${esc(chain)}` : ''} · runner: ${esc(runner)}</div>
        <div class="flows-row-grid">
          <span>${esc(sched.line)}</span>
          <span>${esc(last.line)}</span>
          <span>${sched.nextRun ? `Next run: ${esc(fmtShort(sched.nextRun))} · reported by agent` : 'Next run: —'}</span>
        </div>
      </a>`;
    }).join('')}</div>`;
  }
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

function paletteHtml(agents, crewFallback, crewError = false) {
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
  return `${fallbackNote}${html}`;
}

function stepCardHtml(step, index, agents = []) {
  const label = stepLabel(step);
  const agent = agents.find((a) => agentHandle(a) === step.agent_handle) || null;
  const conn = agent ? connectionLabel(agent) : 'Agent no longer in this workspace';
  const warn = agent && connectionState(agent) === 'not_connected';
  return `<button type="button" class="flows-step-card${warn ? ' disconnected' : ''}" data-step-id="${esc(step.id)}" data-step-index="${index}" style="left:${16 + index * 300}px;top:80px">
    <span class="flows-step-card-top">
      <span class="flows-avatar" aria-hidden="true">${esc(agentInitials(step.agent_handle || label))}</span>
      <span class="flows-step-title">${esc(label)}</span>
    </span>
    <span class="flows-step-meta${warn ? ' warn' : ''}">${esc(step.agent_handle || 'No agent')} · ${esc(conn)}</span>
    <span class="flows-step-prompt">${esc(step.prompt || 'No prompt yet.')}</span>
    <span class="flows-handle flows-handle-in" aria-hidden="true"></span>
    <span class="flows-handle flows-handle-out" data-handle-out="${esc(step.id)}" aria-hidden="true"></span>
  </button>`;
}

export function renderFlowEditorBody({ ctx, flow, agents = [], crewFallback = false, crewError = false, savedAt = null, readOnly = false } = {}) {
  const base = ctx.base || '';
  const def = normalizeDefinition(flow);
  const reasons = validateFlow(flow);
  const valid = reasons.length === 0;
  const state = {
    flow: {
      id: flow.id,
      name: flow.name || '',
      goal_id: flow.goal_id || '',
      description: flow.description || '',
      runner_agent: flow.runner_agent || '',
      version: flow.version || 1,
      definition_json: def,
      desired_schedule: flow.desired_schedule || null,
    },
    agents: agents.map((a) => ({
      agent_handle: agentHandle(a),
      display_name: agentDisplayName(a),
      role: a.role || a.role_key || '',
      title: a.title || '',
      team: a.team || '',
      connected: connectionState(a) === 'connected' ? true : connectionState(a) === 'not_connected' ? false : null,
    })),
    savedAt: savedAt || flow.updated_at || null,
    saveUrl: `${base}/flows/${encodeURIComponent(flow.id)}/save`,
    csrf: ctx.csrf || '',
  };
  const stateJson = esc(JSON.stringify(state));
  const sched = scheduleSummary(flow);
  const agentOptions = ['<option value="">Choose a runner…</option>'].concat(agents.map((a) => agentOptionHtml(a, flow.runner_agent || ''))).join('');
  const agentList = agents.map((a) => `<option value="${esc(agentHandle(a))}">${esc(agentDisplayName(a))}</option>`).join('');
  const noneConnected = agents.length > 0 && agents.every((a) => connectionState(a) === 'not_connected');
  const strip = `<div class="flows-strip">
    <span>${esc(sched.line)}</span>
    ${sched.nextRun ? `<span>Next run: ${esc(fmtShort(sched.nextRun))} · reported by agent</span>` : ''}
    ${noneConnected ? '<span class="flows-banner info" style="margin:0">No agents are connected. You can build the flow now; runs start once an agent is connected.</span>' : ''}
    <label class="flows-runner-field" for="flow-runner-agent">Run by
      <select id="flow-runner-agent" name="runner_agent" data-runner-select>${agentOptions}</select>
    </label>
  </div>`;
  const reasonsHtml = reasons.map((r) => `<li>${esc(r)}</li>`).join('');
  return `<div class="flows-editor-header">
    <a class="flows-back" href="${esc(base)}/flows">← Flows</a>
    <input class="flows-name-input" type="text" name="name" value="${esc(flow.name || '')}" aria-label="Flow name" data-flow-name maxlength="200">
    <div class="flows-tabs" role="tablist" aria-label="Flow views">
      <a class="flows-tab" href="${esc(base)}/flows/${encodeURIComponent(flow.id)}" aria-current="page">Editor</a>
      <a class="flows-tab" href="${esc(base)}/flows/${encodeURIComponent(flow.id)}/runs">Runs</a>
    </div>
    <span class="flows-save-state" data-save-state aria-live="polite">${savedAt ? `Saved ${esc(fmtShort(savedAt))}` : 'Saved'}</span>
    <div class="flows-save-wrap">
      <ul class="flows-save-reasons" data-save-reasons aria-live="polite">${reasonsHtml}</ul>
      <button type="button" class="flows-btn primary" data-save-flow${valid ? '' : ' disabled'}>Save</button>
      <form method="post" action="${esc(base)}/flows/${encodeURIComponent(flow.id)}/delete" style="margin:0">
        ${ctx.csrf ? `<input type="hidden" name="_csrf" value="${esc(ctx.csrf)}">` : ''}
        <button type="submit" class="flows-btn danger small" data-delete-flow>Delete flow</button>
      </form>
    </div>
  </div>
  ${strip}
  <div class="flows-mobile-note">Editing flows is available on a larger screen.</div>
  <div class="flows-mobile-list" data-mobile-steps>
    ${def.steps.length ? def.steps.map((step, i) => `<div class="flows-mobile-step"><strong>${i + 1}. ${esc(stepLabel(step))}</strong><div class="meta">${esc(step.agent_handle || 'No agent')}</div><div class="meta">${esc(step.prompt || 'No prompt yet.')}</div></div>`).join('') : '<div class="flows-empty">Drag an agent here to add the first step</div>'}
  </div>
  <div class="flows-editor" data-flows-editor data-state="${stateJson}" data-read-only="${readOnly ? '1' : '0'}">
    <aside class="flows-palette" aria-label="Agents">
      <div class="flows-palette-head">
        <h2>Agents</h2>
        <button type="button" class="flows-btn small" data-add-step${agents.length ? '' : ' disabled'}>+ Add step</button>
      </div>
      <label class="sr-only" for="flows-agent-search">Search agents</label>
      <input class="flows-input" id="flows-agent-search" type="search" placeholder="Search agents" data-agent-search>
      <div class="flows-palette-empty" data-search-empty hidden>No agents match. <button type="button" class="flows-btn small" data-clear-search>Clear</button></div>
      <div data-palette-list>${paletteHtml(agents, crewFallback, crewError)}</div>
      <p class="flows-palette-note"><a href="https://crew.tenon.page" target="_blank" rel="noopener">Manage agents in Crew ↗</a></p>
    </aside>
    <section class="flows-canvas-wrap" aria-label="Flow canvas">
      <div class="flows-connect-bar" data-connect-bar hidden>
        <span class="flows-connect-label">Connect steps</span>
        <label class="sr-only" for="flows-connect-from">From step</label>
        <select class="flows-select" id="flows-connect-from" data-connect-from></select>
        <span aria-hidden="true">→</span>
        <label class="sr-only" for="flows-connect-to">To step</label>
        <select class="flows-select" id="flows-connect-to" data-connect-to></select>
        <button type="button" class="flows-btn small" data-connect-btn>Connect</button>
        <button type="button" class="flows-btn small danger" data-remove-edge hidden>Remove connection</button>
      </div>
      <div class="flows-canvas" data-canvas>
        <div class="flows-canvas-hint" data-canvas-empty${def.steps.length ? ' hidden' : ''}>
          <strong>Add your first step</strong>
          Drag an agent here to add the first step, or use Add step.
          <button type="button" class="flows-btn primary" data-add-step${agents.length ? '' : ' disabled'}>Add step</button>
        </div>
        <div class="flows-connect-error" data-connection-error role="alert" hidden></div>
        <svg class="flows-edges" data-edges aria-hidden="true"></svg>
        <div data-step-layer>${def.steps.map((step, i) => stepCardHtml(step, i, agents)).join('')}</div>
        <div class="flows-canvas-note" data-canvas-hint${def.edges.length ? ' hidden' : ''}>Drag from a step's right edge to connect it to the next step.</div>
      </div>
    </section>
    <aside class="flows-inspector" data-inspector hidden aria-label="Step panel">
      <div class="flows-inspector-head">
        <h2>Step</h2>
        <button type="button" class="flows-icon-btn" data-close-inspector aria-label="Close step panel">×</button>
      </div>
      <div class="flows-inspector-agent">
        <span class="flows-avatar" data-inspector-avatar aria-hidden="true">?</span>
        <span class="flows-palette-main">
          <span class="flows-palette-name" data-inspector-agent-name>No agent</span>
          <span class="flows-palette-meta" data-inspector-agent-meta></span>
        </span>
      </div>
      <label class="flows-field" for="step-agent">Agent
        <select class="flows-select" id="step-agent" data-step-agent>${agentList}</select>
      </label>
      <label class="flows-field" for="step-name">Name <small>(optional)</small>
        <input class="flows-input" id="step-name" type="text" data-step-name maxlength="200" placeholder="Agent display name">
      </label>
      <label class="flows-field" for="step-prompt">Prompt
        <textarea class="flows-textarea" id="step-prompt" data-step-prompt rows="6" placeholder="Research the last 24h of news on &lt;topic&gt; and summarize"></textarea>
        <small>This is what the agent is asked to do. If a step connects into this one, its output is added below your prompt as context.</small>
      </label>
      <label class="flows-field" for="step-timeout">Timeout (hours)
        <input class="flows-input" id="step-timeout" type="number" data-step-timeout min="1" max="720" step="1" value="24">
      </label>
      <label class="flows-field" for="step-input-from">Input from
        <select class="flows-select" id="step-input-from" data-step-input-from></select>
        <small>Choose the step whose output feeds this one, or None. Changing this replaces the current connection.</small>
      </label>
      <button type="button" class="flows-btn danger flows-inspector-danger" data-delete-step>Delete step</button>
    </aside>
  </div>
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
  var agents = Array.isArray(state.agents) ? state.agents : [];
  var dirty = false;
  var selectedStepId = null;
  var selectedEdge = null;
  var positions = {};
  var seq = 0;
  var saveUrl = state.saveUrl || '';
  var csrf = state.csrf || '';
  var base = (root.closest('main') ? '' : '');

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
  var connectBar = root.querySelector('[data-connect-bar]');
  var connectFrom = root.querySelector('[data-connect-from]');
  var connectTo = root.querySelector('[data-connect-to]');
  var connectBtn = root.querySelector('[data-connect-btn]');
  var removeEdgeBtn = root.querySelector('[data-remove-edge]');
  var mobileSteps = document.querySelector('[data-mobile-steps]');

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
  function fmtShort(iso) {
    var ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return iso || '';
    var d = new Date(ms);
    var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    function pad(n) { return String(n).padStart(2, '0'); }
    return months[d.getUTCMonth()] + ' ' + d.getUTCDate() + ', ' + d.getUTCFullYear() + ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ' UTC';
  }
  function announce(text) { if (live) live.textContent = text; }
  function markDirty() { dirty = true; updateSaveState(); }
  function updateSaveState() {
    if (!saveState) return;
    saveState.textContent = dirty ? 'Unsaved changes' : (state.savedAt ? 'Saved ' + fmtShort(state.savedAt) : 'Saved');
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
    for (var m = 0; m < steps.length; m++) {
      if (incoming[steps[m].id].length > 1) reasons.push(labelOf(steps[m]) + ' has more than one input.');
    }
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
    return reasons;
  }
  function refreshValidation() {
    var reasons = validate();
    if (saveReasons) saveReasons.innerHTML = reasons.map(function (r) { return '<li>' + escHtml(r) + '</li>'; }).join('');
    if (saveBtn) saveBtn.disabled = reasons.length > 0;
    return reasons;
  }
  function ensurePositions() {
    var steps = flow.definition_json.steps;
    var incoming = {};
    var outgoing = {};
    for (var i = 0; i < steps.length; i++) { incoming[steps[i].id] = 0; outgoing[steps[i].id] = []; }
    for (var j = 0; j < flow.definition_json.edges.length; j++) {
      var e = flow.definition_json.edges[j];
      if (incoming[e.to_step_id] !== undefined) incoming[e.to_step_id]++;
      if (outgoing[e.from_step_id]) outgoing[e.from_step_id].push(e.to_step_id);
    }
    var col = {};
    function depth(id, guard) {
      if (col[id] !== undefined) return col[id];
      if (guard > steps.length) return 0;
      var max = 0;
      for (var a = 0; a < steps.length; a++) {
        var s = steps[a];
        for (var b = 0; b < flow.definition_json.edges.length; b++) {
          var ed = flow.definition_json.edges[b];
          if (ed.to_step_id === id && ed.from_step_id === s.id) max = Math.max(max, depth(s.id, guard + 1) + 1);
        }
      }
      col[id] = max;
      return max;
    }
    var rowByCol = {};
    for (var k = 0; k < steps.length; k++) {
      var id = steps[k].id;
      if (!positions[id]) {
        var c = depth(id, 0);
        var r = rowByCol[c] || 0;
        rowByCol[c] = r + 1;
        positions[id] = { x: 24 + c * 300, y: 64 + r * 150 };
      }
    }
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
    var agent = agentFor(step.agent_handle);
    var conn = agent ? (agent.connected === true ? 'Connected' : agent.connected === false ? 'Not connected' : 'Connection unknown') : 'Agent no longer in this workspace';
    var warn = agent && agent.connected === false;
    var pos = positions[step.id] || { x: 24, y: 64 };
    return '<button type="button" class="flows-step-card' + (selectedStepId === step.id ? ' selected' : '') + (warn ? ' disconnected' : '') + '" data-step-id="' + escHtml(step.id) + '" style="left:' + pos.x + 'px;top:' + pos.y + 'px">' +
      '<span class="flows-step-card-top"><span class="flows-avatar" aria-hidden="true">' + escHtml(initials(step.agent_handle || label)) + '</span><span class="flows-step-title">' + escHtml(label) + '</span></span>' +
      '<span class="flows-step-meta' + (warn ? ' warn' : '') + '">' + escHtml(step.agent_handle || 'No agent') + ' · ' + escHtml(conn) + '</span>' +
      '<span class="flows-step-prompt">' + escHtml(step.prompt || 'No prompt yet.') + '</span>' +
      '<span class="flows-handle flows-handle-in" aria-hidden="true"></span>' +
      '<span class="flows-handle flows-handle-out" data-handle-out="' + escHtml(step.id) + '" aria-hidden="true"></span>' +
      '</button>';
  }
  function renderEdges() {
    if (!edgesSvg) return;
    var rect = canvas.getBoundingClientRect();
    edgesSvg.setAttribute('viewBox', '0 0 ' + Math.max(canvas.scrollWidth, rect.width) + ' ' + Math.max(canvas.scrollHeight, rect.height));
    var html = '<defs><marker id="flows-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#64748B"></path></marker></defs>';
    for (var i = 0; i < flow.definition_json.edges.length; i++) {
      var e = flow.definition_json.edges[i];
      var a = positions[e.from_step_id];
      var b = positions[e.to_step_id];
      if (!a || !b) continue;
      var x1 = a.x + 264;
      var y1 = a.y + 56;
      var x2 = b.x;
      var y2 = b.y + 56;
      var dx = Math.max(40, Math.abs(x2 - x1) / 2);
      var d = 'M ' + x1 + ' ' + y1 + ' C ' + (x1 + dx) + ' ' + y1 + ', ' + (x2 - dx) + ' ' + y2 + ', ' + x2 + ' ' + y2;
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
  function renderSteps() {
    if (!stepLayer) return;
    stepLayer.innerHTML = flow.definition_json.steps.map(stepCardHtml).join('');
    var cards = stepLayer.querySelectorAll('.flows-step-card');
    for (var i = 0; i < cards.length; i++) {
      (function (card) {
        card.addEventListener('click', function (ev) {
          if (ev.target && ev.target.classList && ev.target.classList.contains('flows-handle')) return;
          selectStep(card.getAttribute('data-step-id'));
        });
        card.addEventListener('keydown', function (ev) {
          if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); selectStep(card.getAttribute('data-step-id')); }
          if (ev.key === 'Delete' || ev.key === 'Backspace') { ev.preventDefault(); deleteStep(card.getAttribute('data-step-id')); }
        });
      })(cards[i]);
    }
    var handles = stepLayer.querySelectorAll('[data-handle-out]');
    for (var h = 0; h < handles.length; h++) {
      (function (handle) {
        handle.addEventListener('pointerdown', function (ev) {
          ev.preventDefault();
          ev.stopPropagation();
          startConnect(handle.getAttribute('data-handle-out'), ev);
        });
      })(handles[h]);
    }
  }
  function renderInspector() {
    if (!inspector) return;
    if (!selectedStepId) { inspector.hidden = true; return; }
    var step = stepById(selectedStepId);
    if (!step) { selectedStepId = null; inspector.hidden = true; return; }
    inspector.hidden = false;
    var agent = agentFor(step.agent_handle);
    var nameEl = inspector.querySelector('[data-inspector-agent-name]');
    var metaEl = inspector.querySelector('[data-inspector-agent-meta]');
    var avatarEl = inspector.querySelector('[data-inspector-avatar]');
    var display = agent ? (agent.display_name || step.agent_handle) : (step.agent_handle || 'No agent');
    if (nameEl) nameEl.textContent = display;
    if (metaEl) metaEl.textContent = agent ? (agent.connected === true ? 'Connected' : agent.connected === false ? 'Not connected' : 'Connection unknown') : 'Agent no longer in this workspace';
    if (avatarEl) avatarEl.textContent = initials(display);
    var agentSel = inspector.querySelector('[data-step-agent]');
    if (agentSel) agentSel.value = step.agent_handle || '';
    var nameIn = inspector.querySelector('[data-step-name]');
    if (nameIn && document.activeElement !== nameIn) nameIn.value = step.name || '';
    var prompt = inspector.querySelector('[data-step-prompt]');
    if (prompt && document.activeElement !== prompt) prompt.value = step.prompt || '';
    var timeout = inspector.querySelector('[data-step-timeout]');
    if (timeout) timeout.value = step.timeout_hours === undefined || step.timeout_hours === null ? 24 : step.timeout_hours;
    var inputFrom = inspector.querySelector('[data-step-input-from]');
    if (inputFrom) {
      var incoming = '';
      for (var ei = 0; ei < flow.definition_json.edges.length; ei++) {
        if (flow.definition_json.edges[ei].to_step_id === step.id) { incoming = flow.definition_json.edges[ei].from_step_id; break; }
      }
      var inputOpts = '<option value="">None</option>' + flow.definition_json.steps.filter(function (s) { return s.id !== step.id; }).map(function (s) {
        return '<option value="' + escHtml(s.id) + '">' + escHtml(labelOf(s)) + '</option>';
      }).join('');
      inputFrom.innerHTML = inputOpts;
      inputFrom.value = incoming;
    }
  }
  function renderConnectBar() {
    if (!connectBar || !connectFrom || !connectTo) return;
    var steps = flow.definition_json.steps;
    connectBar.hidden = steps.length < 2;
    if (removeEdgeBtn) removeEdgeBtn.hidden = !selectedEdge;
    if (steps.length < 2) return;
    var fromVal = connectFrom.value;
    var toVal = connectTo.value;
    var opts = '<option value="">Choose a step…</option>' + steps.map(function (s) {
      return '<option value="' + escHtml(s.id) + '">' + escHtml(labelOf(s)) + '</option>';
    }).join('');
    connectFrom.innerHTML = opts;
    connectTo.innerHTML = opts;
    if (fromVal) connectFrom.value = fromVal;
    if (toVal) connectTo.value = toVal;
  }
  function renderMobile() {
    if (!mobileSteps) return;
    if (!flow.definition_json.steps.length) { mobileSteps.innerHTML = '<div class="flows-empty">Drag an agent here to add the first step</div>'; return; }
    mobileSteps.innerHTML = flow.definition_json.steps.map(function (step, i) {
      return '<div class="flows-mobile-step"><strong>' + (i + 1) + '. ' + escHtml(labelOf(step)) + '</strong><div class="meta">' + escHtml(step.agent_handle || 'No agent') + '</div><div class="meta">' + escHtml(step.prompt || 'No prompt yet.') + '</div></div>';
    }).join('');
  }
  function renderAll() {
    ensurePositions();
    renderSteps();
    renderEdges();
    renderInspector();
    renderConnectBar();
    renderMobile();
    if (canvasEmpty) canvasEmpty.hidden = flow.definition_json.steps.length > 0;
    if (canvasHint) canvasHint.hidden = flow.definition_json.edges.length > 0;
    refreshValidation();
    updateSaveState();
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
    var agent = agentFor(handle);
    var display = agent ? (agent.display_name || handle) : handle;
    var id = 'stp_' + Date.now().toString(36) + '_' + (++seq);
    var pos = opts.position || nextFreePosition();
    positions[id] = { x: Math.max(16, Math.round(pos.x)), y: Math.max(16, Math.round(pos.y)) };
    flow.definition_json.steps.push({ id: id, name: '', agent_handle: handle, prompt: '', timeout_hours: 24 });
    if (!flow.runner_agent) {
      flow.runner_agent = handle;
      if (runnerSelect) runnerSelect.value = handle;
    }
    selectedStepId = id;
    selectedEdge = null;
    markDirty();
    renderAll();
    var prompt = inspector && inspector.querySelector('[data-step-prompt]');
    if (prompt) { try { prompt.focus(); } catch (e) {} }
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
    markDirty();
    renderAll();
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
  function canConnect(fromId, toId) {
    if (fromId === toId) return 'A step cannot connect to itself.';
    for (var i = 0; i < flow.definition_json.edges.length; i++) {
      var e = flow.definition_json.edges[i];
      if (e.from_step_id === fromId && e.to_step_id === toId) return 'That connection already exists.';
      if (e.to_step_id === toId) return labelOf(stepById(toId)) + ' already has an input.';
    }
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
  function startConnect(fromId, ev) {
    showConnectError('');
    var canvasRect = canvas.getBoundingClientRect();
    var ghost = document.createElement('div');
    ghost.className = 'flows-connect-ghost';
    ghost.style.position = 'absolute';
    ghost.style.width = '2px';
    ghost.style.background = '#0F172A';
    ghost.style.pointerEvents = 'none';
    ghost.style.zIndex = '10';
    var startPos = positions[fromId] || { x: 24, y: 64 };
    var x1 = startPos.x + 264;
    var y1 = startPos.y + 56;
    canvas.appendChild(ghost);
    function move(e) {
      var x = e.clientX - canvasRect.left + canvas.scrollLeft;
      var y = e.clientY - canvasRect.top + canvas.scrollTop;
      ghost.style.left = Math.min(x1, x) + 'px';
      ghost.style.top = Math.min(y1, y) + 'px';
      ghost.style.width = Math.abs(x - x1) + 'px';
      ghost.style.height = Math.abs(y - y1) + 'px';
    }
    function cleanup() {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('keydown', key);
      if (ghost.parentNode) ghost.parentNode.removeChild(ghost);
    }
    function up(e) {
      cleanup();
      var target = document.elementFromPoint(e.clientX, e.clientY);
      var card = target && target.closest ? target.closest('.flows-step-card') : null;
      if (!card) return;
      var toId = card.getAttribute('data-step-id');
      var err = canConnect(fromId, toId);
      if (err) { showConnectError(err); return; }
      flow.definition_json.edges.push({ from_step_id: fromId, to_step_id: toId });
      markDirty();
      renderAll();
      announce('Connected ' + labelOf(stepById(fromId)) + ' to ' + labelOf(stepById(toId)) + '.');
    }
    function key(e) { if (e.key === 'Escape') cleanup(); }
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('keydown', key);
  }

  // Palette interactions.
  var paletteRows = root.querySelectorAll('.flows-palette-row');
  for (var pr = 0; pr < paletteRows.length; pr++) {
    (function (row) {
      row.addEventListener('click', function () { addStep(row.getAttribute('data-agent-handle')); });
      row.addEventListener('dragstart', function (ev) {
        if (ev.dataTransfer) {
          ev.dataTransfer.setData('text/plain', row.getAttribute('data-agent-handle'));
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
  if (connectBtn) connectBtn.addEventListener('click', function () {
    var fromId = connectFrom ? connectFrom.value : '';
    var toId = connectTo ? connectTo.value : '';
    if (!fromId || !toId) { showConnectError('Choose two steps to connect.'); return; }
    var err = canConnect(fromId, toId);
    if (err) { showConnectError(err); return; }
    showConnectError('');
    flow.definition_json.edges.push({ from_step_id: fromId, to_step_id: toId });
    markDirty();
    renderAll();
    announce('Connected ' + labelOf(stepById(fromId)) + ' to ' + labelOf(stepById(toId)) + '.');
  });
  if (removeEdgeBtn) removeEdgeBtn.addEventListener('click', function () {
    if (!selectedEdge) return;
    removeEdge(selectedEdge.from_step_id, selectedEdge.to_step_id);
  });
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
    canvas.addEventListener('dragover', function (ev) { ev.preventDefault(); });
    canvas.addEventListener('drop', function (ev) {
      ev.preventDefault();
      var handle = ev.dataTransfer ? ev.dataTransfer.getData('text/plain') : '';
      if (!handle) return;
      var rect = canvas.getBoundingClientRect();
      addStep(handle, { position: { x: ev.clientX - rect.left + canvas.scrollLeft - 132, y: ev.clientY - rect.top + canvas.scrollTop - 56 } });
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
    var inputFromSel = inspector.querySelector('[data-step-input-from]');
    if (inputFromSel) inputFromSel.addEventListener('change', function () {
      var step = stepById(selectedStepId); if (!step) return;
      var fromId = inputFromSel.value;
      var previous = '';
      for (var i = 0; i < flow.definition_json.edges.length; i++) {
        if (flow.definition_json.edges[i].to_step_id === step.id) { previous = flow.definition_json.edges[i].from_step_id; break; }
      }
      flow.definition_json.edges = flow.definition_json.edges.filter(function (e) { return e.to_step_id !== step.id; });
      if (fromId) {
        var err = canConnect(fromId, step.id);
        if (err) {
          if (previous) flow.definition_json.edges.push({ from_step_id: previous, to_step_id: step.id });
          renderAll();
          showConnectError(err);
          return;
        }
        flow.definition_json.edges.push({ from_step_id: fromId, to_step_id: step.id });
      }
      showConnectError('');
      markDirty();
      renderAll();
      announce(fromId ? 'Connected ' + labelOf(stepById(fromId)) + ' to ' + labelOf(step) + '.' : 'Connection removed.');
    });
    var delBtn = inspector.querySelector('[data-delete-step]');
    if (delBtn) delBtn.addEventListener('click', function () { if (selectedStepId) deleteStep(selectedStepId); });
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
      if (data.flow) { state.flow = data.flow; }
      saveBtn.textContent = 'Save';
      saveBtn.disabled = false;
      updateSaveState();
      announce('Saved.');
    }).catch(function () {
      saveBtn.textContent = 'Save';
      saveBtn.disabled = false;
      var banner = document.createElement('div');
      banner.className = 'flows-banner err';
      banner.setAttribute('role', 'alert');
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

  renderAll();
})();`;
