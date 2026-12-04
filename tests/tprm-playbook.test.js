'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bootClient } = require('./helpers');

let env;
let client;

test.before(async () => {
  env = await bootClient();
  client = env.client;
});

test.after(async () => {
  if (client) await client.close();
});

test('Playbooks index and detail include the third-party risk programme playbook', async () => {
  const index = await client.get('/playbooks');
  assert.equal(index.status, 200);
  assert.match(index.text, /\/playbooks\/third-party-risk/);
  assert.match(index.text, /Third-party risk programme/);

  const detail = await client.get('/playbooks/third-party-risk');
  assert.equal(detail.status, 200);
  assert.match(detail.text, /Scope and confirm criticality/);
  assert.match(detail.text, /Prepare and send the questionnaire/);
  assert.match(detail.text, /Review answers, evidence, and findings/);
  assert.match(detail.text, /Issue the recommendation and record the client decision/);
  assert.match(detail.text, /Track conditions, exits, and reassessments/);
});
