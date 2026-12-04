'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { bootClient } = require('./helpers');

const ROOT = path.join(__dirname, '..');

test('Answers tab search form targets the #questionnaire-answers anchor so searches land at the results', () => {
  const tpl = fs.readFileSync(path.join(ROOT, 'views', 'tprm_supplier_answer_table.ejs'), 'utf8');
  assert.match(tpl, /id="questionnaire-answers"/);
  assert.match(tpl, /<form method="GET" action="<%= locals\.filterAction %>#questionnaire-answers"[^>]*data-tprm-answer-filters>/);
});
