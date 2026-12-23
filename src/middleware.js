const { db } = require('./db');
const { creditDueDailyIncome } = require('./services/finance');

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
      return res.redirect('/piksa-manage-area/login');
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
};
