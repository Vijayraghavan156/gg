'use strict';

const crypto = require('crypto');

const MFA_CODE_TTL_MS = 10 * 60 * 1000;
const MFA_CODE_MAX_ATTEMPTS = 5;
const MFA_MAX_CODES_PER_WINDOW = 5;
const MFA_MAX_WRONG_PER_WINDOW = 10;
const MFA_LOCK_MS = 15 * 60 * 1000;

let dummyHash = null;
function dummyPasswordHash() {
  if (!dummyHash) dummyHash = require('bcrypt').hashSync(crypto.randomBytes(18).toString('base64'), 12);
  return dummyHash;
}

async function getLoginUserByEmail(db, email) {
  return await db.prepare(
    'SELECT id, email, name, user_type, firm_id, password_hash, active, auth_epoch FROM users WHERE email = ?'
  ).get(email);
}

async function getActiveUser(db, userId) {
  if (!userId) return null;
  return await db.prepare(
    'SELECT id, email, name, user_type, firm_id, active, auth_epoch FROM users WHERE id = ? AND active = 1'
  ).get(userId) || null;
}

async function getResetUser(db, userId) {
  if (!userId) return null;
  return await db.prepare(
    'SELECT id, email, name, user_type, firm_id, active, auth_epoch FROM users WHERE id = ?'
  ).get(userId) || null;
}

async function touchUserLastActive(db, userId) {
  try {
    await db.prepare('UPDATE users SET last_active_at = utc_now_text() WHERE id = ?').run(userId);
  } catch (_) {}
}

async function firmIdForUser(db, user) {
  if (!user) return null;
  const row = await db.prepare(
    'SELECT w.firm_id FROM workspace_members wm JOIN workspaces w ON w.id = wm.workspace_id WHERE wm.user_id = ? LIMIT 1'
  ).get(user.id);
  return (row && row.firm_id) || user.firm_id || null;
}

async function withUserLock(db, userId, fn) {
  return await db.transaction(async () => {
    await db.prepare('SELECT id FROM users WHERE id = ? FOR UPDATE').get(userId);
    return await fn();
  }).concurrent();
}

async function recentCodeStats(db, userId) {
  const row = await db.prepare(`SELECT COUNT(*)::int AS codes, COALESCE(SUM(attempts), 0)::int AS wrong
    FROM user_login_codes
    WHERE user_id = ? AND created_at >= now() - interval '15 minutes'`).get(userId);
  return { codes: Number(row ? row.codes : 0), wrong: Number(row ? row.wrong : 0) };
}

async function lockedUntil(db, userId) {
  const row = await db.prepare('SELECT locked_until FROM user_login_code_locks WHERE user_id = ? AND locked_until > now()').get(userId);
  return row ? new Date(row.locked_until) : null;
}

function minutesLeft(until) {
  const n = Math.max(1, Math.ceil((until.getTime() - Date.now()) / 60000));
  return `${n} minute${n === 1 ? '' : 's'}`;
}

function lockedResult(until, justLocked) {
  return {
    ok: false,
    reason: 'locked',
    justLocked,
    lockedUntil: until,
    message: justLocked
      ? 'Too many wrong sign-in codes. Sign-in is locked for 15 minutes.'
      : `Too many wrong sign-in codes. Sign-in is locked. Try again in ${minutesLeft(until)}.`,
  };
}

async function liveCodeId(db, userId) {
  const row = await db.prepare(`SELECT id FROM user_login_codes
    WHERE user_id = ? AND used_at IS NULL AND expires_at > now() AND attempts < ? ORDER BY id DESC LIMIT 1`).get(userId, MFA_CODE_MAX_ATTEMPTS);
  return row ? Number(row.id) : null;
}

async function issueLoginCode(db, user, { hashToken, emailLib, enforceLimit = true }) {
  const issued = await withUserLock(db, user.id, async () => {
    const until = await lockedUntil(db, user.id);
    if (until) return lockedResult(until, false);
    const stats = await recentCodeStats(db, user.id);
    const live = enforceLimit && stats.codes >= MFA_MAX_CODES_PER_WINDOW ? await liveCodeId(db, user.id) : null;
    if (live) {
      return {
        ok: false,
        reason: 'rate_limited',
        liveCodeId: live,
        message: `We have already emailed you ${MFA_MAX_CODES_PER_WINDOW} sign-in codes in the last 15 minutes. Use the most recent one, or wait a few minutes and ask again.`,
      };
    }
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const codeHash = hashToken(`${user.id}:${code}`);
    const expiresAt = new Date(Date.now() + MFA_CODE_TTL_MS).toISOString();
    await db.prepare('UPDATE user_login_codes SET used_at = now() WHERE user_id = ? AND used_at IS NULL').run(user.id);
    const info = await db.prepare(
      'INSERT INTO user_login_codes (user_id, code_hash, expires_at) VALUES (?, ?, ?) RETURNING id'
    ).get(user.id, codeHash, expiresAt);
    return { ok: true, id: Number(info.id), code };
  });
  if (!issued.ok) return issued;
  const firmId = await firmIdForUser(db, user);
  await emailLib.sendLoginCodeEmail({ toEmail: user.email, toName: user.name, code: issued.code, firmId });
  return { ok: true, id: issued.id };
}

async function verifyLoginCode(db, userId, rawCode, { hashToken }) {
  return await withUserLock(db, userId, async () => {
    const until = await lockedUntil(db, userId);
    if (until) return lockedResult(until, false);
    const row = await db.prepare(`SELECT id, code_hash, attempts, expires_at FROM user_login_codes
      WHERE user_id = ? AND used_at IS NULL ORDER BY id DESC LIMIT 1`).get(userId);
    if (!row || new Date(row.expires_at) < new Date()) {
      return { ok: false, reason: 'expired', justLocked: false, message: 'That code has expired or can no longer be used. Send a new code below.' };
    }
    if (Number(row.attempts) >= MFA_CODE_MAX_ATTEMPTS) {
      return { ok: false, reason: 'attempts_exceeded', justLocked: false, message: 'Too many wrong codes. Send a new code below.' };
    }
    const expectedHash = hashToken(`${userId}:${rawCode}`);
    const ok = crypto.timingSafeEqual(Buffer.from(row.code_hash, 'utf8'), Buffer.from(expectedHash, 'utf8'));
    if (!ok) {
      const nextAttempts = Number(row.attempts) + 1;
      await db.prepare('UPDATE user_login_codes SET attempts = ? WHERE id = ?').run(nextAttempts, row.id);
      const stats = await recentCodeStats(db, userId);
      if (stats.wrong >= MFA_MAX_WRONG_PER_WINDOW) {
        const lockUntil = new Date(Date.now() + MFA_LOCK_MS);
        await db.prepare(`INSERT INTO user_login_code_locks (user_id, locked_until) VALUES (?, ?)
          ON CONFLICT (user_id) DO UPDATE SET locked_until = EXCLUDED.locked_until`).run(userId, lockUntil.toISOString());
        await db.prepare('DELETE FROM user_login_codes WHERE user_id = ?').run(userId);
        return lockedResult(lockUntil, true);
      }
      if (nextAttempts >= MFA_CODE_MAX_ATTEMPTS) {
        await db.prepare('UPDATE user_login_codes SET used_at = now() WHERE id = ?').run(row.id);
        return { ok: false, reason: 'attempts_exceeded', justLocked: false, message: 'Too many wrong codes. Send a new code below.' };
      }
      return { ok: false, reason: 'wrong', justLocked: false, message: 'That code is not right. Check the latest email and try again.' };
    }
    await db.prepare('DELETE FROM user_login_codes WHERE user_id = ?').run(userId);
    const user = await getActiveUser(db, userId);
    if (!user) return { ok: false, reason: 'inactive', justLocked: false, message: 'Account is not active.' };
    return { ok: true, user };
  });
}

module.exports = {
  dummyPasswordHash,
  MFA_CODE_TTL_MS,
  MFA_CODE_MAX_ATTEMPTS,
  MFA_MAX_CODES_PER_WINDOW,
  MFA_MAX_WRONG_PER_WINDOW,
  MFA_LOCK_MS,
  getLoginUserByEmail,
  getActiveUser,
  getResetUser,
  touchUserLastActive,
  firmIdForUser,
  recentCodeStats,
  issueLoginCode,
  verifyLoginCode,
};
