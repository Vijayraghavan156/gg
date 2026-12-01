'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const JSZip = require('jszip');
const { bootClient } = require('./helpers');

const ROOT = path.join(__dirname, '..');
const PDF = '%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n';
const SESSION_HASH = 'f'.repeat(16) + crypto.randomBytes(24).toString('hex');

let env;
let client;
let db;
let firmId;
let wsA;
let wsB;
let fixture;

const idIn = (location, pattern) => Number((String(location).match(pattern) || [])[1]);
const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');

async function tprmClient(name) {
  const id = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome)
    VALUES (?,?,'["iso27001"]','certification_support')`).run(firmId, name)).lastInsertRowid);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(id);
  return id;
}

async function supplier(ws, name) {
  const res = await client.post(`/tprm/clients/${ws}/third-parties`, { name, status: 'in_use' });
  assert.equal(res.status, 302, `supplier created (got ${res.status})`);
  const tp = idIn(res.location, /third-parties\/(\d+)/);
  assert.equal((await client.post(`/tprm/clients/${ws}/third-parties/${tp}/services`, { description: `${name} hosting` })).status, 302);
  const started = await client.post(`/tprm/clients/${ws}/third-parties/${tp}/assessments`, {});
  assert.equal(started.status, 302);
  return { tp, a: idIn(started.location, /assessments\/(\d+)/) };
}

async function uploadEvidence(ws, tp, a, filename, content) {
  const boundary = '----handover' + crypto.randomBytes(8).toString('hex');
  const body = [`--${boundary}`, 'Content-Disposition: form-data; name="_csrf"', '', client.getCsrfToken(),
    `--${boundary}`, `Content-Disposition: form-data; name="files"; filename="${filename}"`, 'Content-Type: application/pdf', '', content,
    `--${boundary}--`, ''].join('\r\n');
  const res = await client.post(`/tprm/clients/${ws}/third-parties/${tp}/assessments/${a}/evidence`, body,
    { headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } });
  assert.equal(res.status, 302, `evidence uploaded (got ${res.status})`);
  return await db.prepare('SELECT * FROM tp_evidence WHERE workspace_id=? AND original_name=?').get(ws, filename);
}

async function handover(ws) {
  const res = await client.get(`/workspaces/${ws}/handover`);
  assert.equal(res.status, 200);
  return await JSZip.loadAsync(res.buffer);
}

test.before(async () => {
  env = await bootClient();
  client = env.client;
  db = require('../db').db;
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  wsA = await tprmClient('Willow Handover');
  wsB = await tprmClient('Unrelated Handover');
  const a = await supplier(wsA, 'Cypress Marker Ltd');
  const evidence = await uploadEvidence(wsA, a.tp, a.a, 'renewed-certificate.pdf', PDF);
  const finding = await db.prepare(`INSERT INTO tp_findings (workspace_id, assessment_id, severity, title, description, source, status)
    VALUES (?, ?, 'high', 'Cypress finding marker', 'No tested backups', 'consultant', 'open') RETURNING id`).get(wsA, a.a);
  await db.prepare(`INSERT INTO tp_vendor_sessions (token_hash, firm_id, email, expires_at, workspace_id)
    VALUES (?, ?, 'someone@cypress.test', now() + interval '1 day', ?)`).run(SESSION_HASH, firmId, wsA);
  const b = await supplier(wsB, 'Elsewhere Marker Ltd');
  await uploadEvidence(wsB, b.tp, b.a, 'elsewhere.pdf', PDF);
  fixture = { ...a, evidence, findingId: Number(finding.id) };
});

test.after(async () => {
  for (const r of await db.prepare('SELECT workspace_id, stored_path FROM tp_evidence').all()) {
    try { fs.unlinkSync(path.join(ROOT, 'uploads', `firm_${firmId}`, `client_${r.workspace_id}`, r.stored_path)); } catch (_) {}
  }
  if (client) await client.close();
});

test('the handover package carries the client\'s third-party risk records and files, and nothing from another client', async () => {
  const zip = await handover(wsA);
  const names = Object.keys(zip.files);
  const json = async name => JSON.parse(await zip.file(name).async('string'));

  const suppliers = await json('third-party-risk/data/tp_third_parties.json');
  assert.deepEqual(suppliers.map(s => s.name), ['Cypress Marker Ltd']);
  assert.equal(Number(suppliers[0].id), fixture.tp);
  assert.equal((await json('third-party-risk/data/tp_services.json')).length, 1);
  assert.deepEqual((await json('third-party-risk/data/tp_assessments.json')).map(r => Number(r.id)), [fixture.a]);
  assert.deepEqual((await json('third-party-risk/data/tp_findings.json')).map(r => Number(r.id)), [fixture.findingId]);
  for (const table of ['tp_answers', 'tp_recommendations', 'tp_client_decisions', 'tp_conditions', 'tp_condition_proofs',
    'tp_condition_proof_files', 'tp_issues', 'tp_party_documents', 'tp_assurance_reports', 'tp_events']) {
    assert.ok(names.includes(`third-party-risk/data/${table}.json`), `${table} is exported`);
  }

  const fileName = `third-party-risk/files/evidence/${fixture.evidence.id}_renewed-certificate.pdf`;
  assert.ok(zip.file(fileName), 'the evidence file is in the package');
  const bytes = await zip.file(fileName).async('nodebuffer');
  assert.equal(sha(bytes), fixture.evidence.sha256, 'with the original contents');

  const manifest = await json('manifest.json');
  assert.equal(manifest.complete, true, JSON.stringify(manifest.failures));
  assert.deepEqual(manifest.failures, []);
  assert.equal(manifest.files.find(f => f.file === fileName).sha256, fixture.evidence.sha256);
  assert.equal(manifest.tables.find(t => t.file === 'third-party-risk/data/tp_third_parties.json').rows, 1);

  const everything = (await Promise.all(names.filter(n => !zip.files[n].dir).map(n => zip.file(n).async('string')))).join('\n');
  assert.doesNotMatch(everything, /Elsewhere Marker Ltd|elsewhere\.pdf/, 'the other client is absent');
  assert.doesNotMatch(everything, new RegExp(SESSION_HASH), 'supplier sign-in sessions are left out');
  assert.doesNotMatch(everything, /"(?:token_hash|token_sealed|code_hash|password_hash|mfa_secret)"/, 'no secret columns');

  const readme = await zip.file('README.txt').async('string');
  assert.match(readme, /Status: COMPLETE/);
  assert.doesNotMatch(readme, /every database row/);
  assert.match(readme, /third-party-risk\/data\/tp_third_parties\.json - Third parties \(suppliers\) \(1 row\)/);
  assert.match(readme, /tp_vendor_sessions - supplier sign-in sessions/);
});

test('every third-party risk table that holds a client\'s rows is either exported or named as left out', async () => {
  const exporter = require('../lib/tprm/handover-export');
  const rows = await db.prepare(`SELECT DISTINCT c.table_name FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
    WHERE c.table_schema = 'public' AND c.column_name = 'workspace_id' AND c.table_name LIKE 'tp\\_%' ORDER BY 1`).all();
  const unaccounted = rows.map(r => r.table_name).filter(t => !exporter.TABLES[t] && !exporter.EXCLUDED[t]);
  assert.deepEqual(unaccounted, []);
});

test('when third-party risk records cannot be exported, the package says it is incomplete', async () => {
  const exporter = require('../lib/tprm/handover-export');
  const ws = await db.prepare('SELECT * FROM workspaces WHERE id=?').get(wsA);
  const result = await exporter.collect(db, { user: { id: 0, user_type: 'firm', firm_id: firmId, firm_role: 'consultant' }, ws, perms: new Set(),
    resolveUploadPath: async () => null });
  assert.equal(result.present, true);
  assert.equal(result.included, false);
  assert.deepEqual(result.entries, []);
  assert.match(exporter.readme(result).join('\n'), /NOT INCLUDED/);

  const missing = await db.prepare('SELECT stored_path FROM tp_evidence WHERE id=?').get(fixture.evidence.id);
  const target = path.join(ROOT, 'uploads', `firm_${firmId}`, `client_${wsA}`, missing.stored_path);
  const kept = fs.readFileSync(target);
  fs.unlinkSync(target);
  try {
    const zip = await handover(wsA);
    const manifest = JSON.parse(await zip.file('manifest.json').async('string'));
    assert.equal(manifest.complete, false);
    assert.ok(manifest.failures.some(f => /renewed-certificate\.pdf is missing/.test(f)), JSON.stringify(manifest.failures));
    assert.match(await zip.file('README.txt').async('string'), /Status: INCOMPLETE/);
  } finally {
    fs.writeFileSync(target, kept);
  }
});
