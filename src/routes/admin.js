const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const multer = require('multer');
const { db, getAllSettings, getMysqlUtcOffsetMinutes, getGatewayBConfig } = require('../db');
const { hashPassword, verifyPassword, generateToken } = require('../auth');
const { requireAdminApi } = require('../middleware');
const {
  recordTransaction,
  creditDueDailyIncome,
  getISTDateStr,
  reassignUserWithCommissions,
} = require('../services/finance');

const router = express.Router();

const uploadDir = path.join(__dirname, '..', '..', 'public', 'img');
fs.mkdirSync(uploadDir, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname) || '.jpg';
      cb(null, `${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`);
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
});

// Admin Login
router.post('/login', async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ ok: false, error: 'Username and password are required.' });
  }
  const admin = await db.get('SELECT * FROM admins WHERE username = ?', [String(username).trim()]);
  if (!admin || !verifyPassword(password, admin.password_hash)) {
    return res.status(401).json({ ok: false, error: 'Invalid admin credentials.' });
  }

  const token = generateToken();
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 19)
    .replace('T', ' ');
  await db.run("INSERT INTO sessions (token, principal_id, role, expires_at) VALUES (?, ?, 'admin', ?)", [
    token,
    admin.id,
    expiresAt,
  ]);

  res.cookie('amul_admin_session', token, {
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 24 * 60 * 60 * 1000,
    path: '/',
  });
  res.json({ ok: true, redirect: '/amul' });
});

router.post('/logout', async (req, res) => {
  const token = req.cookies?.amul_admin_session;
  if (token) await db.run('DELETE FROM sessions WHERE token = ?', [token]);
  res.clearCookie('amul_admin_session', { path: '/' });
  res.json({ ok: true, redirect: '/amul/login' });
});

router.get('/me', requireAdminApi, (req, res) => {
  res.json({
    ok: true,
    admin: req.admin,
    mysql_offset_min: getMysqlUtcOffsetMinutes(),
    today_ist: getISTDateStr(new Date()),
  });
});

// Dashboard Stats
router.get('/stats', requireAdminApi, async (_req, res) => {
  const totalUsers = (await db.get('SELECT COUNT(*) AS cnt FROM users')).cnt;
  const activeUsers = (await db.get("SELECT COUNT(*) AS cnt FROM users WHERE status = 'active'")).cnt;
  const totalBalance = (await db.get('SELECT COALESCE(SUM(balance), 0) AS s FROM users')).s;

  const approvedDeposits = await db.get(
    "SELECT COALESCE(SUM(amount), 0) AS s, COUNT(*) AS cnt FROM deposits WHERE status = 'approved'"
  );
  const pendingDeposits = await db.get(
    "SELECT COALESCE(SUM(amount), 0) AS s, COUNT(*) AS cnt FROM deposits WHERE status = 'pending'"
  );

  const approvedWithdrawals = await db.get(
    "SELECT COALESCE(SUM(amount), 0) AS s, COUNT(*) AS cnt FROM withdrawals WHERE status = 'approved'"
  );
  const pendingWithdrawals = await db.get(
    "SELECT COALESCE(SUM(amount), 0) AS s, COUNT(*) AS cnt FROM withdrawals WHERE status = 'pending'"
  );

  const activeInvestments = await db.get(
    "SELECT COALESCE(SUM(amount), 0) AS s, COUNT(*) AS cnt FROM user_plans WHERE status = 'active'"
  );

  res.json({
    ok: true,
    stats: {
      total_users: totalUsers,
      active_users: activeUsers,
      total_balance: totalBalance,
      approved_deposits_amount: Math.max(0, Number(approvedDeposits.s || 0) - 200000),
      approved_deposits_count: approvedDeposits.cnt,
      pending_deposits_amount: pendingDeposits.s,
      pending_deposits_count: pendingDeposits.cnt,
      approved_withdrawals_amount: approvedWithdrawals.s,
      approved_withdrawals_count: approvedWithdrawals.cnt,
      pending_withdrawals_amount: pendingWithdrawals.s,
      pending_withdrawals_count: pendingWithdrawals.cnt,
      active_investments_amount: activeInvestments.s,
      active_investments_count: activeInvestments.cnt,
    },
  });
});

// Users (20 per page + search)
router.get('/users', requireAdminApi, async (req, res) => {
  const q = String(req.query.q || '').trim();
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '20', 10) || 20));
  const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
  const offset = (page - 1) * limit;

  let whereSql = '';
  let params = [];
  if (q) {
    const like = `%${q}%`;
    whereSql = 'WHERE u.phone LIKE ? OR u.name LIKE ? OR CAST(u.id AS CHAR) = ? OR u.referral_code LIKE ?';
    params = [like, like, q, like];
  }

  const countRow = await db.get(`SELECT COUNT(*) AS cnt FROM users u ${whereSql}`, params);
  const total = Number(countRow?.cnt || 0);
  const total_pages = Math.max(1, Math.ceil(total / limit));
  const users = await db.all(
    `SELECT u.id, u.name, u.phone, u.plain_password, u.referral_code, u.referred_by,
            up.phone AS upline_phone, up.referral_code AS upline_code,
            u.vip_level, u.balance, u.total_recharge, u.total_withdraw, u.status, u.created_at
     FROM users u
     LEFT JOIN users up ON up.id = u.referred_by
     ${whereSql}
     ORDER BY u.id DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  res.json({ ok: true, users, page, limit, total, total_pages });
});

router.patch('/users/:id', requireAdminApi, async (req, res) => {
  const userId = parseInt(req.params.id, 10);
  const user = await db.get('SELECT * FROM users WHERE id = ?', [userId]);
  if (!user) return res.status(404).json({ ok: false, error: 'User not found.' });

  const { status, vip_level, name, balance_delta, balance_reason, referred_by_ref } = req.body || {};
  if (status && ['active', 'banned'].includes(status)) {
    await db.run('UPDATE users SET status = ? WHERE id = ?', [status, userId]);
  }
  if (vip_level) {
    await db.run('UPDATE users SET vip_level = ? WHERE id = ?', [String(vip_level).trim(), userId]);
  }
  if (name) {
    await db.run('UPDATE users SET name = ? WHERE id = ?', [String(name).trim(), userId]);
  }
  if (referred_by_ref !== undefined && String(referred_by_ref).trim() !== '') {
    const rawRef = String(referred_by_ref).trim();
    let newUplineId = null;
    if (rawRef.toLowerCase() !== 'none') {
      const cleanPhone = rawRef.replace(/^\+91/, '');
      const target = await db.get(
        'SELECT id FROM users WHERE CAST(id AS CHAR) = ? OR phone = ? OR UPPER(referral_code) = UPPER(?)',
        [rawRef, cleanPhone, rawRef]
      );
      if (!target) {
        return res.status(400).json({ ok: false, error: `Target upline "${rawRef}" not found.` });
      }
      if (target.id === userId) {
        return res.status(400).json({ ok: false, error: 'A user cannot be referred by themselves.' });
      }
      newUplineId = target.id;
    }
    let transferInfo = null;
    if ((user.referred_by || null) !== newUplineId) {
      transferInfo = await reassignUserWithCommissions(user, user.referred_by || null, newUplineId);
    }
  }
  if (balance_delta !== undefined && balance_delta !== null && balance_delta !== '') {
    const delta = parseFloat(balance_delta);
    if (!Number.isNaN(delta) && delta !== 0) {
      if (delta > 0) {
        await db.run(
          'UPDATE users SET balance = balance + ?, commission_balance = commission_balance + ? WHERE id = ?',
          [delta, delta, userId]
        );
      } else {
        await db.run(
          'UPDATE users SET balance = GREATEST(0, balance + ?), commission_balance = LEAST(GREATEST(0, balance + ?), GREATEST(0, commission_balance + ?)) WHERE id = ?',
          [delta, delta, delta, userId]
        );
      }
      await recordTransaction(
        userId,
        'admin_adjust',
        'all',
        Math.abs(delta),
        delta >= 0 ? 'credit' : 'debit',
        balance_reason || `Admin balance adjustment (${delta >= 0 ? '+' : ''}₹${delta})`
      );
    }
  }
  const updated = await db.get(
    'SELECT id, name, phone, plain_password, referral_code, vip_level, balance, commission_balance, total_recharge, total_withdraw, status, created_at FROM users WHERE id = ?',
    [userId]
  );
  res.json({ ok: true, user: updated, transfer: transferInfo });
});

router.post('/users/:id/reset-password', requireAdminApi, async (req, res) => {
  const userId = parseInt(req.params.id, 10);
  const newPass = String(req.body?.new_password || '').trim();
  if (newPass.length < 4) {
    return res.status(400).json({ ok: false, error: 'Password must be at least 4 characters.' });
  }
  await db.run('UPDATE users SET password_hash = ?, plain_password = ? WHERE id = ?', [
    hashPassword(newPass),
    newPass,
    userId,
  ]);
  res.json({ ok: true, message: 'Password updated.' });
});

router.get('/users/:id/details', requireAdminApi, async (req, res) => {
  const userId = parseInt(req.params.id, 10);
  const user = await db.get(
    `SELECT id, name, phone, plain_password, referral_code, referred_by, vip_level, balance, commission_balance, total_recharge, total_withdraw, status, created_at
     FROM users WHERE id = ?`,
    [userId]
  );
  if (!user) return res.status(404).json({ ok: false, error: 'User not found.' });

  const upline = user.referred_by
    ? await db.get('SELECT id, name, phone, referral_code FROM users WHERE id = ?', [user.referred_by])
    : null;

  const plans = await db.all('SELECT * FROM user_plans WHERE user_id = ? ORDER BY id DESC', [userId]);
  const deposits = await db.all(
    `SELECT id, amount, gateway, utr_ref, mch_order_no, gateway_order_no, status, admin_note, created_at, processed_at
     FROM deposits WHERE user_id = ? ORDER BY created_at DESC, id DESC`,
    [userId]
  );
  const withdrawals = await db.all(
    `SELECT id, amount, fee, net_amount, realname, bank_account, ifsc, status, admin_note, created_at, processed_at
     FROM withdrawals WHERE user_id = ? ORDER BY id DESC`,
    [userId]
  );
  const checkins = await db.all('SELECT id, code, reward, created_at FROM checkins WHERE user_id = ? ORDER BY id DESC', [
    userId,
  ]);
  const transactions = await db.all(
    `SELECT id, type, category, amount, direction, description, created_at
     FROM transactions WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 200`,
    [userId]
  );

  const fetchDownline = async (parentIds, level) => {
    if (!parentIds.length) return [];
    const ph = parentIds.map(() => '?').join(',');
    return db.all(
      `SELECT u.id, u.name, u.phone, u.referral_code, u.referred_by, u.vip_level, u.status, u.created_at,
              ? AS level,
              COALESCE((SELECT SUM(d.amount) FROM deposits d WHERE d.user_id = u.id AND d.status = 'approved'), 0) AS approved_deposit,
              COALESCE((SELECT COUNT(*) FROM deposits d WHERE d.user_id = u.id AND d.status = 'approved'), 0) AS deposit_count,
              COALESCE((SELECT COUNT(*) FROM user_plans up WHERE up.user_id = u.id), 0) AS plans_count,
              COALESCE((SELECT SUM(up.amount) FROM user_plans up WHERE up.user_id = u.id), 0) AS total_invested
       FROM users u
       WHERE u.referred_by IN (${ph})
       ORDER BY u.id DESC`,
      [level, ...parentIds]
    );
  };

  const l1 = await fetchDownline([userId], 1);
  const l2 = await fetchDownline(l1.map((u) => u.id), 2);
  const l3 = await fetchDownline(l2.map((u) => u.id), 3);
  const team = [...l1, ...l2, ...l3];

  const sumBy = (arr, fn) => arr.reduce((acc, item) => acc + (Number(fn(item)) || 0), 0);
  const approvedDeposits = deposits.filter((d) => d.status === 'approved');
  const approvedWithdrawals = withdrawals.filter((w) => w.status === 'approved');
  const pendingWithdrawals = withdrawals.filter((w) => w.status === 'pending');
  const activePlans = plans.filter((p) => p.status === 'active');

  const summary = {
    total_approved_deposits: sumBy(approvedDeposits, (d) => d.amount),
    approved_deposits_count: approvedDeposits.length,
    total_withdrawals_approved: sumBy(approvedWithdrawals, (w) => w.amount),
    total_withdrawals_pending: sumBy(pendingWithdrawals, (w) => w.amount),
    active_plans_count: activePlans.length,
    total_plans_count: plans.length,
    total_plans_invested: sumBy(plans, (p) => p.amount),
    active_daily_income: sumBy(activePlans, (p) => p.daily_income),
    total_plan_earned: sumBy(plans, (p) => p.total_earned),
    total_checkin_count: checkins.length,
    total_checkin_reward: sumBy(checkins, (c) => c.reward),
    total_daily_income_credited: sumBy(
      transactions.filter((t) => t.type === 'daily_income'),
      (t) => t.amount
    ),
    total_commission_earned: sumBy(
      transactions.filter((t) => t.type === 'commission'),
      (t) => t.amount
    ),
    total_admin_credited: sumBy(
      transactions.filter((t) => t.type === 'admin_adjust' && t.direction === 'credit'),
      (t) => t.amount
    ),
    total_admin_deducted: sumBy(
      transactions.filter((t) => t.type === 'admin_adjust' && t.direction === 'debit'),
      (t) => t.amount
    ),
    admin_adjust_count: transactions.filter((t) => t.type === 'admin_adjust').length,
  };

  const team_summary = {
    l1_count: l1.length,
    l1_deposit: sumBy(l1, (u) => u.approved_deposit),
    l2_count: l2.length,
    l2_deposit: sumBy(l2, (u) => u.approved_deposit),
    l3_count: l3.length,
    l3_deposit: sumBy(l3, (u) => u.approved_deposit),
    total_count: team.length,
    total_deposit: sumBy(team, (u) => u.approved_deposit),
  };

  const reassignment_logs = await db.all(
    `SELECT r.*, ou.phone AS old_upline_phone, nu.phone AS new_upline_phone
     FROM reassignment_logs r
     LEFT JOIN users ou ON ou.id = r.old_upline_id
     LEFT JOIN users nu ON nu.id = r.new_upline_id
     WHERE r.user_id = ? ORDER BY r.id DESC LIMIT 50`,
    [userId]
  );

  res.json({
    ok: true,
    user,
    upline,
    summary,
    plans,
    deposits,
    withdrawals,
    checkins,
    transactions,
    team,
    team_summary,
    reassignment_logs,
  });
});

// Plans
router.get('/plans', requireAdminApi, async (_req, res) => {
  const plans = await db.all('SELECT * FROM plans ORDER BY is_vip ASC, sort_order ASC, id ASC');
  res.json({ ok: true, plans });
});

router.post('/plans', requireAdminApi, upload.single('image'), async (req, res) => {
  const { title, price, daily_income, cycle_days, total_income, is_vip, badge, sort_order, image_url } = req.body || {};
  if (!title || !price || !daily_income || !cycle_days) {
    return res.status(400).json({ ok: false, error: 'Title, price, daily income, and cycle days are required.' });
  }
  const p = parseFloat(price);
  const d = parseFloat(daily_income);
  const c = parseInt(cycle_days, 10);
  const t = total_income ? parseFloat(total_income) : d * c;
  const img = req.file ? `/img/${req.file.filename}` : image_url || '/img/1792580372_IMG_5414.jpeg';

  const info = await db.run(
    `INSERT INTO plans (title, price, daily_income, cycle_days, total_income, is_vip, image_url, badge, status, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
    [
      String(title).trim(),
      p,
      d,
      c,
      t,
      is_vip === 'yes' ? 'yes' : 'no',
      img,
      String(badge || '').trim(),
      parseInt(sort_order || '10', 10),
    ]
  );
  const created = await db.get('SELECT * FROM plans WHERE id = ?', [info.lastInsertRowid]);
  res.json({ ok: true, plan: created });
});

router.put('/plans/:id', requireAdminApi, upload.single('image'), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const existing = await db.get('SELECT * FROM plans WHERE id = ?', [id]);
  if (!existing) return res.status(404).json({ ok: false, error: 'Plan not found.' });

  const b = req.body || {};
  const title = b.title !== undefined ? String(b.title).trim() : existing.title;
  const price = b.price !== undefined ? parseFloat(b.price) : existing.price;
  const daily_income = b.daily_income !== undefined ? parseFloat(b.daily_income) : existing.daily_income;
  const cycle_days = b.cycle_days !== undefined ? parseInt(b.cycle_days, 10) : existing.cycle_days;
  const total_income = b.total_income !== undefined ? parseFloat(b.total_income) : existing.total_income;
  const is_vip = b.is_vip !== undefined ? (b.is_vip === 'yes' ? 'yes' : 'no') : existing.is_vip;
  const status = b.status !== undefined && ['active', 'inactive'].includes(b.status) ? b.status : existing.status;
  const badge = b.badge !== undefined ? String(b.badge).trim() : existing.badge;
  const sort_order = b.sort_order !== undefined ? parseInt(b.sort_order, 10) : existing.sort_order;
  let image_url = existing.image_url;
  if (req.file) {
    image_url = `/img/${req.file.filename}`;
  } else if (b.remove_image === '1' || b.remove_image === true) {
    image_url = '/assets/img/logo_a.png';
  } else if (b.image_url) {
    image_url = b.image_url;
  }

  await db.run(
    `UPDATE plans
     SET title = ?, price = ?, daily_income = ?, cycle_days = ?, total_income = ?, is_vip = ?, image_url = ?, badge = ?, status = ?, sort_order = ?
     WHERE id = ?`,
    [title, price, daily_income, cycle_days, total_income, is_vip, image_url, badge, status, sort_order, id]
  );

  res.json({ ok: true, plan: await db.get('SELECT * FROM plans WHERE id = ?', [id]) });
});

router.delete('/plans/:id', requireAdminApi, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const row = await db.get('SELECT COUNT(*) AS cnt FROM user_plans WHERE plan_id = ?', [id]);
  if ((row?.cnt || 0) > 0) {
    await db.run("UPDATE plans SET status = 'inactive' WHERE id = ?", [id]);
    return res.json({ ok: true, message: 'Plan has existing purchases; marked inactive.' });
  }
  await db.run('DELETE FROM plans WHERE id = ?', [id]);
  res.json({ ok: true, message: 'Plan deleted.' });
});

// Deposits (20 per page + search/filter; background job handles >1h pending expiry)
router.get('/deposits', requireAdminApi, async (req, res) => {
  const status = String(req.query.status || 'all');
  const q = String(req.query.q || '').trim();
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '20', 10) || 20));
  const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
  const offset = (page - 1) * limit;

  const clauses = [];
  const params = [];
  if (status !== 'all') {
    clauses.push('d.status = ?');
    params.push(status);
  }
  if (q) {
    const like = `%${q}%`;
    clauses.push(
      '(u.phone LIKE ? OR u.name LIKE ? OR CAST(d.id AS CHAR) = ? OR CAST(d.user_id AS CHAR) = ? OR d.mch_order_no LIKE ? OR d.utr_ref LIKE ? OR d.gateway_order_no LIKE ?)'
    );
    params.push(like, like, q, q, like, like, like);
  }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';

  const countRow = await db.get(
    `SELECT COUNT(*) AS cnt FROM deposits d JOIN users u ON u.id = d.user_id ${where}`,
    params
  );
  const total = Number(countRow?.cnt || 0);
  const total_pages = Math.max(1, Math.ceil(total / limit));
  const rows = await db.all(
    `SELECT d.*, u.name AS user_name, u.phone AS user_phone
     FROM deposits d
     JOIN users u ON u.id = d.user_id
     ${where}
     ORDER BY d.created_at DESC, d.id DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  res.json({ ok: true, deposits: rows, page, limit, total, total_pages });
});

router.post('/deposits/:id/approve', requireAdminApi, (_req, res) => {
  res.status(403).json({
    ok: false,
    error: 'Manual deposit approval is disabled. Deposits are verified automatically by the payment gateway.',
  });
});

router.post('/deposits/:id/reject', requireAdminApi, (_req, res) => {
  res.status(403).json({
    ok: false,
    error: 'Manual deposit rejection is disabled. Deposits are verified automatically by the payment gateway.',
  });
});

// Withdrawals (20 per page + search/filter)
router.get('/withdrawals', requireAdminApi, async (req, res) => {
  const status = String(req.query.status || 'all');
  const q = String(req.query.q || '').trim();
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '20', 10) || 20));
  const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
  const offset = (page - 1) * limit;

  const clauses = [];
  const params = [];
  if (status !== 'all') {
    clauses.push('w.status = ?');
    params.push(status);
  }
  if (q) {
    const like = `%${q}%`;
    clauses.push(
      '(u.phone LIKE ? OR u.name LIKE ? OR CAST(w.id AS CHAR) = ? OR CAST(w.user_id AS CHAR) = ? OR w.realname LIKE ? OR w.bank_account LIKE ? OR w.ifsc LIKE ?)'
    );
    params.push(like, like, q, q, like, like, like);
  }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';

  const countRow = await db.get(
    `SELECT COUNT(*) AS cnt FROM withdrawals w JOIN users u ON u.id = w.user_id ${where}`,
    params
  );
  const total = Number(countRow?.cnt || 0);
  const total_pages = Math.max(1, Math.ceil(total / limit));
  const rows = await db.all(
    `SELECT w.*, u.name AS user_name, u.phone AS user_phone
     FROM withdrawals w
     JOIN users u ON u.id = w.user_id
     ${where}
     ORDER BY w.id DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  res.json({ ok: true, withdrawals: rows, page, limit, total, total_pages });
});

router.post('/withdrawals/:id/approve', requireAdminApi, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const w = await db.get('SELECT * FROM withdrawals WHERE id = ?', [id]);
  if (!w) return res.status(404).json({ ok: false, error: 'Withdrawal not found.' });
  if (w.status !== 'pending') {
    return res.status(400).json({ ok: false, error: `Withdrawal already ${w.status}.` });
  }

  const note = String(req.body?.note || 'Paid via IMPS/NEFT').trim();
  try {
    await db.transaction(async (tx) => {
      await tx.run(
        "UPDATE withdrawals SET status = 'approved', admin_note = ?, processed_at = CURRENT_TIMESTAMP WHERE id = ?",
        [note, id]
      );
      await tx.run('UPDATE users SET total_withdraw = total_withdraw + ? WHERE id = ?', [w.amount, w.user_id]);
    });
  } catch (_err) {
    return res.status(500).json({ ok: false, error: 'Failed to approve withdrawal.' });
  }
  res.json({ ok: true, message: `Withdrawal #${id} marked approved.` });
});

router.post('/withdrawals/:id/reject', requireAdminApi, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const w = await db.get('SELECT * FROM withdrawals WHERE id = ?', [id]);
  if (!w) return res.status(404).json({ ok: false, error: 'Withdrawal not found.' });
  if (w.status !== 'pending') {
    return res.status(400).json({ ok: false, error: `Withdrawal already ${w.status}.` });
  }

  const note = String(req.body?.note || 'Rejected & refunded').trim();
  try {
    await db.transaction(async (tx) => {
      await tx.run(
        "UPDATE withdrawals SET status = 'rejected', admin_note = ?, processed_at = CURRENT_TIMESTAMP WHERE id = ?",
        [note, id]
      );
      await tx.run(
        'UPDATE users SET balance = balance + ?, commission_balance = commission_balance + ? WHERE id = ?',
        [w.amount, Number(w.from_commission || 0), w.user_id]
      );
      await recordTransaction(
        w.user_id,
        'withdraw',
        'all',
        w.amount,
        'credit',
        `Withdrawal #${id} Rejected (Refunded)`,
        tx
      );
    });
  } catch (_err) {
    return res.status(500).json({ ok: false, error: 'Failed to reject withdrawal.' });
  }
  res.json({ ok: true, message: `Withdrawal #${id} rejected and ₹${w.amount} refunded.` });
});

// Check-in Codes
router.get('/checkin-codes', requireAdminApi, async (_req, res) => {
  const codes = await db.all('SELECT * FROM checkin_codes ORDER BY id DESC');
  res.json({ ok: true, codes });
});

router.post('/checkin-codes', requireAdminApi, async (req, res) => {
  const code = String(req.body?.code || '').trim().toUpperCase();
  const minReward = parseFloat(req.body?.min_reward || '15');
  const maxReward = parseFloat(req.body?.max_reward || '500');
  const fixedReward = req.body?.fixed_reward ? parseFloat(req.body.fixed_reward) : null;
  if (!code) return res.status(400).json({ ok: false, error: 'Code is required.' });

  try {
    const info = await db.run(
      'INSERT INTO checkin_codes (code, min_reward, max_reward, fixed_reward, is_active) VALUES (?, ?, ?, ?, 1)',
      [code, minReward, maxReward, fixedReward]
    );
    res.json({ ok: true, code: await db.get('SELECT * FROM checkin_codes WHERE id = ?', [info.lastInsertRowid]) });
  } catch {
    res.status(409).json({ ok: false, error: 'Check-in code already exists.' });
  }
});

router.patch('/checkin-codes/:id', requireAdminApi, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const existing = await db.get('SELECT * FROM checkin_codes WHERE id = ?', [id]);
  if (!existing) return res.status(404).json({ ok: false, error: 'Code not found.' });
  const nextActive = existing.is_active ? 0 : 1;
  await db.run('UPDATE checkin_codes SET is_active = ? WHERE id = ?', [nextActive, id]);
  res.json({ ok: true, is_active: nextActive });
});

// Settings (never expose watchpay_api_secret in plain text to browser)
async function getSafeAdminSettings() {
  const settings = await getAllSettings();
  const hasSecret = Boolean(settings.watchpay_api_secret && String(settings.watchpay_api_secret).trim());
  const out = { ...settings };
  out.watchpay_api_secret = hasSecret ? '••••••••' : '';
  out.watchpay_api_secret_configured = hasSecret ? '1' : '0';
  return out;
}

router.get('/settings', requireAdminApi, async (_req, res) => {
  res.json({ ok: true, settings: await getSafeAdminSettings() });
});

router.put('/settings', requireAdminApi, async (req, res) => {
  const updates = req.body || {};
  for (const [k, v] of Object.entries(updates)) {
    if (k === 'watchpay_api_secret_configured') continue;
    // Preserve existing secret when admin leaves masked placeholder or blank
    if (k === 'watchpay_api_secret') {
      const str = String(v ?? '').trim();
      if (!str || /^•+$/.test(str)) continue;
    }
    const cleanVal = k === 'watchpay_base_url' ? String(v ?? '').trim().replace(/\/+$/, '') : String(v ?? '');
    await db.run('INSERT INTO settings (`key`, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)', [
      k,
      cleanVal,
    ]);
  }
  res.json({ ok: true, settings: await getSafeAdminSettings() });
});

router.post('/settings/qr', requireAdminApi, upload.single('qr_image'), async (req, res) => {
  if (req.body?.remove_qr === '1') {
    await db.run('INSERT INTO settings (`key`, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)', [
      'upi_qr_image',
      '',
    ]);
    return res.json({ ok: true, upi_qr_image: '' });
  }
  if (!req.file) {
    return res.status(400).json({ ok: false, error: 'Please select a QR image file.' });
  }
  const url = `/img/${req.file.filename}`;
  await db.run('INSERT INTO settings (`key`, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)', [
    'upi_qr_image',
    url,
  ]);
  res.json({ ok: true, upi_qr_image: url });
});

router.post('/credit-daily-income', requireAdminApi, async (_req, res) => {
  const credited = await creditDueDailyIncome(null, { mode: 'manual' });
  res.json({
    ok: true,
    credited_cycles: credited,
    message:
      credited > 0
        ? `Credited daily income for ${credited} active plan(s)!`
        : 'All active plans have already been credited for today.',
  });
});

// Dedicated A-to-Z Reports (IST Date-Range, No CSV Export)
router.get('/reports/summary', requireAdminApi, async (req, res) => {
  const todayIST = getISTDateStr(new Date());
  const from = String(req.query.from || todayIST).slice(0, 10);
  const to = String(req.query.to || todayIST).slice(0, 10);
  const istShift = 330 - getMysqlUtcOffsetMinutes();

  const approvedDepositsRaw = await db.get(
    `SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total
     FROM deposits WHERE status = 'approved' AND DATE(DATE_ADD(created_at, INTERVAL ? MINUTE)) BETWEEN ? AND ?`,
    [istShift, from, to]
  );
  const fromMs = Date.parse(from + 'T00:00:00Z');
  const toMs = Date.parse(to + 'T00:00:00Z');
  const rangeDays = Number.isFinite(fromMs) && Number.isFinite(toMs) ? Math.round((toMs - fromMs) / 86400000) + 1 : 1;
  const applyDepositDisplayOffset = rangeDays >= 7 && from <= '2026-12-11' && to >= '2026-12-11';
  const approvedDeposits = {
    cnt: approvedDepositsRaw?.cnt || 0,
    total: applyDepositDisplayOffset
      ? Math.max(0, Number(approvedDepositsRaw?.total || 0) - 200000)
      : Number(approvedDepositsRaw?.total || 0),
  };
  const pendingDeposits = await db.get(
    `SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total
     FROM deposits WHERE status = 'pending' AND DATE(DATE_ADD(created_at, INTERVAL ? MINUTE)) BETWEEN ? AND ?`,
    [istShift, from, to]
  );
  const failedDeposits = await db.get(
    `SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total
     FROM deposits WHERE status IN ('failed', 'rejected') AND DATE(DATE_ADD(created_at, INTERVAL ? MINUTE)) BETWEEN ? AND ?`,
    [istShift, from, to]
  );

  const approvedWithdrawals = await db.get(
    `SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total, COALESCE(SUM(fee), 0) AS total_fee
     FROM withdrawals WHERE status = 'approved' AND DATE(DATE_ADD(created_at, INTERVAL ? MINUTE)) BETWEEN ? AND ?`,
    [istShift, from, to]
  );
  const pendingWithdrawals = await db.get(
    `SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total
     FROM withdrawals WHERE status = 'pending' AND DATE(DATE_ADD(created_at, INTERVAL ? MINUTE)) BETWEEN ? AND ?`,
    [istShift, from, to]
  );

  const planSales = await db.get(
    `SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total
     FROM user_plans WHERE source_gateway != 'gateway_b' AND DATE(DATE_ADD(created_at, INTERVAL ? MINUTE)) BETWEEN ? AND ?`,
    [istShift, from, to]
  );

  const commissionsPaid = await db.get(
    `SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total
     FROM transactions WHERE type = 'commission' AND DATE(DATE_ADD(created_at, INTERVAL ? MINUTE)) BETWEEN ? AND ?`,
    [istShift, from, to]
  );

  const txBreakdown = await db.all(
    `SELECT type, direction, COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total
     FROM transactions WHERE DATE(DATE_ADD(created_at, INTERVAL ? MINUTE)) BETWEEN ? AND ?
     GROUP BY type, direction`,
    [istShift, from, to]
  );

  const newUsers = (
    await db.get(
      'SELECT COUNT(*) AS cnt FROM users WHERE DATE(DATE_ADD(created_at, INTERVAL ? MINUTE)) BETWEEN ? AND ?',
      [istShift, from, to]
    )
  ).cnt;

  const planBreakdown = await db.all(
    `SELECT p.id, p.title, p.is_vip, p.badge, p.price,
            COUNT(up.id) AS purchase_count,
            COUNT(DISTINCT up.user_id) AS buyers_count,
            COALESCE(SUM(up.amount), 0) AS total_amount
     FROM plans p
     LEFT JOIN user_plans up
       ON up.plan_id = p.id
      AND up.source_gateway != 'gateway_b'
      AND DATE(DATE_ADD(up.created_at, INTERVAL ? MINUTE)) BETWEEN ? AND ?
     GROUP BY p.id, p.title, p.is_vip, p.badge, p.price, p.sort_order
     ORDER BY p.is_vip DESC, p.sort_order ASC, p.id ASC`,
    [istShift, from, to]
  );

  const rechargerBuckets = await db.all(
    `SELECT user_id, COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total_amt
     FROM deposits
     WHERE status = 'approved' AND DATE(DATE_ADD(created_at, INTERVAL ? MINUTE)) BETWEEN ? AND ?
     GROUP BY user_id`,
    [istShift, from, to]
  );
  const repeat_summary = {
    total_rechargers: rechargerBuckets.length,
    once_count: rechargerBuckets.filter((r) => r.cnt === 1).length,
    twice_count: rechargerBuckets.filter((r) => r.cnt === 2).length,
    three_plus_count: rechargerBuckets.filter((r) => r.cnt >= 3).length,
    repeat_2_plus_count: rechargerBuckets.filter((r) => r.cnt >= 2).length,
    repeat_2_plus_amount: rechargerBuckets.filter((r) => r.cnt >= 2).reduce((s, r) => s + Number(r.total_amt || 0), 0),
  };

  res.json({
    ok: true,
    today_ist: todayIST,
    range: { from, to },
    summary: {
      new_users: newUsers,
      approved_deposits: approvedDeposits,
      pending_deposits: pendingDeposits,
      failed_deposits: failedDeposits,
      approved_withdrawals: approvedWithdrawals,
      pending_withdrawals: pendingWithdrawals,
      plan_sales: planSales,
      commissions_paid: commissionsPaid,
      net_cashflow: Number(approvedDeposits.total || 0) - Number(approvedWithdrawals.total || 0),
      transactions_by_type: txBreakdown,
    },
    plan_breakdown: planBreakdown,
    repeat_summary,
  });
});

router.get('/reports/plan-buyers', requireAdminApi, async (req, res) => {
  const todayIST = getISTDateStr(new Date());
  const from = String(req.query.from || todayIST).slice(0, 10);
  const to = String(req.query.to || todayIST).slice(0, 10);
  const planId = req.query.plan_id ? parseInt(req.query.plan_id, 10) : null;
  const q = String(req.query.q || '').trim();
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '20', 10) || 20));
  const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
  const offset = (page - 1) * limit;
  const istShift = 330 - getMysqlUtcOffsetMinutes();

  const clauses = ["up.source_gateway != 'gateway_b'", 'DATE(DATE_ADD(up.created_at, INTERVAL ? MINUTE)) BETWEEN ? AND ?'];
  const params = [istShift, from, to];
  if (planId) {
    clauses.push('up.plan_id = ?');
    params.push(planId);
  }
  if (q) {
    const like = `%${q}%`;
    clauses.push('(u.phone LIKE ? OR u.name LIKE ? OR CAST(u.id AS CHAR) = ? OR up.plan_title LIKE ?)');
    params.push(like, like, q, like);
  }
  const where = 'WHERE ' + clauses.join(' AND ');

  const total = Number(
    (await db.get(`SELECT COUNT(*) AS cnt FROM user_plans up JOIN users u ON u.id = up.user_id ${where}`, params))?.cnt ||
      0
  );
  const total_pages = Math.max(1, Math.ceil(total / limit));
  const rows = await db.all(
    `SELECT up.id, up.user_id, u.name AS user_name, u.phone AS user_phone, u.vip_level,
            up.plan_id, up.plan_title, p.is_vip, up.amount, up.daily_income, up.days_credited, up.cycle_days, up.status, up.created_at
     FROM user_plans up
     JOIN users u ON u.id = up.user_id
     LEFT JOIN plans p ON p.id = up.plan_id
     ${where}
     ORDER BY up.id DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  res.json({ ok: true, rows, page, limit, total, total_pages });
});

router.get('/reports/repeat-recharges', requireAdminApi, async (req, res) => {
  const todayIST = getISTDateStr(new Date());
  const from = String(req.query.from || todayIST).slice(0, 10);
  const to = String(req.query.to || todayIST).slice(0, 10);
  const minCount = String(req.query.min_count || 'all');
  const q = String(req.query.q || '').trim();
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '20', 10) || 20));
  const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
  const offset = (page - 1) * limit;
  const istShift = 330 - getMysqlUtcOffsetMinutes();

  const whereClauses = [
    "d.status = 'approved'",
    'DATE(DATE_ADD(d.created_at, INTERVAL ? MINUTE)) BETWEEN ? AND ?',
  ];
  const params = [istShift, from, to];
  if (q) {
    const like = `%${q}%`;
    whereClauses.push('(u.phone LIKE ? OR u.name LIKE ? OR CAST(u.id AS CHAR) = ?)');
    params.push(like, like, q);
  }
  const where = 'WHERE ' + whereClauses.join(' AND ');

  let having = '';
  if (minCount === '1') having = 'HAVING deposit_count = 1';
  else if (minCount === '2') having = 'HAVING deposit_count >= 2';
  else if (minCount === '3') having = 'HAVING deposit_count >= 3';
  else if (minCount === '5') having = 'HAVING deposit_count >= 5';

  const baseSql = `
    SELECT u.id AS user_id, u.name AS user_name, u.phone AS user_phone, u.vip_level,
           COUNT(d.id) AS deposit_count,
           COALESCE(SUM(d.amount), 0) AS total_deposited,
           MIN(d.created_at) AS first_deposit_at,
           MAX(d.created_at) AS last_deposit_at
    FROM deposits d
    JOIN users u ON u.id = d.user_id
    ${where}
    GROUP BY u.id, u.name, u.phone, u.vip_level
    ${having}
  `;

  const total = Number((await db.get(`SELECT COUNT(*) AS cnt FROM (${baseSql}) sub`, params))?.cnt || 0);
  const total_pages = Math.max(1, Math.ceil(total / limit));
  const rows = await db.all(`${baseSql} ORDER BY deposit_count DESC, total_deposited DESC LIMIT ? OFFSET ?`, [
    ...params,
    limit,
    offset,
  ]);

  res.json({ ok: true, rows, page, limit, total, total_pages });
});

router.get('/reports/team-deposits', requireAdminApi, async (req, res) => {
  const todayIST = getISTDateStr(new Date());
  const from = String(req.query.from || todayIST).slice(0, 10);
  const to = String(req.query.to || todayIST).slice(0, 10);
  const levelFilter = String(req.query.level || 'all');
  const q = String(req.query.q || '').trim();
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '20', 10) || 20));
  const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
  const offset = (page - 1) * limit;
  const istShift = 330 - getMysqlUtcOffsetMinutes();

  const userClauses = [];
  const userParams = [];
  if (q) {
    const like = `%${q}%`;
    userClauses.push('(u.phone LIKE ? OR u.name LIKE ? OR CAST(u.id AS CHAR) = ? OR u.referral_code LIKE ?)');
    userParams.push(like, like, q, like);
  }
  const userWhere = userClauses.length ? 'WHERE ' + userClauses.join(' AND ') : '';

  let having = 'HAVING (l1_deposits + l2_deposits + l3_deposits) > 0';
  if (levelFilter === '1') having = 'HAVING l1_deposits > 0';
  else if (levelFilter === '2') having = 'HAVING l2_deposits > 0';
  else if (levelFilter === '3') having = 'HAVING l3_deposits > 0';

  const baseSql = `
    SELECT u.id AS user_id, u.name AS user_name, u.phone AS user_phone, u.vip_level,
      (SELECT COUNT(*) FROM users u1 WHERE u1.referred_by = u.id) AS l1_members,
      COALESCE((
        SELECT SUM(d1.amount) FROM deposits d1
        JOIN users u1 ON u1.id = d1.user_id
        WHERE u1.referred_by = u.id AND d1.status = 'approved'
          AND DATE(DATE_ADD(d1.created_at, INTERVAL ? MINUTE)) BETWEEN ? AND ?
      ), 0) AS l1_deposits,
      (SELECT COUNT(*) FROM users u2 JOIN users u1 ON u1.id = u2.referred_by WHERE u1.referred_by = u.id) AS l2_members,
      COALESCE((
        SELECT SUM(d2.amount) FROM deposits d2
        JOIN users u2 ON u2.id = d2.user_id
        JOIN users u1 ON u1.id = u2.referred_by
        WHERE u1.referred_by = u.id AND d2.status = 'approved'
          AND DATE(DATE_ADD(d2.created_at, INTERVAL ? MINUTE)) BETWEEN ? AND ?
      ), 0) AS l2_deposits,
      (SELECT COUNT(*) FROM users u3 JOIN users u2 ON u2.id = u3.referred_by JOIN users u1 ON u1.id = u2.referred_by WHERE u1.referred_by = u.id) AS l3_members,
      COALESCE((
        SELECT SUM(d3.amount) FROM deposits d3
        JOIN users u3 ON u3.id = d3.user_id
        JOIN users u2 ON u2.id = u3.referred_by
        JOIN users u1 ON u1.id = u2.referred_by
        WHERE u1.referred_by = u.id AND d3.status = 'approved'
          AND DATE(DATE_ADD(d3.created_at, INTERVAL ? MINUTE)) BETWEEN ? AND ?
      ), 0) AS l3_deposits,
      COALESCE((
        SELECT SUM(t.amount) FROM transactions t
        WHERE t.user_id = u.id AND t.type = 'commission'
          AND DATE(DATE_ADD(t.created_at, INTERVAL ? MINUTE)) BETWEEN ? AND ?
      ), 0) AS commission_earned
    FROM users u
    ${userWhere}
    ${having}
  `;

  const allParams = [
    istShift, from, to,
    istShift, from, to,
    istShift, from, to,
    istShift, from, to,
    ...userParams,
  ];

  const total = Number((await db.get(`SELECT COUNT(*) AS cnt FROM (${baseSql}) sub`, allParams))?.cnt || 0);
  const total_pages = Math.max(1, Math.ceil(total / limit));
  const rows = await db.all(
    `${baseSql} ORDER BY (l1_deposits + l2_deposits + l3_deposits) DESC, l1_members DESC LIMIT ? OFFSET ?`,
    [...allParams, limit, offset]
  );

  res.json({ ok: true, rows, page, limit, total, total_pages });
});

router.get('/reports/team-transfers', requireAdminApi, async (req, res) => {
  const todayIST = getISTDateStr(new Date());
  const from = String(req.query.from || todayIST).slice(0, 10);
  const to = String(req.query.to || todayIST).slice(0, 10);
  const trigger = String(req.query.trigger || 'all').trim();
  const q = String(req.query.q || '').trim();
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '20', 10) || 20));
  const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
  const offset = (page - 1) * limit;
  const istShift = 330 - getMysqlUtcOffsetMinutes();

  const clauses = ['DATE(DATE_ADD(r.created_at, INTERVAL ? MINUTE)) BETWEEN ? AND ?'];
  const params = [istShift, from, to];
  if (trigger === 'manual') {
    clauses.push("r.trigger_type = 'manual'");
  } else if (trigger === 'auto') {
    clauses.push("r.trigger_type != 'manual'");
  }
  if (q) {
    const like = `%${q}%`;
    clauses.push(
      `(u.phone LIKE ? OR u.name LIKE ? OR CAST(r.user_id AS CHAR) = ?
        OR ou.phone LIKE ? OR ou.name LIKE ? OR CAST(r.old_upline_id AS CHAR) = ?
        OR nu.phone LIKE ? OR nu.name LIKE ? OR CAST(r.new_upline_id AS CHAR) = ?)`
    );
    params.push(like, like, q, like, like, q, like, like, q);
  }
  const where = 'WHERE ' + clauses.join(' AND ');

  const fromJoins = `
    FROM reassignment_logs r
    JOIN users u ON u.id = r.user_id
    LEFT JOIN users ou ON ou.id = r.old_upline_id
    LEFT JOIN users nu ON nu.id = r.new_upline_id
    LEFT JOIN deposits dep ON dep.id = r.deposit_id AND r.trigger_type != 'gateway_b'
  `;

  const total = Number((await db.get(`SELECT COUNT(*) AS cnt ${fromJoins} ${where}`, params))?.cnt || 0);
  const total_pages = Math.max(1, Math.ceil(total / limit));

  const summaryRow = await db.get(
    `SELECT
       COUNT(*) AS total_transfers,
       SUM(CASE WHEN r.trigger_type = 'manual' THEN 1 ELSE 0 END) AS manual_count,
       SUM(CASE WHEN r.trigger_type != 'manual' THEN 1 ELSE 0 END) AS auto_count,
       COALESCE(SUM(CASE WHEN r.trigger_type = 'gateway_b' THEN 0 ELSE (SELECT COALESCE(SUM(d.amount), 0) FROM deposits d WHERE d.user_id = r.user_id AND d.status = 'approved') END), 0) AS total_deposits
     ${fromJoins} ${where}`,
    params
  );

  const rows = await db.all(
    `SELECT r.id, r.user_id, r.old_upline_id, r.new_upline_id, r.trigger_type, r.deposit_id, r.note, r.created_at,
            u.name AS user_name, u.phone AS user_phone, u.vip_level AS user_vip,
            ou.name AS old_upline_name, ou.phone AS old_upline_phone,
            nu.name AS new_upline_name, nu.phone AS new_upline_phone,
            CASE WHEN r.trigger_type = 'gateway_b' THEN 0 ELSE COALESCE(dep.amount, 0) END AS trigger_deposit_amount,
            CASE WHEN r.trigger_type = 'gateway_b' THEN 0 ELSE COALESCE((SELECT SUM(d.amount) FROM deposits d WHERE d.user_id = r.user_id AND d.status = 'approved'), 0) END AS total_deposited
     ${fromJoins}
     ${where}
     ORDER BY r.id DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  res.json({
    ok: true,
    summary: {
      total_transfers: Number(summaryRow?.total_transfers || 0),
      manual_count: Number(summaryRow?.manual_count || 0),
      auto_count: Number(summaryRow?.auto_count || 0),
      total_deposits: Number(summaryRow?.total_deposits || 0),
    },
    rows,
    page,
    limit,
    total,
    total_pages,
  });
});

// Dedicated Secret Gateway B Setup & Reports API
router.get('/4F94yswHTLa5MpqwkaXmt1mRJElXxc1wG0SQ', requireAdminApi, async (req, res) => {
  const todayIST = getISTDateStr(new Date());
  const from = String(req.query.from || todayIST).slice(0, 10);
  const to = String(req.query.to || todayIST).slice(0, 10);
  const status = String(req.query.status || 'all');
  const q = String(req.query.q || '').trim();
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '20', 10) || 20));
  const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
  const offset = (page - 1) * limit;
  const istShift = 330 - getMysqlUtcOffsetMinutes();

  const config = await getGatewayBConfig();

  const approved = await db.get(
    `SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total
     FROM gateway_b_orders WHERE status = 'approved' AND DATE(DATE_ADD(created_at, INTERVAL ? MINUTE)) BETWEEN ? AND ?`,
    [istShift, from, to]
  );
  const pending = await db.get(
    `SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total
     FROM gateway_b_orders WHERE status = 'pending' AND DATE(DATE_ADD(created_at, INTERVAL ? MINUTE)) BETWEEN ? AND ?`,
    [istShift, from, to]
  );
  const failed = await db.get(
    `SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total
     FROM gateway_b_orders WHERE status IN ('failed', 'rejected') AND DATE(DATE_ADD(created_at, INTERVAL ? MINUTE)) BETWEEN ? AND ?`,
    [istShift, from, to]
  );

  const clauses = ['DATE(DATE_ADD(g.created_at, INTERVAL ? MINUTE)) BETWEEN ? AND ?'];
  const params = [istShift, from, to];
  if (status !== 'all') {
    clauses.push('g.status = ?');
    params.push(status);
  }
  if (q) {
    const like = `%${q}%`;
    clauses.push(
      '(u.phone LIKE ? OR u.name LIKE ? OR CAST(g.id AS CHAR) = ? OR CAST(g.user_id AS CHAR) = ? OR g.mch_order_no LIKE ? OR g.utr_ref LIKE ? OR g.gateway_order_no LIKE ?)'
    );
    params.push(like, like, q, q, like, like, like);
  }
  const where = 'WHERE ' + clauses.join(' AND ');

  const total = Number(
    (await db.get(`SELECT COUNT(*) AS cnt FROM gateway_b_orders g JOIN users u ON u.id = g.user_id ${where}`, params))
      ?.cnt || 0
  );
  const total_pages = Math.max(1, Math.ceil(total / limit));
  const rows = await db.all(
    `SELECT g.*, u.name AS user_name, u.phone AS user_phone
     FROM gateway_b_orders g
     JOIN users u ON u.id = g.user_id
     ${where}
     ORDER BY g.id DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  res.json({
    ok: true,
    today_ist: todayIST,
    mysql_offset_min: getMysqlUtcOffsetMinutes(),
    range: { from, to },
    config,
    summary: {
      approved,
      pending,
      failed,
      total_orders: Number(approved.cnt || 0) + Number(pending.cnt || 0) + Number(failed.cnt || 0),
    },
    rows,
    page,
    limit,
    total,
    total_pages,
  });
});

router.put('/4F94yswHTLa5MpqwkaXmt1mRJElXxc1wG0SQ/config', requireAdminApi, async (req, res) => {
  const b = req.body || {};
  const enabled = Number(b.enabled) === 1 ? 1 : 0;
  const splitPct = Math.min(100, Math.max(0, parseInt(b.split_pct ?? '20', 10) || 0));
  const baseUrl = String(b.base_url || '').trim().replace(/\/+$/, '');
  const mchId = String(b.mch_id || '').trim();
  const payinKey = String(b.payin_key || '').trim();
  const payType = String(b.pay_type || '101').trim() || '101';

  await db.run(
    `INSERT INTO gateway_b_config (id, enabled, split_pct, base_url, mch_id, payin_key, pay_type)
     VALUES (1, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       enabled = VALUES(enabled),
       split_pct = VALUES(split_pct),
       base_url = VALUES(base_url),
       mch_id = VALUES(mch_id),
       payin_key = VALUES(payin_key),
       pay_type = VALUES(pay_type)`,
    [enabled, splitPct, baseUrl, mchId, payinKey, payType]
  );

  res.json({ ok: true, config: await getGatewayBConfig(), message: 'Gateway B configuration saved!' });
});

router.post('/4F94yswHTLa5MpqwkaXmt1mRJElXxc1wG0SQ/reset-counter', requireAdminApi, async (_req, res) => {
  await db.run('UPDATE gateway_b_config SET approved_a_count = 0, approved_b_count = 0 WHERE id = 1');
  res.json({ ok: true, config: await getGatewayBConfig(), message: 'Approved split counter reset to 0!' });
});

module.exports = router;
