// Tenon Workforce M1 — task link by agent_handle.
// The task service stores owner_agent = employee.agent_handle (PRD section 13).
// Pure shaping helpers; the store performs the read.

function parseJson(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function taskLinkOut(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title ?? null,
    outcome: row.outcome ?? null,
    state: row.state ?? null,
    project: row.project ?? null,
    goal_id: row.goal_id ?? null,
    owner_agent: row.owner_agent ?? null,
    next_check_at: row.next_check_at ?? null,
    needs_by: row.needs_by ?? null,
    completed_at: row.completed_at ?? null,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
  };
}

export function actionItemLinkOut(row) {
  if (!row) return null;
  return {
    id: row.id,
    task_id: row.task_id ?? null,
    headline: row.headline ?? null,
    question: row.question ?? null,
    kind: row.kind ?? null,
    status: row.status ?? null,
    needs_by: row.needs_by ?? null,
    answer: row.answer ?? null,
    answered_at: row.answered_at ?? null,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
  };
}

export function buildWorkResponse(employee, { tasks = [], actionItems = [], action_items = [], linkedBy = 'agent_handle' } = {}) {
  const items = actionItems.length ? actionItems : action_items;
  return {
    employee_id: employee.id,
    display_name: employee.display_name ?? null,
    agent_handle: employee.agent_handle ?? null,
    linked_by: employee.agent_handle ? linkedBy : null,
    linked: Boolean(employee.agent_handle),
    tasks: tasks.map(taskLinkOut),
    action_items: items.map(actionItemLinkOut),
    counts: {
      tasks: tasks.length,
      action_items: items.length,
      open_action_items: items.filter((a) => a.status === 'open').length,
    },
  };
}

export { parseJson };
