/*
 * Outlet CMS — stock count (route #/stock): count item by item in every cupboard, add the cupboards up and download
 * the closing stock file for Petpooja. Several phones can count at the same time, also without internet.
 *
 * What is typed goes to IndexedDB at once (kv `stockDraft_…`); Save puts one entry per cupboard in the outbox
 * (type 'stock'). The screen shows the server's copy plus whatever is still on this phone, line by line, newest wins:
 * the same rule as stockMerge_ in Code.gs.
 */
(function (root) {
  'use strict';
  root.OM = root.OM || {};

  var CUPBOARDS = ['Cupboard 1', 'Cupboard 2', 'Cupboard 3', 'Cupboard 4', 'Cupboard 5', 'Cupboard 6', 'Cupboard 7', 'Cupboard 8', 'Cupboard 9',
    'Cupboard 10', 'Cupboard 11', 'Cupboard 12', 'Chiller / Fridge', 'Deep Freezer', 'Display Chiller', 'Front Bar', 'Back Counter',
    'Under Counter', 'Dry Store', 'Other'];
  var CONDITIONS = ['Good', 'Fair', 'Needs Repair', 'Damaged', 'Not Working'];
  var MAX_HITS = 25, MAX_ROWS = 60, SEND = 200, ITEMS_AGE = 600000;

  var S = { tab: 'count', date: '', cup: '', filter: 'counted', q: '', added: {} };   // remembered while the app is open
  var master = null;        // { sig, items: [[name, category, purchase unit, consumption unit, barcode]], bottles, byName }
  var data = null;          // server copy of S.date for the outlet, or null
  var waiting = [];         // outbox entries of this outlet
  var rows = [];            // the sheet on screen
  var rowsKey = '';         // the draft it belongs to
  var seq = 0;              // only the newest view may draw
  var problem = '';

  // ───────────── small helpers ─────────────

  function ui() { return OM.ui; }
  function E(s) { return OM.ui.esc(s); }
  function $(id) { return document.getElementById(id); }
  function low(s) { return String(s || '').toLowerCase(); }
  function round(n) { return Math.round(n * 1000) / 1000; }
  function show(n) { return n === null || n === undefined ? '' : String(round(n)); }
  function isMl(r) { return low(r.cu) === 'ml'; }
  function onStock() { return /^#\/stock/.test(location.hash); }
  function dayName(ymd) {
    var d = new Date(ymd + 'T00:00:00Z');
    return isNaN(d) ? ymd : d.toLocaleDateString('en-IN', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' });
  }
  /** '' → null (not counted), '1,5' → 1.5, anything else that is no number → NaN. */
  function num(v) {
    var s = String(v === undefined || v === null ? '' : v).trim().replace(',', '.');
    if (!s) return null;
    return /^\d*\.?\d+$|^\d+\.$/.test(s) ? Number(s) : NaN;
  }

  /** Short, because every line of a cupboard shares one sheet cell; unique within a cupboard is enough. */
  function lineId() { return OM.uuid().replace(/-/g, '').slice(0, 12); }

  /** Newest version of every line; at the same moment a deletion wins. */
  function merge(have, add) {
    var out = have.slice(), at = {};
    out.forEach(function (l, i) { at[l.id] = i; });
    add.forEach(function (l) {
      var i = at[l.id];
      if (i === undefined) { at[l.id] = out.length; out.push(l); }
      else if (l.at > out[i].at || (l.at === out[i].at && l.x)) out[i] = l;
    });
    return out;
  }

  /**
   * What was typed → amounts. r.i = { x boxes, b per box, l loose, o open, s bottle size in ml, f full bottles }.
   * p is in the purchase unit, c in the consumption unit; null = not counted in that unit. blank: nothing typed yet.
   */
  function work(r) {
    var i = r.i, v = {}, bad = false;
    ['x', 'b', 'l', 'o', 's', 'f'].forEach(function (k) { v[k] = num(i[k]); if (v[k] !== v[k]) bad = true; });
    if (bad) return { err: 'Type numbers only.' };
    if (isMl(r)) {
      if (v.f === null && v.o === null) return { blank: true };
      if (v.f && !v.s) return { err: 'Pick the bottle size.' };
      return { p: null, c: round((v.f || 0) * (v.s || 0) + (v.o || 0)),
               f: [v.f !== null ? v.f + ' × ' + (v.s || 0) + ' ml' : '', v.o !== null ? v.o + ' ml open' : ''].filter(Boolean).join(' + ') };
    }
    if (v.x === null && v.l === null && v.o === null) return { blank: true };
    if (v.x && !v.b) return { err: 'Type how many ' + (r.pu || 'pieces') + ' are in one box.' };
    return { p: v.x === null && v.l === null ? null : round((v.x || 0) * (v.b || 0) + (v.l || 0)), c: r.cu ? v.o : null,
             f: [v.x ? v.x + ' box × ' + v.b : '', v.x && v.l ? v.l + ' loose' : ''].filter(Boolean).join(' + ') };
  }
  function amount(w, r) {
    return [w.p === null || w.p === undefined ? '' : show(w.p) + ' ' + r.pu, w.c === null || w.c === undefined ? '' : show(w.c) + ' ' + r.cu].filter(Boolean).join(' + ');
  }

  // ───────────── item list ─────────────

  function setMaster(m) {
    if (!m || !m.items) return;
    m.byName = {};
    m.items.forEach(function (x) { m.byName[low(x[0])] = x; });
    master = m;
  }
  function keepMaster(m) {
    setMaster(m);
    return OM.db.put('cache', { sig: m.sig, items: m.items, bottles: m.bottles, askedAt: Date.now() }, 'stockItems').catch(function () {});
  }
  /** The list on the phone; asks the server at most every 10 minutes (it answers "same" when nothing changed). */
  function loadMaster(force) {
    return (master ? Promise.resolve() : OM.db.get('cache', 'stockItems').then(setMaster, function () {})).then(function () {
      if (master && !force && Date.now() - (master.askedAt || 0) < ITEMS_AGE) return false;
      return OM.api.call('stockItems', { sig: master ? master.sig : '' }, { timeoutMs: 60000 }).then(function (r) {
        if (r.same) { master.askedAt = Date.now(); return false; }
        r.askedAt = Date.now();
        return keepMaster(r).then(function () { return true; });
      });
    });
  }
  function sizes(extra) {
    var out = {};
    ((master && master.bottles) || []).forEach(function (b) { out[b.ml] = 1; });
    if (extra) out[extra] = 1;
    return Object.keys(out).map(Number).sort(function (a, b) { return b - a; });
  }
  /** Bottle size written in the item's name ("Monin 700 ml"), or ''. */
  function sizeFromName(name) {
    var m = /(\d+(?:\.\d+)?)\s*(ml|ltr|litre|liter|l)\b/i.exec(name), ml = m ? Number(m[1]) * (low(m[2]) === 'ml' ? 1 : 1000) : 0;
    return ml ? String(ml) : '';
  }

  // ───────────── the count: server copy + this phone ─────────────

  function cacheKey(oid, date) { return 'stock_' + oid + '_' + date; }
  function draftKey() {
    return ['stockDraft', ui().state.boot.user.id, ui().outlet().id, S.date, low(S.cup)].join('_');
  }

  function readPhone(oid) {
    return OM.db.all('outbox').then(function (all) {
      waiting = all.filter(function (i) { return i.type === 'stock' && i.payload.outletId === oid; });
    });
  }
  /** kind 'STOCK' (of S.date) or 'EQUIP' → [{cupboard, lines}] with deleted lines left out. */
  function shelves(kind) {
    var by = {}, date = kind === 'EQUIP' ? '' : S.date;
    ((data && (kind === 'EQUIP' ? data.equipment : data.shelves)) || []).forEach(function (s) { by[low(s.cupboard)] = { cupboard: s.cupboard, lines: s.lines }; });
    var asked = (data && Date.parse(data.fetchedAt)) || 0;
    waiting.forEach(function (i) {
      var p = i.payload;
      if (p.kind !== kind || (p.date || '') !== date) return;
      if (i.status === 'done' && Date.parse(i.doneAt) < asked) return;       // already in the server's copy
      var k = low(p.cupboard), s = by[k] = by[k] || { cupboard: p.cupboard, lines: [] };
      s.lines = merge(s.lines, p.lines.map(function (l) {
        return Object.assign({ by: (i.owner && i.owner.name) || '', up: i.status === 'done' ? '' : i.status }, l); }));
    });
    return Object.keys(by).map(function (k) {
      return { cupboard: by[k].cupboard, lines: by[k].lines.filter(function (l) { return !l.x; }) };
    });
  }
  function shelfNow(kind, cup) {
    var s = shelves(kind).filter(function (x) { return low(x.cupboard) === low(cup); })[0];
    return s ? s.lines : [];
  }
  function openCount() { return waiting.filter(function (i) { return i.status !== 'done'; }).length; }

  function cupboards() {
    var seen = {}, out = [];
    var add = function (n) { var k = low(n); if (n && !seen[k]) { seen[k] = 1; out.push(n); } };
    CUPBOARDS.forEach(add);
    ((data && data.cupboards) || []).forEach(add);
    waiting.forEach(function (i) { add(i.payload.cupboard); });
    Object.keys(S.added).forEach(add);
    return out;
  }

  function load(oid, date) {
    var asked = ui().nowIso();
    return OM.api.call('stock', { outletId: oid, date: date }, { timeoutMs: 45000 }).then(function (d) {
      if (!d || !d.shelves) throw new OM.api.NetworkError('Unexpected answer');
      d.fetchedAt = asked;
      return OM.db.put('cache', d, cacheKey(oid, date)).catch(function () {}).then(function () { return d; });
    });
  }

  /** Puts lines in the outbox and starts the upload. */
  function send(kind, cup, lines) {
    var u = ui(), o = u.outlet(), jobs = [];
    for (var i = 0; i < lines.length; i += SEND) {
      jobs.push({ clientId: OM.uuid(), createdAt: u.nowIso(), outletId: o.id, kind: kind, date: kind === 'EQUIP' ? '' : S.date, cupboard: cup,
        lines: lines.slice(i, i + SEND), label: (kind === 'EQUIP' ? 'Equipment · ' : '') + cup });
    }
    return jobs.reduce(function (c, p) { return c.then(function () { return OM.sync.enqueue('stock', p); }); }, Promise.resolve()).then(function () {
      u.markDirty();
      return readPhone(o.id);
    }).then(function () {
      // Not waited for: the entry is safe on the phone. When it is uploaded, "Waiting" becomes "Saved".
      u.refreshCounts().then(function () { return u.kickSync(false); }).then(function () { return readPhone(o.id); })
        .then(function () { if (onStock() && $('stNote') && u.outlet().id === o.id) quietDraw(); });
    });
  }

  // ───────────── screen ─────────────

  function view(parts) {
    if (parts && parts[1] === 'bottles' && ui().isManager()) return viewBottles();
    if (parts && parts[1] === 'items' && ui().isAdmin()) return viewItems();
    var u = ui(), o = u.outlet(), my = ++seq;
    if (!o) { u.$app.innerHTML = u.header('Stock count', { back: '#/home' }) + '<div class="card empty">No outlet assigned.</div>'; return; }
    if (!S.date || S.date > u.today()) S.date = u.today();
    if (!S.cup) S.cup = CUPBOARDS[0];
    var live = function () { return my === seq && onStock(); };
    problem = '';
    return Promise.all([OM.db.get('cache', cacheKey(o.id, S.date)).catch(function () { return null; }), readPhone(o.id),
      master ? null : OM.db.get('cache', 'stockItems').then(setMaster, function () {})]).then(function (r) {
      if (!live()) return;
      data = r[0] || null;
      if (!master && navigator.onLine) u.$app.innerHTML = frame(u.skeleton(4));
      return (master ? Promise.resolve() : loadMaster().catch(function (e) { problem = say(e); })).then(function () {
        if (!live()) return;
        return draw().then(function () {
          if (master) loadMaster().then(function (changed) { if (changed && live()) quietDraw(); }, function () {});
          // Asked every time the screen opens: another phone may be counting right now.
          return load(o.id, S.date).then(function (d) { return readPhone(o.id).then(function () { if (live()) { data = d; problem = ''; quietDraw(); } }); },
            function (e) {
              if (e instanceof OM.api.ApiError && e.code === 'AUTH') return u.logout(true);
              if (live()) { problem = say(e); note(); }
            });
        });
      });
    });
  }
  function say(e) {
    if (e instanceof OM.api.ApiError && e.code === 'BAD_REQUEST') return 'The server does not know the stock count yet. Ask the admin to update it.';
    if (e instanceof OM.api.ApiError) return e.message;
    return 'No connection. Counts are saved on this phone and upload later; what other phones counted may be missing here.';
  }

  function inField() { var a = document.activeElement; return !!(a && a.closest && a.closest('.stock') && /^(INPUT|SELECT)$/.test(a.tagName)); }
  /** Redraws after a background refresh, but never while someone is typing. */
  function quietDraw() {
    if (S.tab !== 'total' && (rows.some(function (r) { return r.dirty; }) || inField())) return note();
    draw(true);
  }

  function frame(body) {
    var u = ui(), t = function (id, label) { return '<button type="button" data-tab="' + id + '"' + (S.tab === id ? ' class="on"' : '') + '>' + label + '</button>'; };
    return u.header('Stock count', { back: '#/home', outletPicker: true }) + '<div class="stock">' +
      '<div class="seg">' + t('count', 'Count') + t('total', 'Total &amp; export') + t('equip', 'Equipment') + '</div><div id="stNote"></div>' + body + '</div>';
  }
  function note() {
    var el = $('stNote'); if (!el) return;
    var n = openCount(), bad = waiting.filter(function (i) { return i.status === 'error'; }).length;
    el.innerHTML = (problem ? '<div class="banner">' + E(problem) + '</div>' : '') +
      (bad ? '<a class="banner bad st-link" href="#/uploads">' + bad + ' saved count' + (bad > 1 ? 's were' : ' was') + ' refused by the server. Open Uploads ›</a>'
        : n ? '<div class="banner">' + n + ' saved count' + (n > 1 ? 's' : '') + ' still to upload from this phone.</div>' : '');
  }

  var typing = 0;           // goes up with every key typed in the sheet
  /** quiet: a background refresh, which gives way when someone starts typing while it reads. */
  function draw(quiet) {
    var u = ui(), y = window.scrollY, was = typing, my = seq;
    var body = S.tab === 'equip' ? Promise.resolve(equipHtml()) : S.tab === 'total' ? Promise.resolve(totalHtml()) : (timer ? flush() : Promise.resolve()).then(readRows).then(function (list) {
      if (my !== seq) return null;
      if (was !== typing) return quiet === true ? null : flush().then(function () { return draw(); }).then(function () { return null; });
      rows = list; rowsKey = draftKey();
      return countHtml();
    });
    return body.then(function (html) {
      if (html === null || my !== seq || !onStock()) return;
      if (quiet === true && S.tab !== 'total' && inField()) return note();     // someone tapped a box meanwhile
      u.$app.innerHTML = frame(html);
      u.bindOutletPicker();
      note();
      u.$app.querySelectorAll('.seg [data-tab]').forEach(function (b) { b.onclick = function () { if (S.tab !== b.dataset.tab) flush().then(function () { S.tab = b.dataset.tab; draw(); }); }; });
      if ($('stDate')) $('stDate').onchange = function () {
        var v = this.value;
        flush().then(function () { S.date = v && v <= u.today() ? v : u.today(); view(); });
      };
      if (S.tab === 'equip') bindEquip(); else if (S.tab === 'total') bindTotal(); else bindCount();
      window.scrollTo(0, y);
    });
  }

  function dateField() {
    var counted = ((data && data.dates) || []).filter(function (d) { return d.date !== S.date; }).slice(0, 1)[0];
    return '<label for="stDate">Closing date' + (S.date !== ui().today() ? ' <span class="pill warn">not today</span>' : '') + '</label>' +
      '<input id="stDate" type="date" value="' + S.date + '" max="' + ui().today() + '">' +
      (counted ? '<div class="muted">Last counted ' + E(dayName(counted.date)) + ' · ' + counted.items + ' lines</div>' : '');
  }
  function cupOptions(sel, counts) {
    return cupboards().map(function (c) {
      var n = counts && counts[low(c)];
      return '<option value="' + E(c) + '"' + (low(c) === low(sel) ? ' selected' : '') + '>' + E(c) + (n ? ' (' + n + ')' : '') + '</option>';
    }).join('') + '<option value="+">＋ New cupboard…</option>';
  }
  /** Handles "＋ New cupboard…"; returns the chosen name, or '' when cancelled. */
  function pickCup(sel, was) {
    if (sel.value !== '+') return sel.value;
    var name = String(prompt('Name of the new cupboard') || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    if (!name) { sel.value = was; return ''; }
    var known = cupboards().filter(function (c) { return low(c) === low(name); })[0];
    if (!known) S.added[name] = 1;
    return known || name;
  }

  // ───────────── tab: count ─────────────

  function fromLine(l) {
    var m = master && master.byName[low(l.n)];
    return { id: l.id, at: l.at, n: l.n, cat: m ? m[1] : '', pu: l.pu, cu: l.cu || '', i: Object.assign({}, l.i), r: l.r || '', by: l.by || '', up: l.up || '', saved: true };
  }
  function newRow(x, from) {
    var r = { id: lineId(), at: 0, n: x[0], cat: x[1], pu: x[2], cu: x[3], i: {}, r: '', by: '' };
    if (from && from.b && !isMl(r)) r.i.b = from.b;
    if (isMl(r)) r.i.s = (from && from.s) || sizeFromName(r.n);
    return r;
  }

  /** The cupboard's saved lines, with what this person typed and did not save yet on top. */
  function readRows() {
    var rows = shelfNow('STOCK', S.cup).map(fromLine);
    return OM.db.get('kv', draftKey()).catch(function () { return null; }).then(function (d) {
      var fresh = [];
      ((d && d.rows) || []).forEach(function (t) {
        var i = rows.findIndex(function (r) { return r.id === t.id; });
        // A saved line that was removed meanwhile (here or on another phone) stays removed.
        if (i >= 0) rows[i] = Object.assign(rows[i], { i: t.i, r: t.r, dirty: true });
        else if (!t.saved) fresh.push(t);
      });
      return fresh.concat(rows);
    });
  }
  var timer = 0;
  function keepDraft() { clearTimeout(timer); timer = setTimeout(flush, 250); }
  /** Writes the draft now. rowsKey, not draftKey(): the date or cupboard may have been changed a moment ago. */
  function flush() {
    clearTimeout(timer); timer = 0;
    if (!rowsKey) return Promise.resolve();
    var typed = rows.filter(function (r) { return r.dirty || !r.saved; });
    return (typed.length ? OM.db.put('kv', { at: Date.now(), rows: typed }, rowsKey) : OM.db.del('kv', rowsKey))
      .catch(function (e) { ui().toast('Could not keep what you typed: ' + e.message, true); });
  }

  /** Same item twice in one cupboard: either a second bottle size or counted twice by mistake. */
  function twins(list) {
    var by = {}, out = {};
    list.forEach(function (l) { var k = low(l.n) + '|' + ((isMl(l) && l.i && l.i.s) || ''); (by[k] = by[k] || []).push(l.id); });
    Object.keys(by).forEach(function (k) { if (by[k].length > 1) by[k].forEach(function (id) { out[id] = true; }); });
    return out;
  }

  function field(r, k, label, wide) {
    return '<div class="st-f' + (wide ? ' wide' : '') + '"><label>' + E(label) + '</label><input type="text" inputmode="decimal" autocomplete="off" maxlength="12" data-k="' + k + '" aria-label="' +
      E(r.n + ': ' + label) + '" value="' + E(r.i[k] || '') + '"></div>';
  }
  function rowHtml(r) {
    var unit = r.pu || 'pcs', inputs;
    if (isMl(r)) {
      inputs = '<div class="st-f"><label>Size (ml)</label><select data-k="s" aria-label="' + E(r.n) + ': bottle size"><option value="">Pick…</option>' + sizes(Number(r.i.s)).map(function (ml) {
        return '<option value="' + ml + '"' + (Number(r.i.s) === ml ? ' selected' : '') + '>' + ml + '</option>'; }).join('') + '</select></div>' +
        field(r, 'f', 'Full bottles') + field(r, 'o', 'Open (ml)') +
        '<div class="st-f"><label>Weigh</label><button type="button" class="btn sm light st-w" data-weigh aria-label="Weigh an open bottle of ' + E(r.n) + '">⚖</button></div>';
    } else {
      inputs = field(r, 'x', 'Boxes') + field(r, 'b', 'Per box') + field(r, 'l', 'Loose ' + unit) + (r.cu ? field(r, 'o', 'Open ' + r.cu) : '');
    }
    return '<div class="st-row" data-id="' + E(r.id) + '"><div class="st-head"><div><b>' + E(r.n) + '</b><span class="st-sub"></span></div>' +
      '<button type="button" class="st-x" data-del aria-label="Remove ' + E(r.n) + '">✕</button></div><div class="st-in">' + inputs + '</div>' +
      '<input class="st-note" type="text" maxlength="200" data-k="r" placeholder="Note (optional)" aria-label="Note for ' + E(r.n) + '" value="' + E(r.r) + '">' +
      '<div class="st-out"></div></div>';
  }
  function paintRow(el, r, twin) {
    var w = work(r), out = el.querySelector('.st-out');
    out.className = 'st-out' + (w.err ? ' err' : '');
    out.textContent = w.err ? w.err : w.blank ? 'Not counted yet' : '= ' + amount(w, r);
    el.classList.toggle('dirty', !!r.dirty || !r.saved);
    el.querySelector('.st-sub').innerHTML = E(r.cat) + (r.by ? ' · ' + E(r.by) : '') +
      (r.saved && !r.dirty ? r.up === 'error' ? ' · <span class="pill bad">Refused</span>' : r.up ? ' · <span class="pill warn">Waiting</span>' : ' · <span class="pill ok">Saved</span>' : '') +
      (twin ? ' · <span class="pill bad">Here twice</span>' : '');
  }
  function paintAll() {
    var tw = twins(rows), by = {};
    rows.forEach(function (r) { by[r.id] = r; });
    document.querySelectorAll('.st-row').forEach(function (el) { if (by[el.dataset.id]) paintRow(el, by[el.dataset.id], tw[el.dataset.id]); });
    var ready = rows.filter(function (r) { return r.dirty; }).length, b = $('stSave');
    if (b) { b.disabled = !ready; b.textContent = ready ? 'Save ' + ready + ' item' + (ready > 1 ? 's' : '') + ' in ' + S.cup : 'Nothing new to save'; }
  }

  function countHtml() {
    var counts = {};
    shelves('STOCK').forEach(function (s) { counts[low(s.cupboard)] = s.lines.length; });
    if (!master || !master.items.length) return noItems();
    var cats = {}, have = {};
    master.items.forEach(function (x) { cats[x[1]] = (cats[x[1]] || 0) + 1; });
    rows.forEach(function (r) { have[low(r.n)] = 1; });
    var last = lastShelf().filter(function (x) { return !have[low(x.n)]; });
    return '<div class="card"><div class="row"><div>' + dateField() + '</div><div><label for="stCup">Cupboard</label><select id="stCup">' + cupOptions(S.cup, counts) + '</select></div></div>' +
      '<label for="stFind">Add an item</label><input id="stFind" type="search" autocomplete="off" placeholder="Type a name or barcode…"><div id="stHits" class="st-hits"></div>' +
      '<div class="row st-quick"><select id="stCat" aria-label="Add a whole category"><option value="">Add a whole category…</option>' + Object.keys(cats).sort().map(function (c) {
        return '<option value="' + E(c) + '">' + E(c || 'No category') + ' (' + cats[c] + ')</option>'; }).join('') + '</select>' +
      (last.length ? '<button type="button" class="btn light sm" id="stLast">Same items as ' + E(dayName(data.last.date)) + ' (' + last.length + ')</button>' : '') + '</div></div>' +
      '<div id="stRows">' + (rows.length ? rows.slice(0, limit()).map(rowHtml).join('') : '<div class="card empty">No items in ' + E(S.cup) + ' yet.<br>Search above to add the first one.</div>') + '</div>' +
      (rows.length > limit() ? '<button type="button" class="btn light" id="stMore">Show ' + (rows.length - limit()) + ' more</button>' : '') +
      '<div class="st-bar"><button type="button" class="btn accent" id="stSave"></button></div>';
  }
  var shown = { key: '', n: MAX_ROWS };       // a category can hold hundreds of items: draw them in steps
  function limit() {
    var k = S.date + S.cup;
    if (shown.key !== k) shown = { key: k, n: MAX_ROWS };
    return shown.n;
  }
  function noItems() {
    return '<div class="card empty"><div class="empty-ic">📦</div><p>' + (master ? 'The item list is empty.' : 'The item list is not on this phone yet.') + '</p>' +
      (master && ui().isAdmin() ? '<a class="btn accent" href="#/stock/items">Load the Petpooja item list</a>'
        : '<p class="muted">' + (master ? 'Ask the admin to load the Petpooja item list.' : 'Connect to the internet once to get it.') + '</p><button type="button" class="btn light" id="stRetry">↻ Try again</button>') + '</div>';
  }
  function lastShelf() {
    var s = ((data && data.last && data.last.shelves) || []).filter(function (x) { return low(x.cupboard) === low(S.cup); })[0];
    return s ? s.items.filter(function (i) { return master.byName[low(i.n)]; }) : [];
  }

  function bindCount() {
    var u = ui();
    if ($('stRetry')) $('stRetry').onclick = function () { u.busy(this, true); view(); };
    if (!$('stRows')) return;
    $('stCup').onchange = function () {
      var c = pickCup(this, S.cup);
      if (c) flush().then(function () { S.cup = c; draw(); });
    };
    var find = $('stFind');
    find.oninput = function () { hits(find.value); };
    find.onkeydown = function (e) { if (e.key === 'Enter') { e.preventDefault(); var b = $('stHits').querySelector('button'); if (b) b.click(); } };
    $('stHits').onclick = function (e) {
      var b = e.target.closest('[data-n]');
      if (b) addItem(master.byName[low(b.dataset.n)]);
    };
    $('stCat').onchange = function () {
      var c = this.value, have = {};
      rows.forEach(function (r) { have[low(r.n)] = 1; });
      addMany(master.items.filter(function (x) { return x[1] === c && !have[low(x[0])]; }).map(function (x) { return newRow(x); }));
    };
    if ($('stLast')) $('stLast').onclick = function () {
      var have = {};
      rows.forEach(function (r) { have[low(r.n)] = 1; });
      addMany(lastShelf().filter(function (i) { return !have[low(i.n)]; }).map(function (i) { return newRow(master.byName[low(i.n)], i); }));
    };
    if ($('stMore')) $('stMore').onclick = function () { shown.n += MAX_ROWS; draw(); };
    var box = $('stRows');
    var rowOf = function (t) { var el = t.closest('.st-row'); return el && rows.filter(function (r) { return r.id === el.dataset.id; })[0]; };
    box.oninput = function (e) {
      var r = rowOf(e.target), k = e.target.dataset.k;
      if (!r || !k) return;
      if (k === 'r') r.r = e.target.value; else r.i[k] = e.target.value.trim();
      // A new row with only the box size or a note filled in is not a count yet.
      r.dirty = r.saved || !work(r).blank;
      typing++; paintAll(); keepDraft();
    };
    box.onkeydown = function (e) {
      if (e.key !== 'Enter' || e.target.tagName !== 'INPUT') return;
      e.preventDefault();
      var all = Array.prototype.slice.call(box.querySelectorAll('.st-in input')), n = all[all.indexOf(e.target) + 1];
      if (n) n.focus(); else e.target.blur();
    };
    box.onclick = function (e) {
      var r = rowOf(e.target);
      if (!r) return;
      if (e.target.closest('[data-del]')) removeRow(r);
      if (e.target.closest('[data-weigh]')) weigh(r);
    };
    $('stSave').onclick = saveSheet;
    paintAll();
  }

  function hits(q) {
    var words = low(q).split(/\s+/).filter(Boolean), out = [];
    if (words.length) {
      var exact = master.items.filter(function (x) { return x[4] && low(x[4]) === words.join(' '); });
      out = exact.length ? exact : master.items.filter(function (x) {
        var t = low(x[0] + ' ' + x[1]);
        return words.every(function (w) { return t.indexOf(w) >= 0; });
      }).sort(function (a, b) { return low(a[0]).indexOf(words[0]) === 0 ? low(b[0]).indexOf(words[0]) === 0 ? 0 : -1 : low(b[0]).indexOf(words[0]) === 0 ? 1 : 0; });
    }
    var here = {};
    rows.forEach(function (r) { here[low(r.n)] = 1; });
    $('stHits').innerHTML = !words.length ? '' : !out.length ? '<p class="muted">Not in the Petpooja item list.</p>'
      : out.slice(0, MAX_HITS).map(function (x) {
        return '<button type="button" data-n="' + E(x[0]) + '"><b>' + E(x[0]) + '</b><span>' + E(x[1]) + ' · ' + E(x[2]) + (x[3] ? ' / ' + E(x[3]) : '') + (here[low(x[0])] ? ' · already here' : '') + '</span></button>';
      }).join('') + (out.length > MAX_HITS ? '<p class="muted">' + (out.length - MAX_HITS) + ' more. Type more letters.</p>' : '');
  }
  function addItem(x) {
    var r = rows.filter(function (y) { return low(y.n) === low(x[0]); })[0], again = false;
    // Bottles can be here in two sizes; anything else is counted once per cupboard.
    if (r && isMl(r) && !work(r).blank) again = confirm(x[0] + ' is already in ' + S.cup + '.\n\nOK = add another bottle size\nCancel = change the one already here');
    if (!r || again) { r = newRow(x); if (again) r.i.s = ''; rows.unshift(r); } else { rows.splice(rows.indexOf(r), 1); rows.unshift(r); }
    redrawRows(r.id);
  }
  function addMany(list) {
    if (!list.length) { ui().toast('All of them are here already'); $('stCat').value = ''; return; }
    rows = list.concat(rows);
    redrawRows(list[0].id);
  }
  function redrawRows(focusId) {
    flush().then(function () { return draw(); }).then(function () {
      var el = document.querySelector('.st-row[data-id="' + focusId + '"]');
      if (!el) return;
      el.scrollIntoView({ block: 'center' });
      var i = Array.prototype.filter.call(el.querySelectorAll('.st-in input, .st-in select'), function (x) { return !x.value; })[0];
      if (i) i.focus();
    });
  }
  function removeRow(r) {
    if (!r.saved && (work(r).blank || confirm('Remove ' + r.n + '? It was not saved yet.'))) {
      rows.splice(rows.indexOf(r), 1);
      return flush().then(function () { return draw(); });
    }
    if (!r.saved || !confirm('Remove ' + r.n + ' from ' + S.cup + '?')) return;
    rows.splice(rows.indexOf(r), 1);
    // The other rows' typing must be kept first: drawing reads it back.
    return flush().then(function () { return send('STOCK', S.cup, [{ id: r.id, at: Math.max(Date.now(), r.at + 1), x: 1 }]); }).then(function () { return draw(); })
      .catch(function (e) { ui().toast('Could not remove: ' + e.message, true); });
  }

  function saveSheet() {
    var u = ui(), btn = $('stSave'), good = [], bad = 0, cleared = [];
    rows.forEach(function (r) {
      if (!r.dirty) return;
      var w = work(r);
      if (w.err) { bad++; return; }
      if (w.blank) { cleared.push(r); return; }
      var l = { id: r.id, at: Math.max(Date.now(), r.at + 1), n: r.n, pu: r.pu, cu: r.cu, p: w.p, c: w.c, i: {}, r: r.r.trim() };
      Object.keys(r.i).forEach(function (k) { if (r.i[k] !== '' && r.i[k] !== undefined) l.i[k] = String(r.i[k]); });
      good.push(l);
    });
    if (cleared.length) return u.toast(cleared[0].n + ': type a quantity (0 if there is none), or remove it with ✕.', true);
    if (!good.length) return u.toast('Fix the red line' + (bad > 1 ? 's' : '') + ' first.', true);
    u.busy(btn, true, 'Saving…');
    var ids = {};
    good.forEach(function (l) { ids[l.id] = 1; });
    return send('STOCK', S.cup, good).then(function () {
      rows = rows.filter(function (r) { return !ids[r.id]; });      // now in the outbox: no longer a draft
      return flush();
    }).then(function () { return draw(); }).then(function () {
      u.toast(good.length + ' saved on phone ✓' + (bad ? ' · ' + bad + ' still to fix' : ' Uploading…'), !!bad);
    }).catch(function (e) { u.busy(btn, false); u.toast('Could not save on this phone: ' + e.message, true); });
  }

  // ───────────── weighing an open bottle ─────────────

  function overlay(html) {
    var ov = document.createElement('div');
    ov.className = 'sheet';
    ov.innerHTML = '<div class="sheet-card edit-card">' + html + '</div>';
    ov.onclick = function (e) { if (e.target === ov || e.target.closest('[data-close]')) ov.remove(); };
    document.body.appendChild(ov);
    window.addEventListener('hashchange', function () { ov.remove(); }, { once: true });
    return ov;
  }
  function weigh(r) {
    var list = master.bottles, start = list.findIndex(function (b) { return String(b.ml) === String(r.i.s); });
    var ov = overlay('<h2>Weigh an open bottle</h2><p class="muted">' + E(r.n) + '</p>' +
      '<label for="wB">Bottle</label><select id="wB">' + list.map(function (b, i) { return '<option value="' + i + '"' + (i === start ? ' selected' : '') + '>' + E(b.label) + '</option>'; }).join('') + '</select>' +
      '<div class="row"><div><label for="wG">Weight now (g)</label><input id="wG" inputmode="decimal"></div><div><label for="wT">Empty bottle (g)</label><input id="wT" inputmode="decimal"></div></div>' +
      '<div class="st-out" id="wOut"></div><button type="button" class="btn accent" id="wOk" disabled>Use this</button><button type="button" class="btn light" data-close>Cancel</button>');
    var q = function (id) { return ov.querySelector('#' + id); }, ml = null;
    var calc = function () {
      var b = list[q('wB').value], g = num(q('wG').value), t = num(q('wT').value), msg = '';
      ml = null;
      if (g !== null && t !== null) {
        if (g !== g || t !== t) msg = 'Type numbers only.';
        else if (g < t) msg = 'The weight is less than the empty bottle. Check the bottle.';
        else {
          var v = Math.round((g - t) / (b.density || 1));
          if (v > b.ml * 1.05) msg = 'That is more than a full bottle (' + b.ml + ' ml). Check the bottle and the weight.';
          else { ml = v; msg = '= ' + v + ' ml'; }
        }
      }
      q('wOut').textContent = msg; q('wOut').className = 'st-out' + (msg && ml === null ? ' err' : ''); q('wOk').disabled = ml === null;
    };
    var tare = function () { var t = list[q('wB').value].tare; q('wT').value = t === null || t === undefined ? '' : t; calc(); };
    q('wB').onchange = tare; q('wG').oninput = q('wT').oninput = calc;
    q('wOk').onclick = function () {
      r.i.o = String(ml); r.dirty = true;
      ov.remove();
      flush().then(function () { return draw(); });
    };
    tare(); q('wG').focus();
  }

  // ───────────── tab: total & export ─────────────

  /** Every item with its totals over all cupboards, in the order of the Petpooja list; items no longer in the list at the end. */
  function totals() {
    var by = {}, warn = [], items = master ? master.items : [];
    shelves('STOCK').forEach(function (s) {
      var tw = twins(s.lines), told = {};
      s.lines.forEach(function (l) {
        var k = low(l.n), t = by[k] = by[k] || { n: l.n, p: null, c: null, at: [], cups: {} };
        if (l.p !== null && l.p !== undefined) t.p = round((t.p || 0) + l.p);
        if (l.c !== null && l.c !== undefined) t.c = round((t.c || 0) + l.c);
        t.cups[low(s.cupboard)] = 1;
        t.at.push({ cup: s.cupboard, text: amount(l, l), f: work({ pu: l.pu, cu: l.cu, i: l.i || {} }).f || '', r: l.r || '', by: l.by || '' });
        var m = master && master.byName[k];
        if (master && !m) { if (!t.gone) warn.push(l.n + ' is no longer in the Petpooja item list.'); t.gone = true; }
        else if (m && (m[2] !== l.pu || (l.c !== null && l.c !== undefined && m[3] !== (l.cu || '')))) warn.push(l.n + ' in ' + s.cupboard + ': its unit in the item list changed after it was counted. Count it again.');
        if (tw[l.id] && !told[k]) { told[k] = 1; warn.push(l.n + ' is in ' + s.cupboard + ' twice. Remove one if it was counted twice.'); }
      });
    });
    var out = items.map(function (x) {
      var t = by[low(x[0])]; delete by[low(x[0])];
      return { n: x[0], cat: x[1], pu: x[2], cu: x[3], bar: x[4], t: t || null };
    });
    Object.keys(by).forEach(function (k) {
      var l; shelves('STOCK').forEach(function (s) { s.lines.forEach(function (y) { if (low(y.n) === k) l = y; }); });
      out.push({ n: l.n, cat: '', pu: l.pu, cu: l.cu || '', bar: '', t: by[k] });
    });
    return { list: out, warn: warn, counted: out.filter(function (x) { return x.t; }).length };
  }
  var FILTERS = { counted: 'Counted', multi: 'In 2+ cupboards', open: 'Not counted', all: 'All' };

  function totalHtml() {
    if (!master || !master.items.length) return noItems();
    var u = ui(), T = totals(), cups = shelves('STOCK').filter(function (s) { return s.lines.length; });
    return '<div class="card">' + dateField() + '<div class="st-kpis"><div><b>' + T.counted + '</b><span>of ' + T.list.length + ' items counted</span></div><div><b>' + cups.length + '</b><span>cupboard' + (cups.length === 1 ? '' : 's') + '</span></div></div>' +
      (cups.length ? '<p class="muted">' + cups.map(function (s) { return E(s.cupboard) + ' (' + s.lines.length + ')'; }).join(' · ') + '</p>' : '') +
      (T.warn.length ? '<div class="banner bad"><b>Check before you send it</b><br>' + T.warn.slice(0, 8).map(E).join('<br>') + (T.warn.length > 8 ? '<br>… and ' + (T.warn.length - 8) + ' more' : '') + '</div>' : '') +
      '<button type="button" class="btn accent" id="stCsv"' + (T.counted ? '' : ' disabled') + '>⬇ Petpooja closing file (CSV)</button>' +
      '<button type="button" class="btn light" id="stSlip"' + (T.counted ? '' : ' disabled') + '>🖨 Print slip (80 mm)</button></div>' +
      '<div class="card"><div class="row"><select id="stFilter" aria-label="Show">' + Object.keys(FILTERS).map(function (k) {
        return '<option value="' + k + '"' + (S.filter === k ? ' selected' : '') + '>' + FILTERS[k] + '</option>'; }).join('') + '</select>' +
      '<input id="stQ" type="search" placeholder="Search…" aria-label="Search" value="' + E(S.q) + '"></div><div id="stList" class="list"></div></div>' +
      (u.isManager() ? '<div class="card"><h2>Set up</h2><a class="btn light" href="#/stock/bottles">🍾 Bottle sizes &amp; empty weights</a>' +
        (u.isAdmin() ? '<a class="btn light" href="#/stock/items">📋 Petpooja item list (' + master.items.length + ')</a>' : '') + '</div>' : '') +
      (data ? u.freshNote(data.fetchedAt, false, !!problem) : '');
  }
  function bindTotal() {
    var u = ui();
    if ($('stRetry')) $('stRetry').onclick = function () { u.busy(this, true); view(); };
    if (!$('stList')) return;
    var T = totals();
    var paint = function () {
      var words = low(S.q).split(/\s+/).filter(Boolean);
      var hit = T.list.filter(function (x) {
        if (S.filter === 'counted' ? !x.t : S.filter === 'open' ? x.t : S.filter === 'multi' ? !x.t || Object.keys(x.t.cups).length < 2 : false) return false;
        var t = low(x.n + ' ' + x.cat + ' ' + x.bar);
        return words.every(function (w) { return t.indexOf(w) >= 0; });
      });
      $('stList').innerHTML = hit.length ? hit.slice(0, 100).map(function (x) {
        return '<div class="item"><div class="main"><b>' + E(x.n) + '</b><div class="sub">' + (x.t ? x.t.at.map(function (a) {
          return E(a.cup + ': ' + a.text) + (a.f ? ' <i>(' + E(a.f) + ')</i>' : '') + (a.r ? ' — ' + E(a.r) : ''); }).join('<br>') : E(x.cat)) + '</div></div>' +
          '<div class="amt">' + (x.t ? E(amount(x.t, x)).replace(' + ', '<br>') : '<span class="muted">–</span>') + '</div></div>';
      }).join('') + (hit.length > 100 ? '<p class="muted center">' + (hit.length - 100) + ' more. Search to find them.</p>' : '') : '<div class="empty">Nothing here</div>';
    };
    $('stFilter').onchange = function () { S.filter = this.value; paint(); };
    $('stQ').oninput = function () { S.q = this.value; paint(); };
    $('stCsv').onclick = function () {
      var b = this, o = u.outlet(), date = S.date;
      u.busy(b, true, 'Getting the latest count…');
      // The file must hold what every phone counted, so ask the server first.
      u.kickSync(false).then(function () { return load(o.id, date); }).then(function (d) { data = d; problem = ''; }, function (e) { problem = say(e); })
        .then(function () { return readPhone(o.id); }).then(function () {
          if (!onStock() || S.tab !== 'total' || S.date !== date || u.outlet().id !== o.id) return;
          var n = openCount();
          return draw().then(function () {
            if ((problem || n) && !confirm((problem || n + ' saved count(s) of this phone are not uploaded yet.') + '\n\nDownload the file anyway?')) return;
            download(csv(totals().list), 'Petpooja_Closing_' + o.name.replace(/[^\w-]+/g, '_') + '_' + date + '.csv');
            u.toast('Downloaded ✓ Upload it in Petpooja as closing stock');
          });
        }).catch(function (e) { u.toast(e.message, true); draw(); });
    };
    $('stSlip').onclick = function () { slip(T.list.filter(function (x) { return x.t; })); };
    paint();
  }

  /** Petpooja's own 8 columns, all items; an item that was not counted has empty amounts (0 = counted, none left). */
  function csv(list) {
    var cell = function (v) { v = String(v === null || v === undefined ? '' : v); return /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
    var out = [['Category', 'Raw Material', 'Update Stock For Purchase Unit', 'Purchase Unit', 'Update Stock For Consumption Unit', 'Consumption Unit', 'Comments', 'Barcode/SKU ID']];
    list.forEach(function (x) {
      // A note starting with = + - @ would run as a formula in Excel.
      var say = x.t ? x.t.at.map(function (a) { return a.cup + ': ' + a.text + (a.r ? ' (' + a.r + ')' : ''); }).join(' | ').replace(/^([=+\-@])/, "'$1") : '';
      out.push([x.cat, x.n, x.t ? show(x.t.p) : '', x.pu, x.t ? show(x.t.c) : '', x.cu, say, x.bar]);
    });
    return out.map(function (r) { return r.map(cell).join(','); }).join('\r\n') + '\r\n';
  }
  function download(text, name) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\ufeff' + text], { type: 'text/csv;charset=utf-8' }));
    a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
  }
  function slip(list) {
    var u = ui(), w = window.open('', '_blank');
    if (!w) return u.toast('Allow pop-ups to print', true);
    w.document.write('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Stock count ' + E(S.date) + '</title><style>@page{size:80mm auto;margin:3mm}body{width:72mm;margin:0 auto;font:12px/1.35 monospace;color:#000}' +
      'h1{font-size:15px;text-align:center;margin:0}p{text-align:center;margin:2px 0 6px}.i{border-top:1px dashed #000;padding:3px 0}.i div{display:flex;justify-content:space-between;gap:6px;font-weight:700}' +
      '.i div span:last-child{text-align:right;white-space:nowrap}small{display:block}.s{margin-top:28px;border-top:1px solid #000;text-align:center}</style><h1>' + E(u.outlet().name) + '</h1><p>Closing stock · ' + E(S.date) + '<br>' + list.length + ' items</p>' +
      list.map(function (x) {
        return '<div class="i"><div><span>' + E(x.n) + '</span><span>' + E(amount(x.t, x)) + '</span></div>' + x.t.at.map(function (a) { return '<small>' + E(a.cup + ': ' + a.text) + '</small>'; }).join('') + '</div>';
      }).join('') + '<div class="s">Counted by</div><script>window.onload=function(){window.print()}<\/script>');
    w.document.close();
  }

  // ───────────── tab: equipment ─────────────

  var eq = null;       // the line being changed: { cup, line }
  function equipHtml() {
    var list = shelves('EQUIP').filter(function (s) { return s.lines.length; }), l = eq ? eq.line : {};
    var names = ((master && master.items) || []).filter(function (x) { return low(x[1]) === 'assets'; });
    return '<form class="card" id="eqForm"><h2>' + (eq ? 'Change' : 'Add') + ' equipment</h2><label for="eqCup">Where</label><select id="eqCup"' + (eq ? ' disabled' : '') + '>' + cupOptions(eq ? eq.cup : S.cup) + '</select>' +
      '<label for="eqName">Equipment</label><input id="eqName" list="eqNames" maxlength="120" autocomplete="off" value="' + E(l.n || '') + '"><datalist id="eqNames">' + names.map(function (x) { return '<option value="' + E(x[0]) + '">'; }).join('') + '</datalist>' +
      '<div class="row"><div><label for="eqQty">Quantity</label><input id="eqQty" inputmode="numeric" value="' + E(l.q || '1') + '"></div><div><label for="eqCond">Condition</label><select id="eqCond">' + CONDITIONS.map(function (c) {
        return '<option' + (l.k === c ? ' selected' : '') + '>' + c + '</option>'; }).join('') + '</select></div></div>' +
      '<label for="eqNote">Note</label><input id="eqNote" maxlength="200" value="' + E(l.r || '') + '"><div class="err" id="eqErr"></div>' +
      '<button class="btn accent">' + (eq ? 'Save change' : 'Add') + '</button>' + (eq ? '<button type="button" class="btn light" id="eqStop">Cancel</button>' : '') + '</form>' +
      (list.length ? list.map(function (s) {
        return '<div class="card"><h2>' + E(s.cupboard) + '</h2><div class="list">' + s.lines.map(function (x) {
          return '<div class="item"><div class="main"><b>' + E(x.n) + '</b><div class="sub"><span class="pill ' + (x.k === 'Good' ? 'ok' : x.k === 'Fair' ? 'blue' : x.k === 'Needs Repair' ? 'warn' : 'bad') + '">' + E(x.k) + '</span>' +
            (x.up ? ' <span class="pill warn">' + (x.up === 'error' ? 'Refused' : 'Waiting') + '</span>' : '') + (x.r ? ' ' + E(x.r) : '') + (x.by ? ' · ' + E(x.by) : '') + '</div>' +
            '<div class="up-btns"><button type="button" class="btn sm light" data-ed="' + E(x.id) + '" data-cup="' + E(s.cupboard) + '">Change</button><button type="button" class="btn sm danger" data-rm="' + E(x.id) + '" data-cup="' + E(s.cupboard) + '">Remove</button></div></div>' +
            '<div class="amt">' + E(x.q) + '</div></div>';
        }).join('') + '</div></div>';
      }).join('') : '<div class="card empty">No equipment noted yet.</div>');
  }
  function bindEquip() {
    var u = ui(), line = function (b, id) { return shelfNow('EQUIP', b.dataset.cup).filter(function (l) { return l.id === id; })[0]; };
    $('eqCup').onchange = function () { var c = pickCup(this, S.cup); if (c) { S.cup = c; this.innerHTML = cupOptions(c); } };
    if ($('eqStop')) $('eqStop').onclick = function () { eq = null; draw(); };
    $('eqForm').onsubmit = function (e) {
      e.preventDefault();
      var q = num($('eqQty').value), name = $('eqName').value.trim(), old = eq && eq.line;
      if (!name) { $('eqErr').textContent = 'Type the name of the equipment.'; return; }
      if (!q || q !== Math.round(q)) { $('eqErr').textContent = 'Quantity must be a whole number, 1 or more.'; return; }
      var l = { id: old ? old.id : lineId(), at: Math.max(Date.now(), old ? old.at + 1 : 0), n: name, q: q, k: $('eqCond').value, r: $('eqNote').value.trim() };
      send('EQUIP', eq ? eq.cup : S.cup, [l]).then(function () { eq = null; return draw(); }).then(function () { u.toast('Saved on phone ✓ Uploading…'); })
        .catch(function (x) { u.toast('Could not save on this phone: ' + x.message, true); });
    };
    u.$app.querySelectorAll('[data-ed]').forEach(function (b) { b.onclick = function () {
      eq = { cup: b.dataset.cup, line: line(b, b.dataset.ed) };
      draw().then(function () { window.scrollTo(0, 0); });
    }; });
    u.$app.querySelectorAll('[data-rm]').forEach(function (b) { b.onclick = function () {
      var l = line(b, b.dataset.rm);
      if (!l || !confirm('Remove ' + l.n + ' from ' + b.dataset.cup + '?')) return;
      eq = null;
      send('EQUIP', b.dataset.cup, [{ id: l.id, at: Math.max(Date.now(), l.at + 1), x: 1 }]).then(function () { return draw(); }).catch(function (x) { u.toast('Could not remove: ' + x.message, true); });
    }; });
  }

  // ───────────── set-up screens ─────────────

  function needMaster(title, then) {
    var u = ui(), my = ++seq;
    u.$app.innerHTML = u.header(title, { back: '#/stock', sub: false }) + u.skeleton(3);
    return loadMaster(true).then(function () { if (my === seq && onStock()) then(); }, function (e) {
      if (e instanceof OM.api.ApiError && e.code === 'AUTH') return u.logout(true);
      if (my !== seq || !onStock()) return;
      u.$app.innerHTML = u.header(title, { back: '#/stock', sub: false }) + u.loadError('This needs the internet.', say(e), 'stRetry');
      $('stRetry').onclick = function () { needMaster(title, then); };
    });
  }

  function viewBottles() {
    return needMaster('Bottle sizes', function () {
      var u = ui(), list = master.bottles.map(function (b) { return Object.assign({}, b); });
      var paint = function () {
        u.$app.innerHTML = u.header('Bottle sizes', { back: '#/stock', sub: false }) + '<form class="stock" id="btForm"><p class="muted">Used by all outlets. With the empty weight filled in, staff only type what the open bottle weighs.</p>' +
          list.map(function (b, i) {
            var f = function (k, label, v) { return '<div class="st-f"><label>' + label + '</label><input data-i="' + i + '" data-k="' + k + '" inputmode="decimal" aria-label="' + E((b.label || 'New bottle') + ': ' + label) + '" value="' + E(v === null || v === undefined ? '' : v) + '"></div>'; };
            return '<div class="st-row"><div class="st-head"><input data-i="' + i + '" data-k="label" maxlength="60" placeholder="Name, e.g. Monin 700 ml" aria-label="Bottle name" value="' + E(b.label) + '"><button type="button" class="st-x" data-rm="' + i + '" aria-label="Remove ' + E(b.label) + '">✕</button></div>' +
              '<div class="st-in">' + f('ml', 'Full size (ml)', b.ml) + f('tare', 'Empty (g)', b.tare) + f('density', 'g per ml', b.density) + '</div></div>';
          }).join('') + '<p class="muted">g per ml: water 1, milk 1.03, sugar syrup about 1.3.</p><button type="button" class="btn light" id="btAdd">＋ Add a bottle</button><button class="btn accent">Save</button></form>';
        var form = $('btForm');
        form.oninput = function (e) { if (e.target.dataset.k) list[e.target.dataset.i][e.target.dataset.k] = e.target.value; };
        form.onclick = function (e) { var b = e.target.closest('[data-rm]'); if (b) { list.splice(Number(b.dataset.rm), 1); paint(); } };
        $('btAdd').onclick = function () { list.push({ id: '', label: '', ml: '', tare: '', density: 1, notes: '' }); paint(); form = $('btForm'); form.querySelectorAll('[data-k=label]')[list.length - 1].focus(); };
        form.onsubmit = function (e) {
          e.preventDefault();
          var btn = form.querySelector('.accent');
          u.busy(btn, true, 'Saving…');
          OM.api.call('saveStockBottles', { bottles: list.map(function (b) { return { id: b.id, label: b.label, ml: num(b.ml), tare: num(b.tare), density: num(b.density) === null ? '' : num(b.density), notes: b.notes }; }) })
            .then(function (r) { r.askedAt = Date.now(); return keepMaster(r); }).then(function () { u.toast('Saved ✓'); location.hash = '#/stock'; })
            .catch(function (x) { u.busy(btn, false); u.apiError(x); });
        };
      };
      paint();
    });
  }

  /** CSV text → rows of cells (quotes, commas and line breaks inside quotes). */
  function parseCsv(text) {
    var out = [], row = [], cell = '', q = false;
    text = text.replace(/^\ufeff/, '');
    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      if (q) { if (ch !== '"') cell += ch; else if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else if (ch === '"') q = true;
      else if (ch === ',') { row.push(cell); cell = ''; }
      else if (ch === '\n') { row.push(cell); out.push(row); row = []; cell = ''; }
      else if (ch !== '\r') cell += ch;
    }
    if (cell || row.length) { row.push(cell); out.push(row); }
    return out;
  }
  /** Petpooja's closing stock file → item rows. Throws a readable error. */
  function itemsFrom(text) {
    var all = parseCsv(text), names = { 'raw material': 0, category: 1, 'purchase unit': 2, 'consumption unit': 3, 'barcode/sku id': 4 }, at = [], h;
    for (h = 0; h < Math.min(all.length, 10) && at[0] === undefined; h++) all[h].forEach(function (c, i) { var k = names[low(c).trim()]; if (k !== undefined) at[k] = i; });
    if (at[0] === undefined || at[1] === undefined || at[2] === undefined) throw new Error('This is not a Petpooja closing stock file: the columns Category, Raw Material and Purchase Unit are needed.');
    var seen = {}, twice = [];
    var items = all.slice(h).map(function (r) { return [0, 1, 2, 3, 4].map(function (k) { return at[k] === undefined ? '' : String(r[at[k]] || '').trim(); }); }).filter(function (r) {
      if (!r[0]) return false;
      if (seen[low(r[0])]) { twice.push(r[0]); return false; }
      return (seen[low(r[0])] = true);
    });
    if (!items.length) throw new Error('No items found in this file.');
    var bare = items.filter(function (r) { return !r[2]; });
    if (bare.length) throw new Error(bare[0][0] + ' has no purchase unit in this file.');
    return { items: items, twice: twice };
  }
  function viewItems() {
    return needMaster('Petpooja item list', function () {
      var u = ui(), got = null;
      u.$app.innerHTML = u.header('Petpooja item list', { back: '#/stock', sub: false }) + '<div class="card"><div class="stat"><span>Items now</span><b>' + master.items.length + '</b></div>' +
        '<p class="muted">Pick the closing stock file from Petpooja, saved as CSV. It replaces the whole list for all outlets. Saved counts are not changed.</p>' +
        '<input type="file" id="itFile" accept=".csv,text/csv" aria-label="CSV file"><div id="itInfo"></div><button type="button" class="btn accent" id="itSave" disabled>Save this list</button>' +
        (master.items.length ? '<button type="button" class="btn light" id="itGet">⬇ Download the list now in use</button>' : '') + '</div>';
      if ($('itGet')) $('itGet').onclick = function () { download(csv(master.items.map(function (x) { return { n: x[0], cat: x[1], pu: x[2], cu: x[3], bar: x[4], t: null }; })), 'Petpooja_items.csv'); };
      $('itFile').onchange = function () {
        var f = this.files[0];
        got = null; $('itSave').disabled = true; $('itInfo').innerHTML = '';
        if (!f) return;
        f.text().then(function (t) {
          if (/^PK/.test(t)) throw new Error('This is an Excel file. Open it and save it as CSV first.');
          got = itemsFrom(t);
          var now = {}, add = 0, gone;
          got.items.forEach(function (x) { now[low(x[0])] = 1; if (!master.byName[low(x[0])]) add++; });
          gone = master.items.filter(function (x) { return !now[low(x[0])]; });
          $('itInfo').innerHTML = '<div class="banner ok">' + got.items.length + ' items in this file' + (master.items.length ? ': ' + add + ' new, ' + gone.length + ' removed' : '') + '.</div>' +
            (gone.length ? '<div class="banner">Removed: ' + E(gone.slice(0, 10).map(function (x) { return x[0]; }).join(', ')) + (gone.length > 10 ? ' …' : '') + '</div>' : '') +
            (got.twice.length ? '<div class="banner">Listed twice, only the first is used: ' + E(got.twice.slice(0, 10).join(', ')) + '</div>' : '');
          $('itSave').disabled = false;
        }).catch(function (e) { $('itInfo').innerHTML = '<div class="banner bad">' + E(e.message) + '</div>'; });
      };
      $('itSave').onclick = function () {
        var b = this;
        u.busy(b, true, 'Saving…');
        OM.api.call('saveStockItems', { items: got.items }, { timeoutMs: 120000 }).then(function (r) { r.askedAt = Date.now(); return keepMaster(r); })
          .then(function () { u.toast('Item list saved ✓'); location.hash = '#/stock'; }).catch(function (e) { u.busy(b, false); u.apiError(e); });
      };
    });
  }

  root.OM.views = root.OM.views || {};
  root.OM.views.stock = view;
  root.OM.stock = { work: work, merge: merge, csv: csv, itemsFrom: itemsFrom, parseCsv: parseCsv };   // for the tests
})(typeof self !== 'undefined' ? self : this);
