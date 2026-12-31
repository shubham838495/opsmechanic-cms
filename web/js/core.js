/*
 * Outlet CMS — offline core.
 * Loaded by the page AND by the service worker (importScripts), so it uses no DOM.
 *
 *   OM.db      tiny IndexedDB wrapper  (stores: kv, outbox, cache)
 *   OM.api     calls the Apps Script backend
 *   OM.sync    uploads the outbox, oldest first, one at a time, with backoff
 */
(function (root) {
  'use strict';

  var DB_NAME = 'opsmechanic-cms';
  var DB_VERSION = 1;
  var OPEN_TIMEOUT_MS = 10000;
  var dbPromise = null;

  /**
   * The open connection. Android closes it underneath us (memory pressure, storage clean-up, a frozen tab
   * waking up), so a closed or failed one is never kept: the next call opens a new one.
   */
  function openDb() {
    if (dbPromise) return dbPromise;
    var p = new Promise(function (resolve, reject) {
      var late = false;
      var timer = setTimeout(function () {
        late = true;
        reject(new Error('Phone storage is not answering. Close other tabs of this app and try again.'));
      }, OPEN_TIMEOUT_MS);
      var req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
        if (!db.objectStoreNames.contains('cache')) db.createObjectStore('cache');
        if (!db.objectStoreNames.contains('outbox')) {
          var s = db.createObjectStore('outbox', { keyPath: 'clientId' });
          s.createIndex('createdAt', 'createdAt');
        }
      };
      req.onsuccess = function () {
        clearTimeout(timer);
        var conn = req.result;
        if (late) { conn.close(); return; }
        conn.onclose = function () { forget(p); };
        conn.onversionchange = function () { forget(p); conn.close(); };   // let a newer app version upgrade
        resolve(conn);
      };
      req.onerror = function () { clearTimeout(timer); reject(req.error); };
      // onblocked: another tab still holds an older version. It closes itself (onversionchange); the timer covers the rest.
      req.onblocked = function () {};
    });
    dbPromise = p;
    p.catch(function () { forget(p); });
    return p;
  }
  function forget(p) { if (dbPromise === p) dbPromise = null; }

  /** One transaction. Runs again once, on a new connection, when the old connection turned out to be dead. */
  function tx(store, mode, fn) {
    return txOnce(store, mode, fn).catch(function (e) {
      if (!e || !e.dbGone) throw e;
      return txOnce(store, mode, fn).catch(function (e2) { throw (e2 && e2.dbGone) || e2; });
    });
  }
  function gone(p, err) { forget(p); return { dbGone: err || new Error('Phone storage was closed. Try again.') }; }

  function txOnce(store, mode, fn) {
    var p = openDb();
    return p.then(function (db) {
      return new Promise(function (resolve, reject) {
        var t;
        try { t = db.transaction(store, mode); } catch (e) {
          if (e && e.name === 'InvalidStateError') return reject(gone(p, e));
          return reject(e);
        }
        var result, failed = null;
        function fail(e) { failed = e || new Error('Storage error'); try { t.abort(); } catch (x) { /* already finished */ } reject(failed); }
        t.oncomplete = function () { resolve(result && result.__req ? result.__req.result : result); };
        t.onerror = function (ev) { if (!failed) reject((ev.target && ev.target.error) || t.error || new Error('Storage error')); };
        t.onabort = function () {
          if (failed) return;
          // No reason given = the connection was closed under the transaction, nothing was written.
          var e = t.error;
          reject(!e || e.name === 'AbortError' || e.name === 'UnknownError' ? gone(p, e) : e);
        };
        try {
          result = fn(t.objectStore(store), fail);
          if (result && typeof result.then === 'function') result.then(function (r) { result = r; }, fail);
        } catch (e) { fail(e); }
      });
    });
  }
  function wrap(req) { return { __req: req }; }

  var db = {
    get: function (store, key) { return tx(store, 'readonly', function (s) { return wrap(s.get(key)); }); },
    put: function (store, value, key) {
      return tx(store, 'readwrite', function (s) { return wrap(key === undefined ? s.put(value) : s.put(value, key)); });
    },
    del: function (store, key) { return tx(store, 'readwrite', function (s) { return wrap(s.delete(key)); }); },
    all: function (store) { return tx(store, 'readonly', function (s) { return wrap(s.getAll()); }); },
    clear: function (store) { return tx(store, 'readwrite', function (s) { return wrap(s.clear()); }); },
    /**
     * Read, change and write one record in a single transaction, so the page and the service worker cannot
     * overwrite each other. change(current) returns the new record, or undefined to leave it alone.
     * Resolves with what change() returned.
     */
    update: function (store, key, change) {
      return tx(store, 'readwrite', function (s, fail) {
        var out = { __req: { result: undefined } };
        s.get(key).onsuccess = function (ev) {
          try {
            var next = change(ev.target.result);
            if (next === undefined) return;
            if (s.keyPath === null) s.put(next, key); else s.put(next);
            out.__req.result = next;
          } catch (e) { fail(e); }
        };
        return out;
      });
    }
  };

  // ───────────── API ─────────────

  /** Thrown when the server answered and said no. Do not retry these automatically. */
  function ApiError(code, message) { this.name = 'ApiError'; this.code = code; this.message = message; }
  ApiError.prototype = Object.create(Error.prototype);

  /**
   * Thrown when we got no usable answer. Retry later.
   * kind: 'offline' (could not connect) | 'timeout' | 'server' (it answered, but with a fault)
   */
  function NetworkError(message, kind) { this.name = 'NetworkError'; this.message = message; this.kind = kind || 'server'; }
  NetworkError.prototype = Object.create(Error.prototype);

  function apiUrl() {
    return db.get('kv', 'apiUrl').then(function (saved) {
      var cfg = (root.OM_CONFIG && root.OM_CONFIG.apiUrl) || '';
      var url = saved || cfg;
      if (!url) throw new ApiError('NOT_CONFIGURED', 'This app is not connected to a server yet. Open the link your admin shared.');
      return url;
    });
  }

  /** What the last call showed about the connection. navigator.onLine is true on wifi without internet. */
  var net = { down: false, onchange: null };
  function setNet(down) {
    if (net.down === down) return;
    net.down = down;
    if (net.onchange) net.onchange(down);
  }

  /** opts: {timeoutMs, photos: {kind: {data: base64, mime}}} */
  function call(action, data, opts) {
    return callOnce(action, data, opts).catch(function (err) {
      if (!(err instanceof ApiError) || err.code !== 'AUTH' || action === 'login') throw err;
      // The user logged in again while this call was on its way with the old session: use the new one.
      return db.get('kv', 'token').then(function (t) {
        if (!t || t === err.usedToken) throw err;
        return callOnce(action, data, opts);
      });
    });
  }

  /** Photos are joined in as text: JSON.stringify would make another full copy of each one in memory. */
  function requestBody(action, token, data, photos) {
    var head = JSON.stringify({ action: action, token: token || '', data: data || {} });
    if (!photos) return head;
    var parts = Object.keys(photos).map(function (k) {
      return JSON.stringify(k) + ':{"mime":' + JSON.stringify(photos[k].mime) + ',"data":"' + photos[k].data + '"}';
    }).join(',');
    var sep = head.slice(-3) === '{}}' ? '' : ',';
    return head.slice(0, -2) + sep + '"photos":{' + parts + '}}}';
  }

  function callOnce(action, data, opts) {
    opts = opts || {};
    return Promise.all([apiUrl(), db.get('kv', 'token')]).then(function (r) {
      var url = r[0];
      var token = r[1];
      var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      // The timer runs until the whole answer is read: a connection can also die halfway through it.
      var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, opts.timeoutMs || 120000) : null;
      // text/plain keeps this a "simple" request: no CORS preflight, which Apps Script cannot answer.
      return fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: requestBody(action, token, data, opts.photos),
        redirect: 'follow',
        signal: ctrl ? ctrl.signal : undefined
      }).then(function (res) {
        return res.text().then(function (text) { return { res: res, text: text }; });
      }).then(function (a) {
        clearTimeout(timer);
        setNet(false);
        if (!a.res.ok) throw new NetworkError('Server returned HTTP ' + a.res.status, 'server');
        var body;
        try { body = JSON.parse(a.text); } catch (e) { body = null; }
        if (!body || typeof body !== 'object') {
          throw new NetworkError('Server sent an unexpected page (is the web app deployed for "Anyone"?)', 'server');
        }
        if (!body.ok) {
          if (body.code === 'SERVER') throw new NetworkError(body.error, 'server');
          var err = new ApiError(body.code, body.error);
          if (body.code === 'AUTH') err.usedToken = token;
          throw err;
        }
        return body.data;
      }, function (err) {
        clearTimeout(timer);
        if (err && err.name === 'AbortError') throw new NetworkError('The internet is too slow: timed out', 'timeout');
        setNet(true);
        throw new NetworkError('No internet connection', 'offline');
      });
    });
  }

  // ───────────── outbox & sync ─────────────

  var ACTION_FOR = { voucher: 'submitVoucher', dueBill: 'submitDueBill', dailyCash: 'submitDailyCash', reimburse: 'submitReimbursement', attach: 'attachPhoto', stock: 'saveStock' };

  function blobToBase64(blob) {
    if (typeof FileReader !== 'undefined') {
      return new Promise(function (resolve, reject) {
        var r = new FileReader();
        r.onload = function () { var t = String(r.result); resolve(t.slice(t.indexOf(',') + 1)); };
        r.onerror = function () { reject(r.error); };
        r.readAsDataURL(blob);
      });
    }
    return blob.arrayBuffer().then(function (buf) {
      var bytes = new Uint8Array(buf);
      var bin = '';
      for (var i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return btoa(bin);
    });
  }

  /** 15 s, 30 s, 1 min … up to 30 min for a server fault, 5 min when it was only the internet. */
  function backoffMs(attempts, kind) {
    return Math.min((kind === 'offline' ? 5 : 30) * 60000, 15000 * Math.pow(2, Math.max(0, attempts - 1)));
  }

  /** The logged-in user as the phone knows it: {id, name, username}, or null. */
  function currentUser() {
    return db.get('kv', 'boot').then(function (b) { return b && b.user ? b.user : null; });
  }

  function enqueue(type, payload, photos) {
    return currentUser().then(function (u) {
    var item = {
      clientId: payload.clientId,
      type: type,
      payload: payload,
      photos: photos || {},
      status: 'pending',      // pending | uploading | error | done
      attempts: 0,
      nextAttemptAt: 0,
      lastError: '',
      createdAt: payload.createdAt,
      serverId: '',
      // Who saved it. On a shared phone it uploads only while this person is logged in, so it is
      // never sent under (or refused for) the next person's login.
      owner: u ? { id: String(u.id), name: String(u.name || u.username || '') } : null
    };
    return db.put('outbox', item).then(function () { return item; });
    });
  }

  /** True when the item was saved by someone other than the logged-in user (older items have no owner). */
  function otherOwner(item, user) {
    return !!(item.owner && item.owner.id && (!user || String(user.id) !== item.owner.id));
  }

  /** A photo that is gone or unreadable on this phone. Trying again by itself cannot help. */
  function PhotoError(kind) { this.name = 'PhotoError'; this.photoKind = kind;
    this.message = 'The photo of this entry can no longer be read on this phone. Tap Fix and add the photo again.'; }
  PhotoError.prototype = Object.create(Error.prototype);

  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  /** The item's photos as base64, one after the other. Rejects with PhotoError when one cannot be read. */
  function readPhotos(item) {
    var out = {};
    return Object.keys(item.photos || {}).reduce(function (chain, k) {
      return chain.then(function () {
        var p = item.photos[k];
        if (!p || !p.blob || !p.blob.size) throw new PhotoError(k);
        return blobToBase64(p.blob)
          .catch(function () { return wait(400).then(function () { return blobToBase64(p.blob); }); })   // once more: may be a hiccup
          .then(function (b64) {
            if (!b64) throw new PhotoError(k);
            out[k] = { data: b64, mime: p.mime || 'image/jpeg' };
          }, function () { throw new PhotoError(k); });
      });
    }, Promise.resolve()).then(function () { return out; });
  }

  var MAX_SOFT_FAILS = 3;      // this many server faults / timeouts in a row: stop, the server is in trouble
  var MAX_NET_FAILS = 2;       // this many failed connections in a row: really offline (one can be a blip)
  var cfg = { beatMs: 20000, lockCheckMs: 15000, lockDeadMs: 210000, timeoutMs: 180000 };

  var running = null;          // promise of the run in progress
  var again = false;           // run() was called after the last look at the outbox
  var wantForce = '';          // '' | 'net' (ignore the wait timers) | 'all' (also retry refused entries)

  function strongest(a, b) { return a === 'all' || b === 'all' ? 'all' : a || b || ''; }

  /**
   * Upload everything that is due, oldest first. Resolves with
   * {sent, failed, retry, waiting, otherUser, authError, noLogin, offline}.
   *   run(false)  what is due now
   *   run('net')  also what is waiting for its next try (internet is back)
   *   run(true)   also entries the server refused (user tapped "Upload now")
   * A call during a run is not lost: that run also picks up new entries and the stronger mode.
   */
  function run(force) {
    var mode = force === 'net' ? 'net' : force ? 'all' : '';
    wantForce = strongest(wantForce, mode);
    if (running) {
      again = true;
      return running.then(function (s) {
        if (running) return running;
        return again ? run(false) : s;      // wantForce still holds the mode
      });
    }
    again = false;
    running = withLock(job).then(function (r) { running = null; return r; }, function (e) { running = null; throw e; });
    return running;
  }

  /**
   * Page and service worker never upload at the same time. The one uploading writes a heartbeat; if that
   * stops (tab frozen by Android while holding the lock) the other takes over instead of waiting forever.
   * Even if both then run, the server ignores the second copy (same clientId).
   */
  function withLock(fn) {
    var locks = root.navigator && root.navigator.locks;
    if (!locks) return beating(fn);
    var mine = null;
    var start = function () { mine = beating(fn); return mine; };
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var since = Date.now();
    var steal = false;
    var timer = ctrl ? setInterval(function () {
      if (mine) { clearInterval(timer); return; }
      db.get('kv', 'syncBeat').catch(function () { return 0; }).then(function (beat) {
        if (mine || Date.now() - Math.max(since, Number(beat) || 0) < cfg.lockDeadMs) return;
        steal = true;
        ctrl.abort();
      });
    }, cfg.lockCheckMs) : null;
    return locks.request('om-sync', ctrl ? { signal: ctrl.signal } : {}, start).then(function (r) {
      clearInterval(timer);
      return r;
    }, function (e) {
      clearInterval(timer);
      if (mine) return mine;                                     // our lock was taken over: our own run still finishes
      if (steal) return locks.request('om-sync', { steal: true }, start).catch(function (e2) { if (mine) return mine; throw e2; });
      throw e;
    });
  }
  function beating(fn) {
    var beat = function () { db.put('kv', Date.now(), 'syncBeat').catch(function () {}); };
    beat();
    var t = setInterval(beat, cfg.beatMs);
    return fn().then(function (r) { clearInterval(t); return r; }, function (e) { clearInterval(t); throw e; });
  }

  function job() {
    var summary = { sent: 0, failed: 0, retry: 0, waiting: 0, otherUser: 0, authError: false, noLogin: false, offline: false };
    var tried = {};
    var soft = 0, netFails = 0;
    var stop = function () { return summary.authError || summary.offline || summary.noLogin; };

    /** What to send now: ids only, so no photo is held in memory while another one uploads. */
    function look() {
      var mode = wantForce;
      again = false; wantForce = '';
      return Promise.all([currentUser(), db.all('outbox')]).then(function (r) {
        var open = r[1].filter(function (i) { return i.status !== 'done'; });
        var mine = open.filter(function (i) { return !otherOwner(i, r[0]); });
        summary.otherUser = open.length - mine.length;
        var now = Date.now();
        // An 'uploading' item left over from a closed tab is retried; the server ignores duplicates.
        return mine.filter(function (i) {
          if (tried[i.clientId]) return false;
          if (i.status === 'error') return mode === 'all';
          return !!mode || !(i.nextAttemptAt > now);
        }).sort(function (a, b) {
          // Entries that failed before go last, so they never hold up the others.
          return (a.attempts ? 1 : 0) - (b.attempts ? 1 : 0) || String(a.createdAt).localeCompare(String(b.createdAt));
        }).map(function (i) { return i.clientId; });
      });
    }
    function rounds() {
      return look().then(function (ids) {
        if (!ids.length) return;
        return ids.reduce(function (chain, id) {
          return chain.then(function () { if (!stop()) { tried[id] = true; return sendItem(id); } });
        }, Promise.resolve()).then(function () { if (!stop()) return rounds(); });   // anything saved meanwhile?
      });
    }

    function sendItem(id) {
      return db.get('outbox', id).then(function (item) {
        // Another tab or the service worker may have finished (or the user deleted) it meanwhile.
        if (!item || item.status === 'done') return;
        return readPhotos(item).then(function (photos) {
          var rev = item.rev || 0;
          return db.update('outbox', id, function (cur) {
            if (!cur || cur.status === 'done' || (cur.rev || 0) !== rev) return undefined;   // changed by Fix: the next look takes it
            cur.status = 'uploading';
            return cur;
          }).then(function (claimed) {
            if (!claimed) { delete tried[id]; again = true; return; }
            return call(ACTION_FOR[item.type], item.payload, { timeoutMs: cfg.timeoutMs, photos: photos }).then(function (res) {
              soft = netFails = 0;
              summary.sent++;
              return db.update('outbox', id, function (cur) {
                if (!cur) return undefined;
                cur.status = 'done';
                cur.serverId = (res && res.id) || '';
                cur.doneAt = new Date().toISOString();
                cur.photos = {};          // free the space; the photo is in Drive now
                cur.lastError = '';
                return cur;
              });
            }, function (err) { return failed(id, err); });
          });
        }, function (err) { return failed(id, err); });
      }).catch(function (e) { summary.retry++; if (root.console) root.console.warn('Upload step failed', e); });   // one bad item never stops the rest
    }

    function failed(id, err) {
      var refused = false, kind = err instanceof NetworkError ? err.kind : 'server';
      return db.update('outbox', id, function (cur) {
        refused = false;
        if (!cur || cur.status === 'done') return undefined;   // never undo a finished upload
        cur.lastError = err.message || String(err);
        if (err instanceof ApiError && err.code === 'AUTH') { cur.status = 'pending'; cur.lastError = ''; return cur; }
        cur.attempts = (cur.attempts || 0) + 1;
        // A cut-off request reads as "not valid JSON": worth a few more tries.
        var cutOff = err instanceof ApiError && err.code === 'BAD_REQUEST' && cur.attempts < 4;
        if (err instanceof PhotoError) { cur.photoBad = err.photoKind; refused = true; }
        else if (err instanceof ApiError && err.code !== 'NOT_CONFIGURED' && !cutOff) refused = true;
        cur.status = refused ? 'error' : 'pending';
        cur.nextAttemptAt = refused ? 0 : Date.now() + backoffMs(cur.attempts, kind);
        return cur;
      }).catch(function (e) {
        if (!(err instanceof PhotoError)) throw e;
        // The browser cannot even store the record again with its broken photo: keep the entry without it.
        return db.get('outbox', id).then(function (cur) {
          if (!cur || cur.status === 'done') return;
          cur.photos[err.photoKind] = { missing: true, mime: 'image/jpeg' };
          cur.photoBad = err.photoKind; cur.status = 'error'; cur.lastError = err.message; refused = true;
          return db.put('outbox', cur);
        });
      }).then(function () {
        if (refused) { summary.failed++; soft = netFails = 0; return; }
        if (err instanceof ApiError && err.code === 'AUTH') { summary.authError = true; return; }
        if (err instanceof ApiError && err.code === 'NOT_CONFIGURED') { summary.offline = true; return; }
        summary.retry++;
        if (kind === 'offline') {
          if (++netFails >= MAX_NET_FAILS || (root.navigator && root.navigator.onLine === false)) summary.offline = true;
        } else {
          netFails = 0;
          if (++soft >= MAX_SOFT_FAILS) summary.offline = true;
        }
      });
    }

    return db.get('kv', 'token').then(function (token) {
      if (!token) { summary.noLogin = true; return; }
      if (root.navigator && root.navigator.onLine === false) { summary.offline = true; return; }
      return rounds();
    }).then(function () {
      return Promise.all([currentUser(), db.all('outbox')]);
    }).then(function (r) {
      summary.waiting = r[1].filter(function (i) { return i.status !== 'done' && i.status !== 'error' && !otherOwner(i, r[0]); }).length;
      // We hold the lock, so nothing is really uploading now: an 'uploading' mark is a leftover.
      return Promise.all(r[1].filter(function (i) { return i.status === 'uploading'; }).map(function (i) {
        return db.update('outbox', i.clientId, function (cur) {
          if (!cur || cur.status !== 'uploading') return undefined;
          cur.status = 'pending';
          return cur;
        });
      }));
    }).then(function () {
      return db.put('kv', { at: new Date().toISOString(), summary: summary }, 'lastSync');
    }).then(function () { return summary; });
  }

  /**
   * Changes a waiting / refused entry on this phone and queues it again under the same clientId.
   * change(payload, photos) edits both in place. Resolves false when it is uploading or uploaded already.
   */
  function amend(clientId, change) {
    return db.update('outbox', clientId, function (cur) {
      if (!cur || cur.status === 'done' || cur.status === 'uploading') return undefined;
      cur.photos = cur.photos || {};
      change(cur.payload, cur.photos);
      cur.rev = (cur.rev || 0) + 1;
      cur.status = 'pending'; cur.attempts = 0; cur.nextAttemptAt = 0; cur.lastError = '';
      delete cur.photoBad;
      return cur;
    }).then(function (r) { return !!r; });
  }

  /** Delete uploaded items older than 30 days so the phone does not fill up. */
  function prune() {
    var cutoff = Date.now() - 30 * 86400000;
    return db.all('outbox').then(function (items) {
      return Promise.all(items.filter(function (i) {
        return i.status === 'done' && Date.parse(i.doneAt || i.createdAt) < cutoff;
      }).map(function (i) { return db.del('outbox', i.clientId); }));
    });
  }

  function uuid() {
    if (root.crypto && root.crypto.randomUUID) return root.crypto.randomUUID();
    var b = new Uint8Array(16);
    root.crypto.getRandomValues(b);
    b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    var h = Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }

  root.OM = {
    db: db,
    api: { call: call, ApiError: ApiError, NetworkError: NetworkError },
    net: net,
    sync: { enqueue: enqueue, run: run, amend: amend, prune: prune, otherOwner: otherOwner, busy: function () { return !!running; }, cfg: cfg },
    uuid: uuid
  };

  // ───────────── page only: start-up safety net ─────────────
  // This file loads first, so it also sees another file failing to load. app.js sets OM.started and takes over.

  if (typeof document === 'undefined') return;
  root.OM.early = [];
  root.addEventListener('error', function (e) {
    if (!root.OM.started && root.OM.early.length < 5) root.OM.early.push(e.error || { message: e.message });
  });
  /** Loads the app again. repair: drop the saved app files first (entries are in IndexedDB and are not touched). */
  root.OM.reload = function (repair) {
    var go = function () { root.location.reload(); };
    setTimeout(go, 4000);                                   // whatever happens below
    var sw = root.navigator.serviceWorker;
    Promise.resolve(sw && sw.getRegistration()).then(function (reg) {
      if (reg && reg.waiting) { reg.waiting.postMessage('skipWaiting'); return wait(500); }   // a newer version may be the cure
      if (!repair || !root.caches || root.navigator.onLine === false) return;
      return caches.keys().then(function (ks) {
        return Promise.all(ks.filter(function (k) { return k.indexOf('om-cms-') === 0; }).map(function (k) { return caches.delete(k); }));
      });
    }).then(go, go);
  };
  setTimeout(function () {
    var box = document.getElementById('app');
    if (root.OM.started || !box) return;
    box.innerHTML = '<div class="card crash"><h2>Something went wrong</h2><p>The app did not open. Your saved entries are safe on this phone.</p>' +
      '<button type="button" class="btn accent" id="bootFix">↻ Reload</button></div>';
    document.getElementById('bootFix').onclick = function () { root.OM.reload(true); };
  }, 12000);
})(typeof self !== 'undefined' ? self : this);
