/**
 * Haitian Dollar (HTD) - Digicel MonCash Merchant API Client
 *
 * Supports Sandbox and Production environments.
 * If credentials are unset or placeholders, operates in local simulation mode
 * to allow development and offline testing.
 */

import crypto from 'node:crypto';

const SANDBOX_BASE = 'https://sandbox.moncashbutton.digicelgroup.com/Api';
const PRODUCTION_BASE = 'https://moncashbutton.digicelgroup.com/Api';

const SANDBOX_GATEWAY =
  'https://sandbox.moncashbutton.digicelgroup.com/Moncash-middleware/Payment/Redirect?token=';
const PRODUCTION_GATEWAY =
  'https://moncashbutton.digicelgroup.com/Moncash-middleware/Payment/Redirect?token=';

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * Normalizes a Haitian mobile number to `509XXXXXXXX` (11 digits).
 * Rejects numbers that are not 8-digit Haitian mobile numbers (prefixes 3, 4, 5).
 */
export function normalizeHaitianPhone(raw) {
  let digits = String(raw || '').replace(/[^0-9]/g, '');
  if (digits.length === 11 && digits.startsWith('509')) {
    digits = digits.slice(3);
  }
  if (!/^[345]\d{7}$/.test(digits)) {
    throw new Error('Valid 8-digit Haitian mobile number required (prefix 3, 4, or 5)');
  }
  return `509${digits}`;
}

export class MonCashClient {
  constructor(config = {}) {
    this.clientId = (config.clientId ?? process.env.MONCASH_CLIENT_ID ?? '').trim();
    this.clientSecret = (config.clientSecret ?? process.env.MONCASH_CLIENT_SECRET ?? '').trim();
    this.env = (config.env ?? process.env.MONCASH_ENV ?? 'sandbox').toLowerCase();
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this._fetch = config.fetch ?? globalThis.fetch;

    this.baseUrl = this.env === 'production' ? PRODUCTION_BASE : SANDBOX_BASE;
    this.gatewayUrl = this.env === 'production' ? PRODUCTION_GATEWAY : SANDBOX_GATEWAY;

    this._cachedToken = null;
    this._tokenExpiresAt = 0;
    this._tokenPromise = null;
  }

  get isConfigured() {
    return (
      Boolean(this.clientId) &&
      Boolean(this.clientSecret) &&
      !this.clientId.includes('REDACTED') &&
      !this.clientSecret.includes('REDACTED') &&
      !this.clientId.includes('YOUR_') &&
      !this.clientSecret.includes('YOUR_')
    );
  }

  /**
   * Fetches or reuses cached OAuth Bearer token using HTTP Basic auth.
   * Concurrent callers share a single in-flight token request.
   */
  async getAccessToken() {
    if (!this.isConfigured) {
      return `simulated_oauth_token_${Date.now()}`;
    }

    const now = Date.now();
    if (this._cachedToken && now < this._tokenExpiresAt - 30_000) {
      return this._cachedToken;
    }

    if (this._tokenPromise) {
      return this._tokenPromise;
    }

    this._tokenPromise = (async () => {
      const authHeader =
        'Basic ' + Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64');
      const response = await this._fetch(`${this.baseUrl}/oauth/token`, {
        method: 'POST',
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: {
          Accept: 'application/json',
          Authorization: authHeader,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'grant_type=client_credentials',
      });

      if (!response.ok) {
        const errText = await response.text();
        throw new Error(`MonCash OAuth error (${response.status}): ${errText}`);
      }

      const data = await response.json();
      if (!data.access_token) {
        throw new Error('MonCash OAuth response missing access_token');
      }
      this._cachedToken = data.access_token;
      const expiresInMs = (Number(data.expires_in) || 3600) * 1000;
      this._tokenExpiresAt = Date.now() + expiresInMs;

      return this._cachedToken;
    })();

    try {
      return await this._tokenPromise;
    } finally {
      this._tokenPromise = null;
    }
  }

  /**
   * Creates a payment order link for user deposit.
   * User pays HTG to MonCash Merchant Account.
   */
  async createPayment({ orderId, amount }) {
    const roundedAmount = Math.round(Number(amount));
    if (!orderId || !Number.isFinite(roundedAmount) || roundedAmount <= 0) {
      throw new Error('Valid orderId and positive amount required');
    }

    if (!this.isConfigured) {
      const simulatedToken = `sim_token_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      return {
        paymentToken: simulatedToken,
        redirectUrl: `${this.gatewayUrl}${simulatedToken}`,
        orderId,
        simulated: true,
      };
    }

    const token = await this.getAccessToken();
    const response = await this._fetch(`${this.baseUrl}/v1/CreatePayment`, {
      method: 'POST',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        orderId,
        amount: roundedAmount,
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`MonCash CreatePayment error (${response.status}): ${errText}`);
    }

    const data = await response.json();
    const paymentToken = data.payment_token?.token || data.token;
    if (!paymentToken) {
      throw new Error('MonCash CreatePayment response missing payment token');
    }
    return {
      paymentToken,
      redirectUrl: `${this.gatewayUrl}${encodeURIComponent(paymentToken)}`,
      orderId,
      simulated: false,
    };
  }

  /**
   * Retrieves payment status by order ID.
   */
  async retrievePaymentByOrderId(orderId, { expectedAmount } = {}) {
    if (!orderId) {
      throw new Error('orderId is required');
    }

    if (!this.isConfigured) {
      return {
        status: 200,
        payment: {
          reference: `MC-SIM-DEP-${orderId}`,
          orderId,
          amount: expectedAmount ?? 500,
          status: 'SUCCESSFUL',
          date: new Date().toISOString(),
        },
        simulated: true,
      };
    }

    const token = await this.getAccessToken();
    const response = await this._fetch(`${this.baseUrl}/v1/RetrieveOrderPayment`, {
      method: 'POST',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ orderId }),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`MonCash RetrieveOrderPayment error (${response.status}): ${errText}`);
    }

    const data = await response.json();
    return { ...data, simulated: false };
  }

  /**
   * Performs an outbound transfer (Cash-out / Buyback) from Merchant Reserve to User's phone.
   */
  async transfer({ receiver, amount, desc = 'HTD Cash-Out', reference }) {
    const phone = normalizeHaitianPhone(receiver);
    const roundedAmount = Math.round(Number(amount));
    if (!Number.isFinite(roundedAmount) || roundedAmount <= 0) {
      throw new Error('Positive transfer amount required');
    }

    if (!this.isConfigured) {
      const simulatedTxId = `MC-TXN-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      return {
        success: true,
        transactionId: simulatedTxId,
        reference: reference || `REF-${Date.now()}`,
        amount: roundedAmount,
        receiver: phone,
        simulated: true,
      };
    }

    const token = await this.getAccessToken();
    const response = await this._fetch(`${this.baseUrl}/v1/Transfert`, {
      method: 'POST',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        receiver: phone,
        amount: roundedAmount,
        desc,
        reference,
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`MonCash Transfert error (${response.status}): ${errText}`);
    }

    const data = await response.json();
    return {
      success: true,
      transactionId: data.transaction_id || data.reference,
      raw: data,
      simulated: false,
    };
  }
}
