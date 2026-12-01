'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bootClient } = require('./helpers');

let env;
let client;
let db;
let wsId;

const state = async ref => db.prepare(`SELECT applicability, status, inclusion_justification, exclusion_justification
  FROM v_control_states WHERE workspace_id = ? AND iso_item_id = ?`).get(wsId, ref);

test.before(async () => {
  env = await bootClient();
  client = env.client;
  db = require('../db').db;
  const firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  wsId = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome)
    VALUES (?,'Birch SoA Client','["iso27001"]','certification_support')`).run(firmId)).lastInsertRowid);
  assert.equal((await client.get(`/workspaces/${wsId}/soa`)).status, 200);
});

test.after(async () => { if (client) await client.close(); });

test('Save all changes saves two edited Statement of Applicability rows in one request', async () => {
  const rows = [
    { iso_item_id: 'annex-a.5.1', applicability: 'included', status: 'Implemented', inclusion_justification: 'Policies treat R-1', exclusion_justification: '' },
    { iso_item_id: 'annex-a.7.5', applicability: 'excluded', status: '', inclusion_justification: '', exclusion_justification: 'No physical premises' },
  ];
  const res = await client.post(`/workspaces/${wsId}/soa/batch`, { rows: JSON.stringify(rows) });
  assert.equal(res.status, 200, `got ${res.status} ${res.location || ''}`);
  assert.deepEqual(JSON.parse(res.text), { ok: true, count: 2 });
  const first = await state('annex-a.5.1');
  assert.equal(first.applicability, 'included');
  assert.equal(first.status, 'Implemented');
  assert.equal(first.inclusion_justification, 'Policies treat R-1');
  const second = await state('annex-a.7.5');
  assert.equal(second.applicability, 'excluded');
  assert.equal(second.exclusion_justification, 'No physical premises');
});

test('the page posts Save all changes to the batch address', async () => {
  const page = await client.get(`/workspaces/${wsId}/soa`);
  assert.match(page.text, /id="soaSaveAll"/);
  assert.match(page.text, /\/soa\/batch`/);
  assert.match(page.text, new RegExp(`action="/workspaces/${wsId}/soa/annex-a\\.5\\.1" class="contents" data-soa-autosave="control"`));
  for (const other of ['metadata', 'bulk', 'custom-controls', 'snapshot', 'auto-justify']) {
    assert.doesNotMatch(page.text, new RegExp(`action="/workspaces/${wsId}/soa/${other}"[^>]*data-soa-autosave`), `typing in the ${other} form does not autosave it`);
  }
});

test('saving a row for a control that does not exist is a not-found, not a server error', async () => {
  const res = await client.post(`/workspaces/${wsId}/soa/not-a-control?ajax=1`, { applicability: 'included' });
  assert.equal(res.status, 404);
});
