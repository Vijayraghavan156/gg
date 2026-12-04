'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer-core');

const script = fs.readFileSync(path.join(__dirname, '..', 'public', 'tprm.js'), 'utf8');
const footer = fs.readFileSync(path.join(__dirname, '..', 'views', 'partials', 'footer.ejs'), 'utf8');
const ORIGIN = 'http://tprm.fixture';
const BASE = '/tprm/clients/1/third-parties/2/assessments/3';
let browser;

function table(ids, { prefix = '', concluded = [] } = {}) {
  const rows = ids.map(id => {
    const done = concluded.includes(id);
    return `<li class="sp-at-row" id="answer-${id}" data-tprm-answer-row="Q-${id}" data-tprm-answer-id="${id}" data-tprm-answer-conclusion="${done ? 'satisfactory' : 'not_reviewed'}">
    <span class="sp-at-tick">${done ? '' : `<input type="checkbox" checked hidden data-tprm-bulk-tick="${id}">`}</span>
    <details class="sp-at-item" data-tprm-answer-pane="${id}"><summary class="sp-at-sum"><span>${prefix}Q-${id}</span><span data-tprm-item-conclusion="${done ? 'satisfactory' : 'not_reviewed'}">${done ? 'Satisfactory' : 'No conclusion yet'}</span></summary>
      <form method="POST" action="${BASE}/questionnaire/answers/${id}/review" data-tprm-conclusion-form data-tprm-json="${BASE}/questionnaire/answers/${id}/conclusion.json">
        <input type="hidden" name="row_version" value="1">
        <label><input type="radio" name="conclusion" value="satisfactory" data-tprm-key="1"> Satisfactory</label>
        <label><input type="radio" name="conclusion" value="partially_satisfactory" data-tprm-key="2"> Partly satisfactory</label>
        <label><input type="radio" name="conclusion" value="unsatisfactory" data-tprm-key="3"> Unsatisfactory</label>
        <textarea name="comment"></textarea><span data-tprm-save-state></span></form>
      <a href="${BASE}?step=review&amp;raise=${id}#answer-${id}" data-tprm-raise-finding>Raise a finding</a>
    </details>
    <div class="sp-at-do">${done ? `<a href="${BASE}?step=review&amp;open=${id}#answer-${id}" data-tprm-row-change>Change</a>`
    : `<form method="POST" action="${BASE}/ai-suggestions/${id}/accept" data-tprm-row-accept="${id}"><button type="submit">Accept Brevis</button></form>`}</div></li>`;
  }).join('');
  const open = ids.filter(id => !concluded.includes(id));
  return `<div data-tprm-answer-table>
    ${open.length ? '' : '<!--'}<form method="POST" action="${BASE}/ai-suggestions/accept-many" data-tprm-bulk-accept-form>
      <input type="hidden" name="_tp_confirm_title" value="Accept Brevis for ${open.length} answers?"><input type="hidden" name="_tp_confirm_action" value="Accept ${open.length}">
      ${open.map(id => `<input type="hidden" name="ids" value="${id}" data-tprm-bulk-id="${id}">`).join('')}
      <label hidden data-tprm-bulk-all><input type="checkbox" checked> <span data-tprm-bulk-count>${open.length} selected</span></label>
      <button type="submit" data-tprm-bulk-accept>Accept Brevis for ${open.length}</button></form>${open.length ? '' : '-->'}
    <ol>${rows}</ol><span hidden data-tprm-keys>Keys</span></div>`;
}

function page(main, { toast = false } = {}) {
  const reader = toast ? `<script>(function(){var p=new URLSearchParams(location.search);if(p.has('toast')){window.appPageToast={message:p.get('toast'),kind:p.get('toastKind')||'success'};p.delete('toast');p.delete('toastKind');history.replaceState({},'',location.pathname+(p.toString()?'?'+p:'')+location.hash);}})();</script>` : '';
  return `<!doctype html><html><head><meta name="csrf-token" content="x"><script src="/tprm.js" defer></script></head>
    <body><div class="app"><main class="main">${main}</main></div>${reader}</body></html>`;
}

async function fixture(routes) {
  const p = await browser.newPage();
  const seen = [];
  const errors = [];
  p.on('pageerror', e => errors.push(e.message));
  await p.setRequestInterception(true);
  p.on('request', r => {
    const u = new URL(r.url());
    if (u.pathname === '/tprm.js') return r.respond({ status: 200, contentType: 'text/javascript', body: script });
    if (r.isNavigationRequest()) seen.push(u.pathname + u.search);
    const body = routes(u);
    return r.respond({ status: 200, contentType: 'text/html', body: body || page('<p>Other page</p>') });
  });
  return { p, seen, errors };
}

const current = p => p.evaluate(() => (document.querySelector('[data-tprm-answer-row].is-current') || {}).getAttribute?.('data-tprm-answer-id') || null);
const isOpen = (p, id) => p.$eval(`[data-tprm-answer-pane="${id}"]`, el => el.open);
const postedIds = p => p.$$eval('[data-tprm-bulk-accept-form] input[name="ids"]', els => els.map(e => e.value));

test.before(async () => {
  const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const executablePath = process.env.CHROME_PATH || (fs.existsSync(macChrome) ? macChrome : null);
  const args = ['--no-sandbox', '--disable-dev-shm-usage'];
  browser = executablePath ? await puppeteer.launch({ executablePath, headless: true, args }) : await require('puppeteer').launch({ headless: 'shell', args });
});
test.after(async () => { await browser?.close(); });

test('the answers table: the row in the address opens in place, and Raise a finding opens the page with the finding form', async () => {
  const { p, seen } = await fixture(u => (u.searchParams.get('raise') ? page(`<form data-raise-form>Finding form for ${u.searchParams.get('raise')}</form>`) : page(table(['5', '6']))));
  try {
    await p.goto(`${ORIGIN}${BASE}?step=review#answer-6`, { waitUntil: 'load' });
    assert.equal(await current(p), '6');
    assert.equal(await isOpen(p, '6'), true, 'the row in the address is open');
    assert.equal(await isOpen(p, '5'), false);
    await Promise.all([p.waitForNavigation(), p.click('[data-tprm-answer-pane="6"] [data-tprm-raise-finding]')]);
    assert.ok(seen.some(x => x.includes('raise=6')), 'the raise page is requested');
    assert.ok(await p.$('[data-raise-form]'), 'the finding form is shown');
  } finally { await p.close(); }
});

test('the answers table: Change opens the row in place, and an answer address opens its row without a new page load', async () => {
  const { p, seen } = await fixture(() => page(table(['5', '6'], { concluded: ['6'] })));
  try {
    await p.goto(`${ORIGIN}${BASE}?step=review`, { waitUntil: 'load' });
    await p.click('[data-tprm-row-change]');
    assert.equal(await isOpen(p, '6'), true);
    assert.equal(await current(p), '6');
    assert.equal(await p.evaluate(() => document.activeElement.getAttribute('value')), 'satisfactory', 'the conclusion is ready to change');
    await p.evaluate(() => { location.hash = '#answer-5'; });
    await p.waitForFunction(() => document.querySelector('[data-tprm-answer-pane="5"]').open);
    assert.equal(seen.length, 1, 'no new page load');
  } finally { await p.close(); }
});

test('the answers table: ticks choose what Accept Brevis for N sends, and the count follows', async () => {
  const { p, errors } = await fixture(() => page(table(['5', '6', '7'], { concluded: ['7'] })));
  try {
    await p.goto(`${ORIGIN}${BASE}?step=review`, { waitUntil: 'load' });
    assert.equal(await p.$$eval('[data-tprm-bulk-tick]', els => els.filter(e => !e.hidden).length), 2, 'ticks show once the script runs');
    assert.deepEqual(await postedIds(p), ['5', '6']);
    await p.click('[data-tprm-bulk-tick="6"]');
    assert.deepEqual(await postedIds(p), ['5']);
    assert.equal(await p.$eval('[data-tprm-bulk-accept]', el => el.textContent), 'Accept Brevis for 1');
    assert.equal(await p.$eval('input[name="_tp_confirm_title"]', el => el.value), 'Accept Brevis for 1 answer?');
    assert.equal(await p.$eval('[data-tprm-bulk-all] input', el => el.indeterminate), true);
    await p.click('[data-tprm-bulk-all] input');
    assert.deepEqual(await postedIds(p), ['5', '6'], 'ticking all takes every row shown');
    await p.click('[data-tprm-bulk-all] input');
    assert.deepEqual(await postedIds(p), []);
    assert.equal(await p.$eval('[data-tprm-bulk-accept]', el => el.disabled), true, 'nothing to accept');
    assert.deepEqual(errors, []);
  } finally { await p.close(); }
});

test('after an in-app page swap the answers table responds again: J and K move, the keys hint shows, and the old page does not take the keys', async () => {
  const { p, errors } = await fixture(() => page(table(['5', '6'])));
  try {
    await p.goto(`${ORIGIN}${BASE}?step=review`, { waitUntil: 'load' });
    await p.keyboard.press('j');
    assert.equal(await current(p), '5');
    await p.evaluate(html => {
      const main = document.querySelector('.main');
      const next = document.createElement('main');
      next.className = 'main';
      next.innerHTML = html;
      main.replaceWith(next);
      history.pushState({}, '', location.pathname + '?step=review#answer-6');
      document.dispatchEvent(new CustomEvent('app:page-swapped'));
    }, table(['5', '6', '7'], { prefix: 'New ' }));
    assert.equal(await current(p), '6', 'the swapped page opens the answer in the address');
    assert.equal(await p.$eval('[data-tprm-keys]', el => el.hidden), false, 'the keyboard hint is shown again');
    await p.keyboard.press('j');
    assert.equal(await current(p), '7');
    await p.keyboard.press('k');
    assert.equal(await current(p), '6');
    assert.equal(await p.$$eval('[data-tprm-answer-row].is-current', els => els.length), 1);
    assert.deepEqual(errors, []);
  } finally { await p.close(); }
});

test('a remembered register filter keeps the confirmation message when it reloads the page', async () => {
  const listPath = '/tprm/clients/1';
  const { p, seen } = await fixture(u => page(`<div data-tp-list><table><tbody><tr data-tp-row><td>Row</td></tr></tbody></table></div><p data-query>${u.search}</p>`, { toast: true }));
  try {
    await p.goto(`${ORIGIN}${listPath}?tier=high`, { waitUntil: 'load' });
    await p.goto(`${ORIGIN}${listPath}?toast=Imported%203%20third%20parties`, { waitUntil: 'networkidle0' });
    const landed = seen[seen.length - 1];
    assert.match(landed, /tier=high/, 'the remembered filter is applied');
    assert.equal(new URLSearchParams(landed.split('?')[1]).get('toast'), 'Imported 3 third parties', 'the message travels with it');
  } finally { await p.close(); }
});

test('the live list filter ignores accents in the words typed and in the rows', async () => {
  const rows = '<tr data-tp-row data-tp-text="soci&eacute;t&eacute; g&eacute;n&eacute;rale"><td>Soci&eacute;t&eacute; G&eacute;n&eacute;rale</td></tr><tr data-tp-row data-tp-text="acme hosting"><td>Acme Hosting</td></tr>';
  const { p } = await fixture(() => page(`<div data-tp-list-controls><input data-tp-list-search value=""></div><p data-tp-list-count data-tp-total="2"></p><div data-tp-list><table><tbody>${rows}</tbody></table></div>`));
  try {
    await p.goto(`${ORIGIN}/tprm/clients/1`, { waitUntil: 'load' });
    await p.type('[data-tp-list-search]', 'SOCIETE');
    const shown = await p.$$eval('[data-tp-row]', els => els.filter(e => !e.hidden).map(e => e.textContent.trim()));
    assert.deepEqual(shown, ['Société Générale']);
  } finally { await p.close(); }
});

test('keys on the answers table: 2 saves Partly satisfactory in place, the row and the step line follow; A accepts Brevis on the row', async () => {
  const p = await browser.newPage();
  const errors = [];
  const posts = [];
  p.on('pageerror', e => errors.push(e.message));
  await p.setRequestInterception(true);
  const done = [];
  const main = () => `<nav data-tprm-steps><a data-tprm-step="review"><span class="sp-step-fact"><span data-tprm-unreviewed-note>${3 - done.length} answers without a conclusion</span></span></a></nav>${table(['5', '6'], { concluded: done })}`;
  let loads = 0;
  p.on('request', r => {
    const u = new URL(r.url());
    if (u.pathname === '/tprm.js') return r.respond({ status: 200, contentType: 'text/javascript', body: script });
    if (r.method() === 'POST') {
      posts.push(u.pathname);
      if (u.pathname.endsWith('/accept')) {
        done.push('6');
        return r.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, message: 'Reviewer conclusion set from Brevis\'s suggestion: Satisfactory' }) });
      }
      if (u.pathname.endsWith('.json')) {
        done.push('5');
        return r.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, message: 'Saved: Partially satisfactory',
          answer: { id: 5, row_version: 2, conclusion: 'partially_satisfactory', conclusion_label: 'Partially satisfactory', reviewed_line: 'A reviewer, 1 Jan 2030' },
          questionnaire: { id: 1, status: 'under_review', row_version: 4 }, blockers: { unreviewed: 2, unclosed: 0, unchecked: 0, unsent: 0 } }) });
      }
      return r.respond({ status: 200, contentType: 'text/html', body: page('<p data-accepted>Accepted</p>') });
    }
    if (r.isNavigationRequest()) loads += 1;
    return r.respond({ status: 200, contentType: 'text/html', body: page(main()) });
  });
  try {
    await p.goto(`${ORIGIN}${BASE}?step=review`, { waitUntil: 'load' });
    await p.keyboard.press('j');
    await p.keyboard.press('2');
    await p.waitForFunction(() => document.querySelector('[data-tprm-unreviewed-note]').textContent.startsWith('2 '), { timeout: 5000 });
    assert.equal(await isOpen(p, '5'), true, 'the row opens to show the saved conclusion');
    assert.equal(await p.$eval('[data-tprm-answer-row="Q-5"] [data-tprm-item-conclusion]', el => el.textContent), 'Conclusion: Partly satisfactory');
    assert.equal(await p.$eval('[data-tprm-answer-row="Q-5"]', el => el.getAttribute('data-tprm-answer-conclusion')), 'partially_satisfactory');
    assert.equal(await p.$('[data-tprm-row-accept="5"]'), null, 'a concluded row has no Accept Brevis');
    assert.deepEqual(await postedIds(p), ['6'], 'nor is it in Accept Brevis for N');
    assert.equal(await p.$eval('[data-tprm-bulk-accept]', el => el.textContent), 'Accept Brevis for 1');
    assert.match(await p.$eval('[data-tprm-answer-row="Q-5"] [data-tprm-save-state]', el => el.textContent), /Partly satisfactory, by A reviewer, 1 Jan 2030\. Saved\./);
    await p.keyboard.press('j');
    await p.keyboard.press('a');
    await p.waitForFunction(() => document.querySelector('[data-tprm-answer-row="Q-6"]').getAttribute('data-tprm-answer-conclusion') === 'satisfactory', { timeout: 5000 });
    assert.ok(posts.includes(`${BASE}/ai-suggestions/6/accept`), 'A sends the row\'s Accept Brevis');
    assert.equal(loads, 1, 'accepted in place, the reviewer stays where they were');
    assert.equal(await current(p), '6');
    assert.equal(await p.$('[data-tprm-bulk-accept-form]'), null, 'nothing left for Accept Brevis for N');
    assert.equal(await p.$eval('[data-tprm-unreviewed-note]', el => el.textContent), '1 answers without a conclusion');
    assert.deepEqual(errors, []);
  } finally { await p.close(); }
});

test('the page navigator tells page scripts about a swap and loads the page fully when it needs other head assets', () => {
  assert.match(footer, /dispatchEvent\(new CustomEvent\('app:page-swapped'/);
  assert.match(footer, /if \(needsHeadAssets\(newDoc\)\) return false;/);
  assert.match(footer, /if \(!ok\) \{ leavingDocument = true; window\.location\.reload\(\); return; \}/, 'the address already shows the new page, so it is reloaded, even with a #fragment');
  assert.match(footer, /window\.appPageToast = \{ message: msg, kind \}/);
  assert.match(script, /document\.addEventListener\('app:page-swapped', initPage\)/);
});

test('the register table scrolls sideways at laptop width instead of being clipped, and so do the third-party tabs', async () => {
  const css = ['app.css', 'tprm.css'].map(f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8')).join('\n');
  const cols = Array.from({ length: 13 }, (_, i) => `<th>Column heading ${i}</th>`).join('');
  const cells = Array.from({ length: 13 }, (_, i) => `<td>Value number ${i} here</td>`).join('');
  const tabs = ['Overview', 'Assessments', 'Issues', 'Conditions', 'Documents', 'Contracts', 'Services', 'People', 'Subprocessors', 'Exit plans', 'Early reassessment', 'History']
    .map(t => `<a class="subtab" href="#">${t} <span>3</span></a>`).join('');
  const html = `<!doctype html><html><head><style>${css}</style></head><body><div class="app"><main class="main"><div class="main-inner">
    <nav class="subtabs tprm-tabs">${tabs}</nav>
    <div class="panel"><div class="table-scroll"><table class="t tprm-register-table"><thead><tr>${cols}</tr></thead><tbody><tr>${cells}</tr></tbody></table></div></div>
    </div></main></div></body></html>`;
  const p = await browser.newPage();
  try {
    await p.setViewport({ width: 1152, height: 800 });
    await p.setContent(html);
    const box = await p.$eval('.table-scroll', el => ({ overflow: getComputedStyle(el).overflowX, scroll: el.scrollWidth, client: el.clientWidth }));
    assert.equal(box.overflow, 'auto');
    assert.ok(box.scroll > box.client, 'the table is wider than its box and can be scrolled to');
    const tabsBox = await p.$eval('.tprm-tabs', el => ({ overflow: getComputedStyle(el).overflowX, right: el.getBoundingClientRect().right }));
    assert.equal(tabsBox.overflow, 'auto');
    assert.ok(tabsBox.right <= 1152, 'the tab strip stays inside the page');
  } finally { await p.close(); }
});

test('the page footer clock names its zone and uses the page zone when the page gives one', async () => {
  const enh = fs.readFileSync(path.join(__dirname, '..', 'public', 'site-enhancements.js'), 'utf8');
  const p = await browser.newPage();
  try {
    await p.setRequestInterception(true);
    p.on('request', r => {
      if (new URL(r.url()).pathname === '/site-enhancements.js') return r.respond({ status: 200, contentType: 'text/javascript', body: enh });
      return r.respond({ status: 200, contentType: 'text/html', body: '<!doctype html><html lang="en" data-time-zone="Asia/Kolkata"><head><script src="/site-enhancements.js" defer></script></head><body><div class="app" id="app"><main class="main"><div class="main-inner"><h1>Page</h1></div></main></div></body></html>' });
    });
    await p.goto(`${ORIGIN}/tprm`, { waitUntil: 'load' });
    await p.waitForSelector('.app-page-meta time');
    const text = await p.$eval('.app-page-meta time', el => el.textContent);
    assert.match(text, /^\d{1,2} [A-Z][a-z]{2} \d{4}, \d{1,2}:\d{2} [ap]m IST$/);
  } finally { await p.close(); }
});

test('a confirmation message is used once: a later in-app swap to a list with a remembered filter does not show it again', async () => {
  const listPath = '/tprm/clients/1';
  const { p, seen } = await fixture(u => page(`<div data-tp-list><table><tbody><tr data-tp-row><td>Row</td></tr></tbody></table></div><p data-query>${u.search}</p>`, { toast: true }));
  try {
    await p.goto(`${ORIGIN}${listPath}?tier=high`, { waitUntil: 'load' });
    await p.goto(`${ORIGIN}/tprm/clients/1/third-parties/9?toast=Saved`, { waitUntil: 'load' });
    await p.evaluate(() => {
      history.pushState({}, '', '/tprm/clients/1');
      const main = document.querySelector('.main');
      const next = document.createElement('main');
      next.className = 'main';
      next.innerHTML = '<div data-tp-list><table><tbody><tr data-tp-row><td>Row</td></tr></tbody></table></div>';
      main.replaceWith(next);
      document.dispatchEvent(new CustomEvent('app:page-swapped'));
    });
    await p.waitForFunction(() => /tier=high/.test(location.search));
    assert.equal(new URLSearchParams(seen[seen.length - 1].split('?')[1]).get('toast'), null, 'the old message is not carried along');
  } finally { await p.close(); }
});
