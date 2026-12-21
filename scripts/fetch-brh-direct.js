/**
 * BRH Daily Rates Scraper
 * Pulls from: https://www.brh.ht/taux-du-jour/
 * Extracts:
 *   1. Informal Market (Purchases, Sales, Spread)
 *   2. Banking Market (Purchases, Sales, Spread)
 *   3. Reference Rate (Taux de Référence)
 *   4. Average Acquisition Rate (AAR / TMA)
 *   5. BRH publication (value) date and day-over-day variations
 *
 * Writes htd-quote.json and htd-quote-history.json to the project root and
 * mirrors them into public/.
 *
 * Safety rules:
 *   - A quotation is only written when the reference rate was actually read
 *     from the live BRH page and is plausible. If BRH is unreachable or its
 *     layout changes, the previous files are left untouched (exit 0) so stale
 *     figures are never re-published under a new date.
 *   - Individual secondary figures that cannot be read fall back to the
 *     previous quotation and are listed in `fallbackFields`.
 */

const fs = require('fs');
const path = require('path');
const { parseBrhHtml, isPlausibleRate } = require('./lib/brh-parser');

const BRH_URL = 'https://www.brh.ht/taux-du-jour/';
const HTG_PER_HTD = 5.0;
const HISTORY_LIMIT = 365;
const TIME_ZONE = 'America/New_York';

const round = (value, digits) => Number.parseFloat(Number(value).toFixed(digits));

async function fetchWithRetry(url, retries = 3, backoffMs = 4000) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      console.log(`📡 [Attempt ${attempt}/${retries}] Fetching BRH daily rates from ${url}...`);
      const response = await fetch(url, {
        signal: AbortSignal.timeout(25000),
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
          'Accept-Language': 'fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7',
        },
      });

      if (response.ok) {
        const text = await response.text();
        if (text && text.length > 500) return text;
        console.warn(`[Attempt ${attempt}] BRH response was unusually small (${text ? text.length : 0} bytes).`);
      } else {
        console.warn(`[Attempt ${attempt}] BRH server responded with HTTP status ${response.status}`);
      }
    } catch (err) {
      console.warn(`[Attempt ${attempt}] Network error: ${err.message}`);
    }

    if (attempt < retries) {
      console.log(`⏳ Waiting ${backoffMs / 1000}s before next retry...`);
      await new Promise((r) => setTimeout(r, backoffMs));
      backoffMs *= 1.5;
    }
  }
  return null;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

/** `YYYY-MM-DD` for [date] in Eastern Time. */
function isoDateET(date) {
  return date.toLocaleDateString('en-CA', { timeZone: TIME_ZONE });
}

/** Merges a freshly parsed market row with the previous quotation where needed. */
function resolveMarket(name, parsed, previous, fallbackFields) {
  const pick = (field) => {
    if (isPlausibleRate(parsed[field])) return parsed[field];
    const prev = previous?.[field];
    if (isPlausibleRate(prev)) {
      fallbackFields.push(`${name}.${field}`);
      return prev;
    }
    return null;
  };
  const buy = pick('buy');
  const sell = pick('sell');
  if (buy === null || sell === null) {
    throw new Error(`Unable to determine ${name} market rates (buy=${buy}, sell=${sell}).`);
  }
  if (sell < buy) {
    throw new Error(`${name} market sell (${sell}) is below buy (${buy}); refusing to publish.`);
  }
  return { buy, sell };
}

/**
 * Builds the published quotation payload. Exported for tests.
 * @param {ReturnType<typeof parseBrhHtml>} parsed
 * @param {object|null} existingQuote
 * @param {Date} now
 */
function buildPayload(parsed, existingQuote, now = new Date()) {
  const reference = parsed.reference;
  if (!isPlausibleRate(reference)) {
    throw new Error(`Scraped reference rate missing or out of bounds: ${reference}`);
  }

  const fallbackFields = [];
  const banking = resolveMarket('banking', parsed.banking, existingQuote?.banking, fallbackFields);
  const informal = resolveMarket('informal', parsed.informal, existingQuote?.informal, fallbackFields);

  let aar = parsed.aar;
  if (!isPlausibleRate(aar)) {
    aar = existingQuote?.aar?.raw;
    if (isPlausibleRate(aar)) fallbackFields.push('aar');
    else aar = banking.sell;
  }

  const computeHtd = (htgRate) => ({
    htgPerUsd: round(htgRate, 4),
    htdInUsd: round(HTG_PER_HTD / htgRate, 4),
    usdInHtd: round(htgRate / HTG_PER_HTD, 2),
  });

  const displayDate = now.toLocaleDateString('en-US', {
    timeZone: TIME_ZONE,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
  const dayOfWeek = now.toLocaleDateString('en-US', { timeZone: TIME_ZONE, weekday: 'long' });
  const timeET = now.toLocaleTimeString('en-US', { timeZone: TIME_ZONE, hour: 'numeric', minute: '2-digit' });
  const fetchedAtET = `${dayOfWeek}, ${displayDate} at ${timeET} ET`;

  // BRH value date. A publication dated before today (ET) is the weekend or
  // holiday bulletin rather than a fresh daily publication.
  const todayIso = isoDateET(now);
  const brhDate = parsed.publication?.iso || todayIso;
  const brhDateLabel = parsed.publication?.label || displayDate;
  const isFresh = brhDate >= todayIso;

  const bankingSpread = round(banking.sell - banking.buy, 4);
  const bankingSpreadPct = round((bankingSpread / banking.sell) * 100, 2);
  const informalSpread = round(informal.sell - informal.buy, 4);
  const informalSpreadPct = round((informalSpread / informal.sell) * 100, 2);
  const spreadRatio = round(informalSpread / (bankingSpread || 1), 1);

  // Pre-computed conversion table (1, 10, 100, 1,000 HTD mental anchors)
  const conversionTable = [1, 10, 100, 1000].map((htd) => {
    const htg = htd * HTG_PER_HTD;
    const decimals = htd >= 10 ? 2 : 4;
    const usd = round(htg / reference, decimals);
    return {
      htd,
      htg,
      usd,
      htdLabel: `${htd.toLocaleString('en-US')} HTD`,
      htgLabel: `${htg.toLocaleString('en-US')} HTG`,
      usdLabel: `$${usd.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: 4 })} USD`,
    };
  });

  return {
    date: displayDate,
    day: dayOfWeek,
    fetchedAtET,
    brhDate,
    brhDateLabel,
    source: "Banque de la République d'Haïti (BRH)",
    sourceUrl: BRH_URL,
    updatedAt: now.toISOString(),
    liveScraped: true,
    fallbackFields,
    lastTweetedDate: existingQuote?.lastTweetedDate || null,
    lastTweetedBrhDate: existingQuote?.lastTweetedBrhDate || null,
    lastTweetId: existingQuote?.lastTweetId || null,
    status: {
      isFresh,
      badge: isFresh ? 'fresh' : 'bulletin',
      labels: {
        en: isFresh ? 'Live BRH Publication' : 'Latest Bulletin (Weekend/Holiday)',
        ht: isFresh ? 'Piblikasyon BRH an Dirèk' : 'Dènye Bilten (Wikenn/Ferye)',
      },
    },
    reference: {
      ...computeHtd(reference),
      raw: reference,
      usdPerHtd: round(HTG_PER_HTD / reference, 4),
      htdPerUsd: round(reference / HTG_PER_HTD, 2),
      dayChangePct: parsed.referenceChange?.dayPct ?? null,
      weekChangePct: parsed.referenceChange?.weekPct ?? null,
      yearChangePct: parsed.referenceChange?.yearPct ?? null,
    },
    htdInvariant: {
      peg: HTG_PER_HTD,
      htgPerHtd: HTG_PER_HTD,
      htdPerHtg: 1 / HTG_PER_HTD,
      usdPerHtd: round(HTG_PER_HTD / reference, 4),
      htdPerUsd: round(reference / HTG_PER_HTD, 2),
    },
    banking: {
      buy: banking.buy,
      sell: banking.sell,
      spread: bankingSpread,
      spreadPct: bankingSpreadPct,
      spreadPercent: bankingSpreadPct,
      sellDayChangePct: parsed.banking?.sellChange?.dayPct ?? null,
      ...computeHtd(banking.sell),
    },
    informal: {
      buy: informal.buy,
      sell: informal.sell,
      spread: informalSpread,
      spreadPct: informalSpreadPct,
      spreadPercent: informalSpreadPct,
      sellDayChangePct: parsed.informal?.sellChange?.dayPct ?? null,
      ...computeHtd(informal.sell),
    },
    aar: { ...computeHtd(aar), raw: aar, sell: aar, buy: null },
    tma: { ...computeHtd(aar), raw: aar, sell: aar, buy: null },
    bankingVolumeUsd: {
      buy: parsed.bankingVolumeUsd?.buy ?? null,
      sell: parsed.bankingVolumeUsd?.sell ?? null,
    },
    spreadComparison: {
      informalToBankingRatio: spreadRatio,
      ratioLabel: `${spreadRatio}x`,
      bankingSpreadHtg: bankingSpread,
      bankingSpreadPercent: bankingSpreadPct,
      informalSpreadHtg: informalSpread,
      informalSpreadPercent: informalSpreadPct,
    },
    conversionTable,
    i18n: {
      en: {
        badgeLive: 'Live BRH Publication',
        badgeBulletin: 'Latest Bulletin (Weekend/Holiday)',
        badgeCached: 'Using last cached rates',
        pageTitle: "Banque de la République d'Haïti (BRH) Daily Rates",
        pageSubtitle: 'Official foreign exchange benchmark and Haitian Dollar protocol conversion metrics',
        invariantTitle: 'Protocol Parity Rule — Fixed Forever',
        invariantRule: '1 HTD = 5.00 HTG (Fixed)',
        invariantExplainer:
          'This is the century-old monetary convention Haitians have used since 1912. It does not change.',
        impliedValueTitle: 'Implied US Dollar Purchasing Power',
        brhReference: 'BRH Reference Rate',
        bankingMarket: 'Commercial Banking Market',
        informalMarket: 'Unbanked Informal Cash Market (Street)',
        aar: 'Average Acquisition Rate (AAR / TMA)',
        buy: 'Buy',
        sell: 'Sell',
        spread: 'Spread',
        spreadNotice: `The informal cash market spread (${informalSpread.toFixed(2)} HTG) is ${spreadRatio}x wider than commercial banks.`,
        spreadTooltip: `Spread = Difference between Buy and Sell. Today the informal market spread is ${spreadRatio}x wider than commercial banks.`,
        conversionTitle: 'HTD Mental Math & Conversion Table',
        conversionSubtitle: 'Real-world purchasing power for street commerce and remittances (5 HTG = 1 HTD)',
        showConversionTable: 'Show conversion table',
        dataProvidedBy: 'Data provided by BRH',
        sources: 'Official Sources',
        legalDisclaimer:
          "Foreign exchange data is compiled directly from the Banque de la République d'Haïti (BRH) daily publications for informational purposes only. Haitian Dollar Inc. is an SEC CIK-registered fintech issuer (CIK 0001906040) and is not affiliated with or endorsed by the BRH. HTD is a digital unit of account fixed to 5 HTG by protocol invariant. This does not constitute financial, investment, or banking advice.",
      },
      ht: {
        badgeLive: 'Piblikasyon BRH an Dirèk',
        badgeBulletin: 'Dènye Bilten (Wikenn/Ferye)',
        badgeCached: 'Sèvi ak dènye to kach yo',
        pageTitle: 'To Echanj Chak Jou Bank Repiblik Ayiti (BRH)',
        pageSubtitle: 'To referans ofisyèl ak metrik konvèsyon pwotokòl Dola Ayisyen (HTD)',
        invariantTitle: 'Règ Parite Pwotokòl la — Fikse pou Tout Tan',
        invariantRule: '1 HTD = 5.00 HTG (Fikse)',
        invariantExplainer: 'Sa se konvansyon monetè Ayisyen ap itilize depi 1912. Li pa janm chanje.',
        impliedValueTitle: 'Valè an Dola Ameriken',
        brhReference: 'To Referans BRH',
        bankingMarket: 'Mache Bank Komèsyal',
        informalMarket: 'Mache Enfòmèl (Lari)',
        aar: 'To Mwayen Akizisyon (TMA)',
        buy: 'Achte',
        sell: 'Vann',
        spread: 'Ekara',
        spreadNotice: `Ekara mache enfòmèl la (${informalSpread.toFixed(2)} HTG) se ${spreadRatio} fwa pi laj pase bank komèsyal yo.`,
        spreadTooltip: `Ekara = Diferans ant Achte ak Vann. Jodi a ekara mache enfòmèl la ${spreadRatio} fwa pi laj pase bank komèsyal yo.`,
        conversionTitle: 'Kalkil Rapid & Tab Konvèsyon HTD',
        conversionSubtitle: 'Pouvwa acha reyèl pou komès nan lari ak transfè lajan (5 HTG = 1 HTD)',
        showConversionTable: 'Gade tab konvèsyon an',
        dataProvidedBy: 'Done yo soti dirèkteman nan BRH',
        sources: 'Sous ofisyèl',
        legalDisclaimer:
          'Done tochanj sa yo rasanble dirèkteman nan piblikasyon chak jou Bank Repiblik Ayiti (BRH) pou rezon enfòmasyon sèlman. Haitian Dollar Inc. se yon konpayi fintech ki anrejistre nan SEC (CIK 0001906040) epi li pa afilye ak BRH. HTD se yon inite kont dijital ki fikse a 5 HTG pa règ pwotokòl la. Sa a pa reprezante konsèy finansye, envestisman, oswa sèvis bankè.',
      },
    },
  };
}

/**
 * Inserts or replaces the history entry for the payload's BRH publication so
 * weekend re-reads of the same bulletin do not create duplicate data points.
 * Exported for tests.
 */
function updateHistory(history, payload) {
  const list = Array.isArray(history) ? history.slice() : [];
  const entry = {
    date: payload.brhDateLabel,
    brhDate: payload.brhDate,
    fetchedDate: payload.date,
    updatedAt: payload.updatedAt,
    reference: payload.reference.htgPerUsd,
    usdPerHtd: payload.reference.usdPerHtd,
    banking: {
      buy: payload.banking.buy,
      sell: payload.banking.sell,
      spread: payload.banking.spread,
      spreadPct: payload.banking.spreadPct,
    },
    informal: {
      buy: payload.informal.buy,
      sell: payload.informal.sell,
      spread: payload.informal.spread,
      spreadPct: payload.informal.spreadPct,
    },
    spreadRatio: payload.spreadComparison.informalToBankingRatio,
  };

  const idx = list.findIndex((h) =>
    h.brhDate ? h.brhDate === entry.brhDate : h.date === entry.date
  );
  if (idx >= 0) list[idx] = entry;
  else list.push(entry);

  return list.length > HISTORY_LIMIT ? list.slice(-HISTORY_LIMIT) : list;
}

async function main() {
  const projectRoot = path.join(__dirname, '..');
  const targets = [projectRoot, path.join(projectRoot, 'public')];
  const quotePath = path.join(projectRoot, 'htd-quote.json');
  const historyPath = path.join(projectRoot, 'htd-quote-history.json');

  const existingQuote = readJson(quotePath, null);
  const html = await fetchWithRetry(BRH_URL);
  const parsed = html ? parseBrhHtml(html) : null;

  if (!parsed || !isPlausibleRate(parsed.reference)) {
    const reason = html ? 'the reference rate could not be read from the page' : 'BRH was unreachable';
    if (existingQuote) {
      console.warn(`⚠️ Skipping update: ${reason}. Previous quotation (${existingQuote.date}) left untouched.`);
      return;
    }
    throw new Error(`No quotation available: ${reason} and no previous htd-quote.json exists.`);
  }

  const payload = buildPayload(parsed, existingQuote);
  const history = updateHistory(readJson(historyPath, []), payload);

  for (const dir of targets) {
    writeJson(path.join(dir, 'htd-quote.json'), payload);
    writeJson(path.join(dir, 'htd-quote-history.json'), history);
  }

  const { reference, banking, informal, spreadComparison: sc } = payload;
  console.log('\n==============================================');
  console.log(`✅ BRH RATES RECORDED (${payload.status.isFresh ? 'FRESH PUBLICATION' : 'WEEKEND/HOLIDAY BULLETIN'}):`);
  console.log('==============================================');
  console.log(`📅 Fetched: ${payload.fetchedAtET} · BRH value date: ${payload.brhDateLabel}`);
  console.log(`🏛️ Reference Rate: 1 USD = ${reference.raw.toFixed(4)} HTG (${reference.dayChangePct ?? '–'}% d/d)`);
  console.log(`🏦 Banking Market:  ${banking.buy.toFixed(4)} (buy) / ${banking.sell.toFixed(4)} (sell) [Spread: ${banking.spread.toFixed(4)} (${banking.spreadPct}%)]`);
  console.log(`🛒 Informal Market: ${informal.buy.toFixed(4)} (buy) / ${informal.sell.toFixed(4)} (sell) [Spread: ${informal.spread.toFixed(4)} (${informal.spreadPct}%)]`);
  console.log(`⚖️ Spread Ratio: Informal is ${sc.ratioLabel} wider than Banking`);
  console.log(`💰 1 HTD = 5 HTG = $${reference.usdPerHtd.toFixed(4)} USD (1 USD = ${reference.htdPerUsd.toFixed(2)} HTD)`);
  if (payload.fallbackFields.length) {
    console.warn(`⚠️ Fields carried over from previous quotation: ${payload.fallbackFields.join(', ')}`);
  }
  console.log('==============================================\n');
}

if (require.main === module) {
  main().catch((err) => {
    console.error('❌ Scraper failed:', err.message);
    process.exit(1);
  });
}

module.exports = { buildPayload, updateHistory };
