const path = require('node:path');
const fs = require('node:fs');
const { db, getSetting } = require('./db');
const { creditDueDailyIncome } = require('./services/finance');

const PAY_RETURN_VIEW = path.join(__dirname, '..', 'views', 'pay_success.html');

function isCrossOriginIframe(req) {
  const dest = String(req.get('sec-fetch-dest') || '').toLowerCase();
  const site = String(req.get('sec-fetch-site') || '').toLowerCase();
  return dest === 'iframe' && (site === 'cross-site' || site === '');
}

async function sendIframeReturnBridge(req, res) {
  const configuredBase = String(await getSetting('site_base_url', '')).trim().replace(/\/+$/, '');
  const host = req.get('host') || 'localhost:3000';
  const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
  const baseOrigin = configuredBase || `${isLocal ? 'http' : 'https'}://${host}`;
  const payMeta = JSON.stringify({
    status: 'pending',
    bridge_only: true,
    base_origin: baseOrigin,
  }).replace(/</g, '\\u003c');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  let html = fs.readFileSync(PAY_RETURN_VIEW, 'utf8');
  html = html.replace('</head>', `<script>window.__PAY_STATUS__=${payMeta};</script></head>`);
  return res.type('html').send(html);
}

async function getSessionUser(req) {
  const token = req.cookies?.gritzo_session;
  if (!token) return null;

  const session = await db.get(
    `SELECT s.principal_id, s.expires_at
     FROM sessions s
     WHERE s.token = ? AND s.role = 'user' AND s.expires_at > UTC_TIMESTAMP()`,
    [token]
  );

  if (!session) return null;

  const user = await db.get('SELECT * FROM users WHERE id = ?', [session.principal_id]);
  if (!user || user.status !== 'active') return null;

  await creditDueDailyIncome(user.id);
  return db.get('SELECT * FROM users WHERE id = ?', [user.id]);
}

async function requireUserPage(req, res, next) {
  try {
    const user = await getSessionUser(req);
    if (!user) {
      if (isCrossOriginIframe(req)) {
        return sendIframeReturnBridge(req, res);
      }
      return res.redirect('/h5/pages/reset/login');
    }
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

async function requireUserApi(req, res, next) {
  try {
    const user = await getSessionUser(req);
    if (!user) {
      return res.status(401).json({ ok: false, error: 'Unauthorized. Please login.' });
    }
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

async function getSessionAdmin(req) {
  const token = req.cookies?.amul_admin_session || req.cookies?.gritzo_admin_session;
  if (!token) return null;

  const session = await db.get(
    `SELECT s.principal_id, s.expires_at
     FROM sessions s
     WHERE s.token = ? AND s.role = 'admin' AND s.expires_at > UTC_TIMESTAMP()`,
    [token]
  );

  if (!session) return null;
  return db.get('SELECT id, username, created_at FROM admins WHERE id = ?', [session.principal_id]);
}

async function requireAdminPage(req, res, next) {
  try {
    const admin = await getSessionAdmin(req);
    if (!admin) {
      return res.redirect('/amul/login');
    }
    req.admin = admin;
    next();
  } catch (err) {
    next(err);
  }
}

async function requireAdminApi(req, res, next) {
  try {
    const admin = await getSessionAdmin(req);
    if (!admin) {
      return res.status(401).json({ ok: false, error: 'Admin authentication required.' });
    }
    req.admin = admin;
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getSessionUser,
  requireUserPage,
  requireUserApi,
  getSessionAdmin,
  requireAdminPage,
  requireAdminApi,
  isCrossOriginIframe,
  sendIframeReturnBridge,
};
