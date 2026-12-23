# Tenon: Decisions tab in primary workspace nav — QA report
Date: 2026-12-23 · Commit: `3518d8f` (branch `fix/favicon-decisions`, on top of `74e50f4`) · Task: `tsk_9dc722fa8da9`
Verdict: **APPROVE / SHIP**
Automated: `npm test` (no emulator) — **211 tests, 191 pass, 0 fail, 20 skipped** (matches Bob; emulator unavailable).
Environment: clean worktree `/tmp/tenon-favicon` at `3518d8f`; temp SQLite DB + ephemeral port; fake OIDC in-process. No live/production service touched.

## Acceptance criteria

| Criterion | Result | Evidence |
| --- | --- | --- |
| Decisions tab in primary workspace nav | **PASS** | Hosted nav order: `Goals → Decisions → Work log → Next work` (+ Settings); local nav same first four. On `/w/acme/decisions` the Decisions link has `aria-current="page"` and Goals does not. `evidence/probe-favicon-decisions.txt` (`decisions.navOrder/activeDecisions/goalsNotActive`); `tests/helpers/work-log-suite.mjs`, `tests/work-log-next-work-local.test.mjs` |
| Decisions page renders the queue | **PASS** | `GET /w/acme/decisions` 200 `<h1>Decisions</h1>`; queue item with headline/question/context/recommendation/overdue badge/due time, answer/defer/drop forms, heartbeat banner. Anonymous → 303 `/login?redirect_to=%2Fw%2Facme%2Fdecisions`. `decisions.itemShown/itemFields/answerAction/anon` |
| Answer/defer/drop return to Decisions | **PASS** | Hidden `return=/w/acme/decisions` on answer, defer and drop forms; POST answer → 303 `/w/acme/decisions?flash=answered&item=act_1`; flash shown; item removed; empty state `Nothing is waiting on you`. `safeReturnPath` + `safeHostedReturnPath` allow `/decisions` and `/w/<slug>/decisions`. `decisions.answerReturn/deferReturn/dropReturn/answered/afterFlash/itemGone/emptyState` |
| Goals page no longer duplicates the queue | **PASS** | `/w/acme/` has Decisions CTA linking `/w/acme/decisions` with open count, no inline queue item ids or answer forms; goal blocked links point to `/decisions#item-…`. `decisions.goalsHome` |
| Tests updated | **PASS** | Decisions tab tests in hosted work-log suite (nav order/active/item/answer redirect) and local suite; existing tests adjusted for the new nav/queue placement; suite 211/191/0/20. `evidence/probe-favicon-decisions.txt`, `evidence/npm-test.txt` |

## Defects

None found.

## Not tested / limits

- Emulator unavailable: Firestore-emulator tests skipped (20), same as Bob's run; Decisions rendering uses shared server code with SQLite probes + suite.
- No real browser click check; verified served HTML, redirects, return paths and store state via HTTP probes + tests.
