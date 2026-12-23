require('dotenv').config();
const express = require('express');
const path = require('node:path');
const cookieParser = require('cookie-parser');

const { db, getSetting, initDb } = require('./src/db');
const { creditDueDailyIncome, getISTDateStr, reconcilePendingDeposits } = require('./src/services/finance');

const apiRoutes = require('./src/routes/api');
const adminRoutes = require('./src/routes/admin');
const pageRoutes = require('./src/routes/pages');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// Static assets (mirrored images, icons, CSS, JS)
app.use(express.static(path.join(__dirname, 'public')));

// API routes
app.use('/api', apiRoutes);
app.use('/api/piksa-manage-area', (_req, res, next) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  next();
}, adminRoutes);

// HTML Page routes
app.use('/', pageRoutes);

// Automatic 12:00 AM IST Daily Income Scheduler
async function runMidnightDailyIncomeJob() {
  try {
    const todayIST = getISTDateStr(new Date());
    const lastRun = await getSetting('last_auto_daily_credit_date', '');
    if (lastRun !== todayIST) {
      const credited = await creditDueDailyIncome(null, { mode: 'auto' });
      await db.run(
        "INSERT INTO settings (`key`, value) VALUES ('last_auto_daily_credit_date', ?) ON DUPLICATE KEY UPDATE value = VALUES(value)",
        [todayIST]
      );
      if (credited > 0) {
        console.log(`[Midnight Job ${todayIST}] Credited daily income for ${credited} active plan(s).`);
      }
    }
  } catch (err) {
    console.error('[Midnight Job Error]', err.message);
  }
}

async function startServer() {
  await initDb();

  app.listen(PORT, () => {
    console.log(`AMUL server running at http://localhost:${PORT} (MySQL)`);
    console.log(`User App Login: http://localhost:${PORT}/h5/pages/reset/login`);
    console.log(`Admin Panel Login: http://localhost:${PORT}/piksa-manage-area/login`);
  });

  runMidnightDailyIncomeJob();
  reconcilePendingDeposits().catch(() => {});
  setInterval(runMidnightDailyIncomeJob, 60 * 1000);
  setInterval(() => reconcilePendingDeposits().catch(() => {}), 2 * 60 * 1000);
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
