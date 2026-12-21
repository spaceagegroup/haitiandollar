const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  normalizeLabel,
  parseNumber,
  parseFrenchDate,
  parseBrhHtml,
  isPlausibleRate,
} = require('../lib/brh-parser');
const { buildPayload, updateHistory } = require('../fetch-brh-direct');
const { alreadyTweeted, buildTweet, publicationKey } = require('../post-to-x');

const fixtureHtml = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'brh-taux-du-jour.html'),
  'utf8'
);

test('normalizeLabel strips accents, curly apostrophes, and extra spaces', () => {
  assert.equal(normalizeLabel("  Marché   Bancaire "), 'MARCHE BANCAIRE');
  assert.equal(normalizeLabel("Taux Moyen d’Acquisition"), "TAUX MOYEN D'ACQUISITION");
  assert.equal(normalizeLabel('Référence'), 'REFERENCE');
});

test('parseNumber handles decimals, commas, currency symbols, percents, and dashes', () => {
  assert.equal(parseNumber('130.8622'), 130.8622);
  assert.equal(parseNumber('130,8622'), 130.8622);
  assert.equal(parseNumber('$22,031,793.63'), 22031793.63);
  assert.equal(parseNumber('0.08%'), 0.08);
  assert.equal(parseNumber(' - '), null);
  assert.equal(parseNumber(''), null);
});

test('parseFrenchDate parses French date headers', () => {
  assert.deepEqual(parseFrenchDate('Taux du Jour : 21 Décembre 2026'), {
    iso: '2026-12-21',
    label: 'Dec 21, 2026',
  });
  assert.deepEqual(parseFrenchDate('Taux du Jour : 5 Août 2026'), {
    iso: '2026-08-05',
    label: 'Aug 5, 2026',
  });
  assert.equal(parseFrenchDate('No date here'), null);
});

test('isPlausibleRate validates HTG/USD bounds', () => {
  assert.equal(isPlausibleRate(130.8622), true);
  assert.equal(isPlausibleRate(50), true);
  assert.equal(isPlausibleRate(2000), true);
  assert.equal(isPlausibleRate(1.31), false);
  assert.equal(isPlausibleRate(130862), false);
  assert.equal(isPlausibleRate(NaN), false);
  assert.equal(isPlausibleRate(null), false);
});

test('parseBrhHtml extracts all fields from live fixture', () => {
  const parsed = parseBrhHtml(fixtureHtml);
  assert.deepEqual(parsed.publication, { iso: '2026-12-21', label: 'Dec 21, 2026' });
  assert.equal(parsed.reference, 130.8622);
  assert.deepEqual(parsed.referenceChange, { dayPct: 0.05, weekPct: 0.07, yearPct: 0.07 });
  assert.equal(parsed.banking.buy, 130.6704);
  assert.equal(parsed.banking.sell, 131.9102);
  assert.equal(parsed.banking.spread, 1.2398);
  assert.equal(parsed.informal.buy, 131.15);
  assert.equal(parsed.informal.sell, 136);
  assert.equal(parsed.informal.spread, 4.85);
  assert.equal(parsed.aar, 131.9102);
  assert.equal(parsed.bankingVolumeUsd.buy, 22031793.63);
  assert.equal(parsed.bankingVolumeUsd.sell, 22097838.18);
});

test('buildPayload computes spreads, invariant, and freshness accurately', () => {
  const parsed = parseBrhHtml(fixtureHtml);
  const nowSameDay = new Date('2026-12-21T12:30:00Z');
  const freshPayload = buildPayload(parsed, null, nowSameDay);

  assert.equal(freshPayload.brhDate, '2026-12-21');
  assert.equal(freshPayload.brhDateLabel, 'Dec 21, 2026');
  assert.equal(freshPayload.status.isFresh, true);
  assert.equal(freshPayload.status.badge, 'fresh');
  assert.deepEqual(freshPayload.fallbackFields, []);
  assert.equal(freshPayload.htdInvariant.htgPerHtd, 5);
  assert.equal(freshPayload.reference.usdPerHtd, 0.0382);
  assert.equal(freshPayload.banking.spread, 1.2398);
  assert.equal(freshPayload.informal.spread, 4.85);
  assert.equal(freshPayload.spreadComparison.informalToBankingRatio, 3.9);
  assert.equal(freshPayload.i18n.en.spreadTooltip.includes('3.9x'), true);
  assert.equal(freshPayload.i18n.ht.spreadTooltip.includes('3.9 fwa'), true);

  // Next day (e.g. weekend/holiday) reading same Dec 21 bulletin -> bulletin badge
  const nowNextDay = new Date('2026-12-22T12:30:00Z');
  const bulletinPayload = buildPayload(parsed, freshPayload, nowNextDay);
  assert.equal(bulletinPayload.status.isFresh, false);
  assert.equal(bulletinPayload.status.badge, 'bulletin');
});

test('buildPayload falls back secondary fields and rejects implausible reference or inverted spread', () => {
  const parsed = parseBrhHtml(fixtureHtml);
  const existing = buildPayload(parsed, null, new Date('2026-12-21T12:30:00Z'));

  const partial = {
    ...parsed,
    informal: { ...parsed.informal, buy: null, sell: null },
  };
  const recovered = buildPayload(partial, existing, new Date('2026-12-21T14:00:00Z'));
  assert.equal(recovered.informal.buy, existing.informal.buy);
  assert.equal(recovered.informal.sell, existing.informal.sell);
  assert.deepEqual(recovered.fallbackFields, ['informal.buy', 'informal.sell']);

  assert.throws(() => buildPayload({ ...parsed, reference: null }, existing), /out of bounds/);
  assert.throws(
    () => buildPayload({ ...parsed, banking: { buy: 135, sell: 130, spread: -5, sellChange: {} } }, null),
    /below buy/
  );
});

test('updateHistory deduplicates by brhDate and caps length at 365', () => {
  const parsed = parseBrhHtml(fixtureHtml);
  const p1 = buildPayload(parsed, null, new Date('2026-12-21T12:00:00Z'));
  const p2 = buildPayload(parsed, p1, new Date('2026-12-22T12:00:00Z')); // same brhDate 2026-12-21

  let history = updateHistory([], p1);
  assert.equal(history.length, 1);
  history = updateHistory(history, p2);
  assert.equal(history.length, 1);
  assert.equal(history[0].brhDate, '2026-12-21');
  assert.equal(history[0].fetchedDate, 'Dec 22, 2026');
});

test('post-to-x deduplicates by BRH publication date and formats tweet cleanly', () => {
  const parsed = parseBrhHtml(fixtureHtml);
  const payload = buildPayload(parsed, null, new Date('2026-12-21T12:30:00Z'));

  assert.equal(publicationKey(payload), '2026-12-21');
  assert.equal(alreadyTweeted(payload), false);

  const tweeted = { ...payload, lastTweetedBrhDate: '2026-12-21', lastTweetedDate: 'Dec 21, 2026' };
  assert.equal(alreadyTweeted(tweeted), true);

  // Legacy payload without lastTweetedBrhDate still deduplicates when dates match
  const legacyTweeted = { ...payload, lastTweetedBrhDate: null, lastTweetedDate: 'Dec 21, 2026' };
  assert.equal(alreadyTweeted(legacyTweeted), true);

  const tweet = buildTweet(payload);
  assert.ok(tweet.includes('Dec 21, 2026'));
  assert.ok(tweet.includes('1 HTD = 5.00 HTG (Fixed)'));
  assert.ok(tweet.includes('Reference: 1 USD = 130.8622 HTG'));
  assert.ok(tweet.includes('Informal: 131.15 – 136.00 HTG'));
  assert.ok(tweet.length <= 280, `Tweet exceeded 280 chars: ${tweet.length}`);
});
