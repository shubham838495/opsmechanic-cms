/*
 * Outlet CMS — Home dashboard (route #/home, drawn by viewHome in app.js).
 *
 * Draws at once from what is on the phone (the outbox + the last `dashboard` answer in the cache store), then
 * asks the server in the background and repaints only the numbers. Every block that a refresh can change either
 * has a fixed height or sits below the buttons, so nothing moves under the user's thumb.
 */
(function (root) {
  'use strict';
  root.OM = root.OM || {};

  var RETRY_UNKNOWN_MS = 10 * 60000;   // an older server does not know `dashboard`: ask again only now and then
  var unknownAt = 0;
  var jobs = {};       // outletId → running request
  var seq = 0;         // only the newest home() may draw
  var weekOpen = false;

  function key(oid) { return 'dash_' + oid; }
  function onHome() { return /^(home)?$/.test(location.hash.replace(/^#\/?/, '').split('/')[0]); }
  function addDays(ymd, n) {
    var p = ymd.split('-');
    return new Date(Date.UTC(+p[0], p[1] - 1, +p[2] + n)).toISOString().slice(0, 10);
  }
  function dayName(ymd, opts) { return new Date(ymd + 'T00:00:00Z').toLocaleDateString('en-IN', Object.assign({ timeZone: 'UTC' }, opts)); }
  /** Whole rupees: paise are noise at a glance and make big amounts too wide. */
  function rs(n) { n = Math.round(Number(n) || 0); return (n < 0 ? '−' : '') + '₹' + Math.abs(n).toLocaleString('en-IN'); }
  function many(n, one) { return n + ' ' + one + (n === 1 ? '' : 's'); }
  function sizeClass(txt) { return txt.length > 11 ? ' xl' : txt.length > 10 ? ' l' : ''; }

  /**
   * Joins the server's numbers with the entries on this phone that those numbers cannot contain yet.
   * d may be null (never fetched) or from an earlier day (phone offline since yesterday).
   */
  function model(d, items, o, today) {
    var since = d ? Date.parse(d.fetchedAt) : 0;
    var extra = items.filter(function (i) {
      if (!i.payload || i.payload.outletId !== o.id || i.status === 'error') return false;
      return i.status !== 'done' || !d || Date.parse(i.doneAt || i.createdAt) > since;
    });
    var waitingAmt = 0, waitingN = 0;
    function sum(type, test) {
      return extra.reduce(function (s, i) {
        if (i.type !== type || !test(String(i.payload.date || ''))) return s;
        s.n++; s.amt += Number(i.payload.amount) || 0;
        return s;
      }, { n: 0, amt: 0 });
    }
    extra.forEach(function (i) {
      if (i.status !== 'done' && (i.type === 'voucher' || i.type === 'dueBill')) { waitingN++; waitingAmt += Number(i.payload.amount) || 0; }
    });
    function hasDaily(date) { return extra.some(function (i) { return i.type === 'dailyCash' && i.payload.date === date; }); }

    var yday = addDays(today, -1);
    var srvToday = d && d.date === today ? d.today : null;
    var sameMonth = d && String(d.date).slice(0, 7) === today.slice(0, 7);
    var t = sum('voucher', function (x) { return x === today; });
    var mo = sum('voucher', function (x) { return x.slice(0, 7) === today.slice(0, 7); });
    var due = sum('dueBill', function () { return true; });
    var byDate = {};
    ((d && d.week) || []).forEach(function (w) { byDate[w.date] = Number(w.amount) || 0; });
    var week = [];
    for (var k = 6; k >= 0; k--) {
      var day = addDays(today, -k);
      week.push({ date: day, amount: (byDate[day] || 0) + sum('voucher', function (x) { return x === day; }).amt });
    }
    // Daily cash entered? true / false / null = the phone cannot know.
    var dcToday = hasDaily(today) || (srvToday ? !!srvToday.dailyCash : d ? false : null);
    var dcYday = hasDaily(yday) || (!d ? null : d.date === today ? !!(d.yesterday && d.yesterday.dailyCash)
      : d.date === yday ? !!(d.today && d.today.dailyCash) : null);
    return {
      today: { n: t.n + (srvToday ? Number(srvToday.vouchers) || 0 : 0), amt: t.amt + (srvToday ? Number(srvToday.vouchersAmt) || 0 : 0) },
      month: d ? { n: mo.n + (sameMonth ? Number(d.month.vouchers) || 0 : 0), amt: mo.amt + (sameMonth ? Number(d.month.vouchersAmt) || 0 : 0) } : null,
      due: d ? { n: due.n + (Number((d.due || {}).count) || 0), amt: due.amt + (Number((d.due || {}).amount) || 0), oldest: (d.due || {}).oldest || '' } : null,
      imprest: d ? d.imprest : null, banking: d ? d.banking : null,
      missing: d ? Number(d.missingPhotos) || 0 : 0, pdfDays: d && d.pdf ? Number(d.pdf.pendingDays) || 0 : 0,
      dcToday: dcToday, dcYday: dcYday, week: week, waitingN: waitingN, waitingAmt: waitingAmt
    };
  }

  function todos(m) {
    var ui = OM.ui, s = ui.state, list = [];
    if (s.failed) list.push({ bad: true, ic: '!', t: many(s.failed, 'upload') + ' failed', s: 'Open Uploads to fix or retry', href: '#/uploads' });
    if (m.dcYday === false) list.push({ ic: '₹', t: 'Daily cash missing for yesterday', s: 'Opens the form on yesterday’s date', href: '#/new/dailyCash', yday: true });
    if (m.dcToday === false) list.push({ ic: '₹', t: 'Daily cash not entered today', s: 'Enter it when the café closes', href: '#/new/dailyCash' });
    if (m.missing) list.push({ ic: '📷', t: (m.missing === 1 ? '1 entry has' : m.missing + ' entries have') + ' no photo', s: 'Add the photos in History', href: '#/history', tab: 'vouchers' });
    if (m.pdfDays) list.push({ ic: '📄', t: 'PDF not made for ' + many(m.pdfDays, 'day'), s: 'See the dates and make them', href: '#/pdfs' });
    return list;
  }

  function cell(label, value, sub, href, tab, cls) {
    var esc = OM.ui.esc;
    return '<a class="dash-cell" href="' + href + '"' + (tab ? ' data-htab="' + tab + '"' : '') + '><span>' + esc(label) + '</span>' +
      '<b class="' + (cls || '') + sizeClass(value) + '">' + esc(value) + '</b><small>' + esc(sub || '\u00a0') + '</small></a>';
  }

  function panelHtml(m, note, loading) {
    var esc = OM.ui.esc, o = OM.ui.outlet();
    var wait = loading ? '…' : '—';
    var max = Math.max.apply(null, m.week.map(function (w) { return w.amount; }).concat(1));
    var weekTotal = m.week.reduce(function (s, w) { return s + w.amount; }, 0);
    var amt = rs(m.today.amt);
    var sub = many(m.today.n, 'voucher') + (note.phoneOnly ? ' on this phone' : '');
    var cash = OM.ui.salesCashCafe(o)
      ? cell('Cash to bank', m.banking ? rs(m.banking.due) : wait, m.banking ? 'not deposited yet' : '', '#/imprest')
      : cell('Cash in hand', m.imprest ? rs(m.imprest.balance) : wait, m.imprest ? 'of ' + rs(m.imprest.amount) : '', '#/imprest', '', m.imprest && m.imprest.balance < 0 ? 'neg' : '');
    return '<div class="dash-top"><div class="dash-now"><span>Spent today</span><b class="' + sizeClass(amt) + '">' + amt + '</b><small>' + esc(sub) + '</small></div>' +
      '<button type="button" class="dash-week" id="dashWeek" aria-expanded="' + weekOpen + '" aria-controls="dashDays" aria-label="Last 7 days, ' + rs(weekTotal) + '. Show each day">' +
      '<span class="dash-bars">' + m.week.map(function (w, i) {
        return '<i title="' + esc(dayName(w.date, { weekday: 'short', day: 'numeric', month: 'short' }) + ' ' + rs(w.amount)) + '" class="' + (i === 6 ? 'now' : '') + '">' +
          '<u style="height:' + (w.amount > 0 ? Math.max(6, Math.round(100 * w.amount / max)) : 0) + '%"></u></i>';
      }).join('') + '</span><span class="dash-lets">' + m.week.map(function (w) { return '<i>' + dayName(w.date, { weekday: 'narrow' }) + '</i>'; }).join('') + '</span></button></div>' +
      '<div class="dash-days" id="dashDays"' + (weekOpen ? '' : ' hidden') + '>' + m.week.slice().reverse().map(function (w, i) {
        return '<div><span>' + (i === 0 ? 'Today' : esc(dayName(w.date, { weekday: 'short', day: 'numeric', month: 'short' }))) + '</span><b>' + rs(w.amount) + '</b></div>';
      }).join('') + '<div class="t"><span>7 days</span><b>' + rs(weekTotal) + '</b></div></div>' +
      '<div class="dash-cells">' +
      cell('This month', m.month ? rs(m.month.amt) : wait, m.month ? many(m.month.n, 'voucher') : '', '#/history', 'summary') +
      cell('Bills due', m.due ? rs(m.due.amt) : wait, m.due ? (m.due.n ? many(m.due.n, 'bill') : 'nothing due') : '', '#/history', 'due', m.due && m.due.n ? 'due' : '') +
      cash + '</div>' +
      '<p class="dash-note">' + esc(note.text) + (m.waitingN ? ' · ' + rs(m.waitingAmt) + ' waiting to upload' : '') + '</p>';
  }

  function stripHtml(list) {
    var ui = OM.ui, s = ui.state, sync = s.lastSync;
    var cls = s.failed ? 'bad' : s.pending ? 'warn' : '';
    return '<a class="strip ' + cls + '" href="#/uploads"><span class="dot ' + (s.failed ? 'dot-bad' : s.pending ? 'dot-warn' : 'dot-ok') + '"></span>' +
      '<span class="strip-t">' + (s.failed ? s.failed + ' upload' + (s.failed === 1 ? '' : 's') + ' failed' : s.pending ? s.pending + ' waiting to upload' : 'All uploaded') +
      '<small>Checked ' + ui.esc(sync ? ui.ago(sync.at) : 'never') + '</small></span></a>' +
      (list.length ? '<button type="button" class="dash-jump" id="dashJump"><b>' + list.length + '</b> to do</button>' : '');
  }

  function todoHtml(list) {
    var esc = OM.ui.esc;
    if (!list.length) return '';
    return '<section class="card dash-todo" aria-label="Needs attention"><h2>Needs attention</h2>' + list.map(function (x) {
      return '<a href="' + x.href + '"' + (x.tab ? ' data-htab="' + x.tab + '"' : '') + (x.yday ? ' data-yday' : '') + (x.bad ? ' class="bad"' : '') + '><span class="ic" aria-hidden="true">' + x.ic + '</span>' +
        '<span class="tx"><b>' + esc(x.t) + '</b><small>' + esc(x.s) + '</small></span><span class="go" aria-hidden="true">›</span></a>';
    }).join('') + '</section>';
  }

  function tile(href, ic, title, sub) {
    return '<a class="big" href="' + href + '"><span class="ic">' + ic + '</span><b>' + title + '</b><span>' + sub + '</span></a>';
  }

  /** h = {installCard, bindInstall, openHistory(tab)} — the pieces of app.js that are not in OM.ui. */
  function home(h) {
    var ui = OM.ui, o = ui.outlet(), me = ++seq;
    var items = [], data = null;

    function live() { return me === seq && onHome() && ui.outlet() && ui.outlet().id === o.id; }

    function paint(phase) {   // phase: '' | 'loading' | 'failed'
      if (!live() || !document.getElementById('dash')) return;
      var m = model(data, items, o, ui.today());
      var note = data
        ? { text: phase === 'failed' ? 'Saved copy from ' + ui.ago(data.fetchedAt) : 'Updated ' + ui.ago(data.fetchedAt) + (phase === 'loading' ? ' · refreshing…' : '') }
        : { phoneOnly: true, text: phase === 'loading' ? 'Getting totals…' : 'Totals from this phone only' };
      var list = todos(m);
      document.getElementById('dash').innerHTML = panelHtml(m, note, phase === 'loading');
      document.getElementById('dashStrip').innerHTML = stripHtml(list);
      document.getElementById('dashTodo').innerHTML = todoHtml(list);
      ui.$app.querySelectorAll('[data-htab]').forEach(function (a) {
        a.onclick = function (e) { e.preventDefault(); h.openHistory(a.dataset.htab); };
      });
      var y = document.querySelector('#dashTodo [data-yday]');
      if (y) y.onclick = function () { ui.state.stickyDate = { type: 'dailyCash', outletId: o.id, date: addDays(ui.today(), -1), fromHome: true }; };
      var w = document.getElementById('dashWeek');
      w.onclick = function () {
        weekOpen = !weekOpen;
        w.setAttribute('aria-expanded', String(weekOpen));
        document.getElementById('dashDays').hidden = !weekOpen;
      };
      var j = document.getElementById('dashJump');
      if (j) j.onclick = function () {
        var t = document.getElementById('dashTodo');
        t.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
        t.querySelector('a').focus({ preventScroll: true });
      };
    }

    function frame() {
      var sales = ui.salesCashCafe(o), s = ui.state;
      if (s.stickyDate && s.stickyDate.fromHome) s.stickyDate = null;   // the plain Daily cash button opens on today again
      ui.$app.innerHTML = ui.header('Hi, ' + s.boot.user.name, { outletPicker: true }) +
        '<section class="dash" id="dash" aria-label="Today at a glance" aria-live="off"></section>' +
        '<div class="dash-strip" id="dashStrip"></div>' +
        '<div class="grid2">' +
        '<a class="big primary" href="#/new/bill"><span class="ic">🧾</span><span class="tx"><b>Bill / voucher</b><span>Paid now or due (unpaid)</span></span><span class="go">›</span></a>' +
        tile('#/new/dailyCash', '💰', 'Daily cash', 'Cash, other sales, expenses, deposit') +
        (sales ? tile('#/imprest', '🏦', 'Banking sheet', 'Cash to bank &amp; sales')
          : tile('#/new/reimburse', '🔁', 'Imprest received', 'Top-up / reimbursement') + tile('#/imprest', '📒', 'Imprest &amp; banking', 'Balances &amp; banking sheet')) +
        tile('#/history', '📊', 'History', 'Entries &amp; due list') +
        tile('#/accounts', '📑', 'Accounts', 'Vouchers &amp; bills · export') +
        tile('#/pdfs', '📅', 'PDF record', 'Dates done &amp; pending') +
        tile('#/stock', '📦', 'Stock count', 'Cupboards &amp; Petpooja closing') +
        '</div><div id="dashTodo"></div>' +
        ((s.pending || s.failed) ? '<div class="card"><h2>Uploads</h2><button class="btn" id="syncNow" style="margin-top:0">⇪ Upload now</button></div>' : '') +
        h.installCard();
      ui.bindOutletPicker();
      h.bindInstall();
      var b = document.getElementById('syncNow');
      if (b) b.onclick = function () { ui.busy(b, true, 'Uploading…'); ui.kickSync(true).then(function () { if (onHome()) ui.render(); }); };
    }

    return Promise.all([OM.db.all('outbox'), OM.db.get('cache', key(o.id)).catch(function () { return null; })]).then(function (r) {
      if (!live()) return;
      items = r[0]; data = r[1] || null;
      var fresh = ui.isFresh(data);
      var skip = fresh || !navigator.onLine || Date.now() - unknownAt < RETRY_UNKNOWN_MS;
      frame();
      paint(fresh ? '' : skip ? 'failed' : 'loading');
      if (skip) return;
      return load(o.id).then(function (d) {
        // Joined a request that was asked before the last save: ask once more.
        return Date.parse(d.fetchedAt) > ui.state.dirtyAt ? d : load(o.id);
      }).then(function (d) {
        // Entries may have finished uploading while the server was answering: read the outbox again.
        return OM.db.all('outbox').then(function (now) { items = now; data = d; paint(''); });
      }, function (e) {
        if (e instanceof OM.api.ApiError && e.code === 'AUTH') return ui.logout(true);
        paint('failed');   // home keeps working with what the phone knows; no error pop-up for a background refresh
      });
    });
  }

  /** One request per outlet at a time. The answer is stamped with the time it was asked, so a save made meanwhile makes it stale. */
  function load(oid) {
    if (jobs[oid]) return jobs[oid];
    var askedAt = OM.ui.nowIso();
    var p = OM.api.call('dashboard', { outletId: oid }, { timeoutMs: 45000 }).then(function (d) {
      if (!d || !d.today || !d.month || (d.outletId && String(d.outletId) !== String(oid))) throw new OM.api.NetworkError('Unexpected answer');
      d.fetchedAt = askedAt;
      return OM.db.put('cache', d, key(oid)).catch(function () {}).then(function () { return d; });
    });
    jobs[oid] = p.then(function (d) { delete jobs[oid]; return d; }, function (e) {
      delete jobs[oid];
      if (e instanceof OM.api.ApiError && e.code === 'BAD_REQUEST') unknownAt = Date.now();
      throw e;
    });
    return jobs[oid];
  }

  OM.dash = { home: home };
})(this);
