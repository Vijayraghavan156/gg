'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const { bootClient } = require('./helpers');

const ROOT = path.join(__dirname, '..');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');

let env;
let client;
let db;
let firmId;
let wsId;
const stored = [];

const longName = (length, ext = '.png') => 'q'.repeat(length - ext.length) + ext;

function multipart(field, filename, content, fields = {}) {
  const boundary = '----longname' + crypto.randomBytes(8).toString('hex');
  const head = [];
  head.push(`--${boundary}`, 'Content-Disposition: form-data; name="_csrf"', '', client.getCsrfToken());
  for (const [k, v] of Object.entries(fields)) head.push(`--${boundary}`, `Content-Disposition: form-data; name="${k}"`, '', v);
  head.push(`--${boundary}`, `Content-Disposition: form-data; name="${field}"; filename="${filename}"`, 'Content-Type: image/png', '', '');
  const body = Buffer.concat([Buffer.from(head.join('\r\n')), content, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  return { body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': body.length } };
}

async function send(url, field, filename, content, fields) {
  const form = multipart(field, filename, content, fields);
  const base = new URL(await client.baseUrl());
  return await new Promise((resolve, reject) => {
    const req = http.request({ hostname: base.hostname, port: base.port, method: 'POST', path: url,
      headers: { ...form.headers, cookie: client.getCookies() } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || null, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(form.body);
  });
}

test.before(async () => {
  env = await bootClient();
  client = env.client;
  db = require('../db').db;
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  wsId = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome)
    VALUES (?,'Long Name Client','["iso27001"]','certification_support')`).run(firmId)).lastInsertRowid);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(wsId);
});

test.after(async () => {
  for (const file of stored) { try { fs.unlinkSync(file); } catch (_) {} }
  if (client) await client.close();
});

test('a firm evidence upload with a 255-character PNG name is saved under that name and downloads intact', async () => {
  const name = longName(255);
  const png = Buffer.concat([PNG, Buffer.from('firm-255')]);
  const res = await send(`/workspaces/${wsId}/evidence`, 'file', name, png, { description: 'Long name' });
  assert.equal(res.status, 302, `got ${res.status}: ${res.text.slice(0, 200)}`);
  const row = await db.prepare('SELECT * FROM evidence WHERE workspace_id=? ORDER BY id DESC LIMIT 1').get(wsId);
  assert.ok(row, 'an evidence record is created');
  assert.equal(row.filename, name, 'the original name is kept');
  assert.ok(Buffer.byteLength(row.stored_path) <= 200, 'the name on disk stays within the filesystem limit');
  assert.match(row.stored_path, /\.png$/, 'and keeps its extension');
  stored.push(path.join(ROOT, 'uploads', `firm_${firmId}`, `client_${wsId}`, row.stored_path));
  const download = await client.get(`/workspaces/${wsId}/evidence/${row.id}/download`);
  assert.equal(download.status, 200);
  assert.deepEqual(download.buffer, png);
});

test('a firm evidence upload with an even longer name is still saved, not a server error', async () => {
  const name = longName(400);
  const res = await send(`/workspaces/${wsId}/evidence`, 'file', name, Buffer.concat([PNG, Buffer.from('firm-400')]), {});
  assert.equal(res.status, 302, `got ${res.status}`);
  const row = await db.prepare('SELECT * FROM evidence WHERE workspace_id=? ORDER BY id DESC LIMIT 1').get(wsId);
  assert.equal(row.filename, name);
  stored.push(path.join(ROOT, 'uploads', `firm_${firmId}`, `client_${wsId}`, row.stored_path));
});

test('a third-party evidence upload with a 255-character PNG name is saved', async () => {
  const created = await client.post(`/tprm/clients/${wsId}/third-parties`, { name: 'Long Name Supplier', status: 'in_use' });
  const tp = Number((String(created.location).match(/third-parties\/(\d+)/) || [])[1]);
  assert.equal((await client.post(`/tprm/clients/${wsId}/third-parties/${tp}/services`, { description: 'Storage' })).status, 302);
  const started = await client.post(`/tprm/clients/${wsId}/third-parties/${tp}/assessments`, {});
  const a = Number((String(started.location).match(/assessments\/(\d+)/) || [])[1]);
  const name = longName(255);
  const res = await send(`/tprm/clients/${wsId}/third-parties/${tp}/assessments/${a}/evidence`, 'files', name, Buffer.concat([PNG, Buffer.from('tp-255')]));
  assert.equal(res.status, 302, `got ${res.status}: ${res.text.slice(0, 200)}`);
  const row = await db.prepare('SELECT * FROM tp_evidence WHERE workspace_id=? AND assessment_id=?').get(wsId, a);
  assert.equal(row.original_name, name);
  stored.push(path.join(ROOT, 'uploads', `firm_${firmId}`, `client_${wsId}`, row.stored_path));
});

test('the name on disk keeps the extension and stays short for any original name', () => {
  const { diskName } = require('../lib/upload-security');
  for (const original of [longName(255), longName(1000, '.pdf'), 'a.png', '../../etc/passwd', 'résumé final.docx', '', 'x'.repeat(300)]) {
    const name = diskName(original);
    assert.ok(Buffer.byteLength(name) <= 200, `${original.slice(0, 20)} -> ${name.length}`);
    assert.match(name, /^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
    const ext = path.extname(original).replace(/[^\w.]/g, '_');
    if (ext) assert.ok(name.endsWith(ext), `${name} keeps ${ext}`);
  }
});
