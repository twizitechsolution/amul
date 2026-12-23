require('dotenv').config();
const { db, pool, initDb } = require('../src/db');
const { hashPassword } = require('../src/auth');

async function main() {
  const newPass = String(process.argv[2] || 'PiksaAdm!94xK#26').trim();
  if (newPass.length < 8) {
    throw new Error('Admin password must be at least 8 characters.');
  }

  await initDb();
  const hash = hashPassword(newPass);
  const existing = await db.get('SELECT id FROM admins WHERE username = ?', ['admin']);
  if (existing) {
    await db.run('UPDATE admins SET password_hash = ? WHERE id = ?', [hash, existing.id]);
    await db.run("DELETE FROM sessions WHERE role = 'admin'");
  } else {
    await db.run('INSERT INTO admins (username, password_hash) VALUES (?, ?)', ['admin', hash]);
  }

  console.log('ADMIN_PASSWORD_UPDATED_OK');
  await pool.end();
}

main().catch((err) => {
  console.error('Failed to update admin password:', err);
  process.exit(1);
});
