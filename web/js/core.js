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
  var dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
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
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
    return dbPromise;
  }

  function tx(store, mode, fn) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(store, mode);
        var s = t.objectStore(store);
        var result;
        Promise.resolve(fn(s)).then(function (r) { result = r; });
        t.oncomplete = function () { resolve(result && result.__req ? result.__req.result : result); };
        t.onerror = function () { reject(t.error); };
        t.onabort = function () { reject(t.error || new Error('Storage transaction aborted')); };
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
    clear: function (store) { return tx(store, 'readwrite', function (s) { return wrap(s.clear()); }); }
  };

  // ───────────── API ─────────────

  /** Thrown when the server answered and said no. Do not retry these automatically. */
  function ApiError(code, message) { this.name = 'ApiError'; this.code = code; this.message = message; }
  ApiError.prototype = Object.create(Error.prototype);

  /** Thrown when we could not reach the server. Retry later. */
  function NetworkError(message) { this.name = 'NetworkError'; this.message = message; }
  NetworkError.prototype = Object.create(Error.prototype);

  function apiUrl() {
    return db.get('kv', 'apiUrl').then(function (saved) {
      var cfg = (root.OM_CONFIG && root.OM_CONFIG.apiUrl) || '';
      var url = saved || cfg;
      if (!url) throw new ApiError('NOT_CONFIGURED', 'This app is not connected to a server yet. Open the link your admin shared.');
      return url;
    });
  }

  function call(action, data, opts) {
    opts = opts || {};
    return Promise.all([apiUrl(), db.get('kv', 'token')]).then(function (r) {
      var url = r[0];
      var token = r[1];
      var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, opts.timeoutMs || 120000) : null;
      // text/plain keeps this a "simple" request: no CORS preflight, which Apps Script cannot answer.
      return fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action: action, token: token || '', data: data || {} }),
        redirect: 'follow',
        signal: ctrl ? ctrl.signal : undefined
      }).then(function (res) {
        if (timer) clearTimeout(timer);
        if (!res.ok) throw new NetworkError('Server returned HTTP ' + res.status);
        return res.text().then(function (text) {
          var body;
          try { body = JSON.parse(text); } catch (e) {
            throw new NetworkError('Server sent an unexpected page (is the web app deployed for "Anyone"?)');
          }
          if (!body.ok) {
            if (body.code === 'SERVER') throw new NetworkError(body.error);
            throw new ApiError(body.code, body.error);
          }
          return body.data;
        });
      }, function (err) {
        if (timer) clearTimeout(timer);
        throw new NetworkError(err && err.name === 'AbortError' ? 'Upload timed out' : 'No internet connection');
      });
    });
  }

  // ───────────── outbox & sync ─────────────

  var ACTION_FOR = { voucher: 'submitVoucher', dueBill: 'submitDueBill', dailyCash: 'submitDailyCash', reimburse: 'submitReimbursement', attach: 'attachPhoto' };

  function blobToBase64(blob) {
    if (typeof FileReader !== 'undefined') {
      return new Promise(function (resolve, reject) {
        var r = new FileReader();
        r.onload = function () { resolve(String(r.result).split(',')[1]); };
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

  function backoffMs(attempts) {
    return Math.min(30 * 60000, 15000 * Math.pow(2, Math.max(0, attempts - 1)));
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

  function uploadOne(item) {
    var kinds = Object.keys(item.photos || {});
    return Promise.all(kinds.map(function (k) {
      var p = item.photos[k];
      return blobToBase64(p.blob).then(function (b64) { return [k, { data: b64, mime: p.mime || 'image/jpeg' }]; });
    })).then(function (pairs) {
      var data = Object.assign({}, item.payload, { photos: {} });
      pairs.forEach(function (pr) { data.photos[pr[0]] = pr[1]; });
      return call(ACTION_FOR[item.type], data, { timeoutMs: 180000 });
    });
  }

  var running = null;

  /**
   * Upload everything that is due. Returns {sent, failed, waiting, authError}.
   * force=true ignores backoff timers (user tapped "Upload now").
   */
  function run(force) {
    if (running) return running;
    var job = function () {
      var summary = { sent: 0, failed: 0, waiting: 0, otherUser: 0, authError: false, offline: false };
      if (root.navigator && root.navigator.onLine === false) {
        return db.all('outbox').then(function (items) {
          summary.offline = true;
          summary.waiting = items.filter(function (i) { return i.status !== 'done'; }).length;
          return summary;
        });
      }
      var user = null;
      return currentUser().then(function (u) { user = u; return db.all('outbox'); }).then(function (items) {
        items = items.filter(function (i) {
          if (i.status === 'done' || !otherOwner(i, user)) return true;
          summary.otherUser++;
          return false;
        });
        items.sort(function (a, b) { return String(a.createdAt).localeCompare(String(b.createdAt)); });
        var now = Date.now();
        var due = items.filter(function (i) {
          if (i.status === 'done') return false;
          if (i.status === 'error' && !force) return false;
          // An 'uploading' item left over from a closed tab is retried; the server ignores duplicates.
          return force || i.nextAttemptAt <= now;
        });
        summary.waiting = items.filter(function (i) { return i.status !== 'done'; }).length - due.length;
        return due.reduce(function (chain, item) {
          return chain.then(function () {
            if (summary.authError || summary.offline) { summary.waiting++; return; }
            // Re-read: another tab or the service worker may have finished this item meanwhile.
            return db.get('outbox', item.clientId).then(function (fresh) {
              if (!fresh || fresh.status === 'done') return;
              item = fresh;
              return sendItem(item, summary);
            });
          });
        }, Promise.resolve());
      }).then(function () {
        return db.put('kv', { at: new Date().toISOString(), summary: summary }, 'lastSync').then(function () { return summary; });
      });
    };

    function sendItem(item, summary) {
            item.status = 'uploading';
            return db.put('outbox', item).then(function () { return uploadOne(item); }).then(function (res) {
              summary.sent++;
              item.status = 'done';
              item.serverId = res.id;
              item.doneAt = new Date().toISOString();
              item.photos = {};          // free the space; the photo is in Drive now
              item.lastError = '';
              return db.put('outbox', item);
            }, function (err) {
              item.attempts++;
              item.lastError = err.message || String(err);
              if (err instanceof ApiError) {
                if (err.code === 'AUTH') { summary.authError = true; item.status = 'pending'; item.attempts--; }
                else { item.status = 'error'; summary.failed++; }
              } else {
                item.status = 'pending';
                item.nextAttemptAt = Date.now() + backoffMs(item.attempts);
                summary.offline = true;
                summary.waiting++;
              }
              return db.get('outbox', item.clientId).then(function (now) {
                if (now && now.status === 'done') return;   // never undo a finished upload
                return db.put('outbox', item);
              });
            });
    }
    var p = (root.navigator && root.navigator.locks)
      ? root.navigator.locks.request('om-sync', job)
      : job();
    running = p.then(function (r) { running = null; return r; }, function (e) { running = null; throw e; });
    return running;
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
    sync: { enqueue: enqueue, run: run, prune: prune, otherOwner: otherOwner },
    uuid: uuid
  };
})(typeof self !== 'undefined' ? self : this);
