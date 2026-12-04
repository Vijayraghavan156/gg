'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const clientPage = require('../lib/tprm/client-page');

test('client page coverage bar and stage bar use distinct colours for every meaning', () => {
  const cov = Object.values(clientPage.COLOURS.coverage).map(c => c.toLowerCase());
  const stg = Object.values(clientPage.COLOURS.stages).map(c => c.toLowerCase());
  assert.equal(new Set(cov).size, cov.length, 'coverage bar colours are unique');
  assert.equal(new Set(stg).size, stg.length, 'stage bar colours are unique');
  const all = [...cov, ...stg];
  assert.equal(new Set(all).size, all.length, 'no colour is reused with a different meaning across the two bars');
  assert.notEqual(clientPage.COLOURS.stages.firm_review.toLowerCase(), clientPage.COLOURS.coverage.assessed.toLowerCase());
  assert.notEqual(clientPage.COLOURS.stages.decided.toLowerCase(), clientPage.COLOURS.coverage.not_assessed.toLowerCase());
});
