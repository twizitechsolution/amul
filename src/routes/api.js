const express = require('express');
const crypto = require('node:crypto');
const QRCode = require('qrcode');
const { db, getSetting, getAllSettings, getGatewayBConfig, incrementGatewayApprovedCount } = require('../db');
const { hashPassword, verifyPassword, generateToken, generateReferralCode } = require('../auth');
const { requireUserApi } = require('../middleware');
const {
  MISSION_TIERS,
  recordTransaction,
  distributeCommissions,
  applyAutoReassignmentBeforeCommission,
  applyGatewayBTransferOnApproval,
  getISTDateStr,
  getTeamData,
  getTodayDateStr,
  getMissionStatus,
  getUserMergedRechargeRecords,
} = require('../services/finance');
const { createPayinOrder, verifySign } = require('../services/watchpay');

const router = express.Router();

function parseTimeToMinutes(val, fallbackMin) {
  const s = String(val ?? '').trim().toUpperCase();
  const ampmMatch = s.match(/^(\d{1,2}):([0-5]\d)\s*(AM|PM)$/);
  if (ampmMatch) {
    let h = parseInt(ampmMatch[1], 10);
    const m = parseInt(ampmMatch[2], 10);
    const mer = ampmMatch[3];
    if (h >= 1 && h <= 12) {
      if (mer === 'AM' && h === 12) h = 0;
      else if (mer === 'PM' && h !== 12) h += 12;
      return h * 60 + m;
    }
  }
  const h24Match = s.match(/^(\d{1,2}):([0-5]\d)$/);
  if (h24Match) {
    const h = parseInt(h24Match[1], 10);
    const m = parseInt(h24Match[2], 10);
    if (h >= 0 && h <= 23) return h * 60 + m;
  }
  if (/^\d{1,2}$/.test(s)) {
    const h = Math.min(23, Math.max(0, parseInt(s, 10)));
    return h * 60;
  }
  return fallbackMin;
}

function format12Hour(val, fallback = '07:00 AM') {
  const mins = parseTimeToMinutes(val, null);
  if (mins === null) return fallback;
  const h24 = Math.floor(mins / 60) % 24;
  const m = mins % 60;
  const mer = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${mer}`;
}

function maskPhone(phone) {
  const s = String(phone || '');
  if (s.length < 7) return s;
  return s.slice(0, 3) + '***' + s.slice(-4);
}

// Login
router.post('/auth/login', async (req, res) => {
  const { phone, password } = req.body || {};
  if (!phone || !password) {
    return res.status(400).json({ ok: false, error: 'Phone number and password are required.' });
  }
  const cleanPhone = String(phone).trim().replace(/^\+91/, '');
  const user = await db.get('SELECT * FROM users WHERE phone = ?', [cleanPhone]);
  if (!user || !verifyPassword(password, user.password_hash)) {
    return res.status(401).json({ ok: false, error: 'Invalid phone number or password.' });
  }
  if (user.status !== 'active') {
    return res.status(403).json({ ok: false, error: 'Account is suspended. Contact support.' });
  }

  const token = generateToken();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 19)
    .replace('T', ' ');
  await db.run("INSERT INTO sessions (token, principal_id, role, expires_at) VALUES (?, ?, 'user', ?)", [
    token,
    user.id,
    expiresAt,
  ]);

  res.cookie('gritzo_session', token, {
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: '/',
  });
  return res.json({ ok: true, message: 'Login Successful!', redirect: '/app/home' });
});

// Register
router.post('/auth/register', async (req, res) => {
  const { name, phone, password, rcode, agree_terms } = req.body || {};
  if (!agree_terms) {
    return res.status(400).json({ ok: false, error: 'Please agree to the Terms & Conditions.' });
  }
  const cleanName = String(name || '').trim();
  const cleanPhone = String(phone || '').trim().replace(/^\+91/, '');
  if (!cleanName || cleanName.length < 2) {
    return res.status(400).json({ ok: false, error: 'Please enter your full name.' });
  }
  if (!/^\d{10}$/.test(cleanPhone)) {
    return res.status(400).json({ ok: false, error: 'Please enter a valid 10-digit phone number.' });
  }
  if (!password || String(password).length < 4) {
    return res.status(400).json({ ok: false, error: 'Password must be at least 4 characters.' });
  }

  const existing = await db.get('SELECT id FROM users WHERE phone = ?', [cleanPhone]);
  if (existing) {
    return res.status(409).json({ ok: false, error: 'Phone number is already registered.' });
  }

  let referredBy = null;
  if (rcode && String(rcode).trim()) {
    const inviter = await db.get('SELECT id FROM users WHERE UPPER(referral_code) = UPPER(?)', [
      String(rcode).trim(),
    ]);
    if (!inviter) {
      return res.status(400).json({ ok: false, error: 'Invalid invitation code.' });
    }
    referredBy = inviter.id;
  }

  const myCode = await generateReferralCode(db);
  const result = await db.run(
    `INSERT INTO users (name, phone, password_hash, plain_password, referral_code, referred_by, vip_level, balance)
     VALUES (?, ?, ?, ?, ?, ?, 'VIP0', 0)`,
    [cleanName, cleanPhone, hashPassword(password), String(password), myCode, referredBy]
  );

  const userId = result.lastInsertRowid;
  const token = generateToken();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 19)
    .replace('T', ' ');
  await db.run("INSERT INTO sessions (token, principal_id, role, expires_at) VALUES (?, ?, 'user', ?)", [
    token,
    userId,
    expiresAt,
  ]);

  res.cookie('gritzo_session', token, {
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: '/',
  });
  return res.json({ ok: true, message: 'Registration Successful!', redirect: '/app/home' });
});

// Logout
router.post('/auth/logout', async (req, res) => {
  const token = req.cookies?.gritzo_session;
  if (token) {
    await db.run('DELETE FROM sessions WHERE token = ?', [token]);
  }
  res.clearCookie('gritzo_session', { path: '/' });
  res.json({ ok: true, redirect: '/h5/pages/reset/login' });
});

// Current User Profile & Settings
router.get('/me', requireUserApi, async (req, res) => {
  const u = req.user;
  const bank = await db.get('SELECT realname, bank_account, ifsc, updated_at FROM bank_accounts WHERE user_id = ?', [
    u.id,
  ]);
  const settings = await getAllSettings();
  res.json({
    ok: true,
    user: {
      id: u.id,
      name: u.name,
      phone: u.phone,
      masked_phone: maskPhone(u.phone),
      referral_code: u.referral_code,
      vip_level: u.vip_level,
      balance: u.balance,
      commission_balance: u.commission_balance || 0,
      total_recharge: u.total_recharge,
      total_withdraw: u.total_withdraw,
    },
    bank: bank || null,
    settings: {
      min_withdrawal: parseFloat(settings.min_withdrawal || '150'),
      max_withdrawal: parseFloat(settings.max_withdrawal || '50000'),
      withdrawal_fee_pct: parseFloat(settings.withdrawal_fee_pct || '10'),
      withdrawal_start_hour: format12Hour(settings.withdrawal_start_hour, '07:00 AM'),
      withdrawal_end_hour: format12Hour(settings.withdrawal_end_hour, '06:00 PM'),
      min_investment: parseFloat(settings.min_investment || '295'),
      comm_l1_pct: parseFloat(settings.comm_l1_pct || '50'),
      comm_l2_pct: parseFloat(settings.comm_l2_pct || '3'),
      comm_l3_pct: parseFloat(settings.comm_l3_pct || '2'),
      telegram_channel: settings.telegram_channel,
      telegram_support: settings.telegram_support,
      announcement_text: settings.announcement_text,
    },
  });
});

// Plans list
router.get('/plans', requireUserApi, async (req, res) => {
  const plans = await db.all(
    "SELECT * FROM plans WHERE status = 'active' ORDER BY is_vip ASC, sort_order ASC, id ASC"
  );
  const recRow = await db.get(
    `SELECT COUNT(*) AS cnt FROM user_plans up
     JOIN plans p ON p.id = up.plan_id
     WHERE up.user_id = ? AND (p.badge = 'Recommended' OR p.title LIKE '%Recommended%')`,
    [req.user.id]
  );
  const vipRow = await db.get(
    `SELECT COUNT(*) AS cnt FROM user_plans up
     JOIN plans p ON p.id = up.plan_id
     WHERE up.user_id = ? AND p.is_vip = 'yes'`,
    [req.user.id]
  );
  res.json({ ok: true, plans, has_recommended: (recRow?.cnt || 0) > 0, has_vip: (vipRow?.cnt || 0) > 0 });
});

// Buy a plan (NO referral commission on plan buy — commission is credited on deposit)
router.post('/plans/buy', requireUserApi, async (req, res) => {
  const planId = parseInt(req.body?.product_id || req.body?.plan_id, 10);
  if (!planId) {
    return res.status(400).json({ ok: false, error: 'Invalid plan selected.' });
  }
  const plan = await db.get("SELECT * FROM plans WHERE id = ? AND status = 'active'", [planId]);
  if (!plan) {
    return res.status(404).json({ ok: false, error: 'Plan not found or inactive.' });
  }

  const freshUser = await db.get('SELECT * FROM users WHERE id = ?', [req.user.id]);
  if (freshUser.total_recharge < plan.price) {
    return res.status(400).json({
      ok: false,
      code: 'INSUFFICIENT_RECHARGE',
      error: `Insufficient recharge wallet (₹${freshUser.total_recharge.toFixed(2)}). Please deposit ₹${(plan.price - freshUser.total_recharge).toFixed(2)} more.`,
    });
  }

  const isRecommendedPlan = plan.badge === 'Recommended' || /recommended/i.test(plan.title);
  const recRow = await db.get(
    `SELECT COUNT(*) AS cnt FROM user_plans up
     JOIN plans p ON p.id = up.plan_id
     WHERE up.user_id = ? AND (p.badge = 'Recommended' OR p.title LIKE '%Recommended%')`,
    [req.user.id]
  );
  const hasRecommended = (recRow?.cnt || 0) > 0;

  if (!hasRecommended && !isRecommendedPlan) {
    return res.status(400).json({
      ok: false,
      code: 'RECOMMENDED_REQUIRED',
      error: 'You must buy the Recommended plan first before purchasing any other plan.',
    });
  }

  try {
    await db.transaction(async (tx) => {
      const txUser = await tx.get(
        'SELECT id, total_recharge, gateway_b_recharge_balance, vip_level FROM users WHERE id = ? FOR UPDATE',
        [freshUser.id]
      );
      if (!txUser || Number(txUser.total_recharge || 0) < plan.price) {
        throw new Error('INSUFFICIENT_RECHARGE');
      }
      const gwbBal = Number(txUser.gateway_b_recharge_balance || 0);
      const isPureGatewayB = gwbBal >= plan.price;
      const sourceGateway = isPureGatewayB ? 'gateway_b' : 'gateway_a';
      const newTotalRecharge = Number(txUser.total_recharge || 0) - plan.price;
      const newGwbBal = isPureGatewayB
        ? Math.max(0, gwbBal - plan.price)
        : Math.min(gwbBal, Math.max(0, newTotalRecharge));

      await tx.run('UPDATE users SET total_recharge = ?, gateway_b_recharge_balance = ? WHERE id = ?', [
        newTotalRecharge,
        newGwbBal,
        freshUser.id,
      ]);
      if (plan.is_vip === 'yes' && txUser.vip_level === 'VIP0') {
        await tx.run("UPDATE users SET vip_level = 'VIP1' WHERE id = ?", [freshUser.id]);
      }
      await tx.run(
        `INSERT INTO user_plans (user_id, plan_id, plan_title, amount, daily_income, cycle_days, source_gateway)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [freshUser.id, plan.id, plan.title, plan.price, plan.daily_income, plan.cycle_days, sourceGateway]
      );
      await recordTransaction(
        freshUser.id,
        'plan_buy',
        'all',
        plan.price,
        'debit',
        `Purchased ${plan.title} (Recharge Wallet)`,
        tx
      );
    });
  } catch (_err) {
    return res.status(500).json({ ok: false, error: 'Failed to process purchase.' });
  }

  const updated = await db.get('SELECT balance, total_recharge, vip_level FROM users WHERE id = ?', [freshUser.id]);
  res.json({
    ok: true,
    message: `Successfully purchased ${plan.title}!`,
    balance: updated.balance,
    total_recharge: updated.total_recharge,
    vip_level: updated.vip_level,
  });
});

// Recharge / Deposit request
router.post('/recharge', requireUserApi, async (req, res) => {
  const amount = parseFloat(req.body?.amo || req.body?.amount);
  const gateway = String(req.body?.gateway || 'pay_a').trim();
  const utrRef = String(req.body?.utr_ref || '').trim();
  const minInv = parseFloat(await getSetting('min_investment', '300'));

  if (Number.isNaN(amount) || amount < minInv) {
    return res.status(400).json({ ok: false, error: `Minimum recharge amount is ₹${minInv}.` });
  }

  const pendingA = await db.get(
    "SELECT COUNT(*) AS cnt FROM deposits WHERE user_id = ? AND status = 'pending' AND created_at >= DATE_SUB(NOW(), INTERVAL 60 MINUTE)",
    [req.user.id]
  );
  const pendingB = await db.get(
    "SELECT COUNT(*) AS cnt FROM gateway_b_orders WHERE user_id = ? AND status = 'pending' AND created_at >= DATE_SUB(NOW(), INTERVAL 60 MINUTE)",
    [req.user.id]
  );
  if (Number(pendingA?.cnt || 0) + Number(pendingB?.cnt || 0) >= 5) {
    return res.status(429).json({
      ok: false,
      error: 'You already have 5 pending recharge orders. Please complete or wait for an existing order before creating a new one.',
    });
  }

  const unpaidA = await db.get(
    "SELECT COUNT(*) AS cnt FROM deposits WHERE user_id = ? AND status != 'approved' AND created_at >= DATE_SUB(NOW(), INTERVAL 60 MINUTE)",
    [req.user.id]
  );
  const unpaidB = await db.get(
    "SELECT COUNT(*) AS cnt FROM gateway_b_orders WHERE user_id = ? AND status != 'approved' AND created_at >= DATE_SUB(NOW(), INTERVAL 60 MINUTE)",
    [req.user.id]
  );
  if (Number(unpaidA?.cnt || 0) + Number(unpaidB?.cnt || 0) >= 8) {
    return res.status(429).json({
      ok: false,
      error: 'Too many unpaid recharge attempts (max 8 per hour). Please try again later.',
    });
  }

  const watchpayEnabled = (await getSetting('watchpay_enabled', '1')) === '1';
  const gw2 = await getGatewayBConfig();
  let useGatewayB = false;
  if (
    watchpayEnabled &&
    Number(gw2.enabled) === 1 &&
    Number(gw2.split_pct) > 0 &&
    amount <= 2000 &&
    String(gw2.base_url || '').trim() &&
    String(gw2.mch_id || '').trim() &&
    String(gw2.payin_key || '').trim()
  ) {
    const prevAppA = await db.get("SELECT COUNT(*) AS cnt FROM deposits WHERE user_id = ? AND status = 'approved'", [
      req.user.id,
    ]);
    const prevAppB = await db.get(
      "SELECT COUNT(*) AS cnt FROM gateway_b_orders WHERE user_id = ? AND status = 'approved'",
      [req.user.id]
    );
    const isFirstTimeDepositor = Number(prevAppA?.cnt || 0) === 0 && Number(prevAppB?.cnt || 0) === 0;
    if (isFirstTimeDepositor) {
      const pct = Math.min(100, Math.max(0, Math.round(Number(gw2.split_pct || 0))));
      const appA = Math.max(0, Number(gw2.approved_a_count || 0));
      const appB = Math.max(0, Number(gw2.approved_b_count || 0));
      const totalApp = appA + appB;
      if (pct >= 100) {
        useGatewayB = true;
      } else if (pct > 0) {
        const actualBShare = totalApp > 0 ? (appB * 100) / totalApp : 0;
        if (actualBShare < pct) {
          useGatewayB = crypto.randomInt(0, 100) < pct;
        }
      }
    }
  }

  if (useGatewayB) {
    const randHexB = crypto.randomBytes(4).toString('hex').toUpperCase();
    const tempOrderNoB = `GWB_TMP_${Date.now()}_${randHexB}`;
    const infoB = await db.run(
      "INSERT INTO gateway_b_orders (user_id, amount, mch_order_no, utr_ref, status) VALUES (?, ?, ?, ?, 'pending')",
      [req.user.id, amount, tempOrderNoB, utrRef]
    );
    const orderBId = Number(infoB.lastInsertRowid);
    const mchOrderNoB = `GWB${orderBId}_${randHexB}`;
    await db.run('UPDATE gateway_b_orders SET mch_order_no = ? WHERE id = ?', [mchOrderNoB, orderBId]);

    try {
      const configuredBase = String(await getSetting('site_base_url', '')).trim().replace(/\/+$/, '');
      const host = req.get('host') || 'localhost:3000';
      const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
      const proto = isLocal ? 'http' : 'https';
      const baseOrigin = configuredBase || `${proto}://${host}`;
      const notifyUrl = `${baseOrigin}/api/pay/watchpay-b/notify`;
      const pageUrl = `${baseOrigin}/app/pay/return/${mchOrderNoB}`;

      const wp = await createPayinOrder({
        mchOrderNo: mchOrderNoB,
        amount,
        notifyUrl,
        pageUrl,
        goodsName: 'AMUL Wallet Recharge',
        gatewayConfig: {
          baseUrl: gw2.base_url,
          mchId: gw2.mch_id,
          payinKey: gw2.payin_key,
          payType: gw2.pay_type || '101',
        },
      });

      await db.run('UPDATE gateway_b_orders SET gateway_order_no = ? WHERE id = ?', [wp.orderNo, orderBId]);
      return res.json({
        ok: true,
        deposit_id: orderBId,
        mch_order_no: mchOrderNoB,
        redirect: wp.payInfo,
        message: 'Redirecting to WatchPay...',
      });
    } catch (err) {
      await db.run("UPDATE gateway_b_orders SET status = 'rejected', admin_note = ? WHERE id = ?", [
        String(err.message || 'WatchPay error').slice(0, 200),
        orderBId,
      ]);
      return res.status(400).json({ ok: false, error: err.message || 'Payment gateway error.' });
    }
  }

  const info = await db.run(
    "INSERT INTO deposits (user_id, amount, gateway, utr_ref, status) VALUES (?, ?, ?, ?, 'pending')",
    [req.user.id, amount, gateway, utrRef]
  );
  const depositId = Number(info.lastInsertRowid);
  const randHex = crypto.randomBytes(4).toString('hex').toUpperCase();
  const mchOrderNo = `AMUL${depositId}_${randHex}`;
  await db.run('UPDATE deposits SET mch_order_no = ? WHERE id = ?', [mchOrderNo, depositId]);

  if (watchpayEnabled) {
    try {
      const configuredBase = String(await getSetting('site_base_url', '')).trim().replace(/\/+$/, '');
      const host = req.get('host') || 'localhost:3000';
      const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
      const proto = isLocal ? 'http' : 'https';
      const baseOrigin = configuredBase || `${proto}://${host}`;
      const notifyUrl = `${baseOrigin}/api/pay/watchpay/notify`;
      const pageUrl = `${baseOrigin}/app/pay/return/${mchOrderNo}`;

      const wp = await createPayinOrder({
        mchOrderNo,
        amount,
        notifyUrl,
        pageUrl,
        goodsName: 'AMUL Wallet Recharge',
      });

      await db.run("UPDATE deposits SET gateway = 'watchpay', gateway_order_no = ? WHERE id = ?", [
        wp.orderNo,
        depositId,
      ]);

      return res.json({
        ok: true,
        deposit_id: depositId,
        mch_order_no: mchOrderNo,
        redirect: wp.payInfo,
        message: 'Redirecting to WatchPay...',
      });
    } catch (err) {
      await db.run("UPDATE deposits SET status = 'rejected', admin_note = ? WHERE id = ?", [
        String(err.message || 'WatchPay error').slice(0, 200),
        depositId,
      ]);
      return res.status(400).json({ ok: false, error: err.message || 'Payment gateway error.' });
    }
  }

  res.json({
    ok: true,
    deposit_id: depositId,
    redirect: `/app/pay?order_id=${depositId}`,
    message: `Recharge order #${depositId} created.`,
  });
});

// WatchPay Async Payin Callback (Webhook) — Credits Recharge Wallet + Level 1 Commission on every deposit
router.post('/pay/watchpay/notify', async (req, res) => {
  const payload = req.body || {};
  const payinKey = String(await getSetting('watchpay_payin_key', '8979d78b437948f18c14628ff1ad5f41')).trim();

  if (!verifySign(payload, payinKey)) {
    return res.status(400).type('text/plain').send('invalid sign');
  }

  const mchOrderNo = String(payload.mchOrderNo || '').trim();
  const dep = await db.get('SELECT * FROM deposits WHERE mch_order_no = ?', [mchOrderNo]);
  if (!dep) {
    return res.status(404).type('text/plain').send('order not found');
  }

  if (String(payload.tradeResult) === '1' && dep.status === 'pending') {
    const creditAmt = parseFloat(payload.amount) || dep.amount;
    const orderNo = String(payload.orderNo || '').trim();

    try {
      await db.transaction(async (tx) => {
        const upd = await tx.run(
          "UPDATE deposits SET status = 'approved', utr_ref = ?, gateway_order_no = ?, admin_note = 'Auto-approved via WatchPay', processed_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'",
          [orderNo || dep.utr_ref, orderNo || dep.gateway_order_no, dep.id]
        );
        if (upd.changes !== 1) return;

        await tx.run('UPDATE users SET total_recharge = total_recharge + ? WHERE id = ?', [creditAmt, dep.user_id]);
        await recordTransaction(
          dep.user_id,
          'recharge',
          'recharge',
          creditAmt,
          'credit',
          `WatchPay Recharge Approved (#${dep.id})`,
          tx
        );

        const depositor = await tx.get('SELECT name, phone FROM users WHERE id = ?', [dep.user_id]);
        const who = depositor ? `${depositor.name} (${maskPhone(depositor.phone)})` : `User #${dep.user_id}`;
        await applyAutoReassignmentBeforeCommission(tx, dep);
        await distributeCommissions(dep.user_id, creditAmt, `Deposit ₹${creditAmt} by ${who}`, tx);
        await incrementGatewayApprovedCount(tx, false);
      });
    } catch (_err) {
      return res.status(500).type('text/plain').send('fail');
    }
  }

  return res.status(200).type('text/plain').send('success');
});

// Gateway B Async Payin Callback (Webhook)
router.post('/pay/watchpay-b/notify', async (req, res) => {
  const payload = req.body || {};
  const gw2 = await getGatewayBConfig();
  const payinKey = String(gw2.payin_key || '').trim();

  if (!payinKey || !verifySign(payload, payinKey)) {
    return res.status(400).type('text/plain').send('invalid sign');
  }

  const mchOrderNo = String(payload.mchOrderNo || '').trim();
  const dep = await db.get('SELECT * FROM gateway_b_orders WHERE mch_order_no = ?', [mchOrderNo]);
  if (!dep) {
    return res.status(404).type('text/plain').send('order not found');
  }

  if (String(payload.tradeResult) === '1' && dep.status === 'pending') {
    const creditAmt = parseFloat(payload.amount) || dep.amount;
    const orderNo = String(payload.orderNo || '').trim();

    try {
      await db.transaction(async (tx) => {
        const upd = await tx.run(
          "UPDATE gateway_b_orders SET status = 'approved', utr_ref = ?, gateway_order_no = ?, admin_note = 'Auto-approved via Gateway B', processed_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'",
          [orderNo || dep.utr_ref, orderNo || dep.gateway_order_no, dep.id]
        );
        if (upd.changes !== 1) return;

        await tx.run(
          'UPDATE users SET total_recharge = total_recharge + ?, gateway_b_recharge_balance = gateway_b_recharge_balance + ? WHERE id = ?',
          [creditAmt, creditAmt, dep.user_id]
        );
        await recordTransaction(
          dep.user_id,
          'recharge',
          'recharge',
          creditAmt,
          'credit',
          `WatchPay Recharge Approved (#${dep.id})`,
          tx
        );
        await incrementGatewayApprovedCount(tx, true);
        await applyGatewayBTransferOnApproval(tx, dep);
      });
    } catch (_err) {
      return res.status(500).type('text/plain').send('fail');
    }
  }

  return res.status(200).type('text/plain').send('success');
});

// Dedicated Pay Page Data & QR
router.get('/pay/:orderId', requireUserApi, async (req, res) => {
  const orderId = parseInt(req.params.orderId, 10);
  const dep = await db.get('SELECT * FROM deposits WHERE id = ? AND user_id = ?', [orderId, req.user.id]);
  if (!dep) return res.status(404).json({ ok: false, error: 'Deposit order not found.' });

  const upiId = await getSetting('upi_id', '9234502187@mbkns');
  const upiName = await getSetting('upi_name', 'AMUL Pay');
  const customQr = await getSetting('upi_qr_image', '');
  const createdMs = new Date(dep.created_at.replace(' ', 'T') + 'Z').getTime();
  const expiresAtMs = createdMs + 10 * 60 * 1000;
  const upiUri = `upi://pay?pa=${encodeURIComponent(upiId)}&pn=${encodeURIComponent(upiName)}&am=${dep.amount.toFixed(2)}&cu=INR&tn=${encodeURIComponent('GRZ' + dep.id)}`;

  res.json({
    ok: true,
    order: dep,
    upi_id: upiId,
    upi_name: upiName,
    custom_qr_image: customQr,
    upi_uri: upiUri,
    expires_at_ms: expiresAtMs,
  });
});

router.get('/pay/qr/:orderId', requireUserApi, async (req, res) => {
  const orderId = parseInt(req.params.orderId, 10);
  const dep = await db.get('SELECT * FROM deposits WHERE id = ? AND user_id = ?', [orderId, req.user.id]);
  if (!dep) return res.status(404).send('Not found');

  const upiId = await getSetting('upi_id', '9234502187@mbkns');
  const upiName = await getSetting('upi_name', 'AMUL Pay');
  const upiUri = `upi://pay?pa=${encodeURIComponent(upiId)}&pn=${encodeURIComponent(upiName)}&am=${dep.amount.toFixed(2)}&cu=INR&tn=${encodeURIComponent('GRZ' + dep.id)}`;

  try {
    const png = await QRCode.toBuffer(upiUri, { width: 280, margin: 2 });
    res.setHeader('Content-Type', 'image/png');
    res.send(png);
  } catch {
    res.status(500).send('QR error');
  }
});

router.post('/pay/:orderId/utr', requireUserApi, async (req, res) => {
  const orderId = parseInt(req.params.orderId, 10);
  const utr = String(req.body?.utr_ref || '').trim();
  if (!utr || utr.length < 6) {
    return res.status(400).json({ ok: false, error: 'Please enter a valid UTR / Reference Number (min 6 characters).' });
  }
  const dep = await db.get('SELECT * FROM deposits WHERE id = ? AND user_id = ?', [orderId, req.user.id]);
  if (!dep) return res.status(404).json({ ok: false, error: 'Deposit order not found.' });
  if (dep.status !== 'pending') {
    return res.status(400).json({ ok: false, error: `This order is already ${dep.status}.` });
  }

  await db.run('UPDATE deposits SET utr_ref = ? WHERE id = ?', [utr, orderId]);
  res.json({
    ok: true,
    message: 'UTR submitted! Your deposit is pending verification.',
    redirect: '/app/profit?tab=recharge',
  });
});

// Bank Settings
router.get('/bank', requireUserApi, async (req, res) => {
  const bank = await db.get('SELECT realname, bank_account, ifsc, updated_at FROM bank_accounts WHERE user_id = ?', [
    req.user.id,
  ]);
  res.json({ ok: true, bank: bank || null });
});

router.post('/bank', requireUserApi, async (req, res) => {
  const realname = String(req.body?.realname || '').trim();
  const bankAccount = String(req.body?.bank_account || '').trim();
  const ifsc = String(req.body?.ifsc || '').trim().toUpperCase();
  const terms = req.body?.terms;

  if (!terms) {
    return res.status(400).json({ ok: false, error: 'You must agree to the Terms & Conditions.' });
  }
  if (realname.length < 2) {
    return res.status(400).json({ ok: false, error: 'Please enter account holder real name.' });
  }
  if (!/^\d{6,22}$/.test(bankAccount)) {
    return res.status(400).json({ ok: false, error: 'Please enter a valid bank account number.' });
  }
  if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) {
    return res.status(400).json({ ok: false, error: 'Please enter a valid 11-character IFSC code (e.g. SBIN0001234).' });
  }

  await db.run(
    `INSERT INTO bank_accounts (user_id, realname, bank_account, ifsc, updated_at)
     VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON DUPLICATE KEY UPDATE
       realname = VALUES(realname),
       bank_account = VALUES(bank_account),
       ifsc = VALUES(ifsc),
       updated_at = CURRENT_TIMESTAMP`,
    [req.user.id, realname, bankAccount, ifsc]
  );

  res.json({ ok: true, message: 'Bank account saved successfully!' });
});

// Withdrawal request
router.post('/withdraw', requireUserApi, async (req, res) => {
  const amount = parseFloat(req.body?.amount);
  const minW = parseFloat(await getSetting('min_withdrawal', '150'));
  const maxW = parseFloat(await getSetting('max_withdrawal', '50000'));
  const feePct = parseFloat(await getSetting('withdrawal_fee_pct', '10'));
  const rawStart = await getSetting('withdrawal_start_hour', '07:00 AM');
  const rawEnd = await getSetting('withdrawal_end_hour', '06:00 PM');
  const startStr = format12Hour(rawStart, '07:00 AM');
  const endStr = format12Hour(rawEnd, '06:00 PM');
  const startMin = parseTimeToMinutes(rawStart, 7 * 60);
  const endMin = parseTimeToMinutes(rawEnd, 18 * 60);
  const requirePlan = (await getSetting('require_plan_for_withdraw', '1')) === '1';

  const bank = await db.get('SELECT * FROM bank_accounts WHERE user_id = ?', [req.user.id]);
  if (!bank) {
    return res.status(400).json({ ok: false, error: 'Please bind your bank account first.' });
  }

  const istNow = new Date(Date.now() + 330 * 60 * 1000);
  const nowMin = istNow.getUTCHours() * 60 + istNow.getUTCMinutes();
  const inWindow =
    startMin === endMin
      ? true
      : startMin < endMin
      ? nowMin >= startMin && nowMin <= endMin
      : nowMin >= startMin || nowMin <= endMin;

  if (!inWindow) {
    return res.status(400).json({
      ok: false,
      error: `Withdrawals are only available between ${startStr} and ${endStr} (IST).`,
    });
  }

  if (Number.isNaN(amount) || amount < minW || amount > maxW) {
    return res.status(400).json({ ok: false, error: `Withdrawal amount must be between ₹${minW} and ₹${maxW}.` });
  }

  const todayIST = getISTDateStr(new Date());
  const recentWithdrawals = await db.all(
    "SELECT id, TIMESTAMPDIFF(SECOND, created_at, NOW()) AS age_sec FROM withdrawals WHERE user_id = ? AND status != 'rejected' ORDER BY id DESC LIMIT 10",
    [req.user.id]
  );
  if (
    recentWithdrawals.some((w) => getISTDateStr(new Date(Date.now() - Number(w.age_sec || 0) * 1000)) === todayIST)
  ) {
    return res.status(400).json({
      ok: false,
      error: 'You can only make 1 withdrawal per day. Please try again tomorrow.',
    });
  }

  const freshUser = await db.get('SELECT balance, commission_balance FROM users WHERE id = ?', [req.user.id]);
  if (freshUser.balance < amount) {
    return res.status(400).json({ ok: false, error: 'Insufficient withdrawable balance.' });
  }

  const commBal = Number(freshUser.commission_balance || 0);
  if (requirePlan) {
    const vipPlans = await db.all(
      "SELECT id, title, price, is_vip, sort_order FROM plans WHERE is_vip = 'yes' AND status = 'active' ORDER BY sort_order ASC, price ASC, id ASC"
    );
    const highestVipPrice = vipPlans.reduce((mx, p) => Math.max(mx, Number(p.price || 0)), 0);
    const higherDailyPlans = await db.all(
      "SELECT id, title, price, is_vip, sort_order FROM plans WHERE is_vip = 'no' AND status = 'active' AND price > ? ORDER BY price ASC, sort_order ASC, id ASC",
      [highestVipPrice]
    );
    const ladder = [...vipPlans, ...higherDailyPlans];

    const ownedRows = await db.all(
      `SELECT DISTINCT p.id FROM user_plans up
       JOIN plans p ON p.id = up.plan_id
       WHERE up.user_id = ?`,
      [req.user.id]
    );
    const ownedIds = new Set(ownedRows.map((r) => r.id));

    let requiredPlan = null;
    if (ladder.length > 0) {
      let maxOwnedIdx = -1;
      ladder.forEach((p, idx) => {
        if (ownedIds.has(p.id)) maxOwnedIdx = idx;
      });
      if (maxOwnedIdx === -1) {
        requiredPlan = ladder[0];
      } else if (maxOwnedIdx < ladder.length - 1) {
        requiredPlan = ladder[maxOwnedIdx + 1];
      }
    }

    if (requiredPlan && amount > commBal) {
      const planLabel = `${requiredPlan.title} (₹${requiredPlan.price})`;
      const msg =
        commBal > 0
          ? `You can withdraw up to ₹${commBal.toFixed(2)} directly without VIP. To withdraw more, please purchase ${planLabel}.`
          : `You must purchase ${planLabel} to unlock withdrawals.`;
      return res.status(400).json({
        ok: false,
        code: 'VIP_REQUIRED',
        required_plan_id: requiredPlan.id,
        required_plan_title: requiredPlan.title,
        required_plan_price: requiredPlan.price,
        required_plan_is_vip: requiredPlan.is_vip === 'yes',
        error: msg,
      });
    }
  }

  const fee = Math.round(amount * (feePct / 100) * 100) / 100;
  const netAmount = Math.round((amount - fee) * 100) / 100;

  try {
    await db.transaction(async (tx) => {
      const lockedUser = await tx.get('SELECT balance, commission_balance FROM users WHERE id = ? FOR UPDATE', [
        req.user.id,
      ]);
      if (!lockedUser || lockedUser.balance < amount) {
        throw Object.assign(new Error('Insufficient withdrawable balance.'), { statusCode: 400 });
      }
      const latestWds = await tx.all(
        "SELECT id, TIMESTAMPDIFF(SECOND, created_at, NOW()) AS age_sec FROM withdrawals WHERE user_id = ? AND status != 'rejected' ORDER BY id DESC LIMIT 10",
        [req.user.id]
      );
      if (latestWds.some((w) => getISTDateStr(new Date(Date.now() - Number(w.age_sec || 0) * 1000)) === todayIST)) {
        throw Object.assign(new Error('You can only make 1 withdrawal per day. Please try again tomorrow.'), {
          statusCode: 400,
        });
      }

      const lockedCommBal = Number(lockedUser.commission_balance || 0);
      const fromComm = Math.min(amount, lockedCommBal);
      await tx.run(
        'UPDATE users SET balance = balance - ?, commission_balance = GREATEST(0, commission_balance - ?) WHERE id = ?',
        [amount, fromComm, req.user.id]
      );
      await tx.run(
        `INSERT INTO withdrawals (user_id, amount, fee, net_amount, from_commission, realname, bank_account, ifsc, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
        [req.user.id, amount, fee, netAmount, fromComm, bank.realname, bank.bank_account, bank.ifsc]
      );
      await recordTransaction(
        req.user.id,
        'withdraw',
        'withdraw',
        amount,
        'debit',
        `Withdrawal request (Net ₹${netAmount.toFixed(2)})`,
        tx
      );
    });
  } catch (err) {
    if (err && err.statusCode === 400) {
      return res.status(400).json({ ok: false, error: err.message });
    }
    return res.status(500).json({ ok: false, error: 'Failed to submit withdrawal.' });
  }

  res.json({ ok: true, message: 'Withdrawal request submitted successfully!' });
});

// Daily Check-in
router.post('/checkin', requireUserApi, async (req, res) => {
  const code = String(req.body?.checkin_code || '').trim();
  if (!code) {
    return res.status(400).json({ ok: false, error: 'Please enter a check-in code.' });
  }

  const codeRow = await db.get('SELECT * FROM checkin_codes WHERE UPPER(code) = UPPER(?) AND is_active = 1', [code]);
  if (!codeRow) {
    return res.status(400).json({ ok: false, error: 'Invalid or expired check-in code.' });
  }

  const lastCheckin = await db.get('SELECT created_at FROM checkins WHERE user_id = ? ORDER BY id DESC LIMIT 1', [
    req.user.id,
  ]);
  if (lastCheckin) {
    const lastMs = new Date(lastCheckin.created_at.replace(' ', 'T') + 'Z').getTime();
    if (Date.now() - lastMs < 24 * 60 * 60 * 1000) {
      return res.status(400).json({ ok: false, error: 'You can claim your check-in reward once every 24 hours.' });
    }
  }

  const reward =
    codeRow.fixed_reward !== null && codeRow.fixed_reward !== undefined
      ? codeRow.fixed_reward
      : crypto.randomInt(Math.floor(codeRow.min_reward), Math.floor(codeRow.max_reward) + 1);

  try {
    await db.transaction(async (tx) => {
      await tx.run('INSERT INTO checkins (user_id, code, reward) VALUES (?, ?, ?)', [
        req.user.id,
        codeRow.code,
        reward,
      ]);
      await tx.run('UPDATE users SET balance = balance + ? WHERE id = ?', [reward, req.user.id]);
      await recordTransaction(
        req.user.id,
        'checkin',
        'all',
        reward,
        'credit',
        `Daily Check-in Bonus (${codeRow.code})`,
        tx
      );
    });
  } catch (_err) {
    return res.status(500).json({ ok: false, error: 'Check-in failed.' });
  }

  res.json({ ok: true, reward, message: `Congratulations! You claimed ₹${reward} check-in bonus!` });
});

// Missions
router.get('/missions', requireUserApi, async (req, res) => {
  const status = await getMissionStatus(req.user.id);
  res.json({ ok: true, ...status });
});

router.post('/missions/claim', requireUserApi, async (req, res) => {
  const target = parseInt(req.body?.target, 10);
  const tier = MISSION_TIERS.find((t) => t.target === target);
  if (!tier) {
    return res.status(400).json({ ok: false, error: 'Invalid mission tier.' });
  }

  const status = await getMissionStatus(req.user.id);
  const tierState = status.tiers.find((t) => t.target === target);
  if (!tierState || tierState.status === 'locked') {
    return res
      .status(400)
      .json({ ok: false, error: `Invite ${tierState?.remaining || target} more active members to unlock.` });
  }
  if (tierState.status === 'claimed') {
    return res.status(400).json({ ok: false, error: 'Reward already claimed today.' });
  }

  const today = getTodayDateStr();
  try {
    await db.transaction(async (tx) => {
      await tx.run('INSERT INTO mission_claims (user_id, tier_target, reward, claim_date) VALUES (?, ?, ?, ?)', [
        req.user.id,
        tier.target,
        tier.reward,
        today,
      ]);
      await tx.run('UPDATE users SET balance = balance + ? WHERE id = ?', [tier.reward, req.user.id]);
      await recordTransaction(
        req.user.id,
        'mission',
        'all',
        tier.reward,
        'credit',
        `Team Mission Reward (${tier.target} active members)`,
        tx
      );
    });
  } catch (_err) {
    return res.status(400).json({ ok: false, error: 'Could not claim mission reward.' });
  }

  res.json({ ok: true, reward: tier.reward, message: `Claimed +₹${tier.reward} mission reward!` });
});

// Team
router.get('/team', requireUserApi, async (req, res) => {
  const data = await getTeamData(req.user.id);
  res.json({
    ok: true,
    commission: data.commission,
    team_recharge: data.team_recharge,
    total_members: data.total_members,
    members: data.members.map((m) => ({
      id: m.id,
      name: m.name,
      masked_phone: maskPhone(m.phone),
      level: m.level,
      vip_level: m.vip_level,
      total_recharge: m.total_recharge,
      created_at: m.created_at,
    })),
  });
});

// Purchased Plans / Income Details
router.get('/purchase', requireUserApi, async (req, res) => {
  const rows = await db.all('SELECT * FROM user_plans WHERE user_id = ? ORDER BY id DESC', [req.user.id]);
  const active = rows.filter((r) => r.status === 'active');
  const invested = rows.reduce((s, r) => s + r.amount, 0);
  const dailyIncome = active.reduce((s, r) => s + r.daily_income, 0);

  res.json({
    ok: true,
    stats: {
      total_plans: rows.length,
      active_plans: active.length,
      invested,
      daily_income: dailyIncome,
    },
    plans: rows,
  });
});

// Account Records (/app/profit)
router.get('/profit', requireUserApi, async (req, res) => {
  const tab = String(req.query.tab || 'all').toLowerCase();
  let rows;
  if (tab === 'recharge') {
    rows = await getUserMergedRechargeRecords(req.user.id);
  } else if (tab === 'withdraw') {
    rows = (
      await db.all(
        'SELECT id, amount, fee, net_amount, realname, bank_account, ifsc, status, admin_note, created_at FROM withdrawals WHERE user_id = ? ORDER BY id DESC',
        [req.user.id]
      )
    ).map((w) => ({
      id: w.id,
      type: 'withdraw',
      direction: 'debit',
      amount: w.amount,
      fee: w.fee,
      net_amount: w.net_amount,
      realname: w.realname,
      bank_account: w.bank_account,
      ifsc: w.ifsc,
      status: w.status,
      admin_note: w.admin_note || '',
      description: 'Bank Withdrawal via IMPS/NEFT',
      created_at: w.created_at,
    }));
  } else {
    rows = (
      await db.all('SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 100', [req.user.id])
    ).map((t) => ({ ...t, status: 'approved' }));
  }
  res.json({ ok: true, tab, records: rows });
});

module.exports = router;
