/**
 * Automated X (Twitter) Rate Publisher
 * Posts daily BRH rates and HTD conversion metrics to X — at most once per
 * BRH publication, so weekend re-reads of the same bulletin are not re-posted.
 */

const fs = require('fs');
const path = require('path');

/** The BRH publication a quotation represents (falls back to the fetch date). */
function publicationKey(quote) {
  return quote.brhDate || quote.date || null;
}

/** Whether this quotation's BRH publication has already been posted. */
function alreadyTweeted(quote) {
  if (quote.lastTweetedBrhDate) return quote.lastTweetedBrhDate === publicationKey(quote);
  // Legacy payloads only recorded the fetch date of the last tweet.
  return Boolean(quote.lastTweetedDate) && quote.lastTweetedDate === (quote.brhDateLabel || quote.date);
}

const fmt = (value, digits) => (typeof value === 'number' ? value.toFixed(digits) : value);

/** Builds the tweet text. Exported for tests. */
function buildTweet(quote) {
  const lines = [
    `🇭🇹 Haitian Dollar Daily (${quote.brhDateLabel || quote.date})`,
    '',
    '1 HTD = 5.00 HTG (Fixed)',
    `1 HTD ≈ $${fmt(quote.reference.htdInUsd, 4)} USD`,
    '',
    `Reference: 1 USD = ${fmt(quote.reference.htgPerUsd, 4)} HTG`,
    `Banking: ${fmt(quote.banking.buy, 4)} – ${fmt(quote.banking.sell, 4)} HTG`,
  ];

  if (quote.informal?.buy && quote.informal?.sell) {
    lines.push(`Informal: ${fmt(quote.informal.buy, 2)} – ${fmt(quote.informal.sell, 2)} HTG`);
  }

  lines.push('', 'https://haitiandollar.com/rates', '', '#Haiti #HTD #HaitianDollar #HTG #Gourde #Diaspora');
  return lines.join('\n');
}

async function postRateToX() {
  const consumerKey = process.env.X_CONSUMER_KEY;
  const consumerSecret = process.env.X_CONSUMER_SECRET;
  const accessToken = process.env.X_ACCESS_TOKEN;
  const accessTokenSecret = process.env.X_ACCESS_TOKEN_SECRET;

  if (!consumerKey || !consumerSecret || !accessToken || !accessTokenSecret) {
    console.warn('⚠️ Missing X OAuth 1.0a credentials in environment variables (X_CONSUMER_KEY, X_CONSUMER_SECRET, X_ACCESS_TOKEN, X_ACCESS_TOKEN_SECRET).');
    console.warn('Skipping X post.');
    return;
  }

  const projectRoot = path.join(__dirname, '..');
  const quotePath = path.join(projectRoot, 'htd-quote.json');

  if (!fs.existsSync(quotePath)) {
    throw new Error(`Quote file not found at: ${quotePath}`);
  }

  const quote = JSON.parse(fs.readFileSync(quotePath, 'utf8'));

  if (alreadyTweeted(quote)) {
    console.log(`ℹ️ BRH publication ${publicationKey(quote)} has already been posted to X (Tweet ID: ${quote.lastTweetId || 'recorded'}). Skipping.`);
    return;
  }

  const tweetText = buildTweet(quote);
  console.log('📝 Preparing tweet:\n' + tweetText);

  const { TwitterApi } = require('twitter-api-v2');
  const client = new TwitterApi({
    appKey: consumerKey.trim(),
    appSecret: consumerSecret.trim(),
    accessToken: accessToken.trim(),
    accessSecret: accessTokenSecret.trim(),
  });

  const saveUpdatedQuote = (tweetId) => {
    quote.lastTweetedDate = quote.date;
    quote.lastTweetedBrhDate = publicationKey(quote);
    if (tweetId) quote.lastTweetId = tweetId;
    const json = JSON.stringify(quote, null, 2) + '\n';
    fs.writeFileSync(quotePath, json);
    const publicQuotePath = path.join(projectRoot, 'public', 'htd-quote.json');
    if (fs.existsSync(path.dirname(publicQuotePath))) {
      fs.writeFileSync(publicQuotePath, json);
    }
  };

  try {
    const response = await client.readWrite.v2.tweet(tweetText);
    const tweetId = response?.data?.id || null;
    console.log('✅ Tweet posted successfully to X!' + (tweetId ? ` Tweet ID: ${tweetId}` : ''));
    saveUpdatedQuote(tweetId);
  } catch (err) {
    const errMsg = [err.message || '', err.data?.title || '', err.data?.detail || '', JSON.stringify(err.data || '')]
      .join(' ')
      .toLowerCase();

    if (errMsg.includes('duplicate')) {
      console.log('ℹ️ This daily quotation has already been posted to X. Skipping duplicate tweet.');
      saveUpdatedQuote();
      return;
    }

    console.error('⚠️ Failed to post tweet to X:');
    if (err.data) {
      console.error(JSON.stringify(err.data, null, 2));
      if (err.code === 402 || err.data.title === 'Payment Required' || err.data.detail === 'credits depleted') {
        console.error('\n👉 X API NOTICE (402 Payment Required):');
        console.error('Your X Developer account has run out of prepaid API credits.');
        console.error('Log in to https://developer.x.com/ and check Billing / Credits to replenish your balance.\n');
      }
    } else {
      console.error(err.message || err);
    }
    throw err;
  }
}

if (require.main === module) {
  postRateToX().catch((err) => {
    console.error('Process exiting with error:', err.message);
    process.exit(1);
  });
}

module.exports = { alreadyTweeted, buildTweet, publicationKey };
