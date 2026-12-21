/**
 * Prints `key=value` lines describing htd-quote.json for GitHub Actions
 * ($GITHUB_OUTPUT). Usage: node scripts/quote-status.js [path]
 */

const fs = require('fs');
const path = require('path');
const { alreadyTweeted, publicationKey } = require('./post-to-x');

const file = process.argv[2] || path.join(__dirname, '..', 'htd-quote.json');

let quote = {};
try {
  quote = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch {
  // Missing or unreadable quote: report empty values.
}

const values = {
  date: quote.date || '',
  brh_date: publicationKey(quote) || '',
  ref: quote.reference?.raw ?? '',
  updated_at: quote.updatedAt || '',
  tweet_pending: quote.reference ? String(!alreadyTweeted(quote)) : 'false',
};

for (const [key, value] of Object.entries(values)) {
  console.log(`${key}=${value}`);
}
