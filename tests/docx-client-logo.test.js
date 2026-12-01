'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const JSZip = require('jszip');
const { bootClient } = require('./helpers');

let env;
let client;
let db;
let firmId;
let userId;

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}

function png(width, height, rgb) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: width }, () => Buffer.from(rgb)))]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const SVG_BROKEN = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40"');

async function workspace(name) {
  return Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome)
    VALUES (?,?,'["iso27001"]','certification_support')`).run(firmId, name)).lastInsertRowid);
}

async function setLogo(ws, bytes, mime, name) {
  await db.prepare(`INSERT INTO client_logos (workspace_id, logo, logo_mime, logo_sha256, logo_size, logo_name, updated_by)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id) DO UPDATE SET logo = EXCLUDED.logo, logo_mime = EXCLUDED.logo_mime,
    logo_sha256 = EXCLUDED.logo_sha256, logo_size = EXCLUDED.logo_size, logo_name = EXCLUDED.logo_name`)
    .run(ws, bytes, mime, crypto.createHash('sha256').update(bytes).digest('hex'), bytes.length, name, userId);
}

async function docx(url) {
  const res = await client.get(url);
  assert.equal(res.status, 200, `${url} downloads (got ${res.status} ${res.location || ''})`);
  const zip = await JSZip.loadAsync(res.buffer);
  const media = Object.keys(zip.files).filter(n => n.startsWith('word/media/') && !zip.files[n].dir);
  const document = await zip.file('word/document.xml').async('string');
  const rels = await zip.file('word/_rels/document.xml.rels').async('string');
  const types = await zip.file('[Content_Types].xml').async('string');
  return { zip, media, document, rels, types };
}

const rtp = ws => `/workspaces/${ws}/export/rtp.docx`;

test.before(async () => {
  env = await bootClient();
  client = env.client;
  db = require('../db').db;
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  userId = (await db.prepare('SELECT id FROM users WHERE email=?').get(env.login.email)).id;
});

test.after(async () => { if (client) await client.close(); });

test('an uploaded PNG client logo appears on the Risk Treatment Plan cover, sized to its shape', async () => {
  const ws = await workspace('Willow Logo Client');
  const blue = png(200, 100, [0x1d, 0x4e, 0xd8]);
  await setLogo(ws, blue, 'image/png', 'willow.png');
  const out = await docx(rtp(ws));
  assert.equal(out.media.length, 1, 'one image in the package');
  assert.deepEqual(await out.zip.file(out.media[0]).async('nodebuffer'), blue, 'the uploaded bytes');
  assert.match(out.rels, new RegExp(`relationships/image" Target="${out.media[0].replace('word/', '')}"`));
  assert.match(out.document, /<w:drawing><wp:inline[^>]*><wp:extent cx="1625600" cy="812800"\/>/, '128pt by 64pt keeps the 2:1 shape within the cover');
  assert.match(out.document, /<a:blip r:embed="rIdCoverLogo"\/>/);
  assert.doesNotMatch(out.document, /CSDOCXCOVERLOGOPLACEHOLDER/);
  assert.match(out.types, /Extension="png"/);

  const other = await workspace('Birch Logo Client');
  const red = png(50, 50, [0xd8, 0x1d, 0x1d]);
  await setLogo(other, red, 'image/png', 'birch.png');
  const second = await docx(rtp(other));
  assert.deepEqual(await second.zip.file(second.media[0]).async('nodebuffer'), red, 'a second client gets its own logo');
});

test('an SVG client logo is converted to a PNG on the Word cover', async () => {
  const ws = await workspace('Svg Logo Client');
  const wide = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#1d4ed8"/></svg>');
  await setLogo(ws, wide, 'image/svg+xml', 'logo.svg');
  const out = await docx(rtp(ws));
  assert.equal(out.media.length, 1);
  assert.match(out.media[0], /\.png$/);
  const bytes = await out.zip.file(out.media[0]).async('nodebuffer');
  assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [1200, 600], 'rendered at most 1200 by 600 pixels');
  assert.match(out.document, /<wp:extent cx="1625600" cy="812800"\/>/, 'keeps the 2:1 shape on the cover');
  assert.doesNotMatch(out.document, /CSDOCXCOVERLOGOPLACEHOLDER/);
});

test('a malformed SVG logo falls back to the client initials', async () => {
  const ws = await workspace('Broken Svg Client');
  await setLogo(ws, SVG_BROKEN, 'image/svg+xml', 'broken.svg');
  const out = await docx(rtp(ws));
  assert.equal(out.media.length, 0);
  assert.doesNotMatch(out.document, /CSDOCXCOVERLOGOPLACEHOLDER|<w:drawing/);
  assert.match(out.document, /<w:t>BS<\/w:t>/, 'the initials are on the cover');
});

test('an SVG logo that points at a file on the server is not rendered, so the file is never read into the Word file', async () => {
  const secret = path.join(os.tmpdir(), `docx-logo-secret-${crypto.randomBytes(4).toString('hex')}.png`);
  const marker = png(3, 3, [0x12, 0x34, 0x56]);
  fs.writeFileSync(secret, marker);
  try {
    const ws = await workspace('Local File Client');
    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><image href="${secret}" width="40" height="40"/></svg>`);
    assert.equal(require('../lib/client-logo').contentOk('image/svg+xml', svg), true, 'the upload filter lets a local path through');
    await setLogo(ws, svg, 'image/svg+xml', 'local.svg');
    const out = await docx(rtp(ws));
    assert.equal(out.media.length, 0, 'so the converter refuses it');
    assert.match(out.document, /<w:t>LF<\/w:t>/);
  } finally {
    fs.unlinkSync(secret);
  }
  const { selfContained } = require('../lib/docx-logo');
  assert.equal(selfContained('<svg><image xlink:href="&#47;etc/logo.png"/></svg>'), false, 'encoded paths are refused');
  assert.equal(selfContained('<svg><rect style="fill:url(file.svg#a)"/></svg>'), false);
  assert.equal(selfContained('<svg><text>Acme</text></svg>'), false, 'text cannot be drawn without fonts');
  assert.equal(selfContained('<svg><use href="#a"/><rect fill="url(#g)"/></svg>'), true);
  assert.equal(require('../lib/client-logo').contentOk('image/svg+xml',
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.com/x.png"/></svg>')), false, 'web addresses are blocked at upload');
});

test('the Recommendations Memo carries the uploaded client logo too', async (t) => {
  const quality = require('../lib/assessment-pass-quality');
  const real = quality.qualityForPass;
  quality.qualityForPass = async () => ({ ready: true, defects: [] });
  t.after(() => { quality.qualityForPass = real; });
  const ws = await workspace('Memo Logo Client');
  const green = png(64, 64, [0x15, 0x80, 0x3d]);
  await setLogo(ws, green, 'image/png', 'memo.png');
  const out = await docx(`/workspaces/${ws}/export/recommendations.docx`);
  assert.equal(out.media.length, 1);
  assert.deepEqual(await out.zip.file(out.media[0]).async('nodebuffer'), green);
  assert.match(out.document, /<wp:extent cx="812800" cy="812800"\/>/, 'a square logo fills the 64pt box');
});
