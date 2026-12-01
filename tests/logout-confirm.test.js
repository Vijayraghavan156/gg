'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bootClient, makeClient } = require('./helpers');

let env;

test.before(async () => { env = await bootClient(); });
test.after(async () => { if (env && env.client) await env.client.close(); });

async function signedIn() {
  const session = makeClient(env.app);
  const page = await session.get('/login');
  const csrf = (page.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
  const res = await session.post('/login', { email: env.login.email, password: env.login.password, _csrf: csrf }, { csrf: false });
  assert.equal(res.status, 302);
  assert.equal((await session.get('/dashboard')).status, 200);
  return session;
}

test('opening the sign-out address shows a confirmation and keeps the session', async (t) => {
  const session = await signedIn();
  t.after(() => session.close());
  const page = await session.get('/logout');
  assert.equal(page.status, 200);
  assert.match(page.text, /<h1>Sign out\?<\/h1>/);
  assert.match(page.text, /<form method="POST" action="\/logout"[^>]*data-sign-out-confirm>\s*<input type="hidden" name="_csrf" value="[a-f0-9]{64}">/);
  assert.match(page.text, /<button type="submit" class="btn-primary">Sign out<\/button>/);
  assert.match(page.text, /href="\/dashboard">Stay signed in</);
  assert.match(String(page.headers['cache-control']), /no-store/);
  assert.equal((await session.get('/dashboard')).status, 200, 'still signed in after the GET');
});

test('a sign-out post without the form token is refused and keeps the session', async (t) => {
  const session = await signedIn();
  t.after(() => session.close());
  const forged = await session.post('/logout', { _csrf: '' }, { csrf: false });
  assert.equal(forged.status, 403);
  assert.equal((await session.get('/dashboard')).status, 200, 'a cross-site post cannot sign anyone out');
});

test('the Sign out button on the confirmation page signs out', async (t) => {
  const session = await signedIn();
  t.after(() => session.close());
  const page = await session.get('/logout');
  const token = (page.text.match(/name="_csrf" value="([a-f0-9]+)"/) || [])[1];
  const res = await session.post('/logout', { _csrf: token }, { csrf: false });
  assert.equal(res.status, 302);
  assert.equal(res.location, '/login?signed_out=1');
  const after = await session.get('/dashboard');
  assert.equal(after.status, 302);
  assert.match(String(after.location), /^\/login/);
});

test('opening the sign-out address when already signed out goes to sign in', async (t) => {
  const anon = makeClient(env.app);
  t.after(() => anon.close());
  const res = await anon.get('/logout');
  assert.equal(res.status, 302);
  assert.equal(res.location, '/login');
});

test('the supplier portal has no sign-out link that works by GET', async (t) => {
  const anon = makeClient(env.app);
  t.after(() => anon.close());
  const res = await anon.get('/vendor/p/sign-out');
  assert.notEqual(res.status, 200);
  assert.doesNotMatch(String(res.location || ''), /notice=signed_out/);
  assert.doesNotMatch(String(res.headers['set-cookie'] || ''), /Max-Age=0|Expires=Thu, 01 Jan 1970/);
});
