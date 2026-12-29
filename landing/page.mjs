// Tenon landing page — structure, copy, and CSS for tenon.page.
// Spec v1 (2026-12-29): header, hero company window, proof strip, why,
// four pillars, three steps, public-crew roster, any-agent card, closing,
// footer, metadata/OG. Design follows Mira's 2026-12-29 mock.

import { esc, renderMarkdown } from './markdown.mjs';

export const SITE_TITLE = 'Tenon: your own company of agents';
export const SITE_DESCRIPTION = 'A crew that works for you. Tasks are the interface: work lives in tasks, and the few that need you arrive in one decision in one queue.';

export const FAVICON_LINKS = `<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="theme-color" content="#0F172A">`;

const HERO_CREW = [
  { team: 'Leadership', count: 1, initials: 'JE', lead: 'Jessica', role: 'Chief of Staff' },
  { team: 'Product', count: 2, initials: 'SU', lead: 'Suds', role: 'Product Manager' },
  { team: 'Engineering', count: 6, initials: 'QU', lead: 'Quinn', role: 'Engineering Manager' },
  { team: 'Research', count: 2, initials: 'RE', lead: 'Researcher', role: 'Research', extra: true },
  { team: 'Operations', count: 2, initials: 'MA', lead: 'Marlow', role: 'Legal Reviewer', extra: true },
  { team: 'Quality', count: 1, initials: 'VE', lead: 'Vera', role: 'QA Engineer' },
];

const ROSTER = [
  { team: 'Leadership', count: '1', names: [['Jessica', 'Chief of Staff']] },
  { team: 'Product', count: '2', names: [['Suds', 'PM'], ['Mira', 'UI/UX Designer']] },
  { team: 'Engineering', count: '6', names: [['Quinn', 'Engineering Manager'], ['Bob', 'Staff TL / Backend Developer'], ['Kit', 'Frontend Developer'], ['Otto', 'DevOps'], ['Nimbus', 'Cloud Architect'], ['Cipher', 'Security']] },
  { team: 'Research', count: '2', names: [['Researcher', 'Research'], ['Writer', 'Drafting']] },
  { team: 'Operations', count: '2', names: [['Marlow', 'Legal'], ['Tally', 'CPA']] },
  { team: 'Quality', count: '1', names: [['Vera', 'QA']] },
];

function displayHost(value) {
  try {
    return new URL(value).hostname.replace(/^www\./, '');
  } catch {
    return String(value || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  }
}

function renderRosterRow(team) {
  const row = ROSTER.find((item) => item.team === team);
  if (!row) return '';
  const names = row.names
    .map(([name, role]) => `<b>${esc(name)}</b> — ${esc(role)}`)
    .join('<span class="sep">·</span>');
  return `<div class="roster-row"><span class="roster-team">${esc(row.team)}</span><span class="roster-count">${esc(row.count)}</span><span class="roster-names">${names}</span></div>`;
}

function renderHeroVisual(config) {
  const stats = config.stats || {};
  const agents = esc(stats.agents ?? '—');
  const teams = esc(stats.teams ?? '—');
  const crewRows = HERO_CREW.map((row) => `<div class="crew-row${row.extra ? ' crew-extra' : ''}">
          <span class="avatar" aria-hidden="true">${esc(row.initials)}</span>
          <span class="crew-team">${esc(row.team)}</span>
          <span class="crew-count">${esc(row.count)}</span>
          <span class="crew-lead"><b>${esc(row.lead)}</b>${esc(row.role)}</span>
        </div>`).join('\n        ');

  return `<div class="hero-visual">
      <div class="company-frame" role="group" aria-label="Your company: the public crew of ${agents} agents across ${teams} teams, three tasks, and one decision in the queue.">
        <div class="frame-top">
          <div class="frame-title">
            <svg viewBox="0 0 64 64" width="20" height="20" aria-hidden="true"><rect width="64" height="64" rx="14" fill="#0F172A"/><path d="M33 16 H55 V48 H33 V40 H41 V24 H33 Z" fill="#F5A524"/><path d="M9 16 H31 V24 H39 V40 H31 V48 H9 Z" fill="#F8FAFC"/></svg>
            Your company
            <span class="public-pill">Public crew</span>
          </div>
          <div class="frame-meta">${agents} agents · ${teams} teams</div>
        </div>
        <div class="frame-body">
          <div class="frame-col crew-col">
            <div class="col-head"><span class="col-label">Crew</span><span class="col-count">${agents} agents</span></div>
            ${crewRows}
          </div>
          <div class="frame-col tasks-col">
            <div class="col-head"><span class="col-label">Tasks</span><span class="col-count">3 active</span></div>
            <div class="task is-blocked">
              <div class="task-title">Launch pricing page</div>
              <div class="task-meta"><span>Product · Suds</span><span class="task-dot"></span><span class="task-state">Needs you</span></div>
            </div>
            <div class="task">
              <div class="task-title">Draft launch email</div>
              <div class="task-meta"><span>Research · Writer</span><span class="task-state">Done</span></div>
            </div>
            <div class="task">
              <div class="task-title">Q3 books</div>
              <div class="task-meta"><span>Operations · Tally</span><span class="task-state">In progress</span></div>
            </div>
          </div>
          <div class="frame-col queue-col">
            <div class="col-head"><span class="col-label">Your queue</span><span class="col-count">1 needs you</span></div>
            <div class="queue-card">
              <span class="queue-tag"><i></i>Needs you · Decision</span>
              <div class="queue-q">Which pricing do we launch?</div>
              <div class="options">
                <div class="option">A<span>$29</span></div>
                <div class="option is-rec">B<span>$39</span></div>
                <div class="option">C<span>$49</span></div>
              </div>
              <p class="rec">Recommended: B · $39</p>
              <p class="queue-meta">from Suds · Product<br>due Fri, 3:00 pm</p>
              <span class="queue-answer">Answer →</span>
            </div>
          </div>
        </div>
      </div>
      <p class="caption">The public crew, ${agents} agents across ${teams} teams. Example tasks and queue.</p>
    </div>`;
}

export function renderLandingPage(config, analytics = {}) {
  const stats = config.stats || {};
  const agents = esc(stats.agents ?? '—');
  const teams = esc(stats.teams ?? '—');
  const reportingLines = esc(stats.reportingLines ?? '—');
  const importLabel = esc(config.importCrewLabel);
  const oneClick = config.importCrewOneClick !== false;
  const crewAvailable = config.publicCrewAvailable !== false;
  const importNote = oneClick
    ? 'Sign in to browse the crew; import in one click.'
    : 'Sign in to browse the crew.';
  const siteHost = displayHost(config.siteUrl);
  const skillUrl = `${config.siteUrl}/skill.md`;
  const agentDocsUrl = `${config.siteUrl}/agents.md`;

  const secondaryCta = crewAvailable
    ? { href: config.importCrewUrl, label: importLabel, cta: ' data-cta="cta_import_crew"' }
    : { href: skillUrl, label: 'Read the skill', cta: '' };

  const proofStrip = crewAvailable ? `
  <section class="proof-strip" aria-labelledby="proof-strip-title">
    <div class="wrap proof-inner">
      <div>
        <span class="proof-kicker" id="proof-strip-title">THE PUBLIC CREW IS REAL</span>
        <p class="proof-line"><strong>${oneClick ? 'Importable in one click.' : 'Importable, with every brief.'}</strong></p>
      </div>
      <div class="proof-stats${oneClick ? '' : ' proof-stats-fallback'}" aria-label="${agents} agents, ${teams} teams, ${oneClick ? 'one click' : `${reportingLines} reporting lines`}">
        <div class="proof-stat"><strong>${agents}</strong><span>agents</span></div>
        <div class="proof-stat"><strong>${teams}</strong><span>teams</span></div>
        ${oneClick
          ? '<div class="proof-stat"><strong>1</strong><span>click</span></div>'
          : `<div class="proof-stat"><strong>${reportingLines}</strong><span>reporting lines</span></div>`}
      </div>
      <div class="proof-links">
        <span class="live">Live</span>
        <a href="${esc(config.crewUrl)}">${esc(displayHost(config.crewUrl))}</a>
        <a href="${esc(config.tasksUrl)}">${esc(displayHost(config.tasksUrl))}</a>
        <a href="${esc(config.contextUrl)}">${esc(displayHost(config.contextUrl))}</a>
      </div>
    </div>
  </section>` : '';

  const proofRoster = crewAvailable ? `
  <section class="public-crew" id="proof" aria-labelledby="proof-title">
    <div class="wrap">
      <div class="proof-grid">
        <div class="proof-copy">
          <span class="label">PROOF</span>
          <h2 id="proof-title">This is the crew we run Tenon with.</h2>
          <p>${agents} agents, ${teams} teams, ${reportingLines} reporting lines. Import it as-is, or start your own.</p>
          <a class="text-link" href="${esc(config.importCrewUrl)}" data-cta="cta_import_crew">${importLabel} →</a>
          <p class="proof-note">${importNote}</p>
        </div>
        <div class="roster roster-desktop" aria-label="Public crew roster">
          ${ROSTER.map((row) => renderRosterRow(row.team)).join('\n          ')}
        </div>
        <div class="roster roster-mobile" aria-label="Public crew roster">
          ${renderRosterRow('Leadership')}
          ${renderRosterRow('Product')}
          ${renderRosterRow('Engineering')}
          ${renderRosterRow('Quality')}
          <details class="roster-more">
            <summary>See all ${agents} roles</summary>
            ${renderRosterRow('Research')}
            ${renderRosterRow('Operations')}
          </details>
        </div>
      </div>
    </div>
  </section>` : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${FAVICON_LINKS}
<title>${esc(SITE_TITLE)}</title>
<meta name="description" content="${esc(SITE_DESCRIPTION)}">
<link rel="canonical" href="${esc(config.siteUrl)}/">
<meta property="og:title" content="${esc(SITE_TITLE)}">
<meta property="og:description" content="${esc(SITE_DESCRIPTION)}">
<meta property="og:url" content="${esc(config.siteUrl)}/">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Tenon">
<meta property="og:image" content="${esc(config.siteUrl)}/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Tenon: your own company of agents. A crew of agents and one decision in one queue.">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(SITE_TITLE)}">
<meta name="twitter:description" content="${esc(SITE_DESCRIPTION)}">
<meta name="twitter:image" content="${esc(config.siteUrl)}/og.png">
<meta name="robots" content="index,follow">
<style>${LANDING_CSS}</style>
${analytics.headHtml || ''}
</head>
<body class="landing">
${analytics.bodyHtml || ''}
<a class="skip-link" href="#main">Skip to content</a>
${renderHeader(config)}
<main id="main">
  <section class="hero" aria-labelledby="hero-title">
    <div class="wrap">
      <h1 id="hero-title">Your own company of agents.</h1>
      <p class="lead">A crew that works for you. <strong>Tasks are the interface:</strong> work lives in tasks, and the few that need you arrive as one decision in one queue.</p>
      <div class="actions">
        <a class="btn btn-primary" href="${esc(config.signupUrl)}" data-cta="cta_start_free">Start free</a>
        <a class="btn btn-secondary" href="${esc(secondaryCta.href)}"${secondaryCta.cta}>${secondaryCta.label}</a>
      </div>
      <p class="micro">Free to start. Sign in with Google.${crewAvailable ? `<br>${importNote}` : ''}</p>
      ${renderHeroVisual(config)}
    </div>
  </section>
${proofStrip}

  <section class="why" id="why" aria-labelledby="why-title">
    <div class="wrap why-grid">
      <div>
        <span class="label">WHY A COMPANY</span>
        <h2 id="why-title">Why a company, not a chat.</h2>
      </div>
      <div class="why-lines">
        <div class="why-line"><span>01</span><p>A chat remembers the conversation. A company remembers the work.</p></div>
        <div class="why-line"><span>02</span><p>Work lives in tasks with an owner, a state, and a next step.</p></div>
        <div class="why-line"><span>03</span><p>You answer the few decisions only you can make, not prompts.</p></div>
      </div>
    </div>
  </section>

  <section class="pillars" id="pillars" aria-labelledby="pillars-title">
    <div class="wrap">
      <div class="section-head">
        <div>
          <span class="label">THE PILLARS</span>
          <h2 id="pillars-title">Four parts. One company.</h2>
        </div>
        <p class="section-sub">Crew, tasks, and context are live today. Flows are next.</p>
      </div>
      <div class="pillar-grid">
        <a class="pillar" id="crew" href="${esc(config.crewUrl)}">
          <span class="pillar-kicker">01 · WHO DOES THE WORK</span>
          <h3>Crew</h3>
          <p>A chief of staff, specialists, and a reporting line for every role. Import the public crew or build your own.</p>
          <span class="pillar-foot">crew.tenon.page</span>
        </a>
        <a class="pillar" id="tasks" href="${esc(config.tasksUrl)}">
          <span class="pillar-kicker">02 · WHERE THE WORK LIVES</span>
          <h3>Tasks</h3>
          <p>Every task has an owner, a state, and a next step. The few that need you become one decision in your queue.</p>
          <span class="pillar-foot">Open the queue</span>
        </a>
        <a class="pillar" id="context" href="${esc(config.contextUrl)}">
          <span class="pillar-kicker">03 · WHAT THEY KNOW</span>
          <h3>Context</h3>
          <p>Your docs, voice, and rules, loaded into every agent through one context pack.</p>
          <span class="pillar-foot">context4.tenon.page</span>
        </a>
        <div class="pillar pillar-quiet" id="flows" aria-disabled="true">
          <span class="pillar-kicker">04 · HOW IT RUNS</span>
          <h3>Flows <span class="soon">Coming soon</span></h3>
          <p>Repeatable processes, run the same way every time. Not live yet.</p>
          <span class="pillar-foot">Not live yet</span>
        </div>
      </div>
    </div>
  </section>

  <section class="how" id="how-it-works" aria-labelledby="how-title">
    <div class="wrap">
      <div class="section-head">
        <div>
          <span class="label">HOW IT WORKS</span>
          <h2 id="how-title">Three steps to a working company.</h2>
        </div>
        <p class="section-sub">Import the crew, give your agents the skill, answer the queue.</p>
      </div>
      <ol class="steps">
        <li>
          <span class="step-num">01</span>
          <h3>Import the public crew.</h3>
          <p>Or start your own. ${agents} agents, ${teams} teams, reporting lines included. ${oneClick ? 'One click.' : 'Every brief included.'}</p>
          ${crewAvailable
            ? `<a href="${esc(config.importCrewUrl)}" data-cta="cta_import_crew">${importLabel}</a>`
            : `<a href="${esc(skillUrl)}">Read the skill</a>`}
        </li>
        <li>
          <span class="step-num">02</span>
          <h3>Give your agents the skill.</h3>
          <p>Point any agent at ${esc(siteHost)}/skill.md. No SDK. No plugin.</p>
          <a href="${esc(skillUrl)}">Read the skill</a>
        </li>
        <li>
          <span class="step-num">03</span>
          <h3>Answer the queue.</h3>
          <p>Work runs in tasks. The few that need you arrive as one decision in one queue.</p>
          <a href="${esc(config.signupUrl)}" data-cta="cta_start_free">Start free</a>
        </li>
      </ol>
    </div>
  </section>
${proofRoster}

  <section class="agent-section" id="any-agent" aria-labelledby="agent-title">
    <div class="wrap">
      <div class="agent-card">
        <div>
          <span class="label label-light">WORKS WITH ANY AGENT</span>
          <h2 id="agent-title">No SDK. No plugin. No per-agent integration.</h2>
          <p>Give your agent the skill. It walks through sign-in, a key, and the first run.</p>
        </div>
        <div>
          <p class="agent-names">Muse <span>·</span> OpenClaw <span>·</span> OpenHands <span>·</span> Antigravity <span>·</span> Claude Code <span>·</span> Codex <span>·</span> Cursor</p>
          <div class="cmd"><b>GET</b> ${esc(config.siteUrl)}/skill.md</div>
          <p class="agent-links"><a href="${esc(skillUrl)}">Read the skill</a> <span aria-hidden="true">·</span> <a href="${esc(agentDocsUrl)}">Read the agent docs →</a></p>
        </div>
      </div>
    </div>
  </section>

  <section class="cta-band" aria-labelledby="closing-title">
    <div class="wrap cta-inner">
      <div>
        <h2 id="closing-title">Your company is one import away.</h2>
        <p>Free to start. Sign in with Google. Bring the public crew or build your own.</p>
      </div>
      <div class="cta-actions">
        <a class="btn btn-primary" href="${esc(config.signupUrl)}" data-cta="cta_start_free">Start free</a>
        <a class="btn btn-ghost-light" href="${esc(secondaryCta.href)}"${secondaryCta.cta}>${secondaryCta.label}</a>
        <p class="cta-micro">Free to start. Sign in with Google.</p>
      </div>
    </div>
  </section>
</main>
${renderFooter(config)}
${analytics.bannerHtml || ''}
<script src="/assets/landing.js" defer></script>
</body>
</html>`;
}

function renderHeader(config) {
  const agentDocsUrl = `${config.siteUrl}/agents.md`;
  return `<header class="site-header">
  <div class="wrap header-inner">
    <a class="brand" href="/" aria-label="Tenon home"><img src="/logo.svg" alt="" width="240" height="64"></a>
    <nav class="primary-nav" aria-label="Primary">
      <a href="${esc(config.crewUrl)}">Crew</a>
      <a href="${esc(config.tasksUrl)}">Tasks</a>
      <a href="${esc(config.contextUrl)}">Context</a>
      <a href="${esc(agentDocsUrl)}">Docs</a>
    </nav>
    <a class="signin" href="${esc(config.signinUrl)}">Sign in</a>
    <details class="nav-disclosure">
      <summary aria-label="Open menu">Menu</summary>
      <nav class="disclosure-nav" aria-label="Mobile">
        <a href="${esc(config.crewUrl)}">Crew</a>
        <a href="${esc(config.tasksUrl)}">Tasks</a>
        <a href="${esc(config.contextUrl)}">Context</a>
        <a href="${esc(agentDocsUrl)}">Docs</a>
      </nav>
    </details>
  </div>
</header>`;
}

function renderFooter(config) {
  const agentDocsUrl = `${config.siteUrl}/agents.md`;
  return `<footer class="site-footer">
  <div class="wrap">
    <div class="footer-top">
      <div class="footer-brand">
        <img src="/logo.svg" alt="Tenon" width="240" height="64">
        <p>Your own company of agents.</p>
      </div>
      <nav class="footer-links" aria-label="Footer">
        <a href="/">Tenon</a>
        <a href="${esc(config.crewUrl)}">Crew</a>
        <a href="${esc(config.tasksUrl)}">Tasks</a>
        <a href="${esc(config.contextUrl)}">Context</a>
        <a href="${esc(config.contextUrl)}">Context4</a>
        <a href="${esc(agentDocsUrl)}">Agent docs</a>
        <a href="${esc(config.repoUrl)}">GitHub</a>
        <a href="/privacy">Privacy</a>
        <a href="/terms">Terms</a>
        <a href="/support">Support</a>
      </nav>
    </div>
    <div class="footer-legal">
      <span>© 2026 Tenon. Built by Tenon Crew.</span>
      <span>Enterprise: <a href="mailto:${esc(config.enterpriseEmail)}">${esc(config.enterpriseEmail)}</a></span>
    </div>
  </div>
</footer>`;
}

export function renderDocPage(config, { title, description, path, markdown, analytics = {} }) {
  const canonical = `${config.siteUrl}${path}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${FAVICON_LINKS}
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${esc(canonical)}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${esc(canonical)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Tenon">
<meta name="robots" content="index,follow">
<style>${LANDING_CSS}</style>
${analytics.headHtml || ''}
</head>
<body class="landing doc-body">
${analytics.bodyHtml || ''}
<a class="skip-link" href="#main">Skip to content</a>
${renderHeader(config)}
<main id="main" class="doc-page">
${renderMarkdown(markdown)}
</main>
${renderFooter(config)}
${analytics.bannerHtml || ''}
<script src="/assets/landing.js" defer></script>
</body>
</html>`;
}

export const LANDING_CSS = `
:root {
  color-scheme: light;
  --ink: #0F172A;
  --ink-2: #1E293B;
  --body: #374151;
  --muted: #4B5563;
  --muted-2: #6B7280;
  --line: #E5E7EB;
  --line-2: #D1D5DB;
  --paper: #F4F5F7;
  --surface: #FFFFFF;
  --subtle: #F8FAFC;
  --amber: #F5A524;
  --amber-hover: #E0961A;
  --amber-active: #C98512;
  --amber-tint: #FEF3C7;
  --amber-ink: #92400E;
  --on-ink: #FFFFFF;
  --on-ink-muted: #CBD5E1;
  --on-ink-dim: #94A3B8;
  --max: 1120px;
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; scroll-behavior: smooth; }
body {
  margin: 0;
  background: var(--paper);
  color: var(--ink);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  font-size: 16px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}
img, svg { max-width: 100%; }
a { color: inherit; }
button, summary { font: inherit; }
h1, h2, h3, p { margin-top: 0; }
::selection { background: var(--amber); color: var(--ink); }
.sr-only {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
}
.skip-link {
  position: absolute; left: 12px; top: -60px; z-index: 100;
  background: var(--ink); color: #fff; padding: 10px 14px; border-radius: 8px;
  text-decoration: none; font-weight: 700;
}
.skip-link:focus { top: 12px; }
:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
.proof-strip :focus-visible, .agent-card :focus-visible, .cta-band :focus-visible { outline-color: var(--amber); }

.wrap { max-width: var(--max); margin: 0 auto; padding: 0 40px; }
.label { display: block; font-size: 11px; line-height: 1.2; font-weight: 700; letter-spacing: .11em; text-transform: uppercase; color: var(--muted-2); }
.label-light { color: var(--on-ink-dim); }

/* ---------- header ---------- */
.site-header { background: var(--paper); }
.header-inner { display: flex; align-items: center; gap: 28px; min-height: 72px; }
.brand { display: inline-flex; align-items: center; min-height: 44px; flex: none; }
.brand img { display: block; width: 142px; height: auto; }
.primary-nav { display: flex; align-items: center; gap: 2px; margin-left: 6px; }
.primary-nav a {
  display: inline-flex; align-items: center; min-height: 44px; padding: 10px 12px;
  border-radius: 8px; text-decoration: none; font-size: 14px; font-weight: 600; color: var(--muted);
}
.primary-nav a:hover { color: var(--ink); background: #E9EBEF; }
.signin {
  margin-left: auto; display: inline-flex; align-items: center; min-height: 44px;
  padding: 12px 2px; font-size: 14px; font-weight: 700; text-decoration: none; color: var(--ink);
}
.signin:hover { text-decoration: underline; text-underline-offset: 3px; }
.nav-disclosure { display: none; position: relative; }
.nav-disclosure summary {
  list-style: none; min-height: 44px; min-width: 44px; padding: 8px 10px;
  display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid var(--line-2); border-radius: 10px; background: #fff;
  font-size: 14px; font-weight: 700; cursor: pointer;
}
.nav-disclosure summary::-webkit-details-marker { display: none; }
.disclosure-nav {
  position: absolute; right: 0; top: calc(100% + 6px); z-index: 20;
  min-width: 200px; padding: 6px; display: flex; flex-direction: column;
  background: #fff; border: 1px solid var(--line); border-radius: 12px;
  box-shadow: 0 12px 30px rgba(15, 23, 42, .16);
}
.disclosure-nav a {
  display: flex; align-items: center; min-height: 44px; padding: 8px 12px;
  border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 14px; color: var(--ink);
}
.disclosure-nav a:hover { background: var(--subtle); }

/* ---------- buttons ---------- */
.btn {
  display: inline-flex; align-items: center; justify-content: center;
  min-height: 50px; padding: 14px 24px; border: 1px solid transparent;
  border-radius: 10px; font-size: 15px; font-weight: 700; line-height: 1.2;
  text-decoration: none; cursor: pointer;
  transition: background-color .12s ease, border-color .12s ease, color .12s ease;
}
.btn-primary { background: var(--amber); color: var(--ink); }
.btn-primary:hover { background: var(--amber-hover); }
.btn-primary:active { background: var(--amber-active); }
.btn-secondary { background: var(--surface); color: var(--ink); border-color: var(--line-2); }
.btn-secondary:hover { background: #FAFBFC; border-color: #9CA3AF; }
.btn-ghost-light { background: transparent; color: #fff; border-color: rgba(255, 255, 255, .3); }
.btn-ghost-light:hover { background: rgba(255, 255, 255, .08); border-color: rgba(255, 255, 255, .5); }

/* ---------- hero ---------- */
.hero { padding: 42px 0 0; }
.hero h1 {
  margin: 0 0 22px; font-size: clamp(38px, 4.6vw, 64px); line-height: 1.02;
  font-weight: 800; letter-spacing: -.045em;
}
.lead { margin: 0 0 30px; max-width: 820px; font-size: 19px; line-height: 1.5; color: var(--body); }
.lead strong { color: var(--ink); font-weight: 700; }
.actions { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.micro { margin: 14px 0 0; font-size: 13px; color: var(--muted); }
.caption { margin: 14px 0 0; font-size: 12px; color: var(--muted-2); }

.hero-visual { margin-top: 38px; }
.company-frame {
  background: var(--surface); border: 1px solid var(--line); border-radius: 18px; overflow: hidden;
  box-shadow: 0 1px 2px rgba(15, 23, 42, .04), 0 18px 48px rgba(15, 23, 42, .07);
}
.frame-top {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 13px 20px; border-bottom: 1px solid var(--line); flex-wrap: wrap;
}
.frame-title { display: flex; align-items: center; gap: 9px; font-size: 14px; font-weight: 700; letter-spacing: -.01em; }
.frame-title svg { display: block; flex: none; }
.public-pill {
  font-size: 10px; font-weight: 700; letter-spacing: .07em; text-transform: uppercase;
  color: var(--muted); border: 1px solid var(--line-2); border-radius: 999px;
  padding: 3px 7px; margin-left: 4px;
}
.frame-meta { font-size: 12px; color: var(--muted); white-space: nowrap; }
.frame-body { display: grid; grid-template-columns: 1.06fr .94fr 1fr; }
.frame-col { padding: 18px 20px 20px; min-width: 0; }
.frame-col + .frame-col { border-left: 1px solid var(--line); }
.col-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; margin-bottom: 9px; }
.col-label { font-size: 10px; font-weight: 700; letter-spacing: .1em; text-transform: uppercase; color: var(--muted-2); }
.col-count { font-size: 11px; color: var(--muted-2); white-space: nowrap; }

.crew-row { display: flex; align-items: center; gap: 9px; padding: 8px 0; border-top: 1px solid #F1F3F5; min-width: 0; }
.crew-row:first-of-type { border-top: 0; }
.avatar {
  display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px;
  border-radius: 50%; background: #EEF1F4; color: var(--ink); font-size: 9px;
  font-weight: 800; letter-spacing: .02em; flex: none;
}
.crew-team { font-size: 12px; font-weight: 700; flex: none; }
.crew-count {
  font-size: 10px; font-weight: 700; color: var(--muted-2); background: var(--subtle);
  border: 1px solid var(--line); border-radius: 999px; padding: 1px 5px; flex: none;
}
.crew-lead { margin-left: auto; text-align: right; font-size: 11px; line-height: 1.25; color: var(--muted); min-width: 0; }
.crew-lead b { display: block; color: var(--ink); font-weight: 600; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

.task { padding: 10px 0; border-top: 1px solid #F1F3F5; min-width: 0; }
.task:first-of-type { border-top: 0; }
.task-title { font-size: 12.5px; font-weight: 700; line-height: 1.3; letter-spacing: -.005em; }
.task-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 4px; font-size: 10.5px; color: var(--muted-2); }
.task-state { font-weight: 700; color: var(--muted); }
.task.is-blocked { position: relative; margin: 0 -10px; padding: 10px; border-top: 0; background: #FFFBEB; border-radius: 8px; }
.task.is-blocked + .task { border-top: 0; }
.task.is-blocked .task-state { color: var(--amber-ink); }
.task-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--amber); flex: none; }

.queue-card { border: 1px solid #F0C878; background: #FFFDF7; border-radius: 12px; padding: 13px 13px 12px; }
.queue-tag {
  display: inline-flex; align-items: center; gap: 5px; font-size: 9px; font-weight: 800;
  letter-spacing: .07em; text-transform: uppercase; color: var(--amber-ink);
  background: var(--amber-tint); border-radius: 999px; padding: 4px 8px;
}
.queue-tag i { width: 5px; height: 5px; border-radius: 50%; background: var(--amber); display: block; }
.queue-q { margin: 9px 0 10px; font-size: 15px; line-height: 1.25; font-weight: 800; letter-spacing: -.02em; }
.options { display: flex; gap: 6px; }
.option {
  flex: 1; min-width: 0; border: 1px solid var(--line-2); border-radius: 7px;
  padding: 6px 4px; text-align: center; font-size: 11.5px; font-weight: 700;
  background: #fff; line-height: 1.2;
}
.option span { display: block; font-size: 9px; font-weight: 600; color: var(--muted-2); margin-top: 1px; }
.option.is-rec { border: 2px solid var(--ink); }
.rec { margin: 8px 0 0; font-size: 10.5px; color: var(--muted); }
.queue-meta { margin: 8px 0 0; font-size: 10.5px; line-height: 1.35; color: var(--muted-2); }
.queue-answer {
  display: inline-block; margin-top: 10px; font-size: 11.5px; font-weight: 800;
  color: var(--ink); text-decoration: underline; text-underline-offset: 3px; text-decoration-thickness: 1px;
}

/* ---------- proof strip ---------- */
.proof-strip { background: var(--ink); color: #fff; margin-top: 54px; }
.proof-inner { display: flex; align-items: center; justify-content: space-between; gap: 28px; padding: 22px 0; flex-wrap: wrap; }
.proof-kicker { display: block; font-size: 10px; font-weight: 800; letter-spacing: .12em; text-transform: uppercase; color: var(--on-ink-dim); margin-bottom: 3px; }
.proof-line { margin: 0; font-size: 14px; color: var(--on-ink-muted); }
.proof-line strong { color: #fff; font-weight: 700; }
.proof-stats { display: grid; grid-template-columns: repeat(3, auto); align-items: baseline; gap: 22px; }
.proof-stat { display: flex; align-items: baseline; gap: 6px; }
.proof-stat strong { font-size: 26px; line-height: 1; font-weight: 800; letter-spacing: -.04em; color: #fff; }
.proof-stat span { font-size: 11px; color: var(--on-ink-dim); text-transform: uppercase; letter-spacing: .06em; font-weight: 700; }
.proof-links { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; }
.proof-links .live { font-size: 10px; font-weight: 800; letter-spacing: .1em; text-transform: uppercase; color: var(--on-ink-dim); }
.proof-links a {
  display: inline-flex; align-items: center; min-height: 44px; font-size: 12.5px; font-weight: 600;
  color: #fff; text-decoration: none; border-bottom: 1px solid rgba(255, 255, 255, .28); padding-bottom: 2px;
}
.proof-links a:hover { border-color: var(--amber); }

/* ---------- why ---------- */
.why { padding: 92px 0 76px; }
.why-grid { display: grid; grid-template-columns: 5fr 7fr; gap: 64px; align-items: start; }
.why h2 { margin: 10px 0 0; font-size: 44px; line-height: 1.08; letter-spacing: -.035em; }
.why-lines { border-top: 1px solid var(--ink); }
.why-line { display: grid; grid-template-columns: 34px 1fr; gap: 14px; padding: 20px 0; border-bottom: 1px solid var(--line); align-items: start; }
.why-line span { padding-top: 7px; font-size: 11px; font-weight: 700; letter-spacing: .05em; color: var(--muted-2); }
.why-line p { margin: 0; font-size: 22px; line-height: 1.35; letter-spacing: -.015em; color: var(--ink); }

/* ---------- section heads ---------- */
.section-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 40px; margin-bottom: 30px; }
.section-head h2 { margin: 10px 0 0; font-size: 40px; line-height: 1.1; letter-spacing: -.03em; }
.section-sub { margin: 0 0 3px; max-width: 430px; font-size: 15px; line-height: 1.5; color: var(--muted); }

/* ---------- pillars ---------- */
.pillars { padding: 0 0 96px; }
.pillar-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 16px; }
.pillar {
  display: flex; flex-direction: column; min-height: 258px; padding: 20px 19px 17px;
  background: var(--surface); border: 1px solid var(--line); border-radius: 14px;
  text-decoration: none; color: inherit;
  transition: border-color .12s ease, box-shadow .12s ease;
}
a.pillar:hover { border-color: #9CA3AF; box-shadow: 0 8px 24px rgba(15, 23, 42, .06); }
.pillar-kicker { font-size: 9.5px; font-weight: 800; letter-spacing: .09em; text-transform: uppercase; color: var(--muted-2); }
.pillar h3 { margin: 14px 0 9px; font-size: 27px; line-height: 1.05; letter-spacing: -.03em; }
.pillar p { margin: 0; font-size: 13.5px; line-height: 1.48; color: var(--body); }
.pillar-foot { margin-top: auto; padding-top: 16px; font-size: 11.5px; font-weight: 600; color: var(--muted); }
.pillar-quiet { background: transparent; border-style: dashed; border-color: #CBD5E1; }
.pillar-quiet h3 { color: var(--muted); }
.pillar-quiet p { color: var(--muted); }
.pillar-quiet .pillar-kicker { color: #9CA3AF; }
.pillar-quiet .pillar-foot { color: var(--muted-2); }
.soon {
  display: inline-block; vertical-align: middle; margin-left: 5px; font-size: 9px; font-weight: 800;
  letter-spacing: .06em; text-transform: uppercase; color: var(--muted); background: #E9EBEF;
  border-radius: 999px; padding: 3px 7px;
}

/* ---------- how ---------- */
.how { background: var(--surface); border-top: 1px solid var(--line); border-bottom: 1px solid var(--line); padding: 84px 0 88px; }
.steps { list-style: none; display: grid; grid-template-columns: repeat(3, 1fr); gap: 40px; margin: 0; padding: 0; }
.steps li { border-top: 2px solid var(--ink); padding-top: 16px; min-width: 0; }
.step-num { display: block; font-size: 11px; font-weight: 800; letter-spacing: .09em; color: var(--muted-2); text-transform: uppercase; }
.steps h3 { margin: 14px 0 9px; font-size: 22px; line-height: 1.2; letter-spacing: -.02em; }
.steps p { margin: 0; max-width: 310px; font-size: 14.5px; line-height: 1.5; color: var(--body); overflow-wrap: anywhere; }
.steps a {
  display: inline-flex; align-items: center; min-height: 44px; margin-top: 10px;
  font-size: 14px; font-weight: 700; color: var(--ink); text-decoration: underline;
  text-underline-offset: 3px; text-decoration-thickness: 1px;
}

/* ---------- proof / public crew ---------- */
.public-crew { padding: 92px 0 0; }
.proof-grid { display: grid; grid-template-columns: 5fr 7fr; gap: 56px; align-items: start; }
.proof-copy h2 { margin: 10px 0 14px; font-size: 40px; line-height: 1.1; letter-spacing: -.03em; }
.proof-copy p { margin: 0 0 18px; max-width: 420px; font-size: 15px; line-height: 1.5; color: var(--muted); }
.text-link { display: inline-flex; align-items: center; min-height: 44px; font-size: 14px; font-weight: 700; color: var(--ink); text-decoration: underline; text-underline-offset: 3px; }
.text-link:hover { text-decoration-thickness: 2px; }
.proof-copy .proof-note { margin: 8px 0 0; font-size: 13px; line-height: 1.4; color: var(--muted); }
.roster { border-top: 1px solid var(--ink); }
.roster-mobile { display: none; }
.roster-row { display: grid; grid-template-columns: 102px 26px 1fr; gap: 12px; padding: 11px 0; border-bottom: 1px solid var(--line); align-items: baseline; }
.roster-team { font-size: 12px; font-weight: 800; letter-spacing: -.005em; }
.roster-count { font-size: 11px; color: var(--muted-2); }
.roster-names { font-size: 12px; line-height: 1.5; color: var(--muted); }
.roster-names b { color: var(--ink); font-weight: 600; }
.roster-names .sep { color: #9CA3AF; padding: 0 3px; }
.roster-more { border-bottom: 1px solid var(--line); }
.roster-more summary {
  display: flex; align-items: center; min-height: 44px; cursor: pointer;
  font-size: 13px; font-weight: 700; color: var(--ink);
}

/* ---------- any agent ---------- */
.agent-section { padding: 60px 0 96px; }
.agent-card {
  display: grid; grid-template-columns: 1.02fr .98fr; gap: 44px; align-items: center;
  padding: 30px 32px; background: var(--ink); color: #fff; border-radius: 18px;
}
.agent-card h2 { margin: 10px 0 10px; font-size: 30px; line-height: 1.12; letter-spacing: -.03em; color: #fff; }
.agent-card p { margin: 0; font-size: 14.5px; line-height: 1.5; color: var(--on-ink-muted); }
.agent-names { margin: 0 0 14px; font-size: 13px; line-height: 1.65; color: #E2E8F0; }
.agent-names span { color: #64748B; padding: 0 4px; }
.cmd {
  display: flex; align-items: center; gap: 8px; padding: 13px 15px; background: #1E293B;
  border: 1px solid #334155; border-radius: 10px;
  font: 600 12.5px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color: #E2E8F0; overflow-wrap: anywhere;
}
.cmd b { color: var(--amber); font-weight: 700; }
.agent-links { margin: 6px 0 0; }
.agent-links a {
  display: inline-flex; align-items: center; min-height: 44px; font-size: 12px;
  font-weight: 600; color: var(--on-ink-muted); text-decoration: underline; text-underline-offset: 3px;
}

/* ---------- closing CTA ---------- */
.cta-band { background: var(--ink); color: #fff; padding: 74px 0 78px; }
.cta-inner { display: flex; align-items: center; justify-content: space-between; gap: 48px; }
.cta-band h2 { margin: 0 0 12px; max-width: 650px; font-size: 44px; line-height: 1.06; letter-spacing: -.035em; color: #fff; }
.cta-band p { margin: 0; max-width: 520px; font-size: 15px; line-height: 1.5; color: var(--on-ink-muted); }
.cta-actions { display: flex; flex-direction: column; align-items: stretch; gap: 10px; min-width: 224px; }
.cta-micro { margin: 2px 0 0; text-align: left; font-size: 11.5px; color: var(--on-ink-dim); }

/* ---------- footer ---------- */
.site-footer { padding: 36px 0 32px; color: var(--muted); font-size: 12px; }
.footer-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 36px; padding-bottom: 26px; border-bottom: 1px solid var(--line); }
.footer-brand img { display: block; width: 122px; height: auto; }
.footer-brand p { margin: 10px 0 0; font-size: 12px; color: var(--muted-2); }
.footer-links { display: flex; flex-wrap: wrap; gap: 2px 20px; justify-content: flex-end; }
.footer-links a { display: inline-flex; align-items: center; min-height: 44px; color: var(--muted); text-decoration: none; font-size: 12px; }
.footer-links a:hover { color: var(--ink); text-decoration: underline; }
.footer-legal { display: flex; justify-content: space-between; gap: 20px; flex-wrap: wrap; padding-top: 16px; font-size: 11px; color: var(--muted-2); }
.footer-legal a { color: var(--muted-2); }

/* ---------- docs / legal ---------- */
.doc-page { max-width: 820px; margin: 0 auto; padding: 32px 24px 64px; }
.doc-page h1 { font-size: 2.2rem; line-height: 1.1; letter-spacing: -.03em; margin: 0 0 18px; }
.doc-page h2 { font-size: 1.5rem; margin: 32px 0 12px; }
.doc-page h3 { font-size: 1.15rem; margin: 24px 0 8px; }
.doc-page p, .doc-page li { color: var(--muted); line-height: 1.6; }
.doc-page a { color: var(--ink); font-weight: 600; }
.doc-page code {
  background: #F1F5F9; border: 1px solid var(--line); border-radius: 6px;
  padding: 1px 5px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: .85em; overflow-wrap: anywhere;
}
.doc-page pre { background: var(--ink); color: #F8FAFC; border-radius: 10px; padding: 14px; overflow-x: auto; font-size: .85rem; line-height: 1.5; }
.doc-page pre code { background: transparent; border: 0; padding: 0; color: inherit; }
.doc-page table { border-collapse: collapse; width: 100%; margin: 16px 0; font-size: .9rem; }
.doc-page th, .doc-page td { border: 1px solid var(--line); padding: 8px 10px; text-align: left; vertical-align: top; }
.doc-page th { background: var(--subtle); }
.doc-page hr { border: 0; border-top: 1px solid var(--line); margin: 28px 0; }

/* ---------- consent ---------- */
.consent-banner {
  position: fixed; left: 0; right: 0; bottom: 0; z-index: 1000;
  display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px;
  padding: 10px 14px; background: #fff; border-top: 1px solid var(--line-2);
  box-shadow: 0 -2px 8px rgba(0, 0, 0, .08); font-size: .85rem;
}
.consent-banner[hidden] { display: none; }
.consent-banner p { margin: 0; flex: 1 1 260px; }
.consent-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.consent-banner .btn { background: #fff; border: 1px solid var(--line-2); color: var(--ink); font-weight: 600; min-height: 44px; }
.consent-banner .btn:hover { background: #F9FAFB; }
.consent-banner a { display: inline-flex; align-items: center; min-height: 44px; }

@media (max-width: 1000px) {
  .wrap { padding: 0 28px; }
  .why-grid, .proof-grid { grid-template-columns: 1fr; gap: 32px; }
  .why h2, .proof-copy h2 { font-size: 38px; }
  .pillar-grid { grid-template-columns: repeat(2, 1fr); }
  .pillar { min-height: 230px; }
  .steps { grid-template-columns: 1fr; gap: 28px; }
  .agent-card { grid-template-columns: 1fr; gap: 26px; }
  .cta-inner { flex-direction: column; align-items: flex-start; gap: 28px; }
  .cta-actions { flex-direction: row; flex-wrap: wrap; }
  .cta-micro { text-align: left; }
}
@media (max-width: 900px) {
  .primary-nav { display: none; }
  .nav-disclosure { display: block; }
  .frame-body { grid-template-columns: 1fr; }
  .frame-col + .frame-col { border-left: 0; border-top: 1px solid var(--line); }
  .frame-col { padding: 16px 18px 18px; }
  .crew-row { padding: 9px 0; }
}
@media (max-width: 640px) {
  .wrap { padding: 0 20px; }
  .public-pill { display: none; }
  .header-inner { min-height: 64px; gap: 12px; }
  .brand img { width: 126px; }
  .hero { padding-top: 26px; }
  .hero h1 { font-size: 38px; line-height: 1.06; }
  .lead { font-size: 17px; line-height: 1.5; }
  .actions { flex-direction: column; align-items: stretch; gap: 12px; }
  .btn { width: 100%; }
  .micro { font-size: 13px; }
  .caption { font-size: 11.5px; }
  .crew-row.crew-extra { display: none; }
  .proof-strip { margin-top: 40px; }
  .proof-inner { align-items: flex-start; gap: 16px; padding: 22px 0; }
  .proof-stats { gap: 18px; }
  .proof-stats-fallback { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .proof-stats-fallback .proof-stat:last-child { grid-column: 1 / -1; }
  .proof-stat strong { font-size: 23px; }
  .proof-links { gap: 10px 14px; }
  .why { padding: 64px 0 56px; }
  .why h2 { font-size: 36px; }
  .why-line { grid-template-columns: 28px 1fr; gap: 8px; padding: 16px 0; }
  .why-line p { font-size: 19px; }
  .section-head { flex-direction: column; align-items: flex-start; gap: 10px; margin-bottom: 24px; }
  .section-head h2 { font-size: 32px; }
  .pillars { padding-bottom: 64px; }
  .pillar-grid { grid-template-columns: 1fr; gap: 12px; }
  .pillar { min-height: 0; padding: 18px; }
  .how { padding: 60px 0 64px; }
  .steps h3 { font-size: 21px; }
  .public-crew { padding: 64px 0 0; }
  .proof-copy h2 { font-size: 32px; }
  .roster-desktop { display: none; }
  .roster-mobile { display: block; }
  .roster-row { grid-template-columns: 88px 22px 1fr; gap: 8px; padding: 10px 0; }
  .roster-names { font-size: 11.5px; }
  .agent-section { padding: 44px 0 68px; }
  .agent-card { padding: 22px 20px; border-radius: 14px; }
  .agent-card h2 { font-size: 26px; }
  .cta-band { padding: 56px 0 60px; }
  .cta-band h2 { font-size: 34px; }
  .cta-actions { flex-direction: column; align-items: stretch; width: 100%; }
  .site-footer { padding: 28px 0 26px; }
  .footer-top { flex-direction: column; gap: 20px; }
  .footer-links { justify-content: flex-start; gap: 2px 18px; }
  .doc-page { padding: 24px 20px 48px; }
  .doc-page h1 { font-size: 1.75rem; }
}
@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
  *, *::before, *::after { animation: none !important; transition: none !important; transform: none !important; }
}
`;
