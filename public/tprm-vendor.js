(function () {
  'use strict';

  function sizeText(n) {
    if (n < 1024) return n + ' bytes';
    if (n < 1048576) return Math.round(n / 1024) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  function noteFor(input) {
    var note = document.createElement('p');
    note.className = 'vq-file-note';
    note.setAttribute('aria-live', 'polite');
    input.insertAdjacentElement('afterend', note);
    return note;
  }

  function describe(input, note) {
    var files = Array.prototype.slice.call(input.files || []);
    note.textContent = files.map(function (f) { return f.name + ', ' + sizeText(f.size); }).join('; ');
  }

  var notes = new Map();
  Array.prototype.forEach.call(document.querySelectorAll('input.vq-file-input[type="file"]'), function (input) {
    var note = noteFor(input);
    notes.set(input, note);
    input.addEventListener('change', function () { describe(input, note); });
  });

  var watched = new Set();
  notes.forEach(function (note, input) {
    var form = input.form;
    if (!form || watched.has(form) || typeof FormData === 'undefined') return;
    watched.add(form);
    form.addEventListener('submit', function (event) {
      var inputs = Array.prototype.filter.call(form.elements, function (el) { return el.type === 'file' && el.files && el.files.length; });
      if (event.defaultPrevented || !inputs.length) return;
      event.preventDefault();
      var data = new FormData(form);
      if (event.submitter && event.submitter.name) data.append(event.submitter.name, event.submitter.value);
      var shown = notes.get(inputs[0]);
      var targetUrl = (event.submitter && event.submitter.formAction) || form.action;
      var xhr = new XMLHttpRequest();
      xhr.open('POST', targetUrl);
      xhr.timeout = 150000;
      xhr.upload.addEventListener('progress', function (e) {
        if (e.lengthComputable && e.loaded < e.total) shown.textContent = 'Uploading, ' + Math.round((e.loaded / e.total) * 100) + '%';
      });
      xhr.upload.addEventListener('load', function () {
        shown.textContent = 'Uploaded. Checking the file, this can take a moment.';
      });
      xhr.addEventListener('timeout', function () {
        shown.textContent = 'The server did not answer in time. Reload the page to see whether the file was saved, then try again if it was not.';
      });
      xhr.addEventListener('load', function () {
        var posted = new URL(targetUrl, location.href).href.split('#')[0];
        if (xhr.status < 400 && xhr.responseURL && xhr.responseURL.split('#')[0] !== posted) { location.assign(xhr.responseURL); return; }
        document.open(); document.write(xhr.responseText); document.close();
      });
      xhr.addEventListener('error', function () {
        shown.textContent = 'The upload did not reach the server. Nothing was saved: check the connection and try again.';
      });
      shown.textContent = 'Uploading, 0%';
      xhr.send(data);
    });
  });

  function domAnswer(qid) {
    var picked = Array.prototype.filter.call(document.querySelectorAll('input[name="r[' + qid + ']"]'), function (r) { return r.checked; })[0];
    if (picked) return { response: picked.value, fields: null };
    var vals = Array.prototype.filter.call(document.querySelectorAll('[name="f[' + qid + '][value]"], [name="f[' + qid + '][value][]"]'), function (el) {
      return el.type === 'radio' || el.type === 'checkbox' ? el.checked : true;
    }).map(function (el) { return String(el.value || '').trim(); }).filter(Boolean);
    return vals.length ? { response: 'value', fields: { value: vals.join('; ') } } : null;
  }
  function conditionMet(c, a) {
    var answered = !!(a && a.response);
    if (c.op === 'answered') return answered;
    if (c.op === 'not_answered') return !answered;
    if (!answered) return false;
    var value = a.response === 'value' ? String((a.fields || {}).value || '') : String(a.response);
    var list = value.split(/;\s*/).map(function (x) { return x.trim(); }).filter(Boolean);
    var want = String(c.value || '').trim();
    if (c.op === 'is') return value === want || (list.length > 1 && list.indexOf(want) >= 0);
    if (c.op === 'is_not') return !(value === want || list.indexOf(want) >= 0);
    if (c.op === 'includes') return list.indexOf(want) >= 0;
    var n = Number(value.replace(',', '.')), m = Number(want.replace(',', '.'));
    if (isNaN(n) || isNaN(m)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(value) && /^\d{4}-\d{2}-\d{2}$/.test(want)) return c.op === 'more_than' ? value > want : value < want;
      return false;
    }
    return c.op === 'more_than' ? n > m : n < m;
  }
  var ruleBoxes = Array.prototype.filter.call(document.querySelectorAll('[data-vendor-followup-rule]'), function (box) {
    try { box._rule = JSON.parse(box.getAttribute('data-vendor-followup-rule')); } catch (_) { return false; }
    return !!box._rule && box._rule.conditions.every(function (c) { return !!document.querySelector('[data-vendor-question="' + c.question + '"]'); });
  });
  function syncRules() {
    ruleBoxes.forEach(function (box) {
      var results = box._rule.conditions.map(function (c) { return conditionMet(c, domAnswer(c.question)); });
      var parentBox = document.querySelector('[data-vendor-question="' + box.getAttribute('data-vendor-followup-of') + '"]');
      box.hidden = !!(parentBox && parentBox.hidden) || !(box._rule.mode === 'any' ? results.some(Boolean) : results.every(Boolean));
    });
  }
  if (ruleBoxes.length) {
    document.addEventListener('change', syncRules);
    document.addEventListener('input', syncRules);
    syncRules();
  }

  Array.prototype.forEach.call(document.querySelectorAll('[data-vendor-followup-of][data-vendor-followup-when]'), function (box) {
    var parent = box.getAttribute('data-vendor-followup-of');
    var when = box.getAttribute('data-vendor-followup-when');
    var radios = document.querySelectorAll('input[name="r[' + parent + ']"]');
    function sync() {
      var picked = Array.prototype.filter.call(radios, function (r) { return r.checked; })[0];
      box.hidden = !(picked && picked.value === when);
    }
    Array.prototype.forEach.call(radios, function (r) { r.addEventListener('change', sync); });
    if (radios.length) sync();
  });

  (function () {
    var forms = Array.prototype.slice.call(document.querySelectorAll('form[data-vendor-answer-form]'));
    if (!forms.length) return;
    var dirty = forms.some(function (form) { return form.hasAttribute('data-vendor-unsaved'); });
    var leaving = false;
    var timer = null;
    var statusEl = document.querySelector('[data-vendor-autosave-status]');
    function serializeNonFile(form) {
      var params = new URLSearchParams();
      Array.prototype.forEach.call(form.elements, function (el) {
        if (!el.name || el.disabled || el.type === 'file' || el.type === 'submit' || el.type === 'button') return;
        if ((el.type === 'checkbox' || el.type === 'radio') && !el.checked) return;
        params.append(el.name, el.value);
      });
      return params.toString();
    }
    function runAutosave(form) {
      if (leaving || typeof fetch === 'undefined') return;
      var url = form.action.replace(/\/save(?:[?#].*)?$/, '/save.json');
      if (url === form.action) return;
      if (statusEl) statusEl.textContent = 'Saving your answers...';
      fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: serializeNonFile(form),
      }).then(function (r) { return r.ok ? r.json() : null; }).then(function (data) {
        if (data && data.ok) {
          dirty = false;
          if (statusEl) statusEl.textContent = 'All typed answers saved.';
        } else if (statusEl) {
          statusEl.textContent = 'Some answers are not saved yet. Use Next section or Save and exit.';
        }
      }).catch(function () {
        if (statusEl) statusEl.textContent = 'Could not autosave right now. Keep this tab open and save when ready.';
      });
    }
    function schedule(form, target) {
      dirty = true;
      if (target && target.type === 'file') return;
      if (timer && typeof clearTimeout === 'function') clearTimeout(timer);
      if (typeof setTimeout === 'function') timer = setTimeout(function () { runAutosave(form); }, 1000);
    }
    forms.forEach(function (form) {
      form.addEventListener('input', function (e) { schedule(form, e.target); });
      form.addEventListener('change', function (e) { schedule(form, e.target); });
      form.addEventListener('submit', function () { leaving = true; if (timer && typeof clearTimeout === 'function') clearTimeout(timer); });
    });
    window.addEventListener('pageshow', function () { leaving = false; });
    window.addEventListener('beforeunload', function (event) {
      if (dirty && !leaving) { event.preventDefault(); event.returnValue = ''; }
    });
  })();

  (function () {
    var clarForm = document.querySelector('form[data-vendor-clarifications-form]');
    if (!clarForm || typeof sessionStorage === 'undefined') return;
    var inputs = Array.prototype.slice.call(clarForm.querySelectorAll('[data-vendor-clarification-input]'));
    inputs.forEach(function (el) {
      var key = 'vq_clar_' + location.pathname + '_' + el.getAttribute('data-vendor-clarification-input');
      if (!el.value) {
        try { var saved = sessionStorage.getItem(key); if (saved) el.value = saved; } catch (_) {}
      }
      el.addEventListener('input', function () {
        try { if (el.value) sessionStorage.setItem(key, el.value); else sessionStorage.removeItem(key); } catch (_) {}
      });
    });
    clarForm.addEventListener('submit', function (event) {
      var btn = event.submitter;
      var box = btn ? btn.closest('[data-vendor-clarification]') : null;
      if (!box) return;
      var id = box.getAttribute('data-vendor-clarification');
      try { sessionStorage.removeItem('vq_clar_' + location.pathname + '_' + id); } catch (_) {}
    });
  })();

  (function () {
    var link = document.querySelector('a[data-vendor-next-unanswered]');
    var form = document.querySelector('form[data-vendor-answer-form]');
    if (!link || !form) return;
    function isEmpty(box) {
      var id = box.getAttribute('data-vendor-question');
      var fields = Array.prototype.filter.call(form.elements, function (el) {
        var n = el.name || '';
        return n === 'r[' + id + ']' || n === 't[' + id + ']' || n.indexOf('f[' + id + ']') === 0;
      });
      if (!fields.length) return false;
      return !fields.some(function (el) {
        if (el.type === 'radio' || el.type === 'checkbox') return el.checked;
        if (el.type === 'hidden') return false;
        return String(el.value || '').trim() !== '';
      });
    }
    link.addEventListener('click', function (event) {
      var boxes = Array.prototype.filter.call(document.querySelectorAll('[data-vendor-question]'), function (b) { return !b.hidden && !b.querySelector('[data-vendor-optional]'); });
      var open = boxes.filter(isEmpty);
      var later = link.getAttribute('data-vendor-next-later');
      if (!open.length) {
        if (!later) return;
        event.preventDefault();
        var go = document.createElement('button');
        go.type = 'submit'; go.name = 'go'; go.value = 'q:' + later; go.hidden = true; go.formNoValidate = true;
        form.appendChild(go);
        go.click();
        return;
      }
      var after = open.filter(function (b) { return b.getBoundingClientRect().top > 24; })[0] || open[0];
      event.preventDefault();
      after.scrollIntoView({ block: 'start' });
      var first = after.querySelector('input:not([type="hidden"]), textarea, select');
      if (first) first.focus({ preventScroll: true });
      if (history.replaceState) history.replaceState(null, '', '#' + after.id);
    });
  })();

  Array.prototype.forEach.call(document.querySelectorAll('[data-vendor-jump]'), function (box) {
    var select = box.querySelector('select');
    var go = box.querySelector('[data-vendor-jump-go]');
    if (!select || !go) return;
    box.classList.add('js-jump');
    select.addEventListener('change', function () { go.click(); });
  });
  function fitSide() {
    var side = document.querySelector('[data-vq-side-scroll]');
    if (!side || getComputedStyle(side).position !== 'sticky') return;
    var bar = document.querySelector('.vq-footbar');
    var below = bar ? bar.getBoundingClientRect().height : 0;
    var top = Math.max(side.getBoundingClientRect().top, 0);
    side.style.maxHeight = Math.max(160, window.innerHeight - top - below - 16) + 'px';
  }
  var fitQueued = false;
  function queueFit() {
    if (fitQueued) return;
    fitQueued = true;
    window.requestAnimationFrame(function () { fitQueued = false; fitSide(); });
  }
  fitSide();
  window.addEventListener('scroll', queueFit, { passive: true });
  window.addEventListener('resize', queueFit);

  function revealCurrent() {
    var side = document.querySelector('[data-vq-side-scroll]');
    if (!side || side.scrollHeight <= side.clientHeight + 1) return;
    var current = side.querySelector('[aria-current="page"]') || side.querySelector('.is-current');
    if (!current) return;
    var offset = current.getBoundingClientRect().top - side.getBoundingClientRect().top + side.scrollTop;
    side.scrollTop = Math.max(0, offset - (side.clientHeight - current.offsetHeight) / 2);
  }
  revealCurrent();
})();
