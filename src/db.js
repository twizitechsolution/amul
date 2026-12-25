require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const mysql = require('mysql2/promise');
const { hashPassword } = require('./auth');

const pool = mysql.createPool({
  host: process.env.MYSQL_HOST || '127.0.0.1',
  port: parseInt(process.env.MYSQL_PORT || '3306', 10),
  user: process.env.MYSQL_USER || 'root',
  password: process.env.MYSQL_PASSWORD || '',
  database: process.env.MYSQL_DATABASE || 'amul',
  waitForConnections: true,
  connectionLimit: 15,
  queueLimit: 0,
  dateStrings: true,
  multipleStatements: true,
});

function wrapRunner(target) {
  return {
    async query(sql, params = []) {
      const [rows] = await target.query(sql, params);
      return rows;
    },
    async all(sql, params = []) {
      const [rows] = await target.query(sql, params);
      return rows;
    },
    async get(sql, params = []) {
      const [rows] = await target.query(sql, params);
      return rows[0] || null;
    },
    async run(sql, params = []) {
      const [result] = await target.query(sql, params);
      return {
        lastInsertRowid: result.insertId || 0,
        changes: result.affectedRows || 0,
      };
    },
  };
}

const db = {
  ...wrapRunner(pool),
  pool,
  async transaction(fn) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const tx = wrapRunner(conn);
      const result = await fn(tx);
      await conn.commit();
      return result;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  },
};

async function initSchema() {
  const schemaPath = path.join(__dirname, '..', 'database', 'mysql_schema.sql');
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');
  await pool.query(schemaSql);

  const dbName = process.env.MYSQL_DATABASE || 'amul';
  const userCommCol = await db.get(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users' AND COLUMN_NAME = 'commission_balance'`,
    [dbName]
  );
  if (!userCommCol) {
    await db.run('ALTER TABLE users ADD COLUMN commission_balance DOUBLE NOT NULL DEFAULT 0 AFTER balance');
    await db.run(
      `UPDATE users u
       SET u.commission_balance = LEAST(
         u.balance,
         COALESCE((SELECT SUM(t.amount) FROM transactions t WHERE t.user_id = u.id AND t.type = 'commission' AND t.direction = 'credit'), 0)
       )`
    );
  }

  const wdCommCol = await db.get(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'withdrawals' AND COLUMN_NAME = 'from_commission'`,
    [dbName]
  );
  if (!wdCommCol) {
    await db.run('ALTER TABLE withdrawals ADD COLUMN from_commission DOUBLE NOT NULL DEFAULT 0 AFTER net_amount');
  }

  const firstDepCol = await db.get(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users' AND COLUMN_NAME = 'first_deposit_counter'`,
    [dbName]
  );
  if (!firstDepCol) {
    await db.run('ALTER TABLE users ADD COLUMN first_deposit_counter INT NOT NULL DEFAULT 0 AFTER referred_by');
  }

  const gwbBalCol = await db.get(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users' AND COLUMN_NAME = 'gateway_b_recharge_balance'`,
    [dbName]
  );
  if (!gwbBalCol) {
    await db.run('ALTER TABLE users ADD COLUMN gateway_b_recharge_balance DOUBLE NOT NULL DEFAULT 0 AFTER total_recharge');
  }

  const upSrcCol = await db.get(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'user_plans' AND COLUMN_NAME = 'source_gateway'`,
    [dbName]
  );
  if (!upSrcCol) {
    await db.run("ALTER TABLE user_plans ADD COLUMN source_gateway VARCHAR(20) NOT NULL DEFAULT 'gateway_a' AFTER status");
  }

  const gwbAppACol = await db.get(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'gateway_b_config' AND COLUMN_NAME = 'approved_a_count'`,
    [dbName]
  );
  if (!gwbAppACol) {
    await db.run('ALTER TABLE gateway_b_config ADD COLUMN approved_a_count INT NOT NULL DEFAULT 0 AFTER order_counter');
  }

  const gwbAppBCol = await db.get(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'gateway_b_config' AND COLUMN_NAME = 'approved_b_count'`,
    [dbName]
  );
  if (!gwbAppBCol) {
    await db.run('ALTER TABLE gateway_b_config ADD COLUMN approved_b_count INT NOT NULL DEFAULT 0 AFTER approved_a_count');
  }

  const txSrcCol = await db.get(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'transactions' AND COLUMN_NAME = 'source_user_id'`,
    [dbName]
  );
  if (!txSrcCol) {
    await db.run('ALTER TABLE transactions ADD COLUMN source_user_id INT NULL AFTER user_id');
  }

  const skipCol = await db.get(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users' AND COLUMN_NAME = 'skip_auto_reassign_credits'`,
    [dbName]
  );
  if (!skipCol) {
    await db.run('ALTER TABLE users ADD COLUMN skip_auto_reassign_credits INT NOT NULL DEFAULT 0 AFTER first_deposit_counter');
  }

  const adminBackfill = await db.get("SELECT value FROM settings WHERE `key` = 'backfilled_admin_direct_withdraw'");
  if (!adminBackfill) {
    await db.run(
      `UPDATE users u
       SET u.commission_balance = LEAST(
         u.balance,
         u.commission_balance + COALESCE((SELECT SUM(t.amount) FROM transactions t WHERE t.user_id = u.id AND t.type = 'admin_adjust' AND t.direction = 'credit'), 0)
       )`
    );
    await db.run(
      "INSERT INTO settings (`key`, value) VALUES ('backfilled_admin_direct_withdraw', '1') ON DUPLICATE KEY UPDATE value = '1'"
    );
  }

  // Idempotent column migrations for WatchPay (watchpay.cc) SHA256 Pay-in & Pay-out
  async function ensureColumn(table, column, definition) {
    const exists = await db.get(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      [dbName, table, column]
    );
    if (!exists) {
      await db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  await ensureColumn('deposits', 'actual_amount', 'DOUBLE NOT NULL DEFAULT 0 AFTER amount');
  await ensureColumn('deposits', 'currency', "VARCHAR(16) NOT NULL DEFAULT 'INR' AFTER actual_amount");
  await ensureColumn('deposits', 'merchant_order_id', 'VARCHAR(128) NULL AFTER mch_order_no');
  await ensureColumn('deposits', 'platform_order_id', "VARCHAR(128) NOT NULL DEFAULT '' AFTER gateway_order_no");
  await ensureColumn('deposits', 'pay_url', 'TEXT NULL AFTER platform_order_id');
  await ensureColumn('deposits', 'raw_callback', 'LONGTEXT NULL AFTER pay_url');
  await ensureColumn('deposits', 'completed_at', 'DATETIME NULL AFTER processed_at');

  const depIdx = await db.get(
    `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'deposits' AND INDEX_NAME = 'uq_deposits_merchant_order_id'`,
    [dbName]
  );
  if (!depIdx) {
    await db.run('ALTER TABLE deposits ADD UNIQUE KEY uq_deposits_merchant_order_id (merchant_order_id)');
  }

  await ensureColumn('withdrawals', 'currency', "VARCHAR(16) NOT NULL DEFAULT 'INR' AFTER from_commission");
  await ensureColumn('withdrawals', 'gateway', "VARCHAR(64) NOT NULL DEFAULT 'manual' AFTER currency");
  await ensureColumn('withdrawals', 'merchant_order_id', 'VARCHAR(128) NULL AFTER gateway');
  await ensureColumn('withdrawals', 'platform_order_id', "VARCHAR(128) NOT NULL DEFAULT '' AFTER merchant_order_id");
  await ensureColumn('withdrawals', 'utr', "VARCHAR(128) NOT NULL DEFAULT '' AFTER platform_order_id");
  await ensureColumn('withdrawals', 'fail_reason', "VARCHAR(255) NOT NULL DEFAULT '' AFTER utr");
  await ensureColumn('withdrawals', 'raw_callback', 'LONGTEXT NULL AFTER fail_reason');
  await ensureColumn('withdrawals', 'completed_at', 'DATETIME NULL AFTER processed_at');

  const wdIdx = await db.get(
    `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'withdrawals' AND INDEX_NAME = 'uq_withdrawals_merchant_order_id'`,
    [dbName]
  );
  if (!wdIdx) {
    await db.run('ALTER TABLE withdrawals ADD UNIQUE KEY uq_withdrawals_merchant_order_id (merchant_order_id)');
  }

  await ensureColumn('transactions', 'balance_before', 'DOUBLE NULL AFTER amount');
  await ensureColumn('transactions', 'balance_after', 'DOUBLE NULL AFTER balance_before');
  await ensureColumn('transactions', 'reference_id', "VARCHAR(128) NOT NULL DEFAULT '' AFTER balance_after");
  await ensureColumn('transactions', 'status', "VARCHAR(32) NOT NULL DEFAULT 'SUCCESS' AFTER reference_id");
}

async function seedData() {
  const defaultSettings = {
    min_withdrawal: '200',
    max_withdrawal: '50000',
    withdrawal_fee_pct: '10',
    withdrawal_start_hour: '7',
    withdrawal_end_hour: '18',
    require_plan_for_withdraw: '1',
    min_investment: '295',
    comm_l1_pct: '50',
    comm_l2_pct: '3',
    comm_l3_pct: '2',
    telegram_channel: 'https://t.me/+PFpsBOui5eg2ZTQ0',
    telegram_support: 'https://t.me/gritzo000_milk',
    upi_id: '9234502187@mbkns',
    upi_name: 'AMUL Pay',
    upi_qr_image: '',
    watchpay_enabled: '0',
    watchpay_base_url: 'https://watchpay.cc',
    watchpay_api_key: '',
    watchpay_api_secret: '',
    watchpay_payout_enabled: '0',
    site_base_url: 'https://amul.tgdtuht.site',
    master_upline_phone: '7013893166',
    auto_reassign_enabled: '1',
    auto_reassign_every_n: '5',
    upline_bonus_cap_enabled: '0',
    upline_bonus_cap_amount: '2000',
    announcement_text:
      'Grow steadily with Amul dairy partner plans featuring transparent daily returns and smooth daily payouts. Stay connected on our official Telegram channel for the latest plan updates, check-in rewards, and partner news.',
  };

  for (const [k, v] of Object.entries(defaultSettings)) {
    await db.run('INSERT IGNORE INTO settings (`key`, value) VALUES (?, ?)', [k, v]);
  }

  const adminRow = await db.get('SELECT COUNT(*) AS cnt FROM admins');
  if ((adminRow?.cnt || 0) === 0) {
    await db.run('INSERT INTO admins (username, password_hash) VALUES (?, ?)', [
      'admin',
      hashPassword('Amul143'),
    ]);
  }

  const existingUser = await db.get('SELECT id FROM users WHERE phone = ?', ['7013893166']);
  if (!existingUser) {
    await db.run(
      `INSERT INTO users (id, name, phone, password_hash, plain_password, referral_code, vip_level, balance, total_recharge, total_withdraw)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [1060, 'AMUL Member', '7013893166', hashPassword('123456'), '123456', 'LEYTUP', 'VIP0', 0, 0, 0]
    );
  }

  const planRow = await db.get('SELECT COUNT(*) AS cnt FROM plans');
  if ((planRow?.cnt || 0) === 0) {
    const plans = [
      { id: 42, title: 'Special Plan ( Recommended)', price: 800, daily_income: 5600, cycle_days: 5, total_income: 28000, is_vip: 'no', image_url: '/img/amul-recommended.jpg', badge: 'Recommended', sort_order: 1 },
      { id: 32, title: 'Daily Income Daily Withdrawal', price: 295, daily_income: 277, cycle_days: 55, total_income: 15235, is_vip: 'no', image_url: '/img/amul-daily.jpg', badge: '', sort_order: 2 },
      { id: 33, title: 'Daily Income Daily Withdrawal', price: 580, daily_income: 1420, cycle_days: 30, total_income: 42600, is_vip: 'no', image_url: '/img/amul-daily.jpg', badge: '', sort_order: 3 },
      { id: 34, title: 'Daily Income Daily Withdrawal', price: 1100, daily_income: 3000, cycle_days: 30, total_income: 90000, is_vip: 'no', image_url: '/img/amul-daily.jpg', badge: '', sort_order: 4 },
      { id: 35, title: 'Daily Income Daily Withdrawal', price: 3000, daily_income: 18000, cycle_days: 15, total_income: 270000, is_vip: 'no', image_url: '/img/amul-daily.jpg', badge: '', sort_order: 5 },
      { id: 36, title: 'Daily Income Daily Withdrawal', price: 4700, daily_income: 23740, cycle_days: 15, total_income: 356100, is_vip: 'no', image_url: '/img/amul-daily.jpg', badge: '', sort_order: 6 },
      { id: 38, title: 'VIP PLAN A', price: 600, daily_income: 2200, cycle_days: 4, total_income: 8800, is_vip: 'yes', image_url: '/img/amul-vip.jpg', badge: 'VIP', sort_order: 1 },
      { id: 39, title: 'VIP PLAN B', price: 1400, daily_income: 7500, cycle_days: 2, total_income: 15000, is_vip: 'yes', image_url: '/img/amul-vip.jpg', badge: 'VIP', sort_order: 2 },
      { id: 40, title: 'VIP PLAN C', price: 1800, daily_income: 19999, cycle_days: 1, total_income: 20000, is_vip: 'yes', image_url: '/img/amul-vip.jpg', badge: 'VIP', sort_order: 3 },
    ];

    for (const p of plans) {
      await db.run(
        `INSERT INTO plans (id, title, price, daily_income, cycle_days, total_income, is_vip, image_url, badge, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [p.id, p.title, p.price, p.daily_income, p.cycle_days, p.total_income, p.is_vip, p.image_url, p.badge, p.sort_order]
      );
    }
  }

  const codeRow = await db.get('SELECT COUNT(*) AS cnt FROM checkin_codes');
  if ((codeRow?.cnt || 0) === 0) {
    await db.run(
      'INSERT INTO checkin_codes (code, min_reward, max_reward, fixed_reward, is_active) VALUES (?, ?, ?, ?, 1)',
      ['GRITZO2026', 15, 500, null]
    );
  }

  await db.run(
    `INSERT IGNORE INTO gateway_b_config (id, enabled, split_pct, base_url, mch_id, payin_key, pay_type, order_counter)
     VALUES (1, 0, 20, '', '', '', '101', 0)`
  );
}

let initialized = false;
let mysqlUtcOffsetMin = 0;

async function initDb() {
  if (initialized) return;
  await initSchema();
  await seedData();
  const tzRow = await db.get('SELECT TIMESTAMPDIFF(MINUTE, UTC_TIMESTAMP(), NOW()) AS offset_min');
  mysqlUtcOffsetMin = Number(tzRow?.offset_min || 0);
  initialized = true;
}

function getMysqlUtcOffsetMinutes() {
  return mysqlUtcOffsetMin;
}

async function getSetting(key, fallback = '') {
  const row = await db.get('SELECT value FROM settings WHERE `key` = ?', [key]);
  return row ? row.value : fallback;
}

async function getAllSettings() {
  const rows = await db.all('SELECT `key`, value FROM settings');
  const out = {};
  for (const r of rows) out[r.key] = r.value;
  return out;
}

async function getGatewayBConfig() {
  const row = await db.get('SELECT * FROM gateway_b_config WHERE id = 1');
  return (
    row || {
      id: 1,
      enabled: 0,
      split_pct: 20,
      base_url: '',
      mch_id: '',
      payin_key: '',
      pay_type: '101',
      order_counter: 0,
      approved_a_count: 0,
      approved_b_count: 0,
    }
  );
}

async function incrementGatewayApprovedCount(executor, isGatewayB) {
  const col = isGatewayB ? 'approved_b_count' : 'approved_a_count';
  await executor.run(`UPDATE gateway_b_config SET ${col} = ${col} + 1 WHERE id = 1 AND enabled = 1`);
}

module.exports = {
  db,
  pool,
  initDb,
  getMysqlUtcOffsetMinutes,
  getSetting,
  getAllSettings,
  getGatewayBConfig,
  incrementGatewayApprovedCount,
};
