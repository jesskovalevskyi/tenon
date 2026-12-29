// Shared optional analytics for the Tenon HTML services (Spaces, Workforce, Auth).
//
// Same contract as server.mjs and landing/server.mjs:
//   TENON_GTM_ID  GTM container (e.g. GTM-53TVQKXN) — takes precedence.
//   TENON_GA_ID   GA4 measurement id — used only when no GTM container is set.
// Invalid ids are ignored (treated as unset). When both are set only GTM renders,
// so the container's GA4 tag is not double-counted by a second gtag.js loader.
//
// The inline snippet is allowed by its exact SHA-256 hash in the CSP; the
// consent banner and /assets/consent.js use the same Consent Mode v2 defaults
// as tenon-ui and tenon.page.

import crypto from 'node:crypto';

export const CONSENT_JS = `(function () {
  'use strict';
  var KEY = 'tenon_consent';
  function stored() {
    try { return window.localStorage.getItem(KEY); } catch (e) { return null; }
  }
  function save(value) {
    try { window.localStorage.setItem(KEY, value); } catch (e) {}
  }
  function clear() {
    try { window.localStorage.removeItem(KEY); } catch (e) {}
  }
  function updateConsent(value) {
    if (typeof window.gtag === 'function') {
      window.gtag('consent', 'update', {analytics_storage: value});
    }
  }
  function clearAnalyticsCookies() {
    try {
      var raw = document.cookie ? document.cookie.split(';') : [];
      var host = window.location && window.location.hostname ? window.location.hostname : '';
      for (var i = 0; i < raw.length; i++) {
        var name = raw[i].split('=')[0].trim();
        if (name === '_ga' || name.indexOf('_ga_') === 0) {
          document.cookie = name + '=; Max-Age=0; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
          if (host) {
            document.cookie = name + '=; Max-Age=0; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/; domain=' + host;
            document.cookie = name + '=; Max-Age=0; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/; domain=.' + host;
          }
        }
      }
    } catch (e) {}
  }
  var choice = stored();
  if (choice === 'granted') updateConsent('granted');
  if (choice === 'denied') clearAnalyticsCookies();
  function init() {
    var banner = document.getElementById('tenon-consent-banner');
    function syncSpace() {
      if (!banner || !document.body) return;
      document.body.style.paddingBottom = banner.hidden ? '' : (banner.offsetHeight + 12) + 'px';
    }
    if (banner) {
      if (choice === 'granted' || choice === 'denied') banner.hidden = true;
      syncSpace();
      if (typeof window.addEventListener === 'function') window.addEventListener('resize', syncSpace);
      var accept = banner.querySelector('[data-consent="granted"]');
      var necessary = banner.querySelector('[data-consent="denied"]');
      if (accept) accept.addEventListener('click', function () {
        save('granted');
        updateConsent('granted');
        banner.hidden = true;
        syncSpace();
      });
      if (necessary) necessary.addEventListener('click', function () {
        save('denied');
        updateConsent('denied');
        clearAnalyticsCookies();
        banner.hidden = true;
        syncSpace();
      });
    }
    var links = document.querySelectorAll('[data-cookie-settings]');
    for (var i = 0; i < links.length; i++) {
      links[i].addEventListener('click', function (event) {
        if (!banner) return;
        event.preventDefault();
        clear();
        choice = null;
        banner.hidden = false;
        syncSpace();
      });
    }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
`;

export const CONSENT_CSS = `
.consent-banner { position: fixed; left: 0; right: 0; bottom: 0; z-index: 1000; display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 10px 14px; background: #fff; border-top: 1px solid #d1d5db; box-shadow: 0 -2px 8px rgba(0,0,0,.08); font-size: .85rem; }
.consent-banner[hidden] { display: none; }
.consent-banner p { margin: 0; flex: 1 1 260px; }
.consent-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.consent-banner .btn { background: #fff; border: 1px solid #D1D5DB; color: #0F172A; font-weight: 600; min-height: 44px; }
.consent-banner .btn:hover { background: #F9FAFB; }
.consent-banner a { display: inline-flex; align-items: center; min-height: 44px; }
`;

export function resolveAnalyticsIds(env = process.env) {
  const gtmRaw = String(env.TENON_GTM_ID || '').trim();
  const gaRaw = String(env.TENON_GA_ID || '').trim();
  return {
    gtmId: /^GTM-[A-Z0-9]+$/.test(gtmRaw) ? gtmRaw : null,
    gaId: /^G-[A-Z0-9]+$/.test(gaRaw) ? gaRaw : null,
  };
}

export function buildAnalytics(env = process.env, { privacyUrl = '/privacy' } = {}) {
  const { gtmId, gaId } = resolveAnalyticsIds(env);
  if (!gtmId && !gaId) {
    return {
      enabled: false,
      gtmId: null,
      gaId: null,
      headHtml: '',
      bodyHtml: '',
      bannerHtml: '',
      cookieSettingsLink: '',
      scriptHashes: [],
    };
  }

  const consentDefault = "gtag('consent', 'default', {ad_storage:'denied',ad_user_data:'denied',ad_merchant_center:'denied',ad_personalization:'denied',analytics_storage:'denied'});";
  let scriptBody;
  let external = '';
  let bodyHtml = '';
  if (gtmId) {
    scriptBody = `
window.dataLayer = window.dataLayer || [];
function gtag(){dataLayer.push(arguments);}
${consentDefault}
(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':
new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],
j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src=
'https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);
})(window,document,'script','dataLayer','${gtmId}');
`;
    bodyHtml = `<noscript><iframe src="https://www.googletagmanager.com/ns.html?id=${gtmId}" height="0" width="0" style="display:none;visibility:hidden"></iframe></noscript>`;
  } else {
    scriptBody = `
window.dataLayer = window.dataLayer || [];
function gtag(){dataLayer.push(arguments);}
${consentDefault}
gtag('js', new Date());
gtag('config', '${gaId}');
`;
    external = `\n<script async src="https://www.googletagmanager.com/gtag/js?id=${gaId}"></script>`;
  }
  const hash = crypto.createHash('sha256').update(scriptBody, 'utf8').digest('base64');
  const headHtml = `<script>${scriptBody}</script>${external}
<script src="/assets/consent.js"></script>`;
  const bannerHtml = `<section class="consent-banner" id="tenon-consent-banner" role="region" aria-label="Cookie consent">
  <p>We use Google Analytics to understand how this site is used. You can accept or keep only the cookies needed to sign in.</p>
  <div class="consent-actions">
    <button type="button" class="btn consent-btn" data-consent="granted">Accept analytics</button>
    <button type="button" class="btn consent-btn" data-consent="denied">Necessary only</button>
    <a href="${privacyUrl}">Privacy</a>
  </div>
</section>`;
  const cookieSettingsLink = `<a href="${privacyUrl}" data-cookie-settings>Cookie settings</a>`;
  return {
    enabled: true,
    gtmId,
    gaId,
    headHtml,
    bodyHtml,
    bannerHtml,
    cookieSettingsLink,
    scriptHashes: [hash],
  };
}

export function analyticsCspAdditions(analytics) {
  if (!analytics || !analytics.enabled) {
    return { script: '', img: '', connect: '', frame: '' };
  }
  const hashes = analytics.scriptHashes.map((h) => ` 'sha256-${h}'`).join('');
  return {
    script: `${hashes} https://www.googletagmanager.com`,
    img: ' https://www.googletagmanager.com https://*.google-analytics.com',
    connect: ' https://www.googletagmanager.com https://*.google-analytics.com https://*.analytics.google.com',
    frame: analytics.gtmId ? ' https://www.googletagmanager.com' : '',
  };
}

// Insert the analytics snippet into an already-rendered HTML page. Keeping this
// at the response boundary guarantees every HTML page (including error and
// message pages) gets the same treatment and that JSON/redirect responses do not.
export function injectAnalytics(html, analytics) {
  if (!analytics || !analytics.enabled) return html;
  let out = String(html);
  if (out.includes('</head>')) out = out.replace('</head>', `${analytics.headHtml}\n</head>`);
  if (/<body[^>]*>/i.test(out)) out = out.replace(/<body([^>]*)>/i, `<body$1>\n${analytics.bodyHtml}`);
  if (analytics.cookieSettingsLink && out.includes('</footer>')) {
    out = out.replace('</footer>', `  ${analytics.cookieSettingsLink}\n</footer>`);
  } else if (analytics.cookieSettingsLink) {
    out = out.replace('</body>', `${analytics.cookieSettingsLink}\n</body>`);
  }
  if (out.includes('</body>')) out = out.replace('</body>', `${analytics.bannerHtml}\n</body>`);
  return out;
}
