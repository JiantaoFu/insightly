// Generates SYNTHETIC fixtures (fake app, fake reviewers, fake review text).
// They deliberately include the fields the server must never output:
// review text, review titles, userName, author, review ids.
import { writeFileSync, mkdirSync } from 'node:fs';
// The slim fixtures are produced by the real backend code so the contract can't drift.
import { slimComparisonRow, slimComparisonDetail } from '../../../server/utils/comparisonSlim.js';
import { slimAppRow } from '../../../server/utils/appSlim.js';
mkdirSync(new URL('../test/fixtures/', import.meta.url), { recursive: true });

const names = ['Quinlan Marsh', 'zoe_k_1987', 'BerryPilot', 'Ottoline V.', 'mtrain42', 'Hollis Grange', 'pixelwren', 'Dara Okon'];
const complaints = [
  'The sync stopped working after the last update and my vacation album never uploaded to the cloud',
  'Every time I open the editor the whole app freezes and I lose my unsaved collage work completely',
  'They doubled the subscription price without any warning and the free tier now hides basic folders',
  'Backup keeps stalling at ninety percent on mobile data even though I allowed cellular uploads',
];
const praise = [
  'Love how quickly it finds old pictures of my dog when I search for beach sunset afternoon',
  'Simple clean interface and the shared family album makes holidays so much easier for us',
];
const wishes = [
  'Please add a way to lock private albums with a separate passcode so kids cannot open them',
  'Would really like an offline mode that keeps the last month of photos on the device',
];
const reviews = [];
const start = Date.parse('2026-08-01T12:00:00Z');
for (let i = 0; i < 40; i++) {
  const neg = i % 3 !== 0;
  const pool = neg ? complaints : i % 2 ? praise : wishes;
  reviews.push({
    id: `gp:AOqpTOFakeReview${1000 + i}`,
    userName: names[i % names.length],
    userImage: `https://example.invalid/avatars/${i}.png`,
    title: neg ? `Frustrated with update number ${i}` : `Great little app review ${i}`,
    text: `${pool[i % pool.length]} (fixture review ${i})`,
    score: neg ? 1 + (i % 2) : i % 2 ? 5 : 4,
    // first half older + more negative, second half newer + more positive
    timestamp: new Date(start + i * 3 * 86400000).toISOString(),
    replyText: i === 5 ? 'Hi Quinlan Marsh, thanks for the feedback, we are on it' : null,
  });
}
// make the newer half better so direction = improving
for (let i = 20; i < 40; i++) if (reviews[i].score <= 2 && i % 2) reviews[i].score = 4;

const report = `# Summary of Key Insights
- **Overall Sentiment:** Mixed. Users like search but are frustrated by sync.
- **Key Weaknesses:** Sync failures, editor freezes, price increase.

# Data & Methodology Overview
- 40 reviews from August to November 2026.

# Key User Pain Points
1. **Sync & Backup Failures:** Users say uploads stall. As one reviewer put it, "The sync stopped working after the last update and my vacation album never uploaded to the cloud".
2. **Editor Freezes:** Every time I open the editor the whole app freezes and I lose my unsaved collage work completely — Quinlan Marsh
3. **Price Increase:** zoe_k_1987 complained that the subscription doubled; many feel the free tier was gutted.
4. **Cellular Upload Stalls:** Backups stall on mobile data despite settings ("stuck at 90%").

# Frequently Requested Features
- **Private Album Lock:** A separate passcode for private albums.
  - Face ID unlock for the locked album.
  - Hide locked albums from search.
- **Offline Mode:** Keep recent photos available without a connection.
- **Better Export:** Bulk export in original quality.

# Strengths and Positive Aspects
- **Search:** Fast, accurate photo search.

# Raw Review Spotlight
> "Love how quickly it finds old pictures of my dog when I search for beach sunset afternoon" — BerryPilot (5★)
> "Please add a way to lock private albums with a separate passcode so kids cannot open them" — Ottoline V. (4★)

# Trends and Observations
- **Update Fatigue:** Complaints spike after each release.
- **Pricing Backlash:** Negative mentions of price rose in October; mtrain42 called it "a cash grab by the new owners of the company".

# Conclusion
- Fix sync first.
`;

const appReport = {
  appDetails: {
    title: 'PhotoVault Demo',
    description: 'Synthetic fixture app.',
    developer: 'Fixture Labs',
    url: 'https://play.google.com/store/apps/details?id=com.fixture.photovault&hl=en&gl=us',
    score: 3.4,
    platform: 'android',
    reviews,
    icon: 'https://example.invalid/icon.png',
  },
  report,
};
writeFileSync(new URL('../test/fixtures/app-report.json', import.meta.url), JSON.stringify(appReport, null, 2));

const appReport2 = JSON.parse(JSON.stringify(appReport));
appReport2.appDetails.title = 'SnapShelf Demo';
appReport2.appDetails.developer = 'Other Fixture Co';
appReport2.appDetails.platform = 'ios';
appReport2.appDetails.url = 'https://apps.apple.com/us/app/snapshelf-demo/id1234567890?uo=4';
appReport2.appDetails.reviews = reviews.map((r, i) => ({ ...r, id: `as-${i}`, userName: `apple_user_${i}`, author: { name: `Apple Person ${i}` }, score: 5 - (i % 5) }));
// regression bait: a review whose title is exactly the app name must not hide the app's own row
appReport2.appDetails.reviews[0].title = 'SnapShelf Demo';
writeFileSync(new URL('../test/fixtures/app-report-2.json', import.meta.url), JSON.stringify(appReport2, null, 2));

const comparisonReport = `# Summary Table (Concise Overview)

| App | Overall Sentiment | Key Positive Themes | Key Negative Themes |
| :--- | :--- | :--- | :--- |
| **PhotoVault Demo** | **Mixed** | • Fast search<br>• Family albums | • Sync failures<br>• "The sync stopped working after the last update and my vacation album never uploaded" |
| **SnapShelf Demo** | **Positive** | • Clean design | • Price increase<br>• Export limits |

# Cross-App Pain Point Clustering
### Tier 1 — Market-wide pain points
#### 1. Sync & Backup Reliability (Affects both apps)
Reviewers like zoe_k_1987 describe stalled uploads.
#### 2. Subscription Price Shock (Dominant in SnapShelf Demo)

# Raw Review Spotlight
- "Every time I open the editor the whole app freezes and I lose my unsaved collage work completely" — Quinlan Marsh
- "Love how quickly it finds old pictures of my dog when I search for beach sunset afternoon" — BerryPilot

# Opportunity Scoring & Ranking
| Rank | Pain Point Cluster | Frequency | Severity | Coverage | Score (max 1000) | Affected Apps |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **1** | Sync & Backup Reliability | 8 | 8 | 10 | **640** | PhotoVault Demo, SnapShelf Demo |
| **2** | Subscription Price Shock | 5 | 7 | 4 | **140** | SnapShelf Demo |

# Overall Sentiment Analysis
### PhotoVault Demo: Mixed

# Conclusion
### One-Sentence Verdict:
A reliable, fairly priced backup app can win users from both; as BerryPilot said, "Love how quickly it finds old pictures of my dog when I search".
`;
writeFileSync(new URL('../test/fixtures/comparison-report.json', import.meta.url), JSON.stringify({ report: comparisonReport }, null, 2));

const searchResults = {
  results: [appReport, appReport2].map((r, i) => ({
    shareLink: `https://insightly.top/shared-app-report/${i ? 'b'.repeat(32) : 'a'.repeat(32)}`,
    appDetails: r.appDetails, // includes raw reviews, like production
    reviewsSummary: { totalReviews: 40, averageRating: i ? 3.0 : 2.6, scoreDistribution: { 1: 10, 2: 10, 3: 5, 4: 5, 5: 10 } },
    analysisDate: '11/3/2026, 9:00:00 AM',
    metadata: { hashUrl: i ? 'b'.repeat(32) : 'a'.repeat(32), appUrl: r.appDetails.url, platform: r.appDetails.platform },
  })),
  pagination: { total: 2, page: 1, limit: 5, totalPages: 1, hasMore: false },
};
writeFileSync(new URL('../test/fixtures/search-results.json', import.meta.url), JSON.stringify(searchResults, null, 2));

const comparisons = {
  results: [{
    shareLink: `https://insightly.top/shared-competitor-report/${'c'.repeat(32)}`,
    competitors: JSON.stringify([
      { url: appReport.appDetails.url, name: 'PhotoVault Demo', developer: 'Fixture Labs', platform: 'android', appData: { reviews: { reviews, averageRating: 2.6 }, details: {} } },
      { url: appReport2.appDetails.url, name: 'SnapShelf Demo', developer: 'Other Fixture Co', platform: 'ios', appData: { reviews: { reviews: appReport2.appDetails.reviews, averageRating: 3.0 }, details: {} } },
    ]),
    urls: [appReport.appDetails.url, appReport2.appDetails.url],
    comparisonDate: '11/4/2026',
    metadata: { hashUrl: 'c'.repeat(32), timestamp: Date.parse('2026-11-04T10:00:00Z') },
  }],
};
writeFileSync(new URL('../test/fixtures/comparisons.json', import.meta.url), JSON.stringify(comparisons, null, 2));

// ---- slim backend shapes (GET /api/slim/comparisons[/:id]) ----------------------
const dbRow = {
  hash_url: 'c'.repeat(32),
  timestamp: '2026-11-04T10:00:00.000Z',
  competitors: comparisons.results[0].competitors,
  final_report: comparisonReport,
};
writeFileSync(new URL('../test/fixtures/comparisons-slim.json', import.meta.url), JSON.stringify({
  results: [slimComparisonRow(dbRow)],
  pagination: { total: 1, page: 1, limit: 30, hasMore: false },
}, null, 2));
writeFileSync(new URL('../test/fixtures/comparison-slim-detail.json', import.meta.url), JSON.stringify(slimComparisonDetail(dbRow, comparisonReport), null, 2));

// ---- slim app search (GET /api/slim/apps) ---------------------------------------
const appRows = searchResults.results.map((r, i) => ({
  hash_url: r.metadata.hashUrl, app_title: r.appDetails.title, developer: r.appDetails.developer, platform: r.metadata.platform,
  app_url: r.metadata.appUrl, total_reviews: r.reviewsSummary.totalReviews, average_rating: r.reviewsSummary.averageRating,
  timestamp: Date.parse('2026-11-03T09:00:00Z') - i * 3600e3,
}));
writeFileSync(new URL('../test/fixtures/apps-slim.json', import.meta.url), JSON.stringify({
  query: 'fixture',
  results: appRows.map(slimAppRow),
  pagination: { total: appRows.length, page: 1, limit: 10, hasMore: false },
}, null, 2));
console.log('fixtures written');
