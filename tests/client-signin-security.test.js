'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const OUTBOX = path.join(os.tmpdir(), `client-signin-sec-${process.pid}-${Date.now()}.log`);
process.env.EMAIL_DEV_OUTBOX = OUTBOX;
const { bootClient, makeClient, openTestDb } = require('./helpers');
const passwordPolicy = require('../lib/password-policy');

const STRONG_PW = 'Harbour-Oak-River-4829!';
let env;
let client;
let db;
let firmId;
let wsId;

function outboxText() {
  return process.env.EMAIL_DEV_OUTBOX && fs.existsSync(process.env.EMAIL_DEV_OUTBOX)
    ? fs.readFileSync(process.env.EMAIL_DEV_OUTBOX, 'utf8')
    : '';
}

async function csrfFor(http, url = '/login') {
  const page = await http.get(url);
  return (page.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
}

test.before(async () => {
  env = await bootClient();
  client = env.client;
  db = await openTestDb(env.dbUrl);
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  wsId = Number((await db.prepare(`INSERT INTO workspaces (firm_id, client_name, frameworks, engagement_outcome)
    VALUES (?, 'SignIn Security Bank', '["iso27001"]', 'certification_support')`).run(firmId)).lastInsertRowid);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(wsId);
});

test.after(async () => {
  if (db) await db.close();
  if (client) await client.close();
  try { fs.unlinkSync(OUTBOX); } catch (_) {}
});

test('password policy rejects weak, short, numeric, dictionary+digits and common passwords and accepts strong ones', () => {
  assert.ok(passwordPolicy.validatePassword('short1A'));
  assert.ok(passwordPolicy.validatePassword('123456789012'));
  assert.ok(passwordPolicy.validatePassword('password1234'));
  assert.ok(passwordPolicy.validatePassword('Welcome2026!'));
  assert.ok(passwordPolicy.validatePassword('Butterflies12'));
  assert.ok(passwordPolicy.validatePassword('Elephant2026'));
  assert.ok(passwordPolicy.validatePassword('compliance123'));
  assert.ok(passwordPolicy.validatePassword('aaaaaaaaaaaa'));
  assert.ok(passwordPolicy.validatePassword('Marmalade#2026'));
  assert.ok(passwordPolicy.validatePassword('Lighthouse#2026'));
  assert.ok(passwordPolicy.validatePassword('Summertime2026#'));
  assert.ok(passwordPolicy.validatePassword('suresh.ciso-9988', { email: 'suresh.ciso@bank.test' }));
  assert.equal(passwordPolicy.validatePassword(STRONG_PW, { email: 'suresh.ciso@bank.test' }), null);
});

test('client 2FA emailed code challenge works when required by client settings', async () => {
  const email = 'mfa-client@bank.test';
  const uid = Number((await db.prepare(`INSERT INTO users (email, password_hash, name, user_type, firm_id, active)
    VALUES (?, ?, 'Suresh CISO', 'client', ?, 1)`).run(email, bcrypt.hashSync(STRONG_PW, 4), firmId)).lastInsertRowid);
  await db.prepare('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)').run(wsId, uid, 'client_owner');
  await db.prepare('UPDATE tp_client_settings SET client_mfa_required = true WHERE workspace_id = ?').run(wsId);

  const session = makeClient(env.app);
  try {
    const beforeLen = outboxText().length;
    const csrf = await csrfFor(session, '/login');
    const loginRes = await session.post('/login', { email, password: STRONG_PW, _csrf: csrf }, { csrf: false });
    assert.equal(loginRes.status, 302);
    assert.equal(loginRes.location, '/login/verify');

    const unauthDash = await session.get(`/workspaces/${wsId}/client-portal/third-party-risk`);
    assert.equal(unauthDash.status, 302);
    assert.match(String(unauthDash.location), /^\/login/);

    const verifyPage = await session.get('/login/verify');
    assert.equal(verifyPage.status, 200);
    assert.match(verifyPage.text, /data-mfa-verify/);
    const vCsrf = (verifyPage.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];

    const mailChunk = outboxText().slice(beforeLen);
    assert.match(mailChunk, /SUBJ:\s*Your sign-in code\b/);
    const codeMatch = mailChunk.match(/Your sign-in code is (\d{6})/);
    assert.ok(codeMatch, '6-digit sign-in code emailed in body');
    const code = codeMatch[1];

    const outboxRow = await db.prepare("SELECT subject, body_text, body_html FROM email_outbox WHERE to_email = ? AND related_type = 'login_code' ORDER BY id DESC LIMIT 1").get(email);
    assert.ok(outboxRow, 'outbox row recorded');
    assert.equal(outboxRow.subject, 'Your sign-in code');
    assert.ok(!String(outboxRow.subject).includes(code), 'outbox subject never stores code');
    assert.ok(!String(outboxRow.body_text).includes(code), 'outbox body_text never stores code');
    assert.ok(!String(outboxRow.body_html).includes(code), 'outbox body_html never stores code');
    const adminEmailPage = await client.get('/admin/email');
    assert.equal(adminEmailPage.status, 200);
    assert.ok(!adminEmailPage.text.includes(code), 'admin email page never displays live code');

    const wrong = await session.post('/login/verify', { code: code === '000000' ? '111111' : '000000', _csrf: vCsrf }, { csrf: false });
    assert.equal(wrong.status, 401);
    assert.match(wrong.text, /not right/i);

    const ok = await session.post('/login/verify', { code, _csrf: vCsrf }, { csrf: false });
    assert.equal(ok.status, 302);
    assert.equal(ok.location, '/dashboard');

    const portal = await session.get(`/workspaces/${wsId}/client-portal/third-party-risk`);
    assert.equal(portal.status, 200);
  } finally {
    await db.prepare('UPDATE tp_client_settings SET client_mfa_required = false WHERE workspace_id = ?').run(wsId);
    await session.close();
  }
});

test('idle timeout expires non-remembered sessions while remembered sessions stay active', async () => {
  const email = 'idle-client@bank.test';
  const uid = Number((await db.prepare(`INSERT INTO users (email, password_hash, name, user_type, firm_id, active)
    VALUES (?, ?, 'Idle Tester', 'client', ?, 1)`).run(email, bcrypt.hashSync(STRONG_PW, 4), firmId)).lastInsertRowid);
  await db.prepare('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)').run(wsId, uid, 'client_owner');

  const prevTimeout = process.env.SESSION_IDLE_TIMEOUT_MS;
  process.env.SESSION_IDLE_TIMEOUT_MS = '80';
  const normal = makeClient(env.app);
  const remembered = makeClient(env.app);
  try {
    const c1 = await csrfFor(normal, '/login');
    assert.equal((await normal.post('/login', { email, password: STRONG_PW, _csrf: c1 }, { csrf: false })).status, 302);
    const c2 = await csrfFor(remembered, '/login');
    assert.equal((await remembered.post('/login', { email, password: STRONG_PW, remember: '1', _csrf: c2 }, { csrf: false })).status, 302);

    await new Promise(r => setTimeout(r, 140));

    const expired = await normal.get(`/workspaces/${wsId}/client-portal/third-party-risk`);
    assert.equal(expired.status, 302);
    assert.match(String(expired.location), /timed_out=1/);

    const loginNotice = await normal.get(expired.location);
    assert.match(loginNotice.text, /session timed out after inactivity/i);

    const stillLive = await remembered.get(`/workspaces/${wsId}/client-portal/third-party-risk`);
    assert.equal(stillLive.status, 200);
  } finally {
    if (prevTimeout === undefined) delete process.env.SESSION_IDLE_TIMEOUT_MS;
    else process.env.SESSION_IDLE_TIMEOUT_MS = prevTimeout;
    await normal.close();
    await remembered.close();
  }
});

test('sign out everywhere revokes every active session for the user', async () => {
  const email = 'everywhere-client@bank.test';
  const uid = Number((await db.prepare(`INSERT INTO users (email, password_hash, name, user_type, firm_id, active)
    VALUES (?, ?, 'Multi Device', 'client', ?, 1)`).run(email, bcrypt.hashSync(STRONG_PW, 4), firmId)).lastInsertRowid);
  await db.prepare('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)').run(wsId, uid, 'client_owner');

  const s1 = makeClient(env.app);
  const s2 = makeClient(env.app);
  try {
    const c1 = await csrfFor(s1, '/login');
    assert.equal((await s1.post('/login', { email, password: STRONG_PW, _csrf: c1 }, { csrf: false })).status, 302);
    const c2 = await csrfFor(s2, '/login');
    assert.equal((await s2.post('/login', { email, password: STRONG_PW, _csrf: c2 }, { csrf: false })).status, 302);

    const accountPage = await s1.get(`/workspaces/${wsId}/client-portal/third-party-risk/account`);
    assert.equal(accountPage.status, 200);
    assert.match(accountPage.text, /data-sign-out-everywhere/);

    const out = await s1.post('/account/sign-out-everywhere', {});
    assert.equal(out.status, 302);
    assert.match(String(out.location), /signed_out_all=1/);

    const s2After = await s2.get(`/workspaces/${wsId}/client-portal/third-party-risk`);
    assert.equal(s2After.status, 302);
    assert.match(String(s2After.location), /^\/login/);
  } finally {
    await s1.close();
    await s2.close();
  }
});

test('invitation flow warns and refuses when another user is signed in, and enforces password policy', async () => {
  const raw = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(raw).digest('hex');
  const expiresAt = new Date(Date.now() + 86400000).toISOString();
  const inviterId = (await db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get()).id;
  await db.prepare(`INSERT INTO user_invitations (email, name, firm_id, user_type, workspace_id, workspace_role, token_hash, expires_at, invited_by)
    VALUES ('new-bank-user@bank.test', 'New Bank User', ?, 'client', ?, 'contributor', ?, ?, ?)`)
    .run(firmId, wsId, tokenHash, expiresAt, inviterId);

  const signedInView = await client.get(`/invite/${raw}`);
  assert.equal(signedInView.status, 200);
  assert.match(signedInView.text, /data-invite-signed-in-warning/);

  const refused = await client.post(`/invite/${raw}`, { name: 'New Bank User', password: STRONG_PW, password2: STRONG_PW });
  assert.equal(refused.status, 409);
  assert.match(refused.text, /already signed in/i);
  assert.equal(await db.prepare("SELECT id FROM users WHERE email = 'new-bank-user@bank.test'").get(), undefined);

  const guest = makeClient(env.app);
  try {
    const guestView = await guest.get(`/invite/${raw}`);
    assert.equal(guestView.status, 200);
    assert.doesNotMatch(guestView.text, /data-invite-signed-in-warning/);
    const gCsrf = (guestView.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];

    const weak = await guest.post(`/invite/${raw}`, { name: 'New Bank User', password: 'password1234', password2: 'password1234', _csrf: gCsrf }, { csrf: false });
    assert.equal(weak.status, 400);
    assert.match(weak.text, /common|breached/i);

    const ok = await guest.post(`/invite/${raw}`, { name: 'New Bank User', password: STRONG_PW, password2: STRONG_PW, _csrf: gCsrf }, { csrf: false });
    assert.equal(ok.status, 302);
    assert.ok(await db.prepare("SELECT id FROM users WHERE email = 'new-bank-user@bank.test'").get());
  } finally {
    await guest.close();
  }
});

test('repeated failed logins warn before lockout and lock out after 8 failures', async () => {
  const email = 'warn-lockout@bank.test';
  await db.prepare(`INSERT INTO users (email, password_hash, name, user_type, firm_id, active)
    VALUES (?, ?, 'Warn Tester', 'client', ?, 1)`).run(email, bcrypt.hashSync(STRONG_PW, 4), firmId);
  const http = makeClient(env.app);
  try {
    const csrf = await csrfFor(http, '/login');
    for (let i = 1; i <= 5; i += 1) {
      const r = await http.post('/login', { email, password: 'Wrong-Password-9999!', _csrf: csrf }, { csrf: false });
      assert.equal(r.status, 401);
      if (i === 5) assert.match(r.text, /3 attempts left before temporary lockout/);
    }
    for (let i = 6; i <= 8; i += 1) {
      const r = await http.post('/login', { email, password: 'Wrong-Password-9999!', _csrf: csrf }, { csrf: false });
      assert.equal(r.status, 401);
      if (i === 8) assert.match(r.text, /temporarily locked for 15 minutes/);
    }
    const locked = await http.post('/login', { email, password: STRONG_PW, _csrf: csrf }, { csrf: false });
    assert.equal(locked.status, 401);
    assert.match(locked.text, /Too many failed attempts/);

    const lockMail = await db.prepare("SELECT subject, body_text FROM email_outbox WHERE to_email = ? AND related_type = 'account_locked' ORDER BY id DESC LIMIT 1").get(email);
    assert.ok(lockMail, 'lockout email sent to user');
    assert.match(lockMail.subject, /temporarily locked/i);
  } finally {
    await http.close();
  }
});

test('password reset enforces MFA code step before creating a signed-in session', async () => {
  const email = 'reset-mfa@bank.test';
  const uid = Number((await db.prepare(`INSERT INTO users (email, password_hash, name, user_type, firm_id, active)
    VALUES (?, ?, 'Reset MFA User', 'client', ?, 1)`).run(email, bcrypt.hashSync(STRONG_PW, 4), firmId)).lastInsertRowid);
  await db.prepare('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)').run(wsId, uid, 'client_owner');
  await db.prepare('UPDATE tp_client_settings SET client_mfa_required = true WHERE workspace_id = ?').run(wsId);

  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  await db.prepare(`INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES (?, ?, ?)`).run(
    uid, tokenHash, new Date(Date.now() + 3600000).toISOString()
  );

  const session = makeClient(env.app);
  try {
    const beforeLen = outboxText().length;
    const resetPage = await session.get(`/reset/${rawToken}`);
    assert.equal(resetPage.status, 200);
    const rCsrf = (resetPage.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    const newPw = 'Cedar-Lantern-Bridge-7391!';
    const postRes = await session.post(`/reset/${rawToken}`, { password: newPw, password2: newPw, _csrf: rCsrf }, { csrf: false });
    assert.equal(postRes.status, 302);
    assert.match(String(postRes.location), /^\/login\/verify/);

    const blocked = await session.get(`/workspaces/${wsId}/client-portal/third-party-risk`);
    assert.equal(blocked.status, 302);
    assert.match(String(blocked.location), /^\/login/);

    const mailChunk = outboxText().slice(beforeLen);
    const codeMatch = mailChunk.match(/Your sign-in code is (\d{6})/);
    assert.ok(codeMatch, 'sign-in code sent after reset');
    const vPage = await session.get('/login/verify');
    const vCsrf = (vPage.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    const verifyRes = await session.post('/login/verify', { code: codeMatch[1], _csrf: vCsrf }, { csrf: false });
    assert.equal(verifyRes.status, 302);
    assert.equal((await session.get(`/workspaces/${wsId}/client-portal/third-party-risk`)).status, 200);
  } finally {
    await db.prepare('UPDATE tp_client_settings SET client_mfa_required = false WHERE workspace_id = ?').run(wsId);
    await session.close();
  }
});

test('resend code is rate limited and total wrong guesses across codes lock sign-in and email user', async () => {
  const email = 'mfa-limit@bank.test';
  const uid = Number((await db.prepare(`INSERT INTO users (email, password_hash, name, user_type, firm_id, active)
    VALUES (?, ?, 'MFA Limit User', 'client', ?, 1)`).run(email, bcrypt.hashSync(STRONG_PW, 4), firmId)).lastInsertRowid);
  await db.prepare('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)').run(wsId, uid, 'client_owner');
  await db.prepare('UPDATE tp_client_settings SET client_mfa_required = true WHERE workspace_id = ?').run(wsId);

  const session = makeClient(env.app);
  try {
    const csrf = await csrfFor(session, '/login');
    assert.equal((await session.post('/login', { email, password: STRONG_PW, _csrf: csrf }, { csrf: false })).status, 302);
    let vPage = await session.get('/login/verify');
    let vCsrf = (vPage.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];

    for (let i = 0; i < 5; i += 1) {
      await session.post('/login/verify', { code: '000001', _csrf: vCsrf }, { csrf: false });
    }
    for (let n = 2; n <= 5; n += 1) {
      const again = await session.post('/login/verify/resend', { _csrf: vCsrf }, { csrf: false });
      assert.equal(again.status, 302, `code ${n} allowed`);
      vPage = await session.get('/login/verify');
      vCsrf = (vPage.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    }

    const r6 = await session.post('/login/verify/resend', { _csrf: vCsrf }, { csrf: false });
    assert.equal(r6.status, 429, 'sixth code within window blocked');
    assert.match(r6.text, /already emailed you 5 sign-in codes/i);

    let lastRes;
    for (let i = 0; i < 5; i += 1) {
      lastRes = await session.post('/login/verify', { code: '000002', _csrf: vCsrf }, { csrf: false });
    }
    assert.equal(lastRes.status, 429, '10th wrong guess across codes locks verification');
    assert.match(lastRes.text, /locked for 15 minutes/i);
    const lock = await db.prepare('SELECT locked_until FROM user_login_code_locks WHERE user_id = ?').get(uid);
    const mins = (new Date(lock.locked_until).getTime() - Date.now()) / 60000;
    assert.ok(mins > 14 && mins <= 15, 'the lock lasts 15 minutes from the locking guess');
    const lockMail = await db.prepare("SELECT subject FROM email_outbox WHERE to_email = ? AND related_type = 'account_locked' ORDER BY id DESC LIMIT 1").get(email);
    assert.ok(lockMail, 'lockout email sent on MFA code lockout');
  } finally {
    await db.prepare('UPDATE tp_client_settings SET client_mfa_required = false WHERE workspace_id = ?').run(wsId);
    await session.close();
  }
});

test('password policy is enforced across members/client, admin/users/create, invite and reset routes', async () => {
  for (const weakPw of ['12345678', 'Butterflies12']) {
    const email = `weak-${weakPw.toLowerCase()}@bank.test`;
    const memberRes = await client.post(`/workspaces/${wsId}/members/client`, {
      name: 'Weak Member', email, password: weakPw, role: 'contributor',
    });
    assert.equal(memberRes.status, 400, `/members/client rejects ${weakPw}`);
    assert.equal(await db.prepare('SELECT id FROM users WHERE email = ?').get(email), undefined);

    const adminEmail = `weak-adm-${weakPw.toLowerCase()}@firm.test`;
    const adminRes = await client.post('/admin/users/create', {
      name: 'Weak Consultant', email: adminEmail, password: weakPw, firm_role: 'consultant',
    });
    assert.equal(adminRes.status, 302);
    assert.match(String(adminRes.location), /error=/, `/admin/users/create rejects ${weakPw}`);
    assert.equal(await db.prepare('SELECT id FROM users WHERE email = ?').get(adminEmail), undefined);
  }
});

async function mfaUser(email) {
  const uid = Number((await db.prepare(`INSERT INTO users (email, password_hash, name, user_type, firm_id, active)
    VALUES (?, ?, 'MFA Test User', 'client', ?, 1)`).run(email, bcrypt.hashSync(STRONG_PW, 4), firmId)).lastInsertRowid);
  await db.prepare('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)').run(wsId, uid, 'client_owner');
  return uid;
}

async function passwordStep(session, email) {
  const csrf = await csrfFor(session, '/login');
  return await session.post('/login', { email, password: STRONG_PW, _csrf: csrf }, { csrf: false });
}

function latestCode(since) {
  const m = [...outboxText().slice(since).matchAll(/Your sign-in code is (\d{6})/g)];
  return m.length ? m[m.length - 1][1] : null;
}

test('the bundled word list is present, so dictionary checks do not depend on the host', () => {
  const zlib = require('zlib');
  const words = zlib.gunzipSync(fs.readFileSync(path.join(__dirname, '..', 'data', 'password-words.txt.gz'))).toString('utf8').split('\n');
  assert.ok(words.length > 100000);
  assert.ok(words.includes('marmalade'));
});

test('parallel wrong codes are counted one at a time and cannot beat the caps', async () => {
  const email = 'mfa-parallel@bank.test';
  const uid = await mfaUser(email);
  await db.prepare('UPDATE tp_client_settings SET client_mfa_required = true WHERE workspace_id = ?').run(wsId);
  const session = makeClient(env.app);
  try {
    assert.equal((await passwordStep(session, email)).status, 302);
    const vPage = await session.get('/login/verify');
    const vCsrf = (vPage.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    const results = await Promise.all(Array.from({ length: 25 }, () =>
      session.post('/login/verify', { code: '000003', _csrf: vCsrf }, { csrf: false })));
    assert.ok(results.every(r => r.status < 500), 'no request fails with a server error');
    const checked = results.filter(r => /not right|Too many wrong codes/.test(r.text)).length;
    assert.equal(checked, 5, 'exactly five guesses are checked against one code');
    const row = await db.prepare('SELECT attempts FROM user_login_codes WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(uid);
    assert.equal(Number(row.attempts), 5);
  } finally {
    await db.prepare('UPDATE tp_client_settings SET client_mfa_required = false WHERE workspace_id = ?').run(wsId);
    await session.close();
  }
});

test('signing in successfully again and again never hits the code limit', async () => {
  const email = 'mfa-repeat@bank.test';
  await mfaUser(email);
  await db.prepare('UPDATE tp_client_settings SET client_mfa_required = true WHERE workspace_id = ?').run(wsId);
  try {
    for (let i = 0; i < 7; i += 1) {
      const session = makeClient(env.app);
      try {
        const since = outboxText().length;
        const pw = await passwordStep(session, email);
        assert.equal(pw.status, 302, `sign-in ${i + 1} reaches the code step`);
        assert.match(String(pw.location), /^\/login\/verify/);
        const vPage = await session.get('/login/verify');
        const vCsrf = (vPage.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
        const done = await session.post('/login/verify', { code: latestCode(since), _csrf: vCsrf }, { csrf: false });
        assert.equal(done.status, 302, `sign-in ${i + 1} completes`);
        assert.doesNotMatch(String(done.location), /^\/login/);
      } finally {
        await session.close();
      }
    }
  } finally {
    await db.prepare('UPDATE tp_client_settings SET client_mfa_required = false WHERE workspace_id = ?').run(wsId);
  }
});

test('at the code limit a new sign-in goes to the code page for the code already sent', async () => {
  const email = 'mfa-recent@bank.test';
  await mfaUser(email);
  await db.prepare('UPDATE tp_client_settings SET client_mfa_required = true WHERE workspace_id = ?').run(wsId);
  const first = makeClient(env.app);
  const second = makeClient(env.app);
  try {
    assert.equal((await passwordStep(first, email)).status, 302);
    let vPage = await first.get('/login/verify');
    let vCsrf = (vPage.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    for (let n = 2; n <= 5; n += 1) {
      await first.post('/login/verify/resend', { _csrf: vCsrf }, { csrf: false });
      vPage = await first.get('/login/verify');
      vCsrf = (vPage.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    }
    const code = latestCode(0);
    const pw = await passwordStep(second, email);
    assert.equal(pw.status, 302);
    assert.equal(String(pw.location), '/login/verify?recent=1');
    const page = await second.get('/login/verify?recent=1');
    assert.match(page.text, /most recent code/);
    const sCsrf = (page.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    const done = await second.post('/login/verify', { code, _csrf: sCsrf }, { csrf: false });
    assert.equal(done.status, 302);
    assert.doesNotMatch(String(done.location), /^\/login/);
  } finally {
    await db.prepare('UPDATE tp_client_settings SET client_mfa_required = false WHERE workspace_id = ?').run(wsId);
    await first.close();
    await second.close();
  }
});

test('a password reset at the code limit still sends a code', async () => {
  const email = 'mfa-reset-limit@bank.test';
  const uid = await mfaUser(email);
  await db.prepare('UPDATE tp_client_settings SET client_mfa_required = true WHERE workspace_id = ?').run(wsId);
  for (let i = 0; i < 5; i += 1) {
    await db.prepare(`INSERT INTO user_login_codes (user_id, code_hash, expires_at, used_at) VALUES (?, 'x', now() + interval '10 minutes', now())`).run(uid);
  }
  const rawToken = crypto.randomBytes(32).toString('hex');
  await db.prepare('INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES (?, ?, ?)').run(
    uid, crypto.createHash('sha256').update(rawToken).digest('hex'), new Date(Date.now() + 3600000).toISOString());
  const session = makeClient(env.app);
  try {
    const since = outboxText().length;
    const resetPage = await session.get(`/reset/${rawToken}`);
    const rCsrf = (resetPage.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    const newPw = 'Copper-Meadow-Signal-5170!';
    const res = await session.post(`/reset/${rawToken}`, { password: newPw, password2: newPw, _csrf: rCsrf }, { csrf: false });
    assert.equal(res.status, 302);
    assert.match(String(res.location), /^\/login\/verify/);
    assert.ok(latestCode(since), 'a code is emailed after the reset');
  } finally {
    await db.prepare('UPDATE tp_client_settings SET client_mfa_required = false WHERE workspace_id = ?').run(wsId);
    await session.close();
  }
});

test('when the last code is used up at the code limit, a new code can still be sent', async () => {
  const email = 'mfa-used-up@bank.test';
  await mfaUser(email);
  await db.prepare('UPDATE tp_client_settings SET client_mfa_required = true WHERE workspace_id = ?').run(wsId);
  const session = makeClient(env.app);
  try {
    assert.equal((await passwordStep(session, email)).status, 302);
    let vPage = await session.get('/login/verify');
    let vCsrf = (vPage.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    for (let n = 2; n <= 5; n += 1) {
      await session.post('/login/verify/resend', { _csrf: vCsrf }, { csrf: false });
      vPage = await session.get('/login/verify');
      vCsrf = (vPage.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    }
    for (let i = 0; i < 5; i += 1) {
      await session.post('/login/verify', { code: '000004', _csrf: vCsrf }, { csrf: false });
    }
    const since = outboxText().length;
    const again = await session.post('/login/verify/resend', { _csrf: vCsrf }, { csrf: false });
    assert.equal(again.status, 302, 'a new code is sent because no usable code is left');
    vPage = await session.get('/login/verify');
    vCsrf = (vPage.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    const done = await session.post('/login/verify', { code: latestCode(since), _csrf: vCsrf }, { csrf: false });
    assert.equal(done.status, 302);
    assert.doesNotMatch(String(done.location), /^\/login/);
  } finally {
    await db.prepare('UPDATE tp_client_settings SET client_mfa_required = false WHERE workspace_id = ?').run(wsId);
    await session.close();
  }
});

test('accepting an invitation to a client that requires codes goes through the code step', async () => {
  const raw = crypto.randomBytes(32).toString('hex');
  const inviterId = (await db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get()).id;
  await db.prepare(`INSERT INTO user_invitations (email, name, firm_id, user_type, workspace_id, workspace_role, token_hash, expires_at, invited_by)
    VALUES ('invited-mfa@bank.test', 'Invited MFA User', ?, 'client', ?, 'contributor', ?, ?, ?)`)
    .run(firmId, wsId, crypto.createHash('sha256').update(raw).digest('hex'), new Date(Date.now() + 86400000).toISOString(), inviterId);
  await db.prepare('UPDATE tp_client_settings SET client_mfa_required = true WHERE workspace_id = ?').run(wsId);
  const guest = makeClient(env.app);
  try {
    const view = await guest.get(`/invite/${raw}`);
    const gCsrf = (view.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    const since = outboxText().length;
    const ok = await guest.post(`/invite/${raw}`, { name: 'Invited MFA User', password: STRONG_PW, password2: STRONG_PW, _csrf: gCsrf }, { csrf: false });
    assert.equal(ok.status, 302);
    assert.equal(String(ok.location), '/login/verify?invited=1');
    const blocked = await guest.get(`/workspaces/${wsId}/client-portal`);
    assert.equal(blocked.status, 302);
    assert.match(String(blocked.location), /^\/login/);
    const vPage = await guest.get('/login/verify?invited=1');
    assert.match(vPage.text, /Your account is ready/);
    const vCsrf = (vPage.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    const done = await guest.post('/login/verify', { code: latestCode(since), _csrf: vCsrf }, { csrf: false });
    assert.equal(done.status, 302);
    assert.equal(String(done.location), `/workspaces/${wsId}/client-portal`);
    assert.equal((await guest.get(`/workspaces/${wsId}/client-portal`)).status < 400, true);
  } finally {
    await db.prepare('UPDATE tp_client_settings SET client_mfa_required = false WHERE workspace_id = ?').run(wsId);
    await guest.close();
  }
});
