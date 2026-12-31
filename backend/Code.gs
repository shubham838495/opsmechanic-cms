/**
 * Outlet CMS — backend (Google Apps Script web app).
 *
 * The PWA (web/) talks to this script over HTTPS. This script:
 *   - owns the database spreadsheet and the photo folder, both in YOUR Drive
 *   - checks logins and roles
 *   - saves vouchers, due bills and daily cash entries
 *   - ignores a record it has already saved (same Client_ID), so a phone that
 *     retries an upload on a bad connection never creates a duplicate
 *
 * First-time setup: run setup() once from the editor. See docs/SETUP.md.
 * Nothing secret is written in this file: IDs and keys live in Script Properties.
 */

// ───────────────────────── constants ─────────────────────────

var APP_NAME = 'Outlet CMS';
var TZ = 'Asia/Kolkata';
var TOKEN_DAYS = 30;            // a phone stays logged in (and can work offline) this long
var HASH_ROUNDS = 200;          // password hashing rounds
var MAX_LOGIN_FAILS = 5;        // then the username is locked for LOCK_MINUTES
var LOCK_MINUTES = 15;
var MAX_PHOTO_BYTES = 8 * 1024 * 1024;
var MAX_LOG_ROWS = 20000;       // the daily job trims the Logs sheet above this...
var KEEP_LOG_ROWS = 15000;      // ...down to about this many rows
var JOB_BUDGET_MS = 4.5 * 60000;   // Apps Script stops a run at 6 minutes

var ROLES = ['ADMIN', 'MANAGER', 'STAFF'];
var FREQUENCIES = ['OFF', 'DAILY', 'WEEKLY', 'MONTHLY'];   // WEEKLY = Mondays, MONTHLY = 1st of month
var REPORT_HOUR = 10;                                       // reports go out around 10 AM IST

/**
 * Optional: outlets and users to create the first time setup() runs.
 * Leave empty in the shared code; fill it only in your own Apps Script copy.
 * Each entry: { code, name, area, username, password }
 * One STAFF login is made per outlet. Anything that already exists is skipped.
 */
var FIRST_RUN_OUTLETS = [];

var SCHEMA = {
  Outlets:    ['Outlet_ID', 'Outlet_Code', 'Outlet_Name', 'Area', 'Opening_Imprest', 'Active', 'Created_At', 'Opening_Banking_Due',
               'Expense_From', 'Imprest_Amount'],
  Users:      ['User_ID', 'Name', 'Username', 'Pass_Hash', 'Salt', 'Role', 'Outlet_IDs', 'Active', 'Created_At', 'Last_Login',
               'Email', 'Report_Frequency', 'Last_Report_Sent'],
  Lists:      ['Type', 'Value', 'Outlet_ID', 'Active'],
  Vouchers:   ['Voucher_ID', 'Client_ID', 'Outlet_ID', 'Outlet_Name', 'Date', 'Vendor_Name', 'Category',
               'Description', 'Amount_INR', 'Bill_Ref_No', 'Payment_Mode', 'Submitted_By',
               'Voucher_Photo_URL', 'Bill_Photo_URL', 'Created_On_Device', 'Synced_At', 'Status', 'Booklet_No', 'Cancelled'],
  Due_Bills:  ['Bill_ID', 'Client_ID', 'Outlet_ID', 'Outlet_Name', 'Date', 'Vendor_Name', 'Amount_INR',
               'Bill_No', 'Bill_Photo_URL', 'Note', 'Submitted_By', 'Created_On_Device', 'Synced_At',
               'Status', 'Paid_On', 'Paid_By', 'Pay_Mode', 'Pay_Ref', 'Cancelled'],
  Daily_Cash: ['Entry_ID', 'Client_ID', 'Outlet_ID', 'Outlet_Name', 'Date', 'Cash_Added_For_Banking',
               'Cash_Collected', 'Deposit', 'Remarks', 'Submitted_By', 'Created_On_Device', 'Synced_At',
               'Deposit_Slip_URL', 'Platform_Sales', 'Cancelled', 'Cash_Expenses'],
  Imprest_Reimbursements: ['Reimb_ID', 'Client_ID', 'Outlet_ID', 'Outlet_Name', 'Date', 'Amount_INR', 'Mode',
               'Ref_No', 'Note', 'Proof_URL', 'Submitted_By', 'Created_On_Device', 'Synced_At', 'Cancelled'],
  PDF_Log:    ['PDF_ID', 'Created_At', 'Created_By', 'Outlet_ID', 'Outlet_Name', 'From', 'To', 'Filters', 'Entries', 'Photos',
               'Part', 'File_ID', 'File_Name', 'Sig', 'Days', 'Status_Skipped', 'Content'],
  Stock_Items:  ['Item', 'Category', 'Purchase_Unit', 'Consumption_Unit', 'Barcode'],
  Stock_Counts: ['Count_Key', 'Outlet_ID', 'Outlet_Name', 'Kind', 'Date', 'Cupboard', 'Items', 'Updated_At', 'Updated_By', 'Lines'],
  Settings:   ['Key', 'Value'],
  Logs:       ['Timestamp', 'Level', 'Action', 'User', 'Message', 'Details']
};

// Columns kept as plain text so Sheets never turns "2026-12-07", "00123" or a note like "1/2" into something else.
var TEXT_COLUMNS = ['Outlet_ID', 'Outlet_Code', 'User_ID', 'Username', 'Outlet_IDs', 'Value', 'Voucher_ID',
  'Client_ID', 'Date', 'Bill_Ref_No', 'Bill_ID', 'Bill_No', 'Entry_ID', 'Reimb_ID', 'Ref_No', 'Booklet_No', 'Key', 'Created_On_Device',
  'Synced_At', 'Paid_On', 'Created_At', 'Last_Login', 'Timestamp', 'Last_Report_Sent',
  'Pay_Ref', 'Platform_Sales', 'Cancelled', 'Expense_From', 'Imprest_Amount',
  'Outlet_Name', 'Area', 'Name', 'Vendor_Name', 'Category', 'Description', 'Note', 'Remarks', 'Message', 'Details',
  'PDF_ID', 'From', 'To', 'Filters', 'File_ID', 'File_Name', 'Sig', 'Days', 'Content',
  'Item', 'Purchase_Unit', 'Consumption_Unit', 'Barcode', 'Count_Key', 'Cupboard', 'Updated_At', 'Lines'];

var DEFAULT_LISTS = {
  CATEGORY: ['Raw Material', 'Milk', 'Ice', 'Bakery Purchase', 'Water', 'Cleaning', 'Maintenance',
             'Transport', 'Staff Advance', 'Misc.'],
  PAYMENT_MODE: ['Imprest Cash', 'UPI', 'Sales cash'],
  // Sales that do not come in as cash, entered on daily cash. This is the common list; a cafe can
  // have its own list instead (Lists rows with its Outlet_ID), see platformsFor_.
  PLATFORM: ['Card', 'UPI', 'Swiggy', 'Zomato']
};

/** Entry types that can be cancelled. A cancelled row stays in the sheet but counts nowhere. */
var RECORD_SHEETS = ['Vouchers', 'Due_Bills', 'Daily_Cash', 'Imprest_Reimbursements'];

/** Ways head office can top up (reimburse) an outlet's imprest. */
var CAFE_CASH_MODE = 'From cafe cash';
var REIMBURSE_MODES = [CAFE_CASH_MODE, 'Cash', 'Bank transfer', 'UPI', 'Cheque'];

/** A voucher with one of these payment modes is paid out of the imprest (reduces the balance). */
var IMPREST_PAYMENT_MODES = ['', 'Imprest Cash'];

/**
 * How a cafe pays its small expenses (Outlets.Expense_From):
 *   IMPREST     a fixed petty-cash float, refilled by head office (the default)
 *   SALES_CASH  straight out of the day's sales cash: typed on daily cash as Cash_Expenses,
 *               which lowers the cash banking due. Bills there default to the "Sales cash" mode.
 */
var EXPENSE_FROM = ['IMPREST', 'SALES_CASH'];
function expenseFrom_(o) { return String(o.Expense_From || '') === 'SALES_CASH' ? 'SALES_CASH' : 'IMPREST'; }

// ───────────────────────── errors ─────────────────────────

/** An error the phone should show to the user and NOT retry (bad input, no permission). */
function UserError(code, message) {
  this.code = code;
  this.message = message;
}

function fail_(code, message) { throw new UserError(code, message); }

// ───────────────────────── HTTP entry points ─────────────────────────

function doGet() {
  return json_({ ok: true, data: { app: APP_NAME, status: 'running', configured: isConfigured_() } });
}

function doPost(e) {
  var action = '(unknown)';
  var who = '';
  resetMemo_(true);
  try {
    if (!isConfigured_()) fail_('NOT_CONFIGURED', 'Server is not set up yet. Run setup() in the Apps Script editor.');
    var body;
    try {
      body = JSON.parse((e && e.postData && e.postData.contents) || '{}') || {};
    } catch (parseErr) {
      fail_('BAD_REQUEST', 'Request was not valid JSON.');
    }
    action = String(body.action || '').slice(0, 60);
    var handler = Object.prototype.hasOwnProperty.call(ACTIONS, action) ? ACTIONS[action] : null;
    if (!handler) fail_('BAD_REQUEST', 'Unknown action: ' + action);
    ensureSchema_();

    var user = null;
    if (handler.auth !== false) {
      user = authenticate_(body.token);
      who = user.Username;
      if (handler.roles && handler.roles.indexOf(user.Role) === -1) {
        fail_('FORBIDDEN', 'Your role (' + user.Role + ') cannot do this.');
      }
    } else {
      who = clean_(body.data && body.data.username).slice(0, 60);     // so a failed login is logged with its username
    }
    var data = handler.fn(body.data || {}, user);
    return json_({ ok: true, data: data });
  } catch (err) {
    if (err instanceof UserError) {
      // LOCKED is not logged: the wrong passwords before it were, and anyone can repeat it.
      if (err.code !== 'AUTH' && err.code !== 'LOCKED') log_('WARN', action, who, err.message, '');
      return json_({ ok: false, code: err.code, error: err.message });
    }
    // Unexpected: log, alert the owner, tell the phone to retry later.
    var detail = (err && err.stack) ? String(err.stack) : String(err);
    log_('ERROR', action, who, String(err && err.message || err), detail);
    notifyOwner_(action, String(err && err.message || err), detail);
    return json_({ ok: false, code: 'SERVER', error: 'Server error: ' + String(err && err.message || err) });
  } finally {
    resetMemo_(false);
  }
}

var ACTIONS = {
  login:            { auth: false, fn: login_ },
  bootstrap:        { fn: bootstrap_ },
  changePassword:   { fn: changePassword_ },
  submitVoucher:    { fn: submitVoucher_ },
  submitDueBill:    { fn: submitDueBill_ },
  submitDailyCash:  { fn: submitDailyCash_ },
  submitReimbursement: { fn: submitReimbursement_ },
  attachPhoto:      { fn: attachPhoto_ },
  getRecord:        { fn: getRecord_, roles: ['ADMIN', 'MANAGER'] },
  editRecord:       { fn: editRecord_, roles: ['ADMIN', 'MANAGER'] },
  cancelRecord:     { fn: cancelRecord_, roles: ['ADMIN', 'MANAGER'] },
  accounts:         { fn: accounts_ },
  photosPdf:        { fn: photosPdf_ },
  pdfDays:          { fn: pdfDays_ },
  openPdf:          { fn: openPdf_ },
  imprest:          { fn: imprest_ },
  buildImprestSheet: { fn: buildImprestSheet_, roles: ['ADMIN', 'MANAGER'] },
  history:          { fn: history_ },
  dashboard:        { fn: dashboard_ },
  clientError:      { fn: clientError_ },
  stock:            { fn: stock_ },
  saveStock:        { fn: saveStock_ },
  stockItems:       { fn: stockItems_ },
  saveStockItems:   { fn: saveStockItems_, roles: ['ADMIN'] },
  saveStockBottles: { fn: saveStockBottles_, roles: ['ADMIN', 'MANAGER'] },
  markDuePaid:      { fn: markDuePaid_, roles: ['ADMIN', 'MANAGER'] },
  addListValue:     { fn: addListValue_, roles: ['ADMIN', 'MANAGER'] },
  saveList:         { fn: saveList_, roles: ['ADMIN'] },
  saveOutlet:       { fn: saveOutlet_, roles: ['ADMIN'] },
  listUsers:        { fn: listUsers_, roles: ['ADMIN'] },
  saveUser:         { fn: saveUser_, roles: ['ADMIN'] },
  saveSettings:     { fn: saveSettings_, roles: ['ADMIN'] },
  deleteUser:       { fn: deleteUser_, roles: ['ADMIN'] },
  deleteOutlet:     { fn: deleteOutlet_, roles: ['ADMIN'] },
  saveMyReports:    { fn: saveMyReports_ },
  sendTestReport:   { fn: sendTestReport_ }
};

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ───────────────────────── setup ─────────────────────────

/**
 * Run once from the Apps Script editor (select "setup", press Run).
 * Creates the database spreadsheet, the photo folder and the first admin user
 * in the Google account that runs it. Safe to run again: it never deletes data,
 * it only adds whatever is missing.
 */
function setup() {
  var props = PropertiesService.getScriptProperties();
  var db;
  if (props.getProperty('DB_ID')) {
    db = SpreadsheetApp.openById(props.getProperty('DB_ID'));
  } else {
    db = SpreadsheetApp.create(APP_NAME + ' — Data');
    props.setProperty('DB_ID', db.getId());
  }
  Object.keys(SCHEMA).forEach(function (name) { ensureSheet_(db, name); });
  props.setProperty('SCHEMA_SIG', schemaSig_());
  var blank = db.getSheetByName('Sheet1');
  if (blank && db.getSheets().length > 1) db.deleteSheet(blank);

  if (!props.getProperty('PHOTO_FOLDER_ID')) {
    var folder = DriveApp.createFolder(APP_NAME + ' — Photos');
    props.setProperty('PHOTO_FOLDER_ID', folder.getId());
  }
  if (!props.getProperty('TOKEN_SECRET')) props.setProperty('TOKEN_SECRET', randomString_(48));
  if (!props.getProperty('PEPPER')) props.setProperty('PEPPER', randomString_(32));

  // Each list gets its starting values once (a list added in a newer version gets them on the next setup run).
  var lists = readAll_('Lists');
  Object.keys(DEFAULT_LISTS).forEach(function (type) {
    if (lists.some(function (l) { return l.Type === type; })) return;
    DEFAULT_LISTS[type].forEach(function (v) { appendObj_('Lists', { Type: type, Value: v, Outlet_ID: '', Active: 'TRUE' }); });
  });
  if (readAll_('Settings').length === 0) {
    appendObj_('Settings', { Key: 'Notification_Email', Value: Session.getEffectiveUser().getEmail() });
    appendObj_('Settings', { Key: 'Company_Name', Value: '' });
  }

  var seeded = seedOutlets_(FIRST_RUN_OUTLETS);
  installReportTrigger_();

  var admins = readAll_('Users').filter(function (u) { return u.Role === 'ADMIN'; });
  var msg = 'Setup complete.\nDatabase: ' + db.getUrl() +
            '\nPhotos folder: https://drive.google.com/drive/folders/' + props.getProperty('PHOTO_FOLDER_ID');
  if (admins.length === 0) {
    var tempPass = randomString_(10);
    createUser_({ Name: 'Owner', Username: 'admin', Role: 'ADMIN', Outlet_IDs: 'ALL', password: tempPass });
    msg += '\n\nFirst login →  username: admin   password: ' + tempPass +
           '\nChange this password from the app (More → Change password) after you log in.';
  } else {
    msg += '\nAdmin user already exists — no new password created.';
  }
  if (seeded.length) msg += '\n\nCreated: ' + seeded.join(', ');
  log_('INFO', 'setup', '', 'Setup run', seeded.join(', '));
  Logger.log(msg);
  return msg;
}

function seedOutlets_(list) {
  var created = [];
  (list || []).forEach(function (s) {
    var code = String(s.code).toUpperCase();
    var outlet = readAll_('Outlets').filter(function (o) { return String(o.Outlet_Code) === code; })[0];
    var outletId = outlet ? String(outlet.Outlet_ID) : 'OUT-' + randomString_(6).toUpperCase();
    if (!outlet) {
      appendObj_('Outlets', { Outlet_ID: outletId, Outlet_Code: code, Outlet_Name: s.name, Area: s.area || '',
                              Opening_Imprest: 0, Active: 'TRUE', Created_At: nowStamp_() });
      created.push('outlet ' + s.name);
    }
    if (s.username) {
      var uname = String(s.username).toLowerCase();
      var exists = readAll_('Users').filter(function (u) { return String(u.Username).toLowerCase() === uname; })[0];
      if (!exists) {
        createUser_({ Name: s.name, Username: uname, Role: 'STAFF', Outlet_IDs: outletId, password: String(s.password) });
        created.push('user ' + uname);
      }
    }
  });
  return created;
}

/** Forgot the admin password? Run this from the editor; it prints a new one. */
function resetAdminPassword() {
  var users = readAll_('Users');
  var admin = users.filter(function (u) { return u.Username === 'admin'; })[0];
  if (!admin) throw new Error('No user named "admin". Run setup() first.');
  var tempPass = randomString_(10);
  var salt = randomString_(16);
  updateRow_('Users', admin._row, { Pass_Hash: hashPassword_(tempPass, salt), Salt: salt, Active: 'TRUE' });
  CacheService.getScriptCache().remove('fails_admin');
  Logger.log('New password for "admin": ' + tempPass);
}

function isConfigured_() {
  return !!(prop_('DB_ID') && prop_('PHOTO_FOLDER_ID') && prop_('TOKEN_SECRET'));
}

/** Changes whenever SCHEMA or TEXT_COLUMNS changes. */
function schemaSig_() {
  return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, JSON.stringify([SCHEMA, TEXT_COLUMNS])));
}

/**
 * Adds the sheets and columns a newer version of this script expects, the first time that version runs.
 * Costs one property read when there is nothing to do. If it fails, the request carries on as before,
 * the owner is told, and it is tried again 5 minutes later.
 */
function ensureSchema_() {
  try {
    var props = PropertiesService.getScriptProperties();
    var sig = schemaSig_();
    if (props.getProperty('SCHEMA_SIG') === sig) return;
    var cache = CacheService.getScriptCache();
    if (cache.get('schema_failed')) return;
    var lock = LockService.getScriptLock();
    if (!lock.tryLock(20000)) return;                              // busy: the next request does it
    try {
      if (props.getProperty('SCHEMA_SIG') === sig) return;         // another request just did it
      Object.keys(SCHEMA).forEach(function (name) { ensureSheet_(db_(), name); });
      SpreadsheetApp.flush();
      props.setProperty('SCHEMA_SIG', sig);
      log_('INFO', 'schema', '', 'Sheets brought up to date with this version', '');
    } catch (e) {
      cache.put('schema_failed', '1', 300);
      throw e;
    } finally {
      dropMemo_();
      lock.releaseLock();
    }
  } catch (err) {
    log_('ERROR', 'schema', '', 'Could not update the sheets: ' + (err && err.message || err), String(err && err.stack || err));
    notifyOwner_('schema', 'Could not update the sheets: ' + (err && err.message || err), String(err && err.stack || err));
  }
}

function ensureSheet_(db, name) {
  var headers = SCHEMA[name];
  var sh = db.getSheetByName(name) || db.insertSheet(name);
  var lastCol = sh.getLastColumn();
  var existing = lastCol > 0 ? sh.getRange(1, 1, 1, lastCol).getValues()[0].map(String) : [];
  var missing = [];
  if (existing.filter(String).length === 0) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  } else {
    // Add any column a newer version of this script expects, at the end. Never reorder or delete.
    missing = headers.filter(function (h) { return existing.indexOf(h) === -1; });
    if (missing.length) {
      growSheet_(sh, 1, existing.length + missing.length);
      sh.getRange(1, existing.length + 1, 1, missing.length).setValues([missing]).setFontWeight('bold');
    }
  }
  var all = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
  // For a column that was already there, only the empty rows below the data: turning a cell that holds a real date into text would show (and
  // return) its serial number, e.g. 46363, and that entry would drop out of every total.
  var empty = Math.max(sh.getLastRow(), 1) + 1, max = sh.getMaxRows();
  all.forEach(function (h, i) {
    if (TEXT_COLUMNS.indexOf(h) === -1) return;
    var from = missing.indexOf(h) !== -1 ? 2 : empty;
    if (from <= max) sh.getRange(from, i + 1, max - from + 1, 1).setNumberFormat('@');
  });
  return sh;
}

/** A new tab has 26 columns and 1000 rows; writing outside them is an error. */
function growSheet_(sh, rows, cols) {
  if (sh.getMaxColumns() < cols) sh.insertColumnsAfter(sh.getMaxColumns(), cols - sh.getMaxColumns());
  if (sh.getMaxRows() < rows) sh.insertRowsAfter(sh.getMaxRows(), rows - sh.getMaxRows());
}

// ───────────────────────── tiny table layer ─────────────────────────

var DB_CACHE_ = null;
function db_() {
  if (!DB_CACHE_) DB_CACHE_ = SpreadsheetApp.openById(prop_('DB_ID'));
  return DB_CACHE_;
}

/**
 * What this request has already read, so a sheet used five times is fetched once.
 * On only while doPost or the daily job runs (null otherwise). A sheet is forgotten when this run
 * writes to it, and everything is forgotten when the script lock is taken (lock_), so checks made
 * inside the lock always see other phones' rows.
 */
var MEMO_ = null;
function resetMemo_(on) { MEMO_ = on ? { rows: {}, heads: {}, props: {} } : null; }
function dropMemo_() { if (MEMO_) { MEMO_.rows = {}; MEMO_.heads = {}; } }
function forget_(name) { if (MEMO_) delete MEMO_.rows[name]; }

/** A Script Property that never changes after setup (IDs and keys). */
function prop_(key) {
  if (MEMO_ && MEMO_.props[key]) return MEMO_.props[key];
  var v = PropertiesService.getScriptProperties().getProperty(key);
  if (MEMO_) MEMO_.props[key] = v;
  return v;
}

/**
 * Takes the script lock and drops everything read before it. Always release with unlock_, which
 * first writes out pending changes, so the next one in line sees them.
 */
function lock_() {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    SpreadsheetApp.flush();
  } catch (e) {
    lock.releaseLock();
    throw e;
  }
  dropMemo_();
  return lock;
}

function unlock_(lock) {
  try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
}

function sheet_(name) {
  var sh = db_().getSheetByName(name);
  if (!sh) throw new Error('Sheet "' + name + '" is missing. Run setup() again.');
  return sh;
}

function headers_(sh) {
  return sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
}

/** headers_ of a database sheet, read once per request. */
function headersOf_(name, sh) {
  if (MEMO_ && MEMO_.heads[name]) return MEMO_.heads[name];
  var h = headers_(sh || sheet_(name));
  if (MEMO_) MEMO_.heads[name] = h;
  return h;
}

function rowObj_(h, values, row) {
  var o = { _row: row };
  for (var j = 0; j < h.length; j++) o[h[j]] = values[j] instanceof Date ? fmtDate_(values[j]) : unquote_(values[j]);
  return o;
}

function copyRow_(r) {
  var o = {};
  for (var k in r) o[k] = r[k];
  return o;
}

/** Sheet rows from this row number to the end, as objects. */
function readFrom_(name, firstRow) {
  var sh = sheet_(name);
  var last = sh.getLastRow();
  if (last < firstRow) return [];
  var h = headersOf_(name, sh);
  return sh.getRange(firstRow, 1, last - firstRow + 1, h.length).getValues()
    .map(function (v, i) { return rowObj_(h, v, firstRow + i); });
}

/** All rows as objects. Each object gets _row = its sheet row number. The caller may change them freely. */
function readAll_(name) {
  if (!MEMO_) return readFrom_(name, 2);
  if (!MEMO_.rows[name]) MEMO_.rows[name] = readFrom_(name, 2);
  return MEMO_.rows[name].map(copyRow_);
}

/** Only the newest n rows (all of them if this request already read the sheet: no extra call). */
function readLast_(name, n) {
  if (MEMO_ && MEMO_.rows[name]) return readAll_(name).slice(-n);
  return readFrom_(name, Math.max(2, sheet_(name).getLastRow() - n + 1));
}

/** Rows of an entry sheet that are not cancelled. Use this for every total, balance and list. */
function liveAll_(name) {
  return readAll_(name).filter(function (r) { return !String(r.Cancelled || ''); });
}

/**
 * Sheets runs text that starts with = + - or @ as a formula ("-2 kg paneer" shows #ERROR!, and a typed
 * formula would run in the owner's sheet). A leading apostrophe keeps it as plain text; unquote_ takes
 * it off again on read, in case the sheet hands it back.
 */
function cellText_(v) { return typeof v === 'string' && /^[=+\-@]/.test(v) ? "'" + v : v; }
function unquote_(v) { return typeof v === 'string' && /^'[=+\-@]/.test(v) ? v.slice(1) : v; }

function appendObj_(name, obj) {
  var sh = sheet_(name);
  var h = headersOf_(name, sh);
  forget_(name);
  sh.appendRow(h.map(function (k) { return obj[k] === undefined || obj[k] === null ? '' : cellText_(obj[k]); }));
}

/**
 * Writes only the cells named in patch. The rest of the row is never rewritten, so two people
 * changing different things about the same row at once cannot undo each other.
 */
function updateRow_(name, row, patch) {
  var sh = sheet_(name);
  var h = headersOf_(name, sh);
  forget_(name);
  for (var i = 0; i < h.length; i++) {
    if (patch[h[i]] === undefined) continue;
    var from = i, vals = [];
    while (i < h.length && patch[h[i]] !== undefined) vals.push(cellText_(patch[h[i++]]));
    sh.getRange(row, from + 1, 1, vals.length).setValues([vals]);
  }
}

function deleteRow_(name, row) {
  forget_(name);
  sheet_(name).deleteRow(row);
}

/** Returns the existing record for this Client_ID, or null. */
function findByClientId_(name, clientId) {
  return findRow_(name, 'Client_ID', clientId);
}

/** Always reads the sheet, never this request's memory. Reads one column, then the one row. Newest match wins. */
function findRow_(name, colName, value) {
  var sh = sheet_(name);
  var last = sh.getLastRow();
  if (last < 2) return null;
  var h = headersOf_(name, sh);
  var ids = sh.getRange(2, h.indexOf(colName) + 1, last - 1, 1).getValues();
  for (var i = ids.length - 1; i >= 0; i--) {
    if (String(ids[i][0]) === value) return rowObj_(h, sh.getRange(i + 2, 1, 1, h.length).getValues()[0], i + 2);
  }
  return null;
}

// ───────────────────────── auth ─────────────────────────

function login_(d) {
  var typed = clean_(d.username).slice(0, 60).toLowerCase();
  var password = String(d.password || '');
  if (!typed || !password) fail_('VALIDATION', 'Enter username and password.');

  // Exactly as typed first; then "Scheme 140" also finds scheme140 (phones add spaces and capitals).
  var users = readAll_('Users');
  function byName(name) { return users.filter(function (u) { return String(u.Username).toLowerCase() === name; })[0]; }
  var squeezed = typed.replace(/\s+/g, '');
  var user = byName(typed) || (squeezed ? byName(squeezed) : null);

  // Count against the login itself, so adding spaces does not give extra guesses.
  var cache = CacheService.getScriptCache();
  var failKey = failKey_(user ? user.Username : squeezed);
  var fails = Number(cache.get(failKey) || 0);
  if (fails >= MAX_LOGIN_FAILS) fail_('LOCKED', 'Too many wrong attempts. Try again in ' + LOCK_MINUTES + ' minutes.');

  if (!user || hashPassword_(password, String(user.Salt)) !== String(user.Pass_Hash)) {
    cache.put(failKey, String(fails + 1), LOCK_MINUTES * 60);
    fail_('VALIDATION', 'Wrong username or password.' +
      (fails + 1 >= MAX_LOGIN_FAILS ? ' Too many wrong attempts: wait ' + LOCK_MINUTES + ' minutes, or ask your admin for a new password.' : ''));
  }
  if (!isTrue_(user.Active)) fail_('VALIDATION', 'This user is disabled. Ask your admin.');
  cache.remove(failKey);
  updateRow_('Users', user._row, { Last_Login: nowStamp_() });
  log_('INFO', 'login', user.Username, 'Logged in', '');
  return { token: makeToken_(user.User_ID, user.Salt), bootstrap: bootstrap_({}, user) };
}

function failKey_(username) { return 'fails_' + String(username).toLowerCase(); }

function authenticate_(token) {
  if (!token) fail_('AUTH', 'Please log in.');
  var parts = String(token).split('.');
  if (parts.length !== 2) fail_('AUTH', 'Session invalid. Please log in again.');
  var payload;
  try {
    payload = Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString();
  } catch (e) {
    fail_('AUTH', 'Session invalid. Please log in again.');
  }
  if (sign_(payload) !== parts[1]) fail_('AUTH', 'Session invalid. Please log in again.');
  var bits = payload.split('|');
  if (Number(bits[1]) < Date.now()) fail_('AUTH', 'Session expired. Please log in again.');
  var user = readAll_('Users').filter(function (u) { return String(u.User_ID) === bits[0]; })[0];
  if (!user || !isTrue_(user.Active)) fail_('AUTH', 'User disabled. Please contact your admin.');
  // A password change invalidates sessions issued before it.
  if (bits[2] && bits[2] !== String(user.Salt).slice(0, 6)) fail_('AUTH', 'Password changed. Please log in again.');
  return user;
}

function makeToken_(userId, salt) {
  var payload = userId + '|' + (Date.now() + TOKEN_DAYS * 86400000) + '|' + String(salt).slice(0, 6);
  return Utilities.base64EncodeWebSafe(payload) + '.' + sign_(payload);
}

function sign_(payload) {
  var secret = prop_('TOKEN_SECRET');
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(payload, secret));
}

function hashPassword_(password, salt) {
  var pepper = prop_('PEPPER');
  var digest = Utilities.computeHmacSha256Signature(salt + ':' + password, pepper);
  for (var i = 1; i < HASH_ROUNDS; i++) {
    digest = Utilities.computeHmacSignature(Utilities.MacAlgorithm.HMAC_SHA_256, digest,
      Utilities.newBlob(pepper).getBytes());
  }
  return Utilities.base64Encode(digest);
}

function changePassword_(d, user) {
  if (hashPassword_(String(d.oldPassword || ''), String(user.Salt)) !== String(user.Pass_Hash)) {
    fail_('VALIDATION', 'Current password is wrong.');
  }
  checkPasswordRules_(d.newPassword);
  var salt = randomString_(16);
  updateUser_(user.User_ID, { Pass_Hash: hashPassword_(String(d.newPassword), salt), Salt: salt });
  log_('INFO', 'changePassword', user.Username, 'Password changed', '');
  return { token: makeToken_(user.User_ID, salt) };
}

/** Changes one user, found again inside the lock: rows move up when another user is deleted. */
function updateUser_(userId, patch) {
  var lock = lock_();
  try {
    var user = findRow_('Users', 'User_ID', String(userId));
    if (!user) fail_('AUTH', 'User disabled. Please contact your admin.');
    updateRow_('Users', user._row, patch);
  } finally {
    unlock_(lock);
  }
}

function checkPasswordRules_(p) {
  if (!p || String(p).length < 4) fail_('VALIDATION', 'Password must be at least 4 characters.');
}

// ───────────────────────── bootstrap / access ─────────────────────────

/** Everything the phone needs to work offline: who I am, my outlets, dropdown lists. */
function bootstrap_(d, user) {
  var outlets = readAll_('Outlets').filter(function (o) { return isTrue_(o.Active) || user.Role === 'ADMIN'; })
    .filter(function (o) { return canAccessOutlet_(user, o.Outlet_ID); })
    .map(function (o) {
      return { id: String(o.Outlet_ID), code: String(o.Outlet_Code), name: String(o.Outlet_Name),
               area: String(o.Area), openingImprest: imprestAmountFor_(o, fmtDate_(new Date()).slice(0, 7)),
               openingBalance: Number(o.Opening_Imprest) || 0,
               openingBankingDue: Number(o.Opening_Banking_Due) || 0, active: isTrue_(o.Active),
               expenseFrom: expenseFrom_(o) };
    });
  var settings = user.Role === 'ADMIN' ? settings_() : {};
  return {
    user: userInfo_(user),
    outlets: outlets,
    lists: lists_(user),
    settings: settings,
    reimburseModes: REIMBURSE_MODES,
    hints: voucherHints_(outlets),
    serverTime: nowStamp_()
  };
}

function userInfo_(user) {
  return { id: String(user.User_ID), name: String(user.Name), username: String(user.Username), role: String(user.Role),
           email: String(user.Email || ''), reportFrequency: String(user.Report_Frequency || 'OFF') };
}

function settings_() {
  var settings = {};
  readAll_('Settings').forEach(function (s) { settings[s.Key] = String(s.Value); });
  return settings;
}

/** The drop-down lists this user sees. */
function lists_(user) {
  var lists = { VENDOR: [], CATEGORY: [], PAYMENT_MODE: [], PLATFORM: [] };
  readAll_('Lists').forEach(function (l) {
    if (!lists[l.Type]) return;
    if (!isTrue_(l.Active) && user.Role !== 'ADMIN') return;
    if (l.Outlet_ID && !canAccessOutlet_(user, l.Outlet_ID)) return;
    lists[l.Type].push({ value: String(l.Value), outletId: String(l.Outlet_ID || ''), active: isTrue_(l.Active) });
  });
  return lists;
}

/**
 * For fast filling, per outlet: the last booklet voucher no. used, and for each vendor the
 * category / paid-by / description used last time. Built from the latest 1500 rows.
 */
function voucherHints_(outlets) {
  var ids = {};
  outlets.forEach(function (o) { ids[o.id] = true; });
  var out = {};
  readLast_('Vouchers', 1500).forEach(function (v) {
    var id = String(v.Outlet_ID);
    if (!ids[id] || String(v.Cancelled || '')) return;
    var h = out[id] = out[id] || { lastBooklet: '', vendors: {} };
    if (String(v.Booklet_No || '')) h.lastBooklet = String(v.Booklet_No);
    if (v.Vendor_Name) h.vendors[String(v.Vendor_Name)] = { category: String(v.Category || ''), paymentMode: String(v.Payment_Mode || ''),
      description: String(v.Description || '') };
  });
  return out;
}

function canAccessOutlet_(user, outletId) {
  if (user.Role === 'ADMIN') return true;
  var ids = String(user.Outlet_IDs || '').split(',').map(function (s) { return s.trim(); });
  return ids.indexOf('ALL') !== -1 || ids.indexOf(String(outletId)) !== -1;
}

function requireOutlet_(user, outletId) {
  var outlet = readAll_('Outlets').filter(function (o) { return String(o.Outlet_ID) === String(outletId); })[0];
  if (!outlet) fail_('VALIDATION', 'Outlet not found. Refresh the app and pick an outlet.');
  if (!canAccessOutlet_(user, outletId)) fail_('FORBIDDEN', 'You do not have access to outlet ' + outlet.Outlet_Name + '.');
  if (!isTrue_(outlet.Active)) fail_('VALIDATION', 'Outlet ' + outlet.Outlet_Name + ' is closed in the system.');
  return outlet;
}

// ───────────────────────── submissions ─────────────────────────

function submitVoucher_(d, user) {
  return saveRecord_('Vouchers', 'VCH', d, user, function (outlet) {
    var amount = requireAmount_(d.amount);
    if (!clean_(d.vendor)) fail_('VALIDATION', 'Vendor is required.');
    if (!d.photos || !d.photos.voucher) fail_('VALIDATION', 'Voucher photo or PDF is required.');
    // Optional number printed on the outlet's own voucher booklet. Must not repeat within the outlet.
    var fields = {
      Booklet_No: clean_(d.bookletNo).slice(0, 30),
      Date: requireDate_(d.date), Vendor_Name: clean_(d.vendor), Category: clean_(d.category),
      Description: clean_(d.description), Amount_INR: amount, Bill_Ref_No: clean_(d.billRef),
      Payment_Mode: usualMode_(clean_(d.paymentMode) || 'Imprest Cash'), Status: 'SUBMITTED'
    };
    requireBookletFree_(outlet.Outlet_ID, fields.Booklet_No, '', fields);
    return fields;
  }, { voucher: 'Voucher_Photo_URL', bill: 'Bill_Photo_URL' }, function (outlet, fields) {
    requireBookletFree_(outlet.Outlet_ID, fields.Booklet_No, '', fields);
  });
}

/** "imprest cash" → "Imprest Cash": only the exact spelling moves the imprest. An unknown mode is kept as sent. */
function usualMode_(mode) {
  return voucherPayModes_().filter(function (m) { return m.toLowerCase() === mode.toLowerCase(); })[0] || mode;
}

/**
 * Booklet numbers must not repeat within an outlet (any live voucher other than exceptId).
 * fields = the new voucher being saved, to tell "same voucher sent again" from "wrong number".
 */
function requireBookletFree_(outletId, booklet, exceptId, fields) {
  if (!booklet) return;
  var used = liveAll_('Vouchers').filter(function (v) {
    return String(v.Outlet_ID) === String(outletId) && String(v.Voucher_ID) !== String(exceptId) &&
      String(v.Booklet_No || '').toLowerCase() === String(booklet).toLowerCase();
  })[0];
  if (!used) return;
  var same = fields && String(used.Date) === fields.Date && round2_(Number(used.Amount_INR) || 0) === fields.Amount_INR &&
    String(used.Vendor_Name).trim().toLowerCase() === fields.Vendor_Name.toLowerCase();
  fail_('VALIDATION', 'Booklet voucher no. ' + booklet + ' is already used on ' + used.Voucher_ID + ' (' + used.Date + ', ' +
    used.Vendor_Name + ', ₹' + used.Amount_INR + '). ' + (same
      ? 'This voucher looks already saved: same date, vendor and amount. Check it in History; if it is there, do not send it again.'
      : 'Check the number printed on the paper voucher and enter it again with the right number, or leave the booklet number empty.'));
}

/** One daily cash entry per outlet per day (any live entry other than exceptId). */
function requireDayFree_(outletId, date, exceptId) {
  var dup = liveAll_('Daily_Cash').filter(function (r) {
    return String(r.Outlet_ID) === String(outletId) && String(r.Date) === date && String(r.Entry_ID) !== String(exceptId);
  })[0];
  if (dup) fail_('VALIDATION', 'Daily cash for ' + date + ' is already saved for this outlet (' + dup.Entry_ID + ').');
}

function submitDueBill_(d, user) {
  return saveRecord_('Due_Bills', 'DUE', d, user, function () {
    if (!clean_(d.vendor)) fail_('VALIDATION', 'Vendor is required.');
    return {
      Date: requireDate_(d.date), Vendor_Name: clean_(d.vendor), Amount_INR: requireAmount_(d.amount),
      Bill_No: clean_(d.billNo), Note: clean_(d.note), Status: 'DUE'
    };
  }, { bill: 'Bill_Photo_URL' });
}

function submitDailyCash_(d, user) {
  return saveRecord_('Daily_Cash', 'DC', d, user, function (outlet) {
    var date = requireDate_(d.date);
    requireDayFree_(outlet.Outlet_ID, date, '');
    var added = requireNumber_(d.cashAdded, 'Cash added for banking');
    return {
      // "Cash collected" is no longer asked: it is the same as the cash added for banking.
      Date: date, Cash_Added_For_Banking: added,
      Cash_Collected: d.cashCollected === undefined || d.cashCollected === '' ? added : requireNumber_(d.cashCollected, 'Cash collected'),
      Deposit: requireNumber_(d.deposit, 'Deposit'), Remarks: clean_(d.remarks),
      Platform_Sales: platformSales_(d.platforms),
      Cash_Expenses: requireNumber_(d.cashExpenses, 'Expenses paid from sales cash')
    };
  }, { slip: 'Deposit_Slip_URL' }, function (outlet, fields) {
    requireDayFree_(outlet.Outlet_ID, fields.Date, '');
  });
}

/**
 * Sales per platform for one day, e.g. {"Card": 1200, "Swiggy": 3400}, kept as JSON text in one cell
 * because admins can add platforms. Zero and empty amounts are left out.
 */
function platformSales_(v) {
  if (v === undefined || v === null || v === '') return '';
  var obj = v;
  if (typeof v === 'string') {
    try { obj = JSON.parse(v); } catch (e) { fail_('VALIDATION', 'Platform sales could not be read.'); }
  }
  if (typeof obj !== 'object' || Array.isArray(obj)) fail_('VALIDATION', 'Platform sales could not be read.');
  var out = {};
  Object.keys(obj).sort().forEach(function (k) {
    var name = clean_(k).slice(0, 40);
    if (!name || obj[k] === '' || obj[k] === null || obj[k] === undefined) return;
    var n = requireNumber_(obj[k], name + ' sales');
    if (n < 0) fail_('VALIDATION', name + ' sales cannot be negative.');
    if (n) out[name] = round2_(n);
  });
  return Object.keys(out).length ? JSON.stringify(out) : '';
}

function parsePlatforms_(s) {
  if (!s) return {};
  try { var o = JSON.parse(String(s)); return o && typeof o === 'object' ? o : {}; } catch (e) { return {}; }
}

function submitReimbursement_(d, user) {
  return saveRecord_('Imprest_Reimbursements', 'RMB', d, user, function () {
    var mode = clean_(d.mode) || 'Cash';
    if (REIMBURSE_MODES.indexOf(mode) === -1) fail_('VALIDATION', 'Pick how the imprest was received.');
    return {
      Date: requireDate_(d.date), Amount_INR: requireAmount_(d.amount), Mode: mode,
      Ref_No: clean_(d.refNo), Note: clean_(d.note)
    };
  }, { proof: 'Proof_URL' });
}

/**
 * Shared save path for every record type.
 *   1. Same Client_ID already saved → return it (retry after a dropped connection).
 *   2. Validate, save photos to Drive (slow; done outside the lock).
 *   3. Under the lock: check Client_ID again, run checkInLock (rules like "one daily cash per day" that two
 *      phones saving at once could both pass in step 2), make the ID, append the row.
 */
function saveRecord_(sheetName, prefix, d, user, buildFields, photoColumns, checkInLock) {
  var clientId = String(d.clientId || '');
  if (!/^[A-Za-z0-9-]{8,64}$/.test(clientId)) fail_('VALIDATION', 'Missing record ID from the app. Update the app.');
  var idCol = SCHEMA[sheetName][0];

  var existing = findByClientId_(sheetName, clientId);
  if (existing) return { id: existing[idCol], duplicate: true, record: publicRecord_(existing) };

  var outlet = requireOutlet_(user, d.outletId);
  var fields = buildFields(outlet);

  var photos = d.photos || {};
  var savedFiles = [];
  var urls = {};
  try {
    Object.keys(photoColumns).forEach(function (kind) {
      if (!photos[kind]) return;
      var file = savePhoto_(photos[kind], outlet, fields.Date, prefix + '_' + kind + '_' + clientId.slice(0, 8));
      savedFiles.push(file);
      urls[photoColumns[kind]] = file.getUrl();
    });
  } catch (photoErr) {
    trashFiles_(savedFiles);
    throw photoErr;
  }

  var lock;
  try {
    lock = lock_();
  } catch (lockErr) {
    trashFiles_(savedFiles);         // nothing saved; the phone sends it all again
    throw lockErr;
  }
  var id, row = {};
  try {
    // The same entry can arrive twice a moment apart (phone retry, background upload).
    // lock_ drops this run's earlier sheet reads so the row another run just added is seen,
    // and the cache marker catches it even if the sheet read is still behind.
    var cache = CacheService.getScriptCache();
    var marker = 'cid_' + sheetName + '_' + clientId;
    var again = findByClientId_(sheetName, clientId);
    if (!again && cache.get(marker)) {
      trashFiles_(savedFiles);
      return { id: cache.get(marker), duplicate: true };
    }
    if (again) {
      trashFiles_(savedFiles);
      return { id: again[idCol], duplicate: true, record: publicRecord_(again) };
    }
    try {
      if (checkInLock) checkInLock(outlet, fields);
      id = nextId_(prefix, outlet.Outlet_Code, fields.Date);
      Object.keys(fields).forEach(function (k) { row[k] = fields[k]; });
      Object.keys(urls).forEach(function (k) { row[k] = urls[k]; });
      row[idCol] = id;
      row.Client_ID = clientId;
      row.Outlet_ID = String(outlet.Outlet_ID);
      row.Outlet_Name = String(outlet.Outlet_Name);
      row.Submitted_By = String(user.Name) + ' (' + user.Username + ')';
      row.Created_On_Device = clean_(d.createdAt);
      row.Synced_At = nowStamp_();
      appendObj_(sheetName, row);
      SpreadsheetApp.flush();
    } catch (saveErr) {
      // Drop the photos only when the row is certainly not in the sheet: a stray file is better than a lost photo.
      var landed = true;
      try { landed = !!findByClientId_(sheetName, clientId); } catch (e) { /* cannot tell: keep them */ }
      if (!landed) trashFiles_(savedFiles);
      throw saveErr;
    }
    cache.put(marker, id, 21600);
    if (row.Vendor_Name) {
      try {
        rememberVendor_(String(row.Vendor_Name), row.Outlet_ID);
      } catch (e) {
        log_('WARN', 'rememberVendor', user.Username, 'Vendor list not updated: ' + e.message, '');   // the entry itself is saved
      }
    }
  } finally {
    unlock_(lock);
  }
  log_('INFO', sheetName, user.Username, 'Saved ' + id, '');
  return { id: id, duplicate: false, record: publicRecord_(row) };
}

function trashFiles_(files) {
  files.forEach(function (f) {
    try { f.setTrashed(true); } catch (e) { console.error('Could not trash ' + f.getName() + ': ' + e); }
  });
}

/**
 * Every vendor used on a voucher or due bill joins that outlet's vendor drop-down,
 * whoever typed it (staff too), so nobody has to type it again. Caller holds the lock.
 */
function rememberVendor_(value, outletId) {
  value = clean_(value);
  if (!value) return;
  var lower = value.toLowerCase();
  var hit = readAll_('Lists').filter(function (l) {
    return l.Type === 'VENDOR' && String(l.Value).toLowerCase() === lower &&
      (!String(l.Outlet_ID || '') || String(l.Outlet_ID) === String(outletId));
  });
  if (hit.some(function (l) { return isTrue_(l.Active); })) return;
  if (hit.length) { updateRow_('Lists', hit[0]._row, { Active: 'TRUE' }); return; }
  appendObj_('Lists', { Type: 'VENDOR', Value: value, Outlet_ID: String(outletId), Active: 'TRUE' });
}

/** Per outlet, per month running number: VCH-VJN-202612-001 (…-1000 after 999, never back to 000) */
function nextId_(prefix, outletCode, date) {
  var ym = String(date).slice(0, 7).replace('-', '');
  var key = 'seq_' + prefix + '_' + outletCode + '_' + ym;
  var props = PropertiesService.getScriptProperties();
  var n = Number(props.getProperty(key) || 0) + 1;
  props.setProperty(key, String(n));
  return prefix + '-' + outletCode + '-' + ym + '-' + (n < 1000 ? ('00' + n).slice(-3) : n);
}

function savePhoto_(photo, outlet, date, baseName) {
  if (!photo.data || typeof photo.data !== 'string') fail_('VALIDATION', 'File is empty. Add it again.');
  var mime = String(photo.mime || 'image/jpeg');
  if (!/^(image\/(jpeg|png|webp)|application\/pdf)$/.test(mime)) fail_('VALIDATION', 'File must be a JPG, PNG, WEBP photo or a PDF.');
  // Refused, not a server error: the phone would send the same broken file again and again.
  var bytes = [];
  try { bytes = Utilities.base64Decode(photo.data); } catch (e) { fail_('VALIDATION', 'File did not arrive properly. Add it again.'); }
  if (bytes.length > MAX_PHOTO_BYTES) fail_('VALIDATION', 'File is too large (max 8 MB).');
  mime = fileType_(bytes);
  if (!mime) fail_('VALIDATION', 'This file is damaged or is not a photo or PDF. Add it again.');
  var folder = subFolder_(subFolder_(rootPhotoFolder_(), outlet.Outlet_Code + ' — ' + outlet.Outlet_Name), String(date).slice(0, 7));
  var ext = mime === 'application/pdf' ? '.pdf' : mime === 'image/png' ? '.png' : mime === 'image/webp' ? '.webp' : '.jpg';
  return folder.createFile(Utilities.newBlob(bytes, mime, baseName + ext));
}

/** What the bytes really are, whatever the phone called them. '' = not a file we take. */
function fileType_(bytes) {
  var head = bytes.slice(0, 1024).map(function (b) { return String.fromCharCode(b & 255); }).join('');
  if (head.slice(0, 2) === '\xff\xd8') return 'image/jpeg';
  if (head.slice(0, 4) === '\x89PNG') return 'image/png';
  if (head.slice(0, 4) === 'RIFF' && head.slice(8, 12) === 'WEBP') return 'image/webp';
  return head.indexOf('%PDF') !== -1 ? 'application/pdf' : '';     // a PDF may have a few bytes in front
}

function rootPhotoFolder_() {
  return DriveApp.getFolderById(prop_('PHOTO_FOLDER_ID'));
}

function subFolder_(parent, name) {
  var it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

function publicRecord_(r) {
  var o = {};
  Object.keys(r).forEach(function (k) { if (k !== '_row') o[k] = r[k] instanceof Date ? fmtDate_(r[k]) : r[k]; });
  return o;
}

// ───────────────────────── add a missing photo later ─────────────────────────

/** Which photo slots each record type has. A slot can be filled once and is never replaced. */
var ATTACH_SLOTS = {
  voucher:   { sheet: 'Vouchers', idCol: 'Voucher_ID', prefix: 'VCH', kinds: { voucher: 'Voucher_Photo_URL', bill: 'Bill_Photo_URL' } },
  dueBill:   { sheet: 'Due_Bills', idCol: 'Bill_ID', prefix: 'DUE', kinds: { bill: 'Bill_Photo_URL' } },
  dailyCash: { sheet: 'Daily_Cash', idCol: 'Entry_ID', prefix: 'DC', kinds: { slip: 'Deposit_Slip_URL' } },
  reimburse: { sheet: 'Imprest_Reimbursements', idCol: 'Reimb_ID', prefix: 'RMB', kinds: { proof: 'Proof_URL' } }
};

function findById_(sheetName, idCol, id) {
  return findRow_(sheetName, idCol, id);
}

/**
 * Adds a photo/PDF to a saved entry, only where that slot is still empty.
 * Safe to retry: if the slot is already filled it just says so and changes nothing.
 */
function attachPhoto_(d, user) {
  var slot = ATTACH_SLOTS[String(d.recordType || '')];
  if (!slot) fail_('VALIDATION', 'Unknown entry type.');
  var col = slot.kinds[String(d.kind || '')];
  if (!col) fail_('VALIDATION', 'This entry has no such photo.');
  var id = clean_(d.recordId);
  if (!id) fail_('VALIDATION', 'Missing entry number.');
  var photo = d.photos && d.photos[d.kind];
  if (!photo) fail_('VALIDATION', 'Add the photo or PDF.');

  var rec = findById_(slot.sheet, slot.idCol, id);
  if (!rec) fail_('VALIDATION', 'Entry ' + id + ' was not found.');
  if (String(rec.Cancelled || '')) fail_('VALIDATION', 'Entry ' + id + ' is cancelled.');
  var outlet = requireOutlet_(user, rec.Outlet_ID);
  if (String(rec[col] || '')) return { id: id, url: String(rec[col]), already: true };

  var file = savePhoto_(photo, outlet, rec.Date, slot.prefix + '_' + d.kind + '_' + id + '_added');
  var patch = {}, written = false, lock = null;
  patch[col] = file.getUrl();
  try {
    lock = lock_();
    var again = findById_(slot.sheet, slot.idCol, id);
    if (!again || String(again.Cancelled || '')) fail_('VALIDATION', 'Entry ' + id + ' is cancelled.');
    if (String(again[col] || '')) { trashFiles_([file]); return { id: id, url: String(again[col]), already: true }; }
    written = true;
    updateRow_(slot.sheet, again._row, patch);
  } catch (e) {
    if (!written) trashFiles_([file]);
    throw e;
  } finally {
    if (lock) unlock_(lock);
  }
  log_('INFO', 'attachPhoto', user.Username, 'Added ' + d.kind + ' photo to ' + id + ' at ' + nowStamp_(), file.getUrl());
  return { id: id, url: patch[col], already: false };
}

// ───────────────────────── accounts (vouchers + bills, all outlets) ─────────────────────────

/**
 * Vouchers and due bills for the outlets this user can see, between two dates.
 * Filters: outletId ('ALL' or one), from/to (yyyy-MM-dd, max 370 days), vendor (contains), type.
 */
function accounts_(d, user) {
  var from = requireDate_(d.from), to = requireDate_(d.to);
  if (from > to) fail_('VALIDATION', '"From" date is after "To" date.');
  var span = (new Date(to + 'T00:00:00Z') - new Date(from + 'T00:00:00Z')) / 86400000;
  if (span > 370) fail_('VALIDATION', 'Pick at most one year at a time.');
  var outletId = clean_(d.outletId) || 'ALL';
  if (outletId !== 'ALL') requireOutletForRead_(user, outletId);
  var vendor = clean_(d.vendor).toLowerCase();
  var type = String(d.type || 'all');
  var status = String(d.status || 'all');          // all | paid | unpaid | cancelled  (vouchers are always paid)
  var q = clean_(d.q).toLowerCase();
  var wantCancelled = status === 'cancelled';
  function keep(r) {
    if (!!String(r.Cancelled || '') !== wantCancelled) return false;
    var date = String(r.Date);
    if (date < from || date > to) return false;
    if (outletId !== 'ALL' ? String(r.Outlet_ID) !== outletId : !canAccessOutlet_(user, r.Outlet_ID)) return false;
    if (vendor && String(r.Vendor_Name || '').toLowerCase().indexOf(vendor) === -1) return false;
    return true;
  }
  var rows = [];
  if (type === 'all' || type === 'vouchers') {
    readAll_('Vouchers').filter(keep).forEach(function (v) {
      rows.push({ kind: 'Voucher', id: String(v.Voucher_ID), booklet: String(v.Booklet_No || ''), date: String(v.Date), outletId: String(v.Outlet_ID),
        outlet: String(v.Outlet_Name), vendor: String(v.Vendor_Name), category: String(v.Category || ''),
        description: String(v.Description || ''), ref: String(v.Bill_Ref_No || ''), amount: Number(v.Amount_INR) || 0,
        status: String(v.Payment_Mode || 'Imprest Cash'), voucherUrl: String(v.Voucher_Photo_URL || ''),
        billUrl: String(v.Bill_Photo_URL || ''), by: String(v.Submitted_By || ''), cancelled: String(v.Cancelled || '') });
    });
  }
  if (type === 'all' || type === 'bills') {
    readAll_('Due_Bills').filter(keep).forEach(function (b) {
      rows.push({ kind: 'Due bill', id: String(b.Bill_ID), booklet: '', date: String(b.Date), outletId: String(b.Outlet_ID),
        outlet: String(b.Outlet_Name), vendor: String(b.Vendor_Name), category: '', description: String(b.Note || ''),
        ref: String(b.Bill_No || ''), amount: Number(b.Amount_INR) || 0,
        status: b.Status === 'PAID' ? ['Paid ' + String(b.Paid_On || ''), String(b.Pay_Mode || ''), String(b.Pay_Ref || '')].filter(String).join(' · ') : 'Due',
        voucherUrl: '', billUrl: String(b.Bill_Photo_URL || ''), by: String(b.Submitted_By || ''), cancelled: String(b.Cancelled || '') });
    });
  }
  rows.forEach(function (r) { r.paid = r.kind === 'Voucher' || /^Paid/.test(r.status); });
  rows = rows.filter(function (r) {
    if (wantCancelled) r.paid = false;
    if (status === 'paid' && !r.paid) return false;
    if (status === 'unpaid' && r.paid) return false;
    if (q && accSearchText_(r).indexOf(q) === -1) return false;
    return true;
  });
  rows.sort(function (a, b) { return a.date !== b.date ? (a.date < b.date ? 1 : -1) : (a.id < b.id ? 1 : -1); });
  var total = 0, paid = 0;
  rows.forEach(function (r) { total += r.amount; if (r.paid) paid += r.amount; });
  return { from: from, to: to, rows: rows, total: round2_(total), paidTotal: round2_(paid), unpaidTotal: round2_(total - paid) };
}

/** Everything a search box should match: numbers, booklet, vendor, words, outlet, amount. */
function accSearchText_(r) {
  return [r.id, r.booklet, r.vendor, r.category, r.description, r.ref, r.outlet, r.status, r.date, String(r.amount)].join(' ').toLowerCase();
}

// ───────────────────────── PDF of voucher / bill photos ─────────────────────────

var PDF_LAYOUT = 'v3';                       // change when the look changes, so PDFs in the old look are not handed out again
var PDF_MAX_PHOTOS = 120;                    // photos in one PDF; a longer list goes on in the next part
var PDF_PIECE_PHOTOS = 25;                   // photos in one piece, when the app makes the pieces side by side and joins them
var PDF_MAX_ENTRIES = 1500;                  // entries in one PDF (keeps the Days cell far below Sheets' 50,000 characters)
var PDF_MAX_BYTES = 22 * 1024 * 1024;        // photo bytes in one PDF: stays below PDF_INLINE_MAX, and below 50 MB as base64
var PDF_INLINE_MAX = 25 * 1024 * 1024;       // send the PDF itself to the phone up to this size
var PDF_COLLECT_MS = 4 * 60 * 1000;          // stop adding photos after this long (Apps Script ends a run at 6 minutes)
var PDF_WAIT_MS = 4 * 60 * 1000;             // how long a second identical request waits for the first one
var PDF_WAIT_THEN_MAKE_MS = 90 * 1000;       // after waiting longer than this there is no time left to make it ourselves

// Room for one entry (its header and photos) on a page, in CSS pixels (96 per inch). With 1 inch margins
// A4 leaves 602 x 931 and Letter 624 x 864; this stays inside both with some to spare.
var PDF_PAGE_W = 590;
var PDF_PAGE_H = 800;
var PDF_CAPTION_H = 24;                      // "Voucher" / "Bill" above each photo

// PDF_Log.Status_Skipped: empty = this PDF counts for the days it covers, else why it does not.
var PDF_SKIP_DELETED = 'FILE_DELETED';
var PDF_SKIP_CANCELLED = 'CANCELLED_LIST';

function driveIdFromUrl_(url) {
  var m = /\/d\/([A-Za-z0-9_-]{10,})/.exec(String(url || '')) || /[?&]id=([A-Za-z0-9_-]{10,})/.exec(String(url || ''));
  return m ? m[1] : '';
}

function htmlEsc_(s) {
  return String(s === undefined || s === null ? '' : s).replace(/[&<>"]/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
  });
}

/** Escaped text in which even a very long "word" can wrap, so it never pushes the page wider. */
function pdfText_(s) {
  return htmlEsc_(String(s === undefined || s === null ? '' : s).replace(/\S{40}(?=\S)/g, '$& '));
}

/**
 * One PDF with the entries of the same filters as Accounts:
 *   1. vouchers and paid bills, date / vendor / voucher wise   2. unpaid bills, vendor and then date wise
 *   3. on the last page, a summary per vendor
 * Every entry with photos gets one page of its own (voucher and bill together); entries without a photo
 * are listed in a table at the end of their section. A long list is made in parts: ask again with offset = nextOffset
 * (and listSig, so a list that changed in between is noticed) until nextOffset is null.
 * The file is saved in Drive → Exports and noted in PDF_Log.
 *
 * Quick way, used by the app: {plan: true} answers at once with the pieces (pdfPlan_). The app then asks for
 * {piece: 1…n, listSig} several at a time and joins the files. A piece whose printed content did not change is
 * taken from an earlier list, so a new entry only means making the piece it is in. have = PDF ids the phone still
 * has: their bytes are not sent again. pieceNext in an answer: the piece was too heavy, ask again with that offset.
 */
function photosPdf_(d, user) {
  var started = Date.now();
  var data = accounts_(d, user);
  if (!data.rows.length) fail_('VALIDATION', 'Nothing in this period.');
  var offset = Number(d.offset || 0);
  if (!(offset >= 0) || Math.floor(offset) !== offset) fail_('VALIDATION', 'Wrong part of the PDF. Make it again.');
  var job = pdfJob_(d, data), skip = d.noData ? true : Array.isArray(d.have) ? d.have.map(String) : false, piece = null;
  if (d.plan || d.piece) {
    var plan = pdfPlan_(job);
    if (d.plan) {
      return { plan: true, listSig: job.listSig, totalEntries: job.rows.length, name: pdfName_(job, { offset: 0, next: null }),
               pieces: plan.map(function (p) { return { entries: p.end - p.from, photos: p.photos }; }) };
    }
    if (String(d.listSig) !== job.listSig) fail_('VALIDATION', 'Entries were added or changed meanwhile. Make the PDF again from the first part.');
    piece = plan[Number(d.piece) - 1];
    if (!piece) fail_('VALIDATION', 'Wrong part of the PDF. Make it again.');
    offset = offset || piece.from;
    if (offset < piece.from || offset >= piece.end) fail_('VALIDATION', 'Wrong part of the PDF. Make it again.');
  }
  if (offset > 0 && d.listSig && String(d.listSig) !== job.listSig) {
    fail_('VALIDATION', 'Entries were added or changed meanwhile. Make the PDF again from the first part.');
  }
  if (offset >= job.rows.length) fail_('VALIDATION', 'There are no more entries for another part.');
  var sig = job.listSig + '.' + offset;

  // Same list and nothing changed since → hand back the PDF made last time (instant).
  pdfLogReady_();
  var hit = pdfReuse_(sig, skip);
  if (hit) return hit;
  if (piece && offset === piece.from) {
    piece.content = pdfContentSig_(job, piece);
    hit = pdfReuseContent_(job, piece, sig, user, skip);
    if (hit) return hit;
  }

  // Two taps, or a phone retry, must not make the same PDF twice: the second one waits for the first.
  var cache = CacheService.getScriptCache(), key = 'pdfmaking_' + sig;
  while (!pdfClaim_(cache, key)) {
    while (cache.get(key)) {
      if (Date.now() - started > PDF_WAIT_MS) fail_('VALIDATION', 'This PDF is already being made. Try again in a minute.');
      Utilities.sleep(2000);
    }
  }
  try {
    SpreadsheetApp.flush();
    forget_('PDF_Log');       // read it again: the other run may have just finished
    hit = pdfReuse_(sig, skip);
    if (hit) return hit;
    if (Date.now() - started > PDF_WAIT_THEN_MAKE_MS) fail_('VALIDATION', 'The PDF could not be made this time. Try again.');
    return pdfMake_(job, offset, sig, started, user, skip, piece);
  } finally {
    cache.remove(key);
  }
}

/** Marks this PDF as being made. False = another run is making it. Holds the script lock for a moment only. */
function pdfClaim_(cache, key) {
  var lock = LockService.getScriptLock(), locked = false;
  try { lock.waitLock(5000); locked = true; } catch (e) { /* busy with saves: the marker alone still catches nearly all */ }
  try {
    if (cache.get(key)) return false;
    cache.put(key, '1', 370);   // a run that was killed frees it by itself
    return true;
  } finally {
    if (locked) lock.releaseLock();
  }
}

/** Everything about the whole list that does not depend on the part: order, names, signature. */
function pdfJob_(d, data) {
  var group = { date: 1, vendor: 1, voucher: 1 }[String(d.group)] ? String(d.group) : 'date';
  var filters = { type: String(d.type || 'all'), status: String(d.status || 'all'), vendor: clean_(d.vendor), q: clean_(d.q), group: group };
  var rows = data.rows.slice();
  function by(a, b, keys) {
    for (var i = 0; i < keys.length; i++) if (a[keys[i]] !== b[keys[i]]) return a[keys[i]] < b[keys[i]] ? -1 : 1;
    return 0;
  }
  var order = { date: ['date', 'id'], vendor: [], voucher: ['id'] }[group];
  function vendorDate(a, b) { var x = vendorKey_(a), y = vendorKey_(b); return x !== y ? (x < y ? -1 : 1) : by(a, b, ['date', 'id']); }
  function isDue(r) { return !r.paid && filters.status !== 'cancelled'; }
  var due = rows.filter(isDue).sort(vendorDate);
  rows = rows.filter(function (r) { return !isDue(r); }).sort(group === 'vendor' ? vendorDate : function (a, b) { return by(a, b, order); });
  // In pieces, the entries without a photo come last in their section: one table each, not one in every piece.
  var pieces = !!(d.plan || d.piece);
  function photosFirst(list) {
    function has(r) { return pdfUrls_(r).length > 0; }
    return list.filter(has).concat(list.filter(function (r) { return !has(r); }));
  }
  if (pieces) { rows = photosFirst(rows); due = photosFirst(due); }
  var dueAt = rows.length, dueSums = {}, dueTotal = 0;
  rows = rows.concat(due);
  due.forEach(function (r) {
    var s = dueSums[vendorKey_(r)] = dueSums[vendorKey_(r)] || { n: 0, amount: 0 };
    s.n++; s.amount += r.amount; dueTotal += r.amount;
  });

  var known = {};
  readAll_('Outlets').forEach(function (o) { known[String(o.Outlet_ID)] = o; });
  var names = {}, ids = [];
  rows.forEach(function (r) {
    if (names[r.outletId]) return;
    names[r.outletId] = String((known[r.outletId] || {}).Outlet_Name || r.outlet || r.outletId);
    ids.push(r.outletId);
  });
  ids.sort(function (a, b) { return names[a] < names[b] ? -1 : 1; });
  var title = ids.length <= 3 ? ids.map(function (id) { return names[id]; }).join(', ') : 'All outlets';
  var code = ids.length === 1 ? String((known[ids[0]] || {}).Outlet_Code || '') : '';
  var hashes = rows.map(pdfRowHash_);
  var listSig = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, JSON.stringify([PDF_LAYOUT, clean_(d.outletId) || 'ALL',
    data.from, data.to, filters, title, code, ids.map(function (id) { return names[id]; }),
    rows.map(function (r, i) { return [r.id, hashes[i]]; })]), Utilities.Charset.UTF_8)
    .map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('') + (pieces ? 'p' : '');
  return { rows: rows, dueAt: dueAt, dueSums: dueSums, dueTotal: dueTotal, hashes: hashes, filters: filters, from: data.from, to: data.to, total: data.total,
           outletIds: ids, names: names, title: title, code: code, listSig: listSig };
}

/**
 * Cuts the list into pieces of about PDF_PIECE_PHOTOS photos: [{no, from, end, photos}]. A day stays together when it
 * can, and the unpaid bills start a new piece, so that a new entry changes as few pieces as possible.
 */
function pdfPlan_(job) {
  var plan = [], at = 0, n = job.rows.length;
  while (at < n) {
    var stop = at < job.dueAt ? job.dueAt : n, end = at, count = 0;
    while (end < stop) {
      var c = pdfUrls_(job.rows[end]).length;
      if (end > at && (count + c > PDF_PIECE_PHOTOS || end - at >= PDF_MAX_ENTRIES)) break;
      count += c;
      end++;
    }
    end = pdfCut_(job, at, end);
    count = 0;
    for (var i = at; i < end; i++) count += pdfUrls_(job.rows[i]).length;
    plan.push({ no: plan.length + 1, from: at, end: end, photos: count });
    at = end;
  }
  return plan;
}

function pdfPieceRun_(job, piece, from, end) {
  var n = job.rows.length;
  return { outlets: job.outletIds, entries: end - from, photos: 0, failed: 0, skipped: 0, offset: from, next: end < n ? end : null, total: n,
           from: '', to: '', part: piece.no, piece: true, pieceNext: end < piece.end ? end : null };
}

/** Fingerprint of everything printed in a piece: its page text with the photo links in place of the photos. */
function pdfContentSig_(job, piece) {
  var got = job.rows.slice(piece.from, piece.end).map(function (r) {
    return pdfUrls_(r).map(function (p) { return { label: p[0], url: p[1], mime: 'image/jpeg', data: p[1] }; });
  });
  return textHash_(PDF_LAYOUT + pdfHtml_(job, pdfPieceRun_(job, piece, piece.from, piece.end), got)) + textHash_(JSON.stringify(got) + job.outletIds.join());
}

/** A piece with exactly this content made for an earlier list: noted for this list too, and handed out again. */
function pdfReuseContent_(job, piece, sig, user, skip) {
  var recs = readAll_('PDF_Log').filter(function (l) {
    return String(l.Content) === piece.content && String(l.Status_Skipped) !== PDF_SKIP_DELETED && !pdfFilters_(l).run.failed;
  });
  var rec = recs[recs.length - 1], file = rec && pdfFile_(rec);
  if (!file) return null;
  var run = pdfPieceRun_(job, piece, piece.from, piece.end), perOutlet = {}, old = pdfFilters_(rec).run;
  run.photos = Number(old.photos) || 0;
  job.rows.slice(piece.from, piece.end).forEach(function (r) {
    var o = perOutlet[r.outletId] = perOutlet[r.outletId] || { entries: 0, photos: 0 };
    o.entries++;
    if (!run.from || r.date < run.from) run.from = r.date;
    if (r.date > run.to) run.to = r.date;
  });
  recs.forEach(function (l) {
    if (String(l.Sig) === String(rec.Sig) && perOutlet[l.Outlet_ID]) perOutlet[l.Outlet_ID].photos = Number(l.Photos) || 0;
  });
  pdfNote_(job, run, perOutlet, file, String(rec.PDF_ID), sig, piece.content, user);
  return pdfResult_(file, String(rec.PDF_ID), run, job.listSig, true, skip);
}

/** Writes the PDF_Log rows of one PDF, one per outlet in it. */
function pdfNote_(job, run, perOutlet, file, pdfId, sig, content, user) {
  var days = pdfDayMarks_(job, run.offset, run.offset + run.entries), filters = {};
  Object.keys(job.filters).forEach(function (k) { filters[k] = job.filters[k]; });
  filters.run = run;   // what a later openPdf / reuse has to answer
  job.outletIds.forEach(function (id) {
    if (!perOutlet[id]) return;
    appendObj_('PDF_Log', { PDF_ID: pdfId, Created_At: nowStamp_(), Created_By: String(user.Name) + ' (' + user.Username + ')',
      Outlet_ID: id, Outlet_Name: job.names[id], From: run.from, To: run.to, Filters: JSON.stringify(filters),
      Entries: perOutlet[id].entries, Photos: perOutlet[id].photos, Part: run.part, File_ID: file.getId(), File_Name: file.getName(),
      Sig: sig, Days: JSON.stringify(days[id]), Status_Skipped: job.filters.status === 'cancelled' ? PDF_SKIP_CANCELLED : '', Content: content || '' });
  });
}

/** Collects the photos of one part, makes the PDF, saves it in Drive and writes PDF_Log. */
function pdfMake_(job, offset, sig, started, user, skip, piece) {
  var rows = job.rows, n = rows.length;
  // Where this part ends going by the number of photos and entries (an entry is never split) …
  var end = piece ? piece.end : offset, count = 0;
  while (!piece && end < n) {
    var c = pdfUrls_(rows[end]).length;
    if (end > offset && (count + c > PDF_MAX_PHOTOS || end - offset >= PDF_MAX_ENTRIES)) break;
    count += c;
    end++;
  }
  if (!piece) end = pdfCut_(job, offset, end);
  // … or sooner, when the photos turn out big or Drive is slow.
  var got = [], bytes = 0, i;
  for (i = offset; i < end; i++) {
    if (i > offset && Date.now() - started > PDF_COLLECT_MS) break;
    var pics = pdfUrls_(rows[i]).map(pdfPhoto_), size = 0;
    pics.forEach(function (p) { size += p.size || 0; });
    if (i > offset && bytes + size > PDF_MAX_BYTES) break;
    bytes += size;
    got.push(pics);
  }
  if (i < end) end = piece ? i : pdfCut_(job, offset, i);
  got = got.slice(0, end - offset);

  var run = piece ? pdfPieceRun_(job, piece, offset, end) : { outlets: job.outletIds, entries: end - offset, photos: 0, failed: 0, skipped: 0, offset: offset,
              next: end < n ? end : null, total: n, from: '', to: '', part: pdfPartNo_(job.listSig, offset) };
  var perOutlet = {};
  for (i = offset; i < end; i++) {
    var r = rows[i], o = perOutlet[r.outletId] = perOutlet[r.outletId] || { entries: 0, photos: 0 };
    o.entries++;
    got[i - offset].forEach(function (p) {
      if (p.data) { run.photos++; o.photos++; }
      if (p.failed) run.failed++;
    });
    if (!run.from || r.date < run.from) run.from = r.date;
    if (r.date > run.to) run.to = r.date;
  }
  for (i = end; i < n && !piece; i++) run.skipped += pdfUrls_(rows[i]).length;
  // App versions that do not know about parts show "N left out": it must not be 0 while entries are missing.
  if (!piece && run.next !== null && !run.skipped) run.skipped = n - end;

  var html = pdfHtml_(job, run, got);
  var file = subFolder_(rootPhotoFolder_(), 'Exports')
    .createFile(Utilities.newBlob(html, 'text/html', 'photos.html').getAs('application/pdf').setName(pdfName_(job, run)));

  var pdfId = 'PDF-' + fmtDate_(new Date()).replace(/-/g, '') + '-' + randomString_(8);
  pdfNote_(job, run, perOutlet, file, pdfId, sig, piece && !run.failed && run.pieceNext === null ? piece.content : '', user);
  SpreadsheetApp.flush();
  log_('INFO', 'photosPdf', user.Username, 'Made ' + file.getName() + ' (' + run.photos + ' photos)', file.getUrl());
  return pdfResult_(file, pdfId, run, job.listSig, false, skip);
}

/** Ends a date-wise part at the start of a day when it can, so a day is not spread over two parts. Unpaid bills are not in date order. */
function pdfCut_(job, offset, end) {
  if (end >= job.dueAt || job.filters.group !== 'date') return end;
  var b = end;
  while (b > offset && job.rows[b - 1].date === job.rows[end].date) b--;
  return b > offset ? b : end;
}

/** The part before this one says which number this one is. */
function pdfPartNo_(listSig, offset) {
  if (!offset) return 1;
  var part = 2;
  readAll_('PDF_Log').forEach(function (l) {
    if (String(l.Sig).indexOf(listSig + '.') === 0 && pdfFilters_(l).run.next === offset) part = Number(l.Part) + 1;
  });
  return part;
}

function pdfName_(job, run) {
  var f = job.filters;
  var some = f.vendor || f.q || f.type !== 'all' || f.status === 'paid' || f.status === 'unpaid';
  return (job.title + (job.code ? ' (' + job.code + ')' : '') + ' ' + job.from + ' to ' + job.to +
    (f.group === 'date' ? '' : ' ' + f.group + ' wise') + (f.status === 'cancelled' ? ' CANCELLED' : some ? ' filtered' : '') +
    (run.offset || run.next !== null ? ' part ' + run.part : '')).replace(/[\\\/:*?"<>|\r\n]+/g, '-') + '.pdf';
}

/** The app shows the PDF itself, so staff without access to the owner's Drive can open it too. skip: true = send no bytes; a list = PDFs the phone still has. */
function pdfResult_(file, pdfId, run, listSig, cached, skip) {
  var out = { id: pdfId, url: file.getUrl(), name: file.getName(), photos: run.photos, skipped: run.skipped, failed: run.failed,
              entries: run.entries, cached: !!cached, part: run.part, offset: run.offset, nextOffset: run.next,
              totalEntries: run.total, from: run.from, to: run.to, listSig: listSig };
  if (run.piece) out.pieceNext = run.pieceNext === undefined ? null : run.pieceNext;
  if (Array.isArray(skip)) skip = skip.indexOf(pdfId) !== -1;
  if (!skip && file.getSize() <= PDF_INLINE_MAX) out.data = Utilities.base64Encode(file.getBlob().getBytes());
  return out;
}

// ── photos and page layout ──

/** The photo slots of an entry that are filled: [label, url]. */
function pdfUrls_(r) {
  return [['Voucher', r.voucherUrl], ['Bill', r.billUrl]].filter(function (p) { return !!p[1]; });
}

/** Reads one photo. → { label, url, data?, mime?, dim?, size?, failed? } (no data = cannot be printed, see pdfPageHtml_) */
function pdfPhoto_(p) {
  var out = { label: p[0], url: p[1] };
  var id = driveIdFromUrl_(p[1]);
  for (var tries = 0; id && tries < 2; tries++) {
    try {
      var blob = DriveApp.getFileById(id).getBlob();
      var mime = String(blob.getContentType());
      if (!/^image\/(jpeg|png|gif)$/.test(mime)) { out.mime = mime; return out; }
      var bytes = blob.getBytes();
      out.dim = imageSize_(bytes);
      out.size = bytes.length;
      out.data = Utilities.base64Encode(bytes);
      out.mime = mime;
      return out;
    } catch (e) {
      if (tries === 0) Utilities.sleep(500);   // Drive hiccups are common; a missing file fails again at once
    }
  }
  out.failed = true;
  return out;
}

/** Pixel size of a JPEG or PNG, from its header only. Apps Script bytes are signed (-128…127). null = unknown. */
function imageSize_(bytes) {
  function u8(i) { return bytes[i] & 255; }
  function u16(i) { return u8(i) * 256 + u8(i + 1); }
  function size(w, h) { return w > 0 && h > 0 ? { w: w, h: h } : null; }
  var n = bytes.length;
  if (n > 24 && u8(0) === 0x89 && u8(1) === 0x50 && u8(2) === 0x4E && u8(3) === 0x47) {
    return size(u16(16) * 65536 + u16(18), u16(20) * 65536 + u16(22));
  }
  if (n < 4 || u8(0) !== 0xFF || u8(1) !== 0xD8) return null;
  var i = 2;
  while (i + 9 < n) {
    if (u8(i) !== 0xFF) return null;
    var m = u8(i + 1);
    if (m === 0xFF) { i++; continue; }                                            // padding
    if (m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { i += 2; continue; }             // markers without a length
    if (m === 0xD9 || m === 0xDA) return null;                                    // the picture data starts: no size found
    if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) return size(u16(i + 7), u16(i + 5));
    var len = u16(i + 2);
    if (len < 2) return null;
    i += 2 + len;
  }
  return null;
}

/** Largest size with the same shape inside maxW x maxH (small pictures grow to at most double). */
function pdfFit_(dim, maxW, maxH) {
  var d = dim || { w: 1000, h: 2000 };   // unknown size: treated as a tall one, so it cannot run off the page
  var s = Math.min(maxW / d.w, maxH / d.h, 2);
  return { w: Math.max(1, Math.floor(d.w * s)), h: Math.max(1, Math.floor(d.h * s)), known: !!dim };
}

/** Sizes for one or two photos in a box: side by side or one above the other, whichever prints them larger. */
function pdfArrange_(dims, boxW, boxH) {
  function area(a) { return a.reduce(function (t, s) { return t + s.w * s.h; }, 0); }
  function fit(w, h) { return dims.map(function (d) { return pdfFit_(d, Math.floor(w), Math.floor(h)); }); }
  if (dims.length < 2) return { side: false, sizes: fit(boxW, boxH - PDF_CAPTION_H) };
  var side = fit((boxW - 16) / 2, boxH - PDF_CAPTION_H), stack = fit(boxW, boxH / 2 - PDF_CAPTION_H);
  // One above the other: height the flatter photo does not need goes to the other one.
  var flat = stack[0].h <= stack[1].h ? 0 : 1;
  stack[1 - flat] = pdfFit_(dims[1 - flat], boxW, boxH - 2 * PDF_CAPTION_H - stack[flat].h);
  return area(side) >= area(stack) ? { side: true, sizes: side } : { side: false, sizes: stack };
}

/** How many lines a text takes at most, for the height set aside for an entry's header. */
function pdfLines_(s, perLine) { return Math.max(1, Math.ceil(String(s).length / perLine)); }

function vendorKey_(r) { return String(r.vendor || '').trim().replace(/\s+/g, ' ').toLowerCase(); }

function pdfMoney_(n) { return '₹' + Number(n).toFixed(2); }

/** Above an unpaid bill: what this vendor is owed in all (a row of its own section, see pdfHtml_). */
function pdfDueHead_(job, r, first) {
  var s = job.dueSums[vendorKey_(r)];
  return (first ? '<div class="outlet">Unpaid bills, vendor wise — ' + (job.rows.length - job.dueAt) + (job.rows.length - job.dueAt === 1 ? ' bill' : ' bills') + ' · ' + pdfMoney_(job.dueTotal) + '</div>' : '') +
    '<div class="vendor">' + pdfText_(r.vendor || '—') + ' · ' + s.n + (s.n === 1 ? ' unpaid bill' : ' unpaid bills') + ' · ' + pdfMoney_(s.amount) + '</div>';
}
function pdfDueHeadH_(r, first) { return (first ? 21 : 0) + 6 + 18 * pdfLines_(String(r.vendor) + ' · 000 unpaid bills · ₹0000000.00', 70); }

/** The last page: entries, paid, unpaid and total of every vendor in the list. */
function pdfVendorSummary_(job) {
  var map = {}, all = { n: 0, paid: 0, due: 0 }, cancelled = job.filters.status === 'cancelled';
  job.rows.forEach(function (r, i) {
    var k = vendorKey_(r), v = map[k] = map[k] || { name: r.vendor || '—', n: 0, paid: 0, due: 0 };
    [v, all].forEach(function (s) { s.n++; s[i < job.dueAt ? 'paid' : 'due'] += r.amount; });
  });
  function line(tag, name, s) {
    return '<tr>' + ['<' + tag + '>' + pdfText_(name) + '</' + tag + '>'].concat([s.n].concat(cancelled ? [] : [pdfMoney_(s.paid), pdfMoney_(s.due)], [pdfMoney_(s.paid + s.due)])
      .map(function (v) { return '<' + tag + ' align="right" nowrap' + (tag === 'th' ? ' style="text-align:right"' : '') + '>' + v + '</' + tag + '>'; })).join('') + '</tr>';
  }
  return '<div class="outlet">' + pdfText_(job.title) + ' — Vendor wise summary</div><table class="list" width="100%" cellspacing="0" cellpadding="4"><tr><th>Vendor</th><th align="right" style="text-align:right">Entries</th>' +
    (cancelled ? '' : '<th align="right" style="text-align:right">Paid</th><th align="right" style="text-align:right">Unpaid</th>') + '<th align="right" style="text-align:right">Total</th></tr>' +
    Object.keys(map).sort().map(function (k) { return line('td', map[k].name, map[k]); }).join('') + line('th', 'Total', all) + '</table>';
}

/** One entry on one page: header, then its photos. topH = height of what is printed above it; titled: that includes the title. */
function pdfPageHtml_(job, r, pics, topH, titled) {
  var name = job.names[r.outletId];
  var showName = !(titled && job.outletIds.length === 1);   // the title just above already says it
  var line1 = [r.date, r.kind + ' ' + r.id].concat(r.booklet ? ['Booklet no. ' + r.booklet] : []).join(' · ');
  var line2 = [r.vendor, r.category, r.status].concat(r.ref ? ['Ref ' + r.ref] : []).filter(String).join(' · ');
  var used = 16 + (showName ? 22 * pdfLines_(name, 55) : 0) + 20 * pdfLines_(line1, 60) + 17 * pdfLines_(line2, 80) +
    (r.description ? 17 * pdfLines_(r.description, 80) : 0) + topH;
  var html = '<table class="hd" width="100%" cellspacing="0" cellpadding="0"><tr><td>' +
    (showName ? '<div class="outlet">' + pdfText_(name) + '</div>' : '') + '<div class="no">' + pdfText_(line1) + '</div></td>' +
    '<td width="120" align="right" valign="bottom" class="amt">' + pdfMoney_(r.amount) + '</td></tr></table>' +
    '<div class="sub">' + pdfText_(line2) + '</div>' + (r.description ? '<div class="sub">' + pdfText_(r.description) + '</div>' : '');
  pics.forEach(function (p) {
    if (p.data) return;
    used += 36;
    html += '<div class="note"><b>' + p.label + '</b> — ' + (p.failed ? 'the photo could not be opened. Link: ' :
      p.mime === 'application/pdf' ? 'this is a PDF file. Open it here: ' : 'this kind of file cannot be printed. Open it here: ') +
      '<a href="' + htmlEsc_(p.url) + '">' + pdfText_(p.url) + '</a></div>';
  });
  var shown = pics.filter(function (p) { return p.data; });
  if (!shown.length) return html;
  var a = pdfArrange_(shown.map(function (p) { return p.dim; }), PDF_PAGE_W, PDF_PAGE_H - used);
  var cells = shown.map(function (p, i) {
    var s = a.sizes[i];
    // Attributes and points say the same size, for a converter that understands only one of them.
    return '<td align="center" valign="top"' + (a.side ? ' width="50%"' : '') + '><div class="cap">' + p.label + '</div>' +
      '<img width="' + s.w + '"' + (s.known ? ' height="' + s.h + '"' : '') + ' style="width:' + s.w * 0.75 + 'pt' +
      (s.known ? ';height:' + s.h * 0.75 + 'pt' : '') + '" src="data:' + p.mime + ';base64,' + p.data + '"></td>';
  });
  return html + '<table class="pics" width="100%" cellspacing="0" cellpadding="0"><tr>' + cells.join(a.side ? '' : '</tr><tr>') + '</tr></table>';
}

/** Entries without any photo, in one compact table. due: unpaid bills, under a line per vendor. */
function pdfNoPhotoHtml_(job, list, due) {
  var many = job.outletIds.length > 1, last = null;
  return '<div class="outlet">' + (many ? '' : pdfText_(job.title) + ' — ') + (due ? 'Unpaid bills without a photo (' : 'No photo attached (') + list.length + ')</div>' +
    '<table class="list" width="100%" cellspacing="0" cellpadding="4"><tr><th>Date</th><th>Entry</th>' + (many ? '<th>Outlet</th>' : '') +
    '<th>Vendor / details</th><th align="right" style="text-align:right">Amount</th></tr>' +
    list.map(function (r) {
      var head = '';
      if (due && vendorKey_(r) !== last) {
        last = vendorKey_(r);
        head = '<tr><td colspan="' + (many ? 5 : 4) + '">' + pdfDueHead_(job, r, false) + '</td></tr>';
      }
      return head + '<tr><td nowrap>' + htmlEsc_(r.date) + '</td><td nowrap>' + pdfText_(r.id) + (r.booklet ? '<br>Booklet no. ' + pdfText_(r.booklet) : '') + '</td>' +
        (many ? '<td>' + pdfText_(job.names[r.outletId]) + '</td>' : '') +
        '<td>' + pdfText_([r.vendor, r.category, r.status, r.ref ? 'Ref ' + r.ref : '', r.description].filter(String).join(' · ')) +
        '</td><td align="right">' + pdfMoney_(r.amount) + '</td></tr>';
    }).join('') + '</table>';
}

/** The whole document. Plain tables and fixed sizes only: Google's converter knows little CSS. */
function pdfHtml_(job, run, got) {
  var rows = job.rows.slice(run.offset, run.offset + run.entries);
  var several = !run.piece && (run.offset > 0 || run.next !== null);     // pieces are joined: together they are one PDF
  var partTotal = 0;
  rows.forEach(function (r) { partTotal += r.amount; });
  var f = job.filters;
  var what = [job.from + ' to ' + job.to, { date: 'Date wise', vendor: 'Vendor wise', voucher: 'Voucher wise' }[f.group],
    { all: '', vouchers: 'Vouchers only', bills: 'Bills only' }[f.type], { all: '', paid: 'Paid only', unpaid: 'Unpaid only', cancelled: 'CANCELLED entries' }[f.status],
    f.vendor ? 'Vendor: ' + f.vendor.slice(0, 40) : '', f.q ? 'Search: ' + f.q.slice(0, 40) : ''].filter(function (s) { return !!s; }).join(' · ');
  var sum = several ? 'Part ' + run.part + ': entries ' + (run.offset + 1) + '–' + (run.offset + run.entries) + ' of ' + run.total + ', ' + pdfMoney_(partTotal) +
      ' · All entries ' + pdfMoney_(job.total) + (run.next !== null ? ' · Continues in part ' + (run.part + 1) : '')
    : run.total + (run.total === 1 ? ' entry' : ' entries') + ' · Total ' + pdfMoney_(job.total);
  var titled = !run.piece || run.offset === 0;
  var top = !titled ? '' : '<div class="title">' + pdfText_(job.title) + '</div><div class="top">' + pdfText_(what) + '<br>' + pdfText_(sum) + '</div>';
  var topH = !titled ? 0 : 8 + 22 * pdfLines_(job.title, 50) + 15 * (pdfLines_(what, 80) + pdfLines_(sum, 80));
  var blocks = [], none = [], dueNone = [], dueStarted = run.offset > job.dueAt;
  rows.forEach(function (r, i) {
    var due = run.offset + i >= job.dueAt;
    if (due && none.length) { blocks.push(pdfNoPhotoHtml_(job, none)); none = []; }     // closes the first section
    if (!got[i].length) { (due ? dueNone : none).push(r); return; }
    var above = blocks.length ? 0 : topH, head = '';
    if (due) { head = pdfDueHead_(job, r, !dueStarted); above += pdfDueHeadH_(r, !dueStarted); dueStarted = true; }
    blocks.push(head + pdfPageHtml_(job, r, got[i], above, titled && !blocks.length));
  });
  if (none.length) blocks.push(pdfNoPhotoHtml_(job, none));
  if (dueNone.length) blocks.push(pdfNoPhotoHtml_(job, dueNone, true));
  if (run.next === null) blocks.push(pdfVendorSummary_(job));
  return '<!DOCTYPE html><html><head><meta charset="utf-8"><title>' + htmlEsc_(job.title) + '</title><style>' +
    'body{font-family:Arial,sans-serif;font-size:11px;line-height:15px;color:#0f172a;margin:0}td,th{font-size:11px;line-height:15px}' +
    '.title{font-size:17px;line-height:22px;font-weight:bold}.top{color:#475569;padding-bottom:6px}' +
    '.outlet{font-size:15px;line-height:21px;font-weight:bold}.no{font-size:12px;line-height:18px;font-weight:bold}' +
    '.amt{font-size:14px;line-height:18px;font-weight:bold}.hd{border-top:2px solid #0f172a}.sub{color:#334155}' +
    '.note{color:#b45309;padding-top:4px}.cap{font-weight:bold;padding-top:5px;padding-bottom:3px}' +
    '.vendor{background:#f1f5f9;font-size:12px;line-height:18px;font-weight:bold;padding:3px 6px}' +
    '.list th{text-align:left;border-bottom:1px solid #0f172a}.list td{border-bottom:1px solid #cbd5e1;vertical-align:top}' +
    '</style></head><body>' +
    blocks.map(function (b, i) { return '<div' + (i ? ' style="page-break-before:always"' : '') + '>' + (i ? '' : top) + b + '</div>'; }).join('') +
    '</body></html>';
}

// ── PDF_Log: which PDFs exist and which days they cover ──

/**
 * PDF_Log.Days, per outlet: { "2026-12-05": mark }. Every entry has a 7-character hash of what the PDF
 * prints about it; a day's hash is made from the hashes of its entries. The mark is
 *   "<day hash>"                      the whole day (as it was in the list) is in this PDF
 *   "<day hash>|<hash><hash>…"        only these entries of it: the rest is in the other parts of the same
 *                                     list (same Sig up to the dot). Once the parts give the day hash, the day is complete.
 */
function pdfDayMarks_(job, offset, end) {
  var all = {}, here = {};
  job.rows.forEach(function (r, i) {
    var k = r.outletId + '|' + r.date;
    (all[k] = all[k] || []).push(job.hashes[i]);
    if (i >= offset && i < end) (here[k] = here[k] || []).push(job.hashes[i]);
  });
  var out = {};
  Object.keys(here).forEach(function (k) {
    var at = k.lastIndexOf('|'), id = k.slice(0, at);
    var o = out[id] = out[id] || {};
    o[k.slice(at + 1)] = pdfDayHash_(all[k]) + (here[k].length < all[k].length ? '|' + here[k].join('') : '');
  });
  return out;
}

function pdfRowHash_(r) {
  return textHash_(JSON.stringify([r.id, r.date, r.booklet, r.vendor, r.category, r.description, r.ref, r.amount, r.status,
    r.voucherUrl, r.billUrl])).slice(-7);
}
function pdfDayHash_(hashes) { return textHash_(hashes.slice().sort().join('')); }

/** Short text fingerprint, always 11 characters (cyrb53). Not for secrets; much quicker than a digest call per entry. */
function textHash_(s) {
  var h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return ('0000000000' + (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)).slice(-11);
}

/** Makes the PDF_Log sheet the first time it is needed (no need to run setup() again). */
function pdfLogReady_() {
  if (db_().getSheetByName('PDF_Log')) return;
  var lock = lock_();
  try {
    if (!db_().getSheetByName('PDF_Log')) ensureSheet_(db_(), 'PDF_Log');
  } finally {
    unlock_(lock);
  }
}

function pdfFilters_(rec) {
  var f = {};
  try { f = JSON.parse(String(rec.Filters || '{}')); } catch (e) { /* edited by hand */ }
  f.run = f.run || {};
  return f;
}

/** The Drive file of a PDF_Log row, or null when it was deleted (then the PDF stops counting for its days). */
function pdfFile_(rec) {
  try {
    var file = DriveApp.getFileById(String(rec.File_ID));
    if (!file.isTrashed()) return file;
  } catch (e) {
    // Drive having a bad moment is not a deleted file.
    if (/service error|server error|try again|timed? ?out|too many|rate limit|quota/i.test(String(e && e.message || e))) throw e;
  }
  readAll_('PDF_Log').forEach(function (l) {
    if (String(l.PDF_ID) === String(rec.PDF_ID) && String(l.Status_Skipped) !== PDF_SKIP_DELETED) {
      updateRow_('PDF_Log', l._row, { Status_Skipped: PDF_SKIP_DELETED });
    }
  });
  return null;
}

/** The PDF already made for exactly this list and part, or null. */
function pdfReuse_(sig, skip) {
  var recs = readAll_('PDF_Log').filter(function (l) { return String(l.Sig) === sig && String(l.Status_Skipped) !== PDF_SKIP_DELETED; });
  var seen = {};
  for (var i = recs.length - 1; i >= 0; i--) {
    var rec = recs[i], run = pdfFilters_(rec).run;
    if (seen[rec.PDF_ID]) continue;
    seen[rec.PDF_ID] = true;
    // A photo could not be opened then: good enough for a double tap, but later it is worth trying again.
    if (run.failed && Date.now() - new Date(String(rec.Created_At).replace(' ', 'T') + '+05:30').getTime() > 10 * 60 * 1000) continue;
    var file = pdfFile_(rec);
    if (file) return pdfResult_(file, String(rec.PDF_ID), run, sig.split('.')[0], true, skip);
  }
  return null;
}

function pdfCanOpen_(user, run) {
  return !!(run.outlets && run.outlets.length) && run.outlets.every(function (id) { return canAccessOutlet_(user, id); });
}

/** Opens a PDF made earlier, for users who may see every outlet in it. */
function openPdf_(d, user) {
  pdfLogReady_();
  var id = clean_(d.id);
  var rec = readAll_('PDF_Log').filter(function (l) { return id && String(l.PDF_ID) === id; })[0];
  if (!rec) fail_('VALIDATION', 'This PDF was not found. Refresh and try again.');
  var run = pdfFilters_(rec).run;
  if (!pdfCanOpen_(user, run)) fail_('FORBIDDEN', 'This PDF also has outlets you do not have access to. Make a PDF for your own outlet.');
  var file = pdfFile_(rec);
  if (!file) fail_('VALIDATION', 'This PDF was deleted from Drive. Make it again.');
  return pdfResult_(file, id, run, String(rec.Sig).split('.')[0], true);
}

/**
 * For one outlet and month: every day that has entries, and whether a PDF of it exists.
 *   made     a PDF (or the parts of one together) has exactly today's version of all entries of the day
 *   changed  the day was complete in a PDF, but an entry was added, corrected, paid or cancelled since
 *   partial  only some of its entries were ever put in a PDF (a filter was on, or a part is missing)
 *   none     never
 */
function pdfDays_(d, user) {
  var outlet = requireOutletForRead_(user, clean_(d.outletId));
  var outletId = String(outlet.Outlet_ID), month = monthOf_(d.month);
  pdfLogReady_();
  var today = fmtDate_(new Date());
  var last = month + '-' + ('0' + new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate()).slice(-2);
  var rows = month > today.slice(0, 7) ? [] : accounts_({ outletId: outletId, from: month + '-01', to: last < today ? last : today }, user).rows;

  var days = {};
  rows.forEach(function (r) {
    var x = days[r.date] = days[r.date] || { date: r.date, entries: 0, photos: 0, missing: 0, amount: 0, state: 'none', pdfId: '', hashes: [] };
    var c = pdfUrls_(r).length;
    x.entries++;
    x.photos += c;
    if (!c) x.missing++;
    x.amount = round2_(x.amount + r.amount);
    x.hashes.push(pdfRowHash_(r));
  });

  // Parts of the same list are looked at together.
  var lists = {}, pdfs = [];
  readAll_('PDF_Log').forEach(function (l) {
    if (String(l.Outlet_ID) !== outletId || String(l.Status_Skipped) === PDF_SKIP_DELETED) return;
    if (String(l.Days).indexOf('"' + month + '-') === -1) return;
    var marks;
    try { marks = JSON.parse(String(l.Days)); } catch (e) { return; }
    var f = pdfFilters_(l), run = f.run, open = pdfCanOpen_(user, run);
    delete f.run;
    pdfs.push({ id: String(l.PDF_ID), list: String(l.Sig).split('.')[0], createdAt: String(l.Created_At).replace(' ', 'T') + '+05:30', by: String(l.Created_By), from: String(l.From), to: String(l.To),
      filters: f, entries: Number(l.Entries) || 0, photos: Number(l.Photos) || 0, part: Number(l.Part) || 1, name: String(l.File_Name), canOpen: open });
    if (run.piece) { pdfs[pdfs.length - 1].piece = true; pdfs[pdfs.length - 1].total = Number(run.total) || 0; pdfs[pdfs.length - 1].all = Number(run.entries) || 0; }
    if (String(l.Status_Skipped)) return;
    var key = String(l.Sig).split('.')[0];
    var list = lists[key] = lists[key] || { whole: f.type === 'all' && f.status === 'all' && !f.vendor && !f.q, days: {} };
    Object.keys(marks).forEach(function (date) {
      var m = String(marks[date]).split('|');
      var x = list.days[date] = list.days[date] || { hash: m[0], got: {}, complete: false, pdfId: '' };
      if (m.length === 1) x.complete = true;
      else {
        (m[1].match(/.{7}/g) || []).forEach(function (h) { x.got[h] = true; });
        if (pdfDayHash_(Object.keys(x.got)) === x.hash) x.complete = true;
      }
      if (open) x.pdfId = String(l.PDF_ID);
    });
  });
  var rank = { none: 0, partial: 1, changed: 2, made: 3 };
  Object.keys(days).forEach(function (date) {
    var day = days[date], now = pdfDayHash_(day.hashes);
    delete day.hashes;
    Object.keys(lists).forEach(function (key) {
      var x = lists[key].days[date];
      if (!x) return;
      var state = !x.complete ? 'partial' : x.hash === now ? 'made' : lists[key].whole ? 'changed' : 'partial';
      if (rank[state] < rank[day.state]) return;
      if (x.pdfId || state !== day.state) day.pdfId = x.pdfId;
      day.state = state;
    });
  });
  return { outletId: outletId, outletName: String(outlet.Outlet_Name), month: month,
           days: Object.keys(days).sort().map(function (k) { return days[k]; }), pdfs: pdfs.reverse() };
}

// ───────────────────────── edit an entry (manager / admin) ─────────────────────────

/** Which fields can be corrected, per entry type, and how each is checked. */
var EDIT_FIELDS = {
  voucher:   { Date: 'date', Vendor_Name: 'text', Category: 'opt', Description: 'opt', Amount_INR: 'amount',
               Bill_Ref_No: 'opt', Payment_Mode: 'text', Booklet_No: 'opt' },
  dueBill:   { Date: 'date', Vendor_Name: 'text', Amount_INR: 'amount', Bill_No: 'opt', Note: 'opt', Status: 'status',
               Paid_On: 'optdate', Pay_Mode: 'opt', Pay_Ref: 'opt' },
  dailyCash: { Date: 'date', Cash_Added_For_Banking: 'money', Cash_Expenses: 'money', Deposit: 'money',
               Platform_Sales: 'platforms', Remarks: 'opt' },
  reimburse: { Date: 'date', Amount_INR: 'amount', Mode: 'text', Ref_No: 'opt', Note: 'opt' }
};

function editTarget_(d, user) {
  var slot = ATTACH_SLOTS[String(d.kind)];
  if (!slot || !EDIT_FIELDS[d.kind]) fail_('VALIDATION', 'Unknown entry type.');
  var id = clean_(d.id);
  var rec = findById_(slot.sheet, slot.idCol, id);
  if (!rec) fail_('VALIDATION', 'Entry ' + id + ' not found. Refresh and try again.');
  requireOutletForRead_(user, rec.Outlet_ID);
  return { slot: slot, rec: rec, id: id, cancelled: String(rec.Cancelled || '') };
}

/**
 * Manager / admin: cancel a wrong or duplicate entry. The row stays in the sheet, marked
 * "Cancelled" with when, who and why, and from then on counts in no total, balance or list.
 * The full old row is copied to Logs. Safe to repeat.
 */
function cancelRecord_(d, user) {
  var reason = clean_(d.reason).slice(0, 200);
  if (!reason) fail_('VALIDATION', 'Write why it is being cancelled (e.g. "entered twice").');
  var lock = lock_();
  try {
    var t = editTarget_(d, user);
    if (t.cancelled) return { id: t.id, already: true, cancelled: t.cancelled };
    var mark = nowStamp_() + ' by ' + user.Username + ' — ' + reason;
    updateRow_(t.slot.sheet, t.rec._row, { Cancelled: mark });
    SpreadsheetApp.flush();
    log_('CANCEL', 'cancelRecord', user.Username, 'Cancelled ' + t.id + ' — ' + reason, JSON.stringify(publicRecord_(t.rec)));
    return { id: t.id, already: false, cancelled: mark };
  } finally {
    unlock_(lock);
  }
}

function getRecord_(d, user) {
  var t = editTarget_(d, user);
  var out = { kind: d.kind, id: t.id, outletId: String(t.rec.Outlet_ID), outlet: String(t.rec.Outlet_Name), cancelled: t.cancelled, fields: {} };
  Object.keys(EDIT_FIELDS[d.kind]).forEach(function (k) { out.fields[k] = t.rec[k] === undefined || t.rec[k] === null ? '' : String(t.rec[k]); });
  return out;
}

function editRecord_(d, user) {
  var changes = d.changes || {};
  var spec = EDIT_FIELDS[String(d.kind)] || {};
  var reason = clean_(d.reason).slice(0, 200);
  if (!reason) fail_('VALIDATION', 'Write why it is being corrected (e.g. "wrong amount").');
  var lock = lock_();
  try {
    var t = editTarget_(d, user);
    if (t.cancelled) fail_('VALIDATION', t.id + ' is cancelled and cannot be corrected.');
    var rec = t.rec, patch = {}, diff = [];
    Object.keys(changes).forEach(function (k) {
      var how = spec[k];
      if (!how) fail_('VALIDATION', 'Field ' + k + ' cannot be changed.');
      var v = changes[k];
      if (how === 'date') { v = requireDate_(v); if (v > fmtDate_(new Date())) fail_('VALIDATION', 'Date cannot be in the future.'); }
      else if (how === 'amount') { v = requireNumber_(v, 'Amount'); if (!(v > 0)) fail_('VALIDATION', 'Amount must be more than 0.'); }
      else if (how === 'money') { v = requireNumber_(v, k.replace(/_/g, ' ')); if (v < 0) fail_('VALIDATION', 'Amounts cannot be negative.'); }
      else if (how === 'status') { v = String(v).toUpperCase(); if (v !== 'DUE' && v !== 'PAID') fail_('VALIDATION', 'Status must be Due or Paid.'); }
      else if (how === 'text') { v = clean_(v).slice(0, 120); if (!v) fail_('VALIDATION', k.replace(/_/g, ' ') + ' cannot be empty.'); }
      else if (how === 'optdate') { v = clean_(v); if (v) { v = requireDate_(v); if (v > fmtDate_(new Date())) fail_('VALIDATION', 'Date cannot be in the future.'); } }
      else if (how === 'platforms') v = platformSales_(v);
      else v = clean_(v).slice(0, 300);
      // These decide which balance an entry moves, so only the known spellings are kept.
      if (k === 'Payment_Mode') v = pickMode_(v, voucherPayModes_(), 'Paid by');
      else if (k === 'Pay_Mode' && v) v = pickMode_(v, duePayModes_(), 'Paid by');
      else if (k === 'Mode') v = pickMode_(v, REIMBURSE_MODES, 'Received as');
      var before = rec[k] === undefined || rec[k] === null ? '' : String(rec[k]);
      if (String(v) === before) return;
      patch[k] = v;
      diff.push(k + ': "' + before + '" → "' + v + '"');
    });
    if (!diff.length) return { id: t.id, changed: false };
    if (patch.Booklet_No) requireBookletFree_(rec.Outlet_ID, patch.Booklet_No, t.id);
    if (patch.Date && t.slot.sheet === 'Daily_Cash') requireDayFree_(rec.Outlet_ID, patch.Date, t.id);
    if (patch.Cash_Added_For_Banking !== undefined) patch.Cash_Collected = patch.Cash_Added_For_Banking;
    if (patch.Status === 'PAID' && rec.Status !== 'PAID') { if (!patch.Paid_On) patch.Paid_On = fmtDate_(new Date()); patch.Paid_By = user.Username; }
    if (t.slot.sheet === 'Due_Bills' && (patch.Status || rec.Status) !== 'PAID') {
      if (patch.Status !== 'DUE' && (patch.Paid_On || patch.Pay_Mode || patch.Pay_Ref)) fail_('VALIDATION', 'Set Status to Paid to add payment details.');
      if (patch.Status === 'DUE') { patch.Paid_On = ''; patch.Paid_By = ''; patch.Pay_Mode = ''; patch.Pay_Ref = ''; }
    }
    if (patch.Vendor_Name) rememberVendor_(String(patch.Vendor_Name), String(rec.Outlet_ID));
    updateRow_(t.slot.sheet, rec._row, patch);
    SpreadsheetApp.flush();
    log_('EDIT', 'editRecord', user.Username, 'Corrected ' + t.id + ' — ' + reason, diff.join(' | '));
    return { id: t.id, changed: true, changes: diff };
  } finally {
    unlock_(lock);
  }
}

// ───────────────────────── history ─────────────────────────

function history_(d, user) {
  requireOutletForRead_(user, d.outletId);
  var days = Math.min(Math.max(Number(d.days) || 45, 1), 370);
  var since = fmtDate_(new Date(Date.now() - days * 86400000));
  function pick(name) {
    return liveAll_(name).filter(function (r) {
      return String(r.Outlet_ID) === String(d.outletId) && String(r.Date) >= since;
    }).map(publicRecord_).reverse();
  }
  var dueAll = liveAll_('Due_Bills').filter(function (r) {
    return String(r.Outlet_ID) === String(d.outletId) && (r.Status === 'DUE' || String(r.Date) >= since);
  }).map(publicRecord_).reverse();
  return { since: since, vouchers: pick('Vouchers'), dueBills: dueAll, dailyCash: pick('Daily_Cash') };
}

/**
 * Home screen summary for one outlet. The month, imprest and banking figures come from imprestLedger_,
 * so they are always the ones on the Imprest screen. "dueBills" = credit bills dated in the period, paid
 * since or not; "due" = everything still unpaid, of any date.
 */
function dashboard_(d, user) {
  var outlet = requireOutletForRead_(user, d.outletId);
  var id = String(outlet.Outlet_ID);
  var now = Date.now(), today = fmtDate_(new Date(now)), yesterday = fmtDate_(new Date(now - 86400000));
  var month = today.slice(0, 7);
  var data = imprestData_();
  var L = imprestLedger_(outlet, month, data);
  function mine(r) { return String(r.Outlet_ID) === id; }
  function on(date) { return function (r) { return String(r.Date) === date; }; }
  function thisMonth(r) { return String(r.Date).slice(0, 7) === month; }
  function sum(rows) { return round2_(rows.reduce(function (s, r) { return s + (Number(r.Amount_INR) || 0); }, 0)); }
  var vouchers = data.vouchers.filter(mine), dues = data.dues.filter(mine), daily = data.daily.filter(mine);
  var monthVouchers = L.lines.filter(function (l) { return l.src === 'voucher'; });
  var monthDues = dues.filter(thisMonth);
  var unpaid = dues.filter(function (b) { return b.Status === 'DUE'; });
  var week = [];
  for (var i = 6; i >= 0; i--) {
    var date = fmtDate_(new Date(now - i * 86400000));
    week.push({ date: date, amount: sum(vouchers.filter(on(date))) });
  }
  var banks = L.banking.opening || L.banking.days.length || daily.length;     // false: this cafe never used the banking sheet
  return {
    outletId: id, date: today,
    today: { vouchers: vouchers.filter(on(today)).length, vouchersAmt: sum(vouchers.filter(on(today))),
             dueBills: dues.filter(on(today)).length, dueAmt: sum(dues.filter(on(today))), dailyCash: daily.some(on(today)) },
    yesterday: { dailyCash: daily.some(on(yesterday)) },
    month: { label: L.monthLabel, vouchers: monthVouchers.length,
             vouchersAmt: round2_(monthVouchers.reduce(function (s, l) { return s + l.amount; }, 0)),
             dueBills: monthDues.length, dueAmt: sum(monthDues) },
    due: { count: unpaid.length, amount: sum(unpaid), oldest: unpaid.map(function (b) { return String(b.Date); }).sort()[0] || '' },
    imprest: L.expenseFrom === 'SALES_CASH' ? null : { amount: L.imprestAmount, balance: L.closing, toReimburse: L.toReimburse },
    banking: banks ? { due: L.banking.closing } : null,
    missingPhotos: vouchers.filter(function (v) { return thisMonth(v) && !String(v.Voucher_Photo_URL || ''); }).length +
                   monthDues.filter(function (b) { return !String(b.Bill_Photo_URL || ''); }).length,
    week: week,
    pdf: dashboardPdf_(id, month, today, user)
  };
}

/** Days of this month (before today) whose photo PDF is still to be made. null when that cannot be told. */
function dashboardPdf_(outletId, month, today, user) {
  if (typeof pdfDays_ !== 'function') return null;
  try {
    var p = pdfDays_({ outletId: outletId, month: month }, user);
    return {
      pendingDays: p.days.filter(function (x) { return String(x.date) < today && x.state !== 'made'; }).length,
      lastMade: (p.pdfs || []).map(function (x) { return String(x.createdAt || ''); }).sort().pop() || ''
    };
  } catch (e) {
    log_('WARN', 'dashboard', user.Username, 'PDF status not available: ' + (e && e.message || e), '');
    return null;
  }
}

function requireOutletForRead_(user, outletId) {
  var outlet = readAll_('Outlets').filter(function (o) { return String(o.Outlet_ID) === String(outletId); })[0];
  if (!outlet) fail_('VALIDATION', 'Outlet not found.');
  if (!canAccessOutlet_(user, outletId)) fail_('FORBIDDEN', 'No access to this outlet.');
  return outlet;
}

function markDuePaid_(d, user) {
  var lock = lock_();
  try {
    var bill = readAll_('Due_Bills').filter(function (b) { return String(b.Bill_ID) === String(d.billId); })[0];
    if (!bill) fail_('VALIDATION', 'Bill not found.');
    if (!canAccessOutlet_(user, bill.Outlet_ID)) fail_('FORBIDDEN', 'No access to this outlet.');
    if (String(bill.Cancelled || '')) fail_('VALIDATION', 'Bill ' + bill.Bill_ID + ' is cancelled.');
    if (bill.Status === 'PAID') return { id: bill.Bill_ID, alreadyPaid: true };
    var paidOn = requireDate_(d.paidOn || fmtDate_(new Date()));
    if (paidOn > fmtDate_(new Date())) fail_('VALIDATION', 'Paid date cannot be in the future.');
    // How it was paid. "Imprest Cash" takes the amount out of the imprest on the paid date.
    var payMode = clean_(d.payMode).slice(0, 60);
    if (payMode) payMode = pickMode_(payMode, duePayModes_(), 'Paid by');
    updateRow_('Due_Bills', bill._row, { Status: 'PAID', Paid_On: paidOn, Paid_By: user.Username,
      Pay_Mode: payMode, Pay_Ref: clean_(d.payRef).slice(0, 120) });
    log_('INFO', 'markDuePaid', user.Username, 'Paid ' + bill.Bill_ID + (payMode ? ' by ' + payMode : ''), '');
    return { id: bill.Bill_ID, alreadyPaid: false };
  } finally {
    unlock_(lock);
  }
}

// ───────────────────────── admin ─────────────────────────

var LIST_TYPES = ['VENDOR', 'CATEGORY', 'PAYMENT_MODE', 'PLATFORM'];

/** Managers and admins can add a vendor on the spot from the entry form. */
function addListValue_(d, user) {
  var type = String(d.type || '');
  if (LIST_TYPES.indexOf(type) === -1) fail_('VALIDATION', 'Unknown list.');
  if (type !== 'VENDOR' && user.Role !== 'ADMIN') fail_('FORBIDDEN', 'Only admin can change this list.');
  var value = clean_(d.value);
  if (!value) fail_('VALIDATION', 'Enter a name.');
  var outletId = clean_(d.outletId);
  if (outletId && !canAccessOutlet_(user, outletId)) fail_('FORBIDDEN', 'No access to this outlet.');
  var lock = lock_();
  try {
    var exists = readAll_('Lists').filter(function (l) {
      return l.Type === type && String(l.Value).toLowerCase() === value.toLowerCase() && String(l.Outlet_ID || '') === outletId;
    })[0];
    if (exists) {
      if (!isTrue_(exists.Active)) updateRow_('Lists', exists._row, { Active: 'TRUE' });
    } else {
      appendObj_('Lists', { Type: type, Value: value, Outlet_ID: outletId, Active: 'TRUE' });
    }
  } finally {
    unlock_(lock);
  }
  return lists_(user);
}

/** Admin: set Active on/off for a list value. */
function saveList_(d, user) {
  var type = String(d.type || '');
  if (LIST_TYPES.indexOf(type) === -1) fail_('VALIDATION', 'Unknown list.');
  var lock = lock_();
  try {
    var row = readAll_('Lists').filter(function (l) {
      return l.Type === type && String(l.Value) === String(d.value) && String(l.Outlet_ID || '') === String(d.outletId || '');
    })[0];
    if (!row) fail_('VALIDATION', 'Value not found.');
    updateRow_('Lists', row._row, { Active: d.active ? 'TRUE' : 'FALSE' });
  } finally {
    unlock_(lock);
  }
  return lists_(user);
}

function saveOutlet_(d, user) {
  var name = clean_(d.name);
  var code = clean_(d.code).toUpperCase();
  if (!name) fail_('VALIDATION', 'Outlet name is required.');
  if (!/^[A-Z0-9]{2,6}$/.test(code)) fail_('VALIDATION', 'Outlet code must be 2–6 letters/numbers, e.g. VJN.');
  var lock = lock_();
  try {
    var all = readAll_('Outlets');
    var clash = all.filter(function (o) { return String(o.Outlet_Code) === code && String(o.Outlet_ID) !== String(d.id || ''); })[0];
    if (clash) fail_('VALIDATION', 'Code ' + code + ' is already used by ' + clash.Outlet_Name + '.');
    // A box left empty must not quietly become 0: that moves the imprest or the banking due.
    // Left out of the request altogether: a new outlet starts at 0, an existing one keeps its amount.
    var amountGiven = d.openingImprest !== undefined && d.openingImprest !== null;
    var amount = amountGiven ? requireFilledMoney_(d.openingImprest, 'Imprest amount') : 0;
    var fields = { Outlet_Code: code, Outlet_Name: name, Area: clean_(d.area), Active: d.active === false ? 'FALSE' : 'TRUE' };
    if (d.openingBankingDue !== undefined && d.openingBankingDue !== null) {
      fields.Opening_Banking_Due = requireFilledMoney_(d.openingBankingDue, 'Opening banking due');
    }
    if (d.expenseFrom !== undefined) {
      if (EXPENSE_FROM.indexOf(String(d.expenseFrom)) === -1) fail_('VALIDATION', 'Pick how this cafe pays expenses.');
      fields.Expense_From = String(d.expenseFrom);
    }
    if (d.id) {
      var cur = all.filter(function (o) { return String(o.Outlet_ID) === String(d.id); })[0];
      if (!cur) fail_('VALIDATION', 'Outlet not found.');
      if (!amountGiven) amount = imprestAmountFor_(cur, fmtDate_(new Date()).slice(0, 7));
      // A new imprest amount applies from this month on; earlier months and the balance stay as they were.
      // An outlet with no imprest entries yet is still being set up: the amount is also its opening balance.
      var month = fmtDate_(new Date()).slice(0, 7);
      var used = liveAll_('Vouchers').concat(liveAll_('Imprest_Reimbursements'), liveAll_('Due_Bills'))
        .some(function (r) { return String(r.Outlet_ID) === String(cur.Outlet_ID); });
      if (!used) {
        if (amount !== (Number(cur.Opening_Imprest) || 0)) fields.Opening_Imprest = amount;
        if (String(cur.Imprest_Amount || '')) fields.Imprest_Amount = '';
      } else if (amount !== imprestAmountFor_(cur, month)) {
        if (headers_(sheet_('Outlets')).indexOf('Imprest_Amount') === -1)
          fail_('VALIDATION', 'The Outlets sheet needs an Imprest_Amount column before the imprest amount can change. Run setup() once.');
        var changes = imprestChanges_(cur).filter(function (c) { return String(c.from) < month; });
        changes.push({ from: month, amount: amount });
        fields.Imprest_Amount = JSON.stringify(changes);
      }
      // The balance the outlet started with: changing it moves every month, so only on purpose.
      if (d.openingBalance !== undefined && d.openingBalance !== '') {
        var bal = requireNumber_(d.openingBalance, 'Opening imprest balance');
        if (bal !== (Number(cur.Opening_Imprest) || 0)) fields.Opening_Imprest = bal;
      }
      updateRow_('Outlets', cur._row, fields);
    } else {
      fields.Opening_Imprest = amount;     // a new outlet starts with its full float
      fields.Outlet_ID = 'OUT-' + randomString_(6).toUpperCase();
      fields.Created_At = nowStamp_();
      appendObj_('Outlets', fields);
    }
  } finally {
    unlock_(lock);
  }
  log_('INFO', 'saveOutlet', user.Username, (d.id ? 'Updated ' : 'Created ') + code, '');
  return bootstrap_({}, user);
}

function listUsers_() {
  return readAll_('Users').map(function (u) {
    return { id: String(u.User_ID), name: String(u.Name), username: String(u.Username), role: String(u.Role),
             outletIds: String(u.Outlet_IDs || ''), active: isTrue_(u.Active), lastLogin: String(u.Last_Login || ''),
             email: String(u.Email || ''), reportFrequency: String(u.Report_Frequency || 'OFF') };
  });
}

function saveUser_(d, user) {
  var role = String(d.role || '');
  if (ROLES.indexOf(role) === -1) fail_('VALIDATION', 'Pick a role.');
  var username = clean_(d.username).toLowerCase();
  if (!/^[a-z0-9._-]{3,30}$/.test(username)) fail_('VALIDATION', 'Username: 3–30 letters, numbers, dot, dash or underscore.');
  if (!clean_(d.name)) fail_('VALIDATION', 'Name is required.');
  var outletIds = role === 'ADMIN' ? 'ALL' : (d.outletIds || []).join(',');
  if (role !== 'ADMIN' && !outletIds) fail_('VALIDATION', 'Give this user at least one outlet.');
  var email = checkEmail_(d.email);
  var freq = checkFrequency_(d.reportFrequency);

  var lock = lock_();
  try {
    var all = readAll_('Users');
    var clash = all.filter(function (u) { return String(u.Username).toLowerCase() === username && String(u.User_ID) !== String(d.id || ''); })[0];
    if (clash) fail_('VALIDATION', 'Username "' + username + '" is taken.');
    if (d.id) {
      var cur = all.filter(function (u) { return String(u.User_ID) === String(d.id); })[0];
      if (!cur) fail_('VALIDATION', 'User not found.');
      if (String(cur.User_ID) === String(user.User_ID) && (role !== 'ADMIN' || d.active === false)) {
        fail_('VALIDATION', 'You cannot remove your own admin access.');
      }
      var patch = { Name: clean_(d.name), Username: username, Role: role, Outlet_IDs: outletIds,
                    Active: d.active === false ? 'FALSE' : 'TRUE', Email: email, Report_Frequency: freq };
      if (d.password) {
        checkPasswordRules_(d.password);
        patch.Salt = randomString_(16);
        patch.Pass_Hash = hashPassword_(String(d.password), patch.Salt);
      }
      updateRow_('Users', cur._row, patch);
      // A new password from the admin also lifts the "too many wrong attempts" lock.
      if (d.password) CacheService.getScriptCache().remove(failKey_(username));
    } else {
      checkPasswordRules_(d.password);
      createUser_({ Name: clean_(d.name), Username: username, Role: role, Outlet_IDs: outletIds, password: String(d.password),
                    Email: email, Report_Frequency: freq });
    }
  } finally {
    unlock_(lock);
  }
  log_('INFO', 'saveUser', user.Username, (d.id ? 'Updated ' : 'Created ') + username, '');
  return listUsers_();
}

function createUser_(u) {
  var salt = randomString_(16);
  appendObj_('Users', {
    User_ID: 'USR-' + randomString_(8).toUpperCase(), Name: u.Name, Username: u.Username,
    Pass_Hash: hashPassword_(u.password, salt), Salt: salt, Role: u.Role, Outlet_IDs: u.Outlet_IDs,
    Active: 'TRUE', Created_At: nowStamp_(), Last_Login: '',
    Email: u.Email || '', Report_Frequency: u.Report_Frequency || 'OFF', Last_Report_Sent: ''
  });
}

function saveSettings_(d, user) {
  var allowed = ['Notification_Email', 'Company_Name'];
  if (d.Notification_Email) clean_(d.Notification_Email).split(',').forEach(checkEmail_);   // a wrong one would silence every alert
  var lock = lock_();
  try {
    var rows = readAll_('Settings');
    Object.keys(d).forEach(function (k) {
      if (allowed.indexOf(k) === -1) return;
      var row = rows.filter(function (r) { return r.Key === k; })[0];
      if (row) updateRow_('Settings', row._row, { Value: clean_(d[k]) });
      else appendObj_('Settings', { Key: k, Value: clean_(d[k]) });
    });
  } finally {
    unlock_(lock);
  }
  return settings_();
}

function deleteUser_(d, user) {
  if (String(d.id) === String(user.User_ID)) fail_('VALIDATION', 'You cannot delete yourself.');
  var lock = lock_();
  try {
    var all = readAll_('Users');
    var target = all.filter(function (u) { return String(u.User_ID) === String(d.id); })[0];
    if (!target) fail_('VALIDATION', 'User not found.');
    var otherAdmins = all.filter(function (u) { return u.Role === 'ADMIN' && isTrue_(u.Active) && String(u.User_ID) !== String(d.id); });
    if (target.Role === 'ADMIN' && otherAdmins.length === 0) fail_('VALIDATION', 'Cannot delete the last admin.');
    deleteRow_('Users', target._row);
    log_('INFO', 'deleteUser', user.Username, 'Deleted user ' + target.Username, '');
  } finally {
    unlock_(lock);
  }
  return listUsers_();
}

/** Deletes an outlet only if nothing was ever saved for it; otherwise asks to switch it off instead. */
function deleteOutlet_(d, user) {
  var lock = lock_();
  try {
    var outlet = readAll_('Outlets').filter(function (o) { return String(o.Outlet_ID) === String(d.id); })[0];
    if (!outlet) fail_('VALIDATION', 'Outlet not found.');
    var used = ['Vouchers', 'Due_Bills', 'Daily_Cash', 'Imprest_Reimbursements'].some(function (n) {
      return readAll_(n).some(function (r) { return String(r.Outlet_ID) === String(d.id); });
    }) || stockHeads_().some(function (h) { return String(h.Outlet_ID) === String(d.id); });
    if (used) fail_('VALIDATION', outlet.Outlet_Name + ' has saved entries, so it cannot be deleted. Untick "Active" to close it instead — its history stays.');
    deleteRow_('Outlets', outlet._row);
    // Remove the outlet from every user's access list.
    readAll_('Users').forEach(function (u) {
      var ids = String(u.Outlet_IDs || '').split(',').filter(function (x) { return x && x !== String(d.id); });
      if (ids.join(',') !== String(u.Outlet_IDs || '')) updateRow_('Users', u._row, { Outlet_IDs: ids.join(',') });
    });
    log_('INFO', 'deleteOutlet', user.Username, 'Deleted outlet ' + outlet.Outlet_Code, '');
  } finally {
    unlock_(lock);
  }
  return bootstrap_({}, user);
}

// ───────────────────────── stock count (cupboard by cupboard, for the Petpooja closing) ─────────────────────────

/*
 * Stock_Counts has one row per outlet + date + cupboard (equipment: one row per outlet + cupboard, no date, because
 * it is a standing list). Lines is JSON: [{id, at, x?, n, …}]. A phone sends only the lines it changed; each line is
 * kept or replaced by its own id and time (the newest wins, x = deleted), so two phones counting the same cupboard,
 * a retry, or uploads in the wrong order can never lose or double a line.
 *   stock:      n item, pu / cu units, p / c amount in purchase / consumption unit (left out = not counted in it),
 *               i what was typed, r note, by
 *   equipment:  n name, q quantity, k condition, r note, by
 */
var STOCK_CONDITIONS = ['Good', 'Fair', 'Needs Repair', 'Damaged', 'Not Working'];
var STOCK_CELL_MAX = 48000;                  // Sheets allows 50,000 characters in a cell
var STOCK_BOTTLES_KEY = 'Stock_Bottles';
var DEFAULT_BOTTLES = [
  { id: 'b1000', label: '1 L bottle', ml: 1000, tare: null, density: 1, notes: '' },
  { id: 'b750', label: '750 ml bottle', ml: 750, tare: null, density: 1, notes: '' },
  { id: 'b700', label: '700 ml bottle', ml: 700, tare: null, density: 1, notes: '' },
  { id: 'b500', label: '500 ml bottle', ml: 500, tare: null, density: 1, notes: '' }
];

function stockKey_(outletId, kind, date, cupboard) { return [outletId, kind, date, cupboard.toLowerCase()].join('|'); }

/** All rows without their Lines (that column is big): { row, Count_Key, Outlet_ID, … }. Lines must stay the last column of SCHEMA. */
function stockHeads_() {
  var sh = sheet_('Stock_Counts'), h = headersOf_('Stock_Counts', sh), n = h.indexOf('Lines'), last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, n).getValues().map(function (v, i) { return rowObj_(h.slice(0, n), v, i + 2); });
}

/** Reads Lines of these heads. Rows near each other are read in one call. */
function stockLines_(heads) {
  var sh = sheet_('Stock_Counts'), col = headersOf_('Stock_Counts', sh).indexOf('Lines') + 1, runs = [];
  heads.slice().sort(function (a, b) { return a._row - b._row; }).forEach(function (x) {
    var run = runs[runs.length - 1];
    if (run && x._row - run[run.length - 1]._row <= 20) run.push(x); else runs.push([x]);
  });
  runs.forEach(function (run) {
    var first = run[0]._row, vals = sh.getRange(first, col, run[run.length - 1]._row - first + 1, 1).getValues();
    run.forEach(function (x) { x.lines = stockParse_(vals[x._row - first][0], x.Count_Key); });
  });
  return heads;
}

function stockParse_(s, key) {
  if (!String(s || '')) return [];
  try {
    var a = JSON.parse(String(s));
    if (Array.isArray(a)) return a;
  } catch (e) { /* below */ }
  // Never carry on with an empty list: the next save would wipe the count.
  throw new Error('Stock_Counts row ' + key + ' was changed by hand and cannot be read.');
}

/** A typed amount, or null when the box was left empty (not counted is not the same as 0). */
function stockQty_(v, label) {
  if (v === undefined || v === null || v === '') return null;
  var n = Number(v);
  if (!isFinite(n) || n < 0 || n > 1e7) fail_('VALIDATION', label + ' must be a number, 0 or more.');
  return Math.round(n * 1000) / 1000;
}

function stockLine_(l, kind, user) {
  l = l || {};
  var id = String(l.id || ''), at = Number(l.at);
  if (!/^[A-Za-z0-9-]{8,64}$/.test(id) || !(at > 0)) fail_('VALIDATION', 'This count could not be read. Update the app.');
  // A phone whose clock runs ahead must not block later corrections from other phones.
  var out = { id: id, at: Math.min(Math.round(at), Date.now()) };
  if (l.x) { out.x = 1; return out; }
  out.n = clean_(l.n).slice(0, 120);
  if (!out.n) fail_('VALIDATION', 'A line has no item name.');
  if (kind === 'EQUIP') {
    out.q = stockQty_(l.q, out.n + ': quantity');
    if (!out.q) fail_('VALIDATION', out.n + ': quantity must be 1 or more.');
    if (STOCK_CONDITIONS.indexOf(l.k) === -1) fail_('VALIDATION', out.n + ': pick the condition.');
    out.k = l.k;
  } else {
    var p = stockQty_(l.p, out.n), c = stockQty_(l.c, out.n), cu = clean_(l.cu).slice(0, 20);
    if (p === null && c === null) fail_('VALIDATION', out.n + ': type a quantity.');
    if (c !== null && !cu) fail_('VALIDATION', out.n + ' has no consumption unit.');
    // Only what is filled in: a cupboard with a few hundred items must fit in one cell.
    out.pu = clean_(l.pu).slice(0, 20);
    if (cu) out.cu = cu;
    if (p !== null) out.p = p;
    if (c !== null) out.c = c;
    var typed = {};
    Object.keys(l.i || {}).slice(0, 12).forEach(function (k) { typed[String(k).slice(0, 8)] = String(l.i[k]).slice(0, 20); });
    out.i = typed;
  }
  if (l.r) out.r = clean_(l.r).slice(0, 200);
  out.by = String(user.Name).slice(0, 40);
  return out;
}

/** Newest version of every line; at the same moment a deletion wins. */
function stockMerge_(have, add) {
  var out = have.slice(), at = {};
  out.forEach(function (l, i) { at[l.id] = i; });
  add.forEach(function (l) {
    var i = at[l.id];
    if (i === undefined) { at[l.id] = out.length; out.push(l); }
    else if (l.at > out[i].at || (l.at === out[i].at && l.x)) out[i] = l;
  });
  return out;
}

/** d: { outletId, kind: 'STOCK'|'EQUIP', date (stock only), cupboard, lines }. Safe to repeat. */
function saveStock_(d, user) {
  var kind = d.kind === 'EQUIP' ? 'EQUIP' : 'STOCK';
  var date = kind === 'EQUIP' ? '' : requireDate_(d.date);
  var cupboard = clean_(d.cupboard).replace(/\s+/g, ' ').slice(0, 40);
  if (!cupboard) fail_('VALIDATION', 'Pick a cupboard.');
  if (!Array.isArray(d.lines) || !d.lines.length || d.lines.length > 400) fail_('VALIDATION', 'Nothing to save.');
  var outlet = requireOutlet_(user, d.outletId), id = String(outlet.Outlet_ID);
  var lines = d.lines.map(function (l) { return stockLine_(l, kind, user); });
  var key = stockKey_(id, kind, date, cupboard);
  var lock = lock_();
  try {
    var head = stockHeads_().filter(function (h) { return h.Count_Key === key; })[0];
    var all = stockMerge_(head ? stockLines_([head])[0].lines : [], lines);
    var json = JSON.stringify(all);
    if (json.length > STOCK_CELL_MAX) fail_('VALIDATION', cupboard + ' has too many lines. Use a second cupboard name, for example "' + cupboard + ' B".');
    var row = { Items: all.filter(function (l) { return !l.x; }).length, Updated_At: nowStamp_(),
                Updated_By: String(user.Name) + ' (' + user.Username + ')', Lines: json };
    if (head) updateRow_('Stock_Counts', head._row, row);
    else {
      row.Count_Key = key; row.Outlet_ID = id; row.Outlet_Name = String(outlet.Outlet_Name);
      row.Kind = kind; row.Date = date; row.Cupboard = cupboard;
      appendObj_('Stock_Counts', row);
    }
  } finally {
    unlock_(lock);
  }
  return { id: '' };
}

/** One outlet's count of a date, its equipment, the cupboard names in use and the dates counted before. */
function stock_(d, user) {
  var outlet = requireOutletForRead_(user, clean_(d.outletId)), id = String(outlet.Outlet_ID);
  var date = requireDate_(d.date);
  var mine = stockHeads_().filter(function (h) { return String(h.Outlet_ID) === id && Number(h.Items) >= 0; });
  var counted = {}, names = {}, prev = '';
  mine.forEach(function (h) {
    names[h.Cupboard.toLowerCase()] = String(h.Cupboard);
    if (h.Kind !== 'STOCK' || !Number(h.Items)) return;
    counted[h.Date] = (counted[h.Date] || 0) + Number(h.Items);
    if (h.Date < date && h.Date > prev) prev = h.Date;
  });
  var need = mine.filter(function (h) { return h.Kind === 'EQUIP' || h.Date === date || (prev && h.Date === prev); });
  function shelf(h) { return { cupboard: String(h.Cupboard), updatedAt: String(h.Updated_At), updatedBy: String(h.Updated_By), lines: h.lines }; }
  stockLines_(need);
  function pick(kind, day) { return need.filter(function (h) { return h.Kind === kind && String(h.Date) === day; }).map(shelf); }
  return {
    outletId: id, outletName: String(outlet.Outlet_Name), date: date,
    shelves: pick('STOCK', date), equipment: pick('EQUIP', ''),
    // Last count: only names and what was typed per box, to start today's sheet from.
    last: prev ? { date: prev, shelves: pick('STOCK', prev).map(function (s) {
      return { cupboard: s.cupboard, items: s.lines.filter(function (l) { return !l.x; }).map(function (l) { return { n: l.n, b: (l.i || {}).b || '', s: (l.i || {}).s || '' }; }) }; }) } : null,
    cupboards: Object.keys(names).map(function (k) { return names[k]; }),
    dates: Object.keys(counted).sort().reverse().slice(0, 60).map(function (k) { return { date: k, items: counted[k] }; })
  };
}

function stockBottles_() {
  try {
    var b = JSON.parse(settings_()[STOCK_BOTTLES_KEY] || '');
    if (Array.isArray(b)) return b;
  } catch (e) { /* never saved yet */ }
  return DEFAULT_BOTTLES;
}

/** The item list (875 rows and more) is sent only when the phone's copy (sig) is out of date. */
function stockItems_(d) {
  var items = readAll_('Stock_Items').filter(function (r) { return String(r.Item); }).map(function (r) {
    return [String(r.Item), String(r.Category), String(r.Purchase_Unit), String(r.Consumption_Unit), String(r.Barcode)]; });
  var bottles = stockBottles_(), sig = textHash_(JSON.stringify([items, bottles]));
  return clean_(d.sig) === sig ? { same: true, sig: sig } : { sig: sig, items: items, bottles: bottles };
}

/** Replaces the whole item list (from Petpooja's closing stock file). Counts already saved keep their own names and units. */
function saveStockItems_(d, user) {
  var seen = {}, rows = (Array.isArray(d.items) ? d.items : []).map(function (r) {
    var x = (Array.isArray(r) ? r : []).map(function (v) { return clean_(v).slice(0, 120); });
    if (!x[0] || !x[2]) fail_('VALIDATION', 'Every item needs a name and a purchase unit' + (x[0] ? ' (' + x[0] + ').' : '.'));
    var k = x[0].toLowerCase();
    if (seen[k]) fail_('VALIDATION', x[0] + ' is in the list twice.');
    seen[k] = true;
    return { Item: x[0], Category: x[1] || '', Purchase_Unit: x[2], Consumption_Unit: x[3] || '', Barcode: x[4] || '' };
  });
  if (!rows.length || rows.length > 5000) fail_('VALIDATION', 'The item list is empty or too long.');
  var lock = lock_();
  try {
    var sh = sheet_('Stock_Items'), h = headersOf_('Stock_Items', sh), before = sh.getLastRow() - 1;
    growSheet_(sh, rows.length + 1, h.length);
    var blank = h.map(function () { return ''; });
    var vals = rows.map(function (r) { return h.map(function (k) { return r[k] === undefined ? '' : cellText_(r[k]); }); });
    while (vals.length < before) vals.push(blank);       // written in one go, so the list is never half there
    forget_('Stock_Items');
    sh.getRange(2, 1, vals.length, h.length).setNumberFormat('@').setValues(vals);
  } finally {
    unlock_(lock);
  }
  log_('INFO', 'saveStockItems', user.Username, 'Item list replaced: ' + rows.length + ' items', '');
  return stockItems_({});
}

/** Bottle sizes and empty weights, the same for all outlets. */
function saveStockBottles_(d, user) {
  var list = (Array.isArray(d.bottles) ? d.bottles : []).map(function (b, i) {
    b = b || {};
    var label = clean_(b.label).slice(0, 60), ml = Number(b.ml), density = b.density === '' || b.density === undefined ? 1 : Number(b.density);
    if (!label) fail_('VALIDATION', 'Every bottle needs a name.');
    if (!(ml > 0 && ml <= 50000)) fail_('VALIDATION', label + ': type the full size in ml.');
    if (!(density >= 0.5 && density <= 2)) fail_('VALIDATION', label + ': density must be between 0.5 and 2 g per ml.');
    return { id: /^[A-Za-z0-9-]{2,64}$/.test(String(b.id)) ? String(b.id) : 'b' + randomString_(8), label: label, ml: ml,
             tare: stockQty_(b.tare, label + ': empty weight'), density: density, notes: clean_(b.notes).slice(0, 120) };
  });
  if (!list.length || list.length > 100) fail_('VALIDATION', 'Keep at least one bottle.');
  var lock = lock_();
  try {
    var row = readAll_('Settings').filter(function (r) { return r.Key === STOCK_BOTTLES_KEY; })[0];
    if (row) updateRow_('Settings', row._row, { Value: JSON.stringify(list) });
    else appendObj_('Settings', { Key: STOCK_BOTTLES_KEY, Value: JSON.stringify(list) });
  } finally {
    unlock_(lock);
  }
  log_('INFO', 'saveStockBottles', user.Username, 'Bottle list saved: ' + list.length, '');
  return stockItems_({});
}

// ───────────────────────── imprest ─────────────────────────

/** "Paid by" choices for a voucher: the PAYMENT_MODE list (old values too) and the two built-in modes. */
function voucherPayModes_() {
  var vals = readAll_('Lists').filter(function (l) { return l.Type === 'PAYMENT_MODE'; }).map(function (l) { return String(l.Value); });
  return vals.concat(['Imprest Cash', 'Sales cash']).filter(function (v, i, a) { return v && a.indexOf(v) === i; });
}

/** "Paid by" choices when a due bill is paid: the voucher modes plus bank transfer and cheque (as in the app). */
function duePayModes_() {
  return voucherPayModes_().concat(['Bank transfer', 'Cheque']).filter(function (v, i, a) { return a.indexOf(v) === i; });
}

/** Returns the allowed spelling of v (case is ignored), or fails. */
function pickMode_(v, allowed, label) {
  var s = clean_(v).toLowerCase();
  var hit = allowed.filter(function (a) { return String(a).toLowerCase() === s; })[0];
  if (!hit) fail_('VALIDATION', label + ' must be one of: ' + allowed.join(', ') + '.');
  return hit;
}

function isImprestPaid_(v) { return IMPREST_PAYMENT_MODES.indexOf(String(v.Payment_Mode || '')) !== -1; }

function round2_(n) { return Math.round(n * 100) / 100; }

/** "2026-12" (or today's month when empty). */
function monthOf_(m) {
  var s = clean_(m) || fmtDate_(new Date()).slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(s)) fail_('VALIDATION', 'Month must look like 2026-12.');
  return s;
}

function nextMonth_(m) {
  var y = Number(m.slice(0, 4)), mo = Number(m.slice(5, 7)) + 1;
  if (mo === 13) { y++; mo = 1; }
  return y + '-' + ('0' + mo).slice(-2);
}

function prevMonth_(m) {
  var y = Number(m.slice(0, 4)), mo = Number(m.slice(5, 7)) - 1;
  if (mo === 0) { y--; mo = 12; }
  return y + '-' + ('0' + mo).slice(-2);
}

var MONTH_NAMES_ = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
  'October', 'November', 'December'];
function monthLabel_(m) { return MONTH_NAMES_[Number(m.slice(5, 7)) - 1] + ' ' + m.slice(0, 4); }

/**
 * Imprest ledger of one outlet for one month.
 *   opening  = outlet's opening imprest + every top-up before the month − every imprest-paid voucher before it
 *   received = top-ups (reimbursements) in the month
 *   spent    = vouchers in the month paid from imprest cash
 *   closing  = opening + received − spent
 *   toReimburse = imprest amount (the fixed float, e.g. 20,000) − closing: what head office pays back to refill it
 * Vouchers paid another way (UPI etc.) are listed and counted by category, but do not touch the balance.
 */
/**
 * The imprest amount (fixed float) over time, kept as JSON text in Outlets.Imprest_Amount:
 * [{"from":"2027-01","amount":25000}, …], oldest first. Before the first change it is Opening_Imprest,
 * which is also the imprest balance the outlet started with. Raising the float therefore changes
 * "to reimburse" from that month on, and never the balance or any earlier month.
 */
function imprestChanges_(outlet) {
  var raw = String(outlet.Imprest_Amount || '');
  if (!raw) return [];
  var list = JSON.parse(raw);
  if (!Array.isArray(list)) throw new Error('Outlets.Imprest_Amount of ' + outlet.Outlet_Code + ' is not a list: ' + raw);
  return list;
}

function imprestAmountFor_(outlet, month) {
  var amount = Number(outlet.Opening_Imprest) || 0;
  imprestChanges_(outlet).forEach(function (c) { if (String(c.from) <= month) amount = Number(c.amount) || 0; });
  return amount;
}

function imprestLedger_(outlet, month, data) {
  var id = String(outlet.Outlet_ID);
  var start = month + '-01', end = nextMonth_(month) + '-01';
  var opening = Number(outlet.Opening_Imprest) || 0;
  var lines = [];
  data.reimb.forEach(function (r) {
    if (String(r.Outlet_ID) !== id) return;
    var amt = Number(r.Amount_INR) || 0, date = String(r.Date);
    if (date < start) { opening += amt; return; }
    if (date >= end) return;
    lines.push({ date: date, kind: 'IN', ref: String(r.Reimb_ID), party: 'Imprest received', category: '',
                 desc: [r.Mode, r.Ref_No, r.Note].filter(String).join(' · '), mode: String(r.Mode),
                 received: amt, spent: 0, amount: amt, url: String(r.Proof_URL || ''), src: 'reimburse' });
  });
  data.vouchers.forEach(function (v) {
    if (String(v.Outlet_ID) !== id) return;
    var amt = Number(v.Amount_INR) || 0, date = String(v.Date), fromImprest = isImprestPaid_(v);
    if (date < start) { if (fromImprest) opening -= amt; return; }
    if (date >= end) return;
    lines.push({ date: date, kind: 'OUT', ref: String(v.Voucher_ID), booklet: String(v.Booklet_No || ''), party: String(v.Vendor_Name),
                 category: String(v.Category || ''), desc: String(v.Description || ''),
                 mode: String(v.Payment_Mode || 'Imprest Cash'), received: 0, spent: fromImprest ? amt : 0,
                 amount: amt, url: String(v.Voucher_Photo_URL || ''), src: 'voucher' });
  });
  // A due bill later paid in imprest cash leaves the imprest on the day it was paid.
  (data.dues || []).forEach(function (b) {
    if (String(b.Outlet_ID) !== id || b.Status !== 'PAID' || String(b.Pay_Mode || '') !== 'Imprest Cash') return;
    var amt = Number(b.Amount_INR) || 0, date = String(b.Paid_On || b.Date);
    if (date < start) { opening -= amt; return; }
    if (date >= end) return;
    lines.push({ date: date, kind: 'OUT', ref: String(b.Bill_ID), booklet: '', party: String(b.Vendor_Name), category: '',
                 desc: ['Due bill of ' + String(b.Date), b.Bill_No ? 'Bill ' + b.Bill_No : '', b.Pay_Ref, b.Note].filter(String).join(' · '),
                 mode: 'Imprest Cash', received: 0, spent: amt, amount: amt, url: String(b.Bill_Photo_URL || ''), src: 'dueBill' });
  });
  lines.sort(function (a, b) {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    if (a.kind !== b.kind) return a.kind === 'IN' ? -1 : 1;      // money in first on the same day
    return a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0;
  });
  var bal = opening, received = 0, spent = 0, otherPaid = 0, byCategory = {};
  lines.forEach(function (l) {
    bal += l.received - l.spent;
    l.balance = round2_(bal);
    received += l.received;
    spent += l.spent;
    if (l.kind === 'OUT') {
      if (!l.spent) otherPaid += l.amount;
      var c = l.category || l.party || 'Other';
      byCategory[c] = round2_((byCategory[c] || 0) + l.amount);
    }
  });
  return {
    outletId: id, outletName: String(outlet.Outlet_Name), outletCode: String(outlet.Outlet_Code),
    area: String(outlet.Area || ''), month: month, monthLabel: monthLabel_(month),
    imprestAmount: round2_(imprestAmountFor_(outlet, month)),
    toReimburse: round2_(imprestAmountFor_(outlet, month) - bal),
    opening: round2_(opening), received: round2_(received), spent: round2_(spent),
    otherPaid: round2_(otherPaid), closing: round2_(bal), lines: lines, byCategory: byCategory,
    expenseFrom: expenseFrom_(outlet),
    banking: bankingLedger_(outlet, month, data)
  };
}

function imprestData_() {
  return { vouchers: liveAll_('Vouchers'), reimb: liveAll_('Imprest_Reimbursements'), daily: liveAll_('Daily_Cash'),
           dues: liveAll_('Due_Bills'),
           platformRows: readAll_('Lists').filter(function (l) { return l.Type === 'PLATFORM' && isTrue_(l.Active); }) };
}

/**
 * Platforms one cafe sells through: its own list when the admin has set one (Lists rows with
 * its Outlet_ID), otherwise the common list. The app does the same in platformsFor().
 */
function platformsFor_(rows, outletId) {
  var mine = rows.filter(function (l) { return String(l.Outlet_ID || '') === String(outletId); });
  var use = mine.length ? mine : rows.filter(function (l) { return !String(l.Outlet_ID || ''); });
  return use.map(function (l) { return String(l.Value); }).filter(function (v, i, a) { return a.indexOf(v) === i; });
}

/**
 * Banking sheet for one outlet and month.
 *   Cash:      banking due = opening due + cash collected − expenses paid from sales cash
 *                            − deposited in bank − cash given to refill the imprest
 *   Platforms: sales per platform (the cafe's own list, see platformsFor_), per day and for the month.
 *   Total sales of a day = cash collected + every platform's sales.
 */
function bankingLedger_(outlet, month, data) {
  var id = String(outlet.Outlet_ID);
  var start = month + '-01', end = nextMonth_(month) + '-01';
  var opening = Number(outlet.Opening_Banking_Due) || 0;
  var days = {}, plat = {};
  function day(date) { return days[date] = days[date] || { date: date, collected: 0, expenses: 0, deposit: 0, toImprest: 0, sales: {} }; }
  function P(name) { return plat[name] = plat[name] || { name: name, sales: 0 }; }
  (data.daily || []).forEach(function (r) {
    if (String(r.Outlet_ID) !== id) return;
    var date = String(r.Date), c = Number(r.Cash_Added_For_Banking) || 0, dep = Number(r.Deposit) || 0;
    var ex = Number(r.Cash_Expenses) || 0;
    var ps = parsePlatforms_(r.Platform_Sales);
    if (date >= end) return;
    if (date < start) { opening += c - ex - dep; return; }
    var x = day(date); x.collected += c; x.expenses += ex; x.deposit += dep;
    Object.keys(ps).forEach(function (k) { var n = Number(ps[k]) || 0; x.sales[k] = (x.sales[k] || 0) + n; P(k).sales += n; });
  });
  data.reimb.forEach(function (r) {
    if (String(r.Outlet_ID) !== id || String(r.Mode) !== CAFE_CASH_MODE) return;
    var date = String(r.Date), amt = Number(r.Amount_INR) || 0;
    if (date < start) { opening -= amt; return; }
    if (date >= end) return;
    day(date).toImprest += amt;
  });
  // The cafe's platforms first, in list order (shown even with no sales yet); any other name
  // that has sales this month (e.g. a platform removed later) after them.
  var listed = platformsFor_(data.platformRows || [], id);
  var names = listed.concat(Object.keys(plat).filter(function (n) { return listed.indexOf(n) === -1; }).sort());
  var due = opening, collected = 0, expenses = 0, deposited = 0, toImprest = 0, totalSales = 0;
  var list = Object.keys(days).sort().map(function (k) {
    var x = days[k];
    due += x.collected - x.expenses - x.deposit - x.toImprest;
    collected += x.collected; expenses += x.expenses; deposited += x.deposit; toImprest += x.toImprest;
    var s = x.collected, sales = {};
    Object.keys(x.sales).forEach(function (n) { s += x.sales[n]; sales[n] = round2_(x.sales[n]); });
    totalSales += s;
    return { date: x.date, collected: round2_(x.collected), expenses: round2_(x.expenses), deposit: round2_(x.deposit),
             toImprest: round2_(x.toImprest), due: round2_(due), sales: sales, totalSales: round2_(s) };
  });
  var platforms = names.map(function (n) { return { name: n, sales: round2_(plat[n] ? plat[n].sales : 0) }; });
  return { opening: round2_(opening), collected: round2_(collected), expenses: round2_(expenses), deposited: round2_(deposited),
           toImprest: round2_(toImprest), closing: round2_(due), days: list,
           platforms: platforms, platformNames: names,
           platformSales: round2_(totalSales - collected), totalSales: round2_(totalSales) };
}

/** App: one outlet's imprest for a month. */
function imprest_(d, user) {
  var outlet = requireOutletForRead_(user, d.outletId);
  return imprestLedger_(outlet, monthOf_(d.month), imprestData_());
}

// ── imprest register spreadsheet (one tab per outlet per month, like the paper register) ──

function imprestBook_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('IMPREST_BOOK_ID');
  if (id) {
    try {
      return SpreadsheetApp.openById(id);
    } catch (e) {
      log_('WARN', 'imprestSheets', '', 'Imprest register file ' + id + ' could not be opened (deleted?). Making a new one.', String(e));
    }
  }
  var book = SpreadsheetApp.create(APP_NAME + ' — Imprest Registers');
  props.setProperty('IMPREST_BOOK_ID', book.getId());
  return book;
}

function companyName_() {
  var row = readAll_('Settings').filter(function (s) { return s.Key === 'Company_Name'; })[0];
  return row && String(row.Value) ? String(row.Value) : '';
}

/** Writes (or rewrites) the tab "<CODE> <yyyy-MM>" for one ledger. Returns the sheet. */
function writeImprestSheet_(book, L, company) {
  var name = L.outletCode + ' ' + L.month;
  var sh = book.getSheetByName(name) || book.insertSheet(name);
  sh.clear();
  var cats = Object.keys(L.byCategory).sort();
  var head = ['Date', 'Voucher / Booklet no.', 'Vendor / Received', 'Description', 'Paid by',
              'Imprest received', 'Expense from imprest', 'Imprest balance']
    .concat(cats.map(function (c) { return c.toUpperCase(); })).concat(['Photo / proof']);
  var imprestOn = L.expenseFrom !== 'SALES_CASH';     // sales-cash cafes get only the banking sheet
  if (!imprestOn) head = ['Date', 'Ref', 'Party', 'Description', 'Paid by', '', '', ''];
  var PN0 = (L.banking.platformNames || []).length;
  var W = Math.max(head.length, 7 + PN0);            // the banking sheet below can be wider than the register
  var NUM_FROM = 6;                                   // first money column (1-based)
  function pad(a) { while (a.length < W) a.push(''); return a.slice(0, W); }

  var rows = [];
  rows.push(pad([(company ? company.toUpperCase() + ' — ' : '') + (imprestOn ? 'PETTY EXPENSE, IMPREST & BANKING REGISTER' : 'BANKING REGISTER (expenses paid from sales cash)')]));
  rows.push(pad(['Branch', L.outletName, '', 'Area', L.area, '', 'Month', L.monthLabel]));
  var bankHead, bankTotal, totalRow = 0, firstData = 0;
  if (imprestOn) {
  rows.push(pad(['Imprest amount (fixed)', '', '', '', '', '', '', L.imprestAmount]));
  rows.push(pad(['Opening imprest balance', '', '', '', '', '', '', L.opening]));
  rows.push(pad(head));
  firstData = rows.length + 1;
  rows.push(pad(['', '', 'Opening balance', '', '', '', '', L.opening]));
  L.lines.forEach(function (l) {
    var r = [l.date, l.ref + (l.booklet ? ' / ' + l.booklet : ''), l.party, l.desc, l.kind === 'IN' ? '' : l.mode,
             l.received || '', l.spent || '', l.balance];
    cats.forEach(function (c) { r.push(l.kind === 'OUT' && (l.category || l.party || 'Other') === c ? l.amount : ''); });
    r.push(l.url);
    rows.push(pad(r));
  });
  totalRow = rows.length + 1;
  var tot = ['TOTAL', '', '', '', '', L.received, L.spent, L.closing];
  cats.forEach(function (c) { tot.push(L.byCategory[c]); });
  rows.push(pad(tot));
  rows.push(pad([]));
  rows.push(pad(['Closing imprest balance', '', '', '', '', '', '', L.closing]));
  rows.push(pad(['To reimburse (imprest amount − closing balance)', '', '', '', '', '', '', L.toReimburse]));
  rows.push(pad(['Paid by other modes (UPI etc. — not from imprest)', '', '', '', '', '', '', L.otherPaid]));
  rows.push(pad([]));
  }
  // Banking: cafe sales cash collected, expenses paid from it, deposited, used for imprest,
  // still due to the bank; then each platform's sales.
  var B = L.banking;
  var PN = B.platformNames || [];
  bankHead = rows.length + 1;
  rows.push(pad(['BANKING SHEET (date wise)', 'Cash collected', 'Expenses (cash)', 'Deposited in bank', 'Used for imprest', 'Cash banking due']
    .concat(PN.map(function (n) { return n + ' sales'; })).concat(['Total sales'])));
  rows.push(pad(['Opening', '', '', '', '', B.opening]));
  B.days.forEach(function (x) {
    rows.push(pad([x.date, x.collected || '', x.expenses || '', x.deposit || '', x.toImprest || '', x.due]
      .concat(PN.map(function (n) { return x.sales[n] || ''; })).concat([x.totalSales || ''])));
  });
  bankTotal = rows.length + 1;
  rows.push(pad(['TOTAL', B.collected, B.expenses, B.deposited, B.toImprest, B.closing]
    .concat(B.platforms.map(function (p) { return p.sales; })).concat([B.totalSales])));
  rows.push(pad([]));
  rows.push(pad(['Prepared by', '', '', 'Checked by', '', '', 'Approved by']));
  rows.push(pad(['Generated ' + nowStamp_() + ' by ' + APP_NAME]));
  growSheet_(sh, rows.length, W);      // one column per expense head: easily more than the 26 of a new tab

  // Text first so Sheets never turns dates or "54460" into something else. Column B is text only above the
  // banking sheet (voucher / booklet numbers); in the banking sheet it holds "Cash collected" amounts, which
  // must stay numbers, so there only column A (dates) is text.
  if (bankHead > 1) sh.getRange(1, 1, bankHead - 1, 2).setNumberFormat('@');
  sh.getRange(bankHead, 1, rows.length - bankHead + 1, 1).setNumberFormat('@');
  sh.getRange(1, 1, rows.length, W).setValues(rows.map(function (r) { return r.map(cellText_); }));
  sh.getRange(1, 1).setFontWeight('bold').setFontSize(14);
  sh.getRange(2, 1, imprestOn ? 3 : 1, W).setFontWeight('bold');
  if (imprestOn) {
    sh.getRange(firstData, NUM_FROM, totalRow - firstData + 1, W - NUM_FROM).setNumberFormat('#,##0.00');
    sh.getRange(3, 8, 2, 1).setNumberFormat('#,##0.00');
    sh.getRange(totalRow + 2, 8, 3, 1).setNumberFormat('#,##0.00');
    sh.getRange(5, 1, 1, W).setFontWeight('bold').setBackground('#0f172a').setFontColor('#ffffff').setWrap(true);
    sh.getRange(totalRow, 1, 1, W).setFontWeight('bold').setBackground('#fde68a');
    sh.getRange(totalRow + 2, 1, 2, W).setFontWeight('bold');
  }
  var BW = 7 + PN.length;
  sh.getRange(bankHead + 1, 2, bankTotal - bankHead, BW - 1).setNumberFormat('#,##0.00');
  sh.getRange(bankHead, 1, 1, BW).setFontWeight('bold').setBackground('#0f172a').setFontColor('#ffffff').setWrap(true);
  sh.getRange(bankTotal, 1, 1, BW).setFontWeight('bold').setBackground('#bfdbfe');
  sh.setFrozenRows(imprestOn ? 5 : bankHead);
  sh.setColumnWidths(1, 2, 110);
  sh.setColumnWidth(3, 170);
  sh.setColumnWidth(4, 200);
  sh.setColumnWidths(5, W - 5, 110);
  return sh;
}

/**
 * Rebuilds the register tabs for these outlets and month. Returns { url, sheets }.
 * The daily job passes job = { until, failed: [] }: past that time the rest is left for the next run,
 * and one outlet's error does not stop the others.
 */
function buildImprestSheets_(outlets, month, data, job) {
  var book = imprestBook_();
  var company = companyName_();
  var first = null, names = [];
  outlets.forEach(function (o) {
    var sh;
    if (!job) {
      sh = writeImprestSheet_(book, imprestLedger_(o, month, data), company);
    } else {
      if (Date.now() > job.until) { job.failed.push(o.Outlet_Code + ' ' + month + ': not enough time'); return; }
      try {
        sh = writeImprestSheet_(book, imprestLedger_(o, month, data), company);
      } catch (e) {
        job.failed.push(o.Outlet_Code + ' ' + month + ': ' + e.message);
        return;
      }
    }
    if (!first) first = sh;
    names.push(sh.getName());
  });
  var blank = book.getSheetByName('Sheet1');
  if (blank && book.getSheets().length > 1) book.deleteSheet(blank);
  SpreadsheetApp.flush();
  return { url: book.getUrl() + (first ? '#gid=' + first.getSheetId() : ''), sheets: names };
}

/** App button: build the register for one outlet (or ALL the user can see) and month. */
function buildImprestSheet_(d, user) {
  var month = monthOf_(d.month);
  var outlets;
  if (d.outletId === 'ALL') {
    outlets = readAll_('Outlets').filter(function (o) { return isTrue_(o.Active) && canAccessOutlet_(user, o.Outlet_ID); });
    if (!outlets.length) fail_('VALIDATION', 'No outlets to build.');
  } else {
    outlets = [requireOutletForRead_(user, d.outletId)];
  }
  var res = buildImprestSheets_(outlets, month, imprestData_());
  log_('INFO', 'buildImprestSheet', user.Username, 'Built ' + res.sheets.join(', '), '');
  return res;
}

/**
 * Runs every morning from the report trigger: keeps this month's register (and last
 * month's, during the first 5 days) up to date for every active outlet.
 */
function refreshImprestSheets(until) {
  var outlets = readAll_('Outlets').filter(function (o) { return isTrue_(o.Active); });
  if (!outlets.length) return null;
  var month = fmtDate_(new Date()).slice(0, 7);
  var day = Number(fmtDate_(new Date()).slice(8, 10));
  // A different outlet goes first each day, so if time ever runs out it is not always the same ones that wait.
  var turn = day % outlets.length;
  outlets = outlets.slice(turn).concat(outlets.slice(0, turn));
  var data = imprestData_();
  var job = { until: typeof until === 'number' ? until : Date.now() + JOB_BUDGET_MS, failed: [] };
  var res = buildImprestSheets_(outlets, month, data, job);
  if (day <= 5) buildImprestSheets_(outlets, prevMonth_(month), data, job);
  log_('INFO', 'imprestSheets', '', 'Imprest registers refreshed for ' + month, res.sheets.join(', '));
  if (job.failed.length) throw new Error(job.failed.length + ' register(s) not refreshed: ' + job.failed.join('; '));
  return res;
}

// ───────────────────────── email reports ─────────────────────────

/** Any user can set their own email and how often they want the report. */
function saveMyReports_(d, user) {
  var patch = { Email: checkEmail_(d.email), Report_Frequency: checkFrequency_(d.reportFrequency) };
  updateUser_(user.User_ID, patch);
  user.Email = patch.Email;
  user.Report_Frequency = patch.Report_Frequency;
  return userInfo_(user);
}

function checkEmail_(v) {
  var e = clean_(v).toLowerCase();
  if (e && !/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(e)) fail_('VALIDATION', 'Email address looks wrong.');
  return e;
}

function checkFrequency_(v) {
  var f = clean_(v || 'OFF').toUpperCase();
  if (FREQUENCIES.indexOf(f) === -1) fail_('VALIDATION', 'Pick a report frequency.');
  return f;
}

function installReportTrigger_() {
  var exists = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'sendScheduledReports'; });
  if (!exists) ScriptApp.newTrigger('sendScheduledReports').timeBased().everyDays(1).atHour(REPORT_HOUR).inTimezone(TZ).create();
}

/** Runs every morning (trigger made by setup). Sends each user the report they asked for. */
function sendScheduledReports() {
  var started = Date.now();
  resetMemo_(true);
  try {
    if (isConfigured_()) ensureSchema_();
    // The emails go first: they are quick, and a slow register refresh must not use up their time.
    jobStep_('reports', 'Email reports failed', sendDueReports_);
    jobStep_('imprestSheets', 'Imprest sheet refresh failed', function () { refreshImprestSheets(started + JOB_BUDGET_MS); });
    jobStep_('cleanup', 'Daily clean-up failed', function () { trimLogs_(); trimPdfKeys_(); });
  } finally {
    resetMemo_(false);
  }
}

/** One step of the daily job: an error is logged and mailed, and the next step still runs. */
function jobStep_(action, label, fn) {
  try {
    fn();
  } catch (e) {
    log_('ERROR', action, '', label + ': ' + e.message, String(e.stack || e));
    notifyOwner_(action, label + ': ' + e.message, String(e.stack || e));
  }
}

function sendDueReports_() {
  var now = new Date();
  var dow = Utilities.formatDate(now, TZ, 'u');   // 1 = Monday
  var dom = Utilities.formatDate(now, TZ, 'd');
  var todayStr = fmtDate_(now);
  var sent = [], failed = [];
  readAll_('Users').forEach(function (u) {
    var f = String(u.Report_Frequency || 'OFF');
    if (!u.Email || !isTrue_(u.Active) || f === 'OFF') return;
    if (f === 'WEEKLY' && dow !== '1') return;
    if (f === 'MONTHLY' && dom !== '1') return;
    if (String(u.Last_Report_Sent).slice(0, 10) === todayStr) return;   // never twice a day
    try {
      sendReportTo_(u, f);
      updateUser_(u.User_ID, { Last_Report_Sent: nowStamp_() });
      sent.push(u.Username);
    } catch (e) {
      failed.push(u.Username + ': ' + e.message);
    }
  });
  log_(failed.length ? 'ERROR' : 'INFO', 'reports', '', 'Reports sent: ' + sent.length + ', failed: ' + failed.length, failed.join('\n'));
  if (failed.length) notifyOwner_('reports', failed.length + ' report emails failed', failed.join('\n'));
}

/**
 * Keeps the Logs sheet from growing for ever: above MAX_LOG_ROWS the oldest rows go, down to about
 * KEEP_LOG_ROWS. Corrections and cancellations (EDIT, CANCEL) are the audit trail and always stay.
 */
function trimLogs_() {
  var sh = sheet_('Logs');
  var last = sh.getLastRow();
  if (last - 1 <= MAX_LOG_ROWS) return 0;
  var levels = sh.getRange(2, headersOf_('Logs', sh).indexOf('Level') + 1, last - 1, 1).getValues();
  var left = last - 1 - KEEP_LOG_ROWS, runs = [], removed = 0;
  for (var i = 0; i < levels.length && left > 0; i++) {
    if (/^(EDIT|CANCEL)$/.test(String(levels[i][0]))) continue;
    var run = runs[runs.length - 1];
    if (run && run.row + run.n === i + 2) run.n++;
    else if (runs.length < 300) runs.push({ row: i + 2, n: 1 });     // each run is one call; the rest goes tomorrow
    else break;
    left--;
  }
  forget_('Logs');
  runs.reverse().forEach(function (r) { sh.deleteRows(r.row, r.n); removed += r.n; });   // from the bottom: rows above keep their numbers
  log_('INFO', 'cleanup', '', 'Removed ' + removed + ' old log rows', '');
  return removed;
}

/**
 * PDFs used to be remembered in Script Properties (pdf_…, pdfmeta_…); now PDF_Log does that. Those hold 500 KB
 * in all, shared with the entry counters (seq_…): if they filled up, no entry could be saved. Removes the old
 * ones, a minute's worth a day until none are left. The PDFs stay in Drive.
 */
function trimPdfKeys_() {
  var props = PropertiesService.getScriptProperties(), until = Date.now() + 60000, removed = 0;
  props.getKeys().filter(function (k) { return /^pdf(meta)?_/.test(k); }).forEach(function (k) {
    if (Date.now() > until) return;
    props.deleteProperty(k);
    removed++;
  });
  return removed;
}

/** "Send me a test report now" button in the app. */
function sendTestReport_(d, user) {
  if (!user.Email) fail_('VALIDATION', 'Save your email address first.');
  var f = String(user.Report_Frequency || 'OFF');
  sendReportTo_(user, f === 'OFF' ? 'WEEKLY' : f);
  return { sentTo: String(user.Email) };
}

function reportPeriod_(freq) {
  var end = new Date(Date.now() - 86400000);                       // yesterday
  var days = freq === 'DAILY' ? 1 : freq === 'WEEKLY' ? 7 : 0;
  var start;
  if (freq === 'MONTHLY') {
    var y = Number(Utilities.formatDate(end, TZ, 'yyyy')), m = Number(Utilities.formatDate(end, TZ, 'M'));
    start = y + '-' + ('0' + m).slice(-2) + '-01';                   // the month that just ended
  } else {
    start = fmtDate_(new Date(end.getTime() - (days - 1) * 86400000));
  }
  return { from: start, to: fmtDate_(end) };
}

function sendReportTo_(u, freq) {
  var period = reportPeriod_(freq);
  var outlets = readAll_('Outlets').filter(function (o) { return canAccessOutlet_(u, o.Outlet_ID) && isTrue_(o.Active); });
  var vouchers = liveAll_('Vouchers'), dues = liveAll_('Due_Bills'), cash = liveAll_('Daily_Cash');
  function inPeriod(r) { return String(r.Date) >= period.from && String(r.Date) <= period.to; }
  function money(n) { return '₹' + Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 }); }
  function td(v, right) { return '<td style="padding:6px 10px;border-bottom:1px solid #e2e8f0;' + (right ? 'text-align:right' : '') + '">' + v + '</td>'; }
  var days = Math.round((new Date(period.to) - new Date(period.from)) / 86400000) + 1;

  var grand = 0, rows = '', catTotals = {};
  outlets.forEach(function (o) {
    var id = String(o.Outlet_ID);
    var v = vouchers.filter(function (r) { return String(r.Outlet_ID) === id && inPeriod(r); });
    var total = v.reduce(function (s, r) { return s + Number(r.Amount_INR || 0); }, 0);
    v.forEach(function (r) { var c = r.Category || r.Vendor_Name || 'Other'; catTotals[c] = (catTotals[c] || 0) + Number(r.Amount_INR || 0); });
    var due = dues.filter(function (r) { return String(r.Outlet_ID) === id && r.Status === 'DUE'; });
    var dueTotal = due.reduce(function (s, r) { return s + Number(r.Amount_INR || 0); }, 0);
    var cashDays = cash.filter(function (r) { return String(r.Outlet_ID) === id && inPeriod(r); }).length;
    grand += total;
    rows += '<tr>' + td(htmlEsc_(o.Outlet_Name)) + td(v.length, true) + td(money(total), true) + td(money(dueTotal) + ' (' + due.length + ')', true) +
            td(cashDays + ' / ' + days, true) + '</tr>';
  });
  var cats = Object.keys(catTotals).sort(function (a, b) { return catTotals[b] - catTotals[a]; });
  var catRows = cats.map(function (c) { return '<tr>' + td(htmlEsc_(c)) + td(money(catTotals[c]), true) + '</tr>'; }).join('');
  var label = { DAILY: 'Daily', WEEKLY: 'Weekly', MONTHLY: 'Monthly' }[freq];
  var range = period.from === period.to ? period.from : period.from + ' to ' + period.to;
  var th = function (t) { return '<th style="text-align:left;padding:6px 10px;background:#0f172a;color:#fff">' + t + '</th>'; };
  var html = '<div style="font-family:Arial,sans-serif;color:#0f172a;max-width:680px">' +
    '<h2 style="margin:0 0 4px">' + label + ' petty cash report</h2><p style="color:#64748b;margin:0 0 16px">' + range + ' · for ' + htmlEsc_(u.Name) + '</p>' +
    '<p style="font-size:18px"><b>Total petty expense: ' + money(grand) + '</b></p>' +
    '<table style="border-collapse:collapse;width:100%;font-size:14px"><tr>' + th('Outlet') + th('Vouchers') + th('Amount') + th('Due now') + th('Daily cash days') + '</tr>' +
    (rows || '<tr>' + td('No outlets') + '</tr>') + '</table>' +
    (catRows ? '<h3 style="margin:20px 0 6px">By expense head</h3><table style="border-collapse:collapse;width:100%;font-size:14px">' + catRows + '</table>' : '') +
    '<p style="color:#64748b;font-size:12px;margin-top:20px">' + APP_NAME + ' · change how often you get this in the app: More → Email reports.</p></div>';
  MailApp.sendEmail({ to: String(u.Email), subject: APP_NAME + ' — ' + label + ' report ' + range, htmlBody: html,
                      body: label + ' petty cash report ' + range + '. Total: ' + money(grand) + '. Open in an email app that shows HTML for the full table.' });
}

// ───────────────────────── logging & alerts ─────────────────────────

function log_(level, action, user, message, details) {
  try {
    appendObj_('Logs', { Timestamp: nowStamp_(), Level: level, Action: action, User: user || '',
                         Message: String(message).slice(0, 500), Details: String(details || '').slice(0, 2000) });
    return true;
  } catch (e) {
    console.error('Could not write to Logs: ' + e);
    return false;
  }
}

var CLIENT_ERRORS_PER_HOUR = 60;

/**
 * Crashes and errors the phones noticed: items [{at, kind, message, stack, route, version, ua, mem}].
 * Written to Logs with level CLIENT, no email. At most 20 at once and CLIENT_ERRORS_PER_HOUR per user;
 * more than that is dropped, and the phone need not send it again.
 */
function clientError_(d, user) {
  var items = (Array.isArray(d.items) ? d.items : []).slice(0, 20).filter(function (x) { return x && typeof x === 'object'; });
  var cache = CacheService.getScriptCache();
  var key = 'cerr_' + user.User_ID + '_' + Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH');
  var used = Number(cache.get(key) || 0);
  items = items.slice(0, Math.max(0, CLIENT_ERRORS_PER_HOUR - used));
  if (!items.length) return { saved: 0 };
  cache.put(key, String(used + items.length), 3600);
  function cut(v, n) { return clean_(v && typeof v === 'object' ? JSON.stringify(v) : v).slice(0, n); }
  var saved = items.filter(function (x) {
    return log_('CLIENT', cut(x.kind, 40) || 'error', user.Username, cut(x.message, 300) || '(no message)',
      ['at ' + cut(x.at, 40), 'screen ' + cut(x.route, 100), 'version ' + cut(x.version, 40), 'mem ' + cut(x.mem, 60),
       'phone ' + cut(x.ua, 250), String(x.stack || '').slice(0, 1200)].join('\n'));
  });
  return { saved: saved.length };
}

/** Emails the owner on unexpected server errors, at most once per action per 30 minutes. */
function notifyOwner_(action, message, detail) {
  try {
    var cache = CacheService.getScriptCache();
    var key = 'mail_' + action;
    if (cache.get(key)) return;
    cache.put(key, '1', 1800);
    var row = readAll_('Settings').filter(function (s) { return s.Key === 'Notification_Email'; })[0];
    var to = row && String(row.Value);
    if (!to) return;
    MailApp.sendEmail(to, APP_NAME + ' — server error in ' + action,
      message + '\n\n' + detail + '\n\nTime: ' + nowStamp_() + '\nSee the Logs tab of the database spreadsheet.');
  } catch (e) {
    console.error('Could not send alert: ' + e);
  }
}

// ───────────────────────── helpers ─────────────────────────

function clean_(v) { return v === undefined || v === null ? '' : String(v).trim().slice(0, 500); }

function isTrue_(v) { return v === true || String(v).toUpperCase() === 'TRUE'; }

function requireDate_(v) {
  var s = clean_(v);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) fail_('VALIDATION', 'Date must look like 2026-12-31.');
  // 2026-02-31 passes the check above; an impossible month would never show in any month's sheet.
  var t = new Date(s + 'T00:00:00Z');
  if (isNaN(t.getTime()) || t.toISOString().slice(0, 10) !== s) fail_('VALIDATION', 'There is no such date: ' + s + '.');
  var today = fmtDate_(new Date());
  if (s > today) fail_('VALIDATION', 'Date cannot be in the future.');
  return s;
}

function requireAmount_(v) {
  var n = Number(v);
  if (!isFinite(n) || n <= 0) fail_('VALIDATION', 'Amount must be more than 0.');
  if (n > 1000000) fail_('VALIDATION', 'Amount looks too large. Check it.');
  return Math.round(n * 100) / 100;
}

/** A money box that must be filled in: a number, 0 or more. Empty or not a number → VALIDATION. */
function requireFilledMoney_(v, label) {
  if (clean_(v) === '') fail_('VALIDATION', label + ' is empty. Type the amount (0 if none).');
  return requireNumber_(v, label);
}

function requireNumber_(v, label) {
  var n = Number(v === '' || v === undefined || v === null ? 0 : v);
  if (!isFinite(n) || n < 0) fail_('VALIDATION', label + ' must be 0 or more.');
  return Math.round(n * 100) / 100;
}

function fmtDate_(d) { return Utilities.formatDate(d, TZ, 'yyyy-MM-dd'); }

function nowStamp_() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss'); }

function randomString_(len) {
  var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  var out = '';
  while (out.length < len) {
    var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, Utilities.getUuid() + Math.random());
    for (var i = 0; i < bytes.length && out.length < len; i++) out += chars.charAt((bytes[i] + 256) % chars.length);
  }
  return out;
}
