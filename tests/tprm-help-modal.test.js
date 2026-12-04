'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bootClient } = require('./helpers');

let env;
let client;
let db;
let firmId;

test.before(async () => {
  env = await bootClient();
  client = env.client;
  db = env.db;
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
});

test.after(async () => {
  if (client) await client.close();
});

test('Help modal explains third-party reviews on TPRM pages and keeps ISO shortcuts on ISO pages', async () => {
  const ws = await db.prepare(`INSERT INTO workspaces (client_name, firm_id, frameworks, engagement_outcome)
    VALUES ('Help Test Client', ?, '["iso27001"]', 'certification_support') RETURNING id`).get(firmId);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(ws.id);

  const tprmPage = await client.get('/tprm');
  assert.equal(tprmPage.status, 200);
  const tprmHelp = tprmPage.text.slice(tprmPage.text.indexOf('id="helpBackdrop"'), tprmPage.text.indexOf('id="toastStack"'));
  assert.match(tprmHelp, /Third-party risk help/);
  assert.match(tprmHelp, /How a review works/);
  assert.match(tprmHelp, /Criticality/);
  assert.match(tprmHelp, /Findings vs conditions/);
  assert.match(tprmHelp, /Who does what/);
  assert.match(tprmHelp, /Brevis/);
  assert.match(tprmHelp, /\/tprm\/settings\/emails/);
  assert.match(tprmHelp, /\/tprm\/profile/);
  assert.doesNotMatch(tprmHelp, /Internal audits/);
  assert.doesNotMatch(tprmHelp, /Go to \(within a client\)/);

  const isoPage = await client.get(`/workspaces/${ws.id}/setup`);
  assert.equal(isoPage.status, 200);
  const isoHelp = isoPage.text.slice(isoPage.text.indexOf('id="helpBackdrop"'), isoPage.text.indexOf('id="toastStack"'));
  assert.match(isoHelp, /Keyboard shortcuts/);
  assert.match(isoHelp, /Internal audits/);
  assert.doesNotMatch(isoHelp, /text-transform:uppercase[^>]*>Go to \(within a client\)/);
});
