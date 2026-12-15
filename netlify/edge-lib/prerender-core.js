// Pure helpers for netlify/edge-functions/prerender.ts.
//
// Plain ESM with no dependencies, so the same file runs in Netlify's Deno edge
// runtime and in Node (see prerender-core.test.mjs). Everything that ends up in
// HTML goes through esc() or mdToHtml(); mdToHtml() escapes input first, then
// adds a small set of tags itself, so report text can't inject markup.

export const SITE = 'https://insightly.top';

export function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// JSON that is safe to put inside <script type="application/json">.
export function jsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

// Same rule as getSummary() in src/components/ShareReportView.tsx, so the
// server-sent description matches what the SPA sets after it loads: whole
// sentences up to ~155 chars. Sentences end at . ! ? followed by whitespace,
// so "68.4%" or "v7.4" don't cut a sentence in half.
export function extractSummary(markdown) {
  const clean = String(markdown || '')
    .replace(/#{1,6}\s?[^\n]+\n*/g, '')
    .replace(/\*\*/g, '')
    .replace(/Summary of Key Insights\s*\n+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const sentences = clean.replace(/([.!?])\s+/g, '$1\u0000').split('\u0000');
  let summary = '';
  for (const s of sentences) {
    const next = summary ? `${summary} ${s}` : s;
    if (next.length > 155) break;
    summary = next;
  }
  if (!summary && clean) {
    // First sentence alone is too long: cut at a word boundary.
    summary = clean.slice(0, 152).replace(/\s+\S*$/, '') + '…';
  }
  return summary.trim();
}

// Same split as the useMemo in ShareReportView.tsx: the first paragraph of
// "Summary of Key Insights" becomes the TL;DR card, the rest is the body.
export function splitReport(report) {
  const text = String(report || '');
  const headerRe = /^#{1,6}\s+Summary of Key Insights\s*$/m;
  const match = headerRe.exec(text);
  if (!match) return { tldr: '', body: text };
  const start = match.index + match[0].length;
  const nextHeader = /^#{1,6}\s+/m.exec(text.slice(start));
  const end = nextHeader ? start + nextHeader.index : text.length;
  const section = text.slice(start, end);
  const tldr = (section.trim().split(/\n\s*\n/)[0] || '').replace(/\*\*/g, '').trim();
  const body = (text.slice(0, match.index) + text.slice(end)).trim();
  return { tldr, body };
}

function inline(s) {
  // s is already escaped
  return s
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}

// Minimal Markdown -> HTML for AI reports: headings (demoted one level so the
// page keeps a single <h1>), nested bullet/numbered lists, paragraphs, hr,
// bold/italic/code, and pipe tables. Unknown syntax degrades to text.
export function mdToHtml(markdown) {
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  const listStack = []; // [{type, indent}]
  let para = [];

  const flushPara = () => {
    if (para.length) {
      out.push(`<p>${inline(esc(para.join(' ')))}</p>`);
      para = [];
    }
  };
  const closeLists = (toIndent = -1) => {
    while (listStack.length && listStack[listStack.length - 1].indent > toIndent) {
      out.push(`</li></${listStack.pop().type}>`);
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) { flushPara(); continue; }

    const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      flushPara(); closeLists();
      const level = Math.min(h[1].length + 1, 6);
      out.push(`<h${level}>${inline(esc(h[2]))}</h${level}>`);
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flushPara(); closeLists();
      out.push('<hr>');
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1])) {
      flushPara(); closeLists();
      const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => inline(esc(c.trim())));
      const head = cells(line);
      i += 1;
      const rows = [];
      while (i + 1 < lines.length && /^\s*\|.*\|\s*$/.test(lines[i + 1])) rows.push(cells(lines[++i]));
      out.push('<table><thead><tr>' + head.map((c) => `<th>${c}</th>`).join('') + '</tr></thead><tbody>' +
        rows.map((r) => '<tr>' + r.map((c) => `<td>${c}</td>`).join('') + '</tr>').join('') + '</tbody></table>');
      continue;
    }
    const li = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (li) {
      flushPara();
      const indent = li[1].replace(/\t/g, '  ').length;
      const type = /\d/.test(li[2]) ? 'ol' : 'ul';
      const top = listStack[listStack.length - 1];
      if (!top || indent > top.indent) {
        out.push(`<${type}><li>`);
        listStack.push({ type, indent });
      } else {
        closeLists(indent);
        const cur = listStack[listStack.length - 1];
        if (cur && cur.indent === indent && cur.type === type) {
          out.push('</li><li>');
        } else {
          if (cur && cur.indent === indent) out.push(`</li></${listStack.pop().type}>`);
          out.push(`<${type}><li>`);
          listStack.push({ type, indent });
        }
      }
      out.push(inline(esc(li[3])));
      continue;
    }
    if (listStack.length && /^\s+/.test(line)) {
      // continuation line of a list item
      out.push(' ' + inline(esc(line.trim())));
      continue;
    }
    closeLists();
    para.push(line.trim());
  }
  flushPara(); closeLists();
  return out.join('\n');
}

export function ratingStats(reviews) {
  const counts = [0, 0, 0, 0, 0, 0];
  for (const r of Array.isArray(reviews) ? reviews : []) {
    const s = Math.round(Number(r && r.score) || 0);
    if (s >= 1 && s <= 5) counts[s] += 1;
  }
  const total = counts.reduce((a, b) => a + b, 0);
  const weighted = counts.reduce((a, c, s) => a + c * s, 0);
  const avg = total ? weighted / total : 0;
  const sentiment = avg >= 4 ? 'Positive' : avg >= 3 ? 'Mixed' : avg > 0 ? 'Negative' : '';
  return { counts, total, avg, sentiment };
}

const PLATFORM = { ios: 'App Store', android: 'Google Play' };

// ---------------------------------------------------------------- head ----

function setTag(html, re, tag) {
  return re.test(html) ? html.replace(re, tag) : html.replace('</head>', `    ${tag}\n  </head>`);
}

function metaRe(attr, name) {
  return new RegExp(`<meta\\s+${attr}="${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s+content="[^"]*"\\s*/?>`, 'i');
}

/**
 * Rewrite the page-level <head> tags of the SPA shell.
 * meta: { title, description, canonical (null = remove), robots?, image?, imageAlt?, ogType?, twitterCard?, jsonLd? }
 */
export function applyHead(html, meta) {
  const t = esc(meta.title);
  const d = esc(meta.description);
  const c = esc(meta.canonical);
  html = html.replace(/<title>[\s\S]*?<\/title>/i, `<title>${t}</title>`);
  html = setTag(html, metaRe('name', 'title'), `<meta name="title" content="${t}">`);
  html = setTag(html, metaRe('name', 'description'), `<meta name="description" content="${d}">`);
  if (meta.robots) {
    html = setTag(html, metaRe('name', 'robots'), `<meta name="robots" content="${esc(meta.robots)}">`);
  }
  if (meta.canonical === null) {
    // Pages that must not be indexed (e.g. a gone report) get no canonical /
    // og:url pointing anywhere, least of all at the home page.
    html = html
      .replace(/\s*<link\s+rel="canonical"[^>]*>/i, '')
      .replace(new RegExp('\\s*' + metaRe('property', 'og:url').source, 'i'), '')
      .replace(new RegExp('\\s*' + metaRe('name', 'twitter:url').source, 'i'), '');
  } else {
    html = setTag(html, /<link\s+rel="canonical"[^>]*>/i, `<link rel="canonical" href="${c}">`);
  }
  html = setTag(html, metaRe('property', 'og:type'), `<meta property="og:type" content="${esc(meta.ogType || 'website')}">`);
  if (meta.canonical !== null) html = setTag(html, metaRe('property', 'og:url'), `<meta property="og:url" content="${c}">`);
  html = setTag(html, metaRe('property', 'og:title'), `<meta property="og:title" content="${t}">`);
  html = setTag(html, metaRe('property', 'og:description'), `<meta property="og:description" content="${d}">`);
  if (meta.canonical !== null) html = setTag(html, metaRe('name', 'twitter:url'), `<meta name="twitter:url" content="${c}">`);
  html = setTag(html, metaRe('name', 'twitter:title'), `<meta name="twitter:title" content="${t}">`);
  html = setTag(html, metaRe('name', 'twitter:description'), `<meta name="twitter:description" content="${d}">`);
  if (meta.image) {
    const img = esc(meta.image);
    const alt = esc(meta.imageAlt || meta.title);
    html = setTag(html, metaRe('property', 'og:image'), `<meta property="og:image" content="${img}">`);
    html = setTag(html, metaRe('property', 'og:image:alt'), `<meta property="og:image:alt" content="${alt}">`);
    html = setTag(html, metaRe('name', 'twitter:image'), `<meta name="twitter:image" content="${img}">`);
    html = setTag(html, metaRe('name', 'twitter:image:alt'), `<meta name="twitter:image:alt" content="${alt}">`);
    // The shell's 1200x630 dimensions describe og-image.png only.
    html = html.replace(metaRe('property', 'og:image:width'), '').replace(metaRe('property', 'og:image:height'), '');
  }
  if (meta.twitterCard) {
    html = setTag(html, metaRe('name', 'twitter:card'), `<meta name="twitter:card" content="${esc(meta.twitterCard)}">`);
  }
  if (meta.jsonLd !== undefined) {
    // The shell's JSON-LD describes the home page (WebApplication); replace or drop it.
    const ld = meta.jsonLd ? `<script type="application/ld+json">${jsonForScript(meta.jsonLd)}</script>` : '';
    html = html.replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/i, ld);
  }
  return html;
}

// ---------------------------------------------------------------- body ----

const MAIN_RE = /<!--prerender:main:start-->[\s\S]*?<!--prerender:main:end-->/;

export function hasMainMarkers(html) {
  return MAIN_RE.test(html);
}

/** Replace the skeleton <main> (between the markers in index.html) and add page CSS + data. */
export function applyBody(html, { main, css = '', data = null }) {
  html = html.replace(MAIN_RE, `<!--prerender:main:start-->\n${main}\n        <!--prerender:main:end-->`);
  if (css) html = html.replace('</head>', `    <style id="ipr-style">${css}</style>\n  </head>`);
  if (data) {
    const script = `<script type="application/json" id="__INSIGHTLY_DATA__">${jsonForScript(data)}</script>`;
    html = html.replace('<div id="root">', `${script}\n    <div id="root">`);
  }
  return html;
}

// Styles for prerendered report / list pages. Scoped to .ipr*, mirrors the
// Tailwind classes the React views use so the swap to React barely moves.
export const PAGE_CSS = [
  'body{background:#fff}',
  '.ipr{max-width:56rem;margin:0 auto;padding:6rem 1rem 2rem;color:#111827}',
  '.ipr-wide{max-width:80rem}',
  '.ipr-card{background:#fff;border:1px solid #F3F4F6;border-radius:1rem;box-shadow:0 1px 2px rgba(0,0,0,.05);padding:1.5rem;margin-bottom:1.5rem}',
  '.ipr-head{display:flex;align-items:center;gap:1.25rem}',
  '.ipr-head img,.ipr-ph{width:5rem;height:5rem;border-radius:1rem;object-fit:cover;flex-shrink:0;background:#E0E7FF}',
  '.ipr h1{margin:0;font-size:1.5rem;line-height:2rem;font-weight:800}',
  '.ipr-meta{margin-top:.25rem;display:flex;flex-wrap:wrap;gap:.25rem .75rem;font-size:.875rem;color:#6B7280}',
  '.ipr-meta b{color:#374151}',
  '.ipr-pill{padding:.125rem .5rem;border-radius:9999px;font-size:.75rem;font-weight:600;background:#F3F4F6;color:#374151}',
  '.ipr-label{margin:0 0 .75rem;font-size:.875rem;font-weight:700;color:#6B7280;text-transform:uppercase;letter-spacing:.025em}',
  '.ipr-bar{display:flex;align-items:center;gap:.5rem;font-size:.75rem;color:#4B5563;margin:.375rem 0}',
  '.ipr-bar span{width:1.5rem;text-align:right}.ipr-bar em{font-style:normal;width:2rem}',
  '.ipr-bar i{flex:1;height:.5rem;background:#E5E7EB;border-radius:9999px;overflow:hidden;display:block}',
  '.ipr-bar i b{display:block;height:100%}',
  '.ipr-tldr{background:#EEF2FF;border:1px solid #E0E7FF;border-radius:1rem;padding:1.5rem;margin-bottom:1.5rem;line-height:1.625}',
  '.ipr-tldr h2{margin:0 0 .5rem;font-size:.875rem;font-weight:700;color:#312E81;text-transform:uppercase;letter-spacing:.025em}',
  '.ipr-tldr p{margin:0;color:#1F2937}',
  '.ipr-body{font-size:.875rem;line-height:1.7;color:#374151;border-top:1px solid #E5E7EB;margin-top:2rem;padding-top:2rem}',
  '.ipr-body h2{font-size:1.25rem;color:#111827;margin:1.75rem 0 .75rem}.ipr-body h3,.ipr-body h4{font-size:1rem;color:#111827;margin:1.5rem 0 .5rem}',
  '.ipr-body p{margin:.75rem 0}.ipr-body ul{list-style:disc}.ipr-body ol{list-style:decimal}.ipr-body ul,.ipr-body ol{margin:.75rem 0;padding-left:1.5rem}.ipr-body strong{font-weight:600;color:#111827}.ipr-body li{margin:.25rem 0}.ipr-body hr{border:0;border-top:1px solid #E5E7EB;margin:2rem 0}',
  '.ipr-body table{border-collapse:collapse;width:100%;margin:1rem 0}.ipr-body th,.ipr-body td{border:1px solid #E5E7EB;padding:.375rem .5rem;text-align:left}',
  '.ipr-cta{margin:3rem 0 2rem;border-radius:1rem;padding:2rem;text-align:center;color:#fff;background:linear-gradient(90deg,#4F46E5,#9333EA)}',
  '.ipr-cta h2{margin:0 0 .5rem;font-size:1.5rem;font-weight:800}.ipr-cta p{margin:0 auto 1.5rem;max-width:36rem;color:#E0E7FF}',
  '.ipr-cta a{display:inline-block;margin:.25rem;padding:.75rem 1.5rem;border-radius:.5rem;font-weight:700}',
  '.ipr-cta a.w{background:#fff;color:#4338CA}.ipr-cta a.o{border:1px solid rgba(255,255,255,.4);color:#fff}',
  '.ipr-title{text-align:center;margin-bottom:2rem}.ipr-title h1{font-size:2.25rem;line-height:2.5rem;font-weight:700;color:#1F2937}',
  '.ipr-grid{display:grid;grid-template-columns:1fr;gap:1.5rem;list-style:none;padding:0;margin:0}',
  '@media (min-width:768px){.ipr-grid{grid-template-columns:repeat(2,1fr)}}@media (min-width:1024px){.ipr-grid{grid-template-columns:repeat(3,1fr)}}',
  '.ipr-grid li{border:1px solid #F3F4F6;border-radius:.75rem;box-shadow:0 1px 3px rgba(0,0,0,.08);padding:1rem}',
  '.ipr-grid a{display:flex;gap:.75rem;align-items:center;color:#111827;font-weight:600}',
  '.ipr-grid img{width:3rem;height:3rem;border-radius:.75rem}',
  '.ipr-grid p{margin:.5rem 0 0;font-size:.8125rem;color:#6B7280}',
  '.ipr-note{margin-top:3rem;text-align:center;color:#4B5563}',
  '.ipr-signin{display:grid;gap:2rem;align-items:center;padding:2rem}@media (min-width:768px){.ipr-signin{grid-template-columns:1fr 1fr}}',
  '.ipr-signin img{width:100%;height:auto;border-radius:.75rem}.ipr-signin p{color:#4B5563;font-size:.875rem}',
  '.isk .ipr-btn,.ipr-btn{display:block;margin-top:1.5rem;padding:.75rem 1.5rem;border-radius:.5rem;background:#2563EB;color:#fff;text-align:center;font-weight:600}',
  '.isk .ipr-lnk,.ipr-lnk{display:block;margin-top:1rem;text-align:center;color:#2563EB;font-size:.875rem;font-weight:500}.isk .ipr-muted{color:#6B7280}',
].join('');

const BAR_COLOR = { 5: '#22C55E', 4: '#22C55E', 3: '#EAB308', 2: '#EF4444', 1: '#EF4444' };

/** Main content for /shared-app-report/:id (mirrors SharedReportView). */
export function renderAppReportMain({ appDetails, report }) {
  const app = appDetails || {};
  const name = app.title || 'App Report';
  const { counts, total, avg, sentiment } = ratingStats(app.reviews);
  const { tldr, body } = splitReport(report);
  const platform = PLATFORM[app.platform] || '';
  const icon = app.icon
    ? `<img src="${esc(app.icon)}" alt="${esc(name)} icon" width="80" height="80">`
    : `<div class="ipr-ph"></div>`;
  const meta = [
    total ? `<b>★ ${avg.toFixed(1)}</b>` : '',
    total ? `<span>${total} reviews analyzed</span>` : '',
    sentiment ? `<span class="ipr-pill">${sentiment} sentiment</span>` : '',
    app.developer ? `<span>by ${esc(app.developer)}</span>` : '',
    platform ? `<span>${platform}</span>` : '',
  ].filter(Boolean).join('');
  const bars = total
    ? `<section class="ipr-card"><h2 class="ipr-label">Rating breakdown</h2>${[5, 4, 3, 2, 1]
        .map((s) => `<div class="ipr-bar"><span>${s}★</span><i><b style="width:${((counts[s] / total) * 100).toFixed(1)}%;background:${BAR_COLOR[s]}"></b></i><em>${counts[s]}</em></div>`)
        .join('')}</section>`
    : '';
  return `<main class="ipr" id="ipr-main" data-prerendered>
          <article>
            <header class="ipr-card ipr-head">${icon}<div><h1>${esc(name)}</h1><div class="ipr-meta">${meta}</div></div></header>
            ${bars}
            ${tldr ? `<section class="ipr-tldr"><h2>TL;DR</h2><p>${inline(esc(tldr))}</p></section>` : ''}
            <section class="ipr-body">${mdToHtml(body)}</section>
          </article>
          ${CTA}
        </main>`;
}

const CTA = `<aside class="ipr-cta"><h2>Want the same teardown for your app?</h2><p>Paste any App Store or Google Play link and get an AI report of user pain points, requested features, and startup opportunities — in minutes.</p><a class="w" href="/#pricing">Start for $1 →</a><a class="o" href="/app-insights">Browse 2,800+ free reports</a></aside>`;

/** Main content for /shared-competitor-report/:id. The API only returns { report }. */
export function renderCompetitorReportMain({ report, heading }) {
  return `<main class="ipr" id="ipr-main" data-prerendered>
          <article>
            <header class="ipr-card"><h1>${esc(heading)}</h1></header>
            <section class="ipr-body">${mdToHtml(report)}</section>
          </article>
          ${CTA}
        </main>`;
}

/** First markdown heading text, e.g. the comparison title. */
export function firstHeading(markdown) {
  const m = /^#{1,6}\s+(.+?)\s*#*\s*$/m.exec(String(markdown || ''));
  return m ? m[1].replace(/\*\*/g, '').trim() : '';
}

/** Main content for /app-insights: the latest reports as plain links. */
export function renderInsightsMain({ title, intro, items, total }) {
  const list = items
    .map((it) => `<li><a href="/shared-app-report/${esc(it.hashUrl)}">${it.icon ? `<img src="${esc(it.icon)}" alt="" width="48" height="48" loading="lazy">` : ''}<span>${esc(it.title)}</span></a><p>${[it.developer, PLATFORM[it.platform]].filter(Boolean).map(esc).join(' · ')}${it.avgRating ? ` · ★ ${esc(Number(it.avgRating).toFixed(1))}` : ''}</p></li>`)
    .join('');
  return `<main class="ipr ipr-wide" id="ipr-main" data-prerendered>
          <div class="ipr-title"><h1>${esc(title)}</h1>${total ? `<p>${esc(total.toLocaleString('en-US'))} public reports · latest ${items.length} below</p>` : ''}</div>
          <ul class="ipr-grid">${list}</ul>
          <p class="ipr-note">${esc(intro)}</p>
        </main>`;
}

/** Hero text swap for /for-teams (same layout as the home skeleton). */
export function applyHeroCopy(html, { heading, subtitle, cta }) {
  html = html
    .replace('<main class="isk-hero" id="isk-hero">', '<main class="isk-hero" id="isk-hero" data-prerendered>')
    .replace(/(<h1 class="isk-h1">)[\s\S]*?(<\/h1>)/, `$1${esc(heading)}$2`)
    .replace(/(<p class="isk-sub">)[\s\S]*?(<\/p>)/, `$1${esc(subtitle)}$2`);
  if (cta) {
    const ext = cta.external ? ' target="_blank" rel="noopener noreferrer"' : '';
    html = html.replace(/<a href="[^"]*" class="isk-cta">[\s\S]*?<\/a>/, `<a href="${esc(cta.href)}" class="isk-cta"${ext}>${esc(cta.label)}</a>`);
  }
  return html;
}

/**
 * Main content for /app when logged out: static copy of the in-place sign-in
 * view (src/pages/AuthInterstitial.tsx with heading "Analyze my app ($1)").
 */
export function renderSignInMain({ heading }) {
  return `<main class="ipr" id="ipr-main" data-prerendered>
          <section class="ipr-card ipr-signin">
            <div><img src="/report-preview.webp" alt="Sample Insightly report" width="1919" height="902" loading="lazy"><p>Turn competitors&#39; 1-star reviews into your next product idea.</p></div>
            <div><h1>${esc(heading)}</h1><p>Login saves your credits &amp; report history. Reading public reports never requires login.</p>
              <a class="ipr-btn" href="/auth/google">Continue with Google</a>
              <a class="ipr-lnk" href="/app-insights">or browse free sample reports first →</a>
              <a class="ipr-lnk ipr-muted" href="/">← Back to free lookup on home</a></div>
          </section>
        </main>`;
}

// ------------------------------------------------------- gone reports ----

// Every share id since Feb 2025 is an md5 hex digest (server/utils.js
// generateUrlHash, used for both app and competitor reports). Anything else
// can never resolve, so the edge can call it gone without asking the backend.
export const SHARE_ID_RE = /^[0-9a-f]{32}$/i;
export const isShareId = (id) => typeof id === 'string' && SHARE_ID_RE.test(id);

/**
 * Classify a backend shared-report lookup.
 *   'ok'      -> 200 with a usable payload (hasPayload(body))
 *   'gone'    -> DEFINITIVELY not found / expired: serve 410
 *   'unknown' -> error, timeout, or an ambiguous answer: serve the 200 shell fallback
 *
 * "Definitive" means the backend said so explicitly with a machine-readable
 * code (backend contract in server/utils/reportLookup.js):
 *   404 {code:'not_found'} or 410 {code:'expired'}.
 * The legacy answers without `code` (404 "Report not found or inaccessible" is
 * also returned for storage errors; the competitor 404 "Report expired" only
 * means "not in this process's memory cache") are deliberately 'unknown'.
 *
 * @param {string} shareId
 * @param {{status:number, body:any} | null} api  null = network error / timeout
 * @param {(body:any) => boolean} hasPayload
 * @returns {{ result: 'ok'|'gone'|'unknown', reason?: string }}
 */
export function classifyReportLookup(shareId, api, hasPayload) {
  if (!isShareId(shareId)) return { result: 'gone', reason: 'not_found' };
  if (!api) return { result: 'unknown', reason: 'unreachable' };
  const body = api.body && typeof api.body === 'object' ? api.body : null;
  if (api.status === 200) {
    return body && !body.error && hasPayload(body) ? { result: 'ok' } : { result: 'unknown', reason: 'bad-payload' };
  }
  const code = body && body.code;
  if (api.status === 404 && code === 'not_found') return { result: 'gone', reason: 'not_found' };
  if (api.status === 410 && code === 'expired') return { result: 'gone', reason: 'expired' };
  return { result: 'unknown', reason: `http-${api.status}` };
}

export const GONE = {
  title: 'Report Expired or Not Found | Insightly',
  description:
    'This Insightly report link has expired or no longer exists. Paste any App Store or Google Play link on the home page to get a fresh AI review analysis.',
  heading: 'This report has expired or no longer exists',
};

/** Head for a gone report: own title, noindex, no canonical/og:url, no home JSON-LD. */
export function applyGoneHead(html) {
  return applyHead(html, {
    title: GONE.title,
    description: GONE.description,
    canonical: null,
    robots: 'noindex',
    jsonLd: null,
  });
}

/** Main for a gone report (replaces the home hero). reportType: 'app' | 'competitor'. */
export function renderGoneMain({ reportType }) {
  const what = reportType === 'competitor' ? 'competitor comparison' : 'app review analysis';
  return `<main class="ipr" id="ipr-main" data-prerendered data-report-gone>
          <section class="ipr-card ipr-gone">
            <h1>${esc(GONE.heading)}</h1>
            <p>The ${what} at this link has expired or was removed. Reports are generated from live store reviews, so you can get a fresh one in a minute.</p>
            <a class="ipr-btn" href="/">Check an app on the home page →</a>
            <a class="ipr-lnk" href="/app-insights">or browse 2,800+ free reports</a>
          </section>
        </main>`;
}

export const GONE_CSS = '.ipr-gone{max-width:36rem;margin:2rem auto;text-align:center;padding:2.5rem 2rem}.ipr-gone h1{font-size:1.5rem}.ipr-gone p{color:#4B5563;margin-top:.75rem}';

// ------------------------------------------------- backend auth + diag ----

// Must match server/utils/prerenderRateLimit.js. The value comes from the
// PRERENDER_SHARED_SECRET env var (set on both Netlify and Render); it gives
// the edge a separate rate-limit budget so crawler traffic through Netlify's
// shared egress IPs doesn't hit the per-IP limit (429 -> home-shell fallback).
export const PRERENDER_KEY_HEADER = 'x-insightly-prerender-key';

/** Request headers for backend calls. No secret configured -> no header (old behaviour). */
export function backendHeaders(secret) {
  const s = typeof secret === 'string' ? secret.trim() : '';
  return s ? { [PRERENDER_KEY_HEADER]: s } : {};
}

/** fetch() rejection -> 'timeout' | 'network'. */
export function fetchFailure(err) {
  const name = err && err.name;
  return name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network';
}

/**
 * Value for the x-insightly-fallback-reason header on a fallback response:
 * 'timeout' | 'network' | 'backend-<status>' (e.g. backend-429, backend-503)
 * | 'bad-payload' (200 without usable data). Never contains secrets.
 * @param {{status:number, body:any, failure?:string} | null} api
 */
export function fallbackReason(api) {
  if (!api) return 'network';
  if (api.failure) return api.failure;
  if (api.status === 200) return 'bad-payload';
  return `backend-${api.status}`;
}

// Fallbacks are never cached at the CDN: a transient 429/5xx/timeout must not
// pin the home shell for a day. (Rendered pages are cached; see prerender.ts.)
export const FALLBACK_CDN_CACHE = 'no-store';

// ------------------------------------------------- URL normalisation ----

// Tracking params Google may pick up from shared links. Dropping them with a
// 301 (rather than relying on the canonical alone) collapses the variants
// before they are counted as "Duplicate without user-selected canonical".
//
// NOT redirected any more: Netlify carries the request's query string over to
// an edge-function 301 Location, so stripping params produced a self-redirect
// loop (live 2026-10-19: /?utm_source=x -> 301 -> /?utm_source=x ...), which
// Search Console reports as a crawl error. Every prerendered page already
// emits a query-free self canonical, which is what consolidates these
// variants. TRACKING_PARAM_RE is kept for callers/tests that need it.
export const TRACKING_PARAM_RE = /^(utm_[a-z_]+|fbclid|gclid|msclkid|mc_cid|mc_eid|ref_src)$/i;
const REPORT_SECTION_RE = /^\/(shared-app-report|shared-competitor-report|share)\/([^/]+)$/;

/**
 * The single preferred URL for a request handled by the edge, or null when
 * the request URL already is it. Rules (301):
 *  - trailing slash removed (except "/"): /for-teams/ -> /for-teams
 *  - share ids lower-cased (md5 hex; the backend only knows lower case)
 *  - /index.html -> /
 * The query string is preserved untouched (see TRACKING_PARAM_RE note), and a
 * request whose path is already preferred never redirects -> no loops.
 */
export function normalizeUrl(href) {
  const url = new URL(href);
  let path = url.pathname.replace(/\/+$/, '') || '/';
  if (path === '/index.html') path = '/';
  const m = path.match(REPORT_SECTION_RE);
  if (m && isShareId(m[2])) path = `/${m[1]}/${m[2].toLowerCase()}`;
  if (path === url.pathname) return null;
  return `${url.origin}${path}${url.search}`;
}

// -------------------------------------------------- static/SPA pages ----

// Indexable SPA pages that had no prerender: before this, their raw HTML was
// the home page (home title, no canonical) = "Duplicate without
// user-selected canonical". Copy mirrors the updateMetadata() calls in
// src/pages/{Privacy,Terms,Refund,AiVisibility}Page.tsx.
// `heading` replaces the home hero <h1> (and `description` its subtitle) in
// the served HTML: with a head-only rewrite these pages' crawlable body was
// still the home page's hero copy ("Find Your Next Product Idea ..."), i.e.
// the same visible text as / under a different title.
export const STATIC_PAGES = {
  '/ai-visibility': {
    heading: 'AI Visibility Test',
    title: 'AI Visibility Test | Insightly',
    description: 'See what AI assistants like Gemini know about your app — and whether they recommend it when users ask for apps in your category.',
  },
  '/privacy': {
    heading: 'Privacy Policy',
    title: 'Privacy Policy | Insightly',
    description: 'How Insightly collects, uses, and protects your data — including Google account info, analytics, session replay, and Stripe payments.',
  },
  '/terms': {
    heading: 'Terms of Service',
    title: 'Terms of Service | Insightly',
    description: 'The terms governing your use of Insightly: accounts, credits, subscriptions, acceptable use, and liability.',
  },
  '/extension': {
    heading: 'Insightly Browser Extension',
    title: 'Insightly Browser Extension | Insightly',
    description: 'Analyze App Store & Google Play reviews without leaving the store page with the Insightly browser extension.',
  },
  '/refund': {
    heading: 'Refund Policy',
    title: 'Refund Policy | Insightly',
    description: 'How refunds work at Insightly: Starter Pack credits and monthly subscriptions.',
  },
};

// App-only / transactional routes: no content of their own for a crawler
// (logged-out they show a sign-in view or a payment status), so keep them out
// of the index instead of letting them duplicate the home page.
export const NOINDEX_PAGES = {
  '/login': 'Sign in | Insightly',
  '/account': 'Account | Insightly',
  '/chat': 'Chat | Insightly',
  '/competitor-insights': 'Competitor Insights | Insightly',
  '/payment-success': 'Payment Successful | Insightly',
  '/payment-cancel': 'Payment Canceled | Insightly',
};

export function renderBlogListMain({ heading, intro, posts }) {
  const cards = posts.map((p) => `<li class="ipr-card"><a href="/blog/${esc(p.slug)}"><h2>${esc(p.title)}</h2></a>`
    + `<p class="ipr-muted">${esc(p.date)}</p><p>${esc(p.description)}</p></li>`).join('');
  return `<main class="ipr" id="ipr-main" data-prerendered>
          <h1>${esc(heading)}</h1><p>${esc(intro)}</p>
          <ul class="ipr-list">${cards}</ul>
        </main>`;
}

/**
 * /blog/:slug. `contentHtml` is the full article, pre-rendered and sanitised
 * at build time (netlify/edge-lib/blog-content.js, generated by
 * scripts/build-blog-content.mjs from src/blog/content/*.tsx); it carries its
 * own <h1> and banner. Without it: title + banner + summary, as before.
 */
export function renderBlogPostMain(post, contentHtml) {
  const crumb = `<p class="ipr-muted"><a href="/blog">Insightly Blog</a> · ${esc(post.date)}</p>`;
  if (contentHtml && /<h1[\s>]/.test(contentHtml)) {
    return `<main class="ipr" id="ipr-main" data-prerendered>
          <article class="ipr-card ipr-body">
            ${crumb}
            ${contentHtml}
          </article>
        </main>`;
  }
  return `<main class="ipr" id="ipr-main" data-prerendered>
          <article class="ipr-card">
            ${crumb}
            <h1>${esc(post.title)}</h1>
            <img src="${esc(post.banner)}" alt="${esc(post.title)} banner" width="1536" height="1024">
            <p>${esc(post.description)}</p>
          </article>
        </main>`;
}

export const NOT_FOUND = {
  title: 'Page Not Found | Insightly',
  description: 'This page does not exist.',
};

export function renderNotFoundMain() {
  return `<main class="ipr" id="ipr-main" data-prerendered>
          <section class="ipr-gone"><h1>Page not found</h1>
            <p>The page you are looking for does not exist.</p>
            <p><a class="ipr-btn" href="/blog">Browse the blog</a> <a class="ipr-btn" href="/">Go to Insightly</a></p>
          </section>
        </main>`;
}

// A backend failure (429 / 5xx / timeout) on a report page must not look like
// a real page: answer 503 + Retry-After so Google retries later instead of
// indexing the home-page shell as a soft 404 / duplicate. Users still get the
// SPA, which fetches the report client-side.
export const FALLBACK_STATUS = 503;
export const FALLBACK_RETRY_AFTER = '120';

// ------------------------------------------------- competitor meta ----
//
// Competitor report <title>/description from facts already in the report
// markdown: the app names in the summary table, and either the ranked pain
// points ("Opportunity Scoring" table) or the "Key Negative Themes" column.
// Nothing is invented: when the table can't be parsed we fall back to the
// report's first heading (minus generic section names) as before.

const GENERIC_HEADING_RE = /^(?:\d+\.\s*)?(?:summary table|summary of key insights|concise overview)/i;

const cleanCell = (s) => String(s || '')
  .replace(/<br\s*\/?>/gi, ' ')
  .replace(/\*\(your app\)\*/gi, '')
  .replace(/\((?:your app)\)/gi, '')
  .replace(/[*_`]/g, '')
  .replace(/\s+/g, ' ')
  .trim();

function splitRow(line) {
  const t = line.trim();
  if (!t.startsWith('|')) return null;
  return t.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

const isSeparatorRow = (cells) => cells.every((c) => /^:?-{2,}:?$/.test(c.replace(/\s/g, '')) || c === '');

/** Markdown tables as { header: string[], rows: string[][] } (raw cells). */
export function markdownTables(markdown) {
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
  const tables = [];
  let cur = null;
  for (const line of lines) {
    const cells = splitRow(line);
    // Some generations put a blank line between the header and the rows.
    // (Seen: a whitespace/dash-only line, tens of KB long, instead of the separator.)
    if (!cells && cur && cur.rows.length === 0 && /^[\s|:-]*$/.test(line)) continue;
    if (!cells) { cur = null; continue; }
    if (!cur) { cur = { header: cells, rows: [] }; tables.push(cur); continue; }
    if (isSeparatorRow(cells)) continue;
    cur.rows.push(cells);
  }
  return tables;
}

/** "Google Photos: Backup & Edit" -> "Google Photos"; "Calm - Sleep, Meditate" -> "Calm". */
export function shortAppName(name) {
  let n = cleanCell(name);
  n = n.split(/\s+[-–—]\s+/)[0].trim();
  if (n.length > 24 && n.includes(':')) n = n.split(':')[0].trim();
  return n;
}

function colIndex(header, re) {
  return header.findIndex((h) => re.test(cleanCell(h)));
}

// Theme columns are found by what the header MEANS, never by position.
const POSITIVE_HEADER_RE = /\b(?:positive|strengths?|pros|praise[sd]?|liked|loved)\b/i;
const NEGATIVE_HEADER_RE = /\b(?:negative|complaints?|pain(?:\s*points?)?|weakness(?:es)?|cons|criticisms?|disliked)\b/i;

/** 'positive' | 'negative' | 'ambiguous' (says both) | null */
function headerPolarity(h) {
  const t = cleanCell(h);
  const p = POSITIVE_HEADER_RE.test(t);
  const n = NEGATIVE_HEADER_RE.test(t);
  return p && n ? 'ambiguous' : n ? 'negative' : p ? 'positive' : null;
}

const splitItems = (cell) => String(cell || '')
  .split(/<br\s*\/?>|•|\s-\s|^-\s|\s\*\s+|,\s*/i)
  .map((v) => cleanCell(v).replace(/^[-•*]\s*/, '').replace(/\.$/, ''))
  .filter((v) => v && v.length <= 60);

const STOP_WORDS = new Set('the and for with from that this are was were has have its their they them not but all any can more most very some only into out off over than then also due lack poor bad good great issue issues problem problems app apps user users'.split(' '));
const stem = (w) => w.replace(/(ing|ed|es|s)$/, '').replace(/y$/, 'i');
const tokens = (s) => new Set((cleanCell(s).toLowerCase().match(/[a-z0-9]+/g) || [])
  .filter((w) => w.length >= 3 && !STOP_WORDS.has(w)).map(stem));
/** Share of an item's content words found in a token set. */
function coverage(item, set) {
  const t = [...tokens(item)];
  return t.length ? t.filter((x) => set.has(x)).length / t.length : 0;
}

const SWOT_SECTION_RE = /swot/i;
const isSwotRow = (r, label) => new RegExp('^' + label + '$', 'i').test(cleanCell(r[0]));

/**
 * Per app (summary-table order): the report's own Strengths / Weaknesses text,
 * from the SWOT tables (each SWOT table belongs to the nearest preceding
 * heading that names an app; tables without one are taken in order) and from
 * an inline "SWOT Summary" cell ("**Strengths**: ... **Weaknesses**: ...").
 */
function swotByApp(markdown, tables, summary, apps) {
  const out = apps.map(() => ({ strengths: '', weaknesses: '' }));
  const norm = (s) => cleanCell(s).toLowerCase();
  const appIndex = (text) => {
    const t = norm(text);
    let best = -1;
    apps.forEach((a, i) => {
      const full = norm(a);
      const short = norm(shortAppName(a));
      if ((full && t.includes(full)) || (short.length >= 3 && t.includes(short))) {
        if (best < 0) best = i;
      }
    });
    return best;
  };
  const swotCol = summary ? summary.header.findIndex((h) => SWOT_SECTION_RE.test(cleanCell(h))) : -1;
  if (swotCol >= 0) {
    summary.rows.forEach((row, i) => {
      if (i >= out.length) return;
      const c = String(row[swotCol] || '');
      const s = /strengths?\s*:?\**([\s\S]*?)(?:\**\s*weakness|$)/i.exec(c);
      const w = /weakness(?:es)?\s*:?\**([\s\S]*?)(?:\**\s*opportunit|$)/i.exec(c);
      out[i].strengths += ' ' + (s ? s[1] : '');
      out[i].weaknesses += ' ' + (w ? w[1] : '');
    });
  }
  // Walk the document for SWOT tables and the heading above each.
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
  let heading = '';
  let inSwot = false;
  let order = 0;
  const swotTables = tables.filter((t) => t.rows.some((r) => isSwotRow(r, 'strengths')));
  let ti = 0;
  for (const line of lines) {
    if (/^#{1,6}\s/.test(line)) {
      heading = line;
      if (SWOT_SECTION_RE.test(line)) inSwot = true;
      else if (/^#{1,2}\s/.test(line)) inSwot = false;
      continue;
    }
    const cells = splitRow(line);
    if (!cells || !cells.some((_, k) => k === 0 && /^strengths$/i.test(cleanCell(cells[0])))) continue;
    const table = swotTables[ti++];
    if (!table) continue;
    let idx = appIndex(heading);
    if (idx < 0 && inSwot) idx = order;
    order++;
    if (idx < 0 || idx >= out.length) continue;
    out[idx].strengths += ' ' + ((table.rows.find((r) => isSwotRow(r, 'strengths')) || [])[1] || '');
    out[idx].weaknesses += ' ' + ((table.rows.find((r) => isSwotRow(r, 'weaknesses')) || [])[1] || '');
  }
  return out;
}

/**
 * Sanity guard for the theme columns. The LLM sometimes writes one app's
 * "Key Positive Themes" / "Key Negative Themes" swapped (seen: RAID row of
 * 4c12b6fd, where the negative column lists Graphics, Champion Diversity).
 * Using the report's own SWOT Strengths/Weaknesses: if a "negative" item is
 * clearly a strength (>= half its words in Strengths, more than in
 * Weaknesses), or a "positive" item is clearly a weakness, the columns
 * contradict the report and themes must not be used.
 * @returns {{ suspect: boolean, checked: boolean }}
 */
export function themeColumnsContradictSwot(rows, posCol, negCol, swot) {
  let checked = false;
  for (let i = 0; i < rows.length; i++) {
    const S = tokens(swot[i]?.strengths);
    const W = tokens(swot[i]?.weaknesses);
    if (!S.size && !W.size) continue;
    checked = true;
    const strengthLike = (it) => coverage(it, S) >= 0.5 && coverage(it, S) > coverage(it, W);
    const weaknessLike = (it) => coverage(it, W) >= 0.5 && coverage(it, W) > coverage(it, S);
    if (negCol >= 0 && splitItems(rows[i][negCol]).some(strengthLike)) return { suspect: true, checked };
    if (posCol >= 0 && splitItems(rows[i][posCol]).some(weaknessLike)) return { suspect: true, checked };
  }
  return { suspect: false, checked };
}

/**
 * Facts for the competitor title/description.
 * negativesSuspect: the theme columns contradict the report's SWOT (or the
 * headers are ambiguous), so negative themes must not be quoted.
 */
export function competitorFacts(markdown) {
  const tables = markdownTables(markdown);
  let summary = tables.find((t) => /^app(?:\s*name)?$/i.test(cleanCell(t.header[0])));
  // A broken generation can split the table (header, junk line, rows): then
  // the rows arrive as the next table, whose "header" is really row 1.
  if (summary && summary.rows.length === 0) {
    const next = tables[tables.indexOf(summary) + 1];
    if (next && next.header.length === summary.header.length) {
      summary = { header: summary.header, rows: [next.header, ...next.rows] };
    }
  }
  const apps = [];
  const appRows = [];
  let negatives = [];
  let positives = [];
  let negativesSuspect = false;
  if (summary) {
    const pol = summary.header.map(headerPolarity);
    const negCols = pol.map((p, i) => (p === 'negative' ? i : -1)).filter((i) => i >= 0);
    const posCols = pol.map((p, i) => (p === 'positive' ? i : -1)).filter((i) => i >= 0);
    // Ambiguous ("Positive/Negative Themes") or repeated polarity headers: don't guess.
    if (pol.includes('ambiguous') || negCols.length > 1 || posCols.length > 1) negativesSuspect = true;
    const negCol = negCols.length === 1 ? negCols[0] : -1;
    const posCol = posCols.length === 1 ? posCols[0] : -1;
    for (const row of summary.rows) {
      const name = cleanCell(row[0]);
      if (name && !apps.includes(name)) { apps.push(name); appRows.push(row); }
      else if (!name && appRows.length) appRows.push(row); // continuation rows of the same app
    }
    // Continuation rows carry more themes: attach them to the app above.
    const rowsByApp = [];
    let curApp = -1;
    for (const row of summary.rows) {
      if (cleanCell(row[0])) { curApp++; rowsByApp[curApp] = [row]; }
      else if (curApp >= 0) rowsByApp[curApp].push(row);
    }
    const collect = (col) => {
      const list = [];
      if (col < 0) return list;
      for (const rows of rowsByApp) for (const row of rows) for (const v of splitItems(row[col])) if (!list.includes(v)) list.push(v);
      return list;
    };
    negatives = collect(negCol);
    positives = collect(posCol);
    if (!negativesSuspect && negCol >= 0) {
      const mergedRows = rowsByApp.map((rows) => {
        const m = [...rows[0]];
        for (const extra of rows.slice(1)) extra.forEach((c, k) => { m[k] = (m[k] || '') + ' ' + c; });
        return m;
      });
      const swot = swotByApp(markdown, tables, { header: summary.header, rows: mergedRows }, apps);
      const flatRows = mergedRows;
      if (themeColumnsContradictSwot(flatRows, posCol, negCol, swot).suspect) negativesSuspect = true;
    }
  }
  const ranked = tables.find((t) => /^rank$/i.test(cleanCell(t.header[0])) && colIndex(t.header, /pain point/i) >= 0);
  const painPoints = ranked
    ? ranked.rows.map((r) => cleanCell(r[colIndex(ranked.header, /pain point/i)])).filter(Boolean)
    : [];
  return { apps, painPoints, negatives, positives, negativesSuspect };
}

function joinApps(names, max = 3) {
  const short = names.map(shortAppName).filter(Boolean);
  const shown = short.slice(0, max).join(' vs ');
  return short.length > max ? `${shown} +${short.length - max}` : shown;
}

const TITLE_MAX = 65; // characters incl. " | Insightly"; longer titles get cut in results

/**
 * Prefer all app names: full-name candidates with the brand, then without it;
 * only then the "A vs B +1" short forms; else clipped.
 */
function pickTitle(full, short = []) {
  for (const group of [full, short]) {
    for (const c of group) if ((c + BRAND).length <= TITLE_MAX) return c + BRAND;
    for (const c of group) if (c.length <= TITLE_MAX) return c;
  }
  return clip((short.length ? short : full).at(-1), TITLE_MAX);
}

function clip(s, max) {
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  return cut.slice(0, Math.max(cut.lastIndexOf(' '), max - 20)).replace(/[\s,;:]+$/, '') + '…';
}

const BRAND = ' | Insightly';

/** Visible <h1> for a competitor report: its own first heading unless generic. */
export function competitorHeading(markdown, meta = competitorMeta(markdown)) {
  const h = firstHeading(markdown);
  if (h && !GENERIC_HEADING_RE.test(h)) return h;
  return meta.source === 'fallback' ? 'Competitor Analysis Report' : meta.title.replace(/ \| Insightly$/, '');
}

/**
 * @returns {{ title: string, description: string, source: 'ranked'|'themes'|'apps'|'fallback' }}
 */
export function competitorMeta(markdown) {
  const report = String(markdown || '');
  const { apps, painPoints, negatives, negativesSuspect } = competitorFacts(report);
  if (apps.length >= 2) {
    const vs = joinApps(apps);
    const vs2 = apps.length > 2 ? joinApps(apps, 2) : vs; // "A vs B +1" for long names
    const n = painPoints.length;
    let candidates; let shortCandidates = []; let description; let source;
    if (n >= 2) {
      source = 'ranked';
      candidates = [`${vs}: top ${n} user pain points compared`, `${vs}: top ${n} user pain points`, `${vs}: top ${n} pain points`, `${vs} review comparison`];
      shortCandidates = [`${vs2}: top ${n} pain points`, `${vs2} review comparison`];
      description = `${vs} compared from app store reviews. Top-ranked pain points: ${painPoints.slice(0, 3).join('; ')}.`;
    } else if (negativesSuspect) {
      // Theme columns contradict the report (e.g. swapped positive/negative) or
      // are ambiguous: never quote them. Name the apps only.
      source = 'apps';
      candidates = [`${vs}: app review comparison`, `${vs} review comparison`];
      shortCandidates = [`${vs2} review comparison`];
      description = `${vs} compared from app store reviews: sentiment, strengths, weaknesses and SWOT for each app.`;
    } else if (negatives.length >= 2) {
      source = 'themes';
      // The report's own first negative theme goes into the title when it fits:
      // it is factual and makes reports about the same apps distinguishable.
      const top = negatives[0];
      candidates = [`${vs}: ${top}`, `${vs}: what users complain about most`, `${vs}: top user complaints`, `${vs} review comparison`];
      shortCandidates = [`${vs2}: ${top}`, `${vs2}: top user complaints`, `${vs2} review comparison`];
      description = `${vs} compared from app store reviews. Key negative themes: ${negatives.slice(0, 4).join('; ')}.`;
    } else {
      source = 'apps';
      candidates = [`${vs}: app review comparison`, `${vs} review comparison`];
      shortCandidates = [`${vs2} review comparison`];
      description = `${vs} compared from app store reviews: sentiment, strengths, weaknesses and SWOT for each app.`;
    }
    const short = apps.length > 2 ? shortCandidates : [];
    // A title naming the report's own top complaint beats a generic one, even
    // if that means "A vs B +1" instead of all three names.
    const title = source === 'themes'
      ? pickTitle([candidates[0], ...(short.length ? [short[0]] : []), ...candidates.slice(1)], short.slice(1))
      : pickTitle(candidates, short);
    return { title, description: clip(description, 160), source };
  }
  return legacyCompetitorMeta(report);
}

function legacyCompetitorMeta(report) {
  const heading = firstHeading(report);
  const useful = heading && !GENERIC_HEADING_RE.test(heading) ? heading : 'Competitor Analysis Report';
  return {
    title: `${useful} | Insightly Competitor Analysis`,
    description: extractSummary(report.split('\n').filter((l) => !l.trim().startsWith('|')).join('\n')) || 'Competitor analysis: market positioning and competitive insights from app store reviews.',
    source: 'fallback',
  };
}
