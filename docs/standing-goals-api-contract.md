# Standing goals M1 — API contract

Status: written 2026-12-29 by Bob (developer) for Kit (frontend), Cipher and Vera.
Source: `pm/initiatives/tenon/2026-12-29-standing-goals.md` (approved 2026-12-29),
`people/plans/tsk_f771705c9e36-standing-goals-plan.md` §1.
Branch: `feat/standing-goals-m1-backend` (base `origin/main` @ e2e78b1).

This is the build contract for M1 backend. Field names, paths and error codes below are
authoritative for the UI; if implementation differs, this file is updated first.

## 0. Common rules

- All `/api/goals*` routes require the existing API auth (bearer key or session) and workspace scope.
  An unknown id, or a goal in another workspace, is `404`.
- Mutations require `Content-Type: application/json` (`415` otherwise) and same-origin when using the
  browser session, as today.
- Errors are JSON: `{ "error": "<message>", "code": "<code>" }` (existing errors may omit `code`;
  every new standing-goal validation error below has an explicit `code`).
- Timestamps are ISO 8601 UTC strings; dates are `YYYY-MM-DD`.
- `dated` goals keep their existing behaviour. `target_date` stays optional in the API as today
  (the UI form may require it), and existing dated-goal validation messages are unchanged.

## 1. Goal object

Existing fields are unchanged. New fields added to every goal response (`goal` in
`POST /api/goals`, `PATCH /api/goals/:id`, `GET /api/goals/:id`, and each item in
`GET /api/goals`):

| Field | Type | Notes |
| --- | --- | --- |
| `kind` | `"dated"` \| `"standing"` | Defaults to `"dated"`. Set at create; immutable after create. |
| `condition` | string \| null | Required for standing: one testable sentence, max 500 chars. `null` on dated. |
| `cadence_days` | integer \| null | Required for standing: `1..90`. `null` on dated. |
| `last_checked_at` | ISO string \| null | `null` until the first check; cached from the newest check. |
| `last_result` | `"ok"` \| `"at_risk"` \| `"broken"` \| null | `null` until the first check. |
| `last_check_note` | string \| null | Optional note from the newest check; max 2000 chars. |

`last_checked_at`, `last_result` and `last_check_note` are a read cache of the newest history entry.
They are written only by `POST /api/goals/:id/check`; sending them on `POST /api/goals` or
`PATCH /api/goals/:id` returns `400 check_fields_read_only`.

## 2. Create — `POST /api/goals`

Existing body fields are unchanged: `title`*, `outcome`*, `status_note`, `next_steps`, `context_ref`,
`state`, `owner_agent`, `target_date`, `priority`. New fields: `kind`, `condition`, `cadence_days`.

### `kind: "dated"` (or omitted / null)

- Current behaviour is unchanged.
- `condition` and `cadence_days`, if sent non-null, return
  `400 standing_fields_forbidden_for_dated`.
- `target_date` validation is unchanged (`optionalDate`).

### `kind: "standing"`

- `target_date`: forbidden. Any non-null, non-empty value returns
  `400 target_date_forbidden_for_standing`. Omitted or `null` is accepted as unset.
- `condition`: required, non-empty trimmed string, max 500 chars.
  - missing / empty / non-string → `400 condition_required`
  - over 500 chars → `400 condition_too_long`
- `cadence_days`: required integer `1..90`.
  - missing / `null` → `400 cadence_days_required`
  - non-integer, boolean, string, `< 1` or `> 90` → `400 cadence_days_invalid`
- `last_checked_at`, `last_result`, `last_check_note` are always `null` on create.

Request example:

```json
{
  "title": "Pre-OpenClaw deployment stays current",
  "outcome": "The deployed build is never more than one month behind the latest release",
  "kind": "standing",
  "condition": "Pre-OpenClaw deployment version is never older than one month compared to the latest released one.",
  "cadence_days": 7
}
```

Response `201`: `{ "goal": <goal object with counts/blocked as today> }`.

## 3. Update — `PATCH /api/goals/:id`

Existing fields keep their current rules. New rules:

- `kind` is immutable. If `kind` is sent and differs from the stored kind → `400 kind_immutable`.
  Sending the same `kind` is a no-op.
- `last_checked_at`, `last_result`, `last_check_note` → `400 check_fields_read_only`.
- On a `standing` goal:
  - `target_date` non-null/non-empty → `400 target_date_forbidden_for_standing`.
  - `condition`, when present, is validated as on create (`condition_required` / `condition_too_long`).
  - `cadence_days`, when present, is validated as on create
    (`cadence_days_required` / `cadence_days_invalid`). Editing cadence changes the derived due time
    immediately; no second field is stored.
- On a `dated` goal: `condition` / `cadence_days` non-null → `400 standing_fields_forbidden_for_dated`.

Response `200`: `{ "goal": <goal object> }`.

## 4. Check — `POST /api/goals/:id/check`

Records one check of a standing goal, appends a history entry, and updates the `last_*` cache.
Only valid for `kind: "standing"`; on a dated goal → `400 not_standing_goal`.

### Request

```json
{
  "result": "ok",
  "note": "Deployed 2026-12-05; latest release 2026-12-20.",
  "evidence": ["https://github.com/org/repo/releases/tag/v1.4.2", "build 2026-12-05"],
  "checked_at": "2026-12-29T10:00:00.000Z"
}
```

| Field | Required | Rules |
| --- | --- | --- |
| `result` | yes | one of `ok`, `at_risk`, `broken`. Missing or any other value → `400 invalid_result`. |
| `evidence` | yes | non-empty string or non-empty array of non-empty strings. Missing / empty / all-blank → `400 evidence_required`; wrong type (number, object, array containing a non-string) → `400 invalid_evidence`. Stored normalized as `string[]`. |
| `note` | no | string or null, max 2000 chars. Over limit → `400 note_too_long`; non-string → `400 invalid_note`. |
| `checked_at` | no | ISO timestamp; defaults to server now. Unparseable → `400 invalid_checked_at`. |

`actor` may be supplied as today and is recorded on the history entry; hosted API keys still
override it with `key:<prefix>`.

### Response `201`

```json
{
  "goal": { "...": "goal object with last_checked_at, last_result, last_check_note updated" },
  "check": {
    "id": "<history entry id>",
    "goal_id": "goal_...",
    "type": "goal_checked",
    "actor": "api",
    "data": {
      "result": "ok",
      "note": "Deployed 2026-12-05; latest release 2026-12-20.",
      "evidence": ["https://github.com/org/repo/releases/tag/v1.4.2", "build 2026-12-05"],
      "checked_at": "2026-12-29T10:00:00.000Z"
    },
    "created_at": "2026-12-29T10:00:02.000Z"
  }
}
```

The `check` object is exactly the history entry shape (same object returned in
`GET /api/goals/:id` `history`).

## 5. Goal detail + history — `GET /api/goals/:id`

Response shape is unchanged: `{ goal, counts, blocked, tasks, action_items, history }`.
`history` stays newest-first and contains goal events with the existing shape:

```json
{
  "id": "<entry id>",
  "goal_id": "goal_...",
  "type": "goal_updated" | "goal_checked" | "goal_status_updated" | "goal_created",
  "actor": "api",
  "data": { "...": "type-specific" },
  "created_at": "2026-12-29T10:00:02.000Z"
}
```

For check history entries, `type` is `"goal_checked"` and `data` is:

```json
{
  "result": "ok" | "at_risk" | "broken",
  "note": "string or null",
  "evidence": ["string", "..."],
  "checked_at": "ISO timestamp"
}
```

History is newest-first; the first `goal_checked` entry is the one cached in the goal's `last_*`
fields. Kit should render `last_check_note` + `last_check_*` from the goal object and the evidence
links from the newest `goal_checked` history entry (or all check entries, newest first).

## 6. Due rule (server helper; M2 heartbeat consumes it)

Pure helper exported from `lib/core.mjs`: `isStandingGoalDue(goal, now = new Date())`.

An `active` standing goal is due when:

- `last_checked_at` is `null`, **or**
- `Date.parse(last_checked_at) + cadence_days * 86_400_000 <= now`.

Returns `false` for non-standing goals, non-active goals, or invalid/missing `cadence_days`.
Derived, never stored. Editing `cadence_days` changes the due result immediately.

## 7. MCP

`check_goal` mirrors `POST /api/goals/:id/check`:

```json
{
  "name": "check_goal",
  "arguments": {
    "id": "goal_...",
    "result": "ok",
    "note": "...",
    "evidence": ["..."],
    "checked_at": "2026-12-29T10:00:00.000Z"
  }
}
```

`create_goal` and `patch_goal` accept the same new fields as the REST routes.

## 8. Error codes (new in M1)

| Code | HTTP | When |
| --- | --- | --- |
| `invalid_kind` | 400 | `kind` is not `dated` or `standing` |
| `kind_immutable` | 400 | `PATCH` tries to change `kind` |
| `target_date_forbidden_for_standing` | 400 | `target_date` sent non-null on a standing goal |
| `standing_fields_forbidden_for_dated` | 400 | `condition` or `cadence_days` sent non-null on a dated goal |
| `condition_required` | 400 | standing goal without a non-empty string `condition` |
| `condition_too_long` | 400 | `condition` over 500 chars |
| `cadence_days_required` | 400 | standing goal without `cadence_days` |
| `cadence_days_invalid` | 400 | `cadence_days` not an integer in `1..90` |
| `check_fields_read_only` | 400 | create/patch sends `last_checked_at`, `last_result` or `last_check_note` |
| `not_standing_goal` | 400 | check endpoint called on a dated goal |
| `invalid_result` | 400 | `result` missing or not `ok` / `at_risk` / `broken` |
| `evidence_required` | 400 | `evidence` missing, empty, or all-blank |
| `invalid_evidence` | 400 | `evidence` is the wrong type / contains a non-string |
| `invalid_note` | 400 | `note` is not a string or null |
| `note_too_long` | 400 | `note` over 2000 chars |
| `invalid_checked_at` | 400 | `checked_at` is not a parseable timestamp |

## 9. Storage / parity notes

- SQLite and Firestore both store the new goal fields and check history; `GET /api/goals` and
  `GET /api/goals/:id` return the same fields from either backend.
- Check history entries are goal events (`type: "goal_checked"`), so existing export/migration and
  workspace delete paths carry them without a new collection/table.
- No production deploy or merge to `main` in M1.
