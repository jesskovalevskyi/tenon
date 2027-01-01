// Regression (prod rollback 2026-12-31 / tsk_3d0537393fed): the hire page's
// HIRE_BANNER_CSS set `.consent-banner { display: flex }` without a
// `.consent-banner[hidden] { display: none }` rule, so after Accept / Necessary only
// the banner had hidden=true but still computed display:flex and stayed visible.
// This test resolves the hire page's own <style> rules for a hidden banner element
// (specificity + source order) and asserts the winning display is none.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createLandingServer } from '../landing/server.mjs';

function get(port, pathname, host) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: pathname, method: 'GET', headers: { host } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end();
  });
}

function styleBlocks(html) {
  const out = [];
  const re = /<style[^>]*>([\s\S]*?)<\/style>/g;
  let m;
  while ((m = re.exec(html))) out.push(m[1]);
  return out.join('\n');
}

// Very small CSS resolver: only the selectors that can match a <section
// class="consent-banner" hidden> element are considered; specificity is
// (classes+attributes, elements) and the last rule wins on a tie.
function winningDisplay(css, { classes, hidden }) {
  const cleaned = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let best = null;
  let order = 0;
  let m;
  while ((m = ruleRe.exec(cleaned))) {
    order += 1;
    const decls = m[2];
    const display = /(?:^|;)\s*display\s*:\s*([^;]+)/.exec(decls);
    if (!display) continue;
    for (const rawSel of m[1].split(',')) {
      const sel = rawSel.trim();
      if (!sel) continue;
      if (/\s/.test(sel)) continue; // descendant/child selectors do not target the banner itself
      if (!classes.every((c) => sel.includes(`.${c}`))) continue;
      if (sel.includes(':')) continue; // pseudo-classes are not the resting state
      const hasHidden = sel.includes('[hidden]');
      if (hasHidden && !hidden) continue;
      if (sel.includes('[') && !hasHidden) continue;
      const classesCount = (sel.match(/\.[A-Za-z0-9_-]+/g) || []).length
        + (sel.match(/\[[^\]]+\]/g) || []).length
        + (sel.match(/:[a-z-]+/g) || []).length;
      const elements = (sel.match(/(^|[\s>+~])[a-z][a-z0-9-]*/g) || []).length;
      const score = [classesCount, elements, order];
      if (!best || score[0] > best.score[0]
        || (score[0] === best.score[0] && score[1] > best.score[1])
        || (score[0] === best.score[0] && score[1] === best.score[1] && score[2] > best.score[2])) {
        best = { score, display: display[1].trim() };
      }
    }
  }
  return best ? best.display : null;
}

let server;
let port;

before(async () => {
  const started = createLandingServer({
    PORT: '0',
    HOST: '127.0.0.1',
    SITE_URL: 'https://tenon.page',
    TASKS_URL: 'https://tasks.tenon.page',
    CREW_URL: 'https://crew.tenon.page',
    CONTEXT_URL: 'https://context4.tenon.page',
    SIGNUP_URL: 'https://tasks.tenon.page/signup',
    SIGNIN_URL: 'https://tasks.tenon.page/login',
    HIRE_URL: 'https://hire.tenon.page',
    BOXWITH_URL: 'https://boxwith.tenon.page/',
    TENON_GTM_ID: '',
    TENON_GA_ID: 'G-TESTCONSENT',
    HIRE_LEADS_SECRET: 'hire-test-secret-0123456789',
  });
  server = started.server;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  port = server.address().port;
});

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
});

test('hire page: a hidden consent banner computes display:none (the later class rule must not win)', async () => {
  const res = await get(port, '/', 'hire.tenon.page');
  assert.equal(res.status, 200);
  const html = res.text;
  assert.match(html, /<section class="consent-banner" id="tenon-consent-banner"/, 'banner markup present when GA is on');

  const css = styleBlocks(html);
  assert.match(css, /\.consent-banner\[hidden\]\s*\{[^}]*display\s*:\s*none/, 'hire CSS has the [hidden] rule');
  const shown = winningDisplay(css, { classes: ['consent-banner'], hidden: false });
  const hidden = winningDisplay(css, { classes: ['consent-banner'], hidden: true });
  assert.equal(shown, 'flex', 'visible banner is flex');
  assert.equal(hidden, 'none', 'hidden banner must resolve to display:none');
});

test('landing page: a hidden consent banner computes display:none too', async () => {
  const res = await get(port, '/', 'tenon.page');
  assert.equal(res.status, 200);
  const css = styleBlocks(res.text);
  const hidden = winningDisplay(css, { classes: ['consent-banner'], hidden: true });
  assert.equal(hidden, 'none');
});
