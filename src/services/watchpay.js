const crypto = require('node:crypto');
const { getSetting } = require('../db');

const EXCLUDED_STRINGS = new Set(['', 'none', 'null']);

function normalizeSignValue(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

function shouldExcludeFromSign(key, value) {
  if (key === 'sign') return true;
  if (value === null || value === undefined) return true;
  if (typeof value === 'boolean') return false;
  const str = String(value).trim().toLowerCase();
  return EXCLUDED_STRINGS.has(str);
}

/**
 * Exact WatchPay SHA256 signature algorithm:
 * 1. Remove `sign`
 * 2. Exclude null, undefined, "", "none", "null" (case-insensitive after trim)
 * 3. Convert booleans to "true" / "false"
 * 4. Sort keys in ASCII ascending order
 * 5. Join raw key=value pairs with "&" (no URL encoding)
 * 6. Append "&key=<apiSecret>"
 * 7. SHA256 lowercase hex digest
 */
function signParams(params, apiSecret) {
  const secret = String(apiSecret || '');
  const keys = Object.keys(params || {})
    .filter((k) => !shouldExcludeFromSign(k, params[k]))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const canonical = keys.map((k) => `${k}=${normalizeSignValue(params[k])}`).join('&');
  const signSource = `${canonical}&key=${secret}`;
  return crypto.createHash('sha256').update(signSource, 'utf8').digest('hex').toLowerCase();
}

/**
 * Constant-time SHA256 signature verification.
 */
function verifySign(params, apiSecret) {
  if (!params || !params.sign || !apiSecret) return false;
  const incoming = String(params.sign).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(incoming)) return false;

  const expected = signParams(params, apiSecret);
  const incomingBuf = Buffer.from(incoming, 'hex');
  const expectedBuf = Buffer.from(expected, 'hex');
  if (incomingBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(incomingBuf, expectedBuf);
}

function toBooleanSetting(val, fallback = false) {
  if (val === undefined || val === null || val === '') return fallback;
  const s = String(val).trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}

async function getWatchPayConfig() {
  const [enabledRaw, baseUrlRaw, apiKeyRaw, apiSecretRaw, payoutEnabledRaw] = await Promise.all([
    getSetting('watchpay_enabled', '0'),
    getSetting('watchpay_base_url', 'https://watchpay.cc'),
    getSetting('watchpay_api_key', ''),
    getSetting('watchpay_api_secret', ''),
    getSetting('watchpay_payout_enabled', '0'),
  ]);

  const baseUrl = String(baseUrlRaw || 'https://watchpay.cc').trim().replace(/\/+$/, '');
  const apiKey = String(apiKeyRaw || '').trim();
  const apiSecret = String(apiSecretRaw || '').trim();

  return {
    enabled: toBooleanSetting(enabledRaw, false),
    payoutEnabled: toBooleanSetting(payoutEnabledRaw, false),
    baseUrl,
    apiKey,
    apiSecret,
    configured: Boolean(baseUrl && apiKey && apiSecret),
  };
}

async function postWatchPay(endpoint, payload, { timeoutMs = 15000, config = null } = {}) {
  const cfg = config || (await getWatchPayConfig());
  if (!cfg.baseUrl || !cfg.apiKey || !cfg.apiSecret) {
    throw new Error('WatchPay API credentials are not configured in Admin Panel Settings.');
  }

  const body = { ...payload };
  body.sign = signParams(body, cfg.apiSecret);

  const res = await fetch(`${cfg.baseUrl}${endpoint}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Api-Key': cfg.apiKey,
      'X-Api-Secret': cfg.apiSecret,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`Invalid WatchPay response (${res.status}): ${text.slice(0, 180)}`);
  }

  if (!res.ok) {
    const msg = data?.detail || data?.message || data?.error || `WatchPay HTTP ${res.status}`;
    const err = new Error(String(msg));
    err.statusCode = res.status;
    err.responseData = data;
    throw err;
  }

  return data;
}

/**
 * 1. Create Deposit (Pay-in): POST {base_url}/api/v1/pay/create
 */
async function createDepositOrder({
  merchantOrderId,
  amount,
  userName,
  notifyUrl,
  redirectUrl,
  currency = 'INR',
  ext = '',
  config = null,
}) {
  const payload = {
    merchant_order_id: String(merchantOrderId),
    amount: Number(amount).toFixed(2),
    user_name: String(userName || 'Customer').slice(0, 80),
    notify_url: String(notifyUrl),
    redirect_url: String(redirectUrl),
    currency: String(currency || 'INR').toUpperCase(),
  };
  if (ext !== undefined && ext !== null && String(ext).trim() !== '') {
    payload.ext = String(ext);
  }

  const data = await postWatchPay('/api/v1/pay/create', payload, { config });
  if (!data.pay_url) {
    throw new Error(data.message || data.error || 'WatchPay did not return a pay_url.');
  }

  return {
    order_id: String(data.order_id || ''),
    gateway: String(data.gateway || 'watchpay'),
    gateway_order_no: String(data.gateway_order_no || ''),
    pay_url: String(data.pay_url),
    amount: Number(data.amount || amount),
    status: String(data.status || 'PENDING').toUpperCase(),
    raw: data,
  };
}

/**
 * 2. Query Deposit Status: POST {base_url}/api/v1/pay/query
 */
async function queryDepositOrder(merchantOrderId, { timeoutMs = 5000, config = null } = {}) {
  const data = await postWatchPay(
    '/api/v1/pay/query',
    { merchant_order_id: String(merchantOrderId) },
    { timeoutMs, config }
  );
  return {
    merchant_order_id: String(data.merchant_order_id || merchantOrderId),
    platform_order_id: String(data.platform_order_id || data.order_id || ''),
    amount: Number(data.amount || 0),
    actual_amount: Number(data.actual_amount || 0),
    status: String(data.status || 'PENDING').toUpperCase(),
    utr: String(data.utr || ''),
    ext: data.ext ?? '',
    completed_at: data.completed_at || null,
    raw: data,
  };
}

/**
 * 3. Bind / Submit UTR (Optional): POST {base_url}/api/v1/pay/bind-utr
 */
async function bindDepositUtr(merchantOrderId, utr, { config = null } = {}) {
  return postWatchPay(
    '/api/v1/pay/bind-utr',
    { merchant_order_id: String(merchantOrderId), utr: String(utr) },
    { config }
  );
}

/**
 * 4. Create Withdrawal (Pay-out): POST {base_url}/api/v1/payout/create
 */
async function createPayoutOrder({
  merchantOrderId,
  amount,
  accountName,
  accountNumber,
  ifscCode,
  notifyUrl,
  currency = 'INR',
  ext = '',
  config = null,
}) {
  const payload = {
    merchant_order_id: String(merchantOrderId),
    amount: Number(amount).toFixed(2),
    account_name: String(accountName),
    account_number: String(accountNumber),
    ifsc_code: String(ifscCode).toUpperCase(),
    notify_url: String(notifyUrl),
    currency: String(currency || 'INR').toUpperCase(),
  };
  if (ext !== undefined && ext !== null && String(ext).trim() !== '') {
    payload.ext = String(ext);
  }

  const data = await postWatchPay('/api/v1/payout/create', payload, { config });
  return {
    order_id: String(data.order_id || ''),
    gateway: String(data.gateway || 'watchpay'),
    gateway_order_no: String(data.gateway_order_no || ''),
    status: String(data.status || 'PROCESSING').toUpperCase(),
    amount: Number(data.amount || amount),
    raw: data,
  };
}

/**
 * 5. Query Withdrawal Status: POST {base_url}/api/v1/payout/query
 */
async function queryPayoutOrder(merchantOrderId, { timeoutMs = 5000, config = null } = {}) {
  const data = await postWatchPay(
    '/api/v1/payout/query',
    { merchant_order_id: String(merchantOrderId) },
    { timeoutMs, config }
  );
  return {
    merchant_order_id: String(data.merchant_order_id || merchantOrderId),
    platform_order_id: String(data.platform_order_id || data.order_id || ''),
    amount: Number(data.amount || 0),
    status: String(data.status || 'PROCESSING').toUpperCase(),
    utr: String(data.utr || ''),
    fail_reason: String(data.fail_reason || ''),
    ext: data.ext ?? '',
    completed_at: data.completed_at || null,
    raw: data,
  };
}

module.exports = {
  signParams,
  verifySign,
  toBooleanSetting,
  getWatchPayConfig,
  createDepositOrder,
  queryDepositOrder,
  bindDepositUtr,
  createPayoutOrder,
  queryPayoutOrder,
};
