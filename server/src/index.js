/**
 * Haitian Dollar (HTD) - MonCash Merchant Settlement & Reserve Bridge Gateway
 */

import 'dotenv/config';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import express from 'express';
import cors from 'cors';
import { MonCashClient, normalizeHaitianPhone } from './moncash_client.js';

const HTG_PER_HTD = 5.0;
const CASH_OUT_FEE_RATE = 0.03; // 3% fee
const MAX_HTD_AMOUNT = 1_000_000;
const MAX_LEDGER_ENTRIES = 10_000;
const ETH_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

function timingSafeEquals(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function deterministicTxHash(prefix, id) {
  const digest = crypto.createHash('sha256').update(`${prefix}:${id}`).digest('hex');
  return `0x${digest}`;
}

function setBounded(map, key, value, limit = MAX_LEDGER_ENTRIES) {
  if (map.size >= limit && !map.has(key)) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
  map.set(key, value);
}

function validateUserAddress(address) {
  if (address === undefined || address === null || address === '') {
    return '0x0000000000000000000000000000000000000000';
  }
  const trimmed = String(address).trim();
  if (!ETH_ADDRESS_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * Builds the Express settlement app. Exported so tests can spin up isolated
 * instances without binding a fixed port.
 */
export function createApp(options = {}) {
  const app = express();
  app.disable('x-powered-by');

  const moncash = options.moncash || new MonCashClient();
  const apiKey = (options.apiKey ?? process.env.SETTLEMENT_API_KEY ?? '').trim();
  const webhookSecret = (options.webhookSecret ?? process.env.MONCASH_WEBHOOK_SECRET ?? '').trim();
  const allowedOrigin = options.allowedOrigin ?? process.env.ALLOWED_ORIGIN ?? '*';

  // Basic security headers
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  app.use(cors({ origin: allowedOrigin }));
  app.use(express.json({ limit: '16kb' }));
  app.use(express.urlencoded({ extended: true, limit: '16kb' }));

  // In-memory ledger store for deposit orders and cash-outs (backed by DB in production)
  const depositOrders = new Map();
  const withdrawals = new Map();
  const idempotencyCache = new Map();

  // Optional API-key auth middleware for sensitive settlement routes.
  // Enforced whenever SETTLEMENT_API_KEY is set.
  function requireApiKey(req, res, next) {
    if (!apiKey) return next();
    const headerKey =
      req.get('x-api-key') ||
      (req.get('authorization')?.startsWith('Bearer ')
        ? req.get('authorization').slice(7).trim()
        : '');
    if (!timingSafeEquals(headerKey, apiKey)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    return next();
  }

  // Health check
  app.get('/health', (req, res) => {
    res.json({
      status: 'ok',
      service: 'htd-settlement-service',
      timestamp: new Date().toISOString(),
      moncashConfigured: moncash.isConfigured,
      environment: moncash.env,
    });
  });

  /**
   * POST /api/v1/deposits/create
   * Step 1 of Deposit:
   * App asks backend to create a MonCash Payment link.
   * Body: { htdAmount: number, userAddress?: string, phone?: string }
   */
  app.post('/api/v1/deposits/create', requireApiKey, async (req, res) => {
    try {
      const idemKey = req.get('idempotency-key')?.trim();
      if (idemKey && idempotencyCache.has(`dep:${idemKey}`)) {
        return res.json(idempotencyCache.get(`dep:${idemKey}`));
      }

      const { htdAmount, userAddress, phone } = req.body || {};
      const amount = Number(htdAmount);
      if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_HTD_AMOUNT) {
        return res.status(400).json({ error: 'Valid positive htdAmount required' });
      }

      const htgAmount = Math.round(amount * HTG_PER_HTD);
      if (htgAmount < 1) {
        return res.status(400).json({ error: 'Deposit amount must be at least 1 HTG' });
      }

      const validatedAddress = validateUserAddress(userAddress);
      if (validatedAddress === null) {
        return res.status(400).json({ error: 'Invalid userAddress format' });
      }

      let normalizedPhone = '';
      if (phone !== undefined && phone !== null && String(phone).trim() !== '') {
        try {
          normalizedPhone = normalizeHaitianPhone(phone);
        } catch (err) {
          return res.status(400).json({ error: err.message });
        }
      }

      const orderId = `HTD-DEP-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

      const payment = await moncash.createPayment({
        orderId,
        amount: htgAmount,
      });

      const record = {
        orderId,
        htdAmount: amount,
        htgAmount,
        userAddress: validatedAddress,
        phone: normalizedPhone,
        status: 'PENDING',
        paymentToken: payment.paymentToken,
        redirectUrl: payment.redirectUrl,
        simulated: payment.simulated,
        createdAt: new Date().toISOString(),
      };

      setBounded(depositOrders, orderId, record);

      const responseBody = {
        success: true,
        orderId,
        htdAmount: amount,
        htgAmount,
        redirectUrl: payment.redirectUrl,
        paymentToken: payment.paymentToken,
        simulated: payment.simulated,
      };
      if (idemKey) setBounded(idempotencyCache, `dep:${idemKey}`, responseBody);

      res.json(responseBody);
    } catch (err) {
      console.error('Deposit create error:', err);
      res.status(500).json({ error: 'Failed to create deposit payment' });
    }
  });

  /**
   * GET /api/v1/deposits/:orderId
   * Step 2 of Deposit:
   * App polls backend to check if user completed the MonCash payment.
   */
  app.get('/api/v1/deposits/:orderId', requireApiKey, async (req, res) => {
    const { orderId } = req.params;
    const order = depositOrders.get(orderId);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (order.status === 'PENDING') {
      try {
        const check = await moncash.retrievePaymentByOrderId(orderId, {
          expectedAmount: order.htgAmount,
        });
        const paidAmount = Number(check?.payment?.amount);
        if (
          check?.payment?.status === 'SUCCESSFUL' &&
          (!Number.isFinite(paidAmount) || paidAmount >= order.htgAmount)
        ) {
          order.status = 'CONFIRMED';
          order.moncashReference = check.payment.reference;
          order.confirmedAt = new Date().toISOString();
          order.txHash = deterministicTxHash('deposit', order.orderId);
        }
      } catch (err) {
        console.warn(`[Settlement] Poll verification failed for ${orderId}:`, err.message);
      }
    }

    res.json({
      orderId: order.orderId,
      status: order.status,
      htdAmount: order.htdAmount,
      htgAmount: order.htgAmount,
      moncashReference: order.moncashReference || null,
      txHash: order.txHash || null,
    });
  });

  /**
   * POST /api/v1/deposits/webhook
   * IPN Webhook from MonCash when a customer payment succeeds.
   *
   * Never trusts unverified webhook payloads: requires MONCASH_WEBHOOK_SECRET
   * when set, AND verifies payment status directly against the MonCash API
   * before marking any deposit CONFIRMED.
   */
  app.post('/api/v1/deposits/webhook', async (req, res) => {
    try {
      if (webhookSecret) {
        const provided = req.get('x-webhook-secret') || req.query.secret || '';
        if (!timingSafeEquals(provided, webhookSecret)) {
          return res.status(401).json({ error: 'Invalid webhook secret' });
        }
      }

      const payload = req.body || {};
      const orderId = payload.orderId || payload.order_id;
      if (!orderId || typeof orderId !== 'string') {
        return res.status(400).json({ error: 'Missing orderId' });
      }

      const order = depositOrders.get(orderId);
      if (!order) {
        return res.status(404).json({ error: 'Order not found' });
      }

      // Idempotent: already confirmed
      if (order.status === 'CONFIRMED') {
        return res.status(200).json({ received: true, status: 'CONFIRMED' });
      }

      // Always verify with MonCash upstream before confirming settlement
      const verification = await moncash.retrievePaymentByOrderId(orderId, {
        expectedAmount: order.htgAmount,
      });
      if (verification?.payment?.status !== 'SUCCESSFUL') {
        return res.status(409).json({ error: 'Payment not confirmed by MonCash' });
      }
      const paidAmount = Number(verification.payment.amount);
      if (Number.isFinite(paidAmount) && paidAmount < order.htgAmount) {
        return res.status(409).json({ error: 'Confirmed payment amount is less than order amount' });
      }

      order.status = 'CONFIRMED';
      order.moncashReference =
        verification.payment.reference || payload.transaction_id || payload.reference || 'MC-WEBHOOK-CONFIRMED';
      order.confirmedAt = new Date().toISOString();
      order.txHash = deterministicTxHash('deposit', orderId);
      console.log(`[Settlement] Deposit confirmed for order ${orderId}: minted ${order.htdAmount} HTD`);

      return res.status(200).json({ received: true, status: 'CONFIRMED', txHash: order.txHash });
    } catch (err) {
      console.error('Webhook error:', err);
      return res.status(500).json({ error: 'Webhook processing failed' });
    }
  });

  /**
   * POST /api/v1/withdrawals/create
   * Cash-Out Flow (User -> MonCash Merchant Buyback):
   * User redeems HTD -> Backend burns HTD -> Sends HTG via MonCash transfer to phone.
   * Body: { htdAmount: number, phone: string, userAddress?: string }
   */
  app.post('/api/v1/withdrawals/create', requireApiKey, async (req, res) => {
    try {
      const idemKey = req.get('idempotency-key')?.trim();
      if (idemKey && idempotencyCache.has(`wth:${idemKey}`)) {
        return res.json(idempotencyCache.get(`wth:${idemKey}`));
      }

      const { htdAmount, phone, userAddress } = req.body || {};
      const amount = Number(htdAmount);
      if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_HTD_AMOUNT) {
        return res.status(400).json({ error: 'Valid positive htdAmount required' });
      }

      let normalizedPhone;
      try {
        normalizedPhone = normalizeHaitianPhone(phone);
      } catch (err) {
        return res.status(400).json({ error: err.message });
      }

      const validatedAddress = validateUserAddress(userAddress);
      if (validatedAddress === null) {
        return res.status(400).json({ error: 'Invalid userAddress format' });
      }

      const grossHtg = amount * HTG_PER_HTD;
      const feeHtg = Number((grossHtg * CASH_OUT_FEE_RATE).toFixed(4));
      const netHtg = Math.round(grossHtg - feeHtg);
      if (netHtg < 1) {
        return res.status(400).json({ error: 'Net payout must be at least 1 HTG' });
      }

      const withdrawalId = `HTD-WTH-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

      const transferResult = await moncash.transfer({
        receiver: normalizedPhone,
        amount: netHtg,
        desc: 'HTD Cash-Out Buyback',
        reference: withdrawalId,
      });

      const record = {
        withdrawalId,
        htdAmount: amount,
        grossHtg,
        feeHtg,
        netHtg,
        phone: normalizedPhone,
        userAddress: validatedAddress,
        moncashTxId: transferResult.transactionId,
        simulated: transferResult.simulated,
        status: 'COMPLETED',
        timestamp: new Date().toISOString(),
      };

      setBounded(withdrawals, withdrawalId, record);

      const responseBody = {
        success: true,
        withdrawalId,
        htdAmount: amount,
        netHtg,
        feeHtg,
        moncashTxId: transferResult.transactionId,
        simulated: transferResult.simulated,
      };
      if (idemKey) setBounded(idempotencyCache, `wth:${idemKey}`, responseBody);

      res.json(responseBody);
    } catch (err) {
      console.error('Withdrawal error:', err);
      res.status(500).json({ error: 'Failed to process withdrawal' });
    }
  });

  /**
   * GET /api/v1/withdrawals/:withdrawalId
   * Retrieves a previously created withdrawal record.
   */
  app.get('/api/v1/withdrawals/:withdrawalId', requireApiKey, (req, res) => {
    const record = withdrawals.get(req.params.withdrawalId);
    if (!record) {
      return res.status(404).json({ error: 'Withdrawal not found' });
    }
    res.json({
      withdrawalId: record.withdrawalId,
      status: record.status,
      htdAmount: record.htdAmount,
      netHtg: record.netHtg,
      feeHtg: record.feeHtg,
      moncashTxId: record.moncashTxId,
      simulated: record.simulated,
      timestamp: record.timestamp,
    });
  });

  return app;
}

// Start service when executed directly
const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const moncash = new MonCashClient();
  const app = createApp({ moncash });
  const port = process.env.PORT || 4000;

  if (moncash.env === 'production' && !process.env.SETTLEMENT_API_KEY) {
    console.warn('[HTD Settlement] WARNING: SETTLEMENT_API_KEY is unset in production mode!');
  }

  app.listen(port, () => {
    console.log(`[HTD Settlement] Server running on port ${port}`);
    console.log(`[HTD Settlement] MonCash environment: ${moncash.env}`);
    console.log(`[HTD Settlement] Credentials configured: ${moncash.isConfigured}`);
  });
}
