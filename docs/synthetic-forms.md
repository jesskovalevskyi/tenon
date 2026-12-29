# Post-deploy form synthetic

`scripts/synthetic-forms.mjs` really submits the forms a browser submits and fails
the release on any 4xx/5xx, including a redirect that lands on an error page. It
exists because the 2026-12-29 "Add task" 400 shipped: branch tests posted the form
without the empty `attachments` file part that Chrome always sends, and nothing
submitted the deployed form before Slava hit it.

## What it submits

Each case uses a signed-in session and a real goal in `--workspace`:

1. **Add task, text only** — navigates to the goal page, fills the title, and
   submits `form.add-task-form` as `multipart/form-data`. The browser sends an
   empty `attachments` part (`filename=""`, 0 bytes), exactly like an untouched
   `<input type="file">`. Asserts `303` to the goal with `flash=task_created` and
   that the new task id is rendered on the goal page.
2. **Answer an action item** — submits the same add-task form with the
   "Blocked on Slava" headline/question filled (creating a smoke task and action
   item), then fills and submits the action item's answer form with its CSRF
   token. Asserts `303` with `flash=answered_text&item=<id>` and that the closed
   item shows `Answered: <answer>` on the goal page.
3. **One-click public-crew import** — opens `/w/public` (following the
   `tasks.tenon.page` → Spaces redirect and the `/auth/spaces` SSO handoff),
   submits the import form to create a new workspace, and asserts `303` to
   `/w/<slug>?flash=crew_imported` with the confirmation on the workspace page.

The script must run against a dedicated smoke workspace. `--workspace` (or
`TENON_SYNTHETIC_WORKSPACE`, with legacy `TENON_WORKSPACE` as a fallback) is
required; there is no default. It refuses `main` and `jess` with exit code `2`
unless `--allow-nonsmoke` is passed, because the add-task and answer cases create
real objects in that workspace.

Any response in a case's chain with status `>= 400` (or a network failure) fails
the run. The failure line prints method, path, status and `x-request-id`:

```
FAIL a add-task text-only: POST /w/main/goals/goal_1/tasks -> 400 request-id=req_...
```

Exit codes: `0` pass or dry-run, `1` a form failed, `2` configuration error.

## Credentials

The script never performs a Google login. Provide a signed-in session one of two
ways:

| Variable | Meaning |
| --- | --- |
| `TENON_SESSION_COOKIE` | `__Host-tenon_session=<value>` (or just the value). Host-only for the tasks host. |
| `TENON_CSRF_TOKEN` | Optional. Scraped from the page when absent; used as a fallback / injected when the form lacks `_csrf`. |
| `TENON_CHROME_PROFILE` / `--profile` | Optional Chrome profile directory that already holds a session. Do not point it at a profile another process is using. |
| `TENON_SPACES_SESSION_COOKIE` | Optional `__Host-spaces_session` for `--http`; normally Spaces SSO is followed automatically. |
| `TENON_API_KEY` + `TENON_API_URL` | Optional. Used only to drop smoke tasks during cleanup. |

The session cookie is short-lived and must be stored as a release secret, never
in the repo or logs. The script prints neither the cookie nor the CSRF token.

Copying the cookie from a signed-in browser: DevTools → Application → Cookies →
`https://tasks.tenon.page` → `__Host-tenon_session`.

## Running

```bash
# Read-only preflight + plan (no form is submitted)
TENON_SESSION_COOKIE='__Host-tenon_session=...' \
  node scripts/synthetic-forms.mjs \
  --base https://tasks.tenon.page --workspace smoke --dry-run

# Production post-deploy gate
TENON_SESSION_COOKIE='__Host-tenon_session=...' \
TENON_API_URL=https://api.tenon.page \
TENON_API_KEY='tnn_...' \
  node scripts/synthetic-forms.mjs \
  --base https://tasks.tenon.page --workspace smoke
```

Options: `--workspace <slug>` is required (or set `TENON_SYNTHETIC_WORKSPACE`)
and must be a dedicated smoke workspace; `--allow-nonsmoke` overrides the refusal
for `main` and `jess`; `--goal <id>` picks a specific goal instead of the first
goal link on the workspace page; `--http` forces the HTTP transport; `--browser`
requires Chrome; `--profile <dir>`; `--chrome <path>`; `--spaces <url>`; `--keep`
leaves smoke objects in place; `--json` prints the structured result.

By default the script launches headless Chrome and drives it over CDP (no npm
dependency). Chrome is auto-detected from `CHROME_PATH`, `TENON_CHROME_PATH`,
Playwright's cache, or the usual system paths. If no Chrome is found it falls
back to the HTTP transport, which sends the same multipart body (including the
empty `attachments` part) and follows redirects/SSO itself. `--http` forces that
path, useful in a minimal release image.

## Cleanup

- Smoke tasks are transitioned to `dropped` through the Tenon API when
  `TENON_API_KEY` and `TENON_API_URL` are set. Without them the script prints a
  warning with the task ids and leaves them (they are titled
  `synthetic add-task ...` / `synthetic action-item ...`).
- The workspace created by the import case is archived via the Spaces settings
  form after the assertions. Archiving is best-effort; a warning is printed if
  it fails, and it does not turn a passing form submission into a failure.
- `--keep` skips both, for debugging.

## Release integration

Run this after the deploy is ready and before recording the release as
successful; treat exit code `1` as a failed release (the deploy/rollback logic is
owned by `scripts/release.mjs` / devops). The release runner needs:

- `TENON_SESSION_COOKIE` for a user who is a member of the smoke workspace and
  can create workspaces in Spaces (the import case creates and archives one).
- `--synthetic-workspace <slug>` naming that dedicated smoke workspace; the
  release runner has no default and fails pre-flight if it is missing (never
  point it at `main`).
- Optional `TENON_CSRF_TOKEN` if the runner prefers not to scrape it.
- Optional `TENON_API_KEY` + `TENON_API_URL` for task cleanup.

## Notes and limits

- The import case creates a fresh workspace each run and archives it; it does not
  purge it (purging requires a recent export and a fresh Google re-auth).
- The import redirect is built from the server's `TASKS_URL`. On staging, set
  `--base` to the tasks host the staging server is configured to redirect to, or
  the final redirect will land on production's tasks host.
- The script does not test image uploads (only the empty-file-part path that
  broke text-only Add task), does not log in through Google, and does not cover
  the MCP surface.
- Tests for the pass/fail logic and the HTTP transport live in
  `tests/synthetic-forms.test.mjs`:

```bash
node --test tests/synthetic-forms.test.mjs
```
