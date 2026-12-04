'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bootClient } = require('./helpers');
const GLOSSARY = require('../data/glossary');

let env;
let client;

test.before(async () => {
  env = await bootClient();
  client = env.client;
});

test.after(async () => {
  if (client) await client.close();
});

test('glossary includes TPRM terms and search ranks direct term matches first', async () => {
  const expected = [
    ['criticality', 'criticality'],
    ['condition', 'condition'],
    ['finding', 'tprm-finding'],
    ['recommendation', 'recommendation'],
    ['risk that remains', 'risk-that-remains'],
    ['scoping', 'scoping'],
    ['marking rules', 'marking-rules'],
    ['Brevis', 'brevis'],
    ['fourth party', 'fourth-party'],
  ];
  for (const [query, slug] of expected) {
    const matches = GLOSSARY.searchEntries(query, 'all', 'all');
    assert.ok(matches.some(m => m.slug === slug), `query "${query}" finds slug "${slug}"`);
    const page = await client.get(`/glossary?q=${encodeURIComponent(query)}`);
    assert.equal(page.status, 200);
    assert.match(page.text, new RegExp(`/glossary/${slug}`));
  }
  assert.equal(GLOSSARY.searchEntries('criticality', 'all', 'all')[0].slug, 'criticality');
  const critPage = await client.get('/glossary?q=criticality');
  assert.equal(critPage.status, 200);
  const idxCrit = critPage.text.indexOf('/glossary/criticality');
  const idxAsset = critPage.text.indexOf('/glossary/asset-inventory');
  assert.ok(idxCrit > 0, 'Criticality appears in search results');
  if (idxAsset > 0) assert.ok(idxCrit < idxAsset, 'exact match Criticality renders before Asset Inventory');
  const idx = GLOSSARY.indexBySlug();
  assert.equal(idx['risk-that-remains'].term, 'Risk that remains');
  assert.equal(idx['marking-rules'].term, 'Marking rules');
  assert.equal(idx['fourth-party'].term, 'Fourth party');
  assert.equal(idx['tprm-finding'].term, 'Finding (third-party risk)');
  const detail = await client.get('/glossary/brevis');
  assert.equal(detail.status, 200);
  assert.match(detail.text, /Brevis/);
});
