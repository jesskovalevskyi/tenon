# Release automation

`scripts/release.mjs` is the one-command release path for Tenon on Cloud Run. It runs the same
steps every time and keeps the human gates: QA signs off with SHIP (or SHIP WITH KNOWN ISSUES),
Jess merges to `main`, then an operator runs the script against the merged sha.

## Usage

Prod (from a clean checkout of the repo):

```sh
node scripts/release.mjs \
  --sha <merged-full-or-short-sha> \
  --qa-report <path/to/qa-report.md> \
  --qa-verdict "SHIP" \
  [--smoke-route /path=200]...
```

The QA report path is read as a file; the script requires a `Verdict:` line that resolves to the
given verdict (`SHIP` or `SHIP WITH KNOWN ISSUES`) and requires the report's `Commit:` line to
cover the release sha (the exact sha, or — only when the release commit is a merge with 2+
parents — one of its direct parents). Plain `SHIP` is accepted, as are the APPROVE-wrapped forms
QA writes: `APPROVE (SHIP)`, `APPROVE / SHIP` and `APPROVE - SHIP`. `NO SHIP`, `FIX FIRST` and
other non-ship verdicts are rejected; `SHIP WITH KNOWN ISSUES` must still be requested
explicitly with `--qa-verdict "SHIP WITH KNOWN ISSUES"`. For prod the script also checks that the sha equals
`origin/main` (Jess merged it) and refuses to run from a working tree with local edits.

What it does:

1. Pre-flight: resolves the commit, verifies the gates, reads the current revisions/images of
   `tenon-ui` and `tenon-api`, and confirms the rollback image still exists in Artifact Registry.
2. Builds `us-west1-docker.pkg.dev/your-gcp-project-id/tenon/tenon:<short-sha>` from a
   clean detached worktree at the merged sha (never `latest`).
3. Updates `tenon-ui` and `tenon-api` in place (env, secrets, service account and scaling are
   preserved) and waits for both new revisions to be Ready.
4. Runs the smoke checks: API `/health` returns `{"ok":true}`, anonymous `/api/queue` returns
   401, UI `/` and `/login` return 200, `/agents.md` returns 200, plus any `--smoke-route`
   entries; then checks Cloud Run logs for `severity>=ERROR` since the deploy started. A smoke
   check or log query that cannot be completed fails the release (fail closed).
5. Writes the release record to the devops workspace (`releases/<YYYY-MM-DD>-<short-sha>.md`,
   with `-staging` for staging). Default directory is
   `~/.openclaw/workspace/devops/releases`; override with `--record-dir` or
   `TENON_RELEASES_DIR`.

The record already contains the rollback target and the exact rollback command. If a check
fails, the script exits 2 and prints that command. **Rollback on partial failure is the
default**: when a service update, readiness wait, smoke check or log check fails after the
build, the script updates any services it already changed back to the previous image, waits
for the rolled-back revisions to be Ready, re-runs the smoke checks against them, and records
the rolled-back revisions in the record's `Revisions:` line. Pass `--no-rollback-on-fail` to
opt out and leave the failed revision in place (the record and error output then print the
rollback command instead). A failed image build still writes a `FAILED (build)` record and
exits 2, with no service updated. The script never pushes, merges, or changes
IAM/billing/DNS/env.

Set the target project with `--project <id>` or `TENON_GCP_PROJECT` (required; no project id is
hardcoded in the script).

## Dry run

```sh
node scripts/release.mjs --sha <sha> --qa-report <path> --qa-verdict "SHIP" --dry-run
```

Dry-run performs the read-only pre-flight (gates, current revisions, rollback image) and prints
every command it would run, including the smoke URLs and the record path. It builds nothing,
updates nothing and writes no record.

## Staging test

Staging (`tenon-ui-dev`, `tenon-api-dev`) skips the merged-on-main and QA-report gates so the
script itself can be tested without a QA sign-off:

```sh
node scripts/release.mjs --env staging --sha <sha>
```

Staging still builds the image, updates both `-dev` services in place, runs the smoke checks
against the staging URLs, and writes a `-staging` release record.

## Rollback

Automatic rollback is on by default for partial failures (see above). For a manual rollback,
use the rollback target from the release record:

```sh
gcloud run services update tenon-ui --image <previous-image> \
  --project your-gcp-project-id --region us-west1
gcloud run services update tenon-api --image <previous-image> \
  --project your-gcp-project-id --region us-west1
```

Then wait for both revisions to be Ready, re-run the smoke checks, and write an incident note.
