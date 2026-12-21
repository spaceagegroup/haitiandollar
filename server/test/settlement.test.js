import test from 'node:test';
import assert from 'node:assert/strict';
import { MonCashClient, normalizeHaitianPhone } from '../src/moncash_client.js';
import { createApp } from '../src/index.js';

async function withServer(options, fn) {
  const app = createApp(options);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('normalizeHaitianPhone validates 8-digit Haitian numbers with or without +509', () => {
  assert.equal(normalizeHaitianPhone('3712 3456'), '50937123456');
  assert.equal(normalizeHaitianPhone('+509 4412-3456'), '50944123456');
  assert.equal(normalizeHaitianPhone('50955123456'), '50955123456');
  assert.throws(() => normalizeHaitianPhone('27123456'));
  assert.throws(() => normalizeHaitianPhone('12345'));
});

test('MonCashClient simulation mode when unconfigured', async () => {
  const client = new MonCashClient({ clientId: '', clientSecret: '', env: 'sandbox' });
  assert.equal(client.isConfigured, false);

  const payment = await client.createPayment({ orderId: 'TEST-ORD-1', amount: 500 });
  assert.equal(payment.simulated, true);
  assert.ok(payment.redirectUrl.includes('sandbox.moncashbutton.digicelgroup.com'));
  assert.ok(payment.paymentToken.startsWith('sim_token_'));

  const check = await client.retrievePaymentByOrderId('TEST-ORD-1', { expectedAmount: 500 });
  assert.equal(check.simulated, true);
  assert.equal(check.payment.status, 'SUCCESSFUL');
  assert.equal(check.payment.amount, 500);

  const transfer = await client.transfer({
    receiver: '37123456',
    amount: 485,
    reference: 'TEST-WTH-1',
  });
  assert.equal(transfer.success, true);
  assert.equal(transfer.simulated, true);
  assert.equal(transfer.receiver, '50937123456');
  assert.ok(transfer.transactionId.startsWith('MC-TXN-'));
});

test('MonCashClient deduplicates concurrent OAuth token requests', async () => {
  let tokenCalls = 0;
  const mockFetch = async () => {
    tokenCalls += 1;
    await new Promise((r) => setTimeout(r, 20));
    return {
      ok: true,
      json: async () => ({ access_token: 'tok-123', expires_in: 3600 }),
    };
  };

  const client = new MonCashClient({
    clientId: 'real-id',
    clientSecret: 'real-secret',
    env: 'sandbox',
    fetch: mockFetch,
  });
  assert.equal(client.isConfigured, true);

  const [t1, t2, t3] = await Promise.all([
    client.getAccessToken(),
    client.getAccessToken(),
    client.getAccessToken(),
  ]);
  assert.equal(t1, 'tok-123');
  assert.equal(t2, 'tok-123');
  assert.equal(t3, 'tok-123');
  assert.equal(tokenCalls, 1);
});

test('Settlement API enforces API key, validates inputs, verifies webhooks, and supports idempotency', async () => {
  const moncash = new MonCashClient({ clientId: '', clientSecret: '', env: 'sandbox' });
  const apiKey = 'test-settlement-key-123';
  const webhookSecret = 'test-webhook-secret-456';

  await withServer({ moncash, apiKey, webhookSecret }, async (baseUrl) => {
    // 1. Health endpoint is public and sets security headers
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(health.headers.get('x-frame-options'), 'DENY');
    assert.equal(health.headers.get('x-powered-by'), null);

    // 2. Unauthenticated deposit is rejected when API key is configured
    const unauth = await fetch(`${baseUrl}/api/v1/deposits/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ htdAmount: 100 }),
    });
    assert.equal(unauth.status, 401);

    // 3. Invalid amount / address rejected
    const badAddr = await fetch(`${baseUrl}/api/v1/deposits/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify({ htdAmount: 100, userAddress: 'not-an-address' }),
    });
    assert.equal(badAddr.status, 400);

    // 4. Deposit creation with idempotency key returns same order on retry
    const dep1 = await fetch(`${baseUrl}/api/v1/deposits/create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'idempotency-key': 'idem-dep-1',
      },
      body: JSON.stringify({ htdAmount: 100, phone: '37123456' }),
    });
    assert.equal(dep1.status, 200);
    const depBody1 = await dep1.json();
    assert.equal(depBody1.htgAmount, 500);

    const dep2 = await fetch(`${baseUrl}/api/v1/deposits/create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'idempotency-key': 'idem-dep-1',
      },
      body: JSON.stringify({ htdAmount: 100, phone: '37123456' }),
    });
    const depBody2 = await dep2.json();
    assert.equal(depBody2.orderId, depBody1.orderId);

    // 5. Webhook rejects wrong secret, confirms with valid secret & produces valid 0x + 64 hex txHash
    const badHook = await fetch(`${baseUrl}/api/v1/deposits/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-secret': 'wrong' },
      body: JSON.stringify({ orderId: depBody1.orderId }),
    });
    assert.equal(badHook.status, 401);

    const goodHook = await fetch(`${baseUrl}/api/v1/deposits/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-secret': webhookSecret },
      body: JSON.stringify({ orderId: depBody1.orderId }),
    });
    assert.equal(goodHook.status, 200);
    const hookBody = await goodHook.json();
    assert.equal(hookBody.status, 'CONFIRMED');
    assert.match(hookBody.txHash, /^0x[0-9a-f]{64}$/);

    // 6. Withdrawal validates phone, calculates 3% fee (100 HTD -> 485 HTG), supports GET & idempotency
    const badPhone = await fetch(`${baseUrl}/api/v1/withdrawals/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify({ htdAmount: 100, phone: '12345678' }),
    });
    assert.equal(badPhone.status, 400);

    const wth1 = await fetch(`${baseUrl}/api/v1/withdrawals/create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'idempotency-key': 'idem-wth-1',
      },
      body: JSON.stringify({ htdAmount: 100, phone: '+509 3712 3456' }),
    });
    assert.equal(wth1.status, 200);
    const wthBody1 = await wth1.json();
    assert.equal(wthBody1.netHtg, 485);
    assert.equal(wthBody1.feeHtg, 15);

    const wthLookup = await fetch(`${baseUrl}/api/v1/withdrawals/${wthBody1.withdrawalId}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    assert.equal(wthLookup.status, 200);
    const wthLookupBody = await wthLookup.json();
    assert.equal(wthLookupBody.status, 'COMPLETED');
  });
});
