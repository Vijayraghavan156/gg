'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { bootClient } = require('./helpers');

const ROOT = path.resolve(__dirname, '..');

let env;
let client;
let db;
let firmId;
let ws;
const created = [];

test.before(async () => {
  env = await bootClient();
  client = env.client;
  db = require('../db').db;
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  ws = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome)
    VALUES (?,'Logo Settings Client','["iso27001"]','certification_support')`).run(firmId)).lastInsertRowid);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(ws);
});

test.after(async () => {
  for (const p of created) { try { fs.unlinkSync(p); } catch (_) {} }
  if (client) await client.close();
});

function request(method, urlPath, { body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const server = env.app.listen(0, '127.0.0.1', () => {
      const h = { ...headers };
      if (body != null && h['content-length'] == null) h['content-length'] = Buffer.byteLength(body);
      const req = http.request({ hostname: '127.0.0.1', port: server.address().port, method, path: urlPath, headers: h }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => { server.close(); resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8'), location: res.headers.location || null }); });
      });
      req.on('error', err => { server.close(); reject(err); });
      if (body != null) req.write(body);
      req.end();
    });
  });
}

function multipart(fields, files = []) {
  const boundary = '----logos' + crypto.randomBytes(8).toString('hex');
  const chunks = [];
  for (const [k, v] of fields) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.field}"; filename="${f.filename}"\r\nContent-Type: ${f.type || 'application/octet-stream'}\r\n\r\n`),
      Buffer.isBuffer(f.content) ? f.content : Buffer.from(f.content), Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

function pngOf(width, height, pixel) {
  const zlib = require('node:zlib');
  const table = [];
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
  const crc = buf => { let x = 0xffffffff; for (const v of buf) x = table[(x ^ v) & 255] ^ (x >>> 8); return (x ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) pixel(x, y).forEach((v, i) => { raw[y * (width * 4 + 1) + 1 + x * 4 + i] = v; });
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const DARK_PNG = pngOf(40, 12, (x, y) => (x % 3 === 0 && y > 2 && y < 10 ? [20, 30, 60, 255] : [0, 0, 0, 0]));
const WHITE_PNG = pngOf(40, 12, (x, y) => (x % 3 === 0 && y > 2 && y < 10 ? [255, 255, 255, 255] : [0, 0, 0, 0]));
const SETTINGS = () => `/tprm/clients/${ws}/settings`;
const toast = res => decodeURIComponent(String(res.location || '').replace(/\+/g, ' '));

async function postLogo(fields, file) {
  await client.get(SETTINGS());
  const form = multipart([['_csrf', client.getCsrfToken() || ''], ...fields], file ? [{ field: 'logo', ...file }] : []);
  return request('POST', `${SETTINGS()}/logo`, { body: form.body, headers: { ...form.headers, cookie: client.getCookies() } });
}
const logoRow = () => db.prepare('SELECT * FROM client_logos WHERE workspace_id = ?').get(ws);

test('migration 177 adds the client logo table and the letterhead logo for dark backgrounds, with the same shape checks', async () => {
  const cols = (await db.prepare(`SELECT column_name FROM information_schema.columns WHERE table_name = 'tp_letterheads' AND column_name LIKE 'logo_dark%'`).all()).map(r => r.column_name).sort();
  assert.deepEqual(cols, ['logo_dark', 'logo_dark_mime', 'logo_dark_name', 'logo_dark_sha256', 'logo_dark_size']);
  assert.ok(await db.prepare(`SELECT 1 FROM schema_migrations WHERE id = '177_tprm_logos.sql'`).get());
  await assert.rejects(db.prepare(`INSERT INTO client_logos (workspace_id, logo, logo_mime, logo_sha256, logo_size, logo_name) VALUES (?, ?, 'image/gif', ?, 3, 'x.gif')`)
    .run(ws, Buffer.from('abc'), 'a'.repeat(64)), 'only PNG, JPEG or SVG');
  await assert.rejects(db.prepare(`INSERT INTO client_logos (workspace_id, logo, logo_mime, logo_sha256, logo_size, logo_name) VALUES (?, ?, 'image/png', ?, 9, 'x.png')`)
    .run(ws, Buffer.from('abc'), 'a'.repeat(64)), 'the size must match the bytes');
});

test('Client settings has a Client logo row that previews the supplier top bar; uploads, replaces and removes the logo, which becomes the client logo everywhere', async () => {
  let page = (await client.get(SETTINGS())).text;
  assert.match(page, /id="logo" data-tprm-client-logo/);
  assert.match(page, /<span class="rg-k">Client logo<\/span><span>None uploaded · <span class="rg-link">Upload<\/span>/);
  assert.match(page, /<span class="tprm-logo-bar-name" data-logo-fallback="client">Logo Settings Client<\/span>/, 'no logo: the client name in the preview');
  assert.match(page, /data-tprm-logo-file>No logo</);
  assert.match(page, /PNG, JPEG or SVG, at most 1 MB\./);
  assert.match(page, /<span>Add logo<\/span><input class="tprm-logo-input" type="file" name="logo"/);
  assert.match(page, /enctype="multipart\/form-data"/);

  let res = await postLogo([], { filename: 'brand.png', content: DARK_PNG, type: 'image/png' });
  assert.equal(res.status, 302, res.text.slice(0, 300));
  assert.match(toast(res), /Logo saved/);
  assert.equal((await logoRow()).logo_name, 'brand.png');
  const uri = `data:image/png;base64,${DARK_PNG.toString('base64')}`;
  page = (await client.get(SETTINGS())).text;
  assert.ok(page.includes(`data-logo-img="client" src="${uri}"`), 'the saved logo in the preview');
  assert.match(page, /data-tprm-logo-file>brand\.png · 1 KB</);
  assert.match(page, /<span>Replace logo<\/span>/);
  assert.match(page, /name="remove_logo"/);
  assert.match(page, /data-tprm-logo-warning hidden>/, 'a dark logo gets no warning');
  assert.equal((await require('../lib/tprm/client-brand').forWorkspace(db, ws)).logo, uri, 'the supplier portal top bar uses it');
  assert.equal(await require('../lib/client-logo').uploadedDataUri(db, ws), uri, 'and so do the client deliverables');
  const audit = await db.prepare(`SELECT details FROM audit_log WHERE action = 'tprm_client_logo_changed' AND workspace_id = ? ORDER BY id DESC`).get(ws);
  assert.match(audit.details, /"action":"added"/);

  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#123456"/></svg>';
  res = await postLogo([], { filename: 'brand.svg', content: svg, type: 'image/svg+xml' });
  assert.equal(res.status, 302);
  assert.equal((await logoRow()).logo_mime, 'image/svg+xml', 'replaced by an SVG');
  assert.match((await db.prepare(`SELECT details FROM audit_log WHERE action = 'tprm_client_logo_changed' AND workspace_id = ? ORDER BY id DESC`).get(ws)).details, /"action":"replaced"/);

  res = await postLogo([['remove_logo', '1']]);
  assert.equal(res.status, 302);
  assert.match(toast(res), /Logo removed/);
  assert.equal(await logoRow(), undefined);
  assert.equal((await require('../lib/tprm/client-brand').forWorkspace(db, ws)).logo, null);
});

test('a white logo gets a warning, and type, size, pixel and SVG content checks refuse bad files with nothing saved', async () => {
  let res = await postLogo([], { filename: 'white.png', content: WHITE_PNG, type: 'image/png' });
  assert.equal(res.status, 302);
  let page = (await client.get(SETTINGS())).text;
  assert.match(page, /data-tprm-logo-warning>Check this: most of this logo is white, so it will not show on the white bar at the top of the supplier pages\. Upload a version with dark lettering\.<\/p>/);
  await postLogo([['remove_logo', '1']]);

  const big = Buffer.concat([pngOf(10, 10, () => [0, 0, 0, 255]), Buffer.alloc(1100 * 1024)]);
  const wide = Buffer.from(pngOf(10, 10, () => [0, 0, 0, 255]));
  wide.writeUInt32BE(5000, 16);
  const cases = [
    [{ filename: 'logo.gif', content: Buffer.from('GIF89a' + 'x'.repeat(20)), type: 'image/gif' }, /The logo must be a PNG, JPEG or SVG image\./],
    [{ filename: 'evil.svg', content: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', type: 'image/svg+xml' }, /This SVG cannot be used\. It must be a plain drawing, without scripts, event handlers or links to other sites\./],
    [{ filename: 'handler.svg', content: '<svg xmlns="http://www.w3.org/2000/svg" onload="x()"><rect/></svg>', type: 'image/svg+xml' }, /This SVG cannot be used/],
    [{ filename: 'remote.svg', content: '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/x.png"/></svg>', type: 'image/svg+xml' }, /This SVG cannot be used/],
    [{ filename: 'big.png', content: big, type: 'image/png' }, /The logo must be 1 MB or smaller\./],
    [{ filename: 'wide.png', content: wide, type: 'image/png' }, /at most 4,000 pixels wide and high/],
  ];
  for (const [file, pattern] of cases) {
    res = await postLogo([], file);
    assert.equal(res.status, 400, `${file.filename}: ${res.status}`);
    assert.match(res.text, pattern, file.filename);
    assert.match(res.text, /data-tprm-logo-errors/, `${file.filename}: shown on the Settings page`);
  }
  const fake = await postLogo([], { filename: 'fake.png', content: 'not a png at all', type: 'image/png' });
  assert.equal(fake.status, 400, 'a file whose content does not match its name is refused');
  assert.equal(await logoRow(), undefined, 'nothing was saved');
});

test('an old logo path still shows until a logo is uploaded; the client setup page no longer has the Logo URL box and saving it leaves the path alone', async () => {
  const dir = path.join(ROOT, 'uploads', `firm_${firmId}`);
  fs.mkdirSync(dir, { recursive: true });
  const name = `${crypto.randomBytes(4).toString('hex')}-old-logo.svg`;
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#204060"/></svg>';
  fs.writeFileSync(path.join(dir, name), svg);
  created.push(path.join(dir, name));
  await db.prepare('UPDATE workspaces SET brand_logo_path = ? WHERE id = ?').run(name, ws);
  const oldUri = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
  let page = (await client.get(SETTINGS())).text;
  assert.ok(page.includes(`src="${oldUri}"`), 'the old logo is the current logo');
  assert.match(page, new RegExp(`data-tprm-logo-file>${name} · 1 KB<`));
  assert.match(page, /data-tprm-logo-old>From the old logo setting on the client setup page\./);
  assert.doesNotMatch(page, /name="remove_logo"/, 'an old path cannot be removed from here');
  assert.equal((await require('../lib/tprm/client-brand').forWorkspace(db, ws)).logo, oldUri);

  await postLogo([], { filename: 'new.png', content: DARK_PNG, type: 'image/png' });
  assert.equal((await require('../lib/tprm/client-brand').forWorkspace(db, ws)).logo, `data:image/png;base64,${DARK_PNG.toString('base64')}`, 'the uploaded logo comes first');
  await postLogo([['remove_logo', '1']]);
  assert.equal((await require('../lib/tprm/client-brand').forWorkspace(db, ws)).logo, oldUri, 'and the old path is still there after a remove');

  let setup = await client.get(`/workspaces/${ws}`);
  if (setup.status === 302) setup = await client.get(setup.location);
  assert.equal(setup.status, 200);
  assert.doesNotMatch(setup.text, /name="brand_logo_path"|Logo URL/);
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'views', 'workspace.ejs'), 'utf8'), /brand_logo_path|Logo URL/);
  const workspace = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(ws);
  const saved = await client.post(`/workspaces/${ws}/update`, { client_name: workspace.client_name, engagement_outcome: 'certification_support', brand_display_name: '', brand_logo_path: 'https://evil.example/logo.png' });
  assert.equal(saved.status, 302, saved.text.slice(0, 300));
  assert.equal((await db.prepare('SELECT brand_logo_path FROM workspaces WHERE id = ?').get(ws)).brand_logo_path, name, 'the form no longer writes the logo path');
  await db.prepare('UPDATE workspaces SET brand_logo_path = NULL WHERE id = ?').run(ws);
});

test('an old logo path is found in the client folder first, then in the firm folder', async () => {
  const brand = require('../lib/tprm/client-brand');
  const firmDir = path.join(ROOT, 'uploads', `firm_${firmId}`);
  const clientDir = path.join(firmDir, `client_${ws}`);
  fs.mkdirSync(clientDir, { recursive: true });
  const name = `${crypto.randomBytes(4).toString('hex')}-folder-logo.svg`;
  const firmSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#102030"/></svg>';
  const clientSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#304050"/></svg>';
  const uri = svg => `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
  fs.writeFileSync(path.join(firmDir, name), firmSvg);
  created.push(path.join(firmDir, name));
  await db.prepare('UPDATE workspaces SET brand_logo_path = ? WHERE id = ?').run(name, ws);
  assert.equal((await brand.forWorkspace(db, ws)).logo, uri(firmSvg), 'a file in the firm folder is still found');
  fs.writeFileSync(path.join(clientDir, name), clientSvg);
  created.push(path.join(clientDir, name));
  assert.equal((await brand.forWorkspace(db, ws)).logo, uri(clientSvg), 'the client folder comes first');
  assert.equal((await brand.currentLogo(db, ws)).uri, uri(clientSvg));
  await db.prepare('UPDATE workspaces SET brand_logo_path = NULL WHERE id = ?').run(ws);
});

test('letterhead: a logo for white backgrounds and an optional one for dark backgrounds, with previews of the report and the supplier footer and a verdict for each', async () => {
  const lhRow = () => db.prepare('SELECT * FROM tp_letterheads WHERE firm_id = ?').get(firmId);
  const post = async (fields, files) => {
    await client.get('/tprm/settings/letterhead');
    const row = await lhRow();
    const form = multipart([['_csrf', client.getCsrfToken() || ''], ['row_version', String(row ? row.row_version : 0)], ...fields], files);
    return request('POST', '/tprm/settings/letterhead', { body: form.body, headers: { ...form.headers, cookie: client.getCookies() } });
  };
  let page = (await client.get('/tprm/settings/letterhead')).text;
  assert.match(page, /<label class="label" for="lh-logo">Logo for white backgrounds<\/label>/);
  assert.match(page, /Logo for dark backgrounds <span class="meta text-xs">optional<\/span>/);
  assert.match(page, /How your logo will look/);
  assert.match(page, /data-tprm-preview-report/);
  assert.match(page, /data-tprm-preview-footer/);

  let res = await post([], [{ field: 'logo', filename: 'white-letters.png', content: WHITE_PNG, type: 'image/png' }]);
  assert.equal(res.status, 302, res.text.slice(0, 300));
  page = (await client.get('/tprm/settings/letterhead')).text;
  assert.match(page, /data-tprm-verdict-white="poor">On white: part of the logo is hard to see</);
  assert.match(page, /data-tprm-letterhead-white-warning><strong>Check this:<\/strong> most of this logo is white/);
  assert.match(page, /data-tprm-verdict-dark="ok">On dark: looks right</);
  assert.match(page, /class="tprm-lh-chip" data-logo-chip data-tprm-preview-chip="dark"/);

  res = await post([], [{ field: 'logo', filename: 'dark-letters.png', content: DARK_PNG, type: 'image/png' }]);
  assert.equal(res.status, 302);
  page = (await client.get('/tprm/settings/letterhead')).text;
  assert.match(page, /data-tprm-verdict-white="ok">On white: looks right</);
  assert.match(page, /class="tprm-lh-chip is-light" data-logo-chip data-tprm-preview-chip="light"/, 'a logo that would vanish on dark gets a white chip');
  assert.match(page, /data-tprm-verdict-dark="light">On dark: shown on a white chip/);
  assert.equal((await require('../lib/tprm/letterhead').chipLogo(db, firmId)).light, true);

  res = await post([], [{ field: 'logo_dark', filename: 'for-dark.png', content: WHITE_PNG, type: 'image/png' }]);
  assert.equal(res.status, 302);
  const row = await lhRow();
  assert.equal(row.logo_dark_name, 'for-dark.png');
  assert.equal(row.logo_name, 'dark-letters.png', 'the white-background logo is kept');
  const chip = await require('../lib/tprm/letterhead').chipLogo(db, firmId);
  assert.deepEqual(chip, { logo: `data:image/png;base64,${WHITE_PNG.toString('base64')}`, light: false }, 'the footer chip uses the dark-background logo');
  page = (await client.get('/tprm/settings/letterhead')).text;
  assert.match(page, /data-tprm-letterhead-dark-logo/);
  assert.match(page, /data-tprm-verdict-dark="ok">On dark: looks right</);

  const bad = await post([], [{ field: 'logo_dark', filename: 'dark.gif', content: Buffer.from('GIF89a' + 'x'.repeat(20)), type: 'image/gif' }]);
  assert.equal(bad.status, 400);
  assert.match(bad.text, /The logo for dark backgrounds must be a PNG or JPEG image\./);

  res = await post([['remove_logo_dark', '1']], []);
  assert.equal(res.status, 302);
  assert.equal((await lhRow()).logo_dark, null);
  const audit = await db.prepare(`SELECT details FROM audit_log WHERE action = 'tprm_letterhead_changed' ORDER BY id DESC`).get();
  assert.match(audit.details, /logo_dark_removed/);
  await db.prepare('UPDATE tp_letterheads SET logo = NULL, logo_mime = NULL, logo_sha256 = NULL, logo_size = NULL, logo_name = NULL WHERE firm_id = ?').run(firmId);
});
