require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { db, pool, initDb } = require('../src/db');

const SQLITE_PATH = path.join(__dirname, '..', 'data', 'app.db');

function normDate(v) {
  if (!v) return null;
  const s = String(v).trim();
  if (!s) return null;
  return s.replace('T', ' ').slice(0, 19);
}

async function run() {
  if (!fs.existsSync(SQLITE_PATH)) {
    console.log('No SQLite file found at', SQLITE_PATH, '- skipping data sync.');
    await initDb();
    await pool.end();
    return;
  }

  console.log('Initializing MySQL schema...');
  await initDb();

  const sqlite = new DatabaseSync(SQLITE_PATH, { readOnly: true });
  const conn = await pool.getConnection();

  try {
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');

    // 1. Settings
    const settings = sqlite.prepare('SELECT key, value FROM settings').all();
    for (const s of settings) {
      await conn.query(
        'INSERT INTO settings (`key`, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
        [s.key, String(s.value ?? '')]
      );
    }
    console.log(`Synced settings: ${settings.length}`);

    // 2. Admins
    const admins = sqlite.prepare('SELECT id, username, password_hash, created_at FROM admins').all();
    for (const a of admins) {
      await conn.query(
        `INSERT INTO admins (id, username, password_hash, created_at)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE username = VALUES(username), password_hash = VALUES(password_hash)`,
        [a.id, a.username, a.password_hash, normDate(a.created_at)]
      );
    }
    console.log(`Synced admins: ${admins.length}`);

    // 3. Users
    const users = sqlite
      .prepare(
        `SELECT id, name, phone, password_hash,
                ${sqlite.prepare("PRAGMA table_info(users)").all().some((c) => c.name === 'plain_password') ? "COALESCE(plain_password, '')" : "''"} AS plain_password,
                referral_code, referred_by, vip_level, balance, total_recharge, total_withdraw, status, created_at
         FROM users`
      )
      .all();
    for (const u of users) {
      await conn.query(
        `INSERT INTO users (id, name, phone, password_hash, plain_password, referral_code, referred_by, vip_level, balance, total_recharge, total_withdraw, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           name = VALUES(name), phone = VALUES(phone), password_hash = VALUES(password_hash),
           plain_password = IF(VALUES(plain_password) != '', VALUES(plain_password), plain_password),
           referral_code = VALUES(referral_code), referred_by = VALUES(referred_by),
           vip_level = VALUES(vip_level), balance = VALUES(balance),
           total_recharge = VALUES(total_recharge), total_withdraw = VALUES(total_withdraw), status = VALUES(status)`,
        [
          u.id,
          u.name,
          u.phone,
          u.password_hash,
          u.plain_password || '',
          u.referral_code,
          u.referred_by || null,
          u.vip_level || 'VIP0',
          u.balance || 0,
          u.total_recharge || 0,
          u.total_withdraw || 0,
          u.status || 'active',
          normDate(u.created_at),
        ]
      );
    }
    console.log(`Synced users: ${users.length}`);

    // 4. Plans
    const plans = sqlite.prepare('SELECT * FROM plans').all();
    for (const p of plans) {
      await conn.query(
        `INSERT INTO plans (id, title, price, daily_income, cycle_days, total_income, is_vip, image_url, badge, status, sort_order, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           title = VALUES(title), price = VALUES(price), daily_income = VALUES(daily_income),
           cycle_days = VALUES(cycle_days), total_income = VALUES(total_income), is_vip = VALUES(is_vip),
           image_url = VALUES(image_url), badge = VALUES(badge), status = VALUES(status), sort_order = VALUES(sort_order)`,
        [
          p.id,
          p.title,
          p.price,
          p.daily_income,
          p.cycle_days,
          p.total_income,
          p.is_vip || 'no',
          p.image_url || '',
          p.badge || '',
          p.status || 'active',
          p.sort_order || 0,
          normDate(p.created_at),
        ]
      );
    }
    console.log(`Synced plans: ${plans.length}`);

    // 5. User Plans
    const userPlans = sqlite.prepare('SELECT * FROM user_plans').all();
    for (const up of userPlans) {
      await conn.query(
        `INSERT INTO user_plans (id, user_id, plan_id, plan_title, amount, daily_income, cycle_days, days_credited, total_earned, status, last_credited_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           days_credited = VALUES(days_credited), total_earned = VALUES(total_earned),
           status = VALUES(status), last_credited_at = VALUES(last_credited_at)`,
        [
          up.id,
          up.user_id,
          up.plan_id,
          up.plan_title,
          up.amount,
          up.daily_income,
          up.cycle_days,
          up.days_credited || 0,
          up.total_earned || 0,
          up.status || 'active',
          normDate(up.last_credited_at),
          normDate(up.created_at),
        ]
      );
    }
    console.log(`Synced user_plans: ${userPlans.length}`);

    // 6. Deposits
    const deposits = sqlite.prepare('SELECT * FROM deposits').all();
    for (const d of deposits) {
      await conn.query(
        `INSERT INTO deposits (id, user_id, amount, gateway, utr_ref, mch_order_no, gateway_order_no, status, admin_note, created_at, processed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           utr_ref = VALUES(utr_ref), mch_order_no = VALUES(mch_order_no),
           gateway_order_no = VALUES(gateway_order_no), status = VALUES(status),
           admin_note = VALUES(admin_note), processed_at = VALUES(processed_at)`,
        [
          d.id,
          d.user_id,
          d.amount,
          d.gateway || 'pay_a',
          d.utr_ref || '',
          d.mch_order_no || '',
          d.gateway_order_no || '',
          d.status || 'pending',
          d.admin_note || '',
          normDate(d.created_at),
          normDate(d.processed_at),
        ]
      );
    }
    console.log(`Synced deposits: ${deposits.length}`);

    // 7. Withdrawals
    const withdrawals = sqlite.prepare('SELECT * FROM withdrawals').all();
    for (const w of withdrawals) {
      await conn.query(
        `INSERT INTO withdrawals (id, user_id, amount, fee, net_amount, realname, bank_account, ifsc, status, admin_note, created_at, processed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE status = VALUES(status), admin_note = VALUES(admin_note), processed_at = VALUES(processed_at)`,
        [
          w.id,
          w.user_id,
          w.amount,
          w.fee || 0,
          w.net_amount,
          w.realname,
          w.bank_account,
          w.ifsc,
          w.status || 'pending',
          w.admin_note || '',
          normDate(w.created_at),
          normDate(w.processed_at),
        ]
      );
    }
    console.log(`Synced withdrawals: ${withdrawals.length}`);

    // 8. Bank Accounts
    const banks = sqlite.prepare('SELECT * FROM bank_accounts').all();
    for (const b of banks) {
      await conn.query(
        `INSERT INTO bank_accounts (id, user_id, realname, bank_account, ifsc, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE realname = VALUES(realname), bank_account = VALUES(bank_account), ifsc = VALUES(ifsc)`,
        [b.id, b.user_id, b.realname, b.bank_account, b.ifsc, normDate(b.updated_at)]
      );
    }
    console.log(`Synced bank_accounts: ${banks.length}`);

    // 9. Transactions
    const txs = sqlite.prepare('SELECT * FROM transactions').all();
    for (const t of txs) {
      await conn.query(
        `INSERT IGNORE INTO transactions (id, user_id, type, category, amount, direction, description, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [t.id, t.user_id, t.type, t.category, t.amount, t.direction, t.description, normDate(t.created_at)]
      );
    }
    console.log(`Synced transactions: ${txs.length}`);

    // 10. Check-in Codes & Check-ins
    const codes = sqlite.prepare('SELECT * FROM checkin_codes').all();
    for (const c of codes) {
      await conn.query(
        `INSERT INTO checkin_codes (id, code, min_reward, max_reward, fixed_reward, is_active, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE min_reward = VALUES(min_reward), max_reward = VALUES(max_reward), fixed_reward = VALUES(fixed_reward), is_active = VALUES(is_active)`,
        [c.id, c.code, c.min_reward, c.max_reward, c.fixed_reward ?? null, c.is_active ? 1 : 0, normDate(c.created_at)]
      );
    }
    const checkins = sqlite.prepare('SELECT * FROM checkins').all();
    for (const ch of checkins) {
      await conn.query(
        `INSERT IGNORE INTO checkins (id, user_id, code, reward, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [ch.id, ch.user_id, ch.code, ch.reward, normDate(ch.created_at)]
      );
    }
    console.log(`Synced checkin_codes (${codes.length}) & checkins (${checkins.length})`);

    // 11. Mission Claims
    const missions = sqlite.prepare('SELECT * FROM mission_claims').all();
    for (const m of missions) {
      await conn.query(
        `INSERT IGNORE INTO mission_claims (id, user_id, tier_target, reward, claim_date, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [m.id, m.user_id, m.tier_target, m.reward, m.claim_date, normDate(m.created_at)]
      );
    }
    console.log(`Synced mission_claims: ${missions.length}`);

    // 12. Sessions
    const sessions = sqlite.prepare('SELECT * FROM sessions').all();
    for (const s of sessions) {
      await conn.query(
        `INSERT IGNORE INTO sessions (token, principal_id, role, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [s.token, s.principal_id, s.role || 'user', normDate(s.expires_at), normDate(s.created_at)]
      );
    }
    console.log(`Synced sessions: ${sessions.length}`);

    await conn.query('SET FOREIGN_KEY_CHECKS = 1');
    console.log('SQLITE_TO_MYSQL_SYNC_COMPLETE');
  } finally {
    conn.release();
    sqlite.close();
    await pool.end();
  }
}

run().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
