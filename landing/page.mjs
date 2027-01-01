// Tenon landing page — structure, copy, and CSS for tenon.page.
// Copy v2 (2026-12-29): hero B (workforce), staff wording, #import how-to,
// engines band, proof roster, closing, footer, metadata/OG.
// Design follows Mira's 2026-12-29 v2 mocks (engines + import how-to).

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { esc, renderMarkdown } from './markdown.mjs';
import { CHANGELOG_PRODUCTS, CHANGELOG_PRODUCT_LABELS, normalizeProductFilter } from './changelog.mjs';

const ACTS_DIR = fileURLToPath(new URL('../assets/acts/', import.meta.url));

// Each act shows a captured screenshot. Until both the desktop and mobile files
// are on disk the act renders without the frame, so a not-yet-captured act
// never ships a broken <img>. The asset-existence test is the gate for landing.
function actShotHtml(act) {
  if (!fs.existsSync(`${ACTS_DIR}${act.slug}.png`) || !fs.existsSync(`${ACTS_DIR}${act.slug}-mobile.png`)) return '';
  return `<figure class="act-figure">
            <div class="act-shot">
              <picture>
                <source media="(max-width: 767px)" srcset="/assets/acts/${act.slug}-mobile.png">
                <img src="/assets/acts/${act.slug}.png" width="768" height="420" alt="${esc(act.alt)}" loading="lazy">
              </picture>
            </div>
            <figcaption>${esc(act.caption)}</figcaption>
          </figure>`;
}

export const SITE_TITLE = 'Tenon: your own workforce of agents';
export const SITE_DESCRIPTION = 'Every role you need, working around the clock. Tasks are the interface: work lives in tasks, and the few that need you arrive in one decision in one queue.';

const MCP_CONFIG = `{
  "mcpServers": {
    "tenon": {
      "type": "http",
      "url": "https://api.tenon.page/mcp",
      "headers": {
        "Authorization": "Bearer tnn_..."
      }
    }
  }
}`;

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
      <div class="company-frame" role="group" aria-label="Your staff: the public crew of ${agents} agents across ${teams} teams, three tasks, and one decision in the queue.">
        <div class="frame-top">
          <div class="frame-title">
            <svg viewBox="0 0 64 64" width="20" height="20" aria-hidden="true"><rect width="64" height="64" rx="14" fill="#0F172A"/><path d="M33 16 H55 V48 H33 V40 H41 V24 H33 Z" fill="#F5A524"/><path d="M9 16 H31 V24 H39 V40 H31 V48 H9 Z" fill="#F8FAFC"/></svg>
            Your staff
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
  const importAvailable = config.importAvailable !== false;
  const crewAvailable = config.publicCrewAvailable !== false;
  const heroNote = importAvailable
    ? 'Sign in to browse the crew; your agent imports it in three steps.'
    : 'Sign in to browse the crew.';
  const proofNote = importAvailable
    ? 'Sign in to browse the crew. Your agent imports it in three steps.'
    : 'Sign in to browse the crew.';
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
        <p class="proof-line"><strong>${importAvailable ? 'Importable in three steps.' : 'The public crew is live.'}</strong></p>
      </div>
      <div class="proof-stats${importAvailable ? '' : ' proof-stats-fallback'}" aria-label="${agents} agents, ${teams} teams, ${importAvailable ? '3 steps' : `${reportingLines} reporting lines`}">
        <div class="proof-stat"><strong>${agents}</strong><span>agents</span></div>
        <div class="proof-stat"><strong>${teams}</strong><span>teams</span></div>
        ${importAvailable
          ? '<div class="proof-stat"><strong>3</strong><span>steps</span></div>'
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

  const importSection = importAvailable && crewAvailable ? `
  <section class="import" id="import" aria-labelledby="import-title">
    <div class="wrap import-grid">
      <div class="import-copy">
        <span class="label">HOW IT WORKS</span>
        <h2 id="import-title">Import the public crew.</h2>
        <p class="section-sub">Three steps: add the MCP server, connect your agent, import the crew. No download. No pasted roster.</p>
      </div>
      <div class="import-steps">
        <div class="import-step">
          <span class="step-num">01</span>
          <div class="import-step-body">
            <h3>Add the MCP server.</h3>
            <p>Sign in at tasks.tenon.page, create a workspace, and mint a key. Add Tenon to your agent's MCP config.</p>
            <div class="code-block">
              <div class="code-head"><span class="code-name">mcp.json</span><button type="button" class="copy-btn" data-copy="import-code-mcp">Copy</button></div>
              <pre id="import-code-mcp"><code>${esc(MCP_CONFIG)}</code></pre>
            </div>
            <p class="code-hint">Replace tnn_... with your workspace key.</p>
            <a class="import-link" href="${esc(config.tasksUrl)}">Get a workspace key →</a>
          </div>
        </div>
        <div class="import-step">
          <span class="step-num">02</span>
          <div class="import-step-body">
            <h3>Connect your agent.</h3>
            <p>Give it the skill. It walks through sign-in, the key, and the first run.</p>
            <div class="code-block">
              <div class="code-head"><span class="code-name">skill</span><button type="button" class="copy-btn" data-copy="import-code-skill">Copy</button></div>
              <pre id="import-code-skill"><code>${esc(skillUrl)}</code></pre>
            </div>
            <a class="import-link" href="${esc(skillUrl)}">Read the skill →</a>
          </div>
        </div>
        <div class="import-step">
          <span class="step-num">03</span>
          <div class="import-step-body">
            <h3>Import the public crew.</h3>
            <p>Tell your agent:</p>
            <div class="code-block">
              <div class="code-head"><span class="code-name">prompt</span><button type="button" class="copy-btn" data-copy="import-code-prompt">Copy</button></div>
              <pre id="import-code-prompt"><code>Import the public crew into my workspace.</code></pre>
            </div>
            <p class="code-hint">It copies ${agents} agents, ${teams} teams, and ${reportingLines} reporting lines into your workspace.</p>
            <a class="import-link" href="${esc(agentDocsUrl)}">Agent docs →</a>
            <figure class="import-shot">
              <div class="act-shot">
                <img src="/assets/acts/act-5-crew.png" width="768" height="420" alt="Tenon Crew org graph for the imported public crew: 14 agents, 6 teams, 13 reporting lines." loading="lazy">
              </div>
              <figcaption>Imported crew, example workspace.</figcaption>
            </figure>
          </div>
        </div>
      </div>
    </div>
  </section>` : '';

  const enginesSection = `
  <section class="engines" aria-labelledby="engines-title">
    <div class="wrap">
      <span class="label">WORKS WITH YOUR AGENT ENGINE</span>
      <h2 id="engines-title">Bring your own engine.</h2>
      <p class="engines-sub">Tenon is not another agent harness. Add one MCP server and the engine you already use joins the crew.</p>
      <ul class="engines-row">
        <li class="engine">
          <span class="engine-slot"><img class="engine-mark engine-muse" src="/assets/engines/engine-muse.svg" alt=""></span>
          <span class="engine-name">Muse<span class="engine-desc">Meta's agent.</span></span>
        </li>
        <li class="engine">
          <span class="engine-slot"><img class="engine-mark engine-openclaw" src="/assets/engines/engine-openclaw.svg" alt=""></span>
          <span class="engine-name">OpenClaw<span class="engine-desc">The open-source agent runtime.</span></span>
        </li>
        <li class="engine">
          <span class="engine-slot"><img class="engine-mark engine-antigravity" src="/assets/engines/engine-antigravity.svg" alt=""></span>
          <span class="engine-name">Antigravity<span class="engine-desc">Google's agent-first IDE.</span></span>
        </li>
      </ul>
      <p class="engines-trademark">Muse, OpenClaw, and Antigravity are trademarks of their respective owners.</p>
    </div>
  </section>`;

  const proofRoster = crewAvailable ? `
  <section class="public-crew" id="proof" aria-labelledby="proof-title">
    <div class="wrap">
      <div class="proof-grid">
        <div class="proof-copy">
          <span class="label">PROOF</span>
          <h2 id="proof-title">This is the crew we run Tenon with.</h2>
          <p>${agents} agents, ${teams} teams, ${reportingLines} reporting lines. Import it as-is, or start your own.</p>
          <a class="text-link" href="${esc(config.importCrewUrl)}" data-cta="cta_import_crew">${importLabel} →</a>
          <p class="proof-note">${proofNote}</p>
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

  const acts = [
    {
      num: '01',
      label: 'SET THE GOAL',
      h3: 'It starts with a goal.',
      body: 'One outcome, an owner, and a date. The crew turns it into tasks.',
      caption: 'Goal detail, example workspace.',
      alt: 'Tenon goal detail for Get 2,000 customers by end of year: target 2026-12-31, owner Jessica, active; 18 tasks across six teams; 0 of 18 done.',
      slug: 'act-1-goal',
    },
    {
      num: '02',
      label: 'THE WORK',
      h3: 'The work log fills up.',
      body: 'Every task has an owner, a state, and a next step. Finished work stays on the record.',
      caption: 'Work log, example workspace.',
      alt: 'Tenon work log for 16 Dec 2026: completed tasks grouped by day, each with its goal and owner.',
      slug: 'act-2-work',
    },
    {
      num: '03',
      label: 'YOUR DECISION',
      h3: 'One decision waits on you.',
      body: 'Only what needs a human reaches the queue. Pick an option and the work resumes.',
      caption: 'Decision queue, example workspace.',
      alt: 'Tenon decision card for Approve the launch channel mix with three options: Reddit and warm intros (Recommended), Show HN first, Product Hunt first; due 31 Dec 2026.',
      slug: 'act-3-decision',
    },
    {
      num: '04',
      label: 'THE RESULT',
      h3: 'The goal closes at 2,000.',
      body: 'The same goal page shows the outcome against the target. No report to assemble.',
      caption: 'Example workspace. 2,000 customers is example data, not a real count.',
      alt: 'Tenon goal detail, done: Result 2,000 customers, target 2,000, reached 18 Dec 2026.',
      slug: 'act-4-result',
    },
  ];
  const whyBand = `
  <section class="why-band" id="why" aria-labelledby="why-title">
    <div class="wrap">
      <div class="why-head">
        <span class="label">WHY IT WORKS</span>
        <h2 id="why-title">From a goal to a result.</h2>
        <p class="why-sub">One goal. Four real screens. Start to finish.</p>
        <p class="why-note">Real Tenon UI. Example workspace and data.</p>
      </div>
      <ol class="acts" role="list">
        ${acts.map((act) => `<li class="act">
          <span class="act-num" aria-hidden="true">${act.num}</span>
          <div class="act-copy">
            <span class="act-label">${esc(act.label)}</span>
            <h3>${esc(act.h3)}</h3>
            <p>${esc(act.body)}</p>
          </div>
          ${actShotHtml(act)}
        </li>`).join('\n        ')}
      </ol>
    </div>
  </section>`;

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
<meta property="og:image:alt" content="Tenon: your own workforce of agents. A staff of agents and one decision in one queue.">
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
      <h1 id="hero-title">Your own workforce of agents.</h1>
      <p class="lead">Every role you need, working around the clock. <strong>Tasks are the interface:</strong> work lives in tasks, and the few that need you arrive in one decision in one queue.</p>
      <div class="actions">
        <a class="btn btn-primary" href="${esc(config.signupUrl)}" data-cta="cta_start_free">Start free</a>
        <a class="btn btn-secondary" href="${esc(secondaryCta.href)}"${secondaryCta.cta}>${secondaryCta.label}</a>
      </div>
      <p class="micro">Free to start. Sign in with Google.${crewAvailable ? `<br>${heroNote}` : ''}</p>
    </div>
  </section>
${whyBand}
${proofStrip}
${enginesSection}
${importSection}
${proofRoster}
  <section class="next-step" aria-labelledby="next-title">
    <div class="wrap">
      <div class="next-head">
        <span class="label">NEXT STEP</span>
        <h2 id="next-title">Two ways to put this crew to work.</h2>
        <p class="sub">Hire the crew behind Tenon, or run it on your own hardware.</p>
      </div>
      <ul class="next-cards" role="list">
        <li class="next-card">
          <h3>Hire the crew</h3>
          <p>We run this exact crew for you. You bring the work; we bring the chief of staff, the specialists, and the queue.</p>
          <a class="btn btn-primary" href="${esc(config.hireUrl)}" data-cta="cta_hire">Hire the crew<span class="arr" aria-hidden="true">→</span></a>
        </li>
        <li class="next-card">
          <h3>Deploy it locally</h3>
          <p>Run the crew on your own hardware, with your models and your data. Local model or bring your own.</p>
          <a class="btn btn-secondary" href="${esc(config.boxwithUrl)}" data-cta="cta_local">Deploy locally<span class="arr" aria-hidden="true">→</span></a>
        </li>
      </ul>
      <p class="next-alt"><a class="text-link" href="${esc(config.signupUrl)}" data-cta="cta_start_free_alt">Or start free<span class="arr" aria-hidden="true">→</span></a></p>
    </div>
  </section>
</main>
${renderFooter(config)}
${analytics.bannerHtml || ''}
<script src="/assets/consent.js" defer></script>
<script src="/assets/landing.js" defer></script>
</body>
</html>`;
}

function renderHeader(config, { base = '' } = {}) {
  const agentDocsUrl = `${config.siteUrl}/agents.md`;
  return `<header class="site-header">
  <div class="wrap header-inner">
    <a class="brand" href="${esc(base)}/" aria-label="Tenon home"><img src="/logo.svg" alt="" width="240" height="64"></a>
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

function renderFooter(config, { base = '' } = {}) {
  const agentDocsUrl = `${config.siteUrl}/agents.md`;
  return `<footer class="site-footer">
  <div class="wrap">
    <div class="footer-top">
      <div class="footer-brand">
        <img src="/logo.svg" alt="Tenon" width="240" height="64">
        <p>Your own workforce of agents.</p>
      </div>
      <nav class="footer-links" aria-label="Footer">
        <a href="${esc(base)}/">Tenon</a>
        <a href="${esc(config.crewUrl)}">Crew</a>
        <a href="${esc(config.tasksUrl)}">Tasks</a>
        <a href="${esc(config.contextUrl)}">Context</a>
        <a href="${esc(config.contextUrl)}">Context4</a>
        <a href="${esc(agentDocsUrl)}">Agent docs</a>
        <a href="${esc(base)}/changelog">Changelog</a>
        <a href="${esc(config.repoUrl)}">GitHub</a>
        <a href="${esc(base)}/privacy">Privacy</a>
        <a href="${esc(base)}/terms">Terms</a>
        <a href="${esc(base)}/support">Support</a>
      </nav>
    </div>
    <div class="footer-legal">
      <span>© 2026 Tenon. Built by Tenon Crew.</span>
      <span>Enterprise: <a href="mailto:${esc(config.enterpriseEmail)}">${esc(config.enterpriseEmail)}</a></span>
      <span class="footer-trademark">Muse, OpenClaw, and Antigravity are trademarks of their respective owners.</span>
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
<script src="/assets/consent.js" defer></script>
<script src="/assets/landing.js" defer></script>
</body>
</html>`;
}

// --- hire.tenon.page ---------------------------------------------------------
// One static page, one form (spec tsk_41bc0deddcd6 §2, Mira's design note
// 2027-01-01). Same header/footer as tenon.page; links point back to tenon.page.
export const HIRE_ROLES = [
  'Chief of Staff', 'Planner', 'Researcher', 'Writer', 'Designer',
  'Developer', 'QA', 'Finance/Legal', 'Other', 'Not sure yet',
];
export const HIRE_TIMELINES = ['This week', '2-4 weeks', 'This quarter', 'Exploring'];
export const HIRE_BUDGETS = ['Under $5k/mo', '$5k-$10k/mo', '$10k-$25k/mo', '$25k+/mo', 'Not sure yet'];

export function renderHirePage(config, analytics = {}) {
  const canonical = 'https://hire.tenon.page/';
  const rolesHtml = HIRE_ROLES.map((role) => (
    `<label class="check"><input type="checkbox" name="roles" value="${esc(role)}"><span>${esc(role)}</span></label>`
  )).join('\n            ');
  const timelineOptions = HIRE_TIMELINES.map((t) => `<option>${esc(t)}</option>`).join('\n              ');
  const budgetOptions = HIRE_BUDGETS.map((b) => `<option>${esc(b)}</option>`).join('\n              ');
  const body = `<main id="main">
  <section class="hero" aria-labelledby="hero-title">
    <div class="wrap">
      <h1 id="hero-title">Hire the crew behind Tenon.</h1>
      <p class="lead">We run this exact crew for you: a chief of staff, the specialists your work needs, and one queue for the decisions that need you.</p>
      <div class="actions">
        <a class="btn btn-primary" href="#request">Tell us what to hand off</a>
        <a class="btn btn-secondary" href="${esc(config.crewUrl)}">See the crew</a>
      </div>
    </div>
  </section>

  <section class="gains" aria-labelledby="gains-title">
    <div class="wrap">
      <h2 class="eyebrow" id="gains-title">What you get</h2>
      <div class="gain-grid">
        <div class="gain"><p>A named chief of staff and the specialists your work needs, configured to your tools.</p></div>
        <div class="gain"><p>One queue for decisions; you answer, the crew resumes.</p></div>
        <div class="gain"><p>A workspace you keep: every task has an owner, a state, and evidence.</p></div>
        <div class="gain"><p>Optional local deployment through BoxWith.</p></div>
      </div>
    </div>
  </section>

  <section class="how" aria-labelledby="how-title">
    <div class="wrap">
      <h2 class="eyebrow" id="how-title">How it works</h2>
      <ol class="steps">
        <li class="step">
          <span class="num">01</span>
          <h3>20-minute scoping call.</h3>
          <p>We map one workflow and the roles it needs.</p>
        </li>
        <li class="step">
          <span class="num">02</span>
          <h3>We configure the crew.</h3>
          <p>Your workspace, first workflow, and decision queue.</p>
        </li>
        <li class="step">
          <span class="num">03</span>
          <h3>You approve the plan.</h3>
          <p>The crew runs; you answer only what needs you.</p>
        </li>
      </ol>
    </div>
  </section>

  <section class="request" id="request" aria-labelledby="request-title">
    <div class="wrap request-grid">
      <div class="request-copy">
        <span class="eyebrow">Request</span>
        <h2 id="request-title">Tell us what to hand off.</h2>
        <p class="sub">One workflow is enough to start.</p>
        <div class="next">
          <h3>What happens next</h3>
          <ol>
            <li><span>We read your request.</span></li>
            <li><span>If it's a fit, Jess sends a calendar link within one business day.</span></li>
            <li><span>A 20-minute call. We map one workflow and the roles it needs.</span></li>
          </ol>
          <p class="mail">Or email <a href="mailto:viacheslav@kovalevskyi.com">viacheslav@kovalevskyi.com</a>.</p>
        </div>
      </div>

      <form class="formcard" id="hire-form" action="/api/contact" method="post" novalidate data-hire-form>
        <h3>Your request</h3>
        <div class="form-error" id="form-error" role="alert" hidden>Could not send. Email <a href="mailto:viacheslav@kovalevskyi.com">viacheslav@kovalevskyi.com</a>.</div>

        <div class="row">
          <div class="field">
            <label for="name">Name<span class="req">required</span></label>
            <input class="input" id="name" name="name" type="text" autocomplete="name" maxlength="100" aria-describedby="name-error">
            <p class="err" id="name-error" hidden></p>
          </div>
          <div class="field">
            <label for="email">Work email<span class="req">required</span></label>
            <input class="input" id="email" name="email" type="email" autocomplete="email" aria-describedby="email-error">
            <p class="err" id="email-error" hidden></p>
          </div>
        </div>

        <div class="row">
          <div class="field">
            <label for="company">Company<span class="req">required</span></label>
            <input class="input" id="company" name="company" type="text" autocomplete="organization" maxlength="100" aria-describedby="company-error">
            <p class="err" id="company-error" hidden></p>
          </div>
          <div class="field">
            <label for="role">Role</label>
            <input class="input" id="role" name="role" type="text" autocomplete="organization-title" maxlength="100" aria-describedby="role-hint">
            <p class="hint" id="role-hint">Title or function.</p>
          </div>
        </div>

        <div class="field">
          <label for="work">What do you want the crew to do?<span class="req">required</span></label>
          <textarea class="textarea" id="work" name="work" rows="5" maxlength="2000" placeholder="e.g. A weekly competitor brief for the sales team" aria-describedby="work-hint work-error"></textarea>
          <p class="hint" id="work-hint">One workflow or outcome is enough.</p>
          <p class="err" id="work-error" hidden></p>
        </div>

        <fieldset aria-describedby="roles-error">
          <legend>Which roles do you need?<span class="req">required</span></legend>
          <div class="checks">
            ${rolesHtml}
          </div>
          <p class="err" id="roles-error" hidden></p>
        </fieldset>

        <div class="row">
          <div class="field">
            <label for="timeline">Timeline<span class="req">required</span></label>
            <select class="select" id="timeline" name="timeline" aria-describedby="timeline-error">
              <option value="">Choose one</option>
              ${timelineOptions}
            </select>
            <p class="err" id="timeline-error" hidden></p>
          </div>
          <div class="field">
            <label for="budget">Budget range<span class="req">required</span></label>
            <select class="select" id="budget" name="budget" aria-describedby="budget-error">
              <option value="">Choose one</option>
              ${budgetOptions}
            </select>
            <p class="err" id="budget-error" hidden></p>
          </div>
        </div>

        <div class="field">
          <label for="notes">Anything else?</label>
          <textarea class="textarea" id="notes" name="notes" rows="4" maxlength="1000"></textarea>
        </div>

        <label class="consent" for="consent">
          <input id="consent" name="consent" type="checkbox" aria-describedby="consent-error">
          <span>I agree to be contacted about this request.</span>
        </label>
        <p class="err" id="consent-error" hidden style="margin:-12px 0 18px"></p>

        <div class="hp" aria-hidden="true">
          <label for="website">Website</label>
          <input id="website" name="website" type="text" tabindex="-1" autocomplete="off">
        </div>

        <div class="form-actions">
          <button type="submit" class="btn btn-primary" id="submit-btn">Send request</button>
          <p class="note">If it's a fit, Jess sends a calendar link within one business day.</p>
        </div>
      </form>

      <div class="confirm" id="confirm" role="status" hidden tabindex="-1">
        <span class="mark" aria-hidden="true"></span>
        <h3 id="confirm-title">Thanks.</h3>
        <p>We read every request. If it's a fit, Jess sends a calendar link within one business day.</p>
      </div>
    </div>
  </section>
</main>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${FAVICON_LINKS}
<title>Hire the crew behind Tenon</title>
<meta name="description" content="We run this exact crew for you: a chief of staff, the specialists your work needs, and one queue for the decisions that need you.">
<link rel="canonical" href="${esc(canonical)}">
<meta property="og:title" content="Hire the crew behind Tenon">
<meta property="og:description" content="We run this exact crew for you: a chief of staff, the specialists your work needs, and one queue for the decisions that need you.">
<meta property="og:url" content="${esc(canonical)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Tenon">
<meta name="robots" content="index,follow">
<style>${HIRE_CSS}${HIRE_BANNER_CSS}</style>
${analytics.headHtml || ''}
</head>
<body class="hire-body">
${analytics.bodyHtml || ''}
<a class="skip-link" href="#main">Skip to content</a>
${renderHeader(config, { base: config.siteUrl })}
${body}
${renderFooter(config, { base: config.siteUrl })}
${analytics.bannerHtml || ''}
<script src="/assets/consent.js" defer></script>
<script src="/assets/hire.js" defer></script>
</body>
</html>`;
}

// Consent banner rules from the landing CSS, so the analytics banner on the hire
// page keeps the same look (HIRE_CSS is Mira's standalone page stylesheet).
export const HIRE_BANNER_CSS = `
.consent-banner { position: fixed; left: 0; right: 0; bottom: 0; z-index: 100; display: flex; flex-wrap: wrap; align-items: center; gap: 10px 14px; padding: 12px 16px; background: #fff; border-top: 1px solid var(--line); font-size: 13px; color: var(--body); }
.consent-banner[hidden] { display: none; }
.consent-banner p { margin: 0; }
.consent-banner a { color: var(--ink); }
.consent-banner .btn { background: #fff; border: 1px solid var(--line-2); color: var(--ink); font-weight: 600; min-height: 44px; }
`;

export const HIRE_CSS = `
:root{
  --ink:#0F172A; --body:#374151; --muted:#4B5563; --muted-2:#6B7280;
  --line:#E5E7EB; --line-2:#D1D5DB; --paper:#F4F5F7; --surface:#FFFFFF;
  --amber:#F5A524; --amber-hover:#E0961A; --amber-active:#C98512; --amber-tint:#FEF3C7;
  --error:#B91C1C; --error-bg:#FEE2E2; --error-ink:#991B1B;
  --max:1120px;
}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;scroll-behavior:smooth}
@media (prefers-reduced-motion:reduce){html{scroll-behavior:auto}}
body{margin:0;background:var(--paper);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;font-size:16px;line-height:1.5;-webkit-font-smoothing:antialiased}
h1,h2,h3,p{margin-top:0}
a{color:inherit}
img,svg{max-width:100%}
button,summary{font:inherit}
::selection{background:var(--amber);color:var(--ink)}
:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.skip-link{position:absolute;left:12px;top:-60px;z-index:100;background:var(--ink);color:#fff;padding:10px 14px;border-radius:8px;text-decoration:none;font-weight:700}
.skip-link:focus{top:12px}
.hp{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}

.wrap{max-width:var(--max);margin:0 auto;padding:0 40px}
.eyebrow{display:block;margin:0;font-size:11px;line-height:1.2;font-weight:700;letter-spacing:.11em;text-transform:uppercase;color:var(--muted-2)}

/* header — same as tenon.page */
.site-header{background:var(--paper)}
.header-inner{display:flex;align-items:center;gap:28px;min-height:72px}
.brand{display:inline-flex;align-items:center;min-height:44px;flex:none}
.brand img{display:block;width:142px;height:auto}
.primary-nav{display:flex;align-items:center;gap:2px;margin-left:6px}
.primary-nav a{display:inline-flex;align-items:center;min-height:44px;padding:10px 12px;border-radius:8px;text-decoration:none;font-size:14px;font-weight:600;color:var(--muted)}
.primary-nav a:hover{color:var(--ink);background:#E9EBEF}
.signin{margin-left:auto;display:inline-flex;align-items:center;min-height:44px;padding:12px 2px;font-size:14px;font-weight:700;text-decoration:none;color:var(--ink)}
.signin:hover{text-decoration:underline;text-underline-offset:3px}
.nav-disclosure{display:none;position:relative}
.nav-disclosure summary{list-style:none;min-height:44px;min-width:44px;padding:8px 10px;display:inline-flex;align-items:center;justify-content:center;border:1px solid var(--line-2);border-radius:10px;background:#fff;font-size:14px;font-weight:700;cursor:pointer}
.nav-disclosure summary::-webkit-details-marker{display:none}
.disclosure-nav{position:absolute;right:0;top:calc(100% + 6px);z-index:20;min-width:200px;padding:6px;display:flex;flex-direction:column;background:#fff;border:1px solid var(--line);border-radius:12px;box-shadow:0 12px 30px rgba(15,23,42,.16)}
.disclosure-nav a{display:flex;align-items:center;min-height:44px;padding:8px 12px;border-radius:8px;text-decoration:none;font-weight:600;font-size:14px;color:var(--ink)}
.disclosure-nav a:hover{background:#F8FAFC}

/* buttons */
.btn{display:inline-flex;align-items:center;justify-content:center;min-height:50px;padding:14px 24px;border:1px solid transparent;border-radius:10px;font-size:15px;font-weight:700;line-height:1.2;text-decoration:none;cursor:pointer;transition:background-color .12s ease,border-color .12s ease,color .12s ease}
.btn-primary{background:var(--amber);color:var(--ink)}
.btn-primary:hover{background:var(--amber-hover)}
.btn-primary:active{background:var(--amber-active)}
.btn-secondary{background:var(--surface);color:var(--ink);border-color:var(--line-2)}
.btn-secondary:hover{background:#FAFBFC;border-color:#9CA3AF}
.btn[disabled]{opacity:.65;cursor:progress}
.arr{margin-left:6px}

/* hero */
.hero{padding:42px 0 72px}
.hero h1{margin:0 0 22px;max-width:900px;font-size:clamp(38px,4.6vw,64px);line-height:1.02;font-weight:800;letter-spacing:-.045em}
.lead{margin:0 0 30px;max-width:720px;font-size:19px;line-height:1.5;color:var(--body)}
.actions{display:flex;align-items:center;gap:12px;flex-wrap:wrap}

/* what you get */
.gains{padding:0 0 80px}
.gains .eyebrow{margin-bottom:20px}
.gain-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:32px 40px}
.gain{padding-top:16px;border-top:3px solid var(--amber)}
.gain p{margin:0;font-size:17px;line-height:1.5;color:var(--ink)}

/* how it works */
.how{padding:72px 0 88px;border-top:1px solid var(--line)}
.how .eyebrow{margin-bottom:24px}
.steps{display:grid;grid-template-columns:repeat(3,1fr);gap:32px;margin:0;padding:0;list-style:none}
.step{border-top:1px solid var(--ink);padding-top:20px}
.step .num{display:block;margin-bottom:8px;font-size:11px;font-weight:800;letter-spacing:.06em;color:var(--muted-2)}
.step h3{margin:0 0 6px;font-size:22px;line-height:1.2;letter-spacing:-.02em;font-weight:800}
.step p{margin:0;font-size:15px;line-height:1.55;color:var(--body)}

/* request */
.request{padding:88px 0 96px;border-top:1px solid var(--line)}
.request-grid{display:grid;grid-template-columns:340px minmax(0,1fr);gap:64px;align-items:start}
.request-copy .eyebrow{margin-bottom:14px}
.request-copy h2{margin:0 0 12px;font-size:40px;line-height:1.06;letter-spacing:-.03em;font-weight:800}
.request-copy .sub{margin:0 0 28px;max-width:340px;font-size:16px;line-height:1.5;color:var(--muted)}
.next{border-top:1px solid var(--line);padding-top:18px}
.next h3{margin:0 0 12px;font-size:11px;line-height:1.2;font-weight:700;letter-spacing:.11em;text-transform:uppercase;color:var(--muted-2)}
.next ol{margin:0;padding:0;list-style:none;counter-reset:n}
.next li{display:grid;grid-template-columns:22px 1fr;gap:8px;margin-bottom:10px;font-size:14px;line-height:1.5;color:var(--body)}
.next li::before{counter-increment:n;content:counter(n);font-weight:800;color:var(--muted-2);font-size:12px;padding-top:2px}
.next .mail{margin:14px 0 0;font-size:14px;color:var(--body)}
.next .mail a{color:var(--ink);font-weight:600}

.formcard{padding:28px;background:var(--surface);border:1px solid var(--line);border-radius:12px}
.formcard h3{margin:0 0 18px;font-size:13px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:var(--muted-2)}
.row{display:grid;grid-template-columns:1fr 1fr;gap:18px 20px}
.field{display:flex;flex-direction:column;gap:6px;margin-bottom:18px;min-width:0}
.field > label,.legend{font-size:13px;font-weight:700;color:var(--ink)}
.req{font-weight:400;color:var(--muted-2);margin-left:6px;font-size:12px;letter-spacing:0}
.field .hint{margin:0;font-size:13px;color:var(--muted-2);line-height:1.4}
.input,.select,.textarea{width:100%;min-height:44px;padding:10px 12px;border:1px solid var(--line-2);border-radius:8px;background:#fff;font:16px/1.4 inherit;color:var(--ink)}
.textarea{min-height:112px;resize:vertical}
.input:focus,.select:focus,.textarea:focus{outline:2px solid var(--ink);outline-offset:1px;border-color:var(--ink)}
.input[aria-invalid="true"],.select[aria-invalid="true"],.textarea[aria-invalid="true"]{border-color:var(--error);background:#FFFBFB}
.err{margin:0;font-size:13px;font-weight:600;color:var(--error-ink)}
fieldset{border:0;margin:0 0 18px;padding:0;min-width:0}
fieldset legend{padding:0;margin-bottom:8px}
.checks{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:2px 16px}
.check{display:flex;align-items:center;gap:10px;min-height:44px;font-size:15px;color:var(--ink);cursor:pointer}
.check input{width:20px;height:20px;flex:none;accent-color:var(--ink)}
.consent{display:flex;align-items:flex-start;gap:10px;min-height:44px;font-size:15px;line-height:1.4;color:var(--ink);cursor:pointer;margin-bottom:18px}
.consent input{width:20px;height:20px;flex:none;margin-top:2px;accent-color:var(--ink)}
.form-actions{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
.form-actions .note{margin:0;font-size:13px;color:var(--muted-2)}
.form-error{margin:0 0 18px;padding:12px 14px;border:1px solid #FECACA;border-radius:10px;background:var(--error-bg);color:var(--error-ink);font-size:14px;font-weight:600}
.form-error a{color:var(--error-ink)}
.form-error[hidden]{display:none}

/* confirmation */
.confirm{padding:28px;background:var(--surface);border:1px solid var(--line);border-radius:12px}
.confirm[hidden]{display:none}
.confirm .mark{display:block;width:28px;height:3px;background:var(--amber);margin-bottom:16px}
.confirm h3{margin:0 0 10px;font-size:28px;line-height:1.1;letter-spacing:-.02em;font-weight:800;color:var(--ink);text-transform:none}
.confirm p{margin:0;max-width:44ch;font-size:16px;line-height:1.55;color:var(--body)}

/* footer — same as tenon.page */
.site-footer{border-top:1px solid var(--line);padding:36px 0 32px;color:var(--muted);font-size:12px}
.footer-top{display:flex;justify-content:space-between;align-items:flex-start;gap:36px;padding-bottom:26px;border-bottom:1px solid var(--line)}
.footer-brand img{display:block;width:122px;height:auto}
.footer-brand p{margin:10px 0 0;font-size:12px;color:var(--muted-2)}
.footer-links{display:flex;flex-wrap:wrap;gap:2px 20px;justify-content:flex-end}
.footer-links a{display:inline-flex;align-items:center;min-height:44px;color:var(--muted);text-decoration:none;font-size:12px}
.footer-links a:hover{color:var(--ink);text-decoration:underline}
.footer-legal{display:flex;justify-content:space-between;gap:20px;flex-wrap:wrap;padding-top:16px;font-size:11px;color:var(--muted)}
.footer-legal a{color:var(--muted);display:inline-block;padding:14px 0;margin:-14px 0}
.footer-trademark{flex-basis:100%}

@media (max-width:1000px){
  .wrap{padding:0 28px}
  .request-grid{grid-template-columns:1fr;gap:32px}
  .gain-grid{gap:24px 28px}
  .steps{gap:24px}
}
@media (max-width:900px){
  .primary-nav{display:none}
  .nav-disclosure{display:block}
}
@media (max-width:640px){
  .wrap{padding:0 24px}
  .header-inner{min-height:64px;gap:12px}
  .brand img{width:126px}
  .hero{padding:26px 0 56px}
  .hero h1{font-size:38px;line-height:1.06}
  .lead{font-size:17px}
  .actions{flex-direction:column;align-items:stretch;gap:12px}
  .btn{width:100%}
  .gains{padding:0 0 56px}
  .gain-grid{grid-template-columns:1fr;gap:20px}
  .gain p{font-size:16px}
  .how{padding:56px 0 64px}
  .steps{grid-template-columns:1fr;gap:24px}
  .request{padding:56px 0 64px}
  .request-copy h2{font-size:32px;line-height:1.1}
  .formcard,.confirm{padding:20px}
  .row{grid-template-columns:1fr;gap:0}
  .checks{grid-template-columns:repeat(2,minmax(0,1fr))}
  .form-actions{flex-direction:column;align-items:stretch}
  .site-footer{padding:28px 0 26px}
  .footer-top{flex-direction:column;gap:20px}
  .footer-links{justify-content:flex-start;gap:2px 18px}
}
@media (prefers-reduced-motion:reduce){*{transition:none !important}}
`;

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
.proof-strip :focus-visible, .next-step :focus-visible { outline-color: var(--amber); }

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

/* ---------- import how-to ---------- */
.import { background: var(--surface); border-top: 1px solid var(--line); border-bottom: 1px solid var(--line); padding: 72px 0 88px; }
.import-grid { display: grid; grid-template-columns: 360px 1fr; gap: 64px; align-items: start; }
.import-copy .label { margin-bottom: 14px; }
.import-copy h2 { margin: 0 0 12px; font-size: 40px; line-height: 1.06; letter-spacing: -.03em; }
.import-copy .section-sub { margin: 0; max-width: 340px; font-size: 16px; line-height: 1.5; color: var(--muted); }
.import-steps { display: flex; flex-direction: column; min-width: 0; }
.import-step { border-top: 1px solid var(--ink); padding: 20px 0 26px; display: grid; grid-template-columns: 44px minmax(0, 1fr); gap: 12px; }
.import-step-body { min-width: 0; }
.import-step:last-child { border-bottom: 1px solid var(--line); }
.import-step .step-num { padding-top: 5px; font-size: 12px; font-weight: 800; letter-spacing: .06em; color: var(--muted-2); text-transform: uppercase; }
.import-step h3 { margin: 0 0 6px; font-size: 22px; line-height: 1.2; letter-spacing: -.02em; }
.import-step p { margin: 0 0 14px; max-width: 640px; font-size: 15px; line-height: 1.5; color: var(--muted); }
.code-block { width: 100%; max-width: 640px; border: 1px solid var(--line-2); border-radius: 10px; background: var(--surface); overflow: hidden; }
.code-head { display: flex; justify-content: space-between; align-items: center; padding: 0 4px 0 14px; height: 44px; border-bottom: 1px solid var(--line); }
.code-name { font: 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: var(--muted-2); }
.copy-btn { appearance: none; border: 0; background: transparent; font: inherit; font-size: 12px; font-weight: 700; color: var(--ink); padding: 0 10px; height: 44px; min-width: 44px; cursor: pointer; }
.copy-btn:hover { text-decoration: underline; text-underline-offset: 3px; }
.code-block pre { margin: 0; padding: 12px 16px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; line-height: 1.6; overflow-x: auto; color: var(--ink); white-space: pre; }
.code-block code { font: inherit; }
.code-hint { margin: 8px 0 0; font-size: 13px; color: var(--muted-2); }
.import-link { display: inline-flex; align-items: center; min-height: 44px; font-size: 15px; font-weight: 700; color: var(--ink); text-decoration: underline; text-underline-offset: 3px; text-decoration-thickness: 1.5px; }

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

/* ---------- engines band ---------- */
.engines { background: var(--paper); border-top: 1px solid var(--line-2); padding: 64px 0 72px; }
.engines .label { margin: 0 0 14px; font-size: 11px; font-weight: 800; letter-spacing: .1em; color: var(--muted-2); }
.engines h2 { margin: 0 0 12px; font-size: 40px; line-height: 1.06; letter-spacing: -.03em; font-weight: 800; }
.engines-sub { margin: 0 0 40px; font-size: 16px; line-height: 1.5; color: var(--muted); }
.engines-row { display: grid; grid-template-columns: repeat(3, 1fr); gap: 40px; align-items: start; list-style: none; margin: 0; padding: 0; }
.engine { display: flex; flex-direction: column; align-items: flex-start; gap: 10px; min-width: 0; }
.engine-slot { height: 44px; display: flex; align-items: center; }
.engine-mark { display: block; width: auto; }
.engine-muse { height: 42px; }
.engine-openclaw { height: 36px; }
.engine-antigravity { height: 36px; }
.engine-name { font-size: 15px; font-weight: 700; line-height: 1.2; }
.engine-desc { display: block; margin-top: 3px; font-size: 13px; font-weight: 400; color: var(--muted-2); }
.engines-trademark { margin: 28px 0 0; font-size: 12px; color: var(--muted-2); }

/* ---------- next step (replaces .cta-band) ---------- */
.next-step { padding: 88px 0 96px; border-top: 1px solid var(--line); }
.next-head { margin-bottom: 32px; }
.next-head .label { margin-bottom: 12px; }
.next-head h2 { margin: 0 0 12px; font-size: 40px; line-height: 1.06; letter-spacing: -.03em; }
.next-head .sub { margin: 0; max-width: 620px; font-size: 16px; line-height: 1.5; color: var(--muted); }
.next-cards { display: grid; grid-template-columns: repeat(2, 1fr); gap: 24px; margin: 0; padding: 0; list-style: none; }
.next-card { display: flex; flex-direction: column; padding: 24px; background: var(--surface); border: 1px solid var(--line); border-radius: 12px; }
.next-card h3 { margin: 0 0 8px; font-size: 26px; line-height: 1.1; letter-spacing: -.02em; font-weight: 800; }
.next-card p { margin: 0 0 20px; max-width: 46ch; font-size: 15px; line-height: 1.55; color: var(--body); }
.next-card .btn { margin-top: auto; align-self: flex-start; }
.next-alt { margin: 20px 0 0; }
.arr { margin-left: 6px; }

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
.footer-trademark { flex-basis: 100%; }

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
  .import-grid { grid-template-columns: 1fr; gap: 32px; }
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
  .next-step { padding: 56px 0 64px; }
  .next-head { margin-bottom: 24px; }
  .next-head h2 { font-size: 32px; line-height: 1.1; }
  .next-cards { grid-template-columns: 1fr; gap: 16px; }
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
  .import { padding: 48px 0 64px; }
  .import-grid { grid-template-columns: 1fr; gap: 28px; }
  .import-copy h2 { font-size: 30px; }
  .import-step { grid-template-columns: 1fr; gap: 0; }
  .import-step .step-num { padding: 0 0 4px; }
  .import-step h3 { font-size: 21px; }
  .import-step p { font-size: 14.5px; }
  .code-block pre { font-size: 11.5px; }
  .public-crew { padding: 64px 0 0; }
  .proof-copy h2 { font-size: 32px; }
  .roster-desktop { display: none; }
  .roster-mobile { display: block; }
  .roster-row { grid-template-columns: 88px 22px 1fr; gap: 8px; padding: 10px 0; }
  .roster-names { font-size: 11.5px; }
  .engines { padding: 48px 0 56px; }
  .engines h2 { font-size: 30px; }
  .engines-sub { font-size: 15px; margin-bottom: 28px; }
  .engines-row { gap: 16px; }
  .engine-slot { height: 38px; }
  .engine-muse { height: 37px; }
  .engine-openclaw, .engine-antigravity { height: 32px; }
  .engine-name { font-size: 13px; }
  .engine-desc { display: none; }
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

/* ---------- landing v3: why band + four acts ---------- */
.why-band { background: var(--paper); border-top: 1px solid var(--line); padding: 88px 0 96px; }
.why-head { margin-bottom: 64px; max-width: 720px; }
.why-head .label { margin-bottom: 12px; }
.why-head h2 { margin: 0 0 12px; font-size: 40px; line-height: 1.06; letter-spacing: -.03em; font-weight: 800; }
.why-sub { margin: 0; max-width: 620px; font-size: 16px; line-height: 1.5; color: var(--muted); }
.why-note { margin: 10px 0 0; font-size: 13px; color: var(--muted-2); }
.acts { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 72px; position: relative; }
.acts::before { content: ""; position: absolute; left: 11px; top: 6px; bottom: 6px; width: 1px; background: var(--line-2); }
.act { display: grid; grid-template-columns: 24px 276px 768px; column-gap: 26px; align-items: start; position: relative; }
.act-num { padding-top: 6px; font-size: 11px; font-weight: 800; color: var(--muted-2); background: var(--paper); position: relative; z-index: 1; }
.act-copy .act-label { display: block; font-size: 11px; font-weight: 800; letter-spacing: .1em; color: var(--ink); margin-bottom: 12px; }
.act-copy h3 { margin: 0 0 12px; font-size: 26px; line-height: 1.12; letter-spacing: -.02em; font-weight: 800; }
.act-copy p { margin: 0; font-size: 15px; line-height: 1.55; color: var(--body); }
.act-figure { margin: 0; }
.act-shot { width: 768px; height: 420px; border: 1px solid var(--line-2); border-radius: 8px; overflow: hidden; background: var(--surface); box-shadow: 0 1px 2px rgba(15,23,42,.06); }
.act-shot picture, .act-shot img { display: block; width: 100%; height: 100%; object-fit: cover; }
.act-figure figcaption, .import-shot figcaption { margin-top: 10px; font-size: 12px; line-height: 1.4; color: var(--muted-2); }
.import-shot { margin: 20px 0 0; }
.import-shot .act-shot { width: 100%; height: auto; aspect-ratio: 768 / 420; }
@media (max-width: 1200px) {
  .act { grid-template-columns: 24px minmax(0, 1fr); }
  .act-copy { grid-column: 2; }
  .act-figure { grid-column: 2; margin-top: 24px; }
  .act-shot { width: 100%; height: auto; aspect-ratio: 768 / 420; }
}
@media (max-width: 767px) {
  .why-band { padding: 56px 0 64px; }
  .why-head { margin-bottom: 40px; }
  .why-head h2 { font-size: 30px; }
  .acts { gap: 48px; }
  .acts::before { display: none; }
  .act { display: block; }
  .act-num { display: block; padding: 0 0 8px; }
  .act-figure { margin-top: 20px; }
  .act-shot { aspect-ratio: 350 / 240; }
  .import-shot { display: none; }
}
`;

export const CHANGELOG_CSS = `
.changelog-page { max-width: var(--max); margin: 0 auto; padding: 40px 40px 72px; }
.changelog-head { max-width: 720px; margin-bottom: 24px; }
.changelog-head h1 { font-size: 44px; line-height: 1.05; letter-spacing: -.03em; margin: 0 0 10px; }
.changelog-sub { color: var(--muted); font-size: 17px; margin: 0; }
.changelog-filters { display: flex; flex-wrap: wrap; gap: 8px; margin: 22px 0 26px; }
.changelog-filter { display: inline-flex; align-items: center; min-height: 44px; padding: 8px 14px; border: 1px solid var(--line-2); border-radius: 999px; background: var(--surface); color: var(--ink); text-decoration: none; font-size: 14px; font-weight: 700; }
.changelog-filter:hover { border-color: var(--ink); }
.changelog-filter[aria-current="page"] { background: var(--ink); border-color: var(--ink); color: var(--on-ink); }
.changelog-list { display: flex; flex-direction: column; gap: 14px; }
.change-entry { background: var(--surface); border: 1px solid var(--line); border-radius: 14px; padding: 20px 22px; box-shadow: 0 1px 2px rgba(15,23,42,.05); scroll-margin-top: 24px; }
.change-entry:target { border-color: var(--amber); box-shadow: 0 0 0 3px rgba(245,165,36,.35); }
.change-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; color: var(--muted); font-size: 13px; font-weight: 600; }
.change-date { font-variant-numeric: tabular-nums; }
.change-tag { display: inline-flex; align-items: center; padding: 3px 9px; border-radius: 999px; background: var(--subtle); border: 1px solid var(--line); color: var(--ink); font-size: 12px; font-weight: 700; letter-spacing: .02em; }
.change-tag.product-context { background: var(--amber-tint); border-color: #FDE68A; color: var(--amber-ink); }
.change-permalink { margin-left: auto; color: var(--muted-2); text-decoration: none; font-weight: 700; padding: 4px 6px; border-radius: 6px; }
.change-permalink:hover { color: var(--ink); background: var(--subtle); }
.change-entry h2 { font-size: 21px; line-height: 1.25; margin: 8px 0 8px; letter-spacing: -.01em; }
.change-bullets { margin: 0; padding-left: 20px; color: var(--body); font-size: 15px; line-height: 1.55; }
.change-bullets li + li { margin-top: 4px; }
.change-link { display: inline-flex; align-items: center; min-height: 44px; margin-top: 6px; color: var(--ink); font-size: 14px; font-weight: 700; text-decoration: none; }
.change-link:hover { text-decoration: underline; text-underline-offset: 3px; }
.changelog-empty { background: var(--surface); border: 1px dashed var(--line-2); border-radius: 14px; padding: 24px; color: var(--muted); }
.changelog-empty strong { display: block; color: var(--ink); font-size: 18px; margin-bottom: 4px; }
.changelog-error { background: #FEE2E2; border: 1px solid #FECACA; color: #991B1B; border-radius: 12px; padding: 14px 16px; margin-bottom: 18px; font-weight: 600; }
.changelog-error a { color: #7F1D1D; font-weight: 700; }
.changelog-stale { background: var(--amber-tint); border: 1px solid #FDE68A; color: var(--amber-ink); border-radius: 12px; padding: 12px 14px; margin-bottom: 18px; font-size: 14px; font-weight: 600; }
.changelog-skeleton { background: var(--surface); border: 1px solid var(--line); border-radius: 14px; padding: 20px 22px; min-height: 132px; }
.changelog-skeleton span { display: block; height: 12px; border-radius: 6px; background: #E5E7EB; margin: 10px 0; }
.changelog-skeleton span:nth-child(1) { width: 28%; height: 16px; }
.changelog-skeleton span:nth-child(2) { width: 54%; height: 20px; }
.changelog-skeleton span:nth-child(3) { width: 78%; }
.changelog-skeleton span:nth-child(4) { width: 64%; }
@media (max-width: 767px) {
  .changelog-page { padding: 24px 20px 56px; }
  .changelog-head h1 { font-size: 34px; }
  .changelog-sub { font-size: 16px; }
  .changelog-filter { min-height: 44px; }
  .change-entry { padding: 16px; }
  .change-entry h2 { font-size: 19px; }
}
`;

function changelogFilterHref(product) {
  return product === 'all' ? '/changelog' : `/changelog?product=${encodeURIComponent(product)}`;
}

export function renderChangelogPage(config, {
  entries = [],
  product = 'all',
  loading = false,
  error = false,
  stale = false,
  analytics = {},
} = {}) {
  const active = normalizeProductFilter(product);
  const canonical = `${config.siteUrl}/changelog`;
  const title = 'Changelog — Tenon';
  const description = 'What changed in Tenon: one entry per production release across Tasks, Flows, Crew, Spaces, Context and Landing.';
  const filters = ['all', ...CHANGELOG_PRODUCTS].map((p) => {
    const label = p === 'all' ? 'All' : CHANGELOG_PRODUCT_LABELS[p];
    return `<a class="changelog-filter" href="${esc(changelogFilterHref(p))}"${p === active ? ' aria-current="page"' : ''}>${esc(label)}</a>`;
  }).join('');
  let content = '';
  if (loading) {
    content = `<div class="changelog-list" aria-busy="true" aria-label="Loading changelog">
      <div class="changelog-skeleton" role="status"><span></span><span></span><span></span><span></span></div>
      <div class="changelog-skeleton" aria-hidden="true"><span></span><span></span><span></span><span></span></div>
      <div class="changelog-skeleton" aria-hidden="true"><span></span><span></span><span></span><span></span></div>
    </div>`;
  } else if (!entries.length) {
    content = `<div class="changelog-empty">
      <strong>${error ? 'Could not load the changelog right now.' : 'No changelog entries yet.'}</strong>
      ${error ? 'Try again in a moment. <a href="/changelog">Retry</a>' : 'Check back after the next release.'}
    </div>`;
  } else {
    content = `${(error || stale) ? '<div class="changelog-stale" role="status">Showing the last loaded entries. Could not refresh the changelog right now.</div>' : ''}
    <div class="changelog-list">${entries.map((e) => {
      const label = CHANGELOG_PRODUCT_LABELS[e.product] || e.product;
      const link = e.link || (e.product === 'context' ? 'https://context4.ai' : null);
      const bullets = e.bullets.length
        ? `<ul class="change-bullets">${e.bullets.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>`
        : '';
      return `<article class="change-entry" id="${esc(e.id)}" data-entry-id="${esc(e.id)}" data-product="${esc(e.product)}">
        <div class="change-meta">
          <time class="change-date" datetime="${esc(e.date)}">${esc(e.date)}</time>
          <span class="change-tag product-${esc(e.product)}">${esc(label)}</span>
          <a class="change-permalink" href="#${esc(e.id)}" aria-label="Permalink to ${esc(e.headline)}">#</a>
        </div>
        <h2>${esc(e.headline)}</h2>
        ${bullets}
        ${link ? `<a class="change-link" href="${esc(link)}">Details →</a>` : ''}
      </article>`;
    }).join('')}</div>`;
  }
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
<style>${LANDING_CSS}${CHANGELOG_CSS}</style>
${analytics.headHtml || ''}
</head>
<body class="landing changelog-body">
${analytics.bodyHtml || ''}
<a class="skip-link" href="#main">Skip to content</a>
${renderHeader(config)}
<main id="main" class="changelog-page">
  <div class="changelog-head">
    <h1>Changelog</h1>
    <p class="changelog-sub">What's new in Tenon. One entry per production release.</p>
  </div>
  <nav class="changelog-filters" aria-label="Filter by product">${filters}</nav>
  ${content}
</main>
${renderFooter(config)}
${analytics.bannerHtml || ''}
<script src="/assets/consent.js" defer></script>
<script src="/assets/landing.js" defer></script>
</body>
</html>`;
}
