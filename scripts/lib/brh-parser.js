/**
 * Pure parsing helpers for the BRH "Taux du jour" page.
 *
 * Kept free of network and filesystem access so the scraper logic can be
 * unit-tested against a saved fixture (see scripts/test/).
 */

const cheerio = require('cheerio');

const LABELS = {
  informal: ['MARCHE INFORMEL', 'INFORMAL MARKET'],
  banking: ['MARCHE BANCAIRE', 'BANKING MARKET'],
  reference: ['TAUX DE REFERENCE', 'REFERENCE RATE'],
  aar: ["TAUX MOYEN D'ACQUISITION", 'TAUX MOYEN D ACQUISITION', 'AVERAGE ACQUISITION', '(TMA)'],
  volume: ['TRANSACTION BANCAIRES', 'TRANSACTIONS BANCAIRES', 'BANKING TRANSACTIONS'],
};

const FRENCH_MONTHS = {
  JANVIER: 1, FEVRIER: 2, MARS: 3, AVRIL: 4, MAI: 5, JUIN: 6,
  JUILLET: 7, AOUT: 8, SEPTEMBRE: 9, OCTOBRE: 10, NOVEMBRE: 11, DECEMBRE: 12,
};

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Uppercases and strips diacritics so "Marché Bancaire" matches "MARCHE BANCAIRE". */
function normalizeLabel(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2019\u2018`]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
}

/**
 * Parses a numeric cell, tolerating "130.2834", "130,2834", " 130.8622 ",
 * "$22,031,793.63" and "0.08%". Returns null for "-" or empty cells.
 */
function parseNumber(text) {
  let s = String(text || '').replace(/[\s$%\u00a0]/g, '');
  if (!s || s === '-') return null;
  if (s.includes(',') && s.includes('.')) {
    s = s.replace(/,/g, '');
  } else if (s.includes(',')) {
    s = s.replace(',', '.');
  }
  const n = Number.parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

/** "21 Décembre 2026" → { iso: '2026-12-21', label: 'Dec 21, 2026' }. */
function parseFrenchDate(text) {
  const m = normalizeLabel(text).match(/(\d{1,2})\s+([A-Z]+)\s+(\d{4})/);
  if (!m) return null;
  const day = Number(m[1]);
  const month = FRENCH_MONTHS[m[2]];
  const year = Number(m[3]);
  if (!month || day < 1 || day > 31) return null;
  const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { iso, label: `${SHORT_MONTHS[month - 1]} ${day}, ${year}` };
}

/**
 * Extracts every figure the site publishes from the BRH HTML.
 * Fields that cannot be found are returned as null; the caller decides
 * whether a partial read is acceptable.
 */
function parseBrhHtml(html) {
  const $ = cheerio.load(html || '');
  const rows = [];
  $('table tr').each((_, row) => {
    const cells = $(row).find('td, th').map((__, c) => $(c).text()).get();
    if (cells.length) rows.push({ label: normalizeLabel(cells[0]), cells });
  });

  const findIndex = (labels) =>
    rows.findIndex((r) => labels.some((l) => r.label.includes(normalizeLabel(l))));

  const cell = (idx, col) => (idx >= 0 ? parseNumber(rows[idx].cells[col]) : null);

  /**
   * Percentage changes from the "Variation / Jour précédent" (etc.) rows that
   * sit directly under a headline row. [col] selects the value column
   * (1 = buy / reference, 2 = sell).
   */
  const variations = (idx, col) => {
    const out = { dayPct: null, weekPct: null, yearPct: null };
    if (idx < 0) return out;
    for (let i = idx + 1; i < rows.length && rows[i].label.startsWith('VARIATION'); i++) {
      const value = parseNumber(rows[i].cells[col]);
      if (rows[i].label.includes('JOUR')) out.dayPct = value;
      else if (rows[i].label.includes('SEMAINE')) out.weekPct = value;
      else if (rows[i].label.includes('ANNEE')) out.yearPct = value;
    }
    return out;
  };

  const informalIdx = findIndex(LABELS.informal);
  const bankingIdx = findIndex(LABELS.banking);
  const referenceIdx = findIndex(LABELS.reference);
  const aarIdx = findIndex(LABELS.aar);
  const volumeIdx = findIndex(LABELS.volume);

  // "Taux du Jour : 21 Décembre 2026" — prefer the page's title element, then
  // fall back to any element whose own text carries the heading.
  let publication = null;
  for (const selector of ['.man-title', 'h1, h2, h3, h4, div, p, span']) {
    $(selector).each((_, el) => {
      if (publication) return;
      const text = $(el).clone().children().remove().end().text();
      if (/TAUX DU JOUR/i.test(text)) publication = parseFrenchDate(text);
    });
    if (publication) break;
  }

  return {
    publication,
    informal: {
      buy: cell(informalIdx, 1),
      sell: cell(informalIdx, 2),
      spread: cell(informalIdx, 3),
      sellChange: variations(informalIdx, 2),
    },
    banking: {
      buy: cell(bankingIdx, 1),
      sell: cell(bankingIdx, 2),
      spread: cell(bankingIdx, 3),
      sellChange: variations(bankingIdx, 2),
    },
    reference: cell(referenceIdx, 1),
    referenceChange: variations(referenceIdx, 1),
    aar: cell(aarIdx, 2) ?? cell(aarIdx, 1),
    bankingVolumeUsd: {
      buy: cell(volumeIdx, 1),
      sell: cell(volumeIdx, 2),
    },
  };
}

/** Whether [rate] is a plausible gourdes-per-USD figure (rejects unit errors). */
function isPlausibleRate(rate) {
  return typeof rate === 'number' && Number.isFinite(rate) && rate >= 50 && rate <= 2000;
}

module.exports = {
  normalizeLabel,
  parseNumber,
  parseFrenchDate,
  parseBrhHtml,
  isPlausibleRate,
};
