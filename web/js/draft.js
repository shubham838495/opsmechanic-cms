/*
 * Keeps the open entry form on the phone (IndexedDB kv `draft_<type>_<outletId>`), photos included, so a page
 * that Android kills in the middle of an entry comes back filled in. Photos sit beside it in `…_photos` and are
 * written only when they change: the text alone is tiny, so it still gets saved while the page is being closed.
 *
 *   OM.draft.load(type, outletId, userId)  → Promise<draft|null>   only this user's, younger than 48 h
 *   OM.draft.apply(form, draft)            puts the typed values back
 *   OM.draft.watch({form, type, outletId, userId, clientId, photos, paid()}) → {
 *       expect(id, value)  the app fills this in by itself: it does not count as typed
 *       adopt(draft)       the form now shows this restored draft
 *       now()        save at once
 *       clear()      → Promise; removes the draft and never writes again (after a save / Start fresh)
 *   }
 */
(function (root) {
  'use strict';
  var MAX_AGE = 48 * 3600000, WAIT = 300;
  var chain = Promise.resolve();     // every read and write in order, so nothing overtakes a clear()

  function key(type, outletId) { return 'draft_' + type + '_' + outletId; }
  // IndexedDB does not finish a write that starts while the page is closing; localStorage does. Text only.
  var LATE = 'om_draft_late';
  function late(v) {
    try {
      if (v === undefined) return JSON.parse(localStorage.getItem(LATE) || 'null');
      if (v) localStorage.setItem(LATE, JSON.stringify(v)); else localStorage.removeItem(LATE);
    } catch (e) { /* storage blocked: the IndexedDB copy is still there */ }
    return null;
  }

  function drop(k) { return OM.db.del('kv', k).then(function () { return OM.db.del('kv', k + '_photos'); }); }
  function queue(fn) {
    var p = chain.then(fn);
    chain = p.catch(function (e) { console.warn('Draft not saved:', e && e.message); });
    return p;
  }

  function fieldsOf(form) {
    var f = {};
    form.querySelectorAll('input, select, textarea').forEach(function (i) {
      if (i.type === 'file') return;
      if (i.dataset.plat !== undefined) f['plat:' + i.dataset.plat] = i.value;
      else if (i.id) f[i.id] = i.value;
    });
    return f;
  }

  function load(type, outletId, userId) {
    return queue(function () {
      return OM.db.get('kv', key(type, outletId)).then(function (d) {
        var l = late();
        if (l && l.key === key(type, outletId)) {
          late(null);
          if (!d || l.draft.savedAt > d.savedAt) d = l.draft;
        }
        if (!d) return null;
        if (!(Date.now() - d.savedAt < MAX_AGE)) return drop(key(type, outletId)).then(function () { return null; });
        if (String(d.userId) !== String(userId)) return null;
        // The phone died after the entry was saved but before its draft was removed: don't offer it twice.
        return OM.db.get('outbox', d.clientId).then(function (saved) {
          if (saved) return drop(key(type, outletId)).then(function () { return null; });
          return OM.db.get('kv', key(type, outletId) + '_photos').then(function (p) {
            d.photos = p && p.clientId === d.clientId ? p.photos : {};
            return d;
          });
        });
      });
    }).catch(function () { return null; });
  }

  function apply(form, d) {
    var f = d.fields || {};
    form.querySelectorAll('input, select, textarea').forEach(function (i) {
      if (i.type === 'file') return;
      var k = i.dataset.plat !== undefined ? 'plat:' + i.dataset.plat : i.id;
      if (!k || f[k] === undefined) return;
      i.value = f[k];
      if (i.tagName === 'SELECT' && f[k] && i.value !== f[k]) {       // no longer in the list: keep what was chosen
        var o = document.createElement('option');
        o.textContent = o.value = f[k];
        i.appendChild(o);
        i.value = f[k];
      }
      if ((d.touched || []).indexOf(k) !== -1) i.dataset.touched = '1';
    });
    var v = form.querySelector('#vendor'), n = form.querySelector('#vendorNew');
    if (v && n) n.hidden = v.value !== '__new';
  }

  function watch(o) {
    var base = fieldsOf(o.form), timer = null, over = false, stored = false, written = {}, clientId = o.clientId;

    function dirty(f) {
      return Object.keys(o.photos).length > 0 || Object.keys(f).some(function (k) { return f[k] !== base[k]; });
    }

    function snapshot() {
      var touched = [];
      o.form.querySelectorAll('[data-touched]').forEach(function (i) { touched.push(i.id); });
      return { v: 1, type: o.type, outletId: o.outletId, userId: o.userId, clientId: clientId, savedAt: Date.now(),
        paid: o.paid ? o.paid() : undefined, fields: fieldsOf(o.form), touched: touched };
    }

    function now() {
      clearTimeout(timer); timer = null;
      if (over) return chain;
      var f = fieldsOf(o.form), d = null;
      if (dirty(f)) {
        d = snapshot();
      } else if (!stored) return chain;     // only defaults: nothing to keep
      stored = !!d;
      var photos = null, names = Object.keys(o.photos);
      if (d && names.concat(Object.keys(written)).some(function (k) { return written[k] !== o.photos[k]; })) {
        written = Object.assign({}, o.photos);
        photos = { clientId: clientId, photos: written };
      }
      return queue(function () {
        if (!d) return drop(key(o.type, o.outletId));
        var put = OM.db.put('kv', d, key(o.type, o.outletId));
        return photos ? put.then(function () { return OM.db.put('kv', photos, key(o.type, o.outletId) + '_photos'); }) : put;
      }).catch(function () { written = {}; });             // a full phone must not stop the form
    }

    function later() { if (over) return; clearTimeout(timer); timer = setTimeout(now, WAIT); }
    function pending() { if (timer) now(); }
    function onClose() {
      if (timer && !over && dirty(fieldsOf(o.form))) late({ key: key(o.type, o.outletId), draft: snapshot() });
      now();
    }
    function onHide() { if (document.hidden) now(); }
    function stop() {
      over = true;
      clearTimeout(timer); timer = null;
      document.removeEventListener('visibilitychange', onHide);
      root.removeEventListener('pagehide', onClose);
      root.removeEventListener('hashchange', leave);
    }
    function leave() { pending(); stop(); }

    o.form.addEventListener('input', later);
    o.form.addEventListener('change', later);
    document.addEventListener('visibilitychange', onHide);
    root.addEventListener('pagehide', onClose);
    root.addEventListener('hashchange', leave);      // runs before the new screen reads any draft

    return {
      adopt: function (d) { clientId = d.clientId; stored = true; written = Object.assign({}, o.photos); now(); },
      expect: function (id, value) { base[id] = value; },
      now: now,
      clear: function () {
        stop();
        late(null);
        return queue(function () { return drop(key(o.type, o.outletId)); }).catch(function () {});
      }
    };
  }

  root.OM = root.OM || {};
  root.OM.draft = { load: load, apply: apply, watch: watch };
})(this);
