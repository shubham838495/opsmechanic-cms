/*
 * Outlet CMS — PDF record (route #/pdfs): a month calendar of the days that already have a photo PDF,
 * and the list of PDFs made so far. Making and showing PDFs is done by OM.ui.pdfProgress (app.js).
 */
(function (root) {
  'use strict';
  root.OM = root.OM || {};

  // Every state has its own sign and word, so nothing depends on colour alone.
  var STATES = {
    made: { ic: '✓', name: 'Made', text: 'PDF made' },
    changed: { ic: '!', name: 'Changed since', text: 'PDF made, entries changed since' },
    partial: { ic: '◐', name: 'Part made', text: 'Only some of this day’s entries are in a PDF' },
    none: { ic: '○', name: 'Not made', text: 'No PDF yet' }
  };
  var LIST_SHORT = 8;
  var month = '';       // yyyy-MM on screen, remembered while the app is open
  var showAll = false;
  var seq = 0;          // only the newest view / request may draw

  function key(oid, m) { return 'pdfdays_' + oid + '_' + m; }
  function stateOf(d) { return STATES[d.state] ? d.state : 'none'; }
  function addMonths(m, n) {
    var p = m.split('-');
    return new Date(Date.UTC(+p[0], p[1] - 1 + n, 1)).toISOString().slice(0, 7);
  }
  function fmt(ymd, opts) {
    var d = new Date(ymd + 'T00:00:00Z');
    return isNaN(d) ? String(ymd) : d.toLocaleDateString('en-IN', Object.assign({ timeZone: 'UTC' }, opts));
  }
  function monthName(m) { return fmt(m + '-01', { month: 'long', year: 'numeric' }); }
  function shortDay(d) { return fmt(d, { day: 'numeric', month: 'short' }); }
  function longDay(d) { return fmt(d, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }); }
  function range(from, to) {
    if (from === to) return shortDay(from);
    return from.slice(0, 7) === to.slice(0, 7) ? Number(from.slice(8)) + '–' + shortDay(to) : shortDay(from) + ' – ' + shortDay(to);
  }
  function many(n, one) { return n + ' ' + one + (n === 1 ? '' : 's'); }
  function many2(n) { return n + (n === 1 ? ' entry' : ' entries'); }
  function when(v) {
    var t = Date.parse(v);
    return isNaN(t) ? String(v || '').slice(0, 16) : new Date(t).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  }
  /** The filters a PDF was made with, in words. Text is shown as it is; the plain "everything" values say nothing. */
  function filterText(f) {
    if (!f) return '';
    if (typeof f === 'string') return f;
    return ['type', 'status', 'vendor', 'q'].map(function (k) { return f[k]; })
      .filter(function (v) { return v && v !== 'all'; }).join(', ');
  }
  function request(oid, from, to) {
    return { outletId: oid, from: from, to: to, vendor: '', type: 'all', status: 'all', q: '', group: 'date' };
  }
  /** Days without an up-to-date PDF, joined into runs. A day with no entries does not break a run; a finished day does. */
  function pendingRuns(days) {
    var runs = [], open = null;
    days.slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; }).forEach(function (d) {
      if (!d.entries) return;
      if (stateOf(d) === 'made') { open = null; return; }
      if (open) { open.to = d.date; open.days++; } else { open = { from: d.date, to: d.date, days: 1 }; runs.push(open); }
    });
    return runs;
  }

  function view() {
    var ui = OM.ui, esc = ui.esc, o = ui.outlet(), me = ++seq;
    if (!o) { location.hash = '#/home'; return; }
    var now = ui.today().slice(0, 7);
    if (!month || month > now) month = now;
    var m = month, months = [], rangeOf = {};       // dates typed for a range: kept when the page is redrawn
    for (var i = 0; i < 24; i++) months.push(addMonths(now, -i));
    if (months.indexOf(m) === -1) months.push(m);
    function live() { return me === seq && /^#\/pdfs/.test(location.hash) && !!document.getElementById('pdfOut'); }

    ui.$app.innerHTML = ui.header('PDF record', { outletPicker: true, back: '#/home' }) +
      '<div class="cal-nav"><button type="button" id="calPrev" aria-label="Previous month">‹</button>' +
      '<select id="calMonth" aria-label="Month">' + months.map(function (x) {
        return '<option value="' + x + '"' + (x === m ? ' selected' : '') + '>' + esc(monthName(x)) + '</option>'; }).join('') + '</select>' +
      '<button type="button" id="calNext" aria-label="Next month"' + (m >= now ? ' disabled' : '') + '>›</button></div>' +
      '<div id="pdfOut">' + ui.skeleton(5) + '</div>';
    ui.bindOutletPicker();
    function go(x, focusId) { month = x; showAll = false; view(); var f = document.getElementById(focusId); if (f) f.focus(); }
    document.getElementById('calPrev').onclick = function () { go(addMonths(m, -1), 'calPrev'); };
    document.getElementById('calNext').onclick = function () { if (m < now) go(addMonths(m, 1), 'calNext'); };
    document.getElementById('calMonth').onchange = function () { go(this.value, 'calMonth'); };

    function load() {
      return OM.db.get('cache', key(o.id, m)).catch(function () { return null; }).then(function (cached) {
        if (!live()) return;
        if (ui.isFresh(cached)) return draw(cached, false, false);
        if (cached) draw(cached, true, false);
        var askedAt = ui.nowIso();
        var asked = navigator.onLine ? OM.api.call('pdfDays', { outletId: o.id, month: m }, { timeoutMs: 60000 })
          : Promise.reject(new OM.api.NetworkError('No internet connection'));
        return asked.then(function (d) {
          d.days = d.days || []; d.pdfs = d.pdfs || [];
          d.fetchedAt = askedAt;
          return OM.db.put('cache', d, key(o.id, m)).catch(function () {}).then(function () { if (live()) draw(d, false, false); });
        }).catch(function (e) {
          if (!live()) return;
          var code = e instanceof OM.api.ApiError ? e.code : '';
          if (code === 'AUTH') return ui.logout(true);
          if (cached) return draw(cached, false, true);
          var el = document.getElementById('pdfOut');
          if (code === 'BAD_REQUEST') {
            el.innerHTML = '<div class="card empty"><div class="empty-ic">📅</div><p>The PDF record is not switched on yet.</p>' +
              '<p class="muted">The server needs an update from your admin. You can still make PDFs in Accounts.</p>' +
              '<a class="btn accent" href="#/accounts">Open Accounts</a></div>';
            return;
          }
          el.innerHTML = ui.loadError(e.message, 'This month needs internet the first time.', 'pdfRetry');
          document.getElementById('pdfRetry').onclick = function () { el.innerHTML = ui.skeleton(5); load(); };
        });
      });
    }

    function draw(d, stale, offline) {
      var el = document.getElementById('pdfOut');
      var byDate = {}, count = { made: 0, changed: 0, partial: 0, none: 0 }, total = 0;
      d.days.forEach(function (x) { if (x.entries) { byDate[x.date] = x; count[stateOf(x)]++; total++; } });
      var runs = pendingRuns(d.days), pending = total - count.made;
      var lead = (new Date(m + '-01T00:00:00Z').getUTCDay() + 6) % 7;   // weeks start on Monday
      var last = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5), 0)).getUTCDate();
      var cells = '', monthEnd = m + '-' + last;
      for (var b = 0; b < lead; b++) cells += '<i></i>';
      for (var n = 1; n <= last; n++) {
        var date = m + '-' + (n < 10 ? '0' : '') + n, x = byDate[date], isToday = date === ui.today();
        cells += x ? '<button type="button" class="cal-d ' + stateOf(x) + (isToday ? ' now' : '') + '" data-day="' + date + '" aria-label="' +
            esc(longDay(date) + ', ' + STATES[stateOf(x)].name + ', ' + many2(x.entries)) + '"><b>' + n + '</b><span aria-hidden="true">' + STATES[stateOf(x)].ic + '</span></button>'
          : '<span class="cal-d off' + (isToday ? ' now' : '') + '"><b>' + n + '</b></span>';
      }
      var pdfs = d.pdfs.slice().sort(function (p, q) { return String(p.createdAt) < String(q.createdAt) ? 1 : -1; });
      var shown = showAll ? pdfs : pdfs.slice(0, LIST_SHORT);
      el.innerHTML = '<div class="card cal">' +
        '<div class="cal-sum"><b>' + (total ? count.made + ' of ' + many(total, 'day') + ' done' : 'No entries this month') + '</b>' +
        (total ? '<span class="cal-bar" aria-hidden="true"><u style="width:' + Math.round(100 * count.made / total) + '%"></u></span>' : '') + '</div>' +
        '<div class="cal-grid cal-wk" aria-hidden="true">' + ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(function (w) { return '<span>' + w + '</span>'; }).join('') + '</div>' +
        '<div class="cal-grid">' + cells + '</div>' +
        '<div class="cal-key">' + Object.keys(STATES).map(function (s) {
          return '<span><i class="cal-d ' + s + '" aria-hidden="true">' + STATES[s].ic + '</i>' + STATES[s].name + '</span>'; }).join('') + '</div>' +
        (total ? '<p class="muted center cal-tip">Tap a day to open or make its PDF.</p>' : '') + '</div>' +
        (pending ? '<button type="button" class="btn accent" id="pdfAll">📄 Make PDF for ' + (pending === 1 ? 'the pending day' : 'all ' + pending + ' pending days') + '</button>' : '') +
        (total ? '<form class="card" id="pdfRange"><h2>One PDF for a date range</h2>' +
          '<div class="row"><div><label for="prFrom">From</label><input id="prFrom" type="date" required value="' + (rangeOf.from || m + '-01') + '" max="' + ui.today() + '"></div>' +
          '<div><label for="prTo">To</label><input id="prTo" type="date" required value="' + (rangeOf.to || (monthEnd < ui.today() ? monthEnd : ui.today())) + '" max="' + ui.today() + '"></div></div>' +
          '<button class="btn accent">📂 Open PDF for these dates</button></form>' : '') +
        '<div class="card list cal-list"><h2>PDFs already made</h2>' + (shown.length ? shown.map(function (p) {
          var f = filterText(p.filters);
          return '<div class="item"><div class="main"><b>' + esc(p.from && p.to ? range(p.from, p.to) : p.name) + (Number(p.part) > 1 || hasSibling(pdfs, p) ? ' · Part ' + esc(p.part || 1) : '') + '</b>' +
            '<div class="sub">' + (Number(p.entries) >= 0 && p.entries !== '' ? many2(Number(p.entries)) + ' · ' + many(Number(p.photos) || 0, 'photo') : '') + (f ? ' · ' + esc(f) : '') + '</div>' +
            '<div class="sub">' + esc((p.by ? p.by + ', ' : '') + when(p.createdAt)) + '</div></div>' +
            (canOpen(p) ? '<button type="button" class="btn sm light" data-open="' + esc(p.id) + '" aria-label="Open PDF ' + esc(p.from && p.to ? range(p.from, p.to) : p.name) + '">Open</button>' : '') + '</div>';
        }).join('') : '<p class="muted">None for this month yet.</p>') +
        (pdfs.length > shown.length ? '<button type="button" class="btn light" id="pdfMore">Show all ' + pdfs.length + '</button>' : '') + '</div>' +
        ui.freshNote(d.fetchedAt, stale, offline);

      el.querySelectorAll('[data-day]').forEach(function (b) { b.onclick = function () { sheet(byDate[b.dataset.day], pdfs, b); }; });
      el.querySelectorAll('[data-open]').forEach(function (b) { b.onclick = function () { openPdf(b.dataset.open, o.name + ' — ' + monthName(m)); }; });
      var form = document.getElementById('pdfRange');
      if (form) {
        form.onchange = function () { rangeOf = { from: form.prFrom.value, to: form.prTo.value }; };
        form.onsubmit = function (e) {
          e.preventDefault();
          var from = form.prFrom.value, to = form.prTo.value;
          if (from > to) { ui.toast('"From" date is after "To" date.', true); return; }
          if (!online()) return;
          ui.pdfProgress.make(o.name + ' — ' + range(from, to), [{ label: range(from, to), req: request(o.id, from, to) }], { after: refresh });
        };
      }
      var more = document.getElementById('pdfMore');
      if (more) more.onclick = function () { showAll = true; draw(d, stale, offline); };
      var all = document.getElementById('pdfAll');
      if (all) all.onclick = function () {
        if (!online()) return;
        ui.pdfProgress.make(o.name + ' — ' + monthName(m), runs.map(function (r) { return { label: range(r.from, r.to), req: request(o.id, r.from, r.to) }; }),
          { keep: false, after: refresh, wait: 'One PDF after another. Stop ends after the one being made now.' });
      };
    }

    function refresh() { if (live()) load(); }
    function online() {
      if (navigator.onLine) return true;
      ui.toast('This needs internet. Try again when you are online.', true);
      return false;
    }
    function openPdf(id, title) { if (online()) ui.pdfProgress.open(id, title, refresh); }

    /** Bottom sheet for one day. */
    function sheet(x, pdfs, from) {
      if (!x || document.querySelector('.cal-sheet')) return;
      var st = stateOf(x), title = longDay(x.date);
      var mine = pdfs.filter(function (p) { return String(p.id) === String(x.pdfId); })[0];
      var files = !x.pdfId ? [] : !mine ? [{ id: x.pdfId }] : pdfs.filter(function (p) { return canOpen(p) && (p === mine || sibling(p, mine) && p.from <= x.date && p.to >= x.date); })
        .sort(function (a, b) { return (Number(a.part) || 1) - (Number(b.part) || 1); });
      var make = st === 'none' ? 'Make PDF for this day' : st === 'partial' ? 'Make PDF for this day' : 'Make again';
      var openFirst = st === 'made' && files.length;
      var openBtns = files.map(function (f) {
        return '<button type="button" class="btn ' + (openFirst ? 'accent' : 'light') + '" data-open="' + esc(f.id) + '">📂 Open ' + (st === 'made' ? 'PDF' : 'old PDF') +
          (files.length > 1 ? ' · part ' + esc(f.part || 1) : '') + '</button>';
      }).join('');
      var makeBtn = '<button type="button" class="btn ' + (openFirst ? 'light' : 'accent') + '" data-make>📄 ' + make + '</button>';
      var ov = document.createElement('div');
      ov.className = 'sheet cal-sheet';
      ov.innerHTML = '<div class="sheet-card" role="dialog" aria-modal="true" aria-label="' + esc(title) + '"><h2>' + esc(title) + '</h2>' +
        '<p class="cal-state"><i class="cal-d ' + st + '" aria-hidden="true">' + STATES[st].ic + '</i>' + esc(STATES[st].text) + '</p>' +
        '<div class="stat"><span>Entries</span><b>' + (Number(x.entries) || 0) + '</b></div>' +
        '<div class="stat"><span>Amount</span><b>' + ui.inr(x.amount) + '</b></div>' +
        '<div class="stat"><span>Photos</span><b>' + (Number(x.photos) || 0) + '</b></div>' +
        (Number(x.missing) ? '<div class="stat"><span>Entries without a photo</span><b class="cal-miss">' + Number(x.missing) + '</b></div>' : '') +
        '<div class="cal-act">' + (openFirst ? openBtns + makeBtn : makeBtn + openBtns) + '<button type="button" class="btn light" data-x>Close</button></div></div>';
      document.body.appendChild(ov);
      function close() {
        ov.remove();
        document.removeEventListener('keydown', onKey);
        window.removeEventListener('hashchange', close);
        if (document.contains(from)) from.focus();
      }
      function onKey(e) { if (e.key === 'Escape') close(); }
      document.addEventListener('keydown', onKey);
      window.addEventListener('hashchange', close);
      ov.onclick = function (e) { if (e.target === ov) close(); };
      ov.querySelector('[data-x]').onclick = close;
      ov.querySelectorAll('[data-open]').forEach(function (b) { b.onclick = function () { if (!online()) return; close(); openPdf(b.dataset.open, o.name + ' — ' + title); }; });
      ov.querySelector('[data-make]').onclick = function () {
        if (!online()) return;
        close();
        ui.pdfProgress.make(o.name + ' — ' + title, [{ label: shortDay(x.date), req: request(o.id, x.date, x.date) }], { after: refresh });
      };
      ov.querySelector('.cal-act .btn').focus();
    }

    return load();
  }

  function canOpen(p) { return !!p.id && p.canOpen !== false; }
  /** Two parts of the same PDF (list = the server's mark of the whole list; each part has its own dates). */
  function sibling(a, b) {
    if ((Number(a.part) || 1) === (Number(b.part) || 1)) return false;
    if (a.list || b.list) return a.list === b.list;
    return a.from === b.from && a.to === b.to && JSON.stringify(a.filters || '') === JSON.stringify(b.filters || '');
  }
  function hasSibling(list, p) { return list.some(function (x) { return sibling(x, p); }); }

  OM.views = OM.views || {};
  OM.views.pdfs = view;
})(this);
