(function () {
  'use strict';

  var dialog = null;
  var pending = null;

  function field(form, name) {
    var el = form.querySelector('input[type="hidden"][name="' + name + '"]');
    return el ? el.value : '';
  }

  function buildDialog() {
    var d = document.createElement('dialog');
    d.className = 'tp-dialog';
    d.setAttribute('aria-labelledby', 'tpDialogTitle');
    d.setAttribute('aria-describedby', 'tpDialogBody');
    d.innerHTML = '<form method="dialog" class="tp-dialog-form">'
      + '<h2 class="tp-dialog-title" id="tpDialogTitle"></h2>'
      + '<p class="tp-dialog-body" id="tpDialogBody"></p>'
      + '<div class="tp-dialog-actions">'
      + '<button class="tp-btn" value="cancel" type="submit" data-tp-dialog-cancel>Cancel</button>'
      + '<button class="tp-btn tp-btn--primary" value="confirm" type="submit" data-tp-dialog-confirm></button>'
      + '</div></form>';
    document.body.appendChild(d);
    d.addEventListener('close', function () {
      var p = pending;
      pending = null;
      if (!p || d.returnValue !== 'confirm') { if (p && p.focus) p.focus.focus(); return; }
      var flag = document.createElement('input');
      flag.type = 'hidden'; flag.name = '_tp_confirmed'; flag.value = '1';
      p.form.appendChild(flag);
      p.form.dataset.tpConfirmed = '1';
      if (p.submitter && typeof p.form.requestSubmit === 'function') p.form.requestSubmit(p.submitter);
      else if (typeof p.form.requestSubmit === 'function') p.form.requestSubmit();
      else p.form.submit();
    });
    return d;
  }

  document.addEventListener('submit', function (event) {
    var form = event.target;
    if (!form || !form.querySelector || form.dataset.tpConfirmed === '1') return;
    var title = field(form, '_tp_confirm_title');
    if (!title || typeof HTMLDialogElement === 'undefined') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!dialog) dialog = buildDialog();
    dialog.querySelector('.tp-dialog-title').textContent = title;
    var body = field(form, '_tp_confirm_body');
    var bodyEl = dialog.querySelector('.tp-dialog-body');
    bodyEl.textContent = body;
    bodyEl.hidden = !body;
    var yes = dialog.querySelector('[data-tp-dialog-confirm]');
    yes.textContent = field(form, '_tp_confirm_action') || 'Confirm';
    yes.className = 'tp-btn ' + (field(form, '_tp_confirm_tone') === 'problem' ? 'tp-btn--problem' : 'tp-btn--primary');
    pending = { form: form, submitter: event.submitter || null, focus: event.submitter || document.activeElement };
    dialog.returnValue = '';
    dialog.showModal();
    dialog.querySelector('[data-tp-dialog-cancel]').focus();
  }, true);

  var LIST_KEY = 'tprm-list:';
  function cleanSearch(search) {
    var p = new URLSearchParams(search);
    p.delete('toast'); p.delete('toastKind');
    return p;
  }
  function keyFor(pathname, params) { return LIST_KEY + pathname + '|' + (params.get('view') || ''); }
  function remember(pathname, params) {
    var meaningful = Array.from(params.keys()).some(function (k) { return k !== 'view'; });
    try {
      if (meaningful) localStorage.setItem(keyFor(pathname, params), '?' + params.toString());
      else localStorage.removeItem(keyFor(pathname, params));
    } catch (_) {}
  }
  function recalled(pathname, params) {
    try { return localStorage.getItem(keyFor(pathname, params)) || ''; } catch (_) { return ''; }
  }
  function withPageToast(query) {
    var shown = window.appPageToast;
    var p = new URLSearchParams(query);
    var own = new URLSearchParams(location.search);
    if (!own.get('toast') && shown && shown.flash) {
      try { sessionStorage.setItem('appFlashToast', JSON.stringify({ message: shown.message, kind: shown.kind })); } catch (_) {}
      shown = null;
    }
    var message = own.get('toast') || (shown && shown.message) || '';
    var kind = own.get('toastKind') || (shown && shown.kind) || '';
    if (message) p.set('toast', message);
    if (message && kind && kind !== 'success') p.set('toastKind', kind);
    var text = p.toString();
    return text ? '?' + text : '';
  }
  function restore() {
    if (!document.querySelector('[data-tp-list]')) return false;
    var params = cleanSearch(location.search);
    if (Array.from(params.keys()).some(function (k) { return k !== 'view'; })) return false;
    var saved = recalled(location.pathname, params);
    if (!saved || saved.charAt(0) !== '?') return false;
    location.replace(location.pathname + withPageToast(saved.slice(1)) + location.hash);
    return true;
  }
  document.addEventListener('click', function (event) {
    var clear = event.target.closest ? event.target.closest('[data-tprm-clear-filters], [data-tp-list-clear]') : null;
    if (!clear) return;
    var u = new URL(clear.href, location.href);
    try { localStorage.removeItem(keyFor(u.pathname, cleanSearch(u.search))); } catch (_) {}
  });

  function setQuery(pairs) {
    var url = new URL(location.href);
    Object.keys(pairs).forEach(function (k) { if (pairs[k]) url.searchParams.set(k, pairs[k]); else url.searchParams.delete(k); });
    history.replaceState(null, '', url.pathname + url.search + url.hash);
    remember(url.pathname, cleanSearch(url.search));
  }

  function initList(list) {
    if (list.dataset.tpListOn === '1') return;
    list.dataset.tpListOn = '1';
    var rows = Array.prototype.slice.call(list.querySelectorAll('[data-tp-row]'));
    var body = rows.length ? rows[0].parentNode : null;
    var controls = document.querySelector('[data-tp-list-controls]');
    var count = document.querySelector('[data-tp-list-count]');
    var total = count ? Number(count.getAttribute('data-tp-total')) || rows.length : rows.length;
    var search = controls ? controls.querySelector('[data-tp-list-search]') : null;
    var fold = function (v) { var t = String(v || ''); return (t.normalize ? t.normalize('NFD') : t).replace(/[\u0300-\u036f]/g, '').toLowerCase(); };
    var serverQ = search ? fold(search.value.trim()) : '';
    var timer = null;
    remember(location.pathname, cleanSearch(location.search));
    function applySearch() {
      var q = fold(search.value.trim());
      if (serverQ && q.indexOf(serverQ) === -1) {
        clearTimeout(timer);
        timer = setTimeout(function () {
          var url = new URL(location.href);
          if (q) url.searchParams.set('q', search.value.trim()); else url.searchParams.delete('q');
          remember(url.pathname, cleanSearch(url.search));
          location.assign(url.pathname + url.search);
        }, 400);
        return;
      }
      var shown = 0;
      rows.forEach(function (row) {
        var hit = !q || fold(row.getAttribute('data-tp-text') || row.textContent).indexOf(q) !== -1;
        row.hidden = !hit;
        if (hit) shown += 1;
      });
      if (count) {
        var all = document.querySelectorAll('[data-tp-list] [data-tp-row]');
        var visible = Array.prototype.filter.call(all, function (r) { return !r.hidden; }).length;
        count.textContent = 'Showing ' + (document.querySelectorAll('[data-tp-list]').length > 1 ? visible : shown) + ' of ' + total;
      }
      setQuery({ q: search.value.trim() });
    }
    if (search) search.addEventListener('input', applySearch);
    if (controls) {
      Array.prototype.forEach.call(controls.querySelectorAll('select'), function (sel) {
        sel.addEventListener('change', function () {
          var url = new URL(location.href);
          if (sel.value) url.searchParams.set(sel.name, sel.value); else url.searchParams.delete(sel.name);
          url.searchParams.delete('toast'); url.searchParams.delete('toastKind');
          remember(url.pathname, cleanSearch(url.search));
          if (window.AppPageLoader) window.AppPageLoader.show();
          location.assign(url.pathname + url.search);
        });
      });
    }
    Array.prototype.forEach.call(list.querySelectorAll('th[data-tp-sort]'), function (th) {
      var link = th.querySelector('a');
      if (!link || !body) return;
      link.addEventListener('click', function (event) {
        event.preventDefault();
        var key = th.getAttribute('data-tp-sort');
        var dir = th.getAttribute('aria-sort') === 'ascending' ? 'descending' : 'ascending';
        Array.prototype.forEach.call(list.querySelectorAll('th[data-tp-sort]'), function (other) { other.removeAttribute('aria-sort'); });
        th.setAttribute('aria-sort', dir);
        var attr = 'data-tp-sort-' + key;
        rows.sort(function (a, b) {
          var x = a.getAttribute(attr) || '', y = b.getAttribute(attr) || '';
          var nx = Number(x), ny = Number(y);
          var c = (x !== '' && y !== '' && !isNaN(nx) && !isNaN(ny)) ? nx - ny : x.localeCompare(y, 'en', { sensitivity: 'base' });
          return dir === 'ascending' ? c : -c;
        });
        rows.forEach(function (row) { body.appendChild(row); });
        setQuery({ sort: key, dir: dir === 'ascending' ? 'asc' : 'desc' });
      });
    });
  }

  function sizeText(n) {
    if (n < 1024) return n + ' bytes';
    if (n < 1048576) return Math.round(n / 1024) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }
  function initFile(box) {
    var input = box.querySelector('input[type="file"]');
    if (!input || box.classList.contains('tp-file--on')) return;
    box.classList.add('tp-file--on');
    var note = document.createElement('p');
    note.className = 'tp-file-note';
    note.setAttribute('aria-live', 'polite');
    note.textContent = input.multiple ? 'Drop files here, or choose them.' : 'Drop a file here, or choose one.';
    box.appendChild(note);
    function describe() {
      var files = Array.prototype.slice.call(input.files || []);
      note.textContent = files.length ? files.map(function (f) { return f.name + ', ' + sizeText(f.size); }).join('; ')
        : (input.multiple ? 'Drop files here, or choose them.' : 'Drop a file here, or choose one.');
    }
    input.addEventListener('change', describe);
    ['dragenter', 'dragover'].forEach(function (t) {
      box.addEventListener(t, function (e) { e.preventDefault(); box.classList.add('is-over'); });
    });
    ['dragleave', 'drop'].forEach(function (t) {
      box.addEventListener(t, function (e) { e.preventDefault(); box.classList.remove('is-over'); });
    });
    box.addEventListener('drop', function (e) {
      if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
      try { input.files = e.dataTransfer.files; } catch (_) { return; }
      describe();
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    var form = input.form;
    if (!form || form.dataset.tpUpload === 'on' || typeof FormData === 'undefined') return;
    form.dataset.tpUpload = 'on';
    form.addEventListener('submit', function (event) {
      if (event.defaultPrevented || !Array.prototype.some.call(form.querySelectorAll('input[type="file"]'), function (i) { return i.files && i.files.length; })) return;
      event.preventDefault();
      var data = new FormData(form);
      if (event.submitter && event.submitter.name) data.append(event.submitter.name, event.submitter.value);
      var xhr = new XMLHttpRequest();
      xhr.open((form.getAttribute('method') || 'POST').toUpperCase(), form.action);
      xhr.timeout = 150000;
      xhr.upload.addEventListener('progress', function (e) {
        if (e.lengthComputable && e.loaded < e.total) note.textContent = 'Uploading, ' + Math.round((e.loaded / e.total) * 100) + '%';
      });
      xhr.upload.addEventListener('load', function () {
        note.textContent = 'Uploaded. Checking the file, this can take a moment.';
      });
      xhr.addEventListener('timeout', function () {
        note.textContent = 'The server did not answer in time. Reload the page to see whether the file was saved, then try again if it was not.';
      });
      xhr.addEventListener('load', function () {
        var posted = new URL(form.action, location.href).href.split('#')[0];
        if (xhr.status < 400 && xhr.responseURL && xhr.responseURL.split('#')[0] !== posted) { location.assign(xhr.responseURL); return; }
        document.open(); document.write(xhr.responseText); document.close();
      });
      xhr.addEventListener('error', function () { note.textContent = 'The upload did not reach the server. Nothing was saved: check the connection and try again.'; });
      note.textContent = 'Uploading, 0%';
      xhr.send(data);
    });
  }

  document.addEventListener('click', function (event) {
    var link = event.target.closest ? event.target.closest('[data-tp-preview]') : null;
    if (!link || event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    var holder = link.parentNode.querySelector(':scope > .tp-preview');
    if (holder) { holder.remove(); link.setAttribute('aria-expanded', 'false'); return; }
    var src = link.getAttribute('data-tp-preview');
    holder = document.createElement('div');
    holder.className = 'tp-preview';
    var isImage = /\.(png|jpe?g|gif|webp)$/i.test(link.textContent.trim()) || link.getAttribute('data-tp-preview-kind') === 'image';
    var el = document.createElement(isImage ? 'img' : 'iframe');
    el.src = src;
    if (isImage) el.alt = link.textContent.trim(); else el.title = link.textContent.trim();
    holder.appendChild(el);
    link.insertAdjacentElement('afterend', holder);
    link.setAttribute('aria-expanded', 'true');
  }, true);
  var at = null;
  var AT_WORDS = { satisfactory: 'Satisfactory', partially_satisfactory: 'Partly satisfactory', unsatisfactory: 'Unsatisfactory', not_reviewed: 'No conclusion yet' };
  var AT_COLOURS = { satisfactory: '#2e9d4e', partially_satisfactory: '#f2b200', unsatisfactory: '#c62828', not_reviewed: '#c9ced3' };
  function liveTable() { return at && document.contains(at.root) ? at : null; }
  function initAnswerTable(root) {
    if (!root || root.dataset.tpTableOn === '1') return;
    root.dataset.tpTableOn = '1';
    var keys = root.querySelector('[data-tprm-keys]');
    if (keys) keys.hidden = false;
    var token = (document.querySelector('meta[name="csrf-token"]') || {}).content || '';
    var current = null;
    function rows() { return Array.prototype.slice.call(root.querySelectorAll('[data-tprm-answer-row]')); }
    function rowById(id) { return root.querySelector('[data-tprm-answer-row][data-tprm-answer-id="' + id + '"]'); }
    function mark(row) {
      current = row ? row.getAttribute('data-tprm-answer-id') : null;
      rows().forEach(function (r) { r.classList.toggle('is-current', r === row); });
    }
    function select(row, opts) {
      if (!row) return;
      mark(row);
      var sum = row.querySelector('summary');
      if (sum && !(opts && opts.noFocus)) sum.focus({ preventScroll: true });
      row.scrollIntoView({ block: 'nearest' });
      if (history.replaceState) history.replaceState(null, '', '#answer-' + current);
    }
    function openRow(id) {
      var row = rowById(id);
      if (!row) return null;
      var d = row.querySelector('details');
      if (d) d.open = true;
      mark(row);
      return row;
    }
    function move(step) {
      var list = rows();
      var i = list.indexOf(current ? rowById(current) : null);
      var next = list[i < 0 ? 0 : Math.min(list.length - 1, Math.max(0, i + step))];
      if (next) select(next);
    }
    var fromHash = /^#answer-(\d+)$/.exec(location.hash);
    if (fromHash) openRow(fromHash[1]);
    root.addEventListener('focusin', function (event) {
      var row = event.target.closest ? event.target.closest('[data-tprm-answer-row]') : null;
      if (row && row.getAttribute('data-tprm-answer-id') !== current) mark(row);
    });
    root.addEventListener('click', function (event) {
      var link = event.target.closest ? event.target.closest('[data-tprm-row-change]') : null;
      if (!link || event.metaKey || event.ctrlKey || event.shiftKey) return;
      event.preventDefault();
      var row = openRow(link.closest('[data-tprm-answer-row]').getAttribute('data-tprm-answer-id'));
      if (history.replaceState) history.replaceState(null, '', '#answer-' + current);
      var radio = row && (row.querySelector('input[name="conclusion"]:checked') || row.querySelector('input[name="conclusion"]'));
      if (radio) radio.focus();
    });

    function ticks() { return Array.prototype.slice.call(root.querySelectorAll('[data-tprm-bulk-tick]')); }
    function reveal() {
      var bulk = root.querySelector('[data-tprm-bulk-accept-form]');
      ticks().forEach(function (t) { t.hidden = !bulk; });
      var all = bulk && bulk.querySelector('[data-tprm-bulk-all]');
      if (all) all.hidden = false;
      syncBulk();
    }
    function setField(form, name, value) { var f = form.querySelector('input[name="' + name + '"]'); if (f) f.value = value; }
    function syncBulk() {
      var bulk = root.querySelector('[data-tprm-bulk-accept-form]');
      if (!bulk) return;
      var list = ticks();
      var chosen = list.filter(function (t) { return t.checked; }).map(function (t) { return t.getAttribute('data-tprm-bulk-tick'); });
      Array.prototype.forEach.call(bulk.querySelectorAll('input[name="ids"]'), function (i) { i.remove(); });
      chosen.forEach(function (id) {
        var i = document.createElement('input');
        i.type = 'hidden'; i.name = 'ids'; i.value = id; i.setAttribute('data-tprm-bulk-id', id);
        bulk.appendChild(i);
      });
      var n = chosen.length;
      var btn = bulk.querySelector('[data-tprm-bulk-accept]');
      if (btn) { btn.textContent = 'Accept Brevis for ' + n; btn.disabled = !n; }
      var count = bulk.querySelector('[data-tprm-bulk-count]');
      if (count) count.textContent = n + ' selected';
      setField(bulk, '_tp_confirm_title', 'Accept Brevis for ' + n + ' answer' + (n === 1 ? '' : 's') + '?');
      setField(bulk, '_tp_confirm_action', 'Accept ' + n);
      var box = bulk.querySelector('[data-tprm-bulk-all] input');
      if (box) { box.checked = n > 0 && n === list.length; box.indeterminate = n > 0 && n < list.length; }
    }
    root.addEventListener('change', function (event) {
      var t = event.target;
      if (t.matches && t.matches('[data-tprm-bulk-tick]')) { syncBulk(); return; }
      if (t.closest && t.closest('[data-tprm-bulk-all]')) { ticks().forEach(function (x) { x.checked = t.checked; }); syncBulk(); }
    });
    reveal();

    var queues = {};
    function say(form, text, problem) {
      var el = form.querySelector('[data-tprm-save-state]');
      if (!el) return;
      el.textContent = text;
      el.classList.toggle('fh-late', !!problem);
    }
    function concluded(row, key) {
      row.setAttribute('data-tprm-answer-conclusion', key);
      var cell = row.querySelector('[data-tprm-item-conclusion]');
      if (cell) {
        cell.setAttribute('data-tprm-item-conclusion', key);
        cell.innerHTML = '<span class="sp-at-label">Conclusion: </span><i class="fh-sq" aria-hidden="true"></i>';
        cell.querySelector('i').style.background = AT_COLOURS[key];
        cell.appendChild(document.createTextNode(AT_WORDS[key]));
      }
      if (key !== 'not_reviewed') {
        var tick = row.querySelector('[data-tprm-bulk-tick]');
        if (tick) { tick.remove(); syncBulk(); }
        var accept = row.querySelector('[data-tprm-row-accept]');
        if (accept) accept.remove();
      }
    }
    function updateClose(data) {
      var b = data.blockers || {};
      var note = document.querySelector('[data-tprm-unreviewed-note]');
      if (note) { var n = Number(b.unreviewed) || 0; note.textContent = n + ' answer' + (n === 1 ? '' : 's') + ' without a conclusion'; }
      var close = root.querySelector('[data-tprm-close-review-form]');
      if (!close || !data.questionnaire) return;
      setField(close, 'row_version', data.questionnaire.row_version);
      var btn = close.querySelector('[data-tprm-close-review]');
      if (btn) btn.disabled = !!(b.unreviewed || b.unclosed || b.unchecked || b.unsent);
    }
    function save(form) {
      var row = form.closest('[data-tprm-answer-row]');
      var id = row.getAttribute('data-tprm-answer-id');
      var run = function () {
        var chosen = form.querySelector('input[name="conclusion"]:checked');
        if (!chosen) { say(form, 'Choose a conclusion to save the comment.'); return Promise.resolve(); }
        say(form, 'Saving');
        return fetch(form.getAttribute('data-tprm-json'), {
          method: 'POST', credentials: 'same-origin', redirect: 'manual',
          headers: { 'content-type': 'application/json', accept: 'application/json', 'x-csrf-token': token },
          body: JSON.stringify({ conclusion: chosen.value, comment: (form.querySelector('textarea[name="comment"]') || {}).value || '', row_version: form.querySelector('input[name="row_version"]').value }),
        }).then(function (res) {
          var type = res.headers.get('content-type') || '';
          if (res.type === 'opaqueredirect' || type.indexOf('application/json') === -1) { say(form, 'Not saved: the session may have ended. Reload the page and make the change again.', true); return null; }
          return res.json().then(function (data) {
            if (!data.ok) { say(form, 'Not saved: ' + data.error, true); return; }
            form.querySelector('input[name="row_version"]').value = data.answer.row_version;
            say(form, data.answer.reviewed_line ? AT_WORDS[data.answer.conclusion] + ', by ' + data.answer.reviewed_line + '. Saved.' : data.message);
            concluded(row, data.answer.conclusion);
            updateClose(data);
          });
        }, function () { say(form, 'Not saved: the server could not be reached. Check the connection and try again.', true); });
      };
      queues[id] = (queues[id] || Promise.resolve()).then(run, run);
      return queues[id];
    }
    function saveComment(form) {
      var comment = form.querySelector('textarea[name="comment"]');
      if (comment && comment.value !== comment.getAttribute('data-saved')) { comment.setAttribute('data-saved', comment.value); save(form); }
    }
    function bindForms(scope) {
      Array.prototype.forEach.call(scope.querySelectorAll('[data-tprm-conclusion-form][data-tprm-json]'), function (form) {
        if (form.dataset.tpBound === '1') return;
        form.dataset.tpBound = '1';
        var comment = form.querySelector('textarea[name="comment"]');
        if (comment) { comment.setAttribute('data-saved', comment.value); comment.addEventListener('blur', function () { saveComment(form); }); }
        form.addEventListener('change', function (event) {
          if (event.target.name !== 'conclusion') return;
          if (comment) comment.setAttribute('data-saved', comment.value);
          save(form);
        });
        form.addEventListener('submit', function (event) { event.preventDefault(); if (comment) comment.setAttribute('data-saved', comment.value); save(form); });
      });
    }
    function refreshRow(id) {
      var url = new URL(location.href);
      url.hash = '';
      url.searchParams.set('open', id);
      return fetch(url.toString(), { credentials: 'same-origin', headers: { accept: 'text/html' } })
        .then(function (r) { if (!r.ok) throw new Error(String(r.status)); return r.text(); })
        .then(function (html) {
          var doc = new DOMParser().parseFromString(html, 'text/html');
          var sel = '[data-tprm-answer-row][data-tprm-answer-id="' + id + '"]';
          var row = root.querySelector(sel);
          var fresh = doc.querySelector(sel);
          if (row && fresh) {
            var wasOpen = !!(row.querySelector('details') || {}).open;
            var copy = document.importNode(fresh, true);
            var d = copy.querySelector('details');
            if (d) d.open = wasOpen;
            row.replaceWith(copy);
            if (current === id) copy.classList.add('is-current');
          }
          [['[data-tprm-unreviewed-note]'], ['[data-tprm-answer-summaries]']].forEach(function (k) {
            var mine = document.querySelector(k[0]);
            var theirs = doc.querySelector(k[0]);
            if (mine && theirs) mine.replaceWith(document.importNode(theirs, true));
          });
          var bulk = root.querySelector('[data-tprm-bulk-accept-form]');
          var newBulk = doc.querySelector('[data-tprm-bulk-accept-form]');
          if (bulk && newBulk) bulk.replaceWith(document.importNode(newBulk, true)); else if (bulk) bulk.remove();
          bindForms(root);
          reveal();
        });
    }
    root.addEventListener('submit', function (event) {
      var form = event.target;
      if (!form.matches || !form.matches('[data-tprm-row-accept]') || event.defaultPrevented || !window.fetch || !window.DOMParser) return;
      event.preventDefault();
      var row = form.closest('[data-tprm-answer-row]');
      var id = row.getAttribute('data-tprm-answer-id');
      var btn = form.querySelector('button');
      if (btn) btn.disabled = true;
      var said = function (text) {
        var el = form.querySelector('[data-tprm-row-accept-state]');
        if (!el) { el = document.createElement('span'); el.className = 'fh-s fh-late'; el.setAttribute('role', 'status'); el.setAttribute('data-tprm-row-accept-state', ''); form.appendChild(el); }
        el.textContent = text;
      };
      fetch(form.action, { method: 'POST', credentials: 'same-origin', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', 'x-csrf-token': token }, body: new URLSearchParams(new FormData(form)).toString() })
        .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok && d.ok !== false, d: d }; }); })
        .then(function (res) {
          if (!res.ok) { if (btn) btn.disabled = false; said((res.d && (res.d.message || res.d.error)) || 'Not saved. Reload the page and try again.'); return null; }
          var key = (row.querySelector('[data-tprm-item-brevis]') || { getAttribute: function () { return ''; } }).getAttribute('data-tprm-item-brevis');
          if (AT_WORDS[key]) concluded(row, key);
          return refreshRow(id).catch(function () { location.reload(); });
        }, function () { if (btn) btn.disabled = false; said('The server did not answer. Nothing was changed: try again.'); });
    });
    bindForms(root);
    at = { root: root, move: move, openRow: openRow, select: select, reveal: reveal, bindForms: bindForms,
      current: function () { return current ? rowById(current) : null; } };
  }
  window.addEventListener('hashchange', function () {
    var t = liveTable();
    var h = /^#answer-(\d+)$/.exec(location.hash);
    if (t && h) { var row = t.openRow(h[1]); if (row) row.scrollIntoView({ block: 'start' }); }
  });
  document.addEventListener('keydown', function (event) {
    var t = liveTable();
    if (!t || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    var el = event.target;
    if (el && (el.isContentEditable || /^(textarea|select)$/i.test(el.tagName)
      || (/^input$/i.test(el.tagName) && !/^(radio|checkbox|button|submit)$/i.test(el.type)))) return;
    if (document.querySelector('dialog[open]')) return;
    var k = event.key;
    if (k === 'j' || k === 'J') { event.preventDefault(); t.move(1); return; }
    if (k === 'k' || k === 'K') { event.preventDefault(); t.move(-1); return; }
    var row = t.current();
    if (!row) return;
    if (k === '1' || k === '2' || k === '3') {
      var radio = row.querySelector('input[type="radio"][data-tprm-key="' + k + '"]');
      if (!radio) return;
      event.preventDefault();
      var d = row.querySelector('details');
      if (d) d.open = true;
      if (!radio.checked) { radio.checked = true; radio.dispatchEvent(new Event('change', { bubbles: true })); }
      return;
    }
    if (k === 'a' || k === 'A') {
      var form = row.querySelector('[data-tprm-row-accept]');
      if (form) { event.preventDefault(); if (form.requestSubmit) form.requestSubmit(); else form.submit(); }
    }
  });

  var unsaved = { dirty: false, leaving: false };
  function initUnsaved() {
    unsaved = { dirty: false, leaving: false };
    var state = unsaved;
    Array.prototype.forEach.call(document.querySelectorAll('form[data-tp-unsaved]'), function (form) {
      if (form.dataset.tpUnsavedOn === '1') return;
      form.dataset.tpUnsavedOn = '1';
      form.addEventListener('input', function (event) { if (!event.target || !event.target.form || event.target.form === form) state.dirty = true; });
      form.addEventListener('change', function (event) { if (!event.target || !event.target.form || event.target.form === form) state.dirty = true; });
      form.addEventListener('submit', function () { state.leaving = true; });
    });
  }
  window.addEventListener('beforeunload', function (event) {
    if (unsaved.dirty && !unsaved.leaving && document.querySelector('form[data-tp-unsaved]')) { event.preventDefault(); event.returnValue = ''; }
  });

  function initEmailEditor() {
    var form = document.querySelector('form[data-tprm-email-form]');
    if (!form || form.dataset.tpEditorOn === '1') return;
    form.dataset.tpEditorOn = '1';
    var frame = document.querySelector('[data-tprm-email-frame]');
    var showButtons = Array.prototype.slice.call(document.querySelectorAll('[data-tprm-email-show]'));
    var exampleSelect = document.querySelector('[data-tprm-email-example]');
    var exampleGo = document.querySelector('[data-tprm-email-example-go]');
    var mode = 'html';
    var SAFE = /^(https?:\/\/[^\s<>"'\\]+|mailto:[^\s<>"'@\\]+@[^\s<>"'\\]+)$/i;

    function escText(t) { return t.replace(/[\\*[\]]/g, function (m) { return '\\' + m; }); }
    function inline(n) {
      if (n.nodeType === 3) return escText(n.nodeValue.replace(/\u00a0/g, ' ').replace(/\n/g, ' '));
      if (n.nodeType !== 1) return '';
      var tag = n.nodeName.toLowerCase();
      if (tag === 'br') return '\n';
      var inner = Array.prototype.map.call(n.childNodes, inline).join('');
      var st = n.getAttribute('style') || '';
      var bold = tag === 'b' || tag === 'strong' || /font-weight:\s*(bold|[6-9]00)/i.test(st);
      var ital = tag === 'i' || tag === 'em' || /font-style:\s*italic/i.test(st);
      var href = tag === 'a' ? (n.getAttribute('href') || '') : '';
      var wrap = function (x, mark) { var m = /^(\s*)([\s\S]*?)(\s*)$/.exec(x); return m[2] ? m[1] + mark + m[2] + mark + m[3] : x; };
      if (ital) inner = wrap(inner, '*');
      if (bold) inner = wrap(inner, '**');
      if (href && inner.trim()) inner = '[' + inner + '](' + href.replace(/\)/g, '%29').replace(/\s/g, '%20') + ')';
      return inner;
    }
    function toMarkup(root) {
      var blocks = [], cur = '';
      function flush() { var x = cur.replace(/[ \t]+\n/g, '\n').replace(/^\n+|\n+$/g, ''); if (x.trim()) blocks.push(x); cur = ''; }
      function walk(n) {
        Array.prototype.forEach.call(n.childNodes, function (c) {
          var tag = c.nodeType === 1 ? c.nodeName.toLowerCase() : '';
          if (/^(p|div|h[1-6]|blockquote)$/.test(tag)) { flush(); walk(c); flush(); }
          else if (tag === 'ul' || tag === 'ol') {
            flush();
            var items = Array.prototype.filter.call(c.childNodes, function (li) { return li.nodeType === 1; })
              .map(function (li) { return inline(li).replace(/\n+/g, ' ').trim(); }).filter(Boolean);
            if (items.length) blocks.push(items.map(function (i) { return '- ' + i; }).join('\n'));
          } else cur += inline(c);
        });
      }
      walk(root);
      flush();
      return blocks.join('\n\n');
    }

    var previewUrl = (showButtons[0] && showButtons[0].getAttribute('formaction')) || '';
    var asked = 0;
    function preview() {
      if (!previewUrl || !frame || !window.fetch || !window.URLSearchParams || !window.FormData) return;
      syncAll();
      var body = new URLSearchParams();
      new FormData(form).forEach(function (v, k) { if (k !== 'intent' && typeof v === 'string') body.append(k, v); });
      body.set('as', mode);
      if (exampleSelect && exampleSelect.value) body.set('example', exampleSelect.value);
      var mine = ++asked;
      showButtons.forEach(function (b) { b.setAttribute('aria-pressed', b.getAttribute('data-tprm-email-show') === mode ? 'true' : 'false'); });
      fetch(previewUrl, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-csrf-token': (form.elements._csrf && form.elements._csrf.value) || '' }, body: body.toString() })
        .then(function (r) { if (!r.ok) throw new Error(String(r.status)); return r.text(); })
        .then(function (html) {
          if (mine !== asked) return;
          var next = document.createElement('iframe');
          next.className = frame.className; next.name = frame.name; next.title = frame.title;
          next.setAttribute('sandbox', ''); next.setAttribute('data-tprm-email-frame', '');
          next.srcdoc = html;
          frame.parentNode.replaceChild(next, frame);
          frame = next;
        })
        .catch(function () {});
    }
    var timer = null;
    function later() { clearTimeout(timer); timer = setTimeout(preview, 500); }
    showButtons.forEach(function (b) { b.addEventListener('click', function (event) { event.preventDefault(); mode = b.getAttribute('data-tprm-email-show'); preview(); }); });
    if (exampleSelect) {
      if (exampleGo) exampleGo.hidden = true;
      exampleSelect.addEventListener('change', function () {
        var mirror = form.querySelector('[data-tprm-email-example-mirror]');
        if (!mirror) { mirror = document.createElement('input'); mirror.type = 'hidden'; mirror.name = 'example'; mirror.setAttribute('data-tprm-email-example-mirror', ''); form.appendChild(mirror); }
        mirror.value = exampleSelect.value;
        try { var u = new URL(form.action, location.href); u.searchParams.set('example', exampleSelect.value); form.action = u.pathname + u.search; } catch (_) {}
        preview();
      });
    }

    var list = form.querySelector('[data-tprm-email-blocks]');
    var editor = form.querySelector('[data-tprm-email-editor]');
    var tools = form.querySelector('[data-tprm-email-tools]');
    var said = form.querySelector('[data-tprm-email-said]');
    var endline = form.querySelector('[data-tprm-email-endline]');
    var canRich = !!(document.execCommand && list && editor && window.getSelection);
    var editable = canRich && !!tools;
    var lastBox = null, lastRange = null, lastText = null, openPop = null;
    function esc(t) { return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
    function say(text) { if (!said) return; said.textContent = ''; setTimeout(function () { said.textContent = text; }, 40); }
    function allBlocks() { return Array.prototype.slice.call(list.querySelectorAll('[data-tprm-email-block]')); }
    function part(block, key) { return block.querySelector('[data-tprm-email-' + key + ']'); }
    function richOf(block) { return part(block, 'rich'); }
    function blockOf(node) { var el = node && (node.nodeType === 1 ? node : node.parentNode); return el && el.closest ? el.closest('[data-tprm-email-block]') : null; }
    function syncBlock(block) {
      var r = richOf(block), s = part(block, 'src'), gone = block.querySelector('[name$="[remove]"]');
      if (gone) gone.checked = false;
      if (r && s) s.value = block.getAttribute('data-tprm-email-dirty') === '1' ? toMarkup(r) : s.defaultValue;
    }
    function touched(block) { if (!block) return; block.setAttribute('data-tprm-email-dirty', '1'); syncBlock(block); }
    function syncAll() { if (editable) allBlocks().forEach(syncBlock); }
    function inBox(node) { var el = node && (node.nodeType === 1 ? node : node.parentNode); var r = el && el.closest ? el.closest('[data-tprm-email-rich]') : null; return r && list.contains(r) ? r : null; }
    function caption(block) {
      var w = part(block, 'when'), o = part(block, 'otherwise'), cap = part(block, 'cap');
      if (!w || !cap) return;
      var label = w.value && w.selectedIndex > -1 ? w.options[w.selectedIndex].text : '';
      var other = !!(o && o.checked);
      var text = other ? (label ? 'Otherwise, show only if ' + label : 'Otherwise') : (label ? 'Show only if ' + label : '');
      cap.textContent = text;
      block.classList.toggle('em-block--if', !!text);
    }
    function renumber() {
      allBlocks().forEach(function (block, k) {
        var ord = part(block, 'order');
        if (ord) ord.value = String(k + 1);
        var o = part(block, 'otherwise');
        if (k === 0 && o && o.checked) o.checked = false;
        var type = part(block, 'type');
        var r = richOf(block);
        if (r) r.setAttribute('aria-label', 'Paragraph ' + (k + 1) + (type && type.value === 'quote' ? ', shown as a quote' : ''));
        var btn = block.querySelector('.em-bm-btn');
        if (btn) btn.setAttribute('aria-label', 'Paragraph ' + (k + 1) + ' options');
        caption(block);
      });
    }
    function changed() { renumber(); form.dispatchEvent(new Event('change', { bubbles: true })); later(); }
    function freeIndex() {
      var used = {};
      allBlocks().forEach(function (b) { used[b.getAttribute('data-tprm-email-block')] = true; });
      for (var i = 0; i < 1000; i += 1) if (!used[String(i)]) return String(i);
      return null;
    }
    function caretIn(r, atStart) {
      r.focus();
      var sel = window.getSelection();
      var rg = document.createRange();
      var target = atStart ? (r.querySelector('p, li') || r) : r;
      rg.selectNodeContents(target);
      rg.collapse(!!atStart);
      sel.removeAllRanges();
      sel.addRange(rg);
      lastBox = r; lastRange = rg.cloneRange(); lastText = null;
    }
    function focusBtn(block) { var b = block && block.querySelector('.em-bm-btn'); if (b) b.focus(); }
    function makeBlock(kind) {
      var tpl = form.querySelector('template[data-tprm-email-tpl="' + kind + '"]');
      if (!tpl || !tpl.content) return null;
      if (allBlocks().length >= 40) { say('An email can have at most 40 paragraphs.'); return null; }
      var n = freeIndex();
      if (n == null) return null;
      var block = tpl.content.querySelector('[data-tprm-email-block]').cloneNode(true);
      [block].concat(Array.prototype.slice.call(block.querySelectorAll('*'))).forEach(function (el) {
        ['name', 'id', 'for', 'data-tprm-email-block'].forEach(function (a) {
          var v = el.getAttribute(a);
          if (v && v.indexOf('__i__') > -1) el.setAttribute(a, v.replace(/__i__/g, n));
        });
      });
      enhance(block);
      return block;
    }
    function setType(block, type) {
      part(block, 'type').value = type;
      var r = richOf(block);
      if (r) r.classList.toggle('em-rich--quote', type === 'quote');
    }
    function addAfter(block, kind, auto) {
      var nb = makeBlock(kind || 'para');
      if (!nb) return null;
      if (block && block.parentNode === list) list.insertBefore(nb, block.nextSibling); else list.appendChild(nb);
      if (auto) { part(nb, 'auto').value = auto.key; part(nb, 'autotext').textContent = 'Self-filling list: ' + auto.label; }
      changed();
      var r = richOf(nb);
      if (r) caretIn(r, true); else focusBtn(nb);
      say(auto ? 'List added as paragraph ' + (allBlocks().indexOf(nb) + 1) + '.' : 'New paragraph ' + (allBlocks().indexOf(nb) + 1) + '.');
      return nb;
    }
    function move(block, d) {
      var bs = allBlocks(), k = bs.indexOf(block), other = bs[k + d];
      if (!other) return;
      list.insertBefore(block, d < 0 ? other : other.nextSibling);
      changed();
      focusBtn(block);
      say('Moved to position ' + (k + d + 1) + ' of ' + bs.length + '.');
    }
    function removeBlock(block) {
      var bs = allBlocks(), k = bs.indexOf(block), next = bs[k + 1] || bs[k - 1];
      if (lastBox && block.contains(lastBox)) { lastBox = null; lastRange = null; }
      block.parentNode.removeChild(block);
      changed();
      say('Paragraph ' + (k + 1) + ' removed.');
      if (next) focusBtn(next); else if (endline) { var add = endline.querySelector('button'); if (add) add.focus(); }
    }
    function setWhen(block, value) {
      part(block, 'when').value = value;
      changed();
      focusBtn(block);
      say(value ? (part(block, 'cap').textContent || '') + '.' : 'Always shown.');
    }
    function tops(r) {
      var run = null;
      Array.prototype.slice.call(r.childNodes).forEach(function (c) {
        if (c.nodeType === 1 && /^(P|DIV|UL|OL|H[1-6]|BLOCKQUOTE)$/.test(c.nodeName)) { run = null; return; }
        if (c.nodeType === 3 && !c.nodeValue.trim() && !run) { r.removeChild(c); return; }
        if (!run) { run = document.createElement('p'); r.insertBefore(run, c); }
        run.appendChild(c);
      });
      return Array.prototype.filter.call(r.childNodes, function (c) { return c.nodeType === 1; });
    }
    function topAt(r, kids, node, offset) {
      if (node === r) return Math.min(kids.length - 1, Math.max(0, kids.indexOf(r.childNodes[offset]) > -1 ? kids.indexOf(r.childNodes[offset]) : kids.length - 1));
      var el = node;
      while (el && el.parentNode !== r) el = el.parentNode;
      return el ? kids.indexOf(el) : -1;
    }
    function wrapCurrent(key) {
      var r = lastBox && list.contains(lastBox) ? lastBox : null;
      if (!r) { say('Click in the paragraph first, then choose Show only if.'); return; }
      var block = blockOf(r), w = part(block, 'when'), o = part(block, 'otherwise');
      var kids = tops(r);
      var a = 0, z = kids.length - 1;
      if (lastRange && r.contains(lastRange.startContainer)) {
        a = topAt(r, kids, lastRange.startContainer, lastRange.startOffset);
        z = topAt(r, kids, lastRange.endContainer, lastRange.endOffset);
        if (a < 0) a = 0;
        if (z < a) z = a;
      }
      if (w.value || (o && o.checked) || kids.length < 2 || (a === 0 && z === kids.length - 1)) {
        w.value = key;
        changed();
        caretIn(r, true);
        say((part(block, 'cap').textContent || '') + '.');
        return;
      }
      var type = part(block, 'type').value;
      var pieces = [kids.slice(0, a), kids.slice(a, z + 1), kids.slice(z + 1)];
      var holder = block, chosen = null, at = block;
      pieces.forEach(function (nodes, i) {
        if (!nodes.length) return;
        var target = holder;
        if (holder) holder = null;
        else {
          target = makeBlock('para');
          if (!target) return;
          setType(target, type);
          var tr = richOf(target);
          tr.innerHTML = '';
          nodes.forEach(function (x) { tr.appendChild(x); });
          list.insertBefore(target, at.nextSibling);
          at = target;
        }
        touched(target);
        if (i === 1) chosen = target;
      });
      touched(block);
      if (!chosen) return;
      part(chosen, 'when').value = key;
      changed();
      caretIn(richOf(chosen), true);
      say((part(chosen, 'cap').textContent || '') + '.');
    }
    function popItems(panel) { return Array.prototype.filter.call(panel.querySelectorAll('button, input'), function (x) { return !x.disabled; }); }
    function closePop(back) {
      if (!openPop) return;
      var p = openPop;
      openPop = null;
      p.panel.hidden = true;
      p.btn.setAttribute('aria-expanded', 'false');
      if (back) p.btn.focus();
    }
    function showPop(btn, panel) {
      closePop(false);
      panel.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
      openPop = { btn: btn, panel: panel };
      var its = popItems(panel);
      if (its[0]) its[0].focus();
    }
    function togglePop(btn, panel, fill) {
      if (openPop && openPop.panel === panel) { closePop(true); return; }
      if (fill) fill();
      showPop(btn, panel);
    }
    function menuItem(menu, text, role, fn, opts) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'em-mi';
      b.setAttribute('role', role);
      b.textContent = text;
      if (opts && opts.checked != null) b.setAttribute('aria-checked', opts.checked ? 'true' : 'false');
      if (opts && opts.disabled) b.disabled = true;
      b.addEventListener('click', function () { closePop(false); fn(); });
      menu.appendChild(b);
    }
    function menuSep(menu) { var d = document.createElement('div'); d.className = 'em-menu-sep'; d.setAttribute('role', 'separator'); menu.appendChild(d); }
    function menuHead(menu, text) { var p = document.createElement('p'); p.className = 'em-menu-h'; p.setAttribute('role', 'presentation'); p.textContent = text; menu.appendChild(p); }
    function fillBlockMenu(block, menu) {
      menu.textContent = '';
      var bs = allBlocks(), k = bs.indexOf(block), w = part(block, 'when'), o = part(block, 'otherwise');
      menu.setAttribute('aria-label', 'Paragraph ' + (k + 1) + ' options');
      menuItem(menu, 'Move up', 'menuitem', function () { move(block, -1); }, { disabled: k === 0 });
      menuItem(menu, 'Move down', 'menuitem', function () { move(block, 1); }, { disabled: k === bs.length - 1 });
      if (w) {
        menuSep(menu);
        menuHead(menu, 'Show it');
        Array.prototype.forEach.call(w.options, function (opt) {
          menuItem(menu, opt.value ? 'Only if ' + opt.text : 'Always', 'menuitemradio', function () { setWhen(block, opt.value); }, { checked: w.value === opt.value });
        });
        if (o) menuItem(menu, 'Otherwise: only when the one above is left out', 'menuitemcheckbox', function () { o.checked = !o.checked; changed(); focusBtn(block); say(part(block, 'cap').textContent || 'Always shown.'); }, { checked: o.checked, disabled: k === 0 });
      }
      menuSep(menu);
      menuItem(menu, 'Add a paragraph below', 'menuitem', function () { addAfter(block); });
      menuItem(menu, 'Remove', 'menuitem', function () { removeBlock(block); });
    }
    function enhance(block) {
      if (block.getAttribute('data-tprm-email-on') === '1') return;
      block.setAttribute('data-tprm-email-on', '1');
      var r = richOf(block);
      if (r) { r.hidden = false; if (editable) r.setAttribute('contenteditable', 'true'); }
      if (!editable) return;
      syncBlock(block);
      var wrap = document.createElement('div');
      wrap.className = 'em-bm';
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'em-bm-btn';
      btn.setAttribute('aria-haspopup', 'menu');
      btn.setAttribute('aria-expanded', 'false');
      btn.setAttribute('aria-label', 'Paragraph options');
      btn.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><circle cx="3" cy="8" r="1.5"/><circle cx="8" cy="8" r="1.5"/><circle cx="13" cy="8" r="1.5"/></svg>';
      var menu = document.createElement('div');
      menu.className = 'em-menu';
      menu.setAttribute('role', 'menu');
      menu.hidden = true;
      menu.id = 'em-bm-' + block.getAttribute('data-tprm-email-block');
      btn.setAttribute('aria-controls', menu.id);
      wrap.appendChild(btn);
      wrap.appendChild(menu);
      block.appendChild(wrap);
      btn.addEventListener('click', function () { togglePop(btn, menu, function () { fillBlockMenu(block, menu); }); });
    }
    function restore() {
      if (!lastBox || !list.contains(lastBox)) return false;
      lastBox.focus();
      var sel = window.getSelection();
      if (lastRange && lastBox.contains(lastRange.startContainer)) { sel.removeAllRanges(); sel.addRange(lastRange); }
      else caretIn(lastBox, false);
      return true;
    }
    function insertPlain(text) {
      if (lastText) {
        var a = lastText.selectionStart || 0, b = lastText.selectionEnd || 0;
        lastText.value = lastText.value.slice(0, a) + text + lastText.value.slice(b);
        lastText.focus();
        lastText.selectionStart = lastText.selectionEnd = a + text.length;
        lastText.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      }
      if (!restore()) { say('Click in the email where it should go, then choose again.'); return false; }
      document.execCommand('insertText', false, text);
      touched(blockOf(lastBox));
      later();
      return true;
    }
    function insertLink(url, named) {
      var label = named || (url === '{link}' ? 'Open the page' : url.replace(/^mailto:/i, ''));
      closePop(false);
      if (lastText) {
        if (lastText.tagName === 'TEXTAREA') insertPlain('[' + label + '](' + url + ')');
        else { lastText.focus(); say('A link can go in the body or the small print, not in a one-line field.'); }
        return;
      }
      if (!restore()) { say('Click in the email where the link should go, then insert it.'); return; }
      var sel = window.getSelection();
      if (sel && sel.rangeCount && !sel.getRangeAt(0).collapsed) document.execCommand('createLink', false, url);
      else document.execCommand('insertHTML', false, '<a href="' + esc(url) + '">' + esc(label) + '</a>&nbsp;');
      touched(blockOf(lastBox));
      later();
    }
    if (canRich) {
      editor.classList.add('em-js');
      var help = form.querySelector('[data-tprm-email-help]');
      if (help) help.hidden = true;
      try { document.execCommand('defaultParagraphSeparator', false, 'p'); } catch (_) {}
      allBlocks().forEach(enhance);
    }
    if (editable) {
      tools.hidden = false;
      if (endline) endline.hidden = false;
      renumber();
      window.addEventListener('pageshow', function () { if (list.isConnected) { allBlocks().forEach(syncBlock); renumber(); } });
      list.addEventListener('input', function (event) { var r = inBox(event.target); if (r) { touched(blockOf(r)); later(); } });
      list.addEventListener('focusin', function (event) { var r = inBox(event.target); if (r) { lastBox = r; lastText = null; } });
      list.addEventListener('paste', function (event) {
        if (!inBox(event.target)) return;
        var text = event.clipboardData && event.clipboardData.getData('text/plain');
        if (text == null) return;
        event.preventDefault();
        document.execCommand('insertText', false, text);
      });
      list.addEventListener('drop', function (event) { if (inBox(event.target)) event.preventDefault(); });
      list.addEventListener('keydown', function (event) {
        var r = inBox(event.target);
        if (!r || event.key !== 'Enter' || event.shiftKey) return;
        var block = blockOf(r);
        if (!block.classList.contains('em-block--if')) return;
        var sel = window.getSelection();
        if (!sel || !sel.rangeCount) return;
        var kids = tops(r);
        var k = topAt(r, kids, sel.getRangeAt(0).startContainer, sel.getRangeAt(0).startOffset);
        var p = kids[k];
        if (!p || p.nodeName !== 'P' || k !== kids.length - 1 || kids.length < 2 || p.textContent.trim()) return;
        event.preventDefault();
        r.removeChild(p);
        touched(block);
        addAfter(block);
      });
      document.addEventListener('selectionchange', function () {
        var sel = window.getSelection();
        if (!sel || !sel.rangeCount || !list.isConnected) return;
        var r = inBox(sel.getRangeAt(0).startContainer);
        if (r) { lastBox = r; lastRange = sel.getRangeAt(0).cloneRange(); lastText = null; }
      });
      document.addEventListener('mousedown', function (event) {
        if (openPop && !openPop.panel.contains(event.target) && !openPop.btn.contains(event.target)) closePop(false);
      });
      form.addEventListener('keydown', function (event) {
        if (!openPop) return;
        var inPanel = openPop.panel.contains(event.target);
        if (event.key === 'Escape' && (inPanel || event.target === openPop.btn)) { event.preventDefault(); closePop(true); return; }
        if (!inPanel) return;
        if (event.key === 'Tab') { closePop(false); return; }
        if (event.target.tagName === 'INPUT') {
          if (event.key === 'Enter') { event.preventDefault(); var go = openPop.panel.querySelector('[data-tprm-email-link="url"]'); if (go) go.click(); }
          return;
        }
        var its = popItems(openPop.panel), i = its.indexOf(event.target), n = its.length;
        if (!n) return;
        if (event.key === 'ArrowDown') { event.preventDefault(); its[(i + 1) % n].focus(); }
        else if (event.key === 'ArrowUp') { event.preventDefault(); its[(i - 1 + n) % n].focus(); }
        else if (event.key === 'Home') { event.preventDefault(); its[0].focus(); }
        else if (event.key === 'End') { event.preventDefault(); its[n - 1].focus(); }
      });
      Array.prototype.forEach.call(tools.querySelectorAll('button'), function (btn) {
        btn.addEventListener('mousedown', function (event) { if (!btn.closest('.em-menu')) event.preventDefault(); });
      });
      Array.prototype.forEach.call(tools.querySelectorAll('[data-tprm-email-open]'), function (btn) {
        var panel = document.getElementById(btn.getAttribute('aria-controls'));
        if (!panel) return;
        btn.addEventListener('click', function () {
          var err = panel.querySelector('[data-tprm-email-link-error]');
          togglePop(btn, panel, err ? function () { err.textContent = ''; } : null);
        });
        btn.addEventListener('keydown', function (event) { if (event.key === 'ArrowDown' && !(openPop && openPop.panel === panel)) { event.preventDefault(); showPop(btn, panel); } });
      });
      Array.prototype.forEach.call(tools.querySelectorAll('[data-tprm-email-cmd]'), function (btn) {
        btn.addEventListener('click', function () {
          var cmd = btn.getAttribute('data-tprm-email-cmd');
          if (cmd === 'button') {
            var on = form.querySelector('[data-tprm-email-button-on]');
            if (on && !on.checked) { on.checked = true; on.dispatchEvent(new Event('change', { bubbles: true })); }
            var words = form.querySelector('[data-tprm-email-button-text]');
            if (words) words.focus();
            say('The button is on. Its wording is below the email.');
            return;
          }
          if (lastText) {
            if (lastText.tagName !== 'TEXTAREA') { lastText.focus(); say('Bold, italic and lists can go in the body or the small print.'); return; }
            if (cmd === 'list') { insertPlain('\n- '); return; }
            var mark = cmd === 'bold' ? '**' : '*';
            var a = lastText.selectionStart, b = lastText.selectionEnd;
            lastText.value = lastText.value.slice(0, a) + mark + lastText.value.slice(a, b) + mark + lastText.value.slice(b);
            lastText.focus();
            lastText.dispatchEvent(new Event('input', { bubbles: true }));
            return;
          }
          if (!restore()) { say('Click in the email first.'); return; }
          if (cmd === 'bold' || cmd === 'italic') document.execCommand(cmd, false, null);
          else if (cmd === 'list') document.execCommand('insertUnorderedList', false, null);
          touched(blockOf(lastBox));
          later();
        });
      });
      Array.prototype.forEach.call(tools.querySelectorAll('[data-tprm-email-field]'), function (btn) {
        btn.addEventListener('click', function () { closePop(false); insertPlain('{' + btn.getAttribute('data-tprm-email-field') + '}'); });
      });
      Array.prototype.forEach.call(tools.querySelectorAll('[data-tprm-email-auto-add]'), function (btn) {
        btn.addEventListener('click', function () {
          closePop(false);
          var bs = allBlocks();
          var at = lastBox && list.contains(lastBox) ? blockOf(lastBox) : bs[bs.length - 1];
          addAfter(at, 'auto', { key: btn.getAttribute('data-tprm-email-auto-add'), label: btn.textContent });
        });
      });
      Array.prototype.forEach.call(tools.querySelectorAll('[data-tprm-email-wrap]'), function (btn) {
        btn.addEventListener('click', function () { closePop(false); wrapCurrent(btn.getAttribute('data-tprm-email-wrap')); });
      });
      Array.prototype.forEach.call(tools.querySelectorAll('[data-tprm-email-link]'), function (btn) {
        btn.addEventListener('click', function () {
          var v = btn.getAttribute('data-tprm-email-link');
          if (v !== 'url') { insertLink(v, btn.getAttribute('data-tprm-email-link-label')); return; }
          var input = tools.querySelector('[data-tprm-email-link-url]');
          var err = tools.querySelector('[data-tprm-email-link-error]');
          var url = (input && input.value || '').trim();
          if (/^[^\s@:/]+@[^\s@]+\.[^\s@]+$/.test(url)) url = 'mailto:' + url;
          var httpsOnly = form.hasAttribute('data-tprm-email-own');
          if (httpsOnly ? !/^https:\/\/[^\s<>"'\\]+$/i.test(url) : !SAFE.test(url)) { if (err) err.textContent = httpsOnly ? 'Use a web address that starts with https://.' : 'Use an address that starts with https:// or http://, or an email address.'; if (input) input.focus(); return; }
          if (input) input.value = '';
          insertLink(url);
        });
      });
      if (endline) endline.querySelector('button').addEventListener('click', function () { var bs = allBlocks(); addAfter(bs[bs.length - 1] || null); });
    }
    Array.prototype.forEach.call(form.querySelectorAll('textarea, input[type="text"], input:not([type])'), function (el) {
      if ((tools && tools.contains(el)) || (list && list.contains(el))) return;
      el.addEventListener('focus', function () { lastText = el; lastBox = null; });
      el.addEventListener('input', later);
    });
    Array.prototype.forEach.call(form.querySelectorAll('select, input[type="checkbox"], input[type="number"]'), function (el) { el.addEventListener('change', later); });
    Array.prototype.forEach.call(form.querySelectorAll('[data-tprm-email-cond]'), function (row) {
      var f = row.querySelector('[data-tprm-email-cond-field]');
      var v = row.querySelector('[data-tprm-email-cond-value]');
      if (!f || !v) return;
      function only() {
        Array.prototype.forEach.call(v.querySelectorAll('optgroup'), function (g) {
          var show = !f.value || g.getAttribute('data-field') === f.value;
          g.hidden = !show; g.disabled = !show;
        });
        var opt = v.options[v.selectedIndex];
        if (opt && opt.parentNode && opt.parentNode.disabled) v.value = '';
      }
      f.addEventListener('change', only);
      only();
    });
    var repeat = form.querySelector('[data-tprm-email-repeat]');
    var detail = form.querySelector('[data-tprm-email-repeat-detail]');
    if (repeat && detail) { var sync = function () { detail.hidden = repeat.value !== 'every'; }; repeat.addEventListener('change', sync); sync(); }
    var dateOnly = form.querySelector('[data-tprm-email-when-date]');
    var kinds = Array.prototype.slice.call(form.querySelectorAll('[data-tprm-email-trigger-type]'));
    if (dateOnly && kinds.length) {
      var syncKind = function () { var c = kinds.filter(function (k) { return k.checked; })[0]; dateOnly.hidden = !!c && c.value !== 'date'; };
      kinds.forEach(function (k) { k.addEventListener('change', syncKind); });
      syncKind();
    }
    form.addEventListener('submit', syncAll);
  }

  (function () {
    if (!window.fetch || !window.DOMParser || !window.URLSearchParams) return;
    function swap(oldEl, newEl) { if (oldEl && newEl) oldEl.replaceWith(document.importNode(newEl, true)); }
    function refresh(answerId, box, message) {
      var url = new URL(location.href);
      url.hash = '';
      if (answerId) url.searchParams.set('open', answerId);
      return fetch(url.toString(), { credentials: 'same-origin', headers: { accept: 'text/html' } })
        .then(function (r) { if (!r.ok) throw new Error(String(r.status)); return r.text(); })
        .then(function (html) {
          var doc = new DOMParser().parseFromString(html, 'text/html');
          var sid = box && box.getAttribute('data-tprm-ai-suggestion');
          swap(document.querySelector('[data-tprm-ai-summary]'), doc.querySelector('[data-tprm-ai-summary]'));
          swap(document.querySelector('[data-tprm-answer-summaries]'), doc.querySelector('[data-tprm-answer-summaries]'));
          var sel = '[data-tprm-answer-row][data-tprm-answer-id="' + answerId + '"]';
          var row = answerId ? document.querySelector(sel) : null;
          var newRow = answerId ? doc.querySelector(sel) : null;
          if (row && newRow) {
            var fresh = document.importNode(newRow, true);
            var d = fresh.querySelector('details');
            if (d) d.open = true;
            row.replaceWith(fresh);
          } else if (sid) swap(box, doc.querySelector('[data-tprm-ai-suggestion="' + sid + '"]'));
          var bulk = document.querySelector('[data-tprm-bulk-accept-form]');
          var newBulk = doc.querySelector('[data-tprm-bulk-accept-form]');
          if (bulk && newBulk) swap(bulk, newBulk); else if (bulk) bulk.remove();
          var t = liveTable();
          if (t) { t.bindForms(t.root); t.reveal(); }
          var done = sid ? document.querySelector('[data-tprm-ai-suggestion="' + sid + '"] [data-tprm-ai-decided]') : null;
          if (done && message) done.setAttribute('title', message);
        });
    }
    document.addEventListener('submit', function (event) {
      var form = event.target;
      if (!form || !form.matches || !form.matches('form[data-tprm-ai-inplace]') || event.defaultPrevented) return;
      event.preventDefault();
      var box = form.closest('[data-tprm-ai-suggestion]');
      var state = box && box.querySelector('[data-tprm-ai-state]');
      var body = new URLSearchParams(new FormData(form));
      var buttons = box ? box.querySelectorAll('button, input[name="reason"]') : [];
      var answerInput = form.querySelector('input[name="answer_id"]');
      var answerId = answerInput ? answerInput.value : '';
      Array.prototype.forEach.call(buttons, function (b) { b.disabled = true; });
      if (state) state.textContent = 'Saving...';
      var token = body.get('_csrf') || ((document.querySelector('meta[name="csrf-token"]') || {}).content || '');
      fetch(form.action, { method: 'POST', credentials: 'same-origin', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', 'x-csrf-token': token }, body: body.toString() })
        .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok && d.ok !== false, d: d }; }); })
        .then(function (res) {
          if (!res.ok) {
            Array.prototype.forEach.call(buttons, function (b) { b.disabled = false; });
            if (state) state.textContent = (res.d && res.d.message) || 'This could not be saved. Reload the page and try again.';
            return null;
          }
          return refresh(answerId, box, res.d && res.d.message).catch(function () { location.reload(); });
        })
        .catch(function () {
          Array.prototype.forEach.call(buttons, function (b) { b.disabled = false; });
          if (state) state.textContent = 'The server did not answer. Nothing was changed: try again.';
        });
    });
  })();

  function initQuestionEditor() {
    var form = document.querySelector('form[data-tprm-q-editor]');
    if (!form || form.dataset.tpQEditorOn === '1') return;
    form.dataset.tpQEditorOn = '1';
    function sync() {
      var picked = form.querySelector('input[name="answer_type"]:checked') || form.querySelector('input[type="hidden"][name="answer_type"]');
      var t = picked ? picked.value : 'yes_no_na';
      Array.prototype.forEach.call(form.querySelectorAll('[data-tprm-q-for]'), function (el) {
        el.hidden = String(el.getAttribute('data-tprm-q-for')).split(' ').indexOf(t) < 0;
      });
      var ask = form.querySelector('input[name="ask_file"]');
      var sub = form.querySelector('[data-tprm-q-file]');
      if (sub) sub.hidden = !(t === 'file' || (ask && ask.checked && !ask.closest('[hidden]')));
      var when = form.querySelector('input[name="show_mode"][value="when"]');
      Array.prototype.forEach.call(form.querySelectorAll('[data-tprm-q-condition], select[name="show_join"]'), function (el) { el.hidden = !(when && when.checked); });
    }
    form.addEventListener('change', sync);
    var add = form.querySelector('[data-tprm-q-add-option]');
    var list = form.querySelector('[data-tprm-q-option-list]');
    function wireRemove(row) {
      var btn = row.querySelector('[data-tprm-q-remove-option]');
      if (!btn) return;
      btn.hidden = false;
      btn.addEventListener('click', function () {
        if (list.querySelectorAll('[data-tprm-q-option]').length <= 1) { row.querySelector('input').value = ''; return; }
        row.remove();
        form.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    if (list) Array.prototype.forEach.call(list.querySelectorAll('[data-tprm-q-option]'), wireRemove);
    var help = form.querySelector('[data-tprm-q-option-help]');
    if (help && list) help.textContent = 'An option a show-when rule uses cannot be removed until the rule changes.';
    if (add && list) {
      add.hidden = false;
      add.addEventListener('click', function () {
        var first = list.querySelector('[data-tprm-q-option]');
        var row = first.cloneNode(true);
        var input = row.querySelector('input');
        input.value = '';
        input.setAttribute('aria-label', 'Option ' + (list.querySelectorAll('[data-tprm-q-option]').length + 1));
        list.appendChild(row);
        wireRemove(row);
        input.focus();
      });
    }
    sync();
  }
  function initBuilder() {
    var root = document.querySelector('[data-tprm-q-builder][data-tprm-q-base]');
    if (!root || root.dataset.tpBuilderOn === '1') return;
    root.dataset.tpBuilderOn = '1';
    var base = root.getAttribute('data-tprm-q-base');
    var current = root.getAttribute('data-tprm-q-current') || '';
    var token = (document.querySelector('meta[name="csrf-token"]') || {}).content || '';
    var bulk = document.querySelector('[data-tprm-q-bulk]');
    var ticks = Array.prototype.slice.call(document.querySelectorAll('[data-tprm-q-tick]'));
    var all = document.querySelector('[data-tprm-q-tick-all]');
    var count = document.querySelector('[data-tprm-q-tick-count]');
    var hint = document.querySelector('[data-tprm-q-drag-hint]');
    if (hint) hint.hidden = false;

    function go(message, kind) {
      var url = base + '?s=' + encodeURIComponent(current) + '&toast=' + encodeURIComponent(message) + (kind ? '&toastKind=' + kind : '');
      window.location.assign(url);
    }
    function send(path, params) {
      return fetch(base + path, { method: 'POST', credentials: 'same-origin',
        headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', 'x-csrf-token': token }, body: params.toString() })
        .then(function (r) { return r.json(); })
        .catch(function () { return { ok: false, message: 'That did not save. Reload the page and try again.' }; })
        .then(function (out) { go(out.message || 'Done', out.ok ? '' : 'error'); });
    }

    function syncTicks() {
      var n = ticks.filter(function (t) { return t.checked; }).length;
      if (count) count.textContent = n ? n + ' ticked' : 'Tick all';
      if (all) { all.checked = n > 0 && n === ticks.length; all.indeterminate = n > 0 && n < ticks.length; }
      if (bulk) Array.prototype.forEach.call(bulk.querySelectorAll('button[name="bulk"]'), function (b) { b.disabled = !n; });
    }
    ticks.forEach(function (t) { t.addEventListener('change', syncTicks); });
    if (all) all.addEventListener('change', function () { ticks.forEach(function (t) { t.checked = all.checked; }); syncTicks(); });
    syncTicks();
    if (bulk) {
      window.addEventListener('submit', function (event) {
        if (event.target !== bulk) return;
        Array.prototype.forEach.call(bulk.querySelectorAll('[data-tprm-q-bulk-confirm]'), function (el) { el.remove(); });
        if (!event.submitter || event.submitter.value !== 'remove' || bulk.dataset.tpConfirmed === '1') return;
        var n = ticks.filter(function (t) { return t.checked; }).length;
        [['_tp_confirm_title', 'Remove ' + n + ' question' + (n === 1 ? '' : 's') + '?'],
          ['_tp_confirm_body', 'They leave the draft. Their numbers are not handed out again, and questionnaires already sent keep them.'],
          ['_tp_confirm_action', 'Remove'], ['_tp_confirm_tone', 'problem']].forEach(function (pair) {
          var input = document.createElement('input');
          input.type = 'hidden'; input.name = pair[0]; input.value = pair[1];
          input.setAttribute('data-tprm-q-bulk-confirm', '');
          bulk.appendChild(input);
        });
      }, true);
    }

    var rows = Array.prototype.slice.call(root.querySelectorAll('[data-tprm-q-question]'));
    var links = Array.prototype.slice.call(root.querySelectorAll('[data-tprm-q-section]'));
    var dragQ = null;
    var dragS = null;
    var start = null;
    var handled = false;
    var idsOf = function () { return Array.prototype.map.call(root.querySelectorAll('[data-tprm-q-question]'), function (r) { return r.getAttribute('data-tprm-q-question'); }); };
    var keysOf = function () { return Array.prototype.map.call(root.querySelectorAll('[data-tprm-q-section]'), function (a) { return a.getAttribute('data-tprm-q-section'); }); };
    var place = function (moving, over, event) {
      var box = over.getBoundingClientRect();
      over.parentNode.insertBefore(moving, event.clientY > box.top + box.height / 2 ? over.nextSibling : over);
    };

    rows.forEach(function (row) {
      var grip = document.createElement('span');
      grip.className = 'qb-grip';
      grip.setAttribute('aria-hidden', 'true');
      grip.title = 'Drag to move';
      var code = row.querySelector('.qb-code');
      if (code) code.insertBefore(grip, code.firstChild);
      grip.addEventListener('mousedown', function () { row.draggable = true; });
      grip.addEventListener('mouseup', function () { row.draggable = false; });
      row.addEventListener('dragstart', function (event) {
        if (!row.draggable) return;
        dragQ = row; start = idsOf().join(); handled = false;
        row.classList.add('is-dragging');
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', row.getAttribute('data-tprm-q-question'));
      });
      var over = function (event) {
        if (!dragQ || dragQ === row || dragQ.parentNode !== row.parentNode) return;
        event.preventDefault();
        place(dragQ, row, event);
      };
      row.addEventListener('dragenter', over);
      row.addEventListener('dragover', over);
      row.addEventListener('drop', function (event) { if (dragQ) event.preventDefault(); });
      row.addEventListener('dragend', function () {
        row.draggable = false;
        row.classList.remove('is-dragging');
        var moved = dragQ;
        dragQ = null;
        if (!moved || handled || idsOf().join() === start) return;
        var p = new URLSearchParams();
        p.append('section', current);
        idsOf().forEach(function (id) { p.append('order', id); });
        send('/questions/order', p);
      });
    });

    links.forEach(function (link) {
      var key = link.getAttribute('data-tprm-q-section');
      link.addEventListener('dragstart', function (event) {
        dragS = link; start = keysOf().join();
        link.classList.add('is-dragging');
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', key);
      });
      var over = function (event) {
        if (dragS && dragS !== link) { event.preventDefault(); place(dragS, link, event); return; }
        if (dragQ && key !== current) { event.preventDefault(); link.classList.add('is-drop'); }
      };
      link.addEventListener('dragenter', over);
      link.addEventListener('dragover', over);
      link.addEventListener('dragleave', function () { link.classList.remove('is-drop'); });
      link.addEventListener('drop', function (event) {
        event.preventDefault();
        link.classList.remove('is-drop');
        if (!dragQ || key === current) return;
        handled = true;
        var p = new URLSearchParams();
        p.append('bulk', 'move');
        p.append('ids', dragQ.getAttribute('data-tprm-q-question'));
        p.append('to_section', key);
        p.append('s', current);
        send('/questions/bulk', p);
      });
      link.addEventListener('dragend', function () {
        link.classList.remove('is-dragging');
        var moved = dragS;
        dragS = null;
        if (!moved || keysOf().join() === start) return;
        var p = new URLSearchParams();
        keysOf().forEach(function (k) { p.append('order', k); });
        send('/sections/order', p);
      });
    });
  }

  function logoTone(img, bg) {
    try {
      var w = img.naturalWidth || 0;
      var h = img.naturalHeight || 0;
      if (!w || !h) return 'unknown';
      var scale = Math.min(1, 240 / Math.max(w, h));
      var cw = Math.max(1, Math.round(w * scale));
      var ch = Math.max(1, Math.round(h * scale));
      var canvas = document.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      var ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, cw, ch);
      var data = ctx.getImageData(0, 0, cw, ch).data;
      var lum = function (r, g, b) {
        var c = [r, g, b].map(function (v) { v = v / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
        return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
      };
      var n = parseInt(String(bg).slice(1), 16);
      var bl = lum((n >> 16) & 255, (n >> 8) & 255, n & 255);
      var total = 0;
      var solid = 0;
      var legible = 0;
      for (var i = 0; i < data.length; i += 4) {
        total += 1;
        if (data[i + 3] < 128) continue;
        solid += 1;
        var l = lum(data[i], data[i + 1], data[i + 2]);
        if ((Math.max(l, bl) + 0.05) / (Math.min(l, bl) + 0.05) >= 3) legible += 1;
      }
      if (!total || !solid) return 'unknown';
      if (solid / total > 0.9) return 'opaque';
      return legible / solid >= 0.7 ? 'ok' : 'poor';
    } catch (e) {
      return 'unknown';
    }
  }

  function showVerdict(el, tone) {
    var poor = el.getAttribute('data-poor-text') || '';
    var ok = el.getAttribute('data-ok-text') || '';
    if (tone === 'light') { el.textContent = el.getAttribute('data-light-text') || ok; el.hidden = !el.textContent; return; }
    if (tone === 'poor') { el.textContent = poor; el.hidden = !poor; return; }
    if (tone === 'ok' || tone === 'opaque') { el.textContent = ok; el.hidden = !ok; return; }
    el.hidden = true;
  }

  function initLogoPreview(input) {
    if (input.getAttribute('data-logo-ready')) return;
    input.setAttribute('data-logo-ready', '1');
    var key = input.getAttribute('data-logo-input');
    var all = function (sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); };
    input.addEventListener('change', function () {
      var file = input.files && input.files[0];
      if (!file || !window.FileReader) return;
      var reader = new FileReader();
      reader.onload = function () {
        var url = String(reader.result || '');
        if (!/^data:image\/(png|jpeg|svg\+xml);/.test(url)) return;
        all('[data-logo-file="' + key + '"]').forEach(function (el) { el.textContent = file.name + ' · ' + Math.max(1, Math.round(file.size / 1024)) + ' KB (not saved yet)'; });
        all('[data-logo-fallback="' + key + '"]').forEach(function (el) { el.hidden = true; });
        var targets = all('[data-logo-img="' + key + '"]').concat(all('[data-logo-img-also="' + key + '"]').filter(function (img) {
          return img.getAttribute('data-logo-follow') === key;
        }));
        targets.forEach(function (img) {
          img.onload = function () {
            var chip = img.closest('[data-logo-chip]');
            if (!chip) {
              all('[data-logo-check="' + key + '"]').forEach(function (el) { showVerdict(el, logoTone(img, el.getAttribute('data-bg') || '#ffffff')); });
              return;
            }
            chip.hidden = false;
            var dark = logoTone(img, '#1d1d1b');
            var light = key === 'white' && dark !== 'ok';
            chip.classList.toggle('is-light', light);
            all('[data-logo-check-chip]').forEach(function (el) { showVerdict(el, light ? 'light' : dark === 'poor' ? 'poor' : 'ok'); });
          };
          img.src = url;
          img.hidden = false;
        });
        if (key === 'dark') all('[data-logo-img-also="white"]').forEach(function (img) { img.removeAttribute('data-logo-follow'); });
      };
      reader.readAsDataURL(file);
    });
  }

  function welcomeParts(text, values) {
    var filled = String(text || '').replace(/\r\n?/g, '\n').replace(/\{(client|firm)\}/g, function (m, k) { return values[k] || ''; });
    var blocks = [];
    filled.split(/\n\s*\n/).forEach(function (para) {
      var current = null;
      para.split('\n').forEach(function (line) {
        var item = /^\s*- +(.*)$/.exec(line);
        var list = !!item;
        var body = (list ? item[1] : line).trim();
        if (!body) return;
        if (!current || current.list !== list) { current = { list: list, lines: [] }; blocks.push(current); }
        current.lines.push(body);
      });
    });
    var cost = function (l) { return Math.max(1, Math.ceil(l.length / 80)); };
    var total = blocks.reduce(function (n, b) { return n + b.lines.reduce(function (m, l) { return m + cost(l); }, 0); }, 0);
    if (total <= 5) return { lead: blocks, more: [] };
    var budget = 4;
    var lead = [];
    var more = [];
    blocks.forEach(function (b) {
      if (budget <= 0) { more.push(b); return; }
      var keep = [];
      var rest = [];
      b.lines.forEach(function (line) {
        if (budget <= 0) { rest.push(line); return; }
        var c = cost(line);
        if (c <= budget) { keep.push(line); budget -= c; return; }
        if (c <= budget + 1) { keep.push(line); budget = 0; return; }
        if (lead.length || keep.length) { rest.push(line); budget = 0; return; }
        var limit = Math.max(20, budget * 80);
        var head = line.slice(0, limit);
        var sentence = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '));
        var at = sentence > limit / 2 ? sentence + 1 : head.lastIndexOf(' ') > limit / 2 ? head.lastIndexOf(' ') : limit;
        if (line.slice(0, at).trim()) keep.push(line.slice(0, at).trim());
        if (line.slice(at).trim()) rest.push(line.slice(at).trim());
        budget = 0;
      });
      if (keep.length) lead.push({ list: b.list, lines: keep });
      if (rest.length) more.push({ list: b.list, lines: rest });
    });
    return more.length ? { lead: lead, more: more } : { lead: blocks, more: [] };
  }
  function welcomeNodes(target, blocks) {
    blocks.forEach(function (b) {
      var el = document.createElement(b.list ? 'ul' : 'p');
      b.lines.forEach(function (line, i) {
        if (b.list) { var li = document.createElement('li'); li.textContent = line; el.appendChild(li); return; }
        if (i) el.appendChild(document.createElement('br'));
        el.appendChild(document.createTextNode(line));
      });
      target.appendChild(el);
    });
  }
  function initWelcome(area) {
    var form = area.form;
    var live = form && form.querySelector('[data-tprm-welcome-live]');
    if (!live || area.getAttribute('data-welcome-ready')) return;
    area.setAttribute('data-welcome-ready', '1');
    var saved = form.querySelector('[data-tprm-welcome-saved]');
    var values = { client: area.getAttribute('data-welcome-client') || '', firm: area.getAttribute('data-welcome-firm') || '' };
    function draw() {
      var mode = form.querySelector('input[name="welcome_mode"]:checked');
      var useDefault = mode && mode.value === 'default';
      var parts = welcomeParts(useDefault ? area.getAttribute('data-welcome-default') : area.value, values);
      if (!parts.lead.length && useDefault === false && area.getAttribute('data-welcome-default')) parts = welcomeParts(area.getAttribute('data-welcome-default'), values);
      live.textContent = '';
      if (!parts.lead.length) {
        var none = document.createElement('p');
        none.className = 'meta';
        none.textContent = 'No message: suppliers see the Overview without one.';
        live.appendChild(none);
      } else {
        var box = document.createElement('div');
        box.className = 'vq-welcome';
        welcomeNodes(box, parts.lead);
        if (parts.more.length) {
          var details = document.createElement('details');
          details.className = 'vq-welcome-more';
          var summary = document.createElement('summary');
          summary.className = 'vq-welcome-toggle';
          summary.innerHTML = '<span class="vq-welcome-show">Show more</span><span class="vq-welcome-hide">Show less</span>';
          details.appendChild(summary);
          welcomeNodes(details, parts.more);
          box.appendChild(details);
        }
        live.appendChild(box);
      }
      live.hidden = false;
      if (saved) saved.hidden = true;
    }
    area.addEventListener('input', draw);
    form.addEventListener('change', draw);
  }

  function initPage() {
    if (restore()) return;
    Array.prototype.forEach.call(document.querySelectorAll('[data-tprm-welcome-text]'), initWelcome);
    Array.prototype.forEach.call(document.querySelectorAll('[data-logo-input]'), initLogoPreview);
    window.appPageToast = null;
    Array.prototype.forEach.call(document.querySelectorAll('[data-tp-list]'), initList);
    Array.prototype.forEach.call(document.querySelectorAll('[data-tp-file]'), initFile);
    Array.prototype.forEach.call(document.querySelectorAll('[data-tprm-answer-table]'), initAnswerTable);
    initUnsaved();
    initEmailEditor();
    initQuestionEditor();
    initBuilder();
    initHome(document.querySelector('[data-tprm-home]'));
    initRegister(document.querySelector('[data-tprm-register]'));
    initConditions(document.querySelector('[data-tprm-conditions-page]'));
    initAddForm(document.querySelector('[data-tprm-add-form]'));
    initProfile(document.querySelector('[data-tprm-profile]'));
  }

  function initProfile(root) {
    if (!root || root.getAttribute('data-tprm-profile-ready')) return;
    root.setAttribute('data-tprm-profile-ready', '1');
    var box = root.querySelector('[data-tprm-profile-preview]');
    var lines = root.querySelector('[data-tprm-profile-lines]');
    var none = root.querySelector('[data-tprm-profile-none]');
    var state = root.querySelector('[data-tprm-profile-state]');
    if (!box || !lines || !none) return;
    var input = function (k) { return root.querySelector('[data-tprm-profile-' + k + ']'); };
    var line = function (k) { return lines.querySelector('[data-tprm-profile-line="' + k + '"]'); };
    var clean = function (v) { return String(v || '').replace(/\s+/g, ' ').trim(); };
    var account = box.getAttribute('data-account-name') || '';
    function update() {
      var v = { name: clean(input('name') && input('name').value), title: clean(input('title') && input('title').value), phone: clean(input('phone') && input('phone').value) };
      var any = !!(v.name || v.title || v.phone);
      var shown = { name: any ? (v.name || account) : '', title: v.title, phone: v.phone };
      ['name', 'title', 'phone'].forEach(function (k) {
        var el = line(k);
        if (!el) return;
        el.textContent = shown[k];
        el.hidden = !shown[k];
      });
      lines.hidden = !any;
      none.hidden = any;
    }
    ['name', 'title', 'phone'].forEach(function (k) {
      var el = input(k);
      if (!el) return;
      el.addEventListener('input', function () {
        update();
        if (state) state.textContent = 'Not saved yet.';
      });
    });
  }

  function initAddForm(root) {
    if (!root || root.getAttribute('data-tprm-add-ready')) return;
    root.setAttribute('data-tprm-add-ready', '1');
    var input = root.querySelector('#tp-name');
    var list = root.querySelector('[data-tprm-add-similar]');
    var note = root.querySelector('[data-tprm-add-similar-note]');
    var data = root.querySelector('[data-tprm-add-names]');
    if (!input || !list || !note || !data) return;
    var names = [];
    try { names = JSON.parse(data.textContent || '[]'); } catch (_) { names = []; }
    var fold = function (s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim(); };
    var href = root.querySelector('.rg-crumbs a + span + a');
    var base = href ? href.getAttribute('href') : '';
    function show() {
      var q = fold(input.value);
      var words = q.split(' ').filter(function (w) { return w.length > 1; });
      var hits = q.length < 3 ? [] : names.filter(function (n) {
        var f = fold(n.name);
        return f.indexOf(q) >= 0 || q.indexOf(f) >= 0 || words.some(function (w) { return w.length > 3 && f.split(' ').indexOf(w) >= 0; });
      }).slice(0, 6);
      list.textContent = '';
      hits.forEach(function (n) {
        var li = document.createElement('li');
        var a = document.createElement('a');
        a.href = base + '/third-parties/' + n.id;
        a.target = '_blank';
        a.rel = 'noopener';
        a.textContent = n.name;
        li.appendChild(a);
        list.appendChild(li);
      });
      list.hidden = !hits.length;
      note.hidden = !hits.length;
    }
    input.addEventListener('input', show);
    show();
  }

  function initConditions(root) {
    if (!root || root.getAttribute('data-tprm-conditions-ready')) return;
    root.setAttribute('data-tprm-conditions-ready', '1');
    var filters = root.querySelector('[data-tprm-cl-filters]');
    if (!filters) return;
    var apply = filters.querySelector('[data-tprm-cl-apply]');
    if (apply) apply.hidden = true;
    Array.prototype.forEach.call(filters.querySelectorAll('[data-tprm-cl-filter]'), function (el) {
      el.addEventListener('change', function () { if (window.AppPageLoader) window.AppPageLoader.show(); filters.submit(); });
    });
  }

  function initRegister(root) {
    if (!root || root.getAttribute('data-tprm-register-ready')) return;
    root.setAttribute('data-tprm-register-ready', '1');
    var filters = root.querySelector('[data-tprm-reg-filters]');
    if (filters) {
      var apply = filters.querySelector('[data-tprm-reg-apply]');
      if (apply) apply.hidden = true;
      Array.prototype.forEach.call(filters.querySelectorAll('[data-tprm-reg-filter]'), function (sel) {
        sel.addEventListener('change', function () { if (window.AppPageLoader) window.AppPageLoader.show(); filters.submit(); });
      });
    }
    var form = root.querySelector('[data-tprm-reg-bulk]');
    if (!form) return;
    var ticks = Array.prototype.slice.call(root.querySelectorAll('[data-tprm-bulk-tick]')).filter(function (t) { return !t.disabled; });
    var all = form.querySelector('[data-tprm-reg-tick-all]');
    var wrap = form.querySelector('[data-tprm-tick-all-wrap]');
    var text = form.querySelector('[data-tprm-reg-selected]');
    var buttons = Array.prototype.slice.call(form.querySelectorAll('button[type="submit"]'));
    var first = text ? text.textContent : '';
    function update() {
      var n = ticks.filter(function (t) { return t.checked; }).length;
      if (all) { all.checked = n > 0 && n === ticks.length; all.indeterminate = n > 0 && n < ticks.length; }
      buttons.forEach(function (b) { b.disabled = !n; });
      if (!text) return;
      if (!n) { text.textContent = first; return; }
      text.textContent = '';
      var b = document.createElement('b');
      b.textContent = n + ' selected';
      text.appendChild(b);
    }
    if (wrap && all && ticks.length) {
      wrap.hidden = false;
      all.addEventListener('change', function () { ticks.forEach(function (t) { t.checked = all.checked; }); update(); });
    }
    ticks.forEach(function (t) { t.addEventListener('change', update); });
    update();
  }

  function initHome(root) {
    if (!root || root.getAttribute('data-tprm-home-ready')) return;
    root.setAttribute('data-tprm-home-ready', '1');
    var kind = root.querySelector('[data-tprm-needs-kind]');
    var show = root.querySelector('[data-tprm-needs-show]');
    if (kind && show) {
      show.hidden = true;
      kind.addEventListener('change', function () { kind.form.submit(); });
    }
    var form = root.querySelector('[data-tprm-links-form]');
    if (!form) return;
    var ticks = Array.prototype.slice.call(root.querySelectorAll('[data-tprm-link-tick]'));
    var all = form.querySelector('[data-tprm-tick-all]');
    var wrap = form.querySelector('[data-tprm-tick-all-wrap]');
    var text = form.querySelector('[data-tprm-selected]');
    var remind = form.querySelector('[data-tprm-remind-selected]');
    var extend = form.querySelector('[data-tprm-extend-selected]');
    var first = text ? text.textContent : '';
    function update() {
      var on = ticks.filter(function (t) { return t.checked; });
      var n = on.length;
      if (all) { all.checked = n > 0 && n === ticks.length; all.indeterminate = n > 0 && n < ticks.length; }
      if (remind) { remind.textContent = n ? 'Remind ' + n + ' supplier' + (n === 1 ? '' : 's') : 'Remind suppliers'; remind.disabled = !n; }
      if (extend) extend.disabled = !n;
      if (!text) return;
      if (!n) { text.textContent = first; return; }
      var ends = on.map(function (t) { return t.getAttribute('data-ends') || ''; }).filter(Boolean);
      var same = ends.length === n && ends.every(function (e) { return e === ends[0]; });
      text.textContent = '';
      var b = document.createElement('b');
      b.textContent = n + ' selected';
      text.appendChild(b);
      text.appendChild(document.createTextNode(same
        ? ' · ' + n + ' questionnaire link' + (n === 1 ? ' ends ' : 's end ') + ends[0]
        : (ends.length ? ' · the first link ends ' + on.slice().sort(function (x, y) { return String(x.getAttribute('data-end')).localeCompare(String(y.getAttribute('data-end'))); })[0].getAttribute('data-ends') : '')));
    }
    if (wrap && all) {
      wrap.hidden = false;
      all.addEventListener('change', function () { ticks.forEach(function (t) { t.checked = all.checked; }); update(); });
    }
    ticks.forEach(function (t) { t.addEventListener('change', update); });
    update();
  }
  initPage();
  document.addEventListener('app:page-swapped', initPage);
})();
