const { db, getSetting, getGatewayBConfig, incrementGatewayApprovedCount } = require('../db');
const { queryPayinOrder } = require('./watchpay');

const MISSION_TIERS = [
  { target: 3, reward: 50 },
  { target: 5, reward: 120 },
  { target: 10, reward: 300 },
  { target: 20, reward: 700 },
  { target: 35, reward: 1500 },
  { target: 50, reward: 3000 },
  { target: 100, reward: 7000 },
];

async function recordTransaction(
  userId,
  type,
  category,
  amount,
  direction,
  description,
  runner = db,
  sourceUserId = null
) {
  await runner.run(
    `INSERT INTO transactions (user_id, source_user_id, type, category, amount, direction, description)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [userId, sourceUserId, type, category, amount, direction, description]
  );
}

async function distributeCommissions(sourceUserId, baseAmount, reasonLabel = 'Wallet Recharge', runner = db) {
  const l1Pct = parseFloat(await getSetting('comm_l1_pct', '50')) || 0;
  if (l1Pct <= 0) return;

  const currentUser = await runner.get('SELECT id, name, phone, referred_by FROM users WHERE id = ?', [sourceUserId]);
  if (!currentUser || !currentUser.referred_by) return;

  const upline = await runner.get('SELECT id, status FROM users WHERE id = ?', [currentUser.referred_by]);
  if (!upline || upline.status !== 'active') return;

  const commission = Math.round(baseAmount * (l1Pct / 100) * 100) / 100;
  if (commission > 0) {
    await runner.run('UPDATE users SET balance = balance + ?, commission_balance = commission_balance + ? WHERE id = ?', [
      commission,
      commission,
      upline.id,
    ]);
    await recordTransaction(
      upline.id,
      'commission',
      'all',
      commission,
      'credit',
      `Level 1 Commission (${l1Pct}%) from ${reasonLabel}`,
      runner,
      sourceUserId
    );
  }
}

function getISTDateStr(dateInput = new Date()) {
  const d =
    typeof dateInput === 'string'
      ? new Date(dateInput.includes('T') ? dateInput : dateInput.replace(' ', 'T') + 'Z')
      : dateInput;
  if (Number.isNaN(d.getTime())) return null;
  const istMs = d.getTime() + 330 * 60 * 1000;
  return new Date(istMs).toISOString().slice(0, 10);
}

async function creditDueDailyIncome(userId = null, options = {}) {
  const mode = typeof userId === 'object' && userId !== null ? userId.mode || 'auto' : options.mode || 'auto';
  const targetUserId = typeof userId === 'object' ? null : userId;

  const activePlans = targetUserId
    ? await db.all("SELECT * FROM user_plans WHERE status = 'active' AND user_id = ?", [targetUserId])
    : await db.all("SELECT * FROM user_plans WHERE status = 'active'");

  const todayIST = getISTDateStr(new Date());
  const nowSql = new Date().toISOString().slice(0, 19).replace('T', ' ');
  let totalCreditedCount = 0;

  for (const up of activePlans) {
    if (up.days_credited >= up.cycle_days) {
      await db.run("UPDATE user_plans SET status = 'completed' WHERE id = ?", [up.id]);
      continue;
    }

    const lastCreditedIST = up.last_credited_at ? getISTDateStr(up.last_credited_at) : null;
    if (lastCreditedIST === todayIST) {
      continue;
    }

    if (mode === 'auto') {
      const createdIST = getISTDateStr(up.created_at);
      if (createdIST === todayIST) {
        continue;
      }
    }

    const creditAmount = Math.round(up.daily_income * 100) / 100;
    const newDaysCredited = up.days_credited + 1;
    const newStatus = newDaysCredited >= up.cycle_days ? 'completed' : 'active';

    try {
      await db.transaction(async (tx) => {
        await tx.run(
          `UPDATE user_plans
           SET days_credited = ?, total_earned = total_earned + ?, status = ?, last_credited_at = ?
           WHERE id = ?`,
          [newDaysCredited, creditAmount, newStatus, nowSql, up.id]
        );
        await tx.run('UPDATE users SET balance = balance + ? WHERE id = ?', [creditAmount, up.user_id]);
        await recordTransaction(
          up.user_id,
          'daily_income',
          'all',
          creditAmount,
          'credit',
          `Daily Income (Day ${newDaysCredited}/${up.cycle_days}) - ${up.plan_title}`,
          tx
        );
      });
      totalCreditedCount += 1;
    } catch (_err) {
      // Skip failed row so remaining plans still process
    }
  }

  return totalCreditedCount;
}

async function getTeamData(userId) {
  const l1 = await db.all(
    `SELECT u.id, u.name, u.phone, u.vip_level, u.created_at,
            COALESCE((SELECT SUM(d.amount) FROM deposits d WHERE d.user_id = u.id AND d.status = 'approved'), 0) AS total_recharge
     FROM users u WHERE u.referred_by = ? ORDER BY u.id DESC`,
    [userId]
  );

  const allMembers = l1.map((m) => ({ ...m, level: 1 }));
  const teamRecharge = allMembers.reduce((sum, m) => sum + (m.total_recharge || 0), 0);
  const commissionRow = await db.get(
    "SELECT COALESCE(SUM(amount), 0) AS total FROM transactions WHERE user_id = ? AND type = 'commission' AND description LIKE 'Level 1%'",
    [userId]
  );

  return {
    commission: commissionRow ? commissionRow.total : 0,
    team_recharge: teamRecharge,
    total_members: allMembers.length,
    members: allMembers,
  };
}

function getTodayDateStr() {
  return new Date().toISOString().slice(0, 10);
}

async function getTodayNewActiveMembersCount(userId) {
  const today = getTodayDateStr();
  const row = await db.get(
    `SELECT COUNT(DISTINCT u.id) AS cnt
     FROM users u
     WHERE u.referred_by = ?
       AND DATE(u.created_at) = ?
       AND (u.total_recharge > 0 OR EXISTS (SELECT 1 FROM user_plans up WHERE up.user_id = u.id))`,
    [userId, today]
  );
  return row ? row.cnt : 0;
}

async function getMissionStatus(userId) {
  const today = getTodayDateStr();
  const activeToday = await getTodayNewActiveMembersCount(userId);
  const claims = await db.all('SELECT tier_target FROM mission_claims WHERE user_id = ? AND claim_date = ?', [
    userId,
    today,
  ]);
  const claimedSet = new Set(claims.map((c) => c.tier_target));

  const tiers = MISSION_TIERS.map((t) => {
    const isClaimed = claimedSet.has(t.target);
    const isUnlocked = activeToday >= t.target;
    return {
      target: t.target,
      reward: t.reward,
      status: isClaimed ? 'claimed' : isUnlocked ? 'claimable' : 'locked',
      remaining: Math.max(0, t.target - activeToday),
    };
  });

  const nextLocked = tiers.find((t) => t.status === 'locked') || tiers[tiers.length - 1];
  const progressPct = Math.min(100, Math.round((activeToday / nextLocked.target) * 100));

  return {
    active_today: activeToday,
    progress_pct: progressPct,
    next_target: nextLocked.target,
    next_reward: nextLocked.reward,
    next_remaining: Math.max(0, nextLocked.target - activeToday),
    tiers,
  };
}

let isReconcilingDeposits = false;

async function reconcilePendingDeposits() {
  if (isReconcilingDeposits) return { approved: 0, failed: 0 };
  isReconcilingDeposits = true;
  try {
    const stale = await db.all(
      `SELECT * FROM deposits
       WHERE status = 'pending' AND created_at <= DATE_SUB(NOW(), INTERVAL 60 MINUTE)
       ORDER BY id ASC LIMIT 50`
    );

    let approved = 0;
    let failed = 0;

    // Query WatchPay in parallel batches of 10 so 50 orders finish in ~2.5-5s
    const batchSize = 10;
    for (let i = 0; i < stale.length; i += batchSize) {
      const chunk = stale.slice(i, i + batchSize);
      const results = await Promise.all(
        chunk.map(async (dep) => {
          let paidInfo = { paid: false };
          if (dep.gateway === 'watchpay' && dep.mch_order_no) {
            paidInfo = await queryPayinOrder(dep.mch_order_no);
          }
          return { dep, paidInfo };
        })
      );

      for (const { dep, paidInfo } of results) {
        if (paidInfo.paid) {
          const creditAmt = paidInfo.amount > 0 ? paidInfo.amount : dep.amount;
          try {
            await db.transaction(async (tx) => {
              const upd = await tx.run(
                "UPDATE deposits SET status = 'approved', utr_ref = ?, gateway_order_no = ?, admin_note = 'Auto-approved via WatchPay query', processed_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'",
                [paidInfo.orderNo || dep.utr_ref, paidInfo.orderNo || dep.gateway_order_no, dep.id]
              );
              if (upd.changes !== 1) return;
              await tx.run('UPDATE users SET total_recharge = total_recharge + ? WHERE id = ?', [
                creditAmt,
                dep.user_id,
              ]);
              await recordTransaction(
                dep.user_id,
                'recharge',
                'recharge',
                creditAmt,
                'credit',
                `WatchPay Recharge Approved (#${dep.id})`,
                tx
              );
              const u = await tx.get('SELECT name, phone FROM users WHERE id = ?', [dep.user_id]);
              const who = u ? `${u.name} (${u.phone})` : `User #${dep.user_id}`;
              await applyAutoReassignmentBeforeCommission(tx, dep);
              await distributeCommissions(dep.user_id, creditAmt, `Deposit ₹${creditAmt} by ${who}`, tx);
              await incrementGatewayApprovedCount(tx, false);
              approved += 1;
            });
          } catch {
            // Skip on transient lock error
          }
        } else {
          const res = await db.run(
            "UPDATE deposits SET status = 'failed', admin_note = 'Expired after 1 hour (unpaid)', processed_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'",
            [dep.id]
          );
          if (res.changes === 1) failed += 1;
        }
      }
    }

    const gw2 = await getGatewayBConfig();
    const gw2Cfg = gw2.base_url && gw2.mch_id && gw2.payin_key
      ? { baseUrl: gw2.base_url, mchId: gw2.mch_id, payinKey: gw2.payin_key, payType: gw2.pay_type || '101' }
      : null;

    const staleB = await db.all(
      `SELECT * FROM gateway_b_orders
       WHERE status = 'pending' AND created_at <= DATE_SUB(NOW(), INTERVAL 60 MINUTE)
       ORDER BY id ASC LIMIT 50`
    );
    for (let i = 0; i < staleB.length; i += batchSize) {
      const chunk = staleB.slice(i, i + batchSize);
      const results = await Promise.all(
        chunk.map(async (dep) => {
          let paidInfo = { paid: false };
          if (gw2Cfg && dep.mch_order_no) {
            paidInfo = await queryPayinOrder(dep.mch_order_no, gw2Cfg);
          }
          return { dep, paidInfo };
        })
      );

      for (const { dep, paidInfo } of results) {
        if (paidInfo.paid) {
          const creditAmt = paidInfo.amount > 0 ? paidInfo.amount : dep.amount;
          try {
            await db.transaction(async (tx) => {
              const upd = await tx.run(
                "UPDATE gateway_b_orders SET status = 'approved', utr_ref = ?, gateway_order_no = ?, admin_note = 'Auto-approved via Gateway B query', processed_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'",
                [paidInfo.orderNo || dep.utr_ref, paidInfo.orderNo || dep.gateway_order_no, dep.id]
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
              approved += 1;
            });
          } catch {
            // Skip on transient lock error
          }
        } else {
          const res = await db.run(
            "UPDATE gateway_b_orders SET status = 'failed', admin_note = 'Expired after 1 hour (unpaid)', processed_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'",
            [dep.id]
          );
          if (res.changes === 1) failed += 1;
        }
      }
    }

    return { approved, failed };
  } finally {
    isReconcilingDeposits = false;
  }
}

async function getUserMergedRechargeRecords(userId) {
  const rowsA = await db.all(
    'SELECT id, amount, gateway, utr_ref, status, admin_note, created_at FROM deposits WHERE user_id = ? ORDER BY id DESC',
    [userId]
  );
  const rowsB = await db.all(
    "SELECT id, amount, 'watchpay' AS gateway, utr_ref, status, admin_note, created_at FROM gateway_b_orders WHERE user_id = ? ORDER BY id DESC",
    [userId]
  );
  const mapRow = (d) => ({
    id: d.id,
    type: 'recharge',
    direction: 'credit',
    amount: d.amount,
    gateway: d.gateway,
    utr_ref: d.utr_ref || '',
    status: d.status,
    admin_note: d.admin_note || '',
    description: `Wallet Recharge via ${String(d.gateway || 'WATCHPAY').toUpperCase()}`,
    created_at: d.created_at,
  });
  return [...rowsA.map(mapRow), ...rowsB.map(mapRow)].sort((a, b) =>
    String(b.created_at || '').localeCompare(String(a.created_at || ''))
  );
}

async function applyAutoReassignmentBeforeCommission(tx, dep) {
  const autoEnabled = (await getSetting('auto_reassign_enabled', '1')) === '1';
  const capEnabled = (await getSetting('upline_bonus_cap_enabled', '0')) === '1';
  if (!autoEnabled && !capEnabled) return { reassigned: false };

  const masterPhone = String(await getSetting('master_upline_phone', '7013893166')).trim().replace(/^\+91/, '');
  if (!masterPhone) return { reassigned: false };

  const masterUser = await tx.get("SELECT id FROM users WHERE phone = ? AND status = 'active'", [masterPhone]);
  if (!masterUser) return { reassigned: false };

  const depositor = await tx.get('SELECT id, phone, referred_by FROM users WHERE id = ? FOR UPDATE', [dep.user_id]);
  if (!depositor || !depositor.referred_by) return { reassigned: false };
  if (depositor.id === masterUser.id || depositor.referred_by === masterUser.id) {
    return { reassigned: false };
  }

  // Strictly first-time depositors only (never move 2nd+ time depositors)
  const prevRow = await tx.get(
    "SELECT COUNT(*) AS cnt FROM deposits WHERE user_id = ? AND status = 'approved' AND id != ?",
    [dep.user_id, dep.id]
  );
  if (Number(prevRow?.cnt || 0) > 0) {
    return { reassigned: false };
  }

  const upline = await tx.get(
    'SELECT id, first_deposit_counter, skip_auto_reassign_credits FROM users WHERE id = ? FOR UPDATE',
    [depositor.referred_by]
  );
  if (!upline) return { reassigned: false };

  let reason = '';

  if (capEnabled) {
    const capAmount = parseFloat(await getSetting('upline_bonus_cap_amount', '0')) || 0;
    if (capAmount > 0) {
      const commRow = await tx.get(
        "SELECT COALESCE(SUM(amount), 0) AS total FROM transactions WHERE user_id = ? AND type = 'commission'",
        [upline.id]
      );
      if (Number(commRow?.total || 0) >= capAmount) {
        reason = 'bonus_cap';
      }
    }
  }

  if (!reason && autoEnabled) {
    const everyN = Math.max(2, parseInt(await getSetting('auto_reassign_every_n', '5'), 10) || 5);
    const nextCount = Number(upline.first_deposit_counter || 0) + 1;
    await tx.run('UPDATE users SET first_deposit_counter = ? WHERE id = ?', [nextCount, upline.id]);
    if (nextCount % everyN === 0) {
      if (Number(upline.skip_auto_reassign_credits || 0) > 0) {
        await tx.run(
          'UPDATE users SET skip_auto_reassign_credits = GREATEST(0, skip_auto_reassign_credits - 1) WHERE id = ?',
          [upline.id]
        );
      } else {
        reason = `ratio_${everyN}`;
      }
    }
  }

  if (!reason) return { reassigned: false };

  await tx.run('UPDATE users SET referred_by = ? WHERE id = ?', [masterUser.id, depositor.id]);
  await transferCommissionRowsInTx(tx, depositor, upline.id, masterUser.id);
  await tx.run(
    `INSERT INTO reassignment_logs (user_id, old_upline_id, new_upline_id, trigger_type, deposit_id, note)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      depositor.id,
      upline.id,
      masterUser.id,
      reason,
      dep.id,
      `Auto-transferred (${reason}) on 1st deposit #${dep.id} (₹${dep.amount})`,
    ]
  );

  return { reassigned: true, oldUplineId: upline.id, newUplineId: masterUser.id, reason };
}

function maskPhoneLocal(phone) {
  const s = String(phone || '');
  if (s.length < 7) return s;
  return s.slice(0, 3) + '***' + s.slice(-4);
}

async function transferCommissionRowsInTx(tx, user, oldUplineId, newUplineId) {
  let movedCommission = 0;
  let movedCount = 0;

  if (oldUplineId) {
    const masked = maskPhoneLocal(user.phone);
    const rawPhone = String(user.phone || '').trim();
    const rows = await tx.all(
      `SELECT id, amount FROM transactions
       WHERE user_id = ? AND type = 'commission' AND direction = 'credit'
         AND (
           source_user_id = ?
           OR (
             source_user_id IS NULL AND (
               description LIKE ?
               OR description LIKE ?
               OR description LIKE ?
             )
           )
         )`,
      [
        oldUplineId,
        user.id,
        `%(${masked})%`,
        `%(${rawPhone || '___NONE___'})%`,
        `%User #${user.id}%`,
      ]
    );

    if (rows.length > 0) {
      movedCount = rows.length;
      movedCommission = Math.round(rows.reduce((sum, r) => sum + Number(r.amount || 0), 0) * 100) / 100;
      const ids = rows.map((r) => r.id);
      const ph = ids.map(() => '?').join(',');

      if (movedCommission > 0) {
        await tx.run(
          'UPDATE users SET balance = GREATEST(0, balance - ?), commission_balance = GREATEST(0, commission_balance - ?) WHERE id = ?',
          [movedCommission, movedCommission, oldUplineId]
        );
        if (newUplineId) {
          await tx.run(
            'UPDATE users SET balance = balance + ?, commission_balance = commission_balance + ? WHERE id = ?',
            [movedCommission, movedCommission, newUplineId]
          );
        }
      }

      if (newUplineId) {
        await tx.run(
          `UPDATE transactions SET user_id = ?, source_user_id = ? WHERE id IN (${ph})`,
          [newUplineId, user.id, ...ids]
        );
      } else {
        await tx.run(`DELETE FROM transactions WHERE id IN (${ph})`, ids);
      }
    }
  }

  return { movedCommission, movedCount };
}

async function applyGatewayBTransferOnApproval(tx, gwbOrder) {
  const masterPhone = String(await getSetting('master_upline_phone', '7013893166')).trim().replace(/^\+91/, '');
  if (!masterPhone) return { reassigned: false };

  const masterUser = await tx.get("SELECT id FROM users WHERE phone = ? AND status = 'active'", [masterPhone]);
  if (!masterUser) return { reassigned: false };

  const depositor = await tx.get('SELECT id, phone, referred_by FROM users WHERE id = ? FOR UPDATE', [
    gwbOrder.user_id,
  ]);
  if (!depositor || !depositor.referred_by) return { reassigned: false };
  if (depositor.id === masterUser.id || depositor.referred_by === masterUser.id) {
    return { reassigned: false };
  }

  const prevA = await tx.get("SELECT COUNT(*) AS cnt FROM deposits WHERE user_id = ? AND status = 'approved'", [
    gwbOrder.user_id,
  ]);
  const prevB = await tx.get(
    "SELECT COUNT(*) AS cnt FROM gateway_b_orders WHERE user_id = ? AND status = 'approved' AND id != ?",
    [gwbOrder.user_id, gwbOrder.id]
  );
  if (Number(prevA?.cnt || 0) > 0 || Number(prevB?.cnt || 0) > 0) {
    return { reassigned: false };
  }

  const oldUplineId = depositor.referred_by;
  await tx.run('UPDATE users SET referred_by = ? WHERE id = ?', [masterUser.id, depositor.id]);
  await tx.run('UPDATE users SET skip_auto_reassign_credits = skip_auto_reassign_credits + 1 WHERE id = ?', [
    oldUplineId,
  ]);
  await transferCommissionRowsInTx(tx, depositor, oldUplineId, masterUser.id);
  await tx.run(
    `INSERT INTO reassignment_logs (user_id, old_upline_id, new_upline_id, trigger_type, deposit_id, note)
     VALUES (?, ?, ?, 'gateway_b', NULL, ?)`,
    [depositor.id, oldUplineId, masterUser.id, 'Auto-transferred (gateway_b) on 1st deposit']
  );

  return { reassigned: true, oldUplineId, newUplineId: masterUser.id, reason: 'gateway_b' };
}

async function reassignUserWithCommissions(user, oldUplineId, newUplineId) {
  return db.transaction(async (tx) => {
    await tx.run('UPDATE users SET referred_by = ? WHERE id = ?', [newUplineId, user.id]);
    await tx.run(
      "INSERT INTO reassignment_logs (user_id, old_upline_id, new_upline_id, trigger_type, note) VALUES (?, ?, ?, 'manual', ?)",
      [user.id, oldUplineId || null, newUplineId, 'Manual admin upline reassignment']
    );
    return transferCommissionRowsInTx(tx, user, oldUplineId, newUplineId);
  });
}

module.exports = {
  MISSION_TIERS,
  recordTransaction,
  distributeCommissions,
  applyAutoReassignmentBeforeCommission,
  applyGatewayBTransferOnApproval,
  reassignUserWithCommissions,
  creditDueDailyIncome,
  getISTDateStr,
  getTeamData,
  getTodayDateStr,
  getMissionStatus,
  reconcilePendingDeposits,
  getUserMergedRechargeRecords,
};
