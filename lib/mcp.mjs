// Tenon MCP endpoint (Streamable HTTP, stateless, JSON-RPC 2.0).
//
// The SDK is imported lazily inside serveMcpRequest so the default
// TENON_AUTH=off SQLite server still starts without node_modules. All tool
// handlers are supplied by server.mjs and map 1:1 onto the existing REST core
// handlers; this module owns only protocol plumbing and tool metadata.

import {
  STATES,
  GOAL_STATES,
  GOAL_KINDS,
  GOAL_CHECK_RESULTS,
  ACTION_ITEM_KINDS,
  PRIORITIES,
} from './core.mjs';

const TASK_STATES = [...STATES];
const GOAL_STATE_VALUES = [...GOAL_STATES];
const GOAL_KIND_VALUES = [...GOAL_KINDS];
const GOAL_CHECK_RESULT_VALUES = [...GOAL_CHECK_RESULTS];
const ACTION_ITEM_KIND_VALUES = [...ACTION_ITEM_KINDS];
const PRIORITY_VALUES = [...PRIORITIES];

const object = (properties = {}, required = []) => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
});

const idProp = (description) => ({ type: 'string', description });
const isoProp = (description) => ({ type: 'string', description });
const linksProp = {
  type: 'array',
  items: { type: 'string' },
  description: 'Optional list of artifact links.',
};
const conditionProp = {
  description: 'Condition to evaluate (JSON value or string).',
};
const priorityProp = {
  type: 'string',
  enum: PRIORITY_VALUES,
  description: 'Priority: high, medium or low. Defaults to medium on create.',
};
const ownerFilterProp = {
  anyOf: [{ type: 'string' }, { type: 'null' }],
  description: 'Owner filter: "me", a usr_... id, or "null"/"unassigned" for open tasks with no current-member owner.',
};
const assigneeFilterProp = {
  anyOf: [{ type: 'string' }, { type: 'null' }],
  description: 'Assignee filter: "me", a usr_... id, or "null"/"unassigned" for items with no current-member assignee.',
};
const mineProp = {
  type: 'boolean',
  description: 'Only mine: items/tasks on the signed-in session user. Requires a session; hosted API keys get 400 mine_requires_session.',
};
const ownerUserProp = {
  anyOf: [{ type: 'string' }, { type: 'null' }],
  description: 'Owner (human) user id (usr_...), or null to clear. Owner is the human; Agent is owner_agent.',
};
const ownerEmailProp = {
  anyOf: [{ type: 'string' }, { type: 'null' }],
  description: 'Owner (human) email; must be a current workspace member. Owner is the human; Agent is owner_agent.',
};
const assigneeUserProp = {
  anyOf: [{ type: 'string' }, { type: 'null' }],
  description: 'Assignee (human) user id (usr_...), or null to unassign.',
};
const assigneeEmailProp = {
  anyOf: [{ type: 'string' }, { type: 'null' }],
  description: 'Assignee (human) email; must be a current workspace member.',
};
const optionsProp = {
  type: 'array',
  items: {
    anyOf: [
      { type: 'string' },
      {
        type: 'object',
        properties: {
          key: { type: 'string' },
          label: { type: 'string' },
          consequence: { type: 'string' },
          recommended: { type: 'boolean' },
        },
      },
    ],
  },
  description: 'Decision options (1-4), as strings or {key,label,consequence,recommended}.',
};

export const MCP_TOOLS = [
  {
    name: 'list_goals',
    scope: 'tasks:read',
    description: 'List workspace goals with counts and open blocked items. Pass system="misc" for only the Misc goal.',
    inputSchema: object({
      system: { type: 'string', enum: ['misc'], description: 'Optional filter: "misc" returns only the workspace Misc goal.' },
    }),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'get_goal',
    scope: 'tasks:read',
    description: 'Get one goal with counts, blocked items, tasks, action items and history.',
    inputSchema: object({ id: idProp('Goal id (goal_...).') }, ['id']),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'create_goal',
    scope: 'tasks:write',
    description: 'Create a goal. state defaults to active; priority defaults to medium; kind defaults to dated.',
    inputSchema: object({
      title: { type: 'string' },
      outcome: { type: 'string' },
      status_note: { type: 'string' },
      next_steps: { type: 'string', description: 'Optional next steps (max 240 chars).' },
      context_ref: { type: 'string', description: 'Optional Context4 pointer (<login>/<context_id>).' },
      state: { type: 'string', enum: GOAL_STATE_VALUES },
      owner_agent: { type: 'string' },
      target_date: { type: 'string', description: 'ISO date (YYYY-MM-DD).' },
      kind: { type: 'string', enum: GOAL_KIND_VALUES, description: 'Goal kind: dated (default) or standing.' },
      condition: { type: 'string', description: 'Standing only: one testable sentence (max 500 chars).' },
      cadence_days: { type: 'integer', minimum: 1, maximum: 90, description: 'Standing only: check cadence in days.' },
      metric_key: { type: 'string', description: 'Result binding: metric key (^[a-z][a-z0-9_]*$, max 64). All-or-none with metric_label and metric_target.' },
      metric_label: { type: 'string', description: 'Result binding: unit label (1-24 chars).' },
      metric_target: { type: 'integer', minimum: 1, description: 'Result binding: positive integer target.' },
      metric_reached_at: { type: 'string', description: 'Result binding: ISO date (YYYY-MM-DD) when the target was reached, or null.' },
      priority: priorityProp,
      created_by: { type: 'string', description: 'Ignored on hosted API keys (actor is key:<prefix>).' },
    }, ['title', 'outcome']),
  },
  {
    name: 'patch_goal',
    scope: 'tasks:write',
    description: 'Update goal fields: title, outcome, status_note, next_steps, context_ref, state, owner_agent, target_date, condition, cadence_days, priority, metric_key, metric_label, metric_target, metric_reached_at.',
    inputSchema: object({
      id: idProp('Goal id (goal_...).'),
      title: { type: 'string' },
      outcome: { type: 'string' },
      status_note: { type: 'string' },
      next_steps: { type: 'string', description: 'Optional next steps (max 240 chars).' },
      context_ref: { type: 'string', description: 'Optional Context4 pointer (<login>/<context_id>).' },
      state: { type: 'string', enum: GOAL_STATE_VALUES },
      owner_agent: { type: 'string' },
      target_date: { type: 'string', description: 'ISO date (YYYY-MM-DD).' },
      condition: { type: 'string', description: 'Standing only: one testable sentence (max 500 chars).' },
      cadence_days: { type: 'integer', minimum: 1, maximum: 90, description: 'Standing only: check cadence in days.' },
      metric_key: { type: 'string', description: 'Result binding: metric key (^[a-z][a-z0-9_]*$, max 64). All-or-none with metric_label and metric_target.' },
      metric_label: { type: 'string', description: 'Result binding: unit label (1-24 chars).' },
      metric_target: { type: 'integer', minimum: 1, description: 'Result binding: positive integer target.' },
      metric_reached_at: { type: 'string', description: 'Result binding: ISO date (YYYY-MM-DD) when the target was reached, or null.' },
      priority: priorityProp,
    }, ['id']),
  },
  {
    name: 'check_goal',
    scope: 'tasks:write',
    description: 'Record a check on a standing goal: result ok|at_risk|broken, required evidence, optional note and checked_at.',
    inputSchema: object({
      id: idProp('Goal id (goal_...).'),
      result: { type: 'string', enum: GOAL_CHECK_RESULT_VALUES },
      note: { type: 'string', description: 'Optional one-line note (max 2000 chars).' },
      evidence: {
        anyOf: [
          { type: 'string' },
          { type: 'array', items: { type: 'string' } },
        ],
        description: 'Required non-empty evidence: a version string, commit sha, or link(s).',
      },
      checked_at: { type: 'string', description: 'ISO timestamp; defaults to now.' },
    }, ['id', 'result', 'evidence']),
  },
  {
    name: 'list_tasks',
    scope: 'tasks:read',
    description: 'List workspace tasks, optionally filtered by state, project, goal_id, parent_id, free-text q, owner_user_id or mine. Owner is the human (owner_user_id); Agent is owner_agent.',
    inputSchema: object({
      state: { type: 'string', enum: TASK_STATES },
      project: { type: 'string' },
      q: { type: 'string', description: 'Free-text search.' },
      goal_id: { type: 'string' },
      parent_id: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Parent task id, or null for top-level tasks.' },
      owner_user_id: ownerFilterProp,
      mine: mineProp,
    }),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'get_task',
    scope: 'tasks:read',
    description: 'Get one task with its action items, history and child tasks.',
    inputSchema: object({ id: idProp('Task id (tsk_...).') }, ['id']),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'create_task',
    scope: 'tasks:write',
    description: 'Create a task. state defaults to scheduled; scheduled tasks get next_check_at=now when omitted. Prefer goal_id so the task rolls up. Owner is the human (owner_user_id/owner_email); Agent is owner_agent.',
    inputSchema: object({
      title: { type: 'string' },
      outcome: { type: 'string' },
      acceptance: { type: 'string' },
      state: { type: 'string', enum: TASK_STATES },
      project: { type: 'string' },
      goal_id: { type: 'string' },
      parent_id: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      owner_agent: { type: 'string' },
      owner_user_id: ownerUserProp,
      owner_email: ownerEmailProp,
      priority: priorityProp,
      next_check_at: isoProp('ISO 8601 start/next-check time.'),
      condition: conditionProp,
      timeout_at: isoProp('ISO 8601 timeout.'),
      needs_by: isoProp('ISO 8601 deadline.'),
      links: linksProp,
      created_by: { type: 'string', description: 'Ignored on hosted API keys (actor is key:<prefix>).' },
    }, ['title']),
  },
  {
    name: 'patch_task',
    scope: 'tasks:write',
    description: 'Update task fields. Never changes state; use transition_task for state changes. Owner is the human (owner_user_id/owner_email, null clears); Agent is owner_agent.',
    inputSchema: object({
      id: idProp('Task id (tsk_...).'),
      title: { type: 'string' },
      outcome: { type: 'string' },
      acceptance: { type: 'string' },
      project: { type: 'string' },
      goal_id: { type: 'string' },
      parent_id: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      owner_agent: { type: 'string' },
      owner_user_id: ownerUserProp,
      owner_email: ownerEmailProp,
      reason: { type: 'string', description: 'Optional reason stored on the owner-change event.' },
      priority: priorityProp,
      next_check_at: isoProp('ISO 8601 start/next-check time.'),
      last_checked_at: isoProp('ISO 8601 time this task was last evaluated.'),
      condition: conditionProp,
      timeout_at: isoProp('ISO 8601 timeout.'),
      needs_by: isoProp('ISO 8601 deadline.'),
      links: linksProp,
      action_item_id: { type: 'string' },
    }, ['id']),
  },
  {
    name: 'transition_task',
    scope: 'tasks:write',
    description: 'Move a task to a new state. Legal transitions only; done requires non-empty evidence; blocked_on_owner requires an open action item.',
    inputSchema: object({
      id: idProp('Task id (tsk_...).'),
      state: { type: 'string', enum: TASK_STATES, description: 'Target state (or use to).' },
      to: { type: 'string', enum: TASK_STATES, description: 'Alias for state.' },
      reason: { type: 'string' },
      evidence: { description: 'Required non-empty for done (string or JSON value).' },
      next_check_at: isoProp('Optional ISO 8601 next-check time when moving to scheduled.'),
    }, ['id']),
  },
  {
    name: 'list_queue',
    scope: 'tasks:read',
    description: 'List open action items waiting on the human (overdue first, then needs_by) plus heartbeat status. Filter by assignee_user_id or mine.',
    inputSchema: object({
      project: { type: 'string' },
      filter: { type: 'string', enum: ['all', 'today', 'overdue'] },
      assignee_user_id: assigneeFilterProp,
      mine: mineProp,
    }),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'create_action_item',
    scope: 'tasks:write',
    description: 'Block a task on the human with one action item. Provide task_id to block an existing task, or goal_id (the workspace Misc goal id) for the one-call Misc ask. Provide headline and question. Assignee is the human (assignee_user_id/assignee_email).',
    inputSchema: object({
      task_id: { type: 'string', description: 'Existing task to block; creates the item and moves it to blocked_on_owner.' },
      goal_id: { type: 'string', description: 'Workspace Misc goal id for the one-call task+item flow (do not combine with task_id).' },
      headline: { type: 'string' },
      question: { type: 'string' },
      kind: { type: 'string', enum: ACTION_ITEM_KIND_VALUES },
      context: { type: 'string' },
      options: optionsProp,
      recommendation: { type: 'string' },
      needs_by: isoProp('ISO 8601 deadline.'),
      if_missed: { type: 'string' },
      amount: { type: 'number' },
      links: linksProp,
      dedupe_key: { type: 'string' },
      blocking_event_id: { type: 'string' },
      source: { type: 'string' },
      task_title: { type: 'string', description: 'Misc flow only: title for the created task.' },
      acceptance: { type: 'string', description: 'Misc flow only.' },
      owner_agent: { type: 'string', description: 'Misc flow only.' },
      project: { type: 'string', description: 'Misc flow only.' },
      assignee_user_id: assigneeUserProp,
      assignee_email: assigneeEmailProp,
    }, ['headline', 'question']),
  },
  {
    name: 'assign_action_item',
    scope: 'tasks:write',
    description: 'Assign or reassign an open action item to a current workspace member, or clear the assignee with null. Assignee is the human (assignee_user_id/assignee_email).',
    inputSchema: object({
      id: idProp('Action item id (act_...).'),
      assignee_user_id: assigneeUserProp,
      assignee_email: assigneeEmailProp,
      reason: { type: 'string', description: 'Optional reason stored on the assignment event.' },
    }, ['id']),
  },
  {
    name: 'answer_action_item',
    scope: 'tasks:write',
    description: 'Record an answer the human actually gave. decision accepts option (key) or free-text answer; info requires answer; action defaults to done when answer is omitted.',
    inputSchema: object({
      id: idProp('Action item id (act_...).'),
      option: { type: 'string', description: 'Decision option key.' },
      answer: { type: 'string' },
      note: { type: 'string' },
    }, ['id']),
  },
  {
    name: 'defer_action_item',
    scope: 'tasks:write',
    description: 'Defer an open action item until an ISO 8601 time.',
    inputSchema: object({
      id: idProp('Action item id (act_...).'),
      until: isoProp('ISO 8601 time to reopen the item.'),
    }, ['id', 'until']),
  },
  {
    name: 'drop_action_item',
    scope: 'tasks:write',
    description: 'Drop an open action item with a required reason.',
    inputSchema: object({
      id: idProp('Action item id (act_...).'),
      reason: { type: 'string' },
    }, ['id', 'reason']),
  },
  {
    name: 'post_heartbeat',
    scope: 'tasks:write',
    description: 'Record an agent run heartbeat (counts, optional note and source).',
    inputSchema: object({
      tasks_checked: { type: 'integer', minimum: 0 },
      transitions: { type: 'integer', minimum: 0 },
      items_created: { type: 'integer', minimum: 0 },
      pulled_forward: { type: 'integer', minimum: 0, description: 'Tasks started early by Pull forward mode in this run.' },
      errors: { anyOf: [{ type: 'integer', minimum: 0 }, { type: 'array' }], description: 'Non-negative integer or array of error entries.' },
      ran_at: isoProp('ISO 8601 run time (defaults to now).'),
      note: { type: 'string' },
      source: { type: 'string' },
    }),
  },
  {
    name: 'list_events',
    scope: 'tasks:read',
    description: 'List audit events, optionally filtered by task_id, type and limit.',
    inputSchema: object({
      task_id: { type: 'string' },
      type: { type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 1000 },
    }),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_goal_kpis',
    scope: 'tasks:read',
    description: 'List the KPIs defined for a goal, including the cached current value.',
    inputSchema: object({ goal_id: { type: 'string', description: 'Goal id (goal_...).' } }, ['goal_id']),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'create_goal_kpi',
    scope: 'tasks:write',
    description: 'Create a goal KPI. An initial value requires value, as_of and source; every value write appends a snapshot.',
    inputSchema: object({
      goal_id: { type: 'string' },
      name: { type: 'string' },
      unit: { type: 'string' },
      direction: { type: 'string', enum: ['increase', 'decrease'] },
      baseline: { type: 'number' },
      target: { type: 'number' },
      source_url: { type: 'string' },
      source: { type: 'string', description: 'Required with an initial value.' },
      value: { type: 'number' },
      as_of: { type: 'string', description: 'ISO date or timestamp; required with an initial value.' },
    }, ['goal_id', 'name']),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'record_goal_kpi_value',
    scope: 'tasks:write',
    description: 'Record a goal KPI value. Requires value, as_of and source; appends a snapshot and updates the cached current value.',
    inputSchema: object({
      goal_id: { type: 'string' },
      kpi_id: { type: 'string' },
      value: { type: 'number' },
      as_of: { type: 'string', description: 'ISO date or timestamp.' },
      source: { type: 'string' },
      recorded_by: { type: 'string' },
    }, ['goal_id', 'kpi_id', 'value', 'as_of', 'source']),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'get_report_run',
    scope: 'reports:read',
    description: 'Read a work-log report run by id (status, period, delivery state, rendered body).',
    inputSchema: object({ run_id: { type: 'string', description: 'Report run id (rr_...).' } }, ['run_id']),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'get_report_run_pack',
    scope: 'reports:read',
    description: 'Fetch the deterministic data pack for a work-log report run. Use the pack IDs and numbers when writing the narrative.',
    inputSchema: object({ run_id: { type: 'string' } }, ['run_id']),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'post_report_narrative',
    scope: 'reports:write',
    description: 'Attach the agent narrative (intro, up to 3 highlights and 3 lowlights, each with refs) to a due report run. Invalid refs, numbers or dates fall back to deterministic bullets and mark the run fallback.',
    inputSchema: object({
      run_id: { type: 'string' },
      intro: { type: 'string' },
      highlights: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            text: { type: 'string' },
            refs: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  type: { type: 'string', enum: ['task', 'goal', 'kpi'] },
                  id: { type: 'string' },
                },
                required: ['type', 'id'],
              },
            },
          },
          required: ['text', 'refs'],
        },
      },
      lowlights: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            text: { type: 'string' },
            refs: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  type: { type: 'string', enum: ['task', 'goal', 'kpi'] },
                  id: { type: 'string' },
                },
                required: ['type', 'id'],
              },
            },
          },
          required: ['text', 'refs'],
        },
      },
    }, ['run_id']),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'mark_report_delivered',
    scope: 'reports:write',
    description: 'Record delivery of a report run for one channel (mail or chat) with the message id(s). Each channel is recorded separately; the run becomes sent when every enabled channel is delivered.',
    inputSchema: object({
      run_id: { type: 'string' },
      channel: { type: 'string', enum: ['mail', 'chat'] },
      message_id: { type: 'string' },
      message_ids: { type: 'array', items: { type: 'string' } },
      delivered_at: { type: 'string', description: 'ISO timestamp (defaults to now).' },
    }, ['run_id', 'channel']),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'report_delivery_failed',
    scope: 'reports:write',
    description: 'Record a failed delivery attempt for one channel. The channel retries for up to 2 hours; after that the run becomes failed.',
    inputSchema: object({
      run_id: { type: 'string' },
      channel: { type: 'string', enum: ['mail', 'chat'] },
      error: { type: 'string' },
      failed_at: { type: 'string', description: 'ISO timestamp (defaults to now).' },
    }, ['run_id', 'channel', 'error']),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'list_report_runs',
    scope: 'reports:read',
    description: 'List recent work-log report runs (run history), newest first.',
    inputSchema: object({
      limit: { type: 'integer', minimum: 1, maximum: 500 },
    }),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'send_report_now',
    scope: 'reports:write',
    description: 'Generate a report run for the last completed period now. Returns 409 duplicate_warning if that period was already sent unless force=1 is passed (which creates a new forced run).',
    inputSchema: object({
      force: { anyOf: [{ type: 'boolean' }, { type: 'integer', enum: [0, 1] }] },
      now: { type: 'string', description: 'ISO timestamp for the period calculation (defaults to now).' },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'get_report_chat_messages',
    scope: 'reports:read',
    description: 'Return the chat delivery messages for a rendered report run: one message when short, otherwise one per section with the report link on the last message.',
    inputSchema: object({ run_id: { type: 'string' } }, ['run_id']),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_flows',
    description: 'List workspace flows. Without updated_since returns active flows with flow metadata; with updated_since (ISO timestamp or next_cursor) returns changed flows in sync detail shape plus next_cursor.',
    inputSchema: object({
      updated_since: { type: 'string', description: 'ISO 8601 timestamp or the next_cursor from a previous call.' },
    }),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'get_flow',
    description: 'Get one flow with flow metadata and definition.steps[].metadata.',
    inputSchema: object({ id: idProp('Flow id (flw_...).') }, ['id']),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'create_flow',
    description: 'Create a flow. Accepts flow metadata and steps[].metadata; metadata is an opaque JSON object.',
    inputSchema: object({
      name: { type: 'string' },
      goal_id: { type: 'string' },
      description: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      runner_agent: { type: 'string' },
      metadata: { type: 'object', additionalProperties: true, description: 'Opaque flow metadata (<=16 KB).' },
      steps: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            agent_handle: { type: 'string' },
            prompt: { type: 'string' },
            timeout_hours: { type: 'number' },
            metadata: { type: 'object', additionalProperties: true, description: 'Opaque step metadata (<=4 KB).' },
          },
        },
      },
      edges: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            from_step_id: { type: 'string' },
            to_step_id: { type: 'string' },
          },
        },
      },
      desired_schedule: { anyOf: [{ type: 'object' }, { type: 'null' }] },
    }, ['name', 'goal_id']),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'patch_flow',
    description: 'Patch a flow. metadata replaces the whole object, omitted keeps it, null clears to {}. Step metadata follows the same rules in steps[].metadata.',
    inputSchema: object({
      id: idProp('Flow id (flw_...).'),
      name: { type: 'string' },
      goal_id: { type: 'string' },
      description: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      runner_agent: { type: 'string' },
      metadata: { anyOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
      steps: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            agent_handle: { type: 'string' },
            prompt: { type: 'string' },
            timeout_hours: { type: 'number' },
            metadata: { anyOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
          },
        },
      },
      edges: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            from_step_id: { type: 'string' },
            to_step_id: { type: 'string' },
          },
        },
      },
      desired_schedule: { anyOf: [{ type: 'object' }, { type: 'null' }] },
    }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'import_public_crew',
    scope: 'tasks:write',
    description: 'Import the public crew (14 agents, 6 teams, 13 reporting lines) into this workspace. Copies the public crew once; the workspace must not already have a crew. Returns the workspace and what was created.',
    inputSchema: object({}),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
];

export const MCP_WRITE_TOOLS = new Set([
  'create_goal',
  'patch_goal',
  'check_goal',
  'create_task',
  'patch_task',
  'transition_task',
  'create_action_item',
  'assign_action_item',
  'answer_action_item',
  'defer_action_item',
  'drop_action_item',
  'post_heartbeat',
  'create_goal_kpi',
  'record_goal_kpi_value',
  'post_report_narrative',
  'mark_report_delivered',
  'report_delivery_failed',
  'send_report_now',
  'create_flow',
  'patch_flow',
  'import_public_crew',
]);

export function mcpToolNames() {
  return MCP_TOOLS.map((tool) => tool.name);
}

function errorResult(err) {
  const status = typeof err?.status === 'number' ? err.status : null;
  if (status === null) return null;
  const payload = { error: err.message, status };
  if (err.details !== undefined) payload.details = err.details;
  if (err.code !== undefined) payload.code = err.code;
  return {
    isError: true,
    content: [{ type: 'text', text: `HTTP ${status}: ${err.message}` }],
    structuredContent: payload,
  };
}

// Serve one Streamable HTTP MCP request in stateless mode. `parsedBody` has
// already been read by the HTTP layer so the Node request stream is consumed.
export async function serveMcpRequest({ req, res, parsedBody, handlers, serverInfo, tools = MCP_TOOLS }) {
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js');
  const { ListToolsRequestSchema, CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');

  const mcpServer = new Server(serverInfo, {
    capabilities: { tools: {} },
    instructions: 'Tenon task list for agents. Read goals and tasks, advance work, block on the human with action items, and post a heartbeat.',
  });

  mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const handler = handlers[name];
    if (typeof handler !== 'function') {
      return {
        isError: true,
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
        structuredContent: { error: `Unknown tool: ${name}`, status: 404 },
      };
    }
    try {
      const result = await handler(request.params.arguments || {});
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result,
      };
    } catch (err) {
      const converted = errorResult(err);
      if (converted) return converted;
      throw err;
    }
  });

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await mcpServer.connect(transport);
  try {
    await transport.handleRequest(req, res, parsedBody);
  } finally {
    try { await transport.close(); } catch { /* best effort */ }
    try { await mcpServer.close(); } catch { /* best effort */ }
  }
}
