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

The QA report path is read as a file; the script requires a `Verdict:` line that equals the
given verdict (`SHIP` or `SHIP WITH KNOWN ISSUES`) and requires the report's `Commit:` line to
cover the release sha (either the sha itself, or a commit the merge brought in). For prod the
script also checks that the sha equals `origin/main` (Jess merged it) and refuses to run from a
working tree with local edits.

What it does:

1. Pre-flight: resolves the commit, verifies the gates, reads the current revisions/images of
   `tenon-ui` and `tenon-api`, and confirms the rollback image still exists in Artifact Registry.
2. Builds `us-west1-docker.pkg.dev/gen-lang-client-0666974601/tenon/tenon:<short-sha>` from a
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
fails, the script exits 2 and prints that command; `--rollback-on-fail` makes it update any
services it already changed back to the previous image automatically. The script never pushes, merges, or
changes IAM/billing/DNS/env.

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

Use the rollback target from the release record:

```sh
gcloud run services update tenon-ui --image <previous-image> \
  --project gen-lang-client-0666974601 --region us-west1
gcloud run services update tenon-api --image <previous-image> \
  --project gen-lang-client-0666974601 --region us-west1
```

Then re-run the smoke checks and write an incident note.
