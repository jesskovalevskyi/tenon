# Tenon public landing page — QA report
Date: 2026-12-24 · Initial QA: `d5a264c` · Retest: `42f0b2e` (branch `feat/landing-signup`, base `d5a264c`) · Task: `tsk_96ca7b1a7b86`
Spec: `designer/plans/tsk_9b8f1bd9ca13.md` (design note + mock `designer/plans/assets/tenon-landing.html`)
Verdict: **SHIP** — all four S4 nits fixed and retested at `42f0b2e`; no open defects.
Automated: `npm test` at `42f0b2e` — **223 tests, 203 pass, 0 fail, 20 skipped** (all 20 skipped are Firestore-emulator suites: `FIRESTORE_EMULATOR_HOST not set`; matches Kit's run)
Environment: clean worktree `/tmp/tenon-landing` at `d5a264c`, retested at `42f0b2e`; temp SQLite DB; fake OIDC provider in-process; ephemeral port. No live/NAS service or production DB touched. No deploy.

## What I checked

- Read the spec and mock, the full `server.mjs` diff, and `tests/landing-signup.test.mjs`.
- Ran the full suite and the new landing/signup tests separately.
- Served `/` and `/signup` in hosted SQLite mode with a fake OIDC provider and inspected the exact HTML/CSS; fetched `/tenon-loop.svg`, `/assets/tenon-ui.js`, `/sitemap.xml`, `/robots.txt`.
- Compared the served copy word-for-word with the spec; checked heading order, focus-ring rules, 44px targets, 360px media queries, no-JS anchors, and the consent banner CSS.
- Checked the shared first-run changes on existing pages separately in `reports/tsk_39185fe3e96d.md`.

## Retest at `42f0b2e` (2026-12-24)

Kit's fixes verified on all four landing nits; full suite green (223 tests / 203 pass / 0 fail / 20 skipped). Evidence: `reports/tsk_39185fe3e96d/evidence/retest-42f0b2e-hosted.mjs` → `.txt`/`.json` (same hosted server probe with `TENON_PUBLIC_URL=http://tenon.test`, analytics on).

| Defect | Severity | Retest result | Evidence |
| --- | --- | --- | --- |
| `tenon-landing-01` — Agent-band command hard-codes production host | S4 | **CLOSED** — landing command renders `<span>GET</span> http://tenon.test/agents.md` from `SITE_URL`/`TENON_PUBLIC_URL`; no `https://tenon.page/agents.md` in the page. | `retest-42f0b2e-hosted.txt` (`landing.bandPublic=true`, `bandProd=false`) |
| `tenon-landing-02` — Header logo link target <44px | S4 | **CLOSED** — `.landing-page .site-brand, .signup-page .site-brand { display:inline-flex; align-items:center; min-height:44px; }`; `/login` shares the `signup-page` body class/header. | `retest-42f0b2e-hosted.txt` (`brandMinHeight=true`) |
| `tenon-landing-03` — 360px SVG body text ~11.1px | S4 | **CLOSED** — SVG font sizes raised: `.b` 14px, `.lbl`/`.sm`/`.pill` 13.5px, `.h` 17px (inline 18), `viewBox` unchanged 360×600. At the 360px layout's 320px render (0.89×), body text is ~12.4px vs the 12.5px target. No pixel renderer available; computed from CSS/SVG. | `retest-42f0b2e-hosted.txt` (`svg.*`) |
| `tenon-landing-04` — Sitemap `/signup` lastmod stale | S4 | **CLOSED** — `/sitemap.xml` has `<loc>http://tenon.test/signup</loc><lastmod>2026-12-24</lastmod>`; all six entries use `2026-12-24`. | `retest-42f0b2e-hosted.txt` (`sitemap.*`) |

## Acceptance criteria

| Criterion | Result | Evidence |
| --- | --- | --- |
| Visible `h1`, lead, primary CTA to `/signup`, secondary `Read the agent docs`, microcopy | **PASS** | Served `/`: `<h1>One queue for everything blocked on you.</h1>`; lead exact; `<a class="btn" href="/signup">Sign in with Google</a>`; `<a class="quiet" href="/agents.md">Read the agent docs</a>`; `Free. Creates your workspace and an API key for your agent.` `evidence/landing.html`, `evidence/probe.json`. |
| Header: logo + Agent docs / Agent skill / Sign in; no Home tab | **PASS** | `<header class="site-header">` with logo link, `Agent docs` → `/agents.md`, `Agent skill` → `/skill.md`, `Sign in` → `/login`; no `aria-current="page">Home`. `evidence/landing.html`. |
| Loop graphic: 360×600, three cards, `role="img"` + title/desc, alt text, max 480 desktop | **PASS** | `/tenon-loop.svg` 200 `image/svg+xml`; `viewBox="0 0 360 600"`, `role="img"`, `<title id="t1">How Tenon works</title>`, `<desc id="t2">`; three cards (AGENTS WORK / Needs you / YOU) and both arrow labels. `<img src="/tenon-loop.svg" alt="Three steps: agents work in Tenon; one action item needs you; you answer once and the task resumes." width="360" height="600">`. `evidence/landing.html`, `evidence/probe.json`. |
| How it works — heading, sub, three cards, exact copy | **PASS** | Exact spec strings present: `How it works`, `Agents do the work. Tenon keeps the list. You get the part that actually needs a person.`, `Agents keep the plan`, `One block, one item`, `You answer once`, and all three body paragraphs. `evidence/landing.html`. |
| What lands in your queue — heading, sub, Decision/Action/Info, exact copy | **PASS** | `What lands in your queue`, `Three kinds of item. Nothing else.`, `Decision`/`Action`/`Info` tags and exact descriptions; `I did it` is bold inside the Action sentence (text matches). `evidence/landing.html`. |
| For your agent — dark band, exact copy, code chip link | **PASS** | `.agent` uses `background: var(--ink)`; `For your agent` + exact paragraph; command uses `SITE_URL` (`http://tenon.test/agents.md` at retest, default `https://tenon.page/agents.md`). `evidence/landing.html`, `evidence/retest-42f0b2e-hosted.txt`. |
| Final CTA — copy, amber button to `/signup` | **PASS** | `Stop chasing your agents in chat.` / `Sign in, create a key, hand it to your agent.` / `<a class="btn" href="/signup">Sign in with Google</a>`. `evidence/landing.html`. |
| Footer keeps GitHub / Privacy / Terms / Cookie settings | **PASS** | Footer has GitHub, Privacy, Terms, and `Cookie settings` when analytics is configured (existing conditional behavior). Mobile-only `Agent docs` / `Agent skill` links are present and hidden on desktop. `evidence/landing.html`, `evidence/analytics-signup.txt`. |
| Tokens: ink/amber/muted/border/bg/surface, type scale, ink focus ring | **PASS** | CSS defines `--ink:#0F172A`, `--amber:#F5A524`, `--amber-hover:#E0961A`, `--amber-active:#C98512`, `--muted:#4B5563`, `--border:#E5E7EB`, `--bg:#F4F5F7`, `--surface:#FFFFFF`; h1 2.2rem (1.85rem ≤760px), section h2 1.5rem, lead 1.08rem; `.landing-page a:focus-visible` 2px ink ring offset 2px; dark-band link gets amber ring. `evidence/css.txt`, `evidence/mobile-css.txt`. |
| 44px targets (incl. footer links), 48px primary | **PASS** | Header tabs, Sign in, hero secondary, code chip, primary, and footer links all `min-height:44px`/`48px`. Header logo link now `min-height:44px` (`tenon-landing-02` closed at `42f0b2e`). `evidence/css.txt`, `evidence/mobile-css.txt`, `evidence/retest-42f0b2e-hosted.txt`. |
| Signed-in visitor on `/` → 303 to workspace | **PASS** | Signed-in probe: `/` → `303 /w/qa-probe/`. `evidence/probe.json`. |
| Sign-in pressed state (`Opening Google…`, busy, double-tap guard) | **PASS (deviation accepted)** | Implemented on `/signup` and `/login` (`data-google-start`): JS sets `aria-busy="true"`, `aria-disabled="true"`, label `Opening Google…`, and blocks a second click via `data-busy`. `aria-disabled` is used because these are anchors, not native buttons; accepted as the accessible equivalent. Landing CTA goes to `/signup` as specified, so it does not itself start Google. `server.mjs` `TENON_UI_JS`; `evidence/signup.html`. |
| Consent banner: neutral equal-weight buttons, reserved bottom space | **PASS** | Banner markup uses `class="btn consent-btn"` (no `primary`); CSS `.consent-banner .btn { background:#fff; border:1px solid #D1D5DB; color:#0F172A; ... min-height:44px; }`; `body:has(.consent-banner:not([hidden]))` reserves space and `CONSENT_JS` sets exact `offsetHeight + 12`. `evidence/analytics-signup.txt`, `evidence/css.txt`. |
| Google error inline above button | **PASS** | `/signup?error=google` renders `<p class="signin-error" role="alert">Google sign-in didn't complete. Try again.</p>` immediately above the Continue button. `evidence/probe.json`. |
| Mobile 360px: hero stacks, h1 1.85rem, full-width amber button, header docs/skill drop below 600, cards stack, band padding, 44px footer | **PASS** | `@media (max-width:760px)` stacks hero/sections, sets h1 1.85rem, CTA column and button width 100%; `@media (max-width:599px)` hides non-Sign-in header tabs and shows footer `mobile-nav-link`s; band padding 24/20; footer links 44px. Logo target and SVG text nits closed at `42f0b2e` (SVG body 14px → ~12.4px at 360). `evidence/mobile-css.txt`, `evidence/retest-42f0b2e-hosted.txt`. |
| Keyboard order and focus stops | **PASS** | DOM order: logo → Agent docs → Agent skill → Sign in → hero primary → hero secondary → code chip → final CTA → footer links. SVG is an `<img>` and not focusable. Every link/button has a visible `:focus-visible` outline (ink on light, amber on dark band). `evidence/landing.html`, `evidence/css.txt`. |
| No-JS path | **PASS** | Landing is static; hero/final CTAs and header links are real anchors; no JS is required to reach `/signup` or `/agents.md`. `evidence/landing.html`. |
| Sitemap includes `/signup`; robots/canonical/OG | **PASS** | `/sitemap.xml` contains `http://tenon.test/signup`; canonical/OG/description/title present. `lastmod` is now `2026-12-24` (`tenon-landing-04` closed at `42f0b2e`). `evidence/sitemap.xml`, `evidence/probe.json`, `evidence/retest-42f0b2e-hosted.txt`. |
| No regressions in existing pages/tests | **PASS** | Full suite at `42f0b2e`: 223 tests / 203 pass / 0 fail / 20 skipped; existing auth, SEO, favicon, analytics, surface and landing tests green. Signed-in `/` redirect still works. `evidence/npm-test.txt`, `evidence/retest-42f0b2e-npm-test.txt`. |

## Defects

- **tenon-landing-01** S4 — Agent-band command hard-codes production host — `defects/tenon-landing-01.md`. The visible `GET https://tenon.page/agents.md` matches the spec copy, but ignores `TENON_PUBLIC_URL`; on staging/self-hosted it displays production. The actual `href` is relative `/agents.md`, so the link works; only the displayed instruction is wrong for non-production. **CLOSED at `42f0b2e`** (uses `SITE_URL`).
- **tenon-landing-02** S4 — Header logo link target is 37–43px tall, below the 44px target — `defects/tenon-landing-02.md`. Same component on `/signup` and `/login`. **CLOSED at `42f0b2e`** (`min-height: 44px`).
- **tenon-landing-03** S4 — At 360px the loop SVG renders at 320px (0.89×), body text ~11.1px vs the 12.5px 1:1 target — `defects/tenon-landing-03.md`. CSS uses full content width; the content column is 360−40px padding. **CLOSED at `42f0b2e`** (body font 14px → ~12.4px at 360).
- **tenon-landing-04** S4 — Sitemap `lastmod` for `/signup` is `2026-12-22` — `defects/tenon-landing-04.md`. New page added 2026-12-24; all entries share the old constant. **CLOSED at `42f0b2e`** (`SITEMAP_LASTMOD = 2026-12-24`).

No S1/S2/S3 defects. No landing regression found.

## Not tested / limits

- No real browser rendering available in this sandbox (no Chromium/Firefox/Playwright). Mobile layout, fold position, focus-ring visibility and the SVG's rendered text size were verified from served HTML/CSS and computed from the SVG `viewBox`; no pixel screenshots. The spec's "How it works heading visible at the fold at 1280×900" was not screenshot-verified; CSS/mock dimensions match.
- 20 Firestore-emulator tests skipped (`FIRESTORE_EMULATOR_HOST` unset; no firebase CLI/Java emulator available). This change is server HTML/CSS and the SQLite/auth suites cover the routes; Firestore is not exercised here.
- Staging host behavior for the command string was verified locally with `TENON_PUBLIC_URL=http://tenon.test`, not on a staging deployment; with `TENON_PUBLIC_URL` unset it intentionally defaults to `https://tenon.page`.
- Bfcache/back-navigation behavior of the pressed state was not tested in a browser; the button has no reset handler, so a restored page may show `Opening Google…` until reload. Recorded as a risk, not a confirmed defect.
- Screen-reader announcements (pressed state, error alert, consent banner) were checked in markup only, not with a real screen reader.
- No deploy, no live/NAS service, no production database touched.
