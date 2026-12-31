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
  Settings:   ['Key', 'Value'],
  Logs:       ['Timestamp', 'Level', 'Action', 'User', 'Message', 'Details']
};

// Columns kept as plain text so Sheets never turns "2026-12-07" or "00123" into something else.
var TEXT_COLUMNS = ['Outlet_ID', 'Outlet_Code', 'User_ID', 'Username', 'Outlet_IDs', 'Value', 'Voucher_ID',
  'Client_ID', 'Date', 'Bill_Ref_No', 'Bill_ID', 'Bill_No', 'Entry_ID', 'Reimb_ID', 'Ref_No', 'Booklet_No', 'Key', 'Created_On_Device',
  'Synced_At', 'Paid_On', 'Created_At', 'Last_Login', 'Timestamp', 'Last_Report_Sent',
  'Pay_Ref', 'Platform_Sales', 'Cancelled', 'Expense_From', 'Imprest_Amount'];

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
  try {
    if (!isConfigured_()) fail_('NOT_CONFIGURED', 'Server is not set up yet. Run setup() in the Apps Script editor.');
    var body;
    try {
      body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    } catch (parseErr) {
      fail_('BAD_REQUEST', 'Request was not valid JSON.');
    }
    action = String(body.action || '');
    var handler = ACTIONS[action];
    if (!handler) fail_('BAD_REQUEST', 'Unknown action: ' + action);

    var user = null;
    if (handler.auth !== false) {
      user = authenticate_(body.token);
      who = user.Username;
      if (handler.roles && handler.roles.indexOf(user.Role) === -1) {
        fail_('FORBIDDEN', 'Your role (' + user.Role + ') cannot do this.');
      }
    }
    var data = handler.fn(body.data || {}, user);
    return json_({ ok: true, data: data });
  } catch (err) {
    if (err instanceof UserError) {
      if (err.code !== 'AUTH') log_('WARN', action, who, err.message, '');
      return json_({ ok: false, code: err.code, error: err.message });
    }
    // Unexpected: log, alert the owner, tell the phone to retry later.
    var detail = (err && err.stack) ? String(err.stack) : String(err);
    log_('ERROR', action, who, String(err && err.message || err), detail);
    notifyOwner_(action, String(err && err.message || err), detail);
    return json_({ ok: false, code: 'SERVER', error: 'Server error: ' + String(err && err.message || err) });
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
  imprest:          { fn: imprest_ },
  buildImprestSheet: { fn: buildImprestSheet_, roles: ['ADMIN', 'MANAGER'] },
  history:          { fn: history_ },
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
  var p = PropertiesService.getScriptProperties();
  return !!(p.getProperty('DB_ID') && p.getProperty('PHOTO_FOLDER_ID') && p.getProperty('TOKEN_SECRET'));
}

function ensureSheet_(db, name) {
  var headers = SCHEMA[name];
  var sh = db.getSheetByName(name) || db.insertSheet(name);
  var lastCol = sh.getLastColumn();
  var existing = lastCol > 0 ? sh.getRange(1, 1, 1, lastCol).getValues()[0].map(String) : [];
  if (existing.filter(String).length === 0) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  } else {
    // Add any column a newer version of this script expects, at the end. Never reorder or delete.
    var missing = headers.filter(function (h) { return existing.indexOf(h) === -1; });
    if (missing.length) sh.getRange(1, existing.length + 1, 1, missing.length).setValues([missing]).setFontWeight('bold');
  }
  var all = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
  all.forEach(function (h, i) {
    if (TEXT_COLUMNS.indexOf(h) !== -1) sh.getRange(2, i + 1, sh.getMaxRows() - 1, 1).setNumberFormat('@');
  });
  return sh;
}

// ───────────────────────── tiny table layer ─────────────────────────

var DB_CACHE_ = null;
function db_() {
  if (!DB_CACHE_) DB_CACHE_ = SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty('DB_ID'));
  return DB_CACHE_;
}

function sheet_(name) {
  var sh = db_().getSheetByName(name);
  if (!sh) throw new Error('Sheet "' + name + '" is missing. Run setup() again.');
  return sh;
}

function headers_(sh) {
  return sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
}

/** All rows as objects. Each object gets _row = its sheet row number. */
function readAll_(name) {
  var sh = sheet_(name);
  var last = sh.getLastRow();
  if (last < 2) return [];
  var h = headers_(sh);
  var values = sh.getRange(2, 1, last - 1, h.length).getValues();
  var out = [];
  for (var i = 0; i < values.length; i++) {
    var o = { _row: i + 2 };
    for (var j = 0; j < h.length; j++) o[h[j]] = values[i][j] instanceof Date ? fmtDate_(values[i][j]) : unquote_(values[i][j]);
    out.push(o);
  }
  return out;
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
  var h = headers_(sh);
  sh.appendRow(h.map(function (k) { return obj[k] === undefined || obj[k] === null ? '' : cellText_(obj[k]); }));
}

function updateRow_(name, row, patch) {
  var sh = sheet_(name);
  var h = headers_(sh);
  var range = sh.getRange(row, 1, 1, h.length);
  var cur = range.getValues()[0];
  h.forEach(function (k, i) { if (patch[k] !== undefined) cur[i] = patch[k]; });
  // The whole row is written back, so old cells need the same protection as the new ones.
  range.setValues([cur.map(cellText_)]);
}

/** Returns the existing record for this Client_ID, or null. */
function findByClientId_(name, clientId) {
  var sh = sheet_(name);
  var last = sh.getLastRow();
  if (last < 2) return null;
  var h = headers_(sh);
  var col = h.indexOf('Client_ID') + 1;
  var ids = sh.getRange(2, col, last - 1, 1).getValues();
  for (var i = ids.length - 1; i >= 0; i--) {
    if (String(ids[i][0]) === clientId) {
      var row = sh.getRange(i + 2, 1, 1, h.length).getValues()[0];
      var o = { _row: i + 2 };
      h.forEach(function (k, j) { o[k] = row[j] instanceof Date ? fmtDate_(row[j]) : unquote_(row[j]); });
      return o;
    }
  }
  return null;
}

// ───────────────────────── auth ─────────────────────────

function login_(d) {
  var username = String(d.username || '').trim().toLowerCase();
  var password = String(d.password || '');
  if (!username || !password) fail_('VALIDATION', 'Enter username and password.');

  var cache = CacheService.getScriptCache();
  var failKey = 'fails_' + username;
  var fails = Number(cache.get(failKey) || 0);
  if (fails >= MAX_LOGIN_FAILS) fail_('LOCKED', 'Too many wrong attempts. Try again in ' + LOCK_MINUTES + ' minutes.');

  var user = readAll_('Users').filter(function (u) { return String(u.Username).toLowerCase() === username; })[0];
  if (!user || hashPassword_(password, String(user.Salt)) !== String(user.Pass_Hash)) {
    cache.put(failKey, String(fails + 1), LOCK_MINUTES * 60);
    log_('WARN', 'login', username, 'Wrong username or password', '');
    fail_('VALIDATION', 'Wrong username or password.');
  }
  if (!isTrue_(user.Active)) fail_('VALIDATION', 'This user is disabled. Ask your admin.');
  cache.remove(failKey);
  updateRow_('Users', user._row, { Last_Login: nowStamp_() });
  log_('INFO', 'login', user.Username, 'Logged in', '');
  return { token: makeToken_(user.User_ID), bootstrap: bootstrap_({}, user) };
}

function authenticate_(token) {
  if (!token) fail_('AUTH', 'Please log in.');
  var parts = String(token).split('.');
  if (parts.length !== 2) fail_('AUTH', 'Session invalid. Please log in again.');
  var payload = Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString();
  if (sign_(payload) !== parts[1]) fail_('AUTH', 'Session invalid. Please log in again.');
  var bits = payload.split('|');
  if (Number(bits[1]) < Date.now()) fail_('AUTH', 'Session expired. Please log in again.');
  var user = readAll_('Users').filter(function (u) { return String(u.User_ID) === bits[0]; })[0];
  if (!user || !isTrue_(user.Active)) fail_('AUTH', 'User disabled. Please contact your admin.');
  // A password change invalidates sessions issued before it.
  if (bits[2] && bits[2] !== String(user.Salt).slice(0, 6)) fail_('AUTH', 'Password changed. Please log in again.');
  return user;
}

function makeToken_(userId) {
  var user = readAll_('Users').filter(function (u) { return String(u.User_ID) === String(userId); })[0];
  var payload = userId + '|' + (Date.now() + TOKEN_DAYS * 86400000) + '|' + String(user.Salt).slice(0, 6);
  return Utilities.base64EncodeWebSafe(payload) + '.' + sign_(payload);
}

function sign_(payload) {
  var secret = PropertiesService.getScriptProperties().getProperty('TOKEN_SECRET');
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(payload, secret));
}

function hashPassword_(password, salt) {
  var pepper = PropertiesService.getScriptProperties().getProperty('PEPPER');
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
  updateRow_('Users', user._row, { Pass_Hash: hashPassword_(String(d.newPassword), salt), Salt: salt });
  log_('INFO', 'changePassword', user.Username, 'Password changed', '');
  return { token: makeToken_(user.User_ID) };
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
  var lists = { VENDOR: [], CATEGORY: [], PAYMENT_MODE: [], PLATFORM: [] };
  readAll_('Lists').forEach(function (l) {
    if (!lists[l.Type]) return;
    if (!isTrue_(l.Active) && user.Role !== 'ADMIN') return;
    if (l.Outlet_ID && !canAccessOutlet_(user, l.Outlet_ID)) return;
    lists[l.Type].push({ value: String(l.Value), outletId: String(l.Outlet_ID || ''), active: isTrue_(l.Active) });
  });
  var settings = {};
  if (user.Role === 'ADMIN') readAll_('Settings').forEach(function (s) { settings[s.Key] = String(s.Value); });
  return {
    user: { id: String(user.User_ID), name: String(user.Name), username: String(user.Username), role: String(user.Role),
            email: String(user.Email || ''), reportFrequency: String(user.Report_Frequency || 'OFF') },
    outlets: outlets,
    lists: lists,
    settings: settings,
    reimburseModes: REIMBURSE_MODES,
    hints: voucherHints_(outlets),
    serverTime: nowStamp_()
  };
}

/**
 * For fast filling, per outlet: the last booklet voucher no. used, and for each vendor the
 * category / paid-by / description used last time. Built from the latest 1500 vouchers.
 */
function voucherHints_(outlets) {
  var ids = {};
  outlets.forEach(function (o) { ids[o.id] = true; });
  var out = {};
  var rows = liveAll_('Vouchers');
  rows.slice(Math.max(0, rows.length - 1500)).forEach(function (v) {
    var id = String(v.Outlet_ID);
    if (!ids[id]) return;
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
    if (!d.vendor) fail_('VALIDATION', 'Vendor is required.');
    if (!d.photos || !d.photos.voucher) fail_('VALIDATION', 'Voucher photo or PDF is required.');
    // Optional number printed on the outlet's own voucher booklet. Must not repeat within the outlet.
    var booklet = clean_(d.bookletNo).slice(0, 30);
    if (booklet) {
      var used = liveAll_('Vouchers').filter(function (v) {
        return String(v.Outlet_ID) === String(outlet.Outlet_ID) && String(v.Booklet_No || '').toLowerCase() === booklet.toLowerCase();
      })[0];
      if (used) fail_('VALIDATION', 'Booklet voucher no. ' + booklet + ' is already used on ' + used.Voucher_ID + ' (' + used.Date + '). Check the number.');
    }
    return {
      Booklet_No: booklet,
      Date: requireDate_(d.date), Vendor_Name: clean_(d.vendor), Category: clean_(d.category),
      Description: clean_(d.description), Amount_INR: amount, Bill_Ref_No: clean_(d.billRef),
      Payment_Mode: clean_(d.paymentMode) || 'Imprest Cash', Status: 'SUBMITTED'
    };
  }, { voucher: 'Voucher_Photo_URL', bill: 'Bill_Photo_URL' });
}

function submitDueBill_(d, user) {
  return saveRecord_('Due_Bills', 'DUE', d, user, function () {
    if (!d.vendor) fail_('VALIDATION', 'Vendor is required.');
    return {
      Date: requireDate_(d.date), Vendor_Name: clean_(d.vendor), Amount_INR: requireAmount_(d.amount),
      Bill_No: clean_(d.billNo), Note: clean_(d.note), Status: 'DUE'
    };
  }, { bill: 'Bill_Photo_URL' });
}

function submitDailyCash_(d, user) {
  return saveRecord_('Daily_Cash', 'DC', d, user, function (outlet) {
    var date = requireDate_(d.date);
    var dup = liveAll_('Daily_Cash').filter(function (r) {
      return String(r.Outlet_ID) === String(outlet.Outlet_ID) && String(r.Date) === date;
    })[0];
    if (dup) fail_('VALIDATION', 'Daily cash for ' + date + ' is already saved for this outlet (' + dup.Entry_ID + ').');
    var added = requireNumber_(d.cashAdded, 'Cash added for banking');
    return {
      // "Cash collected" is no longer asked: it is the same as the cash added for banking.
      Date: date, Cash_Added_For_Banking: added,
      Cash_Collected: d.cashCollected === undefined || d.cashCollected === '' ? added : requireNumber_(d.cashCollected, 'Cash collected'),
      Deposit: requireNumber_(d.deposit, 'Deposit'), Remarks: clean_(d.remarks),
      Platform_Sales: platformSales_(d.platforms),
      Cash_Expenses: requireNumber_(d.cashExpenses, 'Expenses paid from sales cash')
    };
  }, { slip: 'Deposit_Slip_URL' });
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
 *   3. Under the lock: check Client_ID again, make the ID, append the row.
 */
function saveRecord_(sheetName, prefix, d, user, buildFields, photoColumns) {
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
    savedFiles.forEach(function (f) { f.setTrashed(true); });
    throw photoErr;
  }

  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    // The same entry can arrive twice a moment apart (phone retry, background upload).
    // flush() drops this run's cached sheet reads so the row another run just added is seen,
    // and the cache marker catches it even if the sheet read is still behind.
    SpreadsheetApp.flush();
    var cache = CacheService.getScriptCache();
    var marker = 'cid_' + sheetName + '_' + clientId;
    var again = findByClientId_(sheetName, clientId);
    if (!again && cache.get(marker)) {
      savedFiles.forEach(function (f) { f.setTrashed(true); });
      return { id: cache.get(marker), duplicate: true };
    }
    if (again) {
      savedFiles.forEach(function (f) { f.setTrashed(true); });
      return { id: again[idCol], duplicate: true, record: publicRecord_(again) };
    }
    var id = nextId_(prefix, outlet.Outlet_Code, fields.Date);
    var row = {};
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
    cache.put(marker, id, 21600);
    if (row.Vendor_Name) rememberVendor_(String(row.Vendor_Name), row.Outlet_ID);
    SpreadsheetApp.flush();
    log_('INFO', sheetName, user.Username, 'Saved ' + id, '');
    return { id: id, duplicate: false, record: publicRecord_(row) };
  } finally {
    lock.releaseLock();
  }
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

/** Per outlet, per month running number: VCH-VJN-202612-001 */
function nextId_(prefix, outletCode, date) {
  var ym = String(date).slice(0, 7).replace('-', '');
  var key = 'seq_' + prefix + '_' + outletCode + '_' + ym;
  var props = PropertiesService.getScriptProperties();
  var n = Number(props.getProperty(key) || 0) + 1;
  props.setProperty(key, String(n));
  return prefix + '-' + outletCode + '-' + ym + '-' + ('00' + n).slice(-3);
}

function savePhoto_(photo, outlet, date, baseName) {
  if (!photo.data) fail_('VALIDATION', 'File is empty. Add it again.');
  var mime = String(photo.mime || 'image/jpeg');
  if (!/^(image\/(jpeg|png|webp)|application\/pdf)$/.test(mime)) fail_('VALIDATION', 'File must be a JPG, PNG, WEBP photo or a PDF.');
  var bytes = Utilities.base64Decode(photo.data);
  if (bytes.length > MAX_PHOTO_BYTES) fail_('VALIDATION', 'File is too large (max 8 MB).');
  var folder = subFolder_(subFolder_(rootPhotoFolder_(), outlet.Outlet_Code + ' — ' + outlet.Outlet_Name), String(date).slice(0, 7));
  var ext = mime === 'application/pdf' ? '.pdf' : mime === 'image/png' ? '.png' : mime === 'image/webp' ? '.webp' : '.jpg';
  return folder.createFile(Utilities.newBlob(bytes, mime, baseName + ext));
}

function rootPhotoFolder_() {
  return DriveApp.getFolderById(PropertiesService.getScriptProperties().getProperty('PHOTO_FOLDER_ID'));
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
  var sh = sheet_(sheetName);
  var last = sh.getLastRow();
  if (last < 2) return null;
  var h = headers_(sh);
  var col = h.indexOf(idCol) + 1;
  var ids = sh.getRange(2, col, last - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (String(ids[i][0]) === id) {
      var row = sh.getRange(i + 2, 1, 1, h.length).getValues()[0];
      var o = { _row: i + 2 };
      h.forEach(function (k, j) { o[k] = row[j] instanceof Date ? fmtDate_(row[j]) : unquote_(row[j]); });
      return o;
    }
  }
  return null;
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
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var again = findById_(slot.sheet, slot.idCol, id);
    if (String(again[col] || '')) { file.setTrashed(true); return { id: id, url: String(again[col]), already: true }; }
    var patch = {};
    patch[col] = file.getUrl();
    updateRow_(slot.sheet, again._row, patch);
    SpreadsheetApp.flush();
    log_('INFO', 'attachPhoto', user.Username, 'Added ' + d.kind + ' photo to ' + id + ' at ' + nowStamp_(), file.getUrl());
    return { id: id, url: patch[col], already: false };
  } finally {
    lock.releaseLock();
  }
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

var PDF_MAX_PHOTOS = 100;   // photos per part: keeps one run inside Apps Script's time and size limits
var PDF_LAYOUT = 'v2';      // change when the layout changes, so PDFs made with the old one are not reused
var PDF_W = 640, PDF_PICS_H = 780, PDF_PAGE_H = 880;   // px on an A4 page: width, height for one entry's photos, whole page

function driveIdFromUrl_(url) {
  var m = /\/d\/([A-Za-z0-9_-]{10,})/.exec(String(url || '')) || /[?&]id=([A-Za-z0-9_-]{10,})/.exec(String(url || ''));
  return m ? m[1] : '';
}

function htmlEsc_(s) {
  return String(s === undefined || s === null ? '' : s).replace(/[&<>"]/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
  });
}

/** Width and height of a JPEG or PNG, read from its header. null when they cannot be read. */
function imageSize_(bytes) {
  function b(i) { return bytes[i] & 255; }
  function u16(i) { return b(i) * 256 + b(i + 1); }
  if (b(0) === 0x89 && b(1) === 0x50) return { w: u16(18), h: u16(22) };
  if (b(0) !== 0xFF || b(1) !== 0xD8) return null;
  for (var i = 2; i + 9 < bytes.length;) {
    if (b(i) !== 0xFF) return null;
    var m = b(i + 1);
    if (m === 0xFF) { i++; continue; }
    if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
      var s = { w: u16(i + 7), h: u16(i + 5) };
      return s.w && s.h ? s : null;
    }
    i += 2 + u16(i + 2);
  }
  return null;
}

/** Largest size that keeps the photo's shape inside maxW × maxH. */
function fitBox_(s, maxW, maxH) {
  var k = Math.min(maxW / s.w, maxH / s.h);
  return { w: Math.floor(s.w * k), h: Math.floor(s.h * k) };
}

/**
 * Places one entry's photos so they always share one page. Two photos go side by side or one above
 * the other, whichever prints them larger. Returns {html, h}.
 */
function placePics_(pics) {
  var CAP = 18;
  function cell(p, box) {
    return '<div class="cap">' + p.cap + '</div>' + (p.src ? '<img src="' + p.src + '" width="' + box.w + '" height="' + box.h + '">' : p.note || '');
  }
  if (!pics.length) return { html: '<div class="none">No photo attached</div>', h: 20 };
  var imgs = pics.filter(function (p) { return p.src; });
  if (imgs.length < 2) {
    var h = 0;
    var out = pics.map(function (p) {
      var box = p.src ? fitBox_(p.size, PDF_W, p.size.w > p.size.h ? 350 : PDF_PICS_H - 40) : null;
      h += CAP + (box ? box.h : 18) + 6;
      return '<div class="pic">' + cell(p, box) + '</div>';
    });
    return { html: out.join(''), h: h };
  }
  var a = pics[0], b = pics[1];
  // side by side: both columns start at half the width
  var half = Math.floor((PDF_W - 12) / 2);
  var s1 = fitBox_(a.size, half, PDF_PICS_H - CAP), s2 = fitBox_(b.size, half, PDF_PICS_H - CAP);
  // one above the other: full-width sizes, shrunk together until both fit the page height
  var room = PDF_PICS_H - 2 * CAP - 12;
  var t1 = fitBox_(a.size, PDF_W, room * 0.45), t2 = fitBox_(b.size, PDF_W, room - t1.h);
  var paper = function (x, y) { return x.w * x.h + y.w * y.h; };
  if (paper(s1, s2) >= paper(t1, t2)) {
    return { html: '<table class="pair"><tr><td width="' + (half + 12) + '">' + cell(a, s1) + '</td><td width="' + half + '">' + cell(b, s2) + '</td></tr></table>',
             h: CAP + Math.max(s1.h, s2.h) + 6 };
  }
  return { html: '<div class="pic">' + cell(a, t1) + '</div><div class="pic">' + cell(b, t2) + '</div>', h: 2 * CAP + t1.h + t2.h + 12 };
}

function vendorKey_(r) { return String(r.vendor || '').trim().replace(/\s+/g, ' ').toLowerCase(); }

function rupees_(n) { return '₹' + Number(n).toFixed(2); }

/** Last page of the PDF: one line per vendor with entries, paid, unpaid and total. */
function vendorSummaryHtml_(rows, cancelled) {
  var map = {}, keys = [], all = { n: 0, paid: 0, due: 0, total: 0 };
  rows.forEach(function (r) {
    var k = vendorKey_(r);
    if (!map[k]) { map[k] = { name: r.vendor || '—', n: 0, paid: 0, due: 0, total: 0 }; keys.push(k); }
    [map[k], all].forEach(function (s) { s.n++; s.total += r.amount; if (r.paid) s.paid += r.amount; else s.due += r.amount; });
  });
  keys.sort();
  function line(tag, no, name, s) {
    var c = function (v, right) { return '<' + tag + (right ? ' align="right"' : ' align="left"') + '>' + v + '</' + tag + '>'; };
    return '<tr>' + c(no) + c(htmlEsc_(name)) + c(s.n, true) + (cancelled ? '' : c(rupees_(s.paid), true) + c(rupees_(s.due), true)) + c(rupees_(s.total), true) + '</tr>';
  }
  return '<h2>Vendor wise summary</h2><table class="sum" width="' + PDF_W + '"><tr><th align="left">#</th><th align="left">Vendor</th><th align="right">Entries</th>' +
    (cancelled ? '' : '<th align="right">Paid</th><th align="right">Unpaid (due)</th>') + '<th align="right">Total</th></tr>' +
    keys.map(function (k, i) { return line('td', i + 1, map[k].name, map[k]); }).join('') + line('th', '', 'TOTAL', all) + '</table>';
}

/**
 * Voucher and bill photos for the same filters as Accounts, saved in Drive → Exports:
 *   1. vouchers and paid bills, in the chosen order, voucher + bill of one entry on one page
 *   2. unpaid bills, vendor wise and then date wise
 *   3. vendor wise summary
 * Long lists are made in parts of PDF_MAX_PHOTOS photos (d.part = 0, 1, …). The app joins them into one PDF.
 */
function photosPdf_(d, user) {
  var data = accounts_(d, user);
  if (!data.rows.length) fail_('VALIDATION', 'Nothing in this period.');
  var inParts = d.part !== undefined && d.part !== null;      // older app versions ask for one PDF only
  var part = inParts ? Math.max(0, Math.floor(Number(d.part)) || 0) : 0;
  var cancelled = String(d.status || '') === 'cancelled';
  var company = companyName_();
  var listSig = Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5,
    JSON.stringify([PDF_LAYOUT, company, d.outletId, d.group, data.from, data.to, d.vendor, d.type, d.status, d.q, data.rows.map(function (r) {
      return [r.id, r.amount, r.date, r.vendor, r.status, r.voucherUrl, r.billUrl, r.booklet, r.ref, r.description]; })])));
  if (part > 0 && d.listSig && d.listSig !== listSig) fail_('VALIDATION', 'An entry changed while the PDF was being made. Please make it again.');
  // Same filters and nothing changed since → hand back the PDF made last time (instant).
  var sig = listSig + '_' + (inParts ? part : 'one');
  var props = PropertiesService.getScriptProperties();
  var cached = props.getProperty('pdf_' + sig);
  if (cached) {
    try {
      var old = DriveApp.getFileById(cached);
      if (!old.isTrashed()) return pdfResult_(old, JSON.parse(props.getProperty('pdfmeta_' + sig) || '{}'), true);
    } catch (e) { /* made again below */ }
  }

  var by = String(d.group || 'date');
  function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
  function vendorDate(a, b) { return cmp(vendorKey_(a), vendorKey_(b)) || cmp(a.date, b.date) || cmp(a.id, b.id); }
  function isDue(r) { return !r.paid && !cancelled; }
  var first = data.rows.filter(function (r) { return !isDue(r); });
  var due = data.rows.filter(isDue).sort(vendorDate);
  first.sort(by === 'vendor' ? vendorDate : by === 'voucher' ? function (a, b) { return cmp(a.id, b.id); } :
    function (a, b) { return cmp(a.date, b.date) || cmp(a.id, b.id); });
  var rows = first.concat(due);

  // Cut the list into parts without ever splitting one entry.
  var chunks = [[]], inChunk = 0;
  rows.forEach(function (r) {
    var n = (driveIdFromUrl_(r.voucherUrl) ? 1 : 0) + (driveIdFromUrl_(r.billUrl) ? 1 : 0);
    if (inChunk + n > PDF_MAX_PHOTOS) { chunks.push([]); inChunk = 0; }
    chunks[chunks.length - 1].push(r); inChunk += n;
  });
  if (part >= chunks.length) fail_('VALIDATION', 'This PDF has only ' + chunks.length + ' part(s).');
  var skipped = 0;
  if (!inParts) chunks.slice(1).forEach(function (c) { c.forEach(function (r) { skipped += (r.voucherUrl ? 1 : 0) + (r.billUrl ? 1 : 0); }); });

  var vendorTotal = {}, dueTotal = 0;
  due.forEach(function (r) { var k = vendorKey_(r); vendorTotal[k] = vendorTotal[k] || { n: 0, amt: 0 }; vendorTotal[k].n++; vendorTotal[k].amt += r.amount; dueTotal += r.amount; });

  var html = [], used = part === 0 ? 60 : 0, photoCount = 0, lastVendor = null, dueStarted = part > 0 && isDue(chunks[part - 1][chunks[part - 1].length - 1]);
  var prevRow = part > 0 ? chunks[part - 1][chunks[part - 1].length - 1] : null;
  chunks[part].forEach(function (r) {
    var head = '', headH = 0, newPage = false;
    if (isDue(r)) {
      if (!dueStarted) {
        dueStarted = true; newPage = used > 60;
        head += '<h2>Unpaid bills — vendor wise · ' + due.length + ' bill(s) · ' + rupees_(dueTotal) + '</h2>'; headH += 34;
      }
      var k = vendorKey_(r);
      if (k !== lastVendor) {
        head += '<div class="vendor">' + htmlEsc_(r.vendor || '—') + (prevRow && isDue(prevRow) && vendorKey_(prevRow) === k ? ' (continued)' : '') +
          ' · ' + vendorTotal[k].n + ' unpaid bill(s) · ' + rupees_(vendorTotal[k].amt) + '</div>';
        headH += 30; lastVendor = k;
      }
    }
    var pics = [];
    [['Voucher', r.voucherUrl], ['Bill', r.billUrl]].forEach(function (p) {
      var id = driveIdFromUrl_(p[1]);
      if (!id) return;
      try {
        var blob = DriveApp.getFileById(id).getBlob();
        var mime = blob.getContentType();
        if (/^image\//.test(mime)) {
          var bytes = blob.getBytes();
          pics.push({ cap: p[0], size: imageSize_(bytes) || { w: 3, h: 4 }, src: 'data:' + mime + ';base64,' + Utilities.base64Encode(bytes) });
          photoCount++;
        } else {
          pics.push({ cap: p[0] + ' (PDF file — open link)', note: '<a href="' + htmlEsc_(p[1]) + '">' + htmlEsc_(p[1]) + '</a>' });
        }
      } catch (e) {
        pics.push({ cap: p[0] + ' — could not open file' });
      }
    });
    var placed = placePics_(pics);
    var h = headH + 58 + placed.h;
    if (used + h > PDF_PAGE_H && used > 0) newPage = true;
    if (newPage && used > 0) { html.push('<div class="brk"></div>'); used = 0; }
    used += h;
    html.push(head + '<div class="entry"><table class="hd" width="' + PDF_W + '"><tr><td><b>' + htmlEsc_(r.date) + ' · ' + htmlEsc_(r.id) +
      (r.booklet ? ' · Booklet ' + htmlEsc_(r.booklet) : '') + ' · ' + htmlEsc_(r.vendor) + '</b></td><td align="right" width="90"><b>' + rupees_(r.amount) + '</b></td></tr></table>' +
      '<div class="sub">' + htmlEsc_(r.outlet) + ' · ' + htmlEsc_(r.kind) + ' · ' + htmlEsc_(r.status) + (r.ref ? ' · Ref ' + htmlEsc_(r.ref) : '') +
      (r.description ? ' · ' + htmlEsc_(r.description) : '') + '</div>' + placed.html + '</div>');
  });

  var top = '';
  if (part === 0) {
    top = '<h1>' + htmlEsc_((company ? company + ' — ' : '') + 'Voucher & bill photos') + '</h1><div class="top">' +
      htmlEsc_((d.outletId && d.outletId !== 'ALL' ? requireOutletForRead_(user, d.outletId).Outlet_Name : 'All outlets') + ' · ' +
      ({ date: 'Date wise', vendor: 'Vendor wise', voucher: 'Voucher wise' }[by] || 'Date wise') + ' · ' + data.from + ' to ' + data.to +
      ' · ' + rows.length + ' entries · Total ' + rupees_(data.total)) + '</div>';
  }
  var last = !inParts || part === chunks.length - 1;
  var page = '<html><head><meta charset="utf-8"><title>Voucher and bill photos</title><style>' +
    'body{font-family:Arial,sans-serif;font-size:11px;color:#0f172a}h1{font-size:16px;margin:0}h2{font-size:14px;margin:0 0 8px}.top{color:#64748b;margin:2px 0 12px}' +
    '.brk{page-break-before:always;height:0;font-size:0}.entry{page-break-inside:avoid;border-top:2px solid #0f172a;padding:6px 0 8px}' +
    'table{border-collapse:collapse}.hd td{font-size:12px;padding:0}.sub{color:#475569;margin:2px 0 6px}.pic{margin:0 0 6px}.cap{font-weight:bold;font-size:11px;height:15px;margin-bottom:3px}' +
    '.pair td{vertical-align:top;padding:0}.vendor{background:#f1f5f9;font-weight:bold;font-size:12px;padding:5px 6px;margin-bottom:6px}' +
    '.sum td,.sum th{border:1px solid #cbd5e1;padding:5px 6px;font-size:11px}.sum th{background:#f1f5f9}' +
    '.none{color:#b45309}.warn{color:#b45309;margin-top:12px}</style></head><body>' + top + html.join('') +
    (skipped ? '<div class="warn">' + skipped + ' more photo(s) not included. Update the app (close and open it) to get them all in one PDF.</div>' : '') +
    (last ? '<div class="brk"></div>' + vendorSummaryHtml_(rows, cancelled) : '') + '</body></html>';
  var name = 'Photos ' + by + ' ' + data.from + ' to ' + data.to + (inParts && chunks.length > 1 ? ' part ' + (part + 1) + ' of ' + chunks.length : '') + '.pdf';
  var pdf = Utilities.newBlob(page, 'text/html', 'photos.html').getAs('application/pdf').setName(name);
  var file = subFolder_(rootPhotoFolder_(), 'Exports').createFile(pdf);
  log_('INFO', 'photosPdf', user.Username, 'Made ' + name + ' (' + photoCount + ' photos)', file.getUrl());
  var meta = { photos: photoCount, skipped: skipped, entries: rows.length, parts: inParts ? chunks.length : 1, listSig: listSig };
  props.setProperty('pdf_' + sig, file.getId());
  props.setProperty('pdfmeta_' + sig, JSON.stringify(meta));
  return pdfResult_(file, meta, false);
}

var PDF_INLINE_MAX = 25 * 1024 * 1024;   // send the PDF itself to the phone up to this size

/** The app shows the PDF itself, so staff without access to the owner's Drive can open it too. */
function pdfResult_(file, meta, cached) {
  var out = { url: file.getUrl(), name: file.getName(), photos: meta.photos || 0, skipped: meta.skipped || 0,
              entries: meta.entries || 0, parts: meta.parts || 1, listSig: meta.listSig || '', cached: !!cached };
  if (file.getSize() <= PDF_INLINE_MAX) out.data = Utilities.base64Encode(file.getBlob().getBytes());
  return out;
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
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    SpreadsheetApp.flush();
    var t = editTarget_(d, user);
    if (t.cancelled) return { id: t.id, already: true, cancelled: t.cancelled };
    var mark = nowStamp_() + ' by ' + user.Username + ' — ' + reason;
    updateRow_(t.slot.sheet, t.rec._row, { Cancelled: mark });
    SpreadsheetApp.flush();
    log_('CANCEL', 'cancelRecord', user.Username, 'Cancelled ' + t.id + ' — ' + reason, JSON.stringify(publicRecord_(t.rec)));
    return { id: t.id, already: false, cancelled: mark };
  } finally {
    lock.releaseLock();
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
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    SpreadsheetApp.flush();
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
      var before = rec[k] === undefined || rec[k] === null ? '' : String(rec[k]);
      if (String(v) === before) return;
      patch[k] = v;
      diff.push(k + ': "' + before + '" → "' + v + '"');
    });
    if (!diff.length) return { id: t.id, changed: false };
    if (patch.Booklet_No) {
      var used = liveAll_('Vouchers').filter(function (v) {
        return String(v.Outlet_ID) === String(rec.Outlet_ID) && String(v.Voucher_ID) !== t.id &&
          String(v.Booklet_No || '').toLowerCase() === String(patch.Booklet_No).toLowerCase();
      })[0];
      if (used) fail_('VALIDATION', 'Booklet voucher no. ' + patch.Booklet_No + ' is already used on ' + used.Voucher_ID + '.');
    }
    if (patch.Date && t.slot.sheet === 'Daily_Cash') {
      var taken = liveAll_('Daily_Cash').filter(function (r) {
        return String(r.Outlet_ID) === String(rec.Outlet_ID) && String(r.Date) === patch.Date && String(r.Entry_ID) !== t.id;
      })[0];
      if (taken) fail_('VALIDATION', 'Daily cash for ' + patch.Date + ' is already saved for this outlet (' + taken.Entry_ID + ').');
    }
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
    lock.releaseLock();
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

function requireOutletForRead_(user, outletId) {
  var outlet = readAll_('Outlets').filter(function (o) { return String(o.Outlet_ID) === String(outletId); })[0];
  if (!outlet) fail_('VALIDATION', 'Outlet not found.');
  if (!canAccessOutlet_(user, outletId)) fail_('FORBIDDEN', 'No access to this outlet.');
  return outlet;
}

function markDuePaid_(d, user) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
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
    updateRow_('Due_Bills', bill._row, { Status: 'PAID', Paid_On: paidOn, Paid_By: user.Username,
      Pay_Mode: payMode, Pay_Ref: clean_(d.payRef).slice(0, 120) });
    log_('INFO', 'markDuePaid', user.Username, 'Paid ' + bill.Bill_ID + (payMode ? ' by ' + payMode : ''), '');
    return { id: bill.Bill_ID, alreadyPaid: false };
  } finally {
    lock.releaseLock();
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
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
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
    lock.releaseLock();
  }
  return bootstrap_({}, user).lists;
}

/** Admin: set Active on/off for a list value. */
function saveList_(d, user) {
  var type = String(d.type || '');
  if (LIST_TYPES.indexOf(type) === -1) fail_('VALIDATION', 'Unknown list.');
  var row = readAll_('Lists').filter(function (l) {
    return l.Type === type && String(l.Value) === String(d.value) && String(l.Outlet_ID || '') === String(d.outletId || '');
  })[0];
  if (!row) fail_('VALIDATION', 'Value not found.');
  updateRow_('Lists', row._row, { Active: d.active ? 'TRUE' : 'FALSE' });
  return bootstrap_({}, user).lists;
}

function saveOutlet_(d, user) {
  var name = clean_(d.name);
  var code = clean_(d.code).toUpperCase();
  if (!name) fail_('VALIDATION', 'Outlet name is required.');
  if (!/^[A-Z0-9]{2,6}$/.test(code)) fail_('VALIDATION', 'Outlet code must be 2–6 letters/numbers, e.g. VJN.');
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var all = readAll_('Outlets');
    var clash = all.filter(function (o) { return String(o.Outlet_Code) === code && String(o.Outlet_ID) !== String(d.id || ''); })[0];
    if (clash) fail_('VALIDATION', 'Code ' + code + ' is already used by ' + clash.Outlet_Name + '.');
    var amount = Number(d.openingImprest) || 0;
    if (amount < 0) fail_('VALIDATION', 'Imprest amount cannot be negative.');
    var fields = { Outlet_Code: code, Outlet_Name: name, Area: clean_(d.area), Active: d.active === false ? 'FALSE' : 'TRUE' };
    if (d.openingBankingDue !== undefined) fields.Opening_Banking_Due = Number(d.openingBankingDue) || 0;
    if (d.expenseFrom !== undefined) {
      if (EXPENSE_FROM.indexOf(String(d.expenseFrom)) === -1) fail_('VALIDATION', 'Pick how this cafe pays expenses.');
      fields.Expense_From = String(d.expenseFrom);
    }
    if (d.id) {
      var cur = all.filter(function (o) { return String(o.Outlet_ID) === String(d.id); })[0];
      if (!cur) fail_('VALIDATION', 'Outlet not found.');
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
    lock.releaseLock();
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

  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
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
    } else {
      checkPasswordRules_(d.password);
      createUser_({ Name: clean_(d.name), Username: username, Role: role, Outlet_IDs: outletIds, password: String(d.password),
                    Email: email, Report_Frequency: freq });
    }
  } finally {
    lock.releaseLock();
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
  var rows = readAll_('Settings');
  Object.keys(d || {}).forEach(function (k) {
    if (allowed.indexOf(k) === -1) return;
    var row = rows.filter(function (r) { return r.Key === k; })[0];
    if (row) updateRow_('Settings', row._row, { Value: clean_(d[k]) });
    else appendObj_('Settings', { Key: k, Value: clean_(d[k]) });
  });
  return bootstrap_({}, user).settings;
}

function deleteUser_(d, user) {
  if (String(d.id) === String(user.User_ID)) fail_('VALIDATION', 'You cannot delete yourself.');
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var all = readAll_('Users');
    var target = all.filter(function (u) { return String(u.User_ID) === String(d.id); })[0];
    if (!target) fail_('VALIDATION', 'User not found.');
    var otherAdmins = all.filter(function (u) { return u.Role === 'ADMIN' && isTrue_(u.Active) && String(u.User_ID) !== String(d.id); });
    if (target.Role === 'ADMIN' && otherAdmins.length === 0) fail_('VALIDATION', 'Cannot delete the last admin.');
    sheet_('Users').deleteRow(target._row);
    log_('INFO', 'deleteUser', user.Username, 'Deleted user ' + target.Username, '');
  } finally {
    lock.releaseLock();
  }
  return listUsers_();
}

/** Deletes an outlet only if nothing was ever saved for it; otherwise asks to switch it off instead. */
function deleteOutlet_(d, user) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var outlet = readAll_('Outlets').filter(function (o) { return String(o.Outlet_ID) === String(d.id); })[0];
    if (!outlet) fail_('VALIDATION', 'Outlet not found.');
    var used = ['Vouchers', 'Due_Bills', 'Daily_Cash', 'Imprest_Reimbursements'].some(function (n) {
      return readAll_(n).some(function (r) { return String(r.Outlet_ID) === String(d.id); });
    });
    if (used) fail_('VALIDATION', outlet.Outlet_Name + ' has saved entries, so it cannot be deleted. Untick "Active" to close it instead — its history stays.');
    sheet_('Outlets').deleteRow(outlet._row);
    // Remove the outlet from every user's access list.
    readAll_('Users').forEach(function (u) {
      var ids = String(u.Outlet_IDs || '').split(',').filter(function (x) { return x && x !== String(d.id); });
      if (ids.join(',') !== String(u.Outlet_IDs || '')) updateRow_('Users', u._row, { Outlet_IDs: ids.join(',') });
    });
    log_('INFO', 'deleteOutlet', user.Username, 'Deleted outlet ' + outlet.Outlet_Code, '');
  } finally {
    lock.releaseLock();
  }
  return bootstrap_({}, user);
}

// ───────────────────────── imprest ─────────────────────────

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

  // Text first so Sheets never turns dates or "54460" into something else.
  sh.getRange(1, 1, rows.length, 2).setNumberFormat('@');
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

/** Rebuilds the register tabs for these outlets and month. Returns { url, sheets }. */
function buildImprestSheets_(outlets, month, data) {
  var book = imprestBook_();
  var company = companyName_();
  var first = null, names = [];
  outlets.forEach(function (o) {
    var sh = writeImprestSheet_(book, imprestLedger_(o, month, data), company);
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
function refreshImprestSheets() {
  var outlets = readAll_('Outlets').filter(function (o) { return isTrue_(o.Active); });
  if (!outlets.length) return null;
  var month = fmtDate_(new Date()).slice(0, 7);
  var data = imprestData_();
  var res = buildImprestSheets_(outlets, month, data);
  if (Number(fmtDate_(new Date()).slice(8, 10)) <= 5) buildImprestSheets_(outlets, prevMonth_(month), data);
  log_('INFO', 'imprestSheets', '', 'Imprest registers refreshed for ' + month, res.sheets.join(', '));
  return res;
}

// ───────────────────────── email reports ─────────────────────────

/** Any user can set their own email and how often they want the report. */
function saveMyReports_(d, user) {
  updateRow_('Users', user._row, { Email: checkEmail_(d.email), Report_Frequency: checkFrequency_(d.reportFrequency) });
  var fresh = readAll_('Users').filter(function (u) { return String(u.User_ID) === String(user.User_ID); })[0];
  return bootstrap_({}, fresh).user;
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
  try {
    refreshImprestSheets();
  } catch (e) {
    log_('ERROR', 'imprestSheets', '', 'Imprest sheet refresh failed: ' + e.message, String(e.stack || e));
    notifyOwner_('imprestSheets', 'Imprest sheet refresh failed: ' + e.message, String(e.stack || e));
  }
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
      updateRow_('Users', u._row, { Last_Report_Sent: nowStamp_() });
      sent.push(u.Username);
    } catch (e) {
      failed.push(u.Username + ': ' + e.message);
    }
  });
  log_(failed.length ? 'ERROR' : 'INFO', 'reports', '', 'Reports sent: ' + sent.length + ', failed: ' + failed.length, failed.join('\n'));
  if (failed.length) notifyOwner_('reports', failed.length + ' report emails failed', failed.join('\n'));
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
    rows += '<tr>' + td(o.Outlet_Name) + td(v.length, true) + td(money(total), true) + td(money(dueTotal) + ' (' + due.length + ')', true) +
            td(cashDays + ' / ' + days, true) + '</tr>';
  });
  var cats = Object.keys(catTotals).sort(function (a, b) { return catTotals[b] - catTotals[a]; });
  var catRows = cats.map(function (c) { return '<tr>' + td(c) + td(money(catTotals[c]), true) + '</tr>'; }).join('');
  var label = { DAILY: 'Daily', WEEKLY: 'Weekly', MONTHLY: 'Monthly' }[freq];
  var range = period.from === period.to ? period.from : period.from + ' to ' + period.to;
  var th = function (t) { return '<th style="text-align:left;padding:6px 10px;background:#0f172a;color:#fff">' + t + '</th>'; };
  var html = '<div style="font-family:Arial,sans-serif;color:#0f172a;max-width:680px">' +
    '<h2 style="margin:0 0 4px">' + label + ' petty cash report</h2><p style="color:#64748b;margin:0 0 16px">' + range + ' · for ' + u.Name + '</p>' +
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
  } catch (e) {
    console.error('Could not write to Logs: ' + e);
  }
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
