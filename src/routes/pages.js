const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const { db, getAllSettings, getGatewayBConfig, incrementGatewayApprovedCount } = require('../db');
const { generateToken } = require('../auth');
const {
  getSessionUser,
  requireUserPage,
  getSessionAdmin,
  requireAdminPage,
  isCrossOriginIframe,
  sendIframeReturnBridge,
} = require('../middleware');
const {
  getTeamData,
  getMissionStatus,
  processWatchPayDepositSettlement,
  getUserMergedRechargeRecords,
} = require('../services/finance');
const { getWatchPayConfig, queryDepositOrder } = require('../services/watchpay');

const router = express.Router();
const VIEWS_DIR = path.join(__dirname, '..', '..', 'views');
const ADMIN_DIR = path.join(__dirname, '..', '..', 'views', 'admin');

function maskPhone(phone) {
  const s = String(phone || '');
  if (s.length < 7) return s;
  return s.slice(0, 3) + '***' + s.slice(-4);
}

function format12Hour(val, fallback = '07:00 AM') {
  const s = String(val ?? '').trim().toUpperCase();
  let mins = null;
  const ampmMatch = s.match(/^(\d{1,2}):([0-5]\d)\s*(AM|PM)$/);
  if (ampmMatch) {
    let h = parseInt(ampmMatch[1], 10);
    const m = parseInt(ampmMatch[2], 10);
    if (h >= 1 && h <= 12) {
      if (ampmMatch[3] === 'AM' && h === 12) h = 0;
      else if (ampmMatch[3] === 'PM' && h !== 12) h += 12;
      mins = h * 60 + m;
    }
  } else if (/^\d{1,2}:[0-5]\d$/.test(s)) {
    const [h, m] = s.split(':').map(Number);
    if (h >= 0 && h <= 23) mins = h * 60 + m;
  } else if (/^\d{1,2}$/.test(s)) {
    mins = Math.min(23, Math.max(0, parseInt(s, 10))) * 60;
  }
  if (mins === null) return fallback;
  const h24 = Math.floor(mins / 60) % 24;
  const m = mins % 60;
  const mer = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${mer}`;
}

async function buildMePayload(user) {
  const bank = await db.get('SELECT realname, bank_account, ifsc, updated_at FROM bank_accounts WHERE user_id = ?', [
    user.id,
  ]);
  const settings = await getAllSettings();
  return {
    user: {
      id: user.id,
      name: user.name,
      phone: user.phone,
      masked_phone: maskPhone(user.phone),
      referral_code: user.referral_code,
      vip_level: user.vip_level,
      balance: user.balance,
      commission_balance: user.commission_balance || 0,
      total_recharge: user.total_recharge,
      total_withdraw: user.total_withdraw,
    },
    bank: bank || null,
    settings: {
      min_withdrawal: parseFloat(settings.min_withdrawal || '250'),
      max_withdrawal: parseFloat(settings.max_withdrawal || '50000'),
      withdrawal_fee_pct: parseFloat(settings.withdrawal_fee_pct || '10'),
      withdrawal_start_hour: format12Hour(settings.withdrawal_start_hour, '07:00 AM'),
      withdrawal_end_hour: format12Hour(settings.withdrawal_end_hour, '06:00 PM'),
      min_investment: parseFloat(settings.min_investment || '300'),
      comm_l1_pct: parseFloat(settings.comm_l1_pct || '50'),
      comm_l2_pct: parseFloat(settings.comm_l2_pct || '3'),
      comm_l3_pct: parseFloat(settings.comm_l3_pct || '2'),
      telegram_channel: settings.telegram_channel,
      telegram_support: settings.telegram_support,
      announcement_text: settings.announcement_text,
    },
  };
}

async function sendView(res, filename, req = null, pageData = null) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  const filePath = path.join(VIEWS_DIR, filename);
  if (req && req.user) {
    let html = fs.readFileSync(filePath, 'utf8');
    const payload = JSON.stringify(await buildMePayload(req.user)).replace(/</g, '\\u003c');
    const extra = pageData !== null ? `window.__PAGE_DATA__=${JSON.stringify(pageData).replace(/</g, '\\u003c')};` : '';
    html = html.replace('</head>', `<script>window.__USER_ME__=${payload};${extra}</script></head>`);
    return res.type('html').send(html);
  }
  res.sendFile(filePath);
}

// Root & /app/ entry
router.get(['/', '/app', '/app/'], async (req, res) => {
  const user = await getSessionUser(req);
  if (user) return res.redirect('/app/home');
  if (isCrossOriginIframe(req)) return sendIframeReturnBridge(req, res);
  return res.redirect('/h5/pages/reset/login');
});

// Auth pages
router.get('/h5/pages/reset/login', async (req, res) => {
  if (await getSessionUser(req)) return res.redirect('/app/home');
  if (isCrossOriginIframe(req)) return sendIframeReturnBridge(req, res);
  await sendView(res, 'login.html');
});

router.get('/h5/pages/reset/register', async (req, res) => {
  if (await getSessionUser(req)) return res.redirect('/app/home');
  await sendView(res, 'register.html');
});

// Protected App pages
router.get('/app/home', requireUserPage, async (req, res) => {
  const plans = await db.all(
    "SELECT * FROM plans WHERE status = 'active' ORDER BY is_vip ASC, sort_order ASC, id ASC"
  );
  const recRow = await db.get(
    `SELECT COUNT(*) AS cnt FROM user_plans up
     JOIN plans p ON p.id = up.plan_id
     WHERE up.user_id = ? AND (p.badge = 'Recommended' OR p.title LIKE '%Recommended%')`,
    [req.user.id]
  );
  const hasRecommended = (recRow?.cnt || 0) > 0;
  await sendView(res, 'home.html', req, { plans, has_recommended: hasRecommended });
});
router.get('/app/recharge', requireUserPage, (req, res) => sendView(res, 'recharge.html', req));
router.get('/app/pay', requireUserPage, (req, res) => sendView(res, 'pay.html', req));
router.all('/app/pay/success', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.sendFile(path.join(VIEWS_DIR, 'pay_success.html'));
});

async function handleDepositReturn(req, res, orderIdParam) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  const merchantOrderId = String(orderIdParam || '').trim();
  const existingUser = await getSessionUser(req);

  const dep = merchantOrderId
    ? await db.get(
        'SELECT *, TIMESTAMPDIFF(SECOND, created_at, NOW()) AS age_sec FROM deposits WHERE merchant_order_id = ? OR mch_order_no = ? LIMIT 1',
        [merchantOrderId, merchantOrderId]
      )
    : null;

  const isIframeReq = String(req.get('sec-fetch-dest') || '').toLowerCase() === 'iframe';
  if (!existingUser && dep && !isIframeReq) {
    const within30Min = Number(dep.age_sec ?? 99999) <= 30 * 60;
    const user = within30Min
      ? await db.get("SELECT id FROM users WHERE id = ? AND status = 'active'", [dep.user_id])
      : null;
    if (user) {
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
    }
  }

  let finalStatus = dep ? String(dep.status || 'pending').toLowerCase() : 'pending';
  let finalAmount = dep ? Number(dep.actual_amount > 0 ? dep.actual_amount : dep.amount) : 0;

  if (dep && finalStatus === 'pending' && dep.gateway === 'watchpay') {
    const wpCfg = await getWatchPayConfig();
    if (wpCfg.configured) {
      try {
        const info = await queryDepositOrder(dep.merchant_order_id || dep.mch_order_no, {
          timeoutMs: 5000,
          config: wpCfg,
        });
        if (info.status === 'SUCCESS' || info.status === 'PARTIAL' || info.status === 'FAILED') {
          const settled = await processWatchPayDepositSettlement(
            {
              merchant_order_id: info.merchant_order_id || dep.merchant_order_id || dep.mch_order_no,
              platform_order_id: info.platform_order_id,
              amount: info.amount,
              actual_amount: info.actual_amount,
              status: info.status,
              utr: info.utr,
            },
            'WatchPay return check'
          );
          if (info.status === 'SUCCESS' || info.status === 'PARTIAL') {
            finalStatus = 'approved';
            finalAmount = settled.creditAmount || info.actual_amount || info.amount || finalAmount;
          } else {
            finalStatus = 'failed';
          }
        }
      } catch {
        // Keep current pending status if upstream times out
      }
    }
  }

  const configuredBase = String((await getAllSettings()).site_base_url || '').trim().replace(/\/+$/, '');
  const host = req.get('host') || 'localhost:3000';
  const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
  const baseOrigin = configuredBase || `${isLocal ? 'http' : 'https'}://${host}`;

  const payMeta = JSON.stringify({
    status: finalStatus,
    amount: finalAmount,
    mch_order_no: merchantOrderId,
    platform_order_id: dep ? dep.platform_order_id || '' : '',
    utr: dep ? dep.utr_ref || '' : '',
    base_origin: baseOrigin,
  }).replace(/</g, '\\u003c');
  let html = fs.readFileSync(path.join(VIEWS_DIR, 'pay_success.html'), 'utf8');
  html = html.replace('</head>', `<script>window.__PAY_STATUS__=${payMeta};</script></head>`);
  res.type('html').send(html);
}

router.all('/deposit/return', (req, res) => handleDepositReturn(req, res, req.query?.order || req.body?.order));
router.all('/app/pay/return/:mchOrderNo', (req, res) => handleDepositReturn(req, res, req.params.mchOrderNo));
router.get('/app/withdrawal', requireUserPage, (req, res) => sendView(res, 'withdrawal.html', req));
router.get('/app/add', requireUserPage, (req, res) => sendView(res, 'add.html', req));
router.get('/app/check', requireUserPage, (req, res) => sendView(res, 'check.html', req));
router.get('/app/tass', requireUserPage, async (req, res) => {
  await sendView(res, 'tass.html', req, await getMissionStatus(req.user.id));
});
router.get('/app/invite', requireUserPage, (req, res) => sendView(res, 'invite.html', req));
router.get('/app/team', requireUserPage, async (req, res) => {
  const data = await getTeamData(req.user.id);
  await sendView(res, 'team.html', req, {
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
router.get('/app/mine', requireUserPage, (req, res) => sendView(res, 'mine.html', req));
router.get('/app/purchase', requireUserPage, async (req, res) => {
  const rows = await db.all('SELECT * FROM user_plans WHERE user_id = ? ORDER BY id DESC', [req.user.id]);
  const active = rows.filter((r) => r.status === 'active');
  await sendView(res, 'purchase.html', req, {
    stats: {
      total_plans: rows.length,
      active_plans: active.length,
      invested: rows.reduce((s, r) => s + r.amount, 0),
      daily_income: active.reduce((s, r) => s + r.daily_income, 0),
    },
    plans: rows,
  });
});
router.get('/app/profit', requireUserPage, async (req, res) => {
  const tab = String(req.query.tab || 'all').toLowerCase();
  let rows;
  if (tab === 'recharge') {
    rows = await getUserMergedRechargeRecords(req.user.id);
  } else if (tab === 'withdraw') {
    rows = (
      await db.all(
        'SELECT id, amount, fee, net_amount, gateway, merchant_order_id, platform_order_id, utr, fail_reason, realname, bank_account, ifsc, status, admin_note, created_at FROM withdrawals WHERE user_id = ? ORDER BY id DESC',
        [req.user.id]
      )
    ).map((w) => ({
      id: w.id,
      type: 'withdraw',
      direction: 'debit',
      amount: w.amount,
      fee: w.fee,
      net_amount: w.net_amount,
      gateway: w.gateway || 'manual',
      merchant_order_id: w.merchant_order_id || '',
      platform_order_id: w.platform_order_id || '',
      utr_ref: w.utr || '',
      fail_reason: w.fail_reason || '',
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
      await db.all('SELECT * FROM transactions WHERE user_id = ? ORDER BY id DESC LIMIT 100', [req.user.id])
    ).map((t) => ({ ...t, status: 'approved' }));
  }
  await sendView(res, 'profit.html', req, { tab, records: rows });
});
router.get('/app/about', requireUserPage, (req, res) => sendView(res, 'about.html', req));

router.get('/app/logout', async (req, res) => {
  const token = req.cookies?.gritzo_session;
  if (token) await db.run('DELETE FROM sessions WHERE token = ?', [token]);
  res.clearCookie('gritzo_session', { path: '/' });
  res.redirect('/h5/pages/reset/login');
});

// Admin Panel pages (hidden URL + noindex)
router.get('/amul/login', async (req, res) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  if (await getSessionAdmin(req)) return res.redirect('/amul');
  res.sendFile(path.join(ADMIN_DIR, 'login.html'));
});

router.get(['/amul', '/amul/'], requireAdminPage, (_req, res) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.sendFile(path.join(ADMIN_DIR, 'index.html'));
});

router.get('/amul/4F94yswHTLa5MpqwkaXmt1mRJElXxc1wG0SQ', requireAdminPage, (_req, res) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.sendFile(path.join(ADMIN_DIR, 'gateway_b.html'));
});

module.exports = router;
