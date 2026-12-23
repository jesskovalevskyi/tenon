# Tenon: favicon on every HTML page — QA report
Date: 2026-12-23 · Commit: `3518d8f` (branch `fix/favicon-decisions`, on top of `74e50f4`) · Task: `tsk_ea56c1f88b33`
Verdict: **APPROVE / SHIP**
Automated: `npm test` (no emulator) — **211 tests, 191 pass, 0 fail, 20 skipped** (matches Bob; 20 skipped are the Firestore-emulator tests, emulator unavailable here).
Environment: clean worktree `/tmp/tenon-favicon` at `3518d8f`; temp SQLite DB + ephemeral port; fake OIDC in-process. No live/production service touched.

## Acceptance criteria

| Criterion | Result | Evidence |
| --- | --- | --- |
| Favicon links on every HTML page | **PASS** | `<link rel="icon" href="/favicon.svg" type="image/svg+xml">`, `<link rel="icon" href="/favicon.ico" sizes="any">`, `<link rel="apple-touch-icon" href="/apple-touch-icon.png">` + `theme-color` on all 19 probed HTML routes: landing, login, privacy, terms, agents HTML, chooser, workspace goals, decisions, work log, next work, goal detail, settings, keys, members, invites, missing-goal 404, missing-workspace 404, session-expired 401, not-invited 403. `evidence/probe-favicon-decisions.txt` (`favicon`) |
| Assets served correctly | **PASS** | `/favicon.svg` 200 `image/svg+xml`, `/favicon.ico` 200 `image/x-icon`, `/apple-touch-icon.png` 200 `image/png`, `/logo.svg` 200 `image/svg+xml`. |
| Docker image contains assets | **PASS** | `Dockerfile` has `COPY assets ./assets` (and startup-guard test requires every startup asset dir copied). |
| Tests | **PASS** | `tests/favicon.test.mjs` adds an every-HTML-route favicon test (public, chooser, workspace, error pages); suite 211 tests / 191 pass / 0 fail / 20 skipped. `evidence/npm-test.txt` |

## Defects

None found.

## Not tested / limits

- Emulator unavailable in this environment: Firestore-emulator tests skipped (20), same as Bob's local run; no Firestore-specific code changed by this branch.
- No real browser favicon rendering check; verified link tags + served asset bytes/types.
