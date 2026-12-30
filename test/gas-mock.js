/*
 * Minimal in-memory stand-in for the Google Apps Script services Code.gs uses,
 * so the backend can be run and tested locally with Node. Not shipped.
 */
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const vm = require('vm');

let sheetSeq = 0;
let ScriptDate = Date;   // the Date class inside the script, so its "instanceof Date" works
// Like Sheets: "1/2" typed into a cell that is not plain text becomes a date.
function parsed(v, format) {
  const m = format !== '@' && typeof v === 'string' && /^(\d{1,2})\/(\d{1,2})$/.exec(v);
  return m ? new ScriptDate(Date.UTC(2026, m[1] - 1, +m[2])) : v;
}
function makeSheet(name) {
  const rows = [];
  const id = ++sheetSeq;
  let gridRows = 1000, gridCols = 26;
  const sh = {
    name, rows,
    getName: () => name,
    getSheetId: () => id,
    // Number formats per cell ("r,c" → format). Like Sheets, a number written into a plain-text ('@')
    // cell is kept as text.
    formats: {},
    clear() { rows.length = 0; sh.formats = {}; return sh; },
    setColumnWidth() { return sh; },
    setColumnWidths() { return sh; },
    getLastRow: () => rows.length,
    getLastColumn: () => rows.reduce((m, r) => Math.max(m, r.length), 0),
    getMaxRows: () => Math.max(gridRows, rows.length),
    getMaxColumns: () => gridCols,
    insertRowsAfter(r, n) { gridRows = Math.max(gridRows, rows.length) + n; return sh; },
    insertColumnsAfter(c, n) { gridCols += n; return sh; },
    setFrozenRows() {},
    appendRow(vals) { const r = rows.length + 1; rows.push(vals.map((v, j) => parsed(v, sh.formats[r + ',' + (j + 1)]))); return sh; },
    deleteRow(r) { rows.splice(r - 1, 1); },
    deleteRows(r, n) { rows.splice(r - 1, n); },
    getRange(r, c, nr, nc) {
      nr = nr === undefined ? 1 : nr; nc = nc === undefined ? 1 : nc;
      if (r < 1 || c < 1 || nr < 1 || nc < 1 || r + nr - 1 > sh.getMaxRows() || c + nc - 1 > gridCols) {
        throw new Error('The coordinates of the range are outside the dimensions of the sheet.');
      }
      const rng = {
        getValues() {
          const out = [];
          for (let i = 0; i < nr; i++) {
            const row = rows[r - 1 + i] || [];
            const o = [];
            for (let j = 0; j < nc; j++) o.push(row[c - 1 + j] === undefined ? '' : row[c - 1 + j]);
            out.push(o);
          }
          return out;
        },
        setValues(vals) {
          for (let i = 0; i < nr; i++) {
            while (rows.length < r + i) rows.push([]);
            for (let j = 0; j < nc; j++) {
              const v = vals[i][j];
              rows[r - 1 + i][c - 1 + j] = typeof v === 'number' && sh.formats[(r + i) + ',' + (c + j)] === '@' ? String(v)
                : parsed(v, sh.formats[(r + i) + ',' + (c + j)]);
            }
          }
          return rng;
        },
        setFontWeight() { return rng; },
        setFontSize() { return rng; },
        setFontColor() { return rng; },
        setBackground() { return rng; },
        setWrap() { return rng; },
        setNumberFormat(f) {
          for (let i = 0; i < nr; i++) for (let j = 0; j < nc; j++) {
            sh.formats[(r + i) + ',' + (c + j)] = f;
            // A real date shown as plain text comes back as its serial number.
            const row = rows[r - 1 + i];
            if (f === '@' && row && Object.prototype.toString.call(row[c - 1 + j]) === '[object Date]') row[c - 1 + j] = Math.floor(row[c - 1 + j] / 86400000) + 25569;
          }
          return rng;
        }
      };
      return rng;
    }
  };
  return sh;
}

function makeSpreadsheet(id) {
  const sheets = [makeSheet('Sheet1')];
  const ss = {
    getId: () => id,
    getUrl: () => 'https://docs.google.com/spreadsheets/d/' + id,
    getSheetByName: (n) => sheets.find((s) => s.name === n) || null,
    insertSheet: (n) => { const s = makeSheet(n); sheets.push(s); return s; },
    getSheets: () => sheets.slice(),
    deleteSheet: (s) => sheets.splice(sheets.indexOf(s), 1),
    sheets
  };
  return ss;
}

function createContext(opts) {
  opts = opts || {};
  const props = {};
  const cache = {};
  const files = [];
  const mails = [];
  const triggers = [];
  const books = {};

  function folder(name, path) {
    const kids = {};
    return {
      getId: () => 'F-' + path,
      getFoldersByName(n) {
        let done = !kids[n];
        return { hasNext: () => !done, next: () => { done = true; return kids[n]; } };
      },
      createFolder(n) { kids[n] = folder(n, path + '/' + n); return kids[n]; },
      createFile(blob) {
        const fid = 'F' + crypto.randomBytes(8).toString('hex');
        const f = { name: blob.name, path: path + '/' + blob.name, bytes: blob.bytes.length, trashed: false, id: fid, blob,
          getBlob: () => blob,
          getUrl: () => 'https://drive.google.com/file/d/' + fid + '/view',
          getId: () => fid, getName: () => blob.name, getSize: () => blob.bytes.length, isTrashed: () => f.trashed,
          setTrashed(t) { f.trashed = t; } };
        files.push(f);
        return f;
      }
    };
  }
  const root = folder('root', 'Photos');

  const toBytes = (v) => (typeof v === 'string' ? Array.from(Buffer.from(v, 'utf8')) : v);
  const signed = (bytes) => Array.from(bytes).map((b) => (b > 127 ? b - 256 : b));

  const ctx = {
    console,
    Logger: { log: (m) => { ctx.__log.push(String(m)); } },
    __log: [],
    PropertiesService: { getScriptProperties: () => ({
      getProperty: (k) => (k in props ? props[k] : null),
      setProperty: (k, v) => { props[k] = String(v); },
      getKeys: () => Object.keys(props),
      getProperties: () => Object.assign({}, props),
      deleteProperty: (k) => { delete props[k]; }
    }) },
    CacheService: { getScriptCache: () => ({
      get: (k) => (k in cache ? cache[k] : null), put: (k, v) => { cache[k] = v; }, remove: (k) => { delete cache[k]; }
    }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, tryLock: () => true, releaseLock() {} }) },
    SpreadsheetApp: {
      create: () => { const id = Object.keys(books).length ? 'BOOK' + Object.keys(books).length : 'DB123'; books[id] = makeSpreadsheet(id); return books[id]; },
      openById: (id) => { if (!books[id]) throw new Error('No spreadsheet ' + id); return books[id]; },
      flush() {}
    },
    DriveApp: {
      createFolder: () => root,
      getFolderById: () => root,
      getFileById: (id) => { const f = files.find((x) => x.id === id); if (!f) throw new Error('No item with the given ID could be found: ' + id); return f; }
    },
    Session: { getEffectiveUser: () => ({ getEmail: () => 'owner@example.com' }) },
    MailApp: { sendEmail: (a, b, c) => { mails.push(typeof a === 'object' ? a : { to: a, subject: b, body: c }); } },
    ScriptApp: {
      getProjectTriggers: () => triggers,
      newTrigger: (fn) => {
        const t = { getHandlerFunction: () => fn };
        const b = { timeBased: () => b, everyDays: () => b, atHour: () => b, inTimezone: () => b, create: () => { triggers.push(t); return t; } };
        return b;
      }
    },
    ContentService: {
      MimeType: { JSON: 'json' },
      createTextOutput: (s) => ({ content: s, setMimeType() { return this; } })
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256', MD5: 'md5' },
      Charset: { UTF_8: 'utf8' },
      sleep() {},
      MacAlgorithm: { HMAC_SHA_256: 'sha256' },
      getUuid: () => crypto.randomUUID(),
      computeDigest: (alg, v) => signed(crypto.createHash('sha256').update(Buffer.from(toBytes(v).map((b) => b & 255))).digest()),
      computeHmacSha256Signature: (v, k) => signed(crypto.createHmac('sha256', Buffer.from(toBytes(k).map((b) => b & 255)))
        .update(Buffer.from(toBytes(v).map((b) => b & 255))).digest()),
      computeHmacSignature: (alg, v, k) => signed(crypto.createHmac('sha256', Buffer.from(toBytes(k).map((b) => b & 255)))
        .update(Buffer.from(toBytes(v).map((b) => b & 255))).digest()),
      base64Encode: (b) => Buffer.from(toBytes(b).map((x) => x & 255)).toString('base64'),
      base64EncodeWebSafe: (b) => Buffer.from(toBytes(b).map((x) => x & 255)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_'),
      base64Decode: (s) => signed(Buffer.from(s, 'base64')),
      base64DecodeWebSafe: (s) => signed(Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64')),
      newBlob: (data, mime, name) => ({
        bytes: toBytes(data), name, mime,
        getContentType: () => mime,
        getAs: (m) => { const b = ctx.Utilities.newBlob(data, m, name); b.html = typeof data === 'string' ? data : ''; return b; },
        setName(n) { this.name = n; return this; },
        getBytes: () => toBytes(data),
        getDataAsString: () => Buffer.from(toBytes(data).map((x) => x & 255)).toString('utf8')
      }),
      formatDate: (d, tz, fmt) => {
        const ist = new Date(d.getTime() + 330 * 60000);
        const p = (n) => String(n).padStart(2, '0');
        const map = { yyyy: ist.getUTCFullYear(), MM: p(ist.getUTCMonth() + 1), dd: p(ist.getUTCDate()), HH: p(ist.getUTCHours()),
          mm: p(ist.getUTCMinutes()), ss: p(ist.getUTCSeconds()), M: ist.getUTCMonth() + 1, d: ist.getUTCDate(),
          u: ((ist.getUTCDay() + 6) % 7) + 1 };
        return fmt.replace(/yyyy|MM|dd|HH|mm|ss|M|d|u/g, (t) => String(map[t]));
      }
    }
  };
  vm.createContext(ctx);
  ctx.__Date = ScriptDate = vm.runInContext('Date', ctx);
  let code = fs.readFileSync(opts.codePath, 'utf8');
  if (opts.seed) code = code.replace('var FIRST_RUN_OUTLETS = [];', 'var FIRST_RUN_OUTLETS = ' + JSON.stringify(opts.seed) + ';');
  vm.runInContext(code, ctx, { filename: 'Code.gs' });
  ctx.__cache = cache;
  ctx.__state = { props, files, mails, triggers, getSS: () => books.DB123, books };
  ctx.post = (body) => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify(body) } }).content);
  return ctx;
}

module.exports = { createContext };
