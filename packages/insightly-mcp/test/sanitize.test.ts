import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertSafeOutput, cleanText, collectSensitive, LeakDetector, PrivacyGuardError, stripQuotedPassages } from '../src/sanitize.js';
import { fx } from './helpers.js';

test('cleanText strips long quoted passages, keeps short quoted labels', () => {
  assert.equal(cleanText('Users love the "Memories" tab'), 'Users love the "Memories" tab');
  assert.match(cleanText('As one put it, "this app deleted all my photos last night"'), /\[quote removed\]/);
  assert.doesNotMatch(cleanText('As one put it, “this app deleted all my photos last night”'), /deleted all my photos/);
  assert.doesNotMatch(stripQuotedPassages("she said 'never buying this again from them' twice"), /never buying/);
});

test('cleanText removes blockquotes, @handles, trailing attributions, markdown and links', () => {
  assert.equal(cleanText('> "great app" — Jane D.'), '');
  assert.equal(cleanText('Sync breaks often @jane_doe99'), 'Sync breaks often');
  assert.equal(cleanText('Crashes on launch — Jane Doe'), 'Crashes on launch');
  assert.equal(cleanText('**Bold** and [link](https://x.y) https://evil.example/a'), 'Bold and link');
  assert.ok(cleanText('x'.repeat(500)).length <= 240);
});

test('LeakDetector catches 6-word runs, whole short reviews and reviewer names', () => {
  const up = fx('app-report.json');
  const d = new LeakDetector(collectSensitive(up), ['PhotoVault Demo', 'Fixture Labs']);
  assert.ok(d.check('Every time I open the editor the whole app freezes'));
  assert.ok(d.check('mentioned by Quinlan Marsh'));
  assert.ok(d.check('zoe_k_1987 said so'));
  assert.equal(d.check('Editor freezes when opening large collages'), null);
  assert.equal(d.check('PhotoVault Demo by Fixture Labs'), null, 'app metadata is exempt');
  assert.equal(d.scrub('zoe_k_1987 complained about price'), 'a reviewer complained about price');
  assert.equal(d.scrub('Every time I open the editor the whole app freezes and I lose'), '');
});

test('collectSensitive gathers review text, titles, user names, nested author names and review ids', () => {
  const s = collectSensitive(fx('app-report-2.json'));
  assert.ok(s.reviewTexts.some((t) => t.includes('fixture review 0')));
  assert.ok(s.reviewTexts.some((t) => t.startsWith('Frustrated with update')), 'review titles count as review text');
  assert.ok(s.identifiers.includes('apple_user_3'));
  assert.ok(s.identifiers.includes('Apple Person 3'));
  assert.ok(s.identifiers.includes('as-3'));
});

test('assertSafeOutput: forbidden keys, unknown keys and leaking strings throw', () => {
  assert.throws(() => assertSafeOutput({ status: 'ok', results: [{ text: 'x' }] }), PrivacyGuardError);
  assert.throws(() => assertSafeOutput({ status: 'ok', userName: 'x' }), PrivacyGuardError);
  assert.throws(() => assertSafeOutput({ status: 'ok', reviews: [] }), PrivacyGuardError);
  assert.throws(() => assertSafeOutput({ status: 'ok', somethingNew: 1 }), /allowlist/);
  const d = new LeakDetector(collectSensitive(fx('app-report.json')));
  assert.throws(() => assertSafeOutput({ status: 'ok', message: 'They doubled the subscription price without any warning' }, d), /review/);
  assert.doesNotThrow(() => assertSafeOutput({ status: 'ok', message: 'Subscription price increase' }, d));
});

test('cleanText replaces reviewer attributions even when the name is not in the sampled reviews', () => {
  assert.equal(cleanText('zoe_k_1987 complained that the price doubled'), 'a reviewer complained that the price doubled');
  assert.equal(cleanText('mtrain42 called it a grab'), 'a reviewer called it a grab');
  assert.equal(cleanText('Quinlan Marsh said sync broke'), 'a reviewer said sync broke');
  assert.equal(cleanText('Reviewers like zoe_k_1987 describe stalled uploads.'), 'Reviewers describe stalled uploads.');
  assert.equal(cleanText('Google Photos offers more storage'), 'Google Photos offers more storage');
  assert.equal(cleanText('iOS 17 broke the widget'), 'iOS 17 broke the widget');
});

test('a short review that equals the app name does not block the app name, but still blocks elsewhere', () => {
  const d = new LeakDetector({ reviewTexts: ['Fixture Photos', 'worst app ever made'], identifiers: [] }, ['Fixture Photos: Backup & Edit']);
  assert.equal(d.check('Fixture Photos: Backup & Edit'), null);
  assert.ok(d.check('they said worst app ever made'));
});
