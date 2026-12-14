// Run: npm run test:prerender
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyHead, competitorHeading, competitorMeta, competitorFacts, markdownTables, shortAppName, renderBlogPostMain } from './prerender-core.js';
import { reportIndexability, MIN_REVIEWS_FOR_INDEX, MIN_REPORT_CHARS_FOR_INDEX, NOINDEX_FOLLOW } from '../../server/utils/reportQuality.js';
import { BLOG_CONTENT } from './blog-content.js';
import { BLOG_POSTS } from './blog-posts.js';

const shell = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');

// ---------------------------------------------------------- quality gate ----

test('reportIndexability: reviews and report length gates; unknown never blocks', () => {
  assert.equal(MIN_REVIEWS_FOR_INDEX, 100);
  assert.deepEqual(reportIndexability({ reviewsAnalyzed: 100, reportChars: 6000 }), { indexable: true, reason: null });
  assert.deepEqual(reportIndexability({ reviewsAnalyzed: 99, reportChars: 8000 }), { indexable: false, reason: 'few-reviews' });
  assert.deepEqual(reportIndexability({ reviewsAnalyzed: 0, reportChars: 4700 }), { indexable: false, reason: 'few-reviews' });
  assert.deepEqual(reportIndexability({ reviewsAnalyzed: 500, reportChars: MIN_REPORT_CHARS_FOR_INDEX - 1 }), { indexable: false, reason: 'short-report' });
  assert.deepEqual(reportIndexability({ reviewsAnalyzed: null, reportChars: undefined }), { indexable: true, reason: null });
  assert.deepEqual(reportIndexability(), { indexable: true, reason: null });
});

test('noindex,follow lands in the head as a single robots meta, canonical kept', () => {
  const html = applyHead(shell, { title: 'T', description: 'D', canonical: 'https://insightly.top/shared-app-report/x', robots: NOINDEX_FOLLOW, jsonLd: null });
  const robots = html.match(/<meta name="robots"[^>]*>/g) || [];
  assert.deepEqual(robots, ['<meta name="robots" content="noindex,follow">']);
  assert.ok(html.includes('<link rel="canonical" href="https://insightly.top/shared-app-report/x">'));
  const plain = applyHead(shell, { title: 'T', description: 'D', canonical: 'https://insightly.top/', jsonLd: null });
  assert.ok(!/noindex/.test(plain));
});

// ------------------------------------------------------ competitor meta ----

const RANKED = [
  '# Summary Table (Concise Overview)',
  '| App | Overall Sentiment | Key Positive Themes | Key Negative Themes |',
  '| :--- | :--- | :--- | :--- |',
  '| **Photo Keeper: Backup & Edit** | **Positive** | • Search | • Crashes after update<br>• Buried features |',
  '| **Cloud Album: Photo & Video** | **Mixed** | • Free storage | • Upload stalls |',
  '# Opportunity Scoring & Ranking',
  '| Rank | Pain Point Cluster | Frequency | Severity | Coverage | Score (max 1000) | Affected Apps |',
  '| :--- | :--- | :---: | :---: | :---: | :---: | :--- |',
  '| **1** | Post-Update Crashes | 8 | 8 | 10 | **640** | Photo Keeper, Cloud Album |',
  '| **2** | Buried Features | 6 | 7 | 10 | **420** | Photo Keeper |',
  '| **3** | Upload Stalls | 5 | 8 | 6 | **240** | Cloud Album |',
].join('\n');

const THEMES = [
  '# Banking App Comparative Analysis: Alpha Bank vs. Beta Bank',
  '### 1. **Summary Table (Concise Overview)**',
  '| App Name | Overall Sentiment | Key Positive Themes | Key Negative Themes |',
  '| -------- | ----------------- | ------------------- | ------------------- |',
  '| Alpha Bank | Positive | - Easy to use | - Glitches/Freezing - Too many taps |',
  '| Beta Bank *(Your App)* | Positive | - Fast | - Check deposit fails, Slow support |',
].join('\n');

test('markdownTables + competitorFacts: apps, ranked pain points, negative themes', () => {
  assert.equal(markdownTables(RANKED).length, 2);
  const f = competitorFacts(RANKED);
  assert.deepEqual(f.apps, ['Photo Keeper: Backup & Edit', 'Cloud Album: Photo & Video']);
  assert.deepEqual(f.painPoints, ['Post-Update Crashes', 'Buried Features', 'Upload Stalls']);
  const g = competitorFacts(THEMES);
  assert.deepEqual(g.apps, ['Alpha Bank', 'Beta Bank']);
  assert.deepEqual(g.painPoints, []);
  assert.deepEqual(g.negatives, ['Glitches/Freezing', 'Too many taps', 'Check deposit fails', 'Slow support']);
});

test('shortAppName trims store subtitles only when needed', () => {
  assert.equal(shortAppName('**Google Photos: Backup & Edit**'), 'Google Photos');
  assert.equal(shortAppName('Calm - Sleep, Meditate, Relax'), 'Calm');
  assert.equal(shortAppName('RAID: Shadow Legends'), 'RAID: Shadow Legends');
  assert.equal(shortAppName('Watcher of Realms - US'), 'Watcher of Realms');
});

test('competitorMeta: ranked -> count of pain points from the table, names from the report', () => {
  const m = competitorMeta(RANKED);
  assert.equal(m.source, 'ranked');
  assert.equal(m.title, 'Photo Keeper vs Cloud Album: top 3 user pain points | Insightly');
  assert.ok(m.title.length <= 65);
  assert.ok(m.description.startsWith('Photo Keeper vs Cloud Album compared from app store reviews.'));
  assert.ok(m.description.includes('Post-Update Crashes; Buried Features; Upload Stalls'));
  assert.ok(m.description.length <= 160);
});

test('competitorMeta: themes when there is no ranking; "(Your App)" marker removed', () => {
  const m = competitorMeta(THEMES);
  assert.equal(m.source, 'themes');
  assert.equal(m.title, 'Alpha Bank vs Beta Bank: top user complaints | Insightly');
  assert.ok(m.description.includes('Key negative themes: Glitches/Freezing; Too many taps; Check deposit fails; Slow support.'));
  assert.ok(!/your app/i.test(m.title + m.description));
});

test('competitorMeta: every word of the title comes from the report or the fixed template', () => {
  for (const md of [RANKED, THEMES]) {
    const { title } = competitorMeta(md);
    const template = new Set('vs top user pain points compared what users complain about most complaints review comparison app insightly'.split(' '));
    for (const w of title.replace(/\| Insightly$/, '').toLowerCase().match(/[a-z]+/g)) {
      assert.ok(template.has(w) || md.toLowerCase().includes(w), 'invented word: ' + w);
    }
  }
});

test('competitorMeta: split table (blank/junk line after header) still parsed', () => {
  const md = '# X\n| App Name | Overall Sentiment | Key Negative Themes |\n' + ' '.repeat(500) + 'the end\n| Game One: Legends | Negative | - Bugs - Grind |\n| Game Two | Neutral | - Ads - Crashes |';
  const m = competitorMeta(md);
  assert.equal(m.source, 'themes');
  assert.ok(m.title.startsWith('Game One: Legends vs Game Two'));
});

test('competitorMeta: long three-app names keep all names if they fit, else "A vs B +1"', () => {
  const md = '| App Name | Sentiment | Key Negative Themes |\n|---|---|---|\n| Home Revise | Neutral | - Cost - OTP |\n| Extramarks | Neutral | - Slow |\n| Navneet TopScorer | Negative | - Login |';
  assert.equal(competitorMeta(md).title, 'Home Revise vs Extramarks vs Navneet TopScorer review comparison');
  const md2 = md.replace('Home Revise', 'Superlong Learning Suite').replace('Extramarks', 'Extramarks Learning App');
  assert.ok(competitorMeta(md2).title.includes('+1'));
});

test('competitorMeta: fallback when no app table (generic headings skipped)', () => {
  assert.deepEqual(competitorMeta(''), {
    title: 'Competitor Analysis Report | Insightly Competitor Analysis',
    description: 'Competitor analysis: market positioning and competitive insights from app store reviews.',
    source: 'fallback',
  });
  const m = competitorMeta('# Summary Table (Concise Overview)\nSome text about apps here.');
  assert.equal(m.title, 'Competitor Analysis Report | Insightly Competitor Analysis');
  const n = competitorMeta('# Fitness Apps Compared\n| App | Notes |\n|---|---|\n| Only One | ok |\nPlain sentence.');
  assert.equal(n.source, 'fallback');
  assert.equal(n.title, 'Fitness Apps Compared | Insightly Competitor Analysis');
  assert.ok(!n.description.includes('|'));
});

test('competitorMeta output is escaped by applyHead', () => {
  const md = '| App | Key Negative Themes |\n|---|---|\n| <script>A<\/script> & Co | - "Bad" <b>x</b> - y |\n| B | - z - w |';
  const m = competitorMeta(md);
  const html = applyHead(shell, { title: m.title, description: m.description, canonical: 'https://insightly.top/c', jsonLd: null });
  assert.ok(!html.includes('<script>A<\/script>'));
});

// ---------------------------------------------------------------- blog ----

test('renderBlogPostMain: full article when content exists, one h1, crumb kept', () => {
  for (const post of BLOG_POSTS) {
    const main = renderBlogPostMain(post, BLOG_CONTENT[post.slug]);
    assert.equal((main.match(/<h1[\s>]/g) || []).length, 1, post.slug);
    assert.ok(main.includes('<a href="/blog">Insightly Blog</a>'));
    assert.ok((main.match(/<h2[\s>]/g) || []).length >= 3, post.slug);
    assert.ok(main.includes('ipr-body'));
  }
  const fallback = renderBlogPostMain(BLOG_POSTS[0]);
  assert.ok(fallback.includes('<h1>' + 'How to Find App Ideas That People Actually Want' + '</h1>'));
  assert.equal(renderBlogPostMain(BLOG_POSTS[0], '<p>no heading</p>'), fallback, 'content without h1 falls back');
});

test('competitorHeading: keeps a specific first heading, replaces generic ones', () => {
  assert.equal(competitorHeading(RANKED), 'Photo Keeper vs Cloud Album: top 3 user pain points');
  assert.equal(competitorHeading(THEMES), 'Banking App Comparative Analysis: Alpha Bank vs. Beta Bank');
  assert.equal(competitorHeading(''), 'Competitor Analysis Report');
});
