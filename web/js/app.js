/* Outlet CMS — app UI. Plain JS, no build step. */
(function () {
  'use strict';

  var APP_VERSION = '1.8.0';
  var $app = document.getElementById('app');
  var state = { boot: null, outletId: '', lastSync: null, pending: 0, failed: 0, installPrompt: null, impMonth: '', reimbursePrefill: null };

  // ───────────── helpers ─────────────

  function esc(v) {
    return String(v === undefined || v === null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function inr(n) { return '₹' + (Number(n) || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 }); }
  function today() {
    var d = new Date(Date.now() + 330 * 60000); // Asia/Kolkata
    return d.toISOString().slice(0, 10);
  }
  function nowIso() { return new Date().toISOString(); }
  function ago(iso) {
    if (!iso) return 'never';
    var s = Math.round((Date.now() - Date.parse(iso)) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return Math.round(s / 86400) + ' d ago';
  }
  var toastTimer;
  function toast(msg, bad) {
    var t = document.getElementById('toast');
    t.textContent = msg;
    t.className = 'toast' + (bad ? ' bad' : '');
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, bad ? 6000 : 3000);
  }
  function role() { return state.boot ? state.boot.user.role : ''; }
  function isAdmin() { return role() === 'ADMIN'; }
  function isManager() { return role() === 'ADMIN' || role() === 'MANAGER'; }
  function outlet() {
    var list = state.boot ? state.boot.outlets : [];
    return list.filter(function (o) { return o.id === state.outletId; })[0] || null;
  }
  function activeOutlets() { return (state.boot ? state.boot.outlets : []).filter(function (o) { return o.active; }); }
  function listFor(type) {
    var oid = state.outletId;
    return ((state.boot && state.boot.lists[type]) || [])
      .filter(function (l) { return l.active && (!l.outletId || l.outletId === oid); })
      .map(function (l) { return l.value; })
      .filter(function (v, i, a) { return a.indexOf(v) === i; })
      .sort(function (a, b) { return a.localeCompare(b); });
  }
  function header(title, opts) {
    opts = opts || {};
    var o = outlet();
    var picker = '';
    if (opts.outletPicker && activeOutlets().length > 1) {
      picker = '<select id="outletPick" aria-label="Outlet">' + activeOutlets().map(function (x) {
        return '<option value="' + esc(x.id) + '"' + (x.id === state.outletId ? ' selected' : '') + '>' + esc(x.name) + '</option>';
      }).join('') + '</select>';
    }
    return '<header class="top">' + (opts.back ? '<a class="back" href="' + opts.back + '" aria-label="Back">‹</a>' : '') +
      '<h1>' + esc(title) + (opts.sub !== false && o ? '<small>' + esc(o.name) + '</small>' : '') + '</h1>' + picker + '</header>';
  }
  function bindOutletPicker() {
    var sel = document.getElementById('outletPick');
    if (sel) sel.onchange = function () { setOutlet(sel.value); render(); };
  }
  function setOutlet(id) {
    state.outletId = id;
    OM.db.put('kv', id, 'outletId');
  }
  function busy(btn, on, label) {
    btn.disabled = on;
    if (on) { btn.dataset.label = btn.textContent; btn.textContent = label || 'Please wait…'; }
    else if (btn.dataset.label) btn.textContent = btn.dataset.label;
  }
  function isStandalone() {
    return (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
  }
  /** Card that puts the app on the home screen as a real app (opens full-screen, not in the browser). */
  function installCard() {
    if (isStandalone()) return '';
    var ua = navigator.userAgent;
    var body;
    if (state.installPrompt) {
      body = '<p class="muted">Opens full-screen like a normal app and works offline.</p><button class="btn accent" id="installNow">⬇ Install Outlet CMS</button>';
    } else if (/iphone|ipad/i.test(ua)) {
      body = '<p class="muted">In Safari tap <b>Share ⎋</b>, then <b>Add to Home Screen</b>.</p>';
    } else if (/android/i.test(ua)) {
      body = '<p class="muted">In Chrome tap <b>⋮</b> (top right), then <b>Install app</b>. ' +
        'If you added it before from an old link and it opens in the browser, delete that icon and install again from here.</p>';
    } else {
      return '';
    }
    return '<div class="card install"><h2>📲 Install the app</h2>' + body + '</div>';
  }
  function bindInstall() {
    var b = document.getElementById('installNow');
    if (b) b.onclick = function () {
      var p = state.installPrompt;
      if (!p) return;
      p.prompt();
      p.userChoice.then(function (c) { if (c.outcome === 'accepted') { state.installPrompt = null; rerenderIfLive(); } });
    };
  }
  function apiError(err) {
    if (err instanceof OM.api.ApiError && err.code === 'AUTH') { logout(true); return; }
    toast(err.message || String(err), true);
  }

  // ───────────── read cache: show the saved copy at once, ask the server only when it may be out of date ─────────────

  /** A saved read younger than this, with no write since, is shown without calling the server (each call is 1–3 s). */
  var FRESH_MS = 60000;
  /** Calls that only read. Any other successful call changes data, so every saved read becomes out of date. */
  var READ_ACTIONS = { bootstrap: 1, history: 1, imprest: 1, accounts: 1, getRecord: 1, stock: 1, stockItems: 1, listUsers: 1, photosPdf: 1, login: 1, buildImprestSheet: 1,
    dashboard: 1, pdfDays: 1, openPdf: 1, clientError: 1 };
  state.dirtyAt = Date.now();   // copies saved before this app start are always refreshed once
  function markDirty() { state.dirtyAt = Date.now(); }
  function isFresh(cached) {
    if (!cached || !cached.fetchedAt) return false;
    var at = Date.parse(cached.fetchedAt);
    return at > state.dirtyAt && Date.now() - at < FRESH_MS;
  }
  (function () {
    var raw = OM.api.call;
    OM.api.call = function (action) {
      var p = raw.apply(null, arguments);
      if (!READ_ACTIONS[action]) p.then(markDirty, function () {});
      return p;
    };
  })();

  /** Grey placeholder rows while a screen loads (keeps the layout from jumping). */
  function skeleton(rows) {
    var h = '';
    for (var i = 0; i < (rows || 4); i++) h += '<div class="sk-row"><div class="sk-main"><i class="sk w60"></i><i class="sk w90"></i></div><i class="sk w20"></i></div>';
    return '<div class="card" aria-busy="true" aria-label="Loading">' + h + '</div>';
  }
  /** "Updated 2 min ago" line under a list; says so plainly when it is an old copy. */
  function freshNote(at, stale, offline) {
    if (stale) return '<p class="fresh muted center"><span class="dot dot-warn"></span>Saved copy · refreshing…</p>';
    if (offline) return '<p class="fresh muted center"><span class="dot dot-bad"></span>Saved copy from ' + esc(ago(at)) + ' · could not refresh</p>';
    return '<p class="fresh muted center"><span class="dot dot-ok"></span>Updated ' + esc(ago(at)) + '</p>';
  }
  /** Error card with a Try again button. */
  function loadError(msg, hint, retryId) {
    return '<div class="card empty"><div class="empty-ic">⚠</div><p>' + esc(msg) + '</p>' + (hint ? '<p class="muted">' + esc(hint) + '</p>' : '') +
      '<button type="button" class="btn light" id="' + retryId + '">↻ Try again</button></div>';
  }

  // ───────────── photo capture + compression ─────────────

  /** Shrinks a photo to ≤1600px JPEG (~150–400 KB) so it uploads fast on slow internet. Always settles. */
  function compress(file) {
    return OM.photo.decode(file, 1600).then(function (c) {
      var w = c.width, h = c.height;
      return OM.photo.toJpeg(c, 0.72).then(function (b) { return { blob: b, mime: 'image/jpeg', w: w, h: h }; });
    });
  }

  function photoField(key, label, required) {
    return '<label>' + esc(label) + (required ? ' <span class="req">*</span>' : '') + '</label>' +
      '<div class="photo" id="ph-' + key + '"><div class="prev"></div><div class="pick">' +
      '<button type="button" class="btn sm accent" data-cam="' + key + '">📷 Camera</button>' +
      '<button type="button" class="btn sm light" data-gal="' + key + '">🖼 Gallery</button>' +
      '<button type="button" class="btn sm light" data-doc="' + key + '">📄 File / PDF</button></div>' +
      '<input type="file" accept="image/*" capture="environment" data-file-cam="' + key + '">' +
      '<input type="file" accept="image/*" data-file-gal="' + key + '">' +
      '<input type="file" accept="image/*,application/pdf,.pdf" data-file-doc="' + key + '"></div>';
  }

  var MAX_PDF_BYTES = 8 * 1024 * 1024;
  function isPdf(f) { return f.type === 'application/pdf' || /\.pdf$/i.test(f.name || ''); }

  /**
   * Photo buttons of the open form. `ctx`: {type, outletId, before(), busy(on), changed()}.
   * Returns {show(key)} to draw a photo that is already in `photos` (a restored draft).
   */
  function bindPhotos(photos, ctx) {
    var form = document.getElementById('entry'), urls = {}, working = false;
    function box(key) { return form.querySelector('#ph-' + key + ' .prev'); }
    function drop(key) { if (urls[key]) { URL.revokeObjectURL(urls[key]); delete urls[key]; } }
    function show(key, err) {
      var p = photos[key], kb = p ? Math.round(p.blob.size / 1024) + ' KB · ready' : '';
      drop(key);
      if (p && p.mime !== 'application/pdf') urls[key] = URL.createObjectURL(p.blob);
      box(key).innerHTML = (!p ? '' : urls[key] ? '<img src="' + urls[key] + '" alt=""><div class="meta">' + kb + '</div>'
        : '<div class="doc">📄</div><div class="meta">' + esc(p.name || 'document.pdf') + ' · ' + kb + '</div>') +
        (err ? '<div class="err">' + esc(err) + '</div>' : '');
    }
    function use(key, f) {
      if (working) return;
      if (isPdf(f) && f.size > MAX_PDF_BYTES) return show(key, 'PDF is too large (max 8 MB).');
      working = true;
      ctx.busy(true);
      drop(key);
      box(key).innerHTML = '<div class="meta">Processing…</div>';
      (isPdf(f) ? readPdf(f) : editPhoto(f)).then(function (p) {
        if (p) photos[key] = p;               // null = crop cancelled: keep what was there
        show(key);
        if (p) ctx.changed();
      }).catch(function (e) { show(key, e.message || 'Could not process the photo. Try again.'); })
        .then(function () { working = false; ctx.busy(false); });
    }
    function onTap(attr, go) {
      form.querySelectorAll('[data-' + attr + ']').forEach(function (b) {
        b.onclick = function () {
          if (working) return;
          ctx.before();
          go(b.dataset[attr], form.querySelector('[data-file-' + attr + '="' + b.dataset[attr] + '"]'));
        };
      });
    }
    var who = { type: ctx.type, outletId: ctx.outletId };
    onTap('cam', function (key, input) {
      OM.camera.take({ title: key === 'voucher' ? 'Voucher photo' : key === 'bill' ? 'Bill photo' : 'Take photo', input: input, type: who.type, outletId: who.outletId })
        .then(function (blob) { if (blob && document.contains(form)) use(key, blob); });
    });
    onTap('gal', function (key, input) { OM.camera.pick(input, who); });
    onTap('doc', function (key, input) { OM.camera.pick(input, who); });
    form.querySelectorAll('input[type=file]').forEach(function (inp) {
      inp.onchange = function () {
        OM.camera.arrived();
        var f = inp.files && inp.files[0];
        inp.value = '';
        if (f) use(inp.dataset.fileCam || inp.dataset.fileGal || inp.dataset.fileDoc, f);
      };
    });
    window.addEventListener('hashchange', function () { Object.keys(urls).forEach(drop); }, { once: true });
    return { show: show };
  }

  /** Copies a picked PDF into memory (≤ 8 MB): Android can take away access to the original file later. */
  function readPdf(f) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve({ blob: new Blob([r.result], { type: 'application/pdf' }), mime: 'application/pdf', name: f.name || '' }); };
      r.onerror = function () { reject(new Error('The PDF could not be read. Download it to the phone first, then pick it again.')); };
      r.readAsArrayBuffer(f);
    });
  }

  /** Photo → crop/rotate screen → small JPEG. Falls back to plain shrinking if the cropper can't run. */
  function editPhoto(f) {
    return OM.crop(f).catch(function (e) {
      if (e && e.unreadable) throw e;        // the file itself is bad: trying again would only fail again
      return compress(f);
    });
  }

  // ───────────── add a missing photo to a saved entry ─────────────

  var KIND_LABEL = { voucher: 'voucher photo', bill: 'bill photo', slip: 'deposit slip', proof: 'proof' };

  /** Button shown on a saved entry whose photo slot is empty. */
  function addPhotoBtn(recordType, recordId, kind, outletId) {
    var k = recordId + '|' + kind;
    if (state.attaching && state.attaching[k]) return '<span class="pill blue">' + esc(KIND_LABEL[kind]) + ' uploading…</span> ';
    return '<button type="button" class="btn sm light addph" data-rt="' + esc(recordType) + '" data-rid="' + esc(recordId) +
      '" data-kind="' + esc(kind) + '" data-oid="' + esc(outletId || '') + '">📎 Add ' + esc(KIND_LABEL[kind]) + '</button> ';
  }

  // ───────────── correct a saved entry (manager / admin only) ─────────────

  var EDIT_LABEL = {
    Date: 'Date', Vendor_Name: 'Vendor', Category: 'Category (optional)', Description: 'Bill description', Amount_INR: 'Amount (₹)',
    Bill_Ref_No: 'Bill ref no.', Payment_Mode: 'Paid by', Booklet_No: 'Booklet voucher no.', Bill_No: 'Bill no.', Note: 'Note',
    Status: 'Status', Cash_Added_For_Banking: 'Cash collected (₹)', Deposit: 'Deposited in bank (₹)', Remarks: 'Remarks',
    Mode: 'Received as', Ref_No: 'Ref / UTR no.', Paid_On: 'Paid on (date)', Pay_Mode: 'Paid by', Pay_Ref: 'Payment ref / voucher no.',
    Platform_Sales: 'Sales by platform (₹)', Cash_Expenses: 'Expenses paid from sales cash (₹)'
  };

  /** "Card ₹1,500 · Swiggy ₹2,500" from the JSON kept in Platform_Sales. */
  function platText(json) {
    var o = {};
    try { o = json ? JSON.parse(json) : {}; } catch (e) { o = {}; }
    return Object.keys(o).map(function (k) { return esc(k) + ' ' + inr(o[k]); }).join(' · ');
  }

  /**
   * Platforms one cafe sells through: its own list when the admin has set one, otherwise the
   * common list. Same rule as platformsFor_ on the server.
   */
  function platformsFor(oid) {
    var rows = ((state.boot && state.boot.lists.PLATFORM) || []).filter(function (l) { return l.active; });
    var mine = rows.filter(function (l) { return l.outletId === oid; });
    var use = mine.length ? mine : rows.filter(function (l) { return !l.outletId; });
    return use.map(function (l) { return l.value; }).filter(function (v, i, a) { return a.indexOf(v) === i; });
  }

  /** A cafe that pays its expenses straight from sales cash (no imprest float). */
  function salesCashCafe(o) { return !!o && o.expenseFrom === 'SALES_CASH'; }

  /** One amount box per platform (the cafe's list + any name already used on this entry). */
  function platInputs(cur, oid) {
    cur = cur || {};
    var names = platformsFor(oid || state.outletId);
    Object.keys(cur).forEach(function (n) { if (names.indexOf(n) === -1) names.push(n); });
    return names.map(function (n) {
      return '<div class="row" style="align-items:center;margin-bottom:6px"><div>' + esc(n) + '</div><div><input data-plat="' + esc(n) +
        '" type="number" inputmode="decimal" step="0.01" min="0" placeholder="0" value="' + esc(cur[n] || '') + '" style="margin:0"></div></div>';
    }).join('');
  }

  /** Reads the platform boxes inside scope into {name: amount}; same JSON as the server keeps (sorted, no zeros). */
  function readPlat(scope) {
    var o = {};
    scope.querySelectorAll('[data-plat]').forEach(function (i) { var v = i.value.trim(); if (v !== '' && Number(v) !== 0) o[i.dataset.plat] = v; });
    var canon = {};
    Object.keys(o).sort().forEach(function (k) { canon[k] = Math.round(Number(o[k]) * 100) / 100; });
    return { values: o, json: Object.keys(canon).length ? JSON.stringify(canon) : '' };
  }

  function payModes() {
    return listFor('PAYMENT_MODE').concat(['Bank transfer', 'Cheque']).filter(function (v, i, a) { return a.indexOf(v) === i; });
  }

  /** Manager / admin: mark a due bill paid, with how it was paid. "Imprest Cash" comes out of the imprest. */
  function payDue(billId, label, after) {
    var ov = document.createElement('div');
    ov.className = 'sheet';
    ov.innerHTML = '<div class="sheet-card edit-card"><h2>Mark bill paid</h2><p class="muted">' + esc(billId) + (label ? ' · ' + esc(label) : '') + '</p>' +
      '<form id="pdF"><label for="pdOn">Paid on</label><input id="pdOn" type="date" max="' + today() + '" value="' + today() + '">' +
      '<label for="pdMode">Paid by</label><select id="pdMode">' + payModes().map(function (m) { return '<option>' + esc(m) + '</option>'; }).join('') + '</select>' +
      '<label for="pdRef">Voucher no. / UTR / cheque no.</label><input id="pdRef" placeholder="optional">' +
      '<p class="muted"><b>Imprest Cash</b> takes the amount out of the imprest on the paid date. UPI / bank do not.</p>' +
      '<div class="err" id="pdErr"></div><button class="btn accent" type="submit">Save — paid</button><button class="btn light" type="button" id="pdX">Close</button></form></div>';
    document.body.appendChild(ov);
    function close() { ov.remove(); }
    ov.addEventListener('click', function (e) { if (e.target === ov) close(); });
    ov.querySelector('#pdX').onclick = close;
    ov.querySelector('#pdF').onsubmit = function (e) {
      e.preventDefault();
      var btn = e.target.querySelector('button[type=submit]');
      busy(btn, true, 'Saving…');
      OM.api.call('markDuePaid', { billId: billId, paidOn: ov.querySelector('#pdOn').value, payMode: ov.querySelector('#pdMode').value,
        payRef: ov.querySelector('#pdRef').value.trim() }).then(function () { close(); toast('Marked paid ✓'); if (after) after(); })
        .catch(function (x) { busy(btn, false); ov.querySelector('#pdErr').textContent = x.message; });
    };
  }

  function editBtn(kind, id) {
    if (!isManager()) return '';
    return '<button type="button" class="btn sm light edt" data-ek="' + esc(kind) + '" data-eid="' + esc(id) + '">✏ Edit</button> ';
  }

  function bindEdit(scope, after) {
    (scope || $app).querySelectorAll('.edt').forEach(function (b) {
      b.onclick = function () { openEditor(b.dataset.ek, b.dataset.eid, after); };
    });
  }

  function editInput(k, v, outletId) {
    var id = 'ed_' + k;
    function sel(opts) {
      var vals = opts.map(function (o) { return Array.isArray(o) ? o[0] : o; });
      if (v && vals.indexOf(v) === -1) opts = [v].concat(opts);
      return '<select id="' + id + '">' + opts.map(function (o) {
        var val = Array.isArray(o) ? o[0] : o, lab = Array.isArray(o) ? o[1] : (o || '— None —');
        return '<option value="' + esc(val) + '"' + (String(val) === String(v) ? ' selected' : '') + '>' + esc(lab) + '</option>';
      }).join('') + '</select>';
    }
    var input;
    if (k === 'Platform_Sales') {
      var cur = {};
      try { cur = v ? JSON.parse(v) : {}; } catch (e) { cur = {}; }
      return '<label>' + esc(EDIT_LABEL[k]) + '</label><div id="ed_plat">' + (platInputs(cur, outletId) || '<p class="muted">No platforms in the list.</p>') + '</div>';
    }
    if (k === 'Date' || k === 'Paid_On') input = '<input id="' + id + '" type="date" max="' + today() + '" value="' + esc(v) + '">';
    else if (/Amount|Cash_Added|Cash_Expenses|Deposit/.test(k)) input = '<input id="' + id + '" type="number" inputmode="decimal" step="0.01" min="0" value="' + esc(v) + '">';
    else if (k === 'Category') input = sel([''].concat(listFor('CATEGORY')));
    else if (k === 'Payment_Mode') input = sel(listFor('PAYMENT_MODE'));
    else if (k === 'Pay_Mode') input = sel([''].concat(payModes()));
    else if (k === 'Status') input = sel([['DUE', 'Due (unpaid)'], ['PAID', 'Paid']]);
    else if (k === 'Mode') input = sel(state.boot.reimburseModes || ['From cafe cash', 'Cash', 'Bank transfer', 'UPI', 'Cheque']);
    else if (k === 'Vendor_Name') input = '<input id="' + id + '" list="ed_vendors" value="' + esc(v) + '"><datalist id="ed_vendors">' +
      listFor('VENDOR').map(function (x) { return '<option value="' + esc(x) + '">'; }).join('') + '</datalist>';
    else input = '<input id="' + id + '" value="' + esc(v) + '">';
    return '<label for="' + id + '">' + esc(EDIT_LABEL[k] || k) + '</label>' + input;
  }

  function openEditor(kind, id, after) {
    var ov = document.createElement('div');
    ov.className = 'sheet';
    ov.innerHTML = '<div class="sheet-card edit-card"><h2>Correct entry</h2><p class="muted">' + esc(id) + '</p><div id="edBody">' + skeleton(3) + '</div></div>';
    document.body.appendChild(ov);
    function close() { ov.remove(); }
    ov.addEventListener('click', function (e) { if (e.target === ov) close(); });
    OM.api.call('getRecord', { kind: kind, id: id }).then(function (r) {
      var keys = Object.keys(r.fields);
      var body = ov.querySelector('#edBody');
      body.className = '';
      if (r.cancelled) {
        body.innerHTML = '<div class="banner">Cancelled: ' + esc(r.cancelled) + '</div><button class="btn light" type="button">Close</button>';
        body.querySelector('button').onclick = close;
        return;
      }
      body.innerHTML = '<form id="edF">' + keys.map(function (k) { return editInput(k, r.fields[k], r.outletId); }).join('') +
        '<label for="ed_reason">Why is it being corrected? <span class="req">*</span></label><input id="ed_reason" placeholder="e.g. wrong amount typed" required>' +
        '<div class="err" id="edErr"></div>' +
        '<button class="btn accent" type="submit">Save correction</button><button class="btn light" type="button" id="edX">Close</button>' +
        '<button class="btn danger" type="button" id="edDel" style="margin-top:14px">🗑 Cancel this entry</button>' +
        '<p class="muted center">Every correction or cancel is recorded with your name, the reason, the old and the new value. ' +
        'A cancelled entry stays in the sheet but no longer counts anywhere.</p></form>';
      body.querySelector('#edX').onclick = close;
      body.querySelector('#edDel').onclick = function () {
        var reason = document.getElementById('ed_reason').value.trim();
        var err = document.getElementById('edErr');
        if (!reason) { err.textContent = 'Write why it is being cancelled in the box above (e.g. "entered twice").'; document.getElementById('ed_reason').focus(); return; }
        if (!confirm('Cancel ' + id + '?\n\nIt is taken out of every total, imprest and banking balance. Reason: ' + reason)) return;
        var b = this;
        busy(b, true, 'Cancelling…');
        OM.api.call('cancelRecord', { kind: kind, id: id, reason: reason }).then(function (res) {
          close();
          toast(res.already ? 'Was already cancelled' : 'Cancelled ✓');
          if (after) after();
        }).catch(function (x) { busy(b, false); err.textContent = x.message; });
      };
      body.querySelector('#edF').onsubmit = function (e) {
        e.preventDefault();
        var changes = {};
        keys.forEach(function (k) {
          if (k === 'Platform_Sales') {
            var p = readPlat(body.querySelector('#ed_plat'));
            if (p.json !== String(r.fields[k])) changes[k] = p.values;
            return;
          }
          var el = document.getElementById('ed_' + k);
          var v = el.value.trim();
          if (v !== String(r.fields[k])) changes[k] = v;
        });
        var reason = document.getElementById('ed_reason').value.trim();
        var err = document.getElementById('edErr');
        if (!Object.keys(changes).length) { err.textContent = 'Nothing changed.'; return; }
        if (!reason) { err.textContent = 'Write why it is being corrected.'; return; }
        var btn = e.target.querySelector('button[type=submit]');
        busy(btn, true, 'Saving…');
        OM.api.call('editRecord', { kind: kind, id: id, changes: changes, reason: reason }).then(function (res) {
          close();
          toast(res.changed ? 'Corrected ✓' : 'Nothing changed');
          if (after) after();
        }).catch(function (x) { busy(btn, false); err.textContent = x.message; });
      };
    }).catch(function (x) {
      ov.querySelector('#edBody').innerHTML = '<div class="err">' + esc(x.message) + '</div><button class="btn light" type="button">Close</button>';
      ov.querySelector('#edBody button').onclick = close;
    });
  }

  // ───────────── PDF shown inside the app ─────────────

  /**
   * Full-screen PDF overlay, the only place PDFs are made or shown. opts: {wait, after}.
   * Returns {step(label), part(result, label), done(result), finish(), note(label), fail(err, retry), closed()}.
   *   step   what is being made now; the timer runs on it
   *   part   one finished PDF: its Open / Share / Download buttons appear at once, while the next part is made
   *   note   one finished PDF of a long run, listed without keeping the file on the phone
   * While a PDF is being made, Hide (or the phone's Back button) only hides the overlay: the work goes on and a
   * strip above the tabs shows it (pdfStrip). Only Stop, or logging out, ends it.
   */
  var pdfViews = [];
  function pdfWorking() { return pdfViews.some(function (v) { return v.working(); }); }
  /** One line for each PDF in the background: tap to see it. */
  function pdfStrip() {
    var el = document.getElementById('pdfBg'), bg = pdfViews.filter(function (v) { return v.hidden(); });
    var update = upd.waiting && !pdfWorking() && !document.getElementById('loginForm');
    if (!el) {
      if (!bg.length && !update) return;
      el = document.createElement('div');
      el.id = 'pdfBg';
      document.body.appendChild(el);
    }
    document.body.classList.toggle('has-pdfbg', !!bg.length || update);
    if (!bg.length && !update) { el.remove(); return; }
    el.innerHTML = (update ? '<div class="pdfbg-row"><button type="button" data-upd>⬆️ <span>New version ready — tap to update</span></button></div>' : '') + bg.map(function (v, i) {
      return '<div class="pdfbg-row ' + v.state() + '"><button type="button" data-bg="' + i + '">' +
        (v.working() ? '<span class="spin"></span>' : v.state() === 'bad' ? '⚠️ ' : '📄 ') + '<span>' + esc(v.working() ? v.text() : v.state() === 'bad' ? 'PDF not finished — tap to see' : 'PDF ready — tap to open') + '</span></button>' +
        (v.working() ? '' : '<button type="button" data-bgx="' + i + '" aria-label="Dismiss">✕</button>') + '</div>';
    }).join('');
    if (update) el.querySelector('[data-upd]').onclick = updateNow;
    el.querySelectorAll('[data-bg]').forEach(function (b) { b.onclick = function () { bg[Number(b.dataset.bg)].show(); }; });
    el.querySelectorAll('[data-bgx]').forEach(function (b) { b.onclick = function () { bg[Number(b.dataset.bgx)].close(); }; });
  }
  function pdfProgress(title, opts) {
    opts = opts || {};
    var ov = document.createElement('div');
    ov.className = 'pdfv';
    ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true'); ov.setAttribute('aria-label', title);
    ov.innerHTML = '<div class="pdfv-bar"><b>' + esc(title) + '</b><button type="button" class="btn sm light" data-x>▾ Hide</button></div>' +
      '<div class="pdfv-body"><div class="pdfv-list" hidden></div><div class="pdfv-wait" role="status"><div class="spin"></div><p id="pdfT"></p>' +
      '<p class="muted">' + esc(opts.wait || 'Photos are being collected from Drive. Big date ranges take up to a minute. The same PDF opens instantly next time.') + '</p>' +
      '<p class="muted">You can use the app meanwhile. Keep it open until the PDF is ready.</p>' +
      '<div class="pdfv-btns"><button type="button" class="btn accent" data-hide>Continue in background</button><button type="button" class="btn light" data-stop>Stop</button></div></div></div>';
    document.body.appendChild(ov);
    var body = ov.querySelector('.pdfv-body'), list = ov.querySelector('.pdfv-list'), wait = ov.querySelector('.pdfv-wait');
    var t0 = Date.now(), closed = false, label = 'Making PDF…', urls = [], parts = [], working = true, bad = false;
    var xBtn = ov.querySelector('[data-x]');
    function tick() { var el = ov.querySelector('#pdfT'); if (el) el.textContent = label + ' ' + Math.round((Date.now() - t0) / 1000) + ' s'; }
    var timer = setInterval(tick, 500);
    tick();
    var backTo = document.activeElement;
    function onKey(e) { if (e.key === 'Escape' && !ov.hidden) leave(); }
    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', leave);   // the phone's Back button must not leave it over another screen
    xBtn.onclick = leave;
    ov.querySelector('[data-hide]').onclick = leave;
    ov.querySelector('[data-stop]').onclick = close;
    xBtn.focus();
    function setWorking(on, failed) {
      working = on; bad = !!failed;
      xBtn.textContent = on ? '▾ Hide' : '✕ Close';
      wait.hidden = !on;
      if (ov.hidden) pdfStrip();
    }
    function stop(failed) { clearInterval(timer); setWorking(false, failed); }
    /** Hide while it is being made, close when it is finished. */
    function leave() {
      if (closed || ov.hidden) return;
      if (!working) { close(); return; }
      ov.hidden = true;
      if (backTo && document.contains(backTo)) backTo.focus();
      pdfStrip();
    }
    function close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('hashchange', leave);
      ov.remove();
      pdfViews = pdfViews.filter(function (v) { return v !== api; });
      pdfStrip();
      parts = [];
      // A download that was just tapped still reads from the URL for a moment.
      setTimeout(function () { urls.forEach(function (u) { URL.revokeObjectURL(u); }); urls = []; }, 10000);
      if (backTo && document.contains(backTo)) backTo.focus();
      if (opts.after) opts.after();
    }
    function infoOf(r) {
      if (r.note) return r.note;
      var isPart = r.from && r.to && (r.nextOffset || r.offset);   // a part covers only some of the dates asked for
      return (isPart ? r.from + (r.to !== r.from ? ' to ' + r.to : '') + ' · ' : '') + r.photos + ' photos · ' + r.entries + ' entries' + (r.cached ? ' · instant (already made)' : '') +
        (Number(r.failed) > 0 ? ' · ' + r.failed + (Number(r.failed) === 1 ? ' photo' : ' photos') + ' could not be opened' : '') +
        (r.skipped && r.nextOffset === undefined ? ' · ' + r.skipped + ' left out (max 120 — pick fewer days)' : '');
    }
    /** Buttons for one finished file. Phones (Android Chrome) cannot draw a PDF inside a page, so there Open saves and opens it. */
    function buttons(p) {
      if (!p.url) return '<a class="btn accent" target="_blank" rel="noopener" href="' + esc(p.link) + '">Open in Drive</a><p class="muted center">Too big to show here.</p>';
      return '<a class="btn accent" href="' + p.url + '" target="_blank"' + (inline ? '' : ' download="' + esc(p.name) + '"') + '>📂 Open PDF</a>' +
        (canShare(p) ? '<button type="button" class="btn light" data-share="' + p.i + '">📤 Share</button>' : '') +
        '<a class="btn light" href="' + p.url + '" download="' + esc(p.name) + '">⬇ Download</a>';
    }
    var inline = !/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
    function canShare(p) { return !!(navigator.canShare && navigator.canShare({ files: [p.file] })); }
    function bindShare() {
      body.querySelectorAll('[data-share]').forEach(function (b) {
        b.onclick = function () { var p = parts[Number(b.dataset.share)]; navigator.share({ files: [p.file], title: p.name }).catch(function () {}); };
      });
    }
    function addRow(html) {
      list.hidden = false;
      list.insertAdjacentHTML('beforeend', '<div class="card pdfv-part">' + html + '</div>');
    }
    /** A long list was made in parts: also offer them as one file. The parts stay, in case it does not work. */
    function joinParts() {
      var size = parts.reduce(function (s, p) { return s + (p.file ? p.file.size : JOIN_MAX); }, 0);
      if (size > JOIN_MAX) return;       // would push the browser out of memory on a cheap phone
      list.insertAdjacentHTML('afterbegin', '<div class="card pdfv-part" data-join role="status"><p class="muted">Joining the parts into one PDF…</p></div>');
      var card = list.querySelector('[data-join]'), files = parts.map(function (p) { return p.file; });
      joinPdfs(files).then(function (bytes) {
        if (closed) return;
        var p = { i: parts.length, name: files[0].name.replace(/ part \d+(?=\.pdf$)/, '') };
        p.file = new File([bytes], p.name, { type: 'application/pdf' });
        p.url = URL.createObjectURL(p.file);
        urls.push(p.url); parts.push(p);
        card.innerHTML = '<b>All parts in one PDF</b><p class="muted">' + files.length + ' parts joined</p><div class="pdfv-btns">' + buttons(p) + '</div>';
        bindShare();
      }).catch(function () { if (!closed) card.innerHTML = '<p class="muted">Could not join the parts into one PDF. Use the parts below.</p>'; });
    }
    var api = {
      closed: function () { return closed; },
      close: close,
      hidden: function () { return ov.hidden; },
      working: function () { return working; },
      state: function () { return working ? 'busy' : bad ? 'bad' : 'ready'; },
      text: function () { return label; },
      show: function () { if (closed) return; ov.hidden = false; pdfStrip(); xBtn.focus(); },
      step: function (text, sameTimer) { label = text; if (!sameTimer) t0 = Date.now(); tick(); if (ov.hidden) pdfStrip(); },
      part: function (r, name) {
        if (closed) return;
        var p = { i: parts.length, name: r.name || 'photos.pdf', link: r.url, info: infoOf(r) };
        if (r.data || r.file) {
          p.file = new File(r.data ? pdfBytes(r.data) : [r.file], p.name, { type: 'application/pdf' });
          if (r.data) savePdf(r, p.file);
          r.data = null;   // up to 33 MB of text: only the file itself is kept
          p.url = URL.createObjectURL(p.file);
          urls.push(p.url);
        }
        parts.push(p);
        addRow('<b>' + esc(name || 'PDF ready') + '</b><p class="muted">' + esc(p.info) + '</p><div class="pdfv-btns">' + buttons(p) + '</div>');
        bindShare();
      },
      note: function (text, r) { if (!closed) addRow('<b><span class="pdfv-ok">✓</span> ' + esc(text) + '</b><p class="muted">' + esc(infoOf(r)) + '</p>'); },
      finish: function (text, joined) {
        if (closed) return;
        stop();
        if (ov.hidden) { toast('PDF ready'); if (opts.after) opts.after(); }
        if (parts.length === 1 && list.children.length === 1) {   // the usual case: one PDF, shown full size
          var p = parts[0];
          body.innerHTML = (inline && p.url ? '<iframe class="pdfv-frame" title="PDF" src="' + p.url + '"></iframe>'
            : '<div class="pdfv-wait"><div style="font-size:48px">📄</div><p><b>PDF ready</b></p></div>') +
            '<div class="pdfv-tools">' + buttons(p) + '<p class="muted center">' + esc(p.info) + '</p></div>';
          bindShare();
        } else if (text) {
          list.insertAdjacentHTML('afterbegin', '<p class="banner ok" role="status">' + esc(text) + '</p>');
          if (parts.length > 1 && !joined) joinParts();
        }
      },
      done: function (r) {
        if (closed) { toast('PDF ready — saved in Drive → Exports'); return; }
        api.part(r); api.finish();
      },
      fail: function (e, retry, retryText) {
        var auth = e instanceof OM.api.ApiError && e.code === 'AUTH';
        if (closed || auth || (list.hidden && !ov.hidden)) { close(); apiError(e); return; }
        stop(true);   // some parts are ready, or nobody is looking: keep it and offer the rest again
        list.hidden = false;
        if (ov.hidden) toast('PDF not finished: ' + (e.message || e), true);
        list.insertAdjacentHTML('beforeend', '<div class="banner bad" data-err role="alert">' + esc(e.message || String(e)) +
          (retry ? '<button type="button" class="btn light" data-again>↻ ' + esc(retryText || 'Try the rest again') + '</button>' : '') + '</div>');
        var b = list.querySelector('[data-again]');
        if (b) b.onclick = function () {
          list.querySelector('[data-err]').remove();
          setWorking(true); t0 = Date.now(); timer = setInterval(tick, 500); tick();
          retry();
        };
      }
    };
    pdfViews.push(api);
    return api;
  }

  var JOIN_MAX = 60 * 1048576;
  var pdfLib = null;
  /** The PDF joiner is loaded only when a list needs more than one part. */
  function loadPdfLib() {
    if (!pdfLib) {
      pdfLib = new Promise(function (ok, no) {
        var s = document.createElement('script');
        s.src = 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js';
        s.integrity = 'sha384-weMABwrltA6jWR8DDe9Jp5blk+tZQh7ugpCsF3JwSA53WZM9/14PjS5LAJNHNjAI';
        s.crossOrigin = 'anonymous';
        s.onload = function () { ok(window.PDFLib); };
        s.onerror = function () { pdfLib = null; s.remove(); no(new Error('Could not load the PDF joiner.')); };
        document.head.appendChild(s);
      });
    }
    return pdfLib;
  }
  function joinPdfs(files) {
    return loadPdfLib().then(function (L) {
      return L.PDFDocument.create().then(function (doc) {
        return files.reduce(function (chain, f) {
          return chain.then(function () { return f.arrayBuffer(); }).then(function (b) { return L.PDFDocument.load(b); })
            .then(function (src) { return doc.copyPages(src, src.getPageIndices()); })
            .then(function (pages) { pages.forEach(function (pg) { doc.addPage(pg); }); });
        }, Promise.resolve()).then(function () { return doc.save(); });
      });
    });
  }

  /** base64 → byte chunks, decoded 1 MB at a time so a cheap phone never holds the whole file twice. */
  function pdfBytes(b64) {
    var out = [];
    for (var at = 0; at < b64.length; at += 1048576) {
      var s = atob(b64.slice(at, at + 1048576)), a = new Uint8Array(s.length);
      for (var i = 0; i < s.length; i++) a[i] = s.charCodeAt(i);
      out.push(a);
    }
    return out;
  }

  /**
   * Makes PDFs one after another in one overlay. A big list comes back in parts: the server answers with
   * nextOffset until everything is in (an older server sends no nextOffset: one part, as before).
   *   steps  [{label, req}] — req is the photosPdf request; opts.keep === false only lists what was made
   * Hiding goes on in the background; Stop ends after the part being made. Asking again for the same thing while it is still being made
   * (double tap, or hidden and tapped again) shows that same job instead of making a second PDF.
   */
  var pdfJobs = {}, pdfDone = {};
  pdfProgress.make = function (title, steps, opts) {
    opts = opts || {};
    var sig = JSON.stringify(steps.map(function (s) { return s.req; }));
    var job = pdfJobs[sig];
    if (job) {
      if (job.view.closed()) { job.view = pdfProgress(title, opts); job.replay(job.view); }
      else job.view.show();
      return;
    }
    if (pdfDone[sig]) { pdfDone[sig].close(); delete pdfDone[sig]; }   // a finished one still waiting in the strip: ask again, the list may have changed
    job = pdfJobs[sig] = { view: pdfProgress(title, opts) };
    var keep = opts.keep !== false, at = 0, offset = 0, part = 1, listSig = '', made = [], retried = false;
    function name() {
      var multi = part > 1 || made.some(function (m) { return m.at === at && m.more; });
      return keep ? (multi ? 'Part ' + part : '') : steps[at].label + (multi ? ' · part ' + part : '');
    }
    function stepText() {
      return keep ? (part > 1 ? 'Making part ' + part + '…' : 'Making PDF…')
        : 'Making ' + (at + 1) + ' of ' + steps.length + ': ' + steps[at].label + (part > 1 ? ', part ' + part : '') + '…';
    }
    // Reopened after Close: only the light rows come back; files already handed out are not kept in memory.
    job.replay = function (v) {
      made.forEach(function (m) { v.note((m.name || 'Part 1') + (keep ? ' — open it from PDF record' : ''), m.r); });
      v.step(stepText());
    };
    function end() { delete pdfJobs[sig]; }
    function next() {
      if (job.view.closed()) { end(); return; }
      job.view.step(stepText());
      var req = Object.assign({}, steps[at].req);
      if (offset) { req.offset = offset; if (listSig) req.listSig = listSig; }   // listSig: the server refuses a part of a list that changed
      var asPieces = keep && !offset && steps.length === 1;
      if (asPieces) req.plan = true;   // a server that can make it in pieces answers with the plan; an older one just makes part 1
      if (!keep) req.noData = true;   // the files are not shown now: a server that knows this flag sends no bytes
      OM.api.call('photosPdf', req, { timeoutMs: 330000 }).then(function (r) {
        retried = false;
        if (asPieces && r.pieces) {
          return pdfPieces(job.view, steps[0].req, r).then(function () {
            end();
            pdfDone[sig] = job.view;
          });
        }
        markDirty();   // the PDF record and the dashboard count of pending days are out of date now
        var more = Number(r.nextOffset) > offset ? Number(r.nextOffset) : 0;
        var label = more && keep && part === 1 ? 'Part 1' : name();
        var closed = job.view.closed();
        if (keep) job.view.part(r, label); else job.view.note(label, r);
        made.push({ at: at, more: !!more, name: label, r: { photos: r.photos, entries: r.entries, cached: r.cached, skipped: r.skipped, failed: r.failed,
          offset: r.offset, from: r.from, to: r.to, nextOffset: r.nextOffset } });
        r.data = null;
        if (more) { offset = more; part++; listSig = r.listSig || listSig; } else { at++; offset = 0; part = 1; listSig = ''; }
        if (closed) { end(); toast(at < steps.length ? 'Stopped. What was made is in PDF record.' : 'PDF ready — see PDF record'); if (opts.after) opts.after(); return; }
        if (at < steps.length) return next();
        end();
        pdfDone[sig] = job.view;
        job.view.finish(keep ? 'All ' + made.length + ' parts are ready. Open or share each one.' : 'Done. Open them from the list in PDF record.');
      }).catch(function (e) {
        // A phone that was locked or changed network drops the call, but the server mostly finished the PDF: ask once more.
        if (!(e instanceof OM.api.ApiError) && !retried && !job.view.closed()) { retried = true; setTimeout(next, 4000); return; }
        retried = false;
        end();
        // The list changed between two parts: the same offset would be refused again and again, so start over.
        if (!offset && /first part/i.test(e.message || '') && !job.again) { job.again = pdfJobs[sig] = job; next(); return; }     // pieces already made are used again
        if (offset && /first part/i.test(e.message || '')) {
          job.view.fail(e, function () { job.view.close(); pdfProgress.make(title, steps.slice(at), opts); }, 'Make again from the first part');
        } else job.view.fail(e, function () { pdfJobs[sig] = job; next(); });
      });
    }
    next();
  };

  pdfProgress.join = joinPdfs;      // for the tests

  /** Runs fn(0…n-1), a few at a time. Stops at the first error. */
  function pool(n, width, fn) {
    var at = 0;
    function lane() { return at < n ? Promise.resolve(fn(at++)).then(lane, function (e) { at = n; throw e; }) : Promise.resolve(); }
    var lanes = [];
    for (var i = 0; i < Math.min(width, n); i++) lanes.push(lane());
    return Promise.all(lanes);
  }

  var PDF_LANES = 6;      // Google runs at most 30 calls at once for everybody together

  /** Makes a list from the server's plan: pieces side by side, those still on this phone without a download, then one file. */
  function pdfPieces(view, req, plan) {
    var n = plan.pieces.length, got = [], ready = 0, whole = 'L' + plan.listSig, stopped = {};
    var info = { id: whole, name: plan.name, photos: 0, entries: plan.totalEntries, failed: 0 };
    function check() { if (view.closed()) throw stopped; }
    function say() { view.step(n === 1 ? 'Making PDF…' : 'Making PDF: ' + ready + ' of ' + n + ' parts ready…', true); }
    function ask(i, offset, tries) {
      check();
      return OM.db.get('cache', 'pdfIndex').catch(function () {}).then(function (index) {
        var mine = pdfKey('');
        var have = (index || []).filter(function (x) { return x.key.indexOf(mine) === 0; }).map(function (x) { return x.key.slice(mine.length); });
        return OM.api.call('photosPdf', Object.assign({}, req, { piece: i + 1, listSig: plan.listSig, have: have }, offset ? { offset: offset } : {}), { timeoutMs: 330000 });
      }).then(function (r) { return pdfBlob(r).then(function (file) {
        got[i].push(file);
        info.photos += Number(r.photos) || 0; info.failed += Number(r.failed) || 0;
        if (r.pieceNext) return ask(i, r.pieceNext, 0);
      }); }).catch(function (e) {
        // Lost connection, or Google was busy for a moment: this piece again, the others go on.
        if (e === stopped || (e instanceof OM.api.ApiError && !/try again/i.test(e.message)) || tries >= 2) throw e;
        return new Promise(function (ok) { setTimeout(ok, 3000 * (tries + 1)); }).then(function () { return ask(i, offset, tries + 1); });
      });
    }
    say();
    return savedPdf(whole).then(function (saved) {
      if (saved) { view.done(saved); return; }
      if (n > 1) loadPdfLib().catch(function () {});     // meanwhile
      return pool(n, PDF_LANES, function (i) {
        got[i] = [];
        return ask(i, 0, 0).then(function () { ready++; say(); });
      }).then(function () {
        markDirty();
        check();
        return pdfShowJoined(view, Array.prototype.concat.apply([], got), info);
      });
    }).catch(function (e) { if (e !== stopped) throw e; markDirty(); });
  }

  /** The file of an answer: its bytes, or the copy on this phone (the server was told about it and sent none). */
  function pdfBlob(r) {
    if (r.data) {
      var file = new File(pdfBytes(r.data), r.name || 'photos.pdf', { type: 'application/pdf' });
      r.data = null;
      savePdf(r, file);
      return Promise.resolve(file);
    }
    return savedPdf(r.id).then(function (s) {
      if (s) return s.file;
      return OM.api.call('openPdf', { id: r.id }, { timeoutMs: 180000 }).then(function (x) {
        if (!x.data) throw new Error('This PDF is too big to show here. Pick fewer days.');
        return pdfBlob(x);
      });
    });
  }

  /** Pieces in order → one PDF, kept on the phone. More than JOIN_MAX, or no joiner: shown in parts. */
  function pdfShowJoined(view, files, info) {
    if (files.length === 1) { savePdf(info, files[0]); view.done(Object.assign({ file: files[0] }, info)); return; }
    var groups = [], size = 0;
    files.forEach(function (f) {
      if (!groups.length || size + f.size > JOIN_MAX) { groups.push([]); size = 0; }
      groups[groups.length - 1].push(f); size += f.size;
    });
    view.step('Joining into one PDF…', true);
    var out = [];
    return groups.reduce(function (p, g) {
      return p.then(function () { return joinPdfs(g); }).then(function (bytes) { out.push(new File([bytes], info.name, { type: 'application/pdf' })); });
    }, Promise.resolve()).catch(function () { out = files; }).then(function () {
      if (out.length === 1) { savePdf(info, out[0]); view.done(Object.assign({ file: out[0] }, info)); return; }
      out.forEach(function (f, i) {
        view.part({ file: f, name: info.name.replace(/\.pdf$/, ' part ' + (i + 1) + '.pdf'), note: 'Part ' + (i + 1) + ' of ' + out.length }, 'Part ' + (i + 1));
      });
      view.finish('All ' + out.length + ' parts are ready. Open or share each one.', true);
    });
  }

  /** Opens a PDF that was made in pieces: {list, ids, name, photos, entries} from the PDF record. */
  pdfProgress.openPieces = function (p, title, onRefused) {
    var key = 'L' + p.list;
    if (pdfJobs[key]) { pdfJobs[key].show(); return; }
    var v = pdfJobs[key] = pdfProgress(title, { wait: 'Getting the saved PDF from Drive.' }), got = [], ready = 0;
    v.step('Opening PDF…');
    savedPdf(key).then(function (s) {
      if (s) { v.done(s); return; }
      loadPdfLib().catch(function () {});
      return pool(p.ids.length, PDF_LANES, function (i) {
        if (v.closed()) return;
        return pdfBlob({ id: p.ids[i] }).then(function (f) { got[i] = f; v.step('Opening PDF: ' + (++ready) + ' of ' + p.ids.length + ' parts…', true); });
      }).then(function () {
        if (!v.closed()) return pdfShowJoined(v, got, { id: key, name: p.name, photos: p.photos, entries: p.entries });
      });
    }).then(function () { delete pdfJobs[key]; }, function (e) {
      delete pdfJobs[key];
      if (!v.closed()) v.fail(e);
      if (e instanceof OM.api.ApiError && e.code !== 'AUTH') { markDirty(); if (onRefused) onRefused(); }
    });
  };

  // The last PDFs stay on this phone (per user), so opening one again needs no download.
  var PDF_KEEP = 60, PDF_KEEP_BYTES = 120 * 1048576, pdfSaving = Promise.resolve();
  function pdfKey(id) { return 'pdf_' + state.boot.user.id + '_' + id; }
  function savePdf(r, file) {
    if (!r.id || !state.boot || file.size > PDF_KEEP_BYTES) return;
    var key = pdfKey(r.id), meta = {};
    ['id', 'url', 'name', 'photos', 'entries', 'skipped', 'failed', 'part', 'offset', 'nextOffset', 'from', 'to'].forEach(function (k) { meta[k] = r[k]; });
    pdfSaving = pdfSaving.then(function () { return OM.db.put('cache', { meta: meta, file: new Blob([file], { type: 'application/pdf' }) }, key); }).then(function () {
      var drop = [];
      return OM.db.update('cache', 'pdfIndex', function (list) {
        var size = 0;
        return [{ key: key, size: file.size }].concat((list || []).filter(function (x) { return x.key !== key; })).filter(function (x, i) {
          size += x.size;
          if (i < PDF_KEEP && size <= PDF_KEEP_BYTES) return true;
          drop.push(x.key);
          return false;
        });
      }).then(function () { return Promise.all(drop.map(function (k) { return OM.db.del('cache', k); })); });
    }).catch(function () {
      // Phone full: entries waiting for upload need the room more. PDFs are downloaded again when needed.
      return OM.db.get('cache', 'pdfIndex').then(function (list) {
        return Promise.all((list || []).map(function (x) { return x.key; }).concat(key, 'pdfIndex').map(function (k) { return OM.db.del('cache', k); }));
      }).catch(function () {});
    });
  }
  function savedPdf(id) {
    return OM.db.get('cache', pdfKey(id)).then(function (x) { return x && x.file && x.file.size ? Object.assign({}, x.meta, { file: x.file }) : null; }).catch(function () { return null; });
  }

  /** Shows a PDF made earlier (id from the PDF record). */
  pdfProgress.open = function (id, title, onRefused) {
    if (pdfJobs[id]) { pdfJobs[id].show(); return; }
    var v = pdfJobs[id] = pdfProgress(title, { wait: 'Getting the saved PDF from Drive.' });
    v.step('Opening PDF…');
    savedPdf(id).then(function (r) { return r || OM.api.call('openPdf', { id: id }, { timeoutMs: 180000 }); }).then(function (r) {
      delete pdfJobs[id];
      if (v.closed()) return;
      r.id = id;
      r.cached = false;   // "instant (already made)" says nothing here
      v.done(r);
    }).catch(function (e) {
      delete pdfJobs[id];
      if (!v.closed()) v.fail(e);
      if (e instanceof OM.api.ApiError && e.code !== 'AUTH') { markDirty(); if (onRefused) onRefused(); }   // e.g. the file was deleted in Drive
    });
  };

  function bindAddPhoto(scope, after) {
    (scope || $app).querySelectorAll('.addph').forEach(function (b) {
      b.onclick = function () { pickForAttach(b.dataset.rt, b.dataset.rid, b.dataset.kind, b.dataset.oid, after); };
    });
  }

  function pickForAttach(recordType, recordId, kind, outletId, after) {
    var ov = document.createElement('div');
    ov.className = 'sheet';
    ov.innerHTML = '<div class="sheet-card"><h2>Add ' + esc(KIND_LABEL[kind]) + '</h2><p class="muted">' + esc(recordId) + '</p>' +
      '<div class="pick"><button type="button" class="btn accent" data-s="cam">📷 Camera</button>' +
      '<button type="button" class="btn light" data-s="gal">🖼 Gallery</button>' +
      '<button type="button" class="btn light" data-s="doc">📄 File / PDF</button></div>' +
      '<button type="button" class="btn light" data-s="x">Cancel</button>' +
      '<input type="file" hidden accept="image/*" capture="environment" data-i="cam">' +
      '<input type="file" hidden accept="image/*" data-i="gal">' +
      '<input type="file" hidden accept="image/*,application/pdf,.pdf" data-i="doc"><div class="err" id="sheetErr"></div></div>';
    document.body.appendChild(ov);
    var working = false, errEl = ov.querySelector('#sheetErr'), who = { type: 'attach', outletId: outletId };
    function close() { window.removeEventListener('hashchange', close); ov.remove(); }
    window.addEventListener('hashchange', close);
    function use(f) {
      if (working || !document.contains(ov)) return;
      if (isPdf(f) && f.size > MAX_PDF_BYTES) { errEl.textContent = 'PDF is too large (max 8 MB).'; return; }
      working = true;
      ov.classList.add('working');
      errEl.textContent = '';
      (isPdf(f) ? readPdf(f) : editPhoto(f)).then(function (p) {
        if (!p) return;
        var payload = { clientId: OM.uuid(), recordType: recordType, recordId: recordId, kind: kind, outletId: outletId,
          date: today(), createdAt: nowIso(), label: KIND_LABEL[kind] + ' → ' + recordId };
        var stored = {};
        stored[kind] = { blob: p.blob, mime: p.mime };
        return OM.sync.enqueue('attach', payload, stored).then(function () {
          close();
          state.attaching = state.attaching || {};
          state.attaching[recordId + '|' + kind] = true;
          toast('Saved on phone ✓ Uploading…');
          if (after) after();
          refreshCounts().then(function () { kickSync(false); });
        });
      }).catch(function (e) { errEl.textContent = e.message || 'Could not add the photo. Try again.'; })
        .then(function () { working = false; ov.classList.remove('working'); });
    }
    ov.addEventListener('click', function (e) {
      if (working) return;
      if (e.target === ov) return close();
      var b = e.target.closest('[data-s]');
      if (!b) return;
      if (b.dataset.s === 'x') return close();
      errEl.textContent = '';
      var inp = ov.querySelector('[data-i="' + b.dataset.s + '"]');
      if (b.dataset.s !== 'cam') return OM.camera.pick(inp, who);
      OM.camera.take({ title: 'Add ' + KIND_LABEL[kind], input: inp, type: who.type, outletId: who.outletId }).then(function (blob) { if (blob) use(blob); });
    });
    ov.querySelectorAll('input[type=file]').forEach(function (inp) {
      inp.onchange = function () {
        OM.camera.arrived();
        var f = inp.files && inp.files[0];
        inp.value = '';
        if (f) use(f);
      };
    });
  }

  // ───────────── sync glue ─────────────

  function refreshCounts() {
    return OM.db.all('outbox').then(function (items) {
      state.pending = items.filter(function (i) { return i.status === 'pending' || i.status === 'uploading'; }).length;
      state.failed = items.filter(function (i) { return i.status === 'error'; }).length;
      var badge = document.getElementById('badge');
      var n = state.pending + state.failed;
      badge.hidden = n === 0;
      badge.textContent = n;
      return OM.db.get('kv', 'lastSync');
    }).then(function (ls) { state.lastSync = ls || null; });
  }

  var lastSummary = null;
  /** force: true = the user asked (also retries refused entries), 'net' = internet is back / just logged in. */
  function kickSync(force) {
    // Ask the service worker to do it in the background (survives closing the app on Android)…
    if (state.pending && navigator.serviceWorker) navigator.serviceWorker.ready.then(function (reg) {
      if (reg.sync) reg.sync.register('om-outbox').catch(function () {});
    });
    // …and also do it right here while the app is open.
    return OM.sync.run(force || false).then(function (s) {
      if (s === lastSummary) return s;      // two callers shared one run: tell the user once
      lastSummary = s;
      if (s.authError) { logout(true); return s; }
      if (s.sent) toast(s.sent + ' uploaded ✓');
      if (s.failed) toast(s.failed + ' could not be saved — open Uploads to fix', true);
      return s;
    }).catch(function (e) { report('sync', e); toast('Upload error: ' + (e && e.message || e), true); })
      .then(function (s) {
        var before = state.pending + '|' + state.failed;
        if (s && s.sent) markDirty();
        return refreshCounts().then(function () {
          // Redraw only when something changed: the old code redrew Home every minute and jumped it to the top.
          if ((s && (s.sent || s.failed)) || before !== state.pending + '|' + state.failed) rerenderIfLive();
          // Balance changes once an entry reaches the server: refresh the open Imprest screen.
          if (s && s.sent && /^#\/imprest/.test(location.hash)) viewImprest();
          if (s && s.sent) refreshBoot().catch(function () {});   // pick up vendors added from other phones
          if (s && s.sent && state.attaching) {
            OM.db.all('outbox').then(function (items) {
              var open = {};
              items.forEach(function (i) { if (i.type === 'attach' && i.status !== 'done') open[i.payload.recordId + '|' + i.payload.kind] = true; });
              state.attaching = open;
              if (/^#\/history/.test(location.hash)) viewHistory();
              if (/^#\/accounts/.test(location.hash) && acc) loadAccounts();
            });
          }
          if (s && !s.offline && !s.noLogin) sendReports();
          return s;
        });
      }).catch(function (e) { report('sync', e); });
  }

  /** Redraws the open screen when it shows live numbers. Several calls close together draw once. */
  var liveTimer = 0;
  function rerenderIfLive() {
    if (liveTimer) return;
    liveTimer = setTimeout(function () {
      liveTimer = 0;
      var r = location.hash.replace('#/', '').split('/')[0] || 'home';
      if (r === 'home' || r === 'uploads' || r === 'more') render();
    }, 50);
  }
  /** Opens a screen, drawing it once (a changed hash draws by itself). */
  function go(hash) { if (location.hash === hash) render(); else location.hash = hash; }

  /** True while an entry form, or anything on top of the page (camera, crop, sheet, PDF), is open. */
  function busyScreen() {
    if (/^#\/new\//.test(location.hash)) return true;
    return Array.prototype.some.call(document.body.children, function (el) {
      if (/^(SCRIPT|STYLE|LINK|TEMPLATE)$/.test(el.tagName) || el.hidden || /^(net|app|tabs|toast|pdfBg)$/.test(el.id)) return false;
      return getComputedStyle(el).position === 'fixed' && el.offsetWidth > 0;
    });
  }

  // ───────────── error reports ─────────────

  /**
   * Remembers a fault on this phone (kv clientErrors, newest 20) until it can be sent to the server.
   * Only technical text: never what was typed.
   */
  function report(kind, err) {
    var msg = String((err && err.message) || err || 'Unknown error').slice(0, 300);
    if (err instanceof OM.api.NetworkError || err instanceof OM.api.ApiError) return Promise.resolve();   // normal, shown where it happens
    if (/ResizeObserver loop/.test(msg)) return Promise.resolve();
    var clean = function (t) { return t.replace(/(https?:\/\/[^\s?#)]+)[?#][^\s:)]*/g, '$1'); };
    var mem = [];
    if (navigator.deviceMemory) mem.push(navigator.deviceMemory + ' GB phone');
    if (performance.memory) mem.push(Math.round(performance.memory.usedJSHeapSize / 1048576) + ' of ' + Math.round(performance.memory.jsHeapSizeLimit / 1048576) + ' MB used');
    var item = { at: nowIso(), kind: kind, message: clean(msg), stack: clean(String((err && err.stack) || '')).slice(0, 1200),
      route: location.hash.slice(0, 80), version: APP_VERSION, ua: navigator.userAgent.slice(0, 200), mem: mem.join(', '), n: 1 };
    return OM.db.update('kv', 'clientErrors', function (list) {
      list = list || [];
      var same = list.filter(function (x) { return x.kind === item.kind && x.message === item.message && x.route === item.route; })[0];
      if (same) { same.n = (same.n || 1) + 1; same.at = item.at; } else list.push(item);
      return list.slice(-20);
    }).catch(function () {});   // storage itself is broken: nothing more to do
  }

  /** Sends the remembered faults. If the server refuses, they stay on the phone until the next app start. */
  var reportsOff = 0, reportsBusy = false;
  function sendReports() {
    if (reportsBusy || Date.now() < reportsOff || !navigator.onLine || !state.boot) return Promise.resolve();
    reportsBusy = true;
    return Promise.all([OM.db.get('kv', 'token'), OM.db.get('kv', 'clientErrors')]).then(function (r) {
      var list = r[1] || [];
      if (!r[0] || !list.length) return;
      return OM.api.call('clientError', { items: list.map(function (x) {
        return { at: x.at, kind: x.kind, message: x.message + (x.n > 1 ? ' (×' + x.n + ')' : ''), stack: x.stack, route: x.route, version: x.version, ua: x.ua, mem: x.mem };
      }) }, { timeoutMs: 30000 }).then(function () {
        return OM.db.update('kv', 'clientErrors', function (now) {
          return (now || []).filter(function (x) {   // keep what happened while sending
            return !list.some(function (y) { return y.at === x.at && y.kind === x.kind && y.message === x.message; });
          });
        });
      });
    }).catch(function (e) {
      reportsOff = e instanceof OM.api.NetworkError ? Date.now() + 10 * 60000 : Infinity;
    }).then(function () { reportsBusy = false; });
  }

  /** Shown instead of a blank screen. */
  function crashCard() {
    document.getElementById('tabs').hidden = !state.boot;
    $app.innerHTML = '<div class="card crash"><div class="empty-ic">⚠</div><h2>Something went wrong</h2>' +
      '<p>This screen could not open. Your saved entries are safe on this phone.</p>' +
      '<button type="button" class="btn accent" id="crashReload">↻ Reload</button>' +
      '<button type="button" class="btn light" id="crashHome">⌂ Go to Home</button></div>';
    document.getElementById('crashReload').onclick = function (ev) { busy(ev.target, true, 'Reloading…'); OM.reload(true); };
    document.getElementById('crashHome').onclick = function () { go('#/home'); };
  }
  function crashed(err) { report('render', err); crashCard(); }

  /** A fault outside render(): tell the user only when the screen they asked for never appeared. */
  function onFault(kind, err) {
    report(kind, err);
    if (drawing && Date.now() - drawing.at < 8000 && $app.firstElementChild === drawing.old && !busyScreen()) crashCard();
  }
  window.addEventListener('error', function (e) { if (e.error || e.message) onFault('error', e.error || { message: e.message }); });
  window.addEventListener('unhandledrejection', function (e) { onFault('promise', e.reason); });

  // ───────────── auth ─────────────

  function logout(expired) {
    return refreshCounts().then(function () {
      if (!expired && state.pending + state.failed > 0 &&
          !confirm((state.pending + state.failed) + ' entries are not uploaded yet. They stay on this phone and upload the next time you log in here. Log out?')) return;
      return OM.db.del('kv', 'token').then(function () {
        if (expired) return;
        acc = null;   // the next person on this phone starts with their own Accounts filters
        return OM.db.del('kv', 'boot');
      }).then(function () {
        if (expired && busyScreen()) {
          // Never throw away what is being typed: it can be saved on the phone without a session. Login comes after.
          state.sessionEnded = true;
          netBanner();
          return;
        }
        if (expired && document.getElementById('loginForm')) return;   // already there; keep what is typed
        if (!expired) state.boot = null;
        showLogin();
      });
    });
  }
  function showLogin() {
    state.sessionEnded = false;
    netBanner();
    pdfViews.slice().forEach(function (v) { v.close(); });   // never under the next person's login
    history.replaceState(null, '', '#/login');   // no hashchange, so the login screen is drawn once
    viewLogin();
  }

  function viewLogin() {
    document.getElementById('tabs').hidden = true;
    var name = (self.OM_CONFIG && self.OM_CONFIG.appName) || 'Outlet CMS';
    $app.innerHTML = '<div class="login"><img class="logo" src="icons/icon-192.png" alt="">' +
      '<h1>' + esc(name) + '</h1><p class="muted center">Vouchers · Due bills · Daily cash</p>' +
      '<div id="loginMsg"></div>' +
      '<form class="card" id="loginForm" autocomplete="on">' +
      '<label for="u">Username</label><input id="u" name="username" autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="username" required>' +
      '<label for="p">Password</label><div class="pass"><input id="p" name="password" type="password" autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="current-password" required>' +
      '<button type="button" class="btn sm light" id="showPass" aria-pressed="false" aria-label="Show password">Show</button></div>' +
      '<button class="btn accent" type="submit">Log in</button></form>' +
      '<p class="muted center">First login needs internet. After that the app works offline.</p></div>';
    OM.db.get('kv', 'apiUrl').then(function (saved) {
      if (!saved && !(self.OM_CONFIG && self.OM_CONFIG.apiUrl)) {
        document.getElementById('loginMsg').innerHTML = '<div class="banner bad">This app is not connected to a server. Open the link your admin shared with you.</div>';
      }
    });
    if (state.boot) {
      document.getElementById('u').value = state.boot.user.username;
      document.getElementById('loginMsg').innerHTML = '<div class="banner">Your session ended. Log in again — saved entries are safe and will upload.</div>';
    }
    document.getElementById('showPass').onclick = function () {
      var p = document.getElementById('p'), show = p.type === 'password';
      p.type = show ? 'text' : 'password';
      this.textContent = show ? 'Hide' : 'Show';
      this.setAttribute('aria-pressed', show);
      this.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      p.focus();
    };
    document.getElementById('loginForm').onsubmit = function (ev) {
      ev.preventDefault();
      var btn = ev.target.querySelector('button[type=submit]');
      // Usernames have no spaces: "Scheme 140" means scheme140.
      var uEl = document.getElementById('u');
      uEl.value = uEl.value.replace(/[\s\u200b-\u200d\ufeff]+/g, '').toLowerCase();
      busy(btn, true, 'Logging in…');
      OM.api.call('login', { username: uEl.value, password: document.getElementById('p').value })
        .then(function (res) {
          var before = state.boot && state.boot.user.id;
          if (before && before !== res.bootstrap.user.id) { acc = null; state.afterLogin = ''; }   // someone else: do not carry their screens over
          return OM.db.put('kv', res.token, 'token').then(function () { return saveBoot(res.bootstrap); })
            .then(function () { return OM.db.put('kv', Date.now(), 'bootAt'); });
        })
        .then(function () {
          var to = state.afterLogin || '#/home';
          state.afterLogin = ''; state.sessionEnded = false;
          netBanner();
          go(to);
          kickSync('net');
        })
        .catch(function (e) {
          busy(btn, false);
          var msg = e instanceof OM.api.NetworkError ? 'Cannot reach the server: ' + e.message : e.message;
          document.getElementById('loginMsg').innerHTML = '<div class="banner bad">' + esc(msg) + '</div>';
        });
    };
  }

  function saveBoot(boot) {
    state.boot = boot;
    var ids = boot.outlets.filter(function (o) { return o.active; }).map(function (o) { return o.id; });
    if (ids.indexOf(state.outletId) === -1) setOutlet(ids[0] || '');
    return OM.db.put('kv', boot, 'boot');
  }

  /**
   * Fetches bootstrap again. Calls made while one is on the way share it (plus one more afterwards, so
   * nothing saved meanwhile is missed). Resolves true when outlets / lists / hints actually changed.
   */
  var bootJob = null, bootAgain = false;
  function refreshBoot() {
    if (bootJob) { bootAgain = true; return bootJob; }
    var old = state.boot ? JSON.stringify(state.boot) : '';
    var askedAt = Date.now();
    bootJob = OM.api.call('bootstrap', {}).then(function (b) {
      var changed = JSON.stringify(b) !== old;
      return (changed ? saveBoot(b) : Promise.resolve()).then(function () { return OM.db.put('kv', askedAt, 'bootAt'); }).then(function () { return changed; });
    }).catch(function (e) {
      if (e instanceof OM.api.ApiError && e.code === 'AUTH') logout(true);
      return false;
    }).then(function (changed) {
      bootJob = null;
      if (bootAgain) { bootAgain = false; return refreshBoot().then(function (c2) { return changed || c2; }); }
      return changed;
    });
    return bootJob;
  }

  // ───────────── home ─────────────

  function viewHome() {
    var o = outlet();
    if (!o) {
      $app.innerHTML = header('Home', { sub: false }) + '<div class="card empty">' +
        (isAdmin() ? 'No outlets yet. <a href="#/admin/outlets">Create your first outlet</a>.' : 'No outlet is assigned to you. Ask your admin.') + '</div>';
      return;
    }
    // The screen itself is in js/dash.js: it draws from the phone at once and refreshes the numbers behind.
    return OM.dash.home({ installCard: installCard, bindInstall: bindInstall,
      openHistory: function (tab) { histTab = tab; location.hash = '#/history'; } });
  }

  // ───────────── entry forms ─────────────

  var FORMS = {
    bill: { title: 'Bill / voucher', photos: [['voucher', 'Voucher / payment proof (photo or PDF)', true], ['bill', 'Bill (photo or PDF, if any)', false]] },
    voucher: { title: 'Petty voucher', photos: [['voucher', 'Voucher (photo or PDF)', true], ['bill', 'Bill (photo or PDF, if any)', false]] },
    dueBill: { title: 'Due bill', photos: [['bill', 'Bill (photo or PDF)', false]] },
    dailyCash: { title: 'Daily cash', photos: [['slip', 'Bank deposit slip (photo or PDF)', false]] },
    reimburse: { title: 'Imprest received', photos: [['proof', 'Proof (photo or PDF, optional)', false]] }
  };

  // ───────────── fast filling ─────────────

  /** "0457" → "0458", "A-099" → "A-100". Keeps the leading zeros. Text with no number at the end stays as is. */
  function nextBooklet(s) {
    var m = /^(.*?)(\d+)$/.exec(String(s || ''));
    if (!m) return '';
    var n = String(Number(m[2]) + 1);
    while (n.length < m[2].length) n = '0' + n;
    return m[1] + n;
  }

  /**
   * Server hints (from all phones) with this phone's own recent entries on top. The last booklet number is the
   * server's, because another phone may have used the next ones; this phone's own only while the server
   * cannot know it yet (still waiting to upload, or saved after the server was last asked).
   */
  function loadFastHints(outletId) {
    var srv = (state.boot && state.boot.hints && state.boot.hints[outletId]) || { lastBooklet: '', vendors: {} };
    return Promise.all([OM.db.get('kv', 'fast'), OM.db.get('kv', 'bootAt'), OM.db.all('outbox')]).then(function (x) {
      var mine = (x[0] || {})[outletId] || { lastBooklet: '', vendors: {} };
      var waiting = x[2].some(function (i) { return i.status !== 'done' && i.status !== 'error' && i.payload.outletId === outletId && i.payload.bookletNo === mine.lastBooklet; });
      var ownIsNewer = waiting || (mine.at || 0) >= (x[1] || 0);
      return { lastBooklet: (ownIsNewer && mine.lastBooklet) || srv.lastBooklet || mine.lastBooklet || '',
               vendors: Object.assign({}, srv.vendors || {}, mine.vendors || {}) };
    });
  }

  function saveFastHints(outletId, p) {
    return OM.db.get('kv', 'fast').then(function (all) {
      all = all || {};
      var h = all[outletId] = all[outletId] || { lastBooklet: '', vendors: {} };
      if (p.bookletNo) { h.lastBooklet = p.bookletNo; h.at = Date.now(); }
      if (p.vendor) h.vendors[p.vendor] = { category: p.category || '', paymentMode: p.paymentMode || '', description: p.description || '' };
      return OM.db.put('kv', all, 'fast');
    }).catch(function () {});
  }

  function vendorField() {
    var vendors = listFor('VENDOR');
    var o = outlet();
    var h = o && state.boot && state.boot.hints && state.boot.hints[o.id];
    if (h && h.vendors) {
      var recent = Object.keys(h.vendors).reverse().filter(function (v) { return vendors.indexOf(v) !== -1; }).slice(0, 5);
      if (recent.length) vendors = recent.concat(vendors.filter(function (v) { return recent.indexOf(v) === -1; }));
    }
    return '<label for="vendor">Vendor <span class="req">*</span></label>' +
      '<select id="vendor" required><option value="">Select vendor…</option>' +
      vendors.map(function (v) { return '<option>' + esc(v) + '</option>'; }).join('') +
      '<option value="__new">+ Other / new vendor</option></select>' +
      '<input id="vendorNew" placeholder="Type vendor name" hidden>';
  }

  function viewForm(type) {
    var o = outlet();
    if (!o) { location.hash = '#/home'; return; }
    var cfg = FORMS[type];
    var isBill = type === 'bill';                       // one form: paid now → voucher, unpaid → due bill
    var paidNow = isBill ? state.billPaid !== false : type === 'voucher';
    var hidP = paidNow ? '' : ' hidden', hidD = paidNow ? ' hidden' : '';
    var startDate = state.stickyDate && state.stickyDate.type === type && state.stickyDate.outletId === o.id ? state.stickyDate.date : today();
    var body = '<label for="date">Date <span class="req">*</span></label><input id="date" type="date" required max="' + today() + '" value="' + esc(startDate) + '">';
    if (isBill) {
      body = '<div class="seg" id="paySeg"><button type="button" data-pay="1" class="' + (paidNow ? 'on' : '') + '">✅ Paid now</button>' +
        '<button type="button" data-pay="0" class="' + (paidNow ? '' : 'on') + '">📌 Unpaid (due)</button></div>' + body +
        '<div class="paidOnly"' + hidP + '><label for="bookletNo">Voucher no. (from your booklet, optional)</label>' +
        '<input id="bookletNo" inputmode="numeric" autocomplete="off" placeholder="e.g. 0457">' +
        '<p class="muted" id="bookletHint" style="margin:-4px 0 8px"></p></div>' +
        vendorField() +
        '<div class="paidOnly"' + hidP + '><label for="category">Category (optional)</label><select id="category"><option value="">— None —</option>' +
        listFor('CATEGORY').map(function (v) { return '<option>' + esc(v) + '</option>'; }).join('') + '</select></div>' +
        '<label for="amount">Amount (₹) <span class="req">*</span></label><input id="amount" type="number" inputmode="decimal" step="0.01" min="0.01" required>' +
        '<label for="description">Bill description / note</label><input id="description" placeholder="e.g. 20 L milk">' +
        '<div class="row"><div><label for="billRef">Bill no.</label><input id="billRef"></div>' +
        '<div class="paidOnly"' + hidP + '><label for="paymentMode">Paid by</label><select id="paymentMode">' + payModeOptions(o) + '</select></div></div>' +
        '<p class="muted dueOnly"' + hidD + '>Saved as a <b>due bill</b>. When it is paid, open it in History or Accounts → <b>Mark paid</b> and add how it was paid.</p>';
    } else if (type === 'voucher') {
      body += '<label for="bookletNo">Voucher no. (from your booklet, optional)</label>' +
        '<input id="bookletNo" inputmode="numeric" autocomplete="off" placeholder="e.g. 0457">' +
        '<p class="muted" id="bookletHint" style="margin:-4px 0 8px"></p>' +
        vendorField() +
        '<label for="category">Category (optional)</label><select id="category"><option value="">— None —</option>' +
        listFor('CATEGORY').map(function (v) { return '<option>' + esc(v) + '</option>'; }).join('') + '</select>' +
        '<label for="amount">Amount (₹) <span class="req">*</span></label><input id="amount" type="number" inputmode="decimal" step="0.01" min="0.01" required>' +
        '<label for="description">Bill description</label><input id="description" placeholder="e.g. 20 L milk">' +
        '<div class="row"><div><label for="billRef">Bill ref no.</label><input id="billRef"></div>' +
        '<div><label for="paymentMode">Paid by</label><select id="paymentMode">' + payModeOptions(o) + '</select></div></div>';
    } else if (type === 'dueBill') {
      body += vendorField() +
        '<label for="amount">Amount (₹) <span class="req">*</span></label><input id="amount" type="number" inputmode="decimal" step="0.01" min="0.01" required>' +
        '<label for="billNo">Bill no.</label><input id="billNo">' +
        '<label for="note">Note</label><textarea id="note"></textarea>';
    } else if (type === 'reimburse') {
      var pre = state.reimbursePrefill && state.reimbursePrefill.outletId === o.id ? state.reimbursePrefill.amount : '';
      var modes = (state.boot.reimburseModes || ['From cafe cash', 'Cash', 'Bank transfer', 'UPI', 'Cheque']);
      body += '<p class="muted">Money that refilled this outlet\'s imprest (usually equal to what was spent). ' +
        'Choose <b>From cafe cash</b> when it came out of the cafe\'s sales cash — that also lowers the banking due.</p>' +
        '<label for="amount">Amount received (₹) <span class="req">*</span></label><input id="amount" type="number" inputmode="decimal" step="0.01" min="0.01" required value="' + esc(pre > 0 ? pre : '') + '">' +
        '<div class="row"><div><label for="mode">Received as</label><select id="mode">' +
        modes.map(function (m) { return '<option>' + esc(m) + '</option>'; }).join('') + '</select></div>' +
        '<div><label for="refNo">Ref / UTR no.</label><input id="refNo"></div></div>' +
        '<label for="note">Note</label><textarea id="note" placeholder="e.g. Reimbursement for 1–15 Dec"></textarea>';
    } else {
      var pl = platInputs({}, o.id);
      body += '<label for="cashAdded">Cash collected today (₹)</label><input id="cashAdded" type="number" inputmode="decimal" step="0.01" min="0" value="0">' +
        (pl ? '<label>Other sales today, not cash (₹)</label><div id="platBox" style="margin-bottom:8px">' + pl + '</div>' : '') +
        '<label for="cashExpenses">Expenses paid from sales cash today (₹)</label><input id="cashExpenses" type="number" inputmode="decimal" step="0.01" min="0" value="0">' +
        '<p class="muted" id="cashExpHint" style="margin:-4px 0 8px">' + (salesCashCafe(o) ? 'This cafe pays expenses from sales cash. ' : '') +
        'Total of the day\'s bills paid from sales cash. It lowers the cash to bank.</p>' +
        '<label for="deposit">Deposited in bank today (₹)</label><input id="deposit" type="number" inputmode="decimal" step="0.01" min="0" value="0">' +
        '<p class="muted">Cash not deposited stays as <b>banking due</b>.' + (salesCashCafe(o) ? '' : ' If cafe cash is used to refill the imprest, record it in ' +
        '<b>Imprest received → From cafe cash</b>.') + '</p>' +
        '<label for="remarks">Remarks</label><textarea id="remarks"></textarea>';
    }
    cfg.photos.forEach(function (p) {
      var f = photoField(p[0], p[1], p[2]);
      body += isBill && p[0] === 'voucher' ? '<div class="paidOnly"' + hidP + '>' + f + '</div>' : f;
    });

    $app.innerHTML = header(cfg.title, { back: '#/home' }) +
      '<div class="banner draft-note" id="draftNote" hidden><span></span><button type="button" class="btn sm light" id="draftFresh">Start fresh</button></div>' +
      '<form class="card" id="entry" novalidate>' + body +
      '<div id="formErr" class="err"></div>' +
      '<button class="btn accent" type="submit" data-next="0">Save</button>' +
      (type === 'voucher' || type === 'dueBill' || isBill ? '<button class="btn light" type="submit" data-next="1" style="margin-top:8px">Save & add next ➜</button>' : '') +
      '<p class="muted center">Saves on this phone instantly. Uploads by itself when internet is available.</p></form>';

    var form = document.getElementById('entry');
    var photos = {}, clientId = OM.uuid(), draft = null, typed = false, processing = false, saving = false;
    function lockSave() { form.querySelectorAll('button[type=submit]').forEach(function (b) { b.disabled = processing || saving; }); }
    var photoUi = bindPhotos(photos, {
      type: type, outletId: o.id,
      before: function () { draft.now(); },            // the phone may close the page while a camera or picker is open
      changed: function () { typed = true; draft.now(); },
      busy: function (on) { processing = on; lockSave(); }
    });
    function setPaid(on) {
      paidNow = state.billPaid = on;
      $app.querySelectorAll('#paySeg [data-pay]').forEach(function (x) { x.classList.toggle('on', (x.dataset.pay === '1') === on); });
      $app.querySelectorAll('.paidOnly').forEach(function (e) { e.hidden = !on; });
      $app.querySelectorAll('.dueOnly').forEach(function (e) { e.hidden = on; });
    }
    $app.querySelectorAll('#paySeg [data-pay]').forEach(function (b) {
      b.onclick = function () { setPaid(b.dataset.pay === '1'); draft.now(); };
    });
    var fast = { lastBooklet: '', vendors: {} };
    var vSel = document.getElementById('vendor');
    if (vSel) vSel.onchange = function () {
      var n = document.getElementById('vendorNew');
      n.hidden = vSel.value !== '__new';
      if (!n.hidden) { n.focus(); return; }
      // Fast filling: same category / paid by / description as last time with this vendor.
      var h = (type === 'voucher' || isBill) && fast.vendors[vSel.value];
      if (!h) return;
      var setIf = function (id, v) { var el = document.getElementById(id); if (el && v && !el.dataset.touched) el.value = v; };
      setIf('category', h.category);
      setIf('paymentMode', h.paymentMode);
      setIf('description', h.description);
      var amt = document.getElementById('amount');
      if (amt && !amt.value) amt.focus();
    };
    ['category', 'paymentMode', 'description'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.addEventListener('input', function () { el.dataset.touched = '1'; });
    });
    var nextFlag = false;
    $app.querySelectorAll('#entry button[type=submit]').forEach(function (b) {
      b.addEventListener('click', function () { nextFlag = b.dataset.next === '1'; });
    });
    if (type === 'dailyCash') {
      var dEl = document.getElementById('date');
      var showHint = function () { salesCashBills(o.id, dEl.value).then(function (t) {
        var h = document.getElementById('cashExpHint');
        if (!h) return;
        h.innerHTML = (salesCashCafe(o) ? 'This cafe pays expenses from sales cash. ' : '') +
          (t.count ? 'Bills marked <b>Sales cash</b> on ' + esc(dEl.value) + ': ' + t.count + ' · ' + inr(t.total) + '. ' : '') +
          'Type the total paid from sales cash; it lowers the cash to bank.';
      }); };
      dEl.addEventListener('change', showHint);
      showHint();
    }

    // Autosave, and bring back what was being filled when the page was closed.
    var uid = state.boot.user.id;
    draft = OM.draft.watch({ form: form, type: type, outletId: o.id, userId: uid, clientId: clientId, photos: photos,
      paid: isBill ? function () { return paidNow; } : null });
    form.addEventListener('input', function () { typed = true; });
    document.getElementById('draftFresh').onclick = function () {
      if (saving || processing) return;
      draft.clear().then(function () { if (document.contains(form)) { viewForm(type); window.scrollTo(0, 0); } });
    };
    var restored = OM.draft.load(type, o.id, uid).then(function (d) {
      if (!d || typed || !document.contains(form)) return false;
      OM.draft.apply(form, d);
      if (isBill && typeof d.paid === 'boolean') setPaid(d.paid);
      clientId = d.clientId;
      Object.keys(d.photos || {}).forEach(function (k) {
        if (d.photos[k] && d.photos[k].blob && form.querySelector('#ph-' + k)) { photos[k] = d.photos[k]; photoUi.show(k); }
      });
      draft.adopt(d);
      var note = document.getElementById('draftNote');
      note.querySelector('span').innerHTML = '<b>Restored what you were filling</b><small>Saved ' + esc(ago(new Date(d.savedAt).toISOString())) + '</small>';
      note.hidden = false;
      if (type === 'dailyCash') showHint();
      return true;
    }).catch(function (e) { console.warn('Draft not restored', e); return false; });

    if (type === 'voucher' || isBill) {
      var suggested = '';
      var suggest = function (r) {
        var f = r[0];
        fast = f;
        var bn = form.querySelector('#bookletNo');
        if (bn && f.lastBooklet && document.contains(form)) {
          var next = nextBooklet(f.lastBooklet);
          draft.expect('bookletNo', next);
          if (!r[1] && bn.value === suggested && document.activeElement !== bn) bn.value = suggested = next;   // what was typed or restored wins
          document.getElementById('bookletHint').textContent = 'Last used: ' + f.lastBooklet + ' · change if your booklet shows a different number';
        }
      };
      Promise.all([loadFastHints(o.id), restored]).then(function (r) {
        suggest(r);
        // Another phone may have used that number since: ask, and correct the suggestion while the form is filled.
        if (navigator.onLine) return refreshBoot().then(function () { return loadFastHints(o.id); }).then(function (f) { suggest([f, r[1]]); });
      }).catch(function () {});
    }

    form.onsubmit = function (ev) {
      ev.preventDefault();
      if (saving || processing) return;
      var errBox = document.getElementById('formErr');
      errBox.textContent = '';
      function val(id) { var el = document.getElementById(id); return el ? el.value.trim() : ''; }
      var payload = { clientId: clientId, outletId: o.id, date: val('date'), createdAt: nowIso() };   // same id on every try: never saved twice
      var kind = isBill ? (paidNow ? 'voucher' : 'dueBill') : type;   // what is actually saved
      var errors = [];
      if (!payload.date) errors.push('Pick a date.');
      if (payload.date > today()) errors.push('Date cannot be in the future.');

      var newVendor = '';
      if (kind === 'voucher' || kind === 'dueBill') {
        if (kind === 'voucher') payload.category = val('category');
        payload.vendor = vSel.value === '__new' ? val('vendorNew') : vSel.value;
        if (vSel.value === '__new') newVendor = payload.vendor;
        if (!payload.vendor) errors.push('Pick or type a vendor.');
        payload.amount = val('amount');
        if (!(Number(payload.amount) > 0)) errors.push('Enter an amount more than 0.');
      }
      if (kind === 'voucher') {
        payload.bookletNo = val('bookletNo');
        payload.description = val('description');
        payload.billRef = val('billRef');
        payload.paymentMode = val('paymentMode');
        if (!photos.voucher) errors.push('Add the voucher / payment proof photo or PDF.');
      } else if (kind === 'dueBill') {
        payload.billNo = isBill ? val('billRef') : val('billNo');
        payload.note = isBill ? val('description') : val('note');
      } else if (kind === 'reimburse') {
        payload.amount = val('amount');
        payload.mode = val('mode');
        payload.refNo = val('refNo');
        payload.note = val('note');
        if (!(Number(payload.amount) > 0)) errors.push('Enter an amount more than 0.');
      } else {
        payload.cashAdded = val('cashAdded') || '0';
        payload.cashExpenses = val('cashExpenses') || '0';
        payload.deposit = val('deposit') || '0';
        payload.remarks = val('remarks');
        var pb = document.getElementById('platBox');
        if (pb) payload.platforms = readPlat(pb).values;
        var neg = ['cashAdded', 'cashExpenses', 'deposit'].some(function (k) { return Number(payload[k]) < 0; }) ||
          Object.keys(payload.platforms || {}).some(function (k) { return Number(payload.platforms[k]) < 0; });
        if (neg) errors.push('Amounts cannot be negative.');
      }
      if (errors.length) { errBox.innerHTML = errors.map(esc).join('<br>'); return; }

      var btn = ev.target.querySelector('button[type=submit][data-next="' + (nextFlag ? 1 : 0) + '"]') || ev.target.querySelector('button[type=submit]');
      var goNext = nextFlag;
      saving = true;
      busy(btn, true, 'Saving…');
      lockSave();
      var stored = {};
      var slots = FORMS[kind].photos.map(function (p) { return p[0]; });   // a due bill has no voucher photo
      Object.keys(photos).forEach(function (k) { if (slots.indexOf(k) !== -1) stored[k] = { blob: photos[k].blob, mime: photos[k].mime }; });
      // A booklet number waiting on this phone must not be typed twice either.
      var dupCheck = payload.bookletNo ? OM.db.all('outbox').then(function (items) {
        var clash = items.filter(function (i) {
          return i.type === 'voucher' && i.status !== 'done' && i.clientId !== clientId && i.payload.outletId === o.id &&
            String(i.payload.bookletNo || '').toLowerCase() === payload.bookletNo.toLowerCase();
        })[0];
        if (clash) throw new Error('Booklet voucher no. ' + payload.bookletNo + ' is already saved on this phone (waiting to upload).');
      }) : Promise.resolve();
      dupCheck.then(function () { return OM.sync.enqueue(kind, payload, stored); }).then(function () { return draft.clear(); }).then(function () {
        return kind === 'voucher' ? saveFastHints(o.id, payload) : null;
      }).then(function () {
        toast((isBill ? (kind === 'voucher' ? 'Paid voucher' : 'Due bill') + ' saved' : 'Saved') + ' on phone ✓ Uploading…');
        if (newVendor) {
          // Show it in this outlet's drop-down straight away (even offline); the server adds it for good on upload.
          var vl = state.boot.lists.VENDOR = state.boot.lists.VENDOR || [];
          var known = vl.some(function (l) { return l.active && String(l.value).toLowerCase() === newVendor.toLowerCase() && (!l.outletId || l.outletId === o.id); });
          if (!known) { vl.push({ value: newVendor, outletId: o.id, active: true }); OM.db.put('kv', state.boot, 'boot'); }
        }
        if (type === 'reimburse') state.reimbursePrefill = null;
        state.stickyDate = goNext ? { type: type, outletId: o.id, date: payload.date } : null;
        if (goNext) {
          viewForm(type);   // fresh form: same date, next booklet number, focus on vendor
          var vs = document.getElementById('vendor');
          if (vs) vs.focus();
          window.scrollTo(0, 0);
          return refreshCounts().then(function () { kickSync(false); });
        }
        return refreshCounts().then(function () {
          var to = type === 'reimburse' ? '#/imprest' : '#/home';
          if (location.hash === to) render(); else location.hash = to;   // hashchange draws it once
          kickSync(false);
        });
      }).catch(function (e) {
        busy(btn, false);
        saving = false;
        lockSave();
        errBox.textContent = /Booklet/.test(e.message) ? e.message : 'Could not save on this phone: ' + e.message + '. Free some storage and try again.';
      });
    };
  }

  // ───────────── uploads (outbox) ─────────────

  var TYPE_LABEL = { voucher: 'Voucher', dueBill: 'Due bill', dailyCash: 'Daily cash', reimburse: 'Imprest received', attach: 'Photo added', stock: 'Stock count' };

  function viewUploads() {
    return OM.db.all('outbox').then(function (items) {
      if (!/^#\/uploads/.test(location.hash)) return;      // the user moved on while this was loading
      items.sort(function (a, b) { return String(b.createdAt).localeCompare(String(a.createdAt)); });
      var open = items.filter(function (i) { return i.status !== 'done'; });
      var done = items.filter(function (i) { return i.status === 'done'; }).slice(0, 30);
      function row(i) {
        var p = i.payload, id = esc(i.clientId);
        var pill = i.status === 'done' ? '<span class="pill ok">Uploaded</span>'
          : i.status === 'error' ? '<span class="pill bad">Needs fix</span>'
          : i.status === 'uploading' ? '<span class="pill blue">Uploading</span>'
          : '<span class="pill warn">Waiting</span>';
        var isOpen = i.status !== 'done';
        var other = isOpen && OM.sync.otherOwner(i, state.boot && state.boot.user);
        var amt = p.amount ? inr(p.amount) : p.deposit !== undefined ? 'Dep ' + inr(p.deposit) : '';
        var hasPhoto = isOpen && Object.keys(i.photos || {}).some(function (k) { return i.photos[k].blob; });
        var fixable = i.status === 'error' && !other && (FIX_FIELDS[i.type] || i.photoBad);
        var btns = (fixable ? '<button type="button" class="btn sm accent" data-fix="' + id + '">✏ Fix</button>' : '') +
          (hasPhoto ? '<button type="button" class="btn sm light" data-photo="' + id + '">🖼 Photo</button>' : '') +
          (i.status === 'error' && !other ? '<button type="button" class="btn sm light" data-retry="' + id + '">Retry</button>' : '') +
          (i.status === 'error' ? '<button type="button" class="btn sm danger" data-del="' + id + '">Delete</button>' : '');
        return '<div class="item"><div class="main"><b>' + esc(TYPE_LABEL[i.type]) + (p.vendor ? ' · ' + esc(p.vendor) : '') + (p.label ? ' · ' + esc(p.label) : '') + '</b>' +
          '<div class="sub">' + esc(p.date || String(p.createdAt).slice(0, 10)) + (p.bookletNo ? ' · Booklet ' + esc(p.bookletNo) : '') + ' · ' + pill + (i.serverId ? ' · ' + esc(i.serverId) : '') +
          (i.attempts && isOpen ? ' · tried ' + i.attempts + '×' : '') + '</div>' +
          (other ? '<div class="sub">Saved by ' + esc(i.owner.name) + ' — uploads when they log in on this phone</div>' : '') +
          (i.lastError && isOpen ? '<div class="err">' + esc(i.lastError) + '</div>' : '') +
          (btns ? '<div class="up-btns">' + btns + '</div>' : '') +
          '</div><div class="amt">' + esc(amt) + '</div></div>';
      }
      $app.innerHTML = header('Uploads', { sub: false }) +
        (offlineNow() ? '<div class="banner">You are offline. Entries are safe on this phone and will upload automatically.</div>' : '') +
        (state.storage && state.storage.low ? '<div class="banner bad">This phone is almost full. Free some space so that new entries can be saved.</div>' : '') +
        '<div class="card"><h2>Not uploaded yet (' + open.length + ')</h2>' +
        (open.length ? '<div class="list">' + open.map(row).join('') + '</div><button class="btn light" id="syncAll">⇪ Upload now</button>'
          : '<div class="empty">Nothing waiting ✓</div>') + '</div>' +
        '<div class="card"><h2>Recently uploaded</h2>' + (done.length ? '<div class="list">' + done.map(row).join('') + '</div>' : '<div class="empty">None yet</div>') + '</div>' +
        (state.storage ? '<p class="muted center">' + (state.storage.kept ? 'Waiting entries are protected on this phone ✓'
          : 'Install the app from More, so the phone does not clear waiting entries when space is low.') + '</p>' : '');
      var s = document.getElementById('syncAll');
      if (s) s.onclick = function () { busy(s, true, 'Uploading…'); kickSync(true).then(rerenderIfLive); };
      function on(attr, fn) {
        $app.querySelectorAll('[data-' + attr + ']').forEach(function (b) { b.onclick = function () { fn(b.dataset[attr], b); }; });
      }
      on('retry', function (id, b) {
        busy(b, true, 'Uploading…');
        OM.sync.amend(id, function () {}).then(refreshCounts).then(function () { return kickSync(false); }).then(rerenderIfLive)
          .catch(function (e) { toast('Could not retry: ' + e.message, true); rerenderIfLive(); });
      });
      on('photo', showWaitingPhoto);
      on('fix', openFix);
      on('del', function (id) {
        var it = open.filter(function (i) { return i.clientId === id; })[0];
        var who = it && OM.sync.otherOwner(it, state.boot && state.boot.user) ? ' It was saved by ' + it.owner.name + '.' : '';
        if (!confirm('Delete this entry from the phone? It was NOT saved on the server.' + who)) return;
        OM.db.del('outbox', id).then(refreshCounts).then(render).catch(function (e) { toast('Could not delete: ' + e.message, true); });
      });
    });
  }

  /** Bottom sheet; close() also runs onClose. */
  function sheet(html, onClose) {
    var ov = document.createElement('div');
    ov.className = 'sheet';
    ov.innerHTML = '<div class="sheet-card edit-card">' + html + '</div>';
    document.body.appendChild(ov);
    ov.close = function () { ov.remove(); if (onClose) onClose(); };
    return ov;
  }

  /** The photos of an entry that is still on this phone. */
  function showWaitingPhoto(clientId) {
    OM.db.get('outbox', clientId).then(function (it) {
      var kinds = Object.keys((it && it.photos) || {}).filter(function (k) { return it.photos[k].blob; });
      if (!kinds.length) { toast('The photo is uploaded already'); return rerenderIfLive(); }
      var urls = [];
      var ov = sheet('<h2>' + esc(TYPE_LABEL[it.type]) + (it.payload.vendor ? ' · ' + esc(it.payload.vendor) : '') + '</h2>' + kinds.map(function (k) {
        var u = URL.createObjectURL(it.photos[k].blob);
        urls.push(u);
        return '<p class="muted">' + esc(KIND_LABEL[k] || k) + '</p>' + (it.photos[k].mime === 'application/pdf'
          ? '<a class="btn light" target="_blank" rel="noopener" href="' + u + '">📄 Open PDF</a>'
          : '<img class="up-photo" src="' + u + '" alt="' + esc(KIND_LABEL[k] || k) + '">');
      }).join('') + '<button type="button" class="btn" data-x>Close</button>', function () { urls.forEach(function (u) { URL.revokeObjectURL(u); }); });
      ov.querySelectorAll('img').forEach(function (img) {
        img.onerror = function () { img.outerHTML = '<div class="err">This photo cannot be read any more on this phone.</div>'; };
      });
      ov.onclick = function (e) { if (e.target === ov || e.target.closest('[data-x]')) ov.close(); };
    }).catch(function (e) { toast('Could not open the photo: ' + e.message, true); });
  }

  // ───────────── fix an entry the server refused ─────────────

  /** What staff can correct before sending again: [payload key, label, kind]. */
  var FIX_FIELDS = {
    voucher: [['bookletNo', 'Voucher no. from your booklet (can be empty)', 'text'], ['date', 'Date', 'date'], ['vendor', 'Vendor', 'vendor'],
      ['amount', 'Amount (₹)', 'amount'], ['paymentMode', 'Paid by', 'pay']],
    dueBill: [['date', 'Date', 'date'], ['vendor', 'Vendor', 'vendor'], ['amount', 'Amount (₹)', 'amount'], ['billNo', 'Bill no.', 'text']],
    dailyCash: [['date', 'Date', 'date'], ['cashAdded', 'Cash collected (₹)', 'money'], ['platforms', 'Other sales, not cash (₹)', 'plat'],
      ['cashExpenses', 'Expenses paid from sales cash (₹)', 'money'], ['deposit', 'Deposited in bank (₹)', 'money']],
    reimburse: [['date', 'Date', 'date'], ['amount', 'Amount received (₹)', 'amount'], ['mode', 'Received as', 'mode'], ['refNo', 'Ref / UTR no.', 'text']]
  };

  function openFix(clientId) {
    OM.db.get('outbox', clientId).then(function (it) {
      if (!it || it.status !== 'error') { toast('This entry is not waiting for a fix any more'); return rerenderIfLive(); }
      var p = it.payload, fields = FIX_FIELDS[it.type] || [], bad = it.photoBad || '';
      var err = it.lastError || '';
      var hint = /looks already saved/i.test(err) ? 'Look in History first. If this voucher is there, close this and delete this copy, or the money is counted twice.'
        : /Booklet/i.test(err) ? 'Type the number printed on this voucher, or clear the box to save it without a number.'
        : /Daily cash for .* already saved/i.test(err) ? 'Pick the right date. If this day was already entered, close this and delete this copy. A manager can correct the saved one in History.' : '';
      function options(list, cur) {
        list = list.slice();
        if (cur && list.indexOf(cur) === -1) list.unshift(cur);
        return list.map(function (v) { return '<option' + (v === cur ? ' selected' : '') + '>' + esc(v) + '</option>'; }).join('');
      }
      var html = fields.map(function (f) {
        var k = f[0], v = p[k] === undefined || p[k] === null ? '' : p[k], id = 'fx_' + k;
        var lab = '<label for="' + id + '">' + esc(f[1]) + '</label>';
        if (f[2] === 'date') return lab + '<input id="' + id + '" type="date" max="' + today() + '" value="' + esc(v) + '">';
        if (f[2] === 'amount' || f[2] === 'money') return lab + '<input id="' + id + '" type="number" inputmode="decimal" step="0.01" min="0" value="' + esc(v) + '">';
        if (f[2] === 'pay') return lab + '<select id="' + id + '">' + options(payModes(), String(v)) + '</select>';
        if (f[2] === 'mode') return lab + '<select id="' + id + '">' + options((state.boot && state.boot.reimburseModes) || ['From cafe cash', 'Cash', 'Bank transfer', 'UPI', 'Cheque'], String(v)) + '</select>';
        if (f[2] === 'plat') { var boxes = platInputs(v || {}, p.outletId); return boxes ? '<label>' + esc(f[1]) + '</label><div id="' + id + '">' + boxes + '</div>' : ''; }
        if (f[2] === 'vendor') {
          var names = ((state.boot && state.boot.lists.VENDOR) || []).filter(function (l) { return l.active && (!l.outletId || l.outletId === p.outletId); });
          return lab + '<input id="' + id + '" list="fxVendors" autocomplete="off" value="' + esc(v) + '"><datalist id="fxVendors">' +
            names.map(function (l) { return '<option value="' + esc(l.value) + '">'; }).join('') + '</datalist>';
        }
        return lab + '<input id="' + id + '" autocomplete="off" value="' + esc(v) + '">';
      }).join('');
      var kinds = Object.keys(it.photos || {});
      if (it.type === 'voucher' && kinds.indexOf('voucher') === -1) kinds.unshift('voucher');
      var urls = [];
      var pics = kinds.map(function (k) {
        var ph = it.photos[k], u = '';
        if (ph && ph.blob && k !== bad && ph.mime !== 'application/pdf') { u = URL.createObjectURL(ph.blob); urls.push(u); }
        return '<div class="fix-ph" data-kind="' + esc(k) + '">' + (u ? '<img src="' + u + '" alt="">' : '<span class="fix-ic">' + (ph && ph.blob && k !== bad ? '📄' : '⚠') + '</span>') +
          '<span class="fix-t">' + esc(KIND_LABEL[k] || k) + '<small>' + (k === bad || !ph || !ph.blob ? 'cannot be read — add it again' : 'kept as it is') + '</small></span>' +
          '<label class="btn sm light">Change<input type="file" hidden accept="image/*,application/pdf,.pdf"></label></div>';
      }).join('');
      var ov = sheet('<h2>Fix and send again</h2><p class="muted">' + esc(TYPE_LABEL[it.type]) + '</p>' +
        (err ? '<div class="banner bad">' + esc(err) + '</div>' : '') + (hint ? '<p class="muted">' + esc(hint) + '</p>' : '') +
        '<form id="fxF" novalidate>' + html + pics + '<div class="err" id="fxErr"></div>' +
        '<button class="btn accent" type="submit">Save & upload</button><button class="btn light" type="button" data-x>Close</button></form>',
      function () { urls.forEach(function (u) { URL.revokeObjectURL(u); }); });
      var errEl = ov.querySelector('#fxErr'), fresh = {};
      ov.querySelector('[data-x]').onclick = ov.close;
      var first = /Booklet/i.test(err) ? '#fx_bookletNo' : /Daily cash|date/i.test(err) ? '#fx_date' : /amount/i.test(err) ? '#fx_amount' : '';
      if (first && ov.querySelector(first)) { ov.querySelector(first).classList.add('fix-here'); if (first === '#fx_bookletNo') ov.querySelector(first).focus(); }

      ov.querySelectorAll('.fix-ph').forEach(function (box) {
        var inp = box.querySelector('input');
        inp.onchange = function () {
          var f = inp.files && inp.files[0];
          if (!f) return;
          inp.value = '';
          errEl.textContent = '';
          var pdf = isPdf(f);
          if (pdf && f.size > MAX_PDF_BYTES) { errEl.textContent = 'PDF is too large (max 8 MB).'; return; }
          (pdf ? Promise.resolve({ blob: f, mime: 'application/pdf' }) : editPhoto(f)).then(function (ph) {
            if (!ph) return;
            fresh[box.dataset.kind] = { blob: ph.blob, mime: ph.mime };
            var pic = box.querySelector('img, .fix-ic');
            if (pdf) pic.outerHTML = '<span class="fix-ic">📄</span>';
            else { var u = URL.createObjectURL(ph.blob); urls.push(u); pic.outerHTML = '<img src="' + u + '" alt="">'; }
            box.querySelector('small').textContent = 'new · ready';
          }).catch(function (e) { errEl.textContent = e.message; });
        };
      });

      ov.querySelector('#fxF').onsubmit = function (e) {
        e.preventDefault();
        var patch = {}, errors = [];
        fields.forEach(function (f) {
          var el = ov.querySelector('#fx_' + f[0]);
          if (!el) return;
          if (f[2] === 'plat') {
            patch[f[0]] = readPlat(el).values;
            if (Object.keys(patch[f[0]]).some(function (k) { return Number(patch[f[0]][k]) < 0; })) errors.push('Amounts cannot be negative.');
            return;
          }
          var v = patch[f[0]] = el.value.trim();
          if (f[2] === 'money') {
            patch[f[0]] = v || '0';
            if (Number(v) < 0) errors.push('Amounts cannot be negative.');
          }
          if (f[2] === 'amount' && !(Number(v) > 0)) errors.push('Enter an amount more than 0.');
          if (f[2] === 'vendor' && !v) errors.push('Type a vendor.');
          if (f[2] === 'date') { if (!v) errors.push('Pick a date.'); else if (v > today()) errors.push('Date cannot be in the future.'); }
        });
        var needs = it.type === 'voucher' ? 'voucher' : it.type === 'attach' ? p.kind : '';
        var have = needs && (fresh[needs] || (needs !== bad && it.photos[needs] && it.photos[needs].blob));
        if (needs && !have) errors.push('Add the ' + (KIND_LABEL[needs] || 'photo') + ' again.');
        if (errors.length) { errEl.innerHTML = errors.filter(function (x, i, a) { return a.indexOf(x) === i; }).map(esc).join('<br>'); return; }
        var btn = ov.querySelector('button[type=submit]');
        busy(btn, true, 'Saving…');
        OM.db.all('outbox').then(function (items) {
          var clash = it.type === 'voucher' && patch.bookletNo && items.some(function (i) {
            return i.clientId !== clientId && i.type === 'voucher' && i.status !== 'done' && i.payload.outletId === p.outletId &&
              String(i.payload.bookletNo || '').toLowerCase() === patch.bookletNo.toLowerCase();
          });
          if (clash) throw new Error('Booklet voucher no. ' + patch.bookletNo + ' is on another entry waiting on this phone.');
          return OM.sync.amend(clientId, function (payload, photos) {   // same clientId, so it can never be saved twice
            Object.keys(patch).forEach(function (k) { payload[k] = patch[k]; });
            Object.keys(photos).forEach(function (k) {                  // unreadable extra photo: send the entry without it
              if (k === bad || !photos[k] || !photos[k].blob) delete photos[k];
            });
            Object.keys(fresh).forEach(function (k) { photos[k] = fresh[k]; });
          });
        }).then(function (ok) {
          if (!ok) throw new Error('This entry is uploading right now. Wait a moment and look again.');
          ov.close();
          toast('Saved on phone ✓ Uploading…');
          if (patch.bookletNo && patch.bookletNo !== p.bookletNo) saveFastHints(p.outletId, { bookletNo: patch.bookletNo });
          return refreshCounts().then(function () { render(); return kickSync(false); }).then(rerenderIfLive);
        }).catch(function (x) { busy(btn, false); errEl.textContent = x.message; });
      };
    }).catch(function (e) { report('fix', e); toast('Could not open this entry: ' + e.message, true); });
  }

  // ───────────── history ─────────────

  var histTab = 'vouchers';

  function viewHistory() {
    var o = outlet();
    if (!o) { location.hash = '#/home'; return; }
    var key = 'history_' + o.id;
    $app.innerHTML = header('History', { outletPicker: true }) + '<div id="hist">' + skeleton(5) + '</div>';
    bindOutletPicker();
    OM.db.get('cache', key).then(function (cached) {
      if (isFresh(cached)) return drawHistory(cached, false);   // just fetched, nothing saved since: no server call
      if (cached) drawHistory(cached, true);
      return OM.api.call('history', { outletId: o.id, days: 45 }).then(function (data) {
        data.fetchedAt = nowIso();
        return OM.db.put('cache', data, key).then(function () { if (outlet() && outlet().id === o.id) drawHistory(data, false); });
      }).catch(function (e) {
        if (e instanceof OM.api.ApiError && e.code === 'AUTH') return logout(true);
        var el = document.getElementById('hist');
        if (!el) return;
        if (!cached) { el.innerHTML = loadError(e.message, 'History needs internet the first time.', 'histRetry'); document.getElementById('histRetry').onclick = viewHistory; }
        else { drawHistory(cached, false, true); toast('Showing saved copy — ' + e.message, true); }
      });
    });
  }

  function drawHistory(data, stale, offline) {
    var el = document.getElementById('hist');
    if (!el) return;
    var seg = '<div class="seg">' + [['vouchers', 'Vouchers'], ['due', 'Due bills'], ['daily', 'Daily cash'], ['summary', 'Summary']].map(function (t) {
      return '<button data-t="' + t[0] + '" class="' + (histTab === t[0] ? 'on' : '') + '">' + t[1] + '</button>';
    }).join('') + '</div>';
    var note = freshNote(data.fetchedAt, stale, offline) + '<p class="muted center">Since ' + esc(data.since) + '</p>';
    var html = '';
    if (histTab === 'vouchers') {
      html = data.vouchers.length ? data.vouchers.map(function (v) {
        return '<div class="item"><div class="main"><b>' + esc(v.Vendor_Name) + (v.Category ? ' · ' + esc(v.Category) : '') + '</b>' +
          '<div class="sub">' + esc(v.Date) + ' · ' + esc(v.Voucher_ID) + (v.Booklet_No ? ' · Booklet ' + esc(v.Booklet_No) : '') + (v.Description ? ' · ' + esc(v.Description) : '') + '</div>' +
          '<div class="sub">' + esc(v.Submitted_By) + (v.Voucher_Photo_URL ? ' · <a target="_blank" rel="noopener" href="' + esc(v.Voucher_Photo_URL) + '">voucher</a>' : '') +
          (v.Bill_Photo_URL ? ' · <a target="_blank" rel="noopener" href="' + esc(v.Bill_Photo_URL) + '">bill</a>' : '') + '</div>' +
          (!v.Voucher_Photo_URL || !v.Bill_Photo_URL ? '<div class="sub" style="margin-top:6px">' +
            (!v.Voucher_Photo_URL ? addPhotoBtn('voucher', v.Voucher_ID, 'voucher', v.Outlet_ID) : '') +
            (!v.Bill_Photo_URL ? addPhotoBtn('voucher', v.Voucher_ID, 'bill', v.Outlet_ID) : '') + '</div>' : '') +
          (isManager() ? '<div class="sub" style="margin-top:6px">' + editBtn('voucher', v.Voucher_ID) + '</div>' : '') + '</div>' +
          '<div class="amt">' + inr(v.Amount_INR) + '</div></div>';
      }).join('') : '<div class="empty">No vouchers</div>';
    } else if (histTab === 'due') {
      var dueTotal = data.dueBills.filter(function (b) { return b.Status === 'DUE'; }).reduce(function (s, b) { return s + Number(b.Amount_INR || 0); }, 0);
      html = '<div class="stat"><span>Total due</span><b>' + inr(dueTotal) + '</b></div>' + (data.dueBills.length ? data.dueBills.map(function (b) {
        return '<div class="item"><div class="main"><b>' + esc(b.Vendor_Name) + '</b><div class="sub">' + esc(b.Date) + ' · ' + esc(b.Bill_ID) +
          (b.Bill_No ? ' · Bill ' + esc(b.Bill_No) : '') + ' · ' + (b.Status === 'PAID' ? '<span class="pill ok">Paid ' + esc(b.Paid_On) + '</span>' +
            (b.Pay_Mode ? ' · ' + esc(b.Pay_Mode) : '') + (b.Pay_Ref ? ' · ' + esc(b.Pay_Ref) : '') : '<span class="pill warn">Due</span>') + '</div>' +
          (b.Note ? '<div class="sub">' + esc(b.Note) + '</div>' : '') +
          (b.Bill_Photo_URL ? '<div class="sub"><a target="_blank" rel="noopener" href="' + esc(b.Bill_Photo_URL) + '">bill photo</a></div>'
            : '<div class="sub" style="margin-top:6px">' + addPhotoBtn('dueBill', b.Bill_ID, 'bill', b.Outlet_ID) + '</div>') +
          (isManager() ? '<div class="sub" style="margin-top:6px">' + (b.Status === 'DUE' ? '<button class="btn sm light" data-paid="' + esc(b.Bill_ID) + '" data-plabel="' + esc(b.Vendor_Name + ' · ' + inr(b.Amount_INR)) + '">Mark paid</button> ' : '') +
            editBtn('dueBill', b.Bill_ID) + '</div>' : '') +
          '</div><div class="amt">' + inr(b.Amount_INR) + '</div></div>';
      }).join('') : '<div class="empty">No due bills</div>');
    } else if (histTab === 'daily') {
      html = data.dailyCash.length ? data.dailyCash.map(function (d) {
        var pt = platText(d.Platform_Sales);
        return '<div class="item"><div class="main"><b>' + esc(d.Date) + '</b><div class="sub">Cash ' + inr(d.Cash_Added_For_Banking) +
          (Number(d.Cash_Expenses) ? ' · Expenses ' + inr(d.Cash_Expenses) : '') + ' · Deposit ' + inr(d.Deposit) + '</div>' + (pt ? '<div class="sub">' + pt + '</div>' : '') +
          (d.Remarks ? '<div class="sub">' + esc(d.Remarks) + '</div>' : '') + '<div class="sub">' + esc(d.Submitted_By) +
          (d.Deposit_Slip_URL ? ' · <a target="_blank" rel="noopener" href="' + esc(d.Deposit_Slip_URL) + '">deposit slip</a>' : '') + '</div>' +
          (!d.Deposit_Slip_URL && Number(d.Deposit) > 0 ? '<div class="sub" style="margin-top:6px">' + addPhotoBtn('dailyCash', d.Entry_ID, 'slip', d.Outlet_ID) + '</div>' : '') +
          (isManager() ? '<div class="sub" style="margin-top:6px">' + editBtn('dailyCash', d.Entry_ID) + '</div>' : '') + '</div></div>';
      }).join('') : '<div class="empty">No daily cash entries</div>';
    } else {
      var month = today().slice(0, 7);
      var byCat = {};
      var mTotal = 0;
      data.vouchers.filter(function (v) { return String(v.Date).slice(0, 7) === month; }).forEach(function (v) {
        var c = v.Category || v.Vendor_Name || 'Other';
        byCat[c] = (byCat[c] || 0) + Number(v.Amount_INR || 0);
        mTotal += Number(v.Amount_INR || 0);
      });
      var cats = Object.keys(byCat).sort(function (a, b) { return byCat[b] - byCat[a]; });
      html = '<div class="stat"><span>Petty expense this month</span><b>' + inr(mTotal) + '</b></div>' +
        (cats.length ? cats.map(function (c) { return '<div class="stat"><span>' + esc(c) + '</span><span>' + inr(byCat[c]) + '</span></div>'; }).join('') : '<div class="empty">No vouchers this month</div>');
    }
    el.innerHTML = seg + '<div class="card list">' + html + '</div>' + note;
    el.querySelectorAll('[data-t]').forEach(function (b) { b.onclick = function () { histTab = b.dataset.t; drawHistory(data, stale, offline); }; });
    bindAddPhoto(el, function () { drawHistory(data, stale, offline); });
    bindEdit(el, viewHistory);
    bindPaid(el, viewHistory);
  }

  function bindPaid(scope, after) {
    scope.querySelectorAll('[data-paid]').forEach(function (b) {
      b.onclick = function () { payDue(b.dataset.paid, b.dataset.plabel, after); };
    });
  }

  // ───────────── imprest ─────────────

  function viewImprest() {
    var o = outlet();
    if (!o) { location.hash = '#/home'; return; }
    var month = state.impMonth || today().slice(0, 7);
    var key = 'imprest_' + o.id + '_' + month;
    var cashOnly = salesCashCafe(o);                    // no imprest here: only the banking sheet
    var bankTab = cashOnly || state.impTab === 'banking';
    $app.innerHTML = header(cashOnly ? 'Banking sheet' : 'Imprest & banking', { outletPicker: true }) +
      (cashOnly ? '' : '<div class="seg" id="impSeg"><button type="button" data-it="imprest" class="' + (bankTab ? '' : 'on') + '">📒 Imprest</button>' +
      '<button type="button" data-it="banking" class="' + (bankTab ? 'on' : '') + '">🏦 Banking sheet</button></div>') +
      '<div class="card"><label for="impMonth">Month</label><input id="impMonth" type="month" value="' + esc(month) + '" max="' + today().slice(0, 7) + '">' +
      (bankTab ? '<a class="btn accent" href="#/new/dailyCash">💰 Daily cash</a>'
        : '<a class="btn accent" href="#/new/reimburse" id="impAdd">🔁 Record imprest received</a>') + '</div>' +
      '<div id="imp">' + skeleton(6) + '</div>';
    bindOutletPicker();
    $app.querySelectorAll('#impSeg [data-it]').forEach(function (b) {
      b.onclick = function () { state.impTab = b.dataset.it; viewImprest(); };
    });
    document.getElementById('impMonth').onchange = function (ev) {
      if (/^\d{4}-\d{2}$/.test(ev.target.value)) { state.impMonth = ev.target.value; viewImprest(); }
    };
    OM.db.get('cache', key).then(function (cached) {
      if (isFresh(cached)) return drawImprest(cached, false);   // just fetched, nothing saved since: no server call
      if (cached) drawImprest(cached, true);
      return OM.api.call('imprest', { outletId: o.id, month: month }).then(function (data) {
        data.fetchedAt = nowIso();
        return OM.db.put('cache', data, key).then(function () {
          if (outlet() && outlet().id === o.id && (state.impMonth || today().slice(0, 7)) === month) drawImprest(data, false);
        });
      }).catch(function (e) {
        if (e instanceof OM.api.ApiError && e.code === 'AUTH') return logout(true);
        var el = document.getElementById('imp');
        if (!el) return;
        if (!cached) { el.innerHTML = loadError(e.message, 'Imprest needs internet the first time.', 'impRetry'); document.getElementById('impRetry').onclick = viewImprest; }
        else { drawImprest(cached, false, true); toast('Showing saved copy — ' + e.message, true); }
      });
    });
  }

  function drawImprest(L, stale, offline) {
    var el = document.getElementById('imp');
    if (!el) return;
    var thisMonth = L.month === today().slice(0, 7);
    state.reimbursePrefill = thisMonth ? { outletId: L.outletId, amount: L.toReimburse } : null;
    var setupHint = !L.imprestAmount ? '<div class="banner">Imprest amount for this outlet is ₹0. ' +
      (isAdmin() ? 'Set it in <a href="#/admin/outlets/' + esc(L.outletId) + '">More → Outlets</a> (e.g. 20000).' : 'Ask your admin to set it.') + '</div>' : '';
    var cats = Object.keys(L.byCategory).sort(function (a, b) { return L.byCategory[b] - L.byCategory[a]; });
    var lines = L.lines.slice().reverse().map(function (l) {
      var isIn = l.kind === 'IN';
      var notImprest = !isIn && !l.spent;
      var src = l.src || (isIn ? 'reimburse' : 'voucher');
      var slot = src === 'reimburse' ? 'proof' : src === 'dueBill' ? 'bill' : 'voucher';
      return '<div class="item"><div class="main"><b>' + esc(l.party) + (l.category ? ' · ' + esc(l.category) : '') + '</b>' +
        '<div class="sub">' + esc(l.date) + ' · ' + esc(l.ref) + (l.desc ? ' · ' + esc(l.desc) : '') + '</div>' +
        '<div class="sub">' + (notImprest ? '<span class="pill">' + esc(l.mode) + ' · not from imprest</span> · ' : '') +
        'Balance ' + inr(l.balance) + (l.url ? ' · <a target="_blank" rel="noopener" href="' + esc(l.url) + '">' + (isIn ? 'proof' : 'voucher') + '</a>' : '') + '</div>' +
        (src === 'dueBill' ? '<div class="sub"><span class="pill">Due bill paid in imprest cash</span></div>' : '') +
        (!l.url || isManager() ? '<div class="sub" style="margin-top:6px">' + (!l.url ? addPhotoBtn(src, l.ref, slot, L.outletId) : '') +
          editBtn(src, l.ref) + '</div>' : '') + '</div>' +
        '<div class="amt" style="color:' + (isIn ? 'var(--ok)' : notImprest ? 'var(--muted)' : 'inherit') + '">' + (isIn ? '+' : '−') + inr(l.amount) + '</div></div>';
    }).join('');
    var tools = isManager() ? '<div class="card"><h2>Imprest & banking register (Google Sheet)</h2>' +
      '<p class="muted">' + (L.expenseFrom === 'SALES_CASH' ? 'Date-wise banking sheet with cash expenses and platform sales.' : 'Date-wise imprest register with expense heads, and the banking sheet with platform sales.') + ' Updated automatically every morning.</p>' +
      '<button class="btn light" data-build="' + esc(L.outletId) + '">📄 Open sheet — ' + esc(L.outletName) + '</button>' +
      (isAdmin() || activeOutlets().length > 1 ? '<button class="btn light" data-build="ALL">📚 Build for all outlets</button>' : '') +
      '<div id="buildMsg" class="muted"></div></div>' : '';
    if (state.impTab === 'banking' || L.expenseFrom === 'SALES_CASH') {
      el.innerHTML = bankingHtml(L) + tools + freshNote(L.fetchedAt, stale, offline);
      bindAddPhoto(el, function () { drawImprest(L, stale, offline); });
      bindEdit(el, viewImprest);
      bindBuild(el, L);
      return;
    }
    el.innerHTML = setupHint +
      '<div class="card"><h2>' + esc(L.monthLabel) + '</h2>' +
      '<div class="stat"><span>Imprest amount (fixed)</span><span>' + inr(L.imprestAmount) + '</span></div>' +
      '<div class="stat"><span>Opening balance</span><span>' + inr(L.opening) + '</span></div>' +
      '<div class="stat"><span>Received (reimbursed)</span><span style="color:var(--ok)">+' + inr(L.received) + '</span></div>' +
      '<div class="stat"><span>Spent from imprest</span><span>−' + inr(L.spent) + '</span></div>' +
      '<div class="stat"><span>' + (thisMonth ? 'Cash in hand now' : 'Closing balance') + '</span><b>' + inr(L.closing) + '</b></div>' +
      (L.toReimburse >= 0
        ? '<div class="stat"><span>To reimburse</span><b style="color:' + (L.toReimburse > 0 ? 'var(--warn)' : 'var(--ok)') + '">' + inr(L.toReimburse) + '</b></div>'
        : '<div class="stat"><span>Extra received (more than imprest)</span><b style="color:var(--bad)">' + inr(-L.toReimburse) + '</b></div>') +
      (L.otherPaid ? '<div class="stat"><span class="muted">Paid by UPI etc. (not from imprest)</span><span class="muted">' + inr(L.otherPaid) + '</span></div>' : '') +
      '</div>' +
      (L.banking ? '<div class="card"><div class="stat"><span>Cash banking due</span><b style="color:' + (L.banking.closing > 0 ? 'var(--warn)' : 'var(--ok)') + '">' +
        inr(L.banking.closing) + '</b></div>' +
        '<button type="button" class="btn light" id="toBank">🏦 Open banking sheet</button></div>' : '') +
      '<div class="card"><h2>Expense heads</h2>' + (cats.length ? cats.map(function (c) {
        return '<div class="stat"><span>' + esc(c) + '</span><span>' + inr(L.byCategory[c]) + '</span></div>';
      }).join('') : '<div class="empty">No expenses this month</div>') + '</div>' +
      '<div class="card list"><h2>Register</h2>' + (lines || '<div class="empty">No entries this month</div>') + '</div>' + tools +
      freshNote(L.fetchedAt, stale, offline);
    bindAddPhoto(el, function () { drawImprest(L, stale, offline); });
    bindEdit(el, viewImprest);
    var tb = document.getElementById('toBank');
    if (tb) tb.onclick = function () { state.impTab = 'banking'; viewImprest(); };
    bindBuild(el, L);
  }

  /** Banking sheet of one month: cash to bank, sales per platform, date-wise table. */
  function bankingHtml(L) {
    var B = L.banking || { days: [], platforms: [], platformNames: [] };
    var PN = B.platformNames || [];
    var plat = (B.platforms || []).map(function (p) {
      return '<div class="stat"><span>' + esc(p.name) + '</span><span>' + inr(p.sales) + '</span></div>';
    }).join('');
    var th = function (t) { return '<th>' + esc(t) + '</th>'; };
    var td = function (n) { return '<td class="n">' + (n ? inr(n) : '') + '</td>'; };
    var imp = L.expenseFrom !== 'SALES_CASH';
    var table = B.days.length ? '<div class="tbl"><table><thead><tr>' + th('Date') + th('Cash') + th('Expenses') + th('Deposited') + (imp ? th('To imprest') : '') + th('Cash due') +
      PN.map(function (n) { return th(n); }).join('') + th('Total sales') + '</tr></thead><tbody>' +
      B.days.map(function (x) {
        return '<tr><td>' + esc(x.date.slice(8)) + '</td>' + td(x.collected) + td(x.expenses) + td(x.deposit) + (imp ? td(x.toImprest) : '') + '<td class="n"><b>' + inr(x.due) + '</b></td>' +
          PN.map(function (n) { return td(x.sales[n]); }).join('') + '<td class="n"><b>' + inr(x.totalSales) + '</b></td></tr>';
      }).join('') + '</tbody><tfoot><tr><td>Total</td>' + td(B.collected) + td(B.expenses) + td(B.deposited) + (imp ? td(B.toImprest) : '') + '<td class="n">' + inr(B.closing) + '</td>' +
      B.platforms.map(function (p) { return td(p.sales); }).join('') + td(B.totalSales) +
      '</tr></tfoot></table></div>' : '<div class="empty">No daily cash this month</div>';
    return '<div class="card"><h2>' + esc(L.monthLabel) + ' — cash to bank</h2>' +
      '<div class="stat"><span>Opening banking due</span><span>' + inr(B.opening) + '</span></div>' +
      '<div class="stat"><span>Cash collected</span><span style="color:var(--ok)">+' + inr(B.collected) + '</span></div>' +
      '<div class="stat"><span>Expenses paid from sales cash</span><span>−' + inr(B.expenses) + '</span></div>' +
      '<div class="stat"><span>Deposited in bank</span><span>−' + inr(B.deposited) + '</span></div>' +
      (imp || B.toImprest ? '<div class="stat"><span>Used to refill imprest</span><span>−' + inr(B.toImprest) + '</span></div>' : '') +
      '<div class="stat"><span>Cash banking due</span><b style="color:' + (B.closing > 0 ? 'var(--warn)' : 'var(--ok)') + '">' + inr(B.closing) + '</b></div></div>' +
      '<div class="card"><h2>Sales</h2>' +
      '<div class="stat"><span>Cash</span><span>' + inr(B.collected) + '</span></div>' + plat +
      '<div class="stat"><span>Other sales (not cash)</span><span>' + inr(B.platformSales) + '</span></div>' +
      '<div class="stat"><span>Total sales</span><b>' + inr(B.totalSales) + '</b></div>' +
      (PN.length ? '' : '<div class="empty">No platforms set for this cafe.</div>') + '</div>' +
      '<div class="card"><h2>Date wise</h2>' + table + '</div>';
  }

  /** Bills marked "Sales cash" for one cafe and day: on this phone (waiting) + from the last History download. */
  function salesCashBills(oid, date) {
    var seen = {}, total = 0, count = 0;
    function add(cid, amt) { if (cid && seen[cid]) return; if (cid) seen[cid] = 1; total += Number(amt) || 0; count++; }
    return Promise.all([OM.db.all('outbox'), OM.db.get('cache', 'history_' + oid)]).then(function (r) {
      (r[0] || []).forEach(function (i) {
        if (i.type === 'voucher' && i.payload.outletId === oid && i.payload.date === date && i.payload.paymentMode === 'Sales cash') add(i.payload.clientId, i.payload.amount);
      });
      ((r[1] && r[1].vouchers) || []).forEach(function (v) {
        if (String(v.Date) === date && v.Payment_Mode === 'Sales cash') add(v.Client_ID, v.Amount_INR);
      });
      return { total: Math.round(total * 100) / 100, count: count };
    }).catch(function () { return { total: 0, count: 0 }; });
  }

  /** "Paid by" choices for a bill; the cafe's usual way first (Sales cash or Imprest Cash). */
  function payModeOptions(o) {
    var modes = listFor('PAYMENT_MODE');
    var first = salesCashCafe(o) ? 'Sales cash' : 'Imprest Cash';
    if (modes.indexOf(first) === -1) modes.unshift(first);
    modes = [first].concat(modes.filter(function (m) { return m !== first; }));
    return modes.map(function (v) { return '<option>' + esc(v) + '</option>'; }).join('');
  }

  function bindBuild(el, L) {
    el.querySelectorAll('[data-build]').forEach(function (b) {
      b.onclick = function () {
        var win = window.open('', '_blank');   // open now, while the tap still counts, so the browser allows it
        busy(b, true, 'Building sheet…');
        OM.api.call('buildImprestSheet', { outletId: b.dataset.build, month: L.month }).then(function (r) {
          busy(b, false);
          document.getElementById('buildMsg').innerHTML = 'Ready: <a target="_blank" rel="noopener" href="' + esc(r.url) + '">open imprest register</a> (' + esc(r.sheets.join(', ')) + ')';
          if (win) win.location = r.url;
        }).catch(function (e) { if (win) win.close(); busy(b, false); apiError(e); });
      };
    });
  }

  // ───────────── accounts: vouchers + bills, grouped, exportable ─────────────

  var acc = null;   // remembered filters for this session

  function monthStart() { return today().slice(0, 8) + '01'; }

  function viewAccounts() {
    if (!acc) acc = { outletId: activeOutlets().length > 1 ? 'ALL' : (outlet() ? outlet().id : 'ALL'), from: monthStart(), to: today(),
      vendor: '', type: 'all', group: 'date', status: 'all', q: '' };
    if (acc.status === undefined) { acc.status = 'all'; acc.q = ''; }
    var outs = activeOutlets();
    $app.innerHTML = header('Accounts', { sub: false }) +
      '<form class="card" id="accF">' +
      (outs.length > 1 ? '<label for="aOut">Outlet</label><select id="aOut"><option value="ALL">All outlets</option>' +
        outs.map(function (o) { return '<option value="' + esc(o.id) + '"' + (acc.outletId === o.id ? ' selected' : '') + '>' + esc(o.name) + '</option>'; }).join('') + '</select>' : '') +
      '<div class="row"><div><label for="aFrom">From</label><input id="aFrom" type="date" value="' + esc(acc.from) + '" max="' + today() + '"></div>' +
      '<div><label for="aTo">To</label><input id="aTo" type="date" value="' + esc(acc.to) + '" max="' + today() + '"></div></div>' +
      '<div class="row"><div><label for="aType">Show</label><select id="aType">' +
        [['all', 'Bills + vouchers'], ['bills', 'Bills only'], ['vouchers', 'Vouchers only']].map(function (t) {
          return '<option value="' + t[0] + '"' + (acc.type === t[0] ? ' selected' : '') + '>' + t[1] + '</option>'; }).join('') + '</select></div>' +
      '<div><label for="aStatus">Paid / unpaid</label><select id="aStatus">' +
        [['all', 'Paid + unpaid'], ['paid', 'Paid'], ['unpaid', 'Unpaid (due)'], ['cancelled', 'Cancelled entries']].map(function (t) {
          return '<option value="' + t[0] + '"' + (acc.status === t[0] ? ' selected' : '') + '>' + t[1] + '</option>'; }).join('') + '</select></div></div>' +
      '<label for="aVendor">Vendor</label><input id="aVendor" list="aVendors" placeholder="Any vendor" value="' + esc(acc.vendor) + '">' +
      '<datalist id="aVendors">' + listFor('VENDOR').map(function (x) { return '<option value="' + esc(x) + '">'; }).join('') + '</datalist>' +
      '<button class="btn accent" type="submit">Show</button></form>' +
      '<div class="card search"><input id="aQ" type="search" placeholder="🔍 Search: number, booklet no., vendor, item, amount…" value="' + esc(acc.q) + '"></div>' +
      '<div class="seg" id="accG">' + [['date', 'Date wise'], ['vendor', 'Vendor wise'], ['voucher', 'Voucher wise']].map(function (t) {
        return '<button type="button" data-g="' + t[0] + '" class="' + (acc.group === t[0] ? 'on' : '') + '">' + t[1] + '</button>'; }).join('') + '</div>' +
      '<div id="accOut">' + skeleton(5) + '</div>';
    document.getElementById('accF').onsubmit = function (e) {
      e.preventDefault();
      var o = document.getElementById('aOut');
      acc.outletId = o ? o.value : (outlet() ? outlet().id : 'ALL');
      acc.from = document.getElementById('aFrom').value; acc.to = document.getElementById('aTo').value;
      acc.type = document.getElementById('aType').value; acc.vendor = document.getElementById('aVendor').value.trim();
      acc.status = document.getElementById('aStatus').value;
      loadAccounts();
    };
    var qt;
    document.getElementById('aQ').oninput = function () {
      var v = this.value;
      clearTimeout(qt);
      qt = setTimeout(function () { acc.q = v.trim(); if (acc.data) drawAccounts(acc.data); }, 150);
    };
    document.querySelectorAll('#accG [data-g]').forEach(function (b) {
      b.onclick = function () {
        acc.group = b.dataset.g;
        document.querySelectorAll('#accG [data-g]').forEach(function (x) { x.classList.toggle('on', x === b); });
        if (acc.data) drawAccounts(acc.data);
      };
    });
    loadAccounts();
  }

  /**
   * Shows the last list saved for these same filters at once, then asks the server (skipped when that copy
   * is under a minute old and nothing was saved since). Only the latest filter set is kept on the phone.
   */
  function loadAccounts() {
    var el = document.getElementById('accOut');
    if (!el) return;
    var q = { outletId: acc.outletId, from: acc.from, to: acc.to, vendor: acc.vendor, type: acc.type, status: acc.status };
    var sig = JSON.stringify(q);
    var job = acc.job = {};
    OM.db.get('cache', 'accounts_last').then(function (c) {
      var cached = c && c.sig === sig ? c.data : null;
      if (job !== acc.job) return;
      if (cached) { acc.data = cached; drawAccounts(cached, isFresh(cached) ? '' : 'stale'); }
      else el.innerHTML = skeleton(5);
      if (isFresh(cached)) return;
      return OM.api.call('accounts', q).then(function (d) {
        d.fetchedAt = nowIso();
        OM.db.put('cache', { sig: sig, data: d }, 'accounts_last').catch(function () {});
        if (job !== acc.job) return;
        acc.data = d;
        if (document.getElementById('accOut')) drawAccounts(d, '');
      }).catch(function (e) {
        if (e instanceof OM.api.ApiError && e.code === 'AUTH') return logout(true);
        if (job !== acc.job || !document.getElementById('accOut')) return;
        if (cached) { drawAccounts(cached, 'offline'); toast('Showing saved copy — ' + e.message, true); return; }
        el.innerHTML = loadError(e.message, 'Accounts needs internet.', 'accRetry');
        document.getElementById('accRetry').onclick = loadAccounts;
      });
    });
  }

  /** Splits rows into [{key, label, rows, total}] for the chosen grouping. */
  function groupRows(rows, by) {
    if (by === 'voucher') {
      var sorted = rows.slice().sort(function (a, b) { return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; });
      return [{ key: 'all', label: '', rows: sorted, total: sorted.reduce(function (s, r) { return s + r.amount; }, 0) }];
    }
    var map = {}, order = [];
    rows.forEach(function (r) {
      var k = by === 'vendor' ? (r.vendor || '—') : r.date;
      if (!map[k]) { map[k] = { key: k, label: k, rows: [], total: 0 }; order.push(k); }
      map[k].rows.push(r); map[k].total += r.amount;
    });
    var groups = order.map(function (k) { return map[k]; });
    if (by === 'vendor') groups.sort(function (a, b) { return b.total - a.total; });
    return groups;
  }

  function accRow(r) {
    var links = (r.voucherUrl ? '<a target="_blank" rel="noopener" href="' + esc(r.voucherUrl) + '">voucher</a>' : '') +
      (r.billUrl ? (r.voucherUrl ? ' · ' : '') + '<a target="_blank" rel="noopener" href="' + esc(r.billUrl) + '">bill</a>' : '');
    var add = r.kind === 'Voucher'
      ? (!r.voucherUrl ? addPhotoBtn('voucher', r.id, 'voucher', r.outletId) : '') + (!r.billUrl ? addPhotoBtn('voucher', r.id, 'bill', r.outletId) : '')
      : (!r.billUrl ? addPhotoBtn('dueBill', r.id, 'bill', r.outletId) : '');
    if (r.cancelled) add = '';
    var tools = r.cancelled ? '<div class="sub"><span class="pill bad">Cancelled</span> ' + esc(r.cancelled) + '</div>'
      : (add || isManager() ? '<div class="sub" style="margin-top:6px">' + add +
        (isManager() && r.kind !== 'Voucher' && r.status === 'Due' ? '<button class="btn sm light" data-paid="' + esc(r.id) + '" data-plabel="' + esc(r.vendor + ' · ' + inr(r.amount)) + '">Mark paid</button> ' : '') +
        editBtn(r.kind === 'Voucher' ? 'voucher' : 'dueBill', r.id) + '</div>' : '');
    return '<div class="item"><div class="main"><b>' + esc(r.vendor) + (r.category ? ' · ' + esc(r.category) : '') + '</b>' +
      '<div class="sub">' + esc(r.date) + ' · ' + esc(r.id) + (r.booklet ? ' · Booklet ' + esc(r.booklet) : '') + (r.ref ? ' · Ref ' + esc(r.ref) : '') + ' · ' + esc(r.outlet) + '</div>' +
      '<div class="sub"><span class="pill' + (r.kind === 'Voucher' ? '' : r.status === 'Due' ? ' warn' : ' ok') + '">' + esc(r.kind === 'Voucher' ? r.status : r.kind + ' · ' + r.status) + '</span>' +
      (r.description ? ' · ' + esc(r.description) : '') + (links ? ' · ' + links : '') + '</div>' +
      tools + '</div><div class="amt"' + (r.cancelled ? ' style="text-decoration:line-through;color:var(--muted)"' : '') + '>' + inr(r.amount) + '</div></div>';
  }

  /** Same matching as the server's search, so the PDF holds exactly what is on screen. */
  function accMatches(r, q) {
    return [r.id, r.booklet, r.vendor, r.category, r.description, r.ref, r.outlet, r.status, r.date, String(r.amount)]
      .join(' ').toLowerCase().indexOf(q) !== -1;
  }

  function drawAccounts(full, mode) {
    var el = document.getElementById('accOut');
    if (!el) return;
    if (mode === undefined) mode = acc.mode || '';
    acc.mode = mode;
    var q = (acc.q || '').toLowerCase();
    var rows = q ? full.rows.filter(function (r) { return accMatches(r, q); }) : full.rows;
    var d = { from: full.from, to: full.to, rows: rows, total: 0, paidTotal: 0 };
    rows.forEach(function (r) { d.total += r.amount; if (!r.cancelled && r.paid !== false && (r.kind === 'Voucher' || /^Paid/.test(r.status))) d.paidTotal += r.amount; });
    var showingCancelled = acc.status === 'cancelled';
    d.unpaidTotal = d.total - d.paidTotal;
    var groups = groupRows(d.rows, acc.group);
    var vCount = d.rows.filter(function (r) { return r.kind === 'Voucher'; }).length;
    var missing = d.rows.filter(function (r) { return r.kind === 'Voucher' ? (!r.voucherUrl || !r.billUrl) : !r.billUrl; }).length;
    el.innerHTML = '<div class="card"><div class="stat"><span>' + esc(d.from) + ' → ' + esc(d.to) + '</span><b>' + inr(d.total) + '</b></div>' +
      '<div class="stat"><span>Vouchers / bills</span><span>' + vCount + ' / ' + (d.rows.length - vCount) + '</span></div>' +
      (showingCancelled ? '<div class="stat"><span>Showing</span><span class="pill bad">Cancelled entries — not counted anywhere</span></div>' :
      '<div class="stat"><span>Paid</span><span style="color:var(--ok)">' + inr(d.paidTotal) + '</span></div>' +
      '<div class="stat"><span>Unpaid (due)</span><span style="color:var(--warn)">' + inr(d.unpaidTotal) + '</span></div>') +
      (q ? '<div class="stat"><span>Search</span><span class="pill">"' + esc(acc.q) + '" · ' + rows.length + ' found</span></div>' : '') +
      (missing ? '<div class="stat"><span>Missing a photo</span><span class="pill warn">' + missing + '</span></div>' : '') +
      '<div class="row" style="margin-top:10px"><div><button type="button" class="btn light" id="accCsv">⬇ Excel (CSV)</button></div>' +
      '<div><button type="button" class="btn light" id="accPrint">🖨 Print list</button></div></div>' +
      '<button type="button" class="btn accent" id="accPics" style="margin-top:8px">📄 PDF with photos — exactly this list</button>' +
      '<a class="btn light" href="#/pdfs" style="margin-top:8px">📅 PDF record — dates already done</a></div>' +
      (d.rows.length ? groups.map(function (gp) {
        return '<div class="card list">' + (gp.label ? '<div class="stat"><b>' + esc(gp.label) + '</b><b>' + inr(gp.total) + '</b></div>' : '') +
          gp.rows.map(accRow).join('') + '</div>';
      }).join('') : '<div class="card empty"><div class="empty-ic">🗂</div>Nothing in this period</div>') +
      (full.fetchedAt ? freshNote(full.fetchedAt, mode === 'stale', mode === 'offline') : '');
    document.getElementById('accCsv').onclick = function () { exportCsv(d, groups); };
    document.getElementById('accPrint').onclick = function () { printAccounts(d, groups); };
    document.getElementById('accPics').onclick = function () {
      if (!d.rows.length) { toast('Nothing in this list', true); return; }
      pdfProgress.make(accTitle(d), [{ req: { outletId: acc.outletId, from: acc.from, to: acc.to, vendor: acc.vendor, type: acc.type,
        status: acc.status, q: acc.q, group: acc.group } }]);
    };
    bindAddPhoto(el, function () { drawAccounts(full); });
    bindEdit(el, loadAccounts);
    bindPaid(el, loadAccounts);
  }

  function accOutletName() {
    return acc.outletId === 'ALL' ? 'All outlets' : ((activeOutlets().filter(function (x) { return x.id === acc.outletId; })[0] || {}).name || '');
  }
  function accTitle(d, noOutlet) {
    var o = accOutletName();
    var g = { date: 'Date wise', vendor: 'Vendor wise', voucher: 'Voucher wise' }[acc.group];
    var t = { all: 'Bills + vouchers', bills: 'Bills', vouchers: 'Vouchers' }[acc.type] || '';
    var st = { all: '', paid: ' · paid', unpaid: ' · unpaid', cancelled: ' · CANCELLED' }[acc.status] || '';
    return (noOutlet ? '' : o + ' — ') + t + st + (acc.vendor ? ' · ' + acc.vendor : '') + (acc.q ? ' · "' + acc.q + '"' : '') + ' — ' + g + ' — ' + d.from + ' to ' + d.to;
  }

  function exportCsv(d, groups) {
    function cell(v) { v = v === undefined || v === null ? '' : String(v); return /[",\n]/.test(v) || /^[=+\-@]/.test(v) ? '"' + v.replace(/"/g, '""').replace(/^([=+\-@])/, "'$1") + '"' : v; }
    var head = ['Date', 'Type', 'Voucher / Bill no.', 'Booklet no.', 'Outlet', 'Vendor', 'Category', 'Description', 'Bill ref', 'Paid by / Status', 'Amount (INR)', 'Voucher photo', 'Bill photo', 'Entered by'];
    var lines = [[accTitle(d)], [], head];
    groups.forEach(function (gp) {
      gp.rows.forEach(function (r) {
        lines.push([r.date, r.kind, r.id, r.booklet, r.outlet, r.vendor, r.category, r.description, r.ref, r.status, r.amount.toFixed(2), r.voucherUrl, r.billUrl, r.by]);
      });
      if (gp.label) lines.push(['', '', '', '', '', '', '', '', '', 'Subtotal — ' + gp.label, gp.total.toFixed(2)], []);
    });
    lines.push(['', '', '', '', '', '', '', '', '', 'GRAND TOTAL', Number(d.total).toFixed(2)]);
    var csv = '\ufeff' + lines.map(function (l) { return l.map(cell).join(','); }).join('\r\n');
    var blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'accounts_' + acc.group + '_' + d.from + '_to_' + d.to + '.csv';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
    toast('Downloaded ✓ Opens in Excel / Google Sheets');
  }

  function printAccounts(d, groups) {
    var rows = groups.map(function (gp) {
      return (gp.label ? '<tr class="g"><td colspan="6">' + esc(gp.label) + '</td><td class="n">' + inr(gp.total) + '</td></tr>' : '') +
        gp.rows.map(function (r) {
          return '<tr><td>' + esc(r.date) + '</td><td>' + esc(r.id) + (r.booklet ? '<br><small>Booklet ' + esc(r.booklet) + '</small>' : '') + '</td><td>' + esc(r.outlet) + '</td><td>' + esc(r.vendor) +
            '</td><td>' + esc(r.description) + '</td><td>' + esc(r.kind === 'Voucher' ? r.status : r.status) + '</td><td class="n">' + inr(r.amount) + '</td></tr>';
        }).join('');
    }).join('');
    var w = window.open('', '_blank');
    if (!w) { toast('Allow pop-ups to print', true); return; }
    w.document.write('<!doctype html><meta charset="utf-8"><title>' + esc(accTitle(d)) + '</title><style>' +
      'body{font:13px system-ui,sans-serif;margin:24px;color:#0f172a}h1{font-size:18px;margin:0 0 4px}p{color:#64748b;margin:0 0 14px}' +
      'table{width:100%;border-collapse:collapse}th,td{border-bottom:1px solid #e2e8f0;padding:6px;text-align:left;vertical-align:top}' +
      'th{background:#0f172a;color:#fff}.n{text-align:right;white-space:nowrap}.g td{background:#f1f5f9;font-weight:700}tfoot td{font-weight:700;border-top:2px solid #0f172a}' +
      '</style><h1>' + esc(accOutletName() || 'Accounts') + '</h1><p>' + esc(accTitle(d, true)) + '</p>' +
      '<table><thead><tr><th>Date</th><th>No.</th><th>Outlet</th><th>Vendor</th><th>Description</th><th>Paid by / Status</th><th class="n">Amount</th></tr></thead><tbody>' +
      rows + '</tbody><tfoot><tr><td colspan="6">Total</td><td class="n">' + inr(d.total) + '</td></tr></tfoot></table>' +
      '<script>window.onload=function(){window.print()}<\/script>');
    w.document.close();
  }

  // ───────────── more / account ─────────────

  function viewMore() {
    var u = state.boot.user;
    $app.innerHTML = header('More', { sub: false }) +
      '<div class="card"><h2>Account</h2><div class="stat"><span>' + esc(u.name) + '</span><span class="pill">' + esc(u.role) + '</span></div>' +
      '<div class="stat"><span>Username</span><span>' + esc(u.username) + '</span></div>' +
      '<a class="btn light" href="#/reports">✉ Email reports' + (u.reportFrequency && u.reportFrequency !== 'OFF' ? ' · ' + esc(u.reportFrequency.toLowerCase()) : '') + '</a>' +
      '<a class="btn light" href="#/password">Change password</a></div>' + installCard() +
      (isAdmin() ? '<div class="card"><h2>Admin</h2>' +
        '<a class="btn light" href="#/admin/outlets">🏪 Outlets</a>' +
        '<a class="btn light" href="#/admin/users">👤 Users & logins</a>' +
        '<a class="btn light" href="#/admin/lists">📋 Vendors, categories, payment modes, platforms</a>' +
        '<a class="btn light" href="#/admin/settings">⚙ Settings & share link</a></div>' : '') +
      '<div class="card"><button class="btn light" id="refresh">↻ Refresh outlets & lists</button>' +
      '<button class="btn danger" id="logout">Log out</button>' +
      '<p class="muted center">Version ' + APP_VERSION + '</p><button class="btn light" id="updCheck">⬆️ Check for a new version</button></div>';
    document.getElementById('updCheck').onclick = function (ev) {
      var b = ev.target;
      if (!navigator.onLine) { toast('No internet right now', true); return; }
      busy(b, true, 'Checking…');
      checkUpdate(true).then(function (found) {
        busy(b, false);
        if (!found) toast('This is the newest version ✓'); else if (upd.reg.waiting || upd.reloadDue) updateNow(); else toast('Downloading the new version…');
      });
    };
    document.getElementById('logout').onclick = function () { logout(false); };
    document.getElementById('refresh').onclick = function (ev) {
      busy(ev.target, true, 'Refreshing…');
      refreshBoot().then(function () { toast('Updated ✓'); render(); });
    };
    bindInstall();
  }

  function viewPassword() {
    $app.innerHTML = header('Change password', { back: '#/more', sub: false }) +
      '<form class="card" id="pw"><label>Current password</label><input id="op" type="password" autocomplete="current-password" required>' +
      '<label>New password (min 4)</label><input id="np" type="password" autocomplete="new-password" minlength="4" required>' +
      '<label>New password again</label><input id="np2" type="password" autocomplete="new-password" required>' +
      '<div id="pwErr" class="err"></div><button class="btn accent">Change password</button></form>';
    document.getElementById('pw').onsubmit = function (ev) {
      ev.preventDefault();
      var np = document.getElementById('np').value;
      if (np !== document.getElementById('np2').value) { document.getElementById('pwErr').textContent = 'New passwords do not match.'; return; }
      var btn = ev.target.querySelector('button');
      busy(btn, true);
      OM.api.call('changePassword', { oldPassword: document.getElementById('op').value, newPassword: np })
        .then(function (r) { return OM.db.put('kv', r.token, 'token'); })
        .then(function () { toast('Password changed ✓'); location.hash = '#/more'; })
        .catch(function (e) { busy(btn, false); document.getElementById('pwErr').textContent = e.message; });
    };
  }

  function viewReports() {
    var u = state.boot.user;
    $app.innerHTML = header('Email reports', { back: '#/more', sub: false }) +
      '<form class="card" id="rf"><p class="muted">Get a summary of vouchers, amounts by expense head, bills still due and missing daily cash days for ' +
      (u.role === 'ADMIN' ? 'all outlets' : 'your outlets') + '.</p>' +
      '<label>Your email</label><input id="ue" type="email" value="' + esc(u.email || '') + '" placeholder="name@example.com">' +
      '<label>How often</label><select id="ufq">' + [['OFF','Off'],['DAILY','Daily'],['WEEKLY','Weekly (Mondays)'],['MONTHLY','Monthly (1st)']].map(function (f) {
        return '<option value="' + f[0] + '"' + ((u.reportFrequency || 'OFF') === f[0] ? ' selected' : '') + '>' + f[1] + '</option>';
      }).join('') + '</select>' +
      '<p class="muted">Sent around 10 AM. Covers up to yesterday.</p>' +
      '<div id="rErr" class="err"></div><button class="btn accent">Save</button>' +
      '<button type="button" class="btn light" id="rtest">Send me a test report now</button></form>';
    document.getElementById('rf').onsubmit = function (ev) {
      ev.preventDefault();
      var btn = ev.target.querySelector('button');
      busy(btn, true);
      OM.api.call('saveMyReports', { email: document.getElementById('ue').value, reportFrequency: document.getElementById('ufq').value })
        .then(function (user) { state.boot.user = user; return OM.db.put('kv', state.boot, 'boot'); })
        .then(function () { busy(btn, false); toast('Saved ✓'); })
        .catch(function (e) { busy(btn, false); document.getElementById('rErr').textContent = e.message; });
    };
    document.getElementById('rtest').onclick = function (ev) {
      busy(ev.target, true, 'Sending…');
      OM.api.call('sendTestReport', {}).then(function (r) { busy(ev.target, false); toast('Sent to ' + r.sentTo + ' ✓'); })
        .catch(function (e) { busy(ev.target, false); document.getElementById('rErr').textContent = e.message; });
    };
  }

  // ───────────── admin ─────────────

  function viewAdminOutlets(editId) {
    var outlets = state.boot.outlets;
    if (editId !== undefined) {
      var o = outlets.filter(function (x) { return x.id === editId; })[0] || { id: '', code: '', name: '', area: '', openingImprest: 0, active: true };
      $app.innerHTML = header(o.id ? 'Edit outlet' : 'New outlet', { back: '#/admin/outlets', sub: false }) +
        '<form class="card" id="of"><label>Outlet name *</label><input id="oname" required value="' + esc(o.name) + '" placeholder="e.g. New Palasia">' +
        '<label>Short code * (2–6 letters, used in voucher numbers)</label><input id="ocode" required value="' + esc(o.code) + '" placeholder="e.g. NPL" style="text-transform:uppercase">' +
        '<label>Area / city</label><input id="oarea" value="' + esc(o.area) + '" placeholder="e.g. Indore, MP">' +
        '<label>Imprest amount (₹) — fixed float this outlet holds, e.g. 20000</label><input id="oimp" type="number" step="0.01" min="0" value="' + esc(o.openingImprest) + '">' +
        '<p class="muted">Expenses are paid from this amount; each reimbursement refills it back to this amount.' +
        (o.id ? ' A new amount counts from this month on: earlier months stay as they were. Record the extra cash given as a reimbursement.' : '') + '</p>' +
        (o.id ? '<label>Opening imprest balance (₹) — cash in the imprest when you started using the app</label>' +
          '<input id="obal" type="number" step="0.01" value="' + esc(o.openingBalance === undefined ? o.openingImprest : o.openingBalance) + '">' +
          '<p class="muted">Change this only to fix a wrong start: it moves the balance of every month.</p>' : '') +
        '<label for="oexp">Expenses paid from</label><select id="oexp">' +
        [['IMPREST', 'Imprest (petty cash float)'], ['SALES_CASH', 'Sales cash directly (no imprest)']].map(function (m) {
          return '<option value="' + m[0] + '"' + ((o.expenseFrom || 'IMPREST') === m[0] ? ' selected' : '') + '>' + m[1] + '</option>';
        }).join('') + '</select>' +
        '<p class="muted">Sales cash: bills default to <b>Sales cash</b>, daily cash takes the day\'s expenses, and the imprest screens are hidden.</p>' +
        '<label>Opening banking due (₹) — cafe cash not yet deposited when you started using the app</label><input id="obank" type="number" step="0.01" min="0" value="' + esc(o.openingBankingDue || 0) + '">' +
        '<label class="check"><input type="checkbox" id="oact"' + (o.active ? ' checked' : '') + '> Active</label>' +
        '<div id="oErr" class="err"></div><button class="btn accent">Save outlet</button>' +
        (o.id ? '<button type="button" class="btn danger" id="odel">Delete outlet</button>' : '') + '</form>';
      var odel = document.getElementById('odel');
      if (odel) odel.onclick = function () {
        if (!confirm('Delete outlet ' + o.name + '? Only possible if it has no entries.')) return;
        busy(odel, true);
        OM.api.call('deleteOutlet', { id: o.id }).then(saveBoot).then(function () { toast('Outlet deleted'); location.hash = '#/admin/outlets'; })
          .catch(function (e) { busy(odel, false); document.getElementById('oErr').textContent = e.message; });
      };
      document.getElementById('of').onsubmit = function (ev) {
        ev.preventDefault();
        var btn = ev.target.querySelector('button');
        busy(btn, true);
        OM.api.call('saveOutlet', {
          id: o.id, name: document.getElementById('oname').value, code: document.getElementById('ocode').value,
          area: document.getElementById('oarea').value, openingImprest: document.getElementById('oimp').value, openingBankingDue: document.getElementById('obank').value,
          openingBalance: document.getElementById('obal') ? document.getElementById('obal').value : '',
          expenseFrom: document.getElementById('oexp').value, active: document.getElementById('oact').checked
        }).then(saveBoot).then(function () { toast('Outlet saved ✓'); location.hash = '#/admin/outlets'; })
          .catch(function (e) { busy(btn, false); document.getElementById('oErr').textContent = e.message; });
      };
      return;
    }
    $app.innerHTML = header('Outlets', { back: '#/more', sub: false }) +
      '<div class="card list">' + (outlets.length ? outlets.map(function (x) {
        return '<div class="item"><div class="main"><b>' + esc(x.name) + '</b><div class="sub">' + esc(x.code) + ' · ' + esc(x.area || '—') + (x.expenseFrom === 'SALES_CASH' ? ' · Expenses from sales cash' : ' · Imprest ' + inr(x.openingImprest)) +
          (x.active ? '' : ' · <span class="pill bad">Inactive</span>') + '</div></div><a class="btn sm light" href="#/admin/outlets/' + esc(x.id) + '">Edit</a></div>';
      }).join('') : '<div class="empty">No outlets yet</div>') + '</div>' +
      '<a class="btn accent" href="#/admin/outlets/new">+ Add outlet</a>';
  }

  var usersCache = null;
  function viewAdminUsers(editId) {
    var load = usersCache && editId !== undefined ? Promise.resolve(usersCache) : OM.api.call('listUsers', {});
    $app.innerHTML = header('Users', { back: editId !== undefined ? '#/admin/users' : '#/more', sub: false }) + skeleton(4);
    load.then(function (users) {
      usersCache = users;
      if (editId !== undefined) return drawUserForm(users.filter(function (u) { return u.id === editId; })[0]);
      var name = function (id) { var o = state.boot.outlets.filter(function (x) { return x.id === id; })[0]; return o ? o.name : id; };
      $app.innerHTML = header('Users', { back: '#/more', sub: false }) +
        '<div class="card list">' + users.map(function (u) {
          var outs = u.outletIds === 'ALL' ? 'All outlets' : u.outletIds.split(',').filter(String).map(name).join(', ');
          return '<div class="item"><div class="main"><b>' + esc(u.name) + ' <span class="pill">' + esc(u.role) + '</span>' + (u.active ? '' : ' <span class="pill bad">Off</span>') + '</b>' +
            '<div class="sub">@' + esc(u.username) + ' · ' + esc(outs) + '</div><div class="sub">' + (u.email ? '✉ ' + esc(u.email) + ' · ' + esc(u.reportFrequency) : 'No email') + ' · Last login: ' + esc(u.lastLogin || 'never') + '</div></div>' +
            '<a class="btn sm light" href="#/admin/users/' + esc(u.id) + '">Edit</a></div>';
        }).join('') + '</div><a class="btn accent" href="#/admin/users/new">+ Add user</a>';
    }).catch(apiError);
  }

  function drawUserForm(u) {
    u = u || { id: '', name: '', username: '', role: 'STAFF', outletIds: '', active: true, email: '', reportFrequency: 'OFF' };
    var mine = u.outletIds.split(',');
    $app.innerHTML = header(u.id ? 'Edit user' : 'New user', { back: '#/admin/users', sub: false }) +
      '<form class="card" id="uf"><label>Full name *</label><input id="un" required value="' + esc(u.name) + '">' +
      '<label>Username * (for login)</label><input id="uu" required autocapitalize="none" value="' + esc(u.username) + '">' +
      '<label>' + (u.id ? 'New password (leave blank to keep)' : 'Password * (min 4)') + '</label><input id="up" type="text" autocomplete="off">' +
      '<label>Role</label><select id="ur">' + ['STAFF', 'MANAGER', 'ADMIN'].map(function (r) {
        return '<option' + (u.role === r ? ' selected' : '') + '>' + r + '</option>';
      }).join('') + '</select>' +
      '<p class="muted">STAFF: add entries. MANAGER: also mark bills paid & add vendors. ADMIN: everything, all outlets.</p>' +
      '<label>Outlets</label><div id="uo">' + state.boot.outlets.map(function (o) {
        return '<label class="check"><input type="checkbox" value="' + esc(o.id) + '"' + (mine.indexOf(o.id) !== -1 ? ' checked' : '') + '> ' + esc(o.name) + '</label>';
      }).join('') + '</div>' +
      '<label>Email (for reports)</label><input id="ue" type="email" value="' + esc(u.email || '') + '" placeholder="name@example.com">' +
      '<label>Email reports</label><select id="ufq">' + [['OFF','Off'],['DAILY','Daily'],['WEEKLY','Weekly (Mondays)'],['MONTHLY','Monthly (1st)']].map(function (f) {
        return '<option value="' + f[0] + '"' + ((u.reportFrequency || 'OFF') === f[0] ? ' selected' : '') + '>' + f[1] + '</option>';
      }).join('') + '</select>' +
      '<label class="check"><input type="checkbox" id="ua"' + (u.active ? ' checked' : '') + '> Active (can log in)</label>' +
      '<div id="uErr" class="err"></div><button class="btn accent">Save user</button>' +
      (u.id && u.id !== state.boot.user.id ? '<button type="button" class="btn danger" id="udel">Delete user</button>' : '') + '</form>';
    var del = document.getElementById('udel');
    if (del) del.onclick = function () {
      if (!confirm('Delete user ' + u.username + '? Their saved entries stay. This cannot be undone.')) return;
      busy(del, true);
      OM.api.call('deleteUser', { id: u.id }).then(function (users) { usersCache = users; toast('User deleted'); location.hash = '#/admin/users'; })
        .catch(function (e) { busy(del, false); document.getElementById('uErr').textContent = e.message; });
    };
    document.getElementById('uf').onsubmit = function (ev) {
      ev.preventDefault();
      var btn = ev.target.querySelector('button');
      busy(btn, true);
      var outs = Array.prototype.map.call(document.querySelectorAll('#uo input:checked'), function (c) { return c.value; });
      OM.api.call('saveUser', {
        id: u.id, name: document.getElementById('un').value, username: document.getElementById('uu').value,
        password: document.getElementById('up').value, role: document.getElementById('ur').value,
        outletIds: outs, active: document.getElementById('ua').checked,
        email: document.getElementById('ue').value, reportFrequency: document.getElementById('ufq').value
      }).then(function (users) { usersCache = users; toast('User saved ✓'); location.hash = '#/admin/users'; })
        .catch(function (e) { busy(btn, false); document.getElementById('uErr').textContent = e.message; });
    };
  }

  var listTab = 'VENDOR', platCafe = '';
  function viewAdminLists() {
    var plat = listTab === 'PLATFORM';
    var all = state.boot.lists[listTab] || [];
    var items = (plat ? all.filter(function (l) { return (l.outletId || '') === platCafe; }) : all.slice())
      .sort(function (a, b) { return plat ? 0 : a.value.localeCompare(b.value); });
    var cafes = state.boot.outlets || [];
    var cafeName = function (id) { var c = cafes.filter(function (x) { return x.id === id; })[0]; return c ? c.name : id; };
    var platHead = '';
    if (plat) {
      var ownOn = platCafe && items.some(function (l) { return l.active; });
      platHead = '<div class="card"><label for="platCafe">Other sales (not cash) for</label><select id="platCafe">' +
        '<option value="">All cafés — default list</option>' + cafes.map(function (c) {
          return '<option value="' + esc(c.id) + '"' + (c.id === platCafe ? ' selected' : '') + '>' + esc(c.name) + '</option>';
        }).join('') + '</select>' +
        '<p class="muted">' + (!platCafe ? 'Cafés without their own list use this one.'
          : ownOn ? esc(cafeName(platCafe)) + ' uses only the platforms switched on below.'
          : esc(cafeName(platCafe)) + ' has no list of its own yet, so it uses the default list: ' + esc(platformsFor(platCafe).join(', ') || 'none') + '.') + '</p>' +
        (platCafe && !items.length ? '<button type="button" class="btn light" id="copyDef">Copy the default list to ' + esc(cafeName(platCafe)) + '</button>' : '') + '</div>';
    }
    $app.innerHTML = header('Lists', { back: '#/more', sub: false }) +
      '<div class="seg">' + [['VENDOR', 'Vendors'], ['CATEGORY', 'Categories'], ['PAYMENT_MODE', 'Pay modes'], ['PLATFORM', 'Platforms']].map(function (t) {
        return '<button data-l="' + t[0] + '" class="' + (listTab === t[0] ? 'on' : '') + '">' + t[1] + '</button>';
      }).join('') + '</div>' + platHead +
      '<form class="card" id="lf"><div class="row"><input id="lv" placeholder="' + (plat ? 'Add platform, e.g. Paytm, Fudr…' : 'Add new…') + '" required><button class="btn sm accent" style="flex:0 0 auto">Add</button></div></form>' +
      '<div class="card list">' + (items.length ? items.map(function (l) {
        return '<div class="item"><div class="main"><b>' + esc(l.value) + '</b>' + (l.outletId && !plat ? '<div class="sub">Only ' + esc(cafeName(l.outletId)) + '</div>' : '') + '</div>' +
          '<label class="check" style="margin:0"><input type="checkbox" data-v="' + esc(l.value) + '" data-o="' + esc(l.outletId) + '"' + (l.active ? ' checked' : '') + '> On</label></div>';
      }).join('') : '<div class="empty">Empty</div>') + '</div>';
    $app.querySelectorAll('[data-l]').forEach(function (b) { b.onclick = function () { listTab = b.dataset.l; viewAdminLists(); }; });
    var pc = document.getElementById('platCafe');
    if (pc) pc.onchange = function () { platCafe = pc.value; viewAdminLists(); };
    var cd = document.getElementById('copyDef');
    if (cd) cd.onclick = function () {
      var defs = platformsFor('__none__'), cafe = platCafe;
      busy(cd, true, 'Copying…');
      defs.reduce(function (p, v) {
        return p.then(function () { return OM.api.call('addListValue', { type: 'PLATFORM', value: v, outletId: cafe }); });
      }, Promise.resolve()).then(function () { return OM.api.call('bootstrap', {}); }).then(function (b) {
        state.boot.lists = b.lists; OM.db.put('kv', state.boot, 'boot'); toast('Copied ✓'); viewAdminLists();
      }).catch(function (e) { busy(cd, false); apiError(e); });
    };
    document.getElementById('lf').onsubmit = function (ev) {
      ev.preventDefault();
      var v = document.getElementById('lv').value.trim();
      if (!v) return;
      OM.api.call('addListValue', { type: listTab, value: v, outletId: plat ? platCafe : '' }).then(function (lists) {
        state.boot.lists = lists; OM.db.put('kv', state.boot, 'boot'); toast('Added ✓'); viewAdminLists();
      }).catch(apiError);
    };
    $app.querySelectorAll('[data-v]').forEach(function (c) {
      c.onchange = function () {
        OM.api.call('saveList', { type: listTab, value: c.dataset.v, outletId: c.dataset.o, active: c.checked }).then(function (lists) {
          state.boot.lists = lists; OM.db.put('kv', state.boot, 'boot');
        }).catch(function (e) { c.checked = !c.checked; apiError(e); });
      };
    });
  }

  function viewAdminSettings() {
    var s = state.boot.settings || {};
    OM.db.get('kv', 'apiUrl').then(function (saved) {
      var api = saved || (self.OM_CONFIG && self.OM_CONFIG.apiUrl) || '';
      var base = location.origin + location.pathname;
      var share = (self.OM_CONFIG && self.OM_CONFIG.apiUrl) ? base : base + '?server=' + encodeURIComponent(api);
      $app.innerHTML = header('Settings', { back: '#/more', sub: false }) +
        '<div class="card"><h2>Share with staff</h2><p class="muted">Send this link. They open it, log in, then install.</p>' +
        '<input readonly id="shareLink" value="' + esc(share) + '"><button class="btn light" id="copy">Copy link</button></div>' +
        '<form class="card" id="sf"><h2>Alerts</h2><label>Email for server error alerts</label><input id="se" type="email" value="' + esc(s.Notification_Email || '') + '">' +
        '<label for="sc">Company name (used only in the monthly register sheet; PDFs and printed lists show the outlet name)</label><input id="sc" value="' + esc(s.Company_Name || '') + '">' +
        '<button class="btn accent">Save</button></form>';
      document.getElementById('copy').onclick = function () {
        var i = document.getElementById('shareLink'); i.select();
        (navigator.clipboard ? navigator.clipboard.writeText(i.value) : Promise.reject()).then(function () { toast('Copied ✓'); }, function () { document.execCommand('copy'); toast('Copied ✓'); });
      };
      document.getElementById('sf').onsubmit = function (ev) {
        ev.preventDefault();
        OM.api.call('saveSettings', { Notification_Email: document.getElementById('se').value, Company_Name: document.getElementById('sc').value })
          .then(function (st) { state.boot.settings = st; OM.db.put('kv', state.boot, 'boot'); toast('Saved ✓'); }).catch(apiError);
      };
    });
  }

  // ───────────── router ─────────────

  var lastRoute = '';
  var drawing = null;      // {at, old}: when the last screen was asked for, and what was on screen before it
  function render() {
    drawing = { at: Date.now(), old: $app.firstElementChild };
    var parts = location.hash.replace(/^#\//, '').split('/');
    var r = parts[0] || 'home';
    return OM.db.get('kv', 'token').then(function (token) {
      if (!token || !state.boot) {
        if (r === 'new') state.afterLogin = location.hash;      // back to the entry after login
        return showLogin();
      }
      if (r === 'login') { history.replaceState(null, '', '#/home'); r = 'home'; }
      document.getElementById('tabs').hidden = false;
      document.querySelectorAll('.tabs a').forEach(function (a) { a.classList.toggle('on', a.dataset.tab === r); });
      if (location.hash !== lastRoute) { lastRoute = location.hash; window.scrollTo(0, 0); }   // a redraw keeps the scroll place
      if (r === 'new' && FORMS[parts[1]]) return viewForm(parts[1]);
      if (OM.views && OM.views[r]) return OM.views[r](parts);
      if (r === 'uploads') return viewUploads();
      if (r === 'history') return viewHistory();
      if (r === 'imprest') return viewImprest();
      if (r === 'accounts') return viewAccounts();
      if (r === 'more') return viewMore();
      if (r === 'password') return viewPassword();
      if (r === 'reports') return viewReports();
      if (r === 'admin' && isAdmin()) {
        var id = parts[2] === 'new' ? '' : parts[2];
        if (parts[1] === 'outlets') return viewAdminOutlets(id);
        if (parts[1] === 'users') return viewAdminUsers(id);
        if (parts[1] === 'lists') return viewAdminLists();
        if (parts[1] === 'settings') return viewAdminSettings();
      }
      return viewHome();
    }).catch(crashed);
  }

  /** navigator.onLine only knows about wifi / mobile data being on; OM.net.down is what the last call really saw. */
  function offlineNow() { return !navigator.onLine || OM.net.down; }
  function netBanner() {
    var n = document.getElementById('net');
    n.hidden = !offlineNow() && !state.sessionEnded;
    n.textContent = state.sessionEnded ? 'Your session ended. Save this entry, then log in again to upload it'
      : navigator.onLine ? 'No internet right now — entries are saved on this phone and upload automatically'
      : 'Offline — entries are saved on this phone and upload automatically';
  }

  // ───────────── app updates ─────────────

  /*
   * The service worker keeps each version whole and waits. The page switches at a safe moment: no form, camera,
   * sheet or PDF open, nothing typed, nothing uploading. Then it reloads once.
   */
  var upd = { reg: null, ready: false, asked: 0, hadWorker: false, reloadDue: false, checked: Date.now(), typedOn: null, waiting: false };
  function safeToReload() {
    return !busyScreen() && !pdfWorking() && !OM.sync.busy() && upd.typedOn !== location.hash &&
      !/^(INPUT|SELECT|TEXTAREA)$/.test((document.activeElement || {}).tagName || '');
  }
  /** sessionStorage that never throws (some phones block it). */
  function tabNote(key, value) {
    try {
      if (value === undefined) return sessionStorage.getItem(key);
      if (value === null) sessionStorage.removeItem(key); else sessionStorage.setItem(key, value);
    } catch (e) { /* blocked */ }
    return null;
  }
  function reloadedLately() { return Date.now() - Number(tabNote('omReloaded') || 0) < 30000; }
  /** Runs every few seconds and after each screen change: does what had to wait for a safe moment. */
  function whenFree() {
    if (state.sessionEnded && !busyScreen()) return showLogin();
    if (!upd.ready && !upd.reloadDue) return;
    if (!safeToReload() || reloadedLately()) {
      if (!upd.waiting && !reloadedLately()) { upd.waiting = true; pdfStrip(); }      // offers "tap to update"
      return;
    }
    if (upd.waiting) { upd.waiting = false; pdfStrip(); }
    if (upd.reloadDue) {
      upd.reloadDue = false;
      tabNote('omReloaded', String(Date.now()));
      tabNote('omUpdated', '1');
      location.reload();
    } else if (upd.reg && upd.reg.waiting && Date.now() - upd.asked > 15000) {
      upd.asked = Date.now();
      toast('Updating the app…');
      upd.reg.waiting.postMessage('skipWaiting');      // → controllerchange → reload
    }
  }
  /** The user asked for it: now, whatever is open. A half-filled form is kept as a draft. */
  function updateNow() {
    toast('Updating the app…');
    tabNote('omReloaded', String(Date.now()));
    tabNote('omUpdated', '1');
    if (upd.reg && upd.reg.waiting) {
      upd.hadWorker = true;
      navigator.serviceWorker.addEventListener('controllerchange', function () { location.reload(); });
      upd.reg.waiting.postMessage('skipWaiting');
      setTimeout(function () { location.reload(); }, 5000);
    } else location.reload();
  }
  /**
   * Looks for a new version, at most every 5 minutes. For some minutes after a release the network can still hand
   * out the old sw.js under its plain address, so the version is read past every cache; if it is new, the
   * service worker is registered under an address of its own. Resolves true when there is a new version.
   */
  function checkUpdate(now) {
    if (!upd.reg || !navigator.onLine || (!now && Date.now() - upd.checked < 5 * 60000)) return Promise.resolve(false);
    upd.checked = Date.now();
    return Promise.all([fetch('sw.js?t=' + Date.now(), { cache: 'no-store' }).then(function (r) { return r.ok ? r.text() : ''; }), caches.keys()]).then(function (r) {
      var m = /VERSION = '(om-cms-v\d+)'/.exec(r[0]);
      if (!m) return false;
      if (r[1].indexOf(m[1]) !== -1) return !!(upd.reg.waiting || upd.reloadDue);
      return navigator.serviceWorker.register('sw.js?v=' + m[1], { updateViaCache: 'none' }).then(function (reg) { follow(reg); return true; });
    }).catch(function () { return false; });
  }
  /** Notices when a downloaded version is waiting. */
  function follow(reg) {
    function ready() { if (reg.waiting && navigator.serviceWorker.controller) { upd.ready = true; whenFree(); } }
    function watch(w) { if (w) w.addEventListener('statechange', function () { if (w.state === 'installed') ready(); }); }
    if (upd.reg !== reg) reg.addEventListener('updatefound', function () { watch(reg.installing); });
    upd.reg = reg;
    watch(reg.installing);
    ready();
  }
  function watchUpdates() {
    var sw = navigator.serviceWorker;
    upd.hadWorker = !!sw.controller;
    sw.addEventListener('controllerchange', function () {
      if (!upd.hadWorker) { upd.hadWorker = true; return; }      // first install: this page is already the right version
      upd.ready = false;
      upd.reloadDue = true;
      whenFree();
    });
    document.addEventListener('input', function (e) { if ($app.contains(e.target)) upd.typedOn = location.hash; }, true);
    // updateViaCache none: always ask the server whether there is a new version.
    sw.getRegistration().then(function (reg) {
      return reg || sw.register('sw.js', { updateViaCache: 'none' });
    }).then(function (reg) {
      follow(reg);
      if (upd.hadWorker) checkUpdate(true);
    }).catch(function (e) { console.warn('SW failed', e); });
    if (tabNote('omUpdated')) { tabNote('omUpdated', null); toast('App updated ✓'); }
  }

  // ───────────── start ─────────────

  /**
   * The camera screen leaves kv cameraOpen = {at, how, type, outletId, hash} while the camera is open. Still there at
   * start-up = Android closed the browser meanwhile. Reports it and returns the form to go back to.
   */
  function cameraLeft(c) {
    if (!c) return '';
    OM.db.del('kv', 'cameraOpen').catch(function () {});
    var at = typeof c.at === 'number' ? c.at : Date.parse(c.at);
    if (!(Math.abs(Date.now() - at) < 30 * 60000)) return '';
    var safe = function (v) { return String(v || '?').replace(/[^\w-]/g, '').slice(0, 20); };
    report('killed-in-camera', { message: 'Browser was closed while the camera was open (' + safe(c.how) + ', ' + safe(c.type) + ')' });
    var m = /^#\/new\/(\w+)$/.exec(String(c.hash || ''));
    if (!m || !Object.prototype.hasOwnProperty.call(FORMS, m[1])) return '';
    if (activeOutlets().some(function (o) { return o.id === c.outletId; })) setOutlet(c.outletId);
    return m[0];
  }

  function start() {
    var params = new URLSearchParams(location.search);
    var server = params.get('server');
    var setServer = Promise.resolve();
    if (server) {
      if (/^AKfy[\w-]+$/.test(server)) server = 'https://script.google.com/macros/s/' + server + '/exec';
      if (/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(server)) {
        setServer = OM.db.put('kv', server, 'apiUrl');
      }
      history.replaceState(null, '', location.pathname + location.hash);
    }
    OM.net.onchange = netBanner;
    // Only this phone's storage is read before the first screen; the server is asked afterwards.
    Promise.all([OM.db.get('kv', 'boot'), OM.db.get('kv', 'outletId'), OM.db.get('kv', 'cameraOpen'), refreshCounts(), setServer]).then(function (r) {
      state.boot = r[0] || null;
      state.outletId = r[1] || '';
      if (state.boot && !activeOutlets().some(function (o) { return o.id === state.outletId; })) setOutlet((activeOutlets()[0] || {}).id || '');
      var back = cameraLeft(r[2]);
      if (back) {
        history.replaceState(null, '', back);
        toast('The phone closed the app while the camera was open. Please check this entry and add the photo.');
      }
      OM.started = true;
      (OM.early || []).forEach(function (e) { report('load', e); });
      return render();
    }).then(function () {
      OM.db.get('kv', 'token').then(function (t) {
        if (!t) return;
        refreshBoot().then(function (changed) { if (changed) rerenderIfLive(); });
        kickSync(false);
      });
      OM.sync.prune().catch(function () {});
    }).catch(function (e) {
      OM.started = true;
      $app.innerHTML = '<div class="card crash"><h2>Phone storage problem</h2><p>The app could not open its storage on this phone (' + esc(e && e.message || e) + ').</p>' +
        '<button type="button" class="btn accent" id="dbRetry">↻ Try again</button>' +
        '<p class="muted">If it stays, open the link in Chrome or Safari, not in private mode.</p></div>';
      document.getElementById('dbRetry').onclick = function () { OM.reload(false); };
    });

    if ('serviceWorker' in navigator) {
      watchUpdates();
      navigator.serviceWorker.addEventListener('message', function (e) {
        if (!e.data || e.data.type !== 'synced') return;
        var s = e.data.summary || {}, before = state.pending + '|' + state.failed;
        if (s.sent) markDirty();
        if (s.failed) toast(s.failed + ' could not be saved — open Uploads to fix', true);
        refreshCounts().then(function () {
          if (s.sent || s.failed || before !== state.pending + '|' + state.failed) rerenderIfLive();   // nothing new: no redraw
        });
      });
      navigator.serviceWorker.ready.then(function (reg) {
        if (reg.periodicSync) reg.periodicSync.register('om-outbox', { minInterval: 15 * 60000 }).catch(function () {});
      });
    }
    checkStorage();

    window.addEventListener('hashchange', function () { upd.typedOn = null; render().then(whenFree); });
    window.addEventListener('online', function () { OM.net.down = false; netBanner(); kickSync('net'); checkUpdate(); });
    window.addEventListener('offline', netBanner);
    document.addEventListener('visibilitychange', function () {
      if (document.hidden || !navigator.onLine) return;
      kickSync(false); checkUpdate(); whenFree();
    });
    window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); state.installPrompt = e; rerenderIfLive(); });
    window.addEventListener('appinstalled', function () { state.installPrompt = null; toast('Installed ✓ Open it from your home screen'); rerenderIfLive(); });
    setInterval(function () {
      if (!navigator.onLine || document.hidden) return;
      kickSync(false); checkUpdate();
      // The banner says "no internet": look again, so that it goes away by itself.
      if (OM.net.down && state.boot && !document.getElementById('loginForm')) refreshBoot();
    }, 60000);
    setInterval(whenFree, 5000);
    netBanner();
  }

  /** Asks the phone not to clear our storage, and notes whether it agreed and whether space is running out. */
  function checkStorage() {
    var st = navigator.storage;
    if (!st || !st.persist) return;
    Promise.all([st.persist(), st.estimate ? st.estimate() : {}]).then(function (r) {
      var free = r[1].quota ? r[1].quota - (r[1].usage || 0) : null;
      state.storage = { kept: !!r[0], freeMB: free === null ? null : Math.round(free / 1048576), low: free !== null && free < 30 * 1048576 };
      return OM.db.put('kv', state.storage, 'storage');
    }).catch(function () {});
  }

  // Shared with the other screen files (js/pdfs.js, js/dash.js, …), which register screens in OM.views[route].
  OM.ui = { state: state, $app: $app, esc: esc, inr: inr, today: today, nowIso: nowIso, ago: ago, toast: toast, busy: busy, header: header,
    bindOutletPicker: bindOutletPicker, outlet: outlet, activeOutlets: activeOutlets, isAdmin: isAdmin, isManager: isManager,
    salesCashCafe: salesCashCafe, apiError: apiError, logout: logout, isFresh: isFresh, markDirty: markDirty, skeleton: skeleton,
    freshNote: freshNote, loadError: loadError, pdfProgress: pdfProgress, render: render, kickSync: kickSync, refreshCounts: refreshCounts };

  OM.ui.report = report;       // OM.ui.report('camera', err) queues a fault for the server
  OM.ui.busyScreen = busyScreen;

  start();
})();
