const crypto = require('node:crypto');
const { getSetting } = require('../db');

function signParams(params, merchantKey) {
  const keys = Object.keys(params)
    .filter((k) => {
      if (k === 'sign' || k === 'sign_type' || k === 'signType') return false;
      const v = params[k];
      return v !== undefined && v !== null && String(v) !== '';
    })
    .sort();

  const query = keys.map((k) => `${k}=${params[k]}`).join('&');
  const signSource = `${query}&key=${merchantKey}`;
  return crypto.createHash('md5').update(signSource, 'utf8').digest('hex').toLowerCase();
}

function verifySign(params, merchantKey) {
  if (!params || !params.sign) return false;
  const expected = signParams(params, merchantKey);
  return String(params.sign).toLowerCase() === expected;
}

function formatOrderDateIST(date = new Date()) {
  const ist = new Date(date.getTime() + 330 * 60 * 1000);
  return ist.toISOString().slice(0, 19).replace('T', ' ');
}

async function createPayinOrder({ mchOrderNo, amount, notifyUrl, pageUrl, goodsName = 'AMUL Wallet Recharge', gatewayConfig = null }) {
  const baseUrl = String(
    gatewayConfig?.baseUrl || (await getSetting('watchpay_base_url', 'https://interface.sskking.com'))
  ).replace(/\/+$/, '');
  const mchId = String(gatewayConfig?.mchId || (await getSetting('watchpay_mch_id', '222887002'))).trim();
  const payinKey = String(
    gatewayConfig?.payinKey || (await getSetting('watchpay_payin_key', '8979d78b437948f18c14628ff1ad5f41'))
  ).trim();
  const payType = String(gatewayConfig?.payType || (await getSetting('watchpay_pay_type', '101'))).trim();

  const payload = {
    version: '1.0',
    mch_id: mchId,
    notify_url: notifyUrl,
    page_url: pageUrl,
    mch_order_no: mchOrderNo,
    pay_type: payType,
    trade_amount: String(Number(amount).toFixed(2).replace(/\.00$/, '')),
    order_date: formatOrderDateIST(),
    goods_name: String(goodsName).slice(0, 50),
    sign_type: 'MD5',
  };

  payload.sign = signParams(payload, payinKey);

  const formBody = new URLSearchParams(payload).toString();
  const res = await fetch(`${baseUrl}/pay/web`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: formBody,
  });

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Invalid WatchPay response (${res.status}): ${text.slice(0, 160)}`);
  }

  if (data.respCode !== 'SUCCESS' || String(data.tradeResult) !== '1' || !data.payInfo) {
    throw new Error(data.tradeMsg || `WatchPay order failed (respCode=${data.respCode}, tradeResult=${data.tradeResult})`);
  }

  if (data.sign && !verifySign(data, payinKey)) {
    throw new Error('WatchPay response signature verification failed.');
  }

  return {
    payInfo: data.payInfo,
    orderNo: data.orderNo || '',
    raw: data,
  };
}

async function queryPayinOrder(mchOrderNo, gatewayConfig = null) {
  if (!mchOrderNo) return { paid: false };
  const baseUrl = String(
    gatewayConfig?.baseUrl || (await getSetting('watchpay_base_url', 'https://interface.sskking.com'))
  ).replace(/\/+$/, '');
  const mchId = String(gatewayConfig?.mchId || (await getSetting('watchpay_mch_id', '222887002'))).trim();
  const payinKey = String(
    gatewayConfig?.payinKey || (await getSetting('watchpay_payin_key', '8979d78b437948f18c14628ff1ad5f41'))
  ).trim();

  const payload = {
    mch_id: mchId,
    mch_order_no: mchOrderNo,
    sign_type: 'MD5',
  };
  payload.sign = signParams(payload, payinKey);
  const formBody = new URLSearchParams(payload).toString();

  for (const endpoint of ['/query/pay', '/pay/query']) {
    try {
      const res = await fetch(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formBody,
        signal: AbortSignal.timeout(2500),
      });
      if (res.status === 404) continue;
      const data = await res.json().catch(() => null);
      if (!data) continue;
      if (data.sign && !verifySign(data, payinKey)) continue;
      if (data.respCode === 'SUCCESS' && String(data.tradeResult) === '1') {
        return {
          paid: true,
          amount: parseFloat(data.tradeAmount || data.amount || data.oriAmount || 0) || 0,
          orderNo: String(data.orderNo || ''),
        };
      }
      return { paid: false, raw: data };
    } catch {
      // Gateway timeout/unreachable -> treat as unpaid so stale orders expire cleanly
    }
  }
  return { paid: false };
}

module.exports = {
  signParams,
  verifySign,
  formatOrderDateIST,
  createPayinOrder,
  queryPayinOrder,
};
