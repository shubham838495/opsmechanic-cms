/* Runs backend/Code.gs against the in-memory mock. `node test/backend.test.js` */
'use strict';
const path = require('path');
const assert = require('assert');
const { createContext } = require('./gas-mock');

const seed = [
  { code: 'USN', name: 'Usha Nagar', area: 'Indore, MP', username: 'ushanagar', password: '1234' },
  { code: 'NPL', name: 'New Palasia', area: 'Indore, MP', username: 'newpalasia', password: '1234' }
];
const g = createContext({ codePath: path.join(__dirname, '../backend/Code.gs'), seed });
let pass = 0;
function ok(name, fn) { fn(); pass++; console.log('  ✓ ' + name); }

const msg = g.setup();
const adminPass = /password: (\S+)/.exec(msg)[1];
const today = g.fmtDate_(new Date());
const yesterday = g.fmtDate_(new Date(Date.now() - 86400000));
const tinyJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');

ok('setup creates tables, seed outlets/users, admin and report trigger', () => {
  const ss = g.__state.getSS();
  ['Outlets', 'Users', 'Vouchers', 'Due_Bills', 'Daily_Cash', 'Logs'].forEach((n) => assert(ss.getSheetByName(n), n));
  assert(!ss.getSheetByName('Sheet1'));
  assert.strictEqual(g.readAll_('Outlets').length, 2);
  assert.strictEqual(g.readAll_('Users').length, 3);
  assert.strictEqual(g.__state.triggers.length, 1);
});

ok('setup is safe to run twice', () => {
  g.setup();
  assert.strictEqual(g.readAll_('Outlets').length, 2);
  assert.strictEqual(g.readAll_('Users').length, 3);
  assert.strictEqual(g.__state.triggers.length, 1);
});

let staff, admin;
ok('login: wrong password refused, right one works', () => {
  assert.strictEqual(g.post({ action: 'login', data: { username: 'ushanagar', password: 'x' } }).code, 'VALIDATION');
  staff = g.post({ action: 'login', data: { username: 'UshaNagar', password: '1234' } });
  assert(staff.ok, JSON.stringify(staff));
  assert.strictEqual(staff.data.bootstrap.outlets.length, 1, 'staff sees only own outlet');
  admin = g.post({ action: 'login', data: { username: 'admin', password: adminPass } });
  assert(admin.ok);
  assert.strictEqual(admin.data.bootstrap.outlets.length, 2);
});

const S = () => staff.data.token, A = () => admin.data.token;
const usn = () => staff.data.bootstrap.outlets[0].id;
const npl = () => admin.data.bootstrap.outlets.find((o) => o.code === 'NPL').id;

ok('no token / forged token refused', () => {
  assert.strictEqual(g.post({ action: 'bootstrap' }).code, 'AUTH');
  assert.strictEqual(g.post({ action: 'bootstrap', token: S().split('.')[0] + '.AAAA' }).code, 'AUTH');
});

ok('lockout after 5 wrong passwords', () => {
  for (let i = 0; i < 5; i++) g.post({ action: 'login', data: { username: 'newpalasia', password: 'bad' } });
  assert.strictEqual(g.post({ action: 'login', data: { username: 'newpalasia', password: '1234' } }).code, 'LOCKED');
  g.CacheService.getScriptCache().remove('fails_newpalasia');
});

let v1;
ok('voucher saves with photos into outlet/month folder', () => {
  v1 = g.post({ action: 'submitVoucher', token: S(), data: {
    clientId: 'aaaaaaaa-1111-2222-3333-444444444444', outletId: usn(), date: today, vendor: 'Milk', category: 'Milk',
    amount: '1180', paymentMode: 'Imprest Cash', createdAt: new Date().toISOString(),
    photos: { voucher: { data: tinyJpeg, mime: 'image/jpeg' }, bill: { data: tinyJpeg, mime: 'image/jpeg' } } } });
  assert(v1.ok, JSON.stringify(v1));
  assert(/^VCH-USN-\d{6}-001$/.test(v1.data.id), v1.data.id);
  assert.strictEqual(g.__state.files.length, 2);
  assert(g.__state.files[0].path.indexOf('Photos/USN — Usha Nagar/' + today.slice(0, 7)) === 0, g.__state.files[0].path);
  assert(String(v1.data.record.Voucher_Photo_URL).startsWith('https://drive.google.com/'));
});

ok('same Client_ID again = no duplicate row, no extra photo', () => {
  const again = g.post({ action: 'submitVoucher', token: S(), data: {
    clientId: 'aaaaaaaa-1111-2222-3333-444444444444', outletId: usn(), date: today, vendor: 'Milk', category: 'Milk',
    amount: '1180', photos: { voucher: { data: tinyJpeg, mime: 'image/jpeg' } } } });
  assert(again.ok && again.data.duplicate);
  assert.strictEqual(again.data.id, v1.data.id);
  assert.strictEqual(g.readAll_('Vouchers').length, 1);
  assert.strictEqual(g.__state.files.length, 2);
});

ok('validation: future date, missing photo, zero amount, other outlet', () => {
  const base = { clientId: 'bbbbbbbb-1111', outletId: usn(), date: today, vendor: 'X', category: 'Milk', amount: 10,
    photos: { voucher: { data: tinyJpeg, mime: 'image/jpeg' } } };
  assert.strictEqual(g.post({ action: 'submitVoucher', token: S(), data: Object.assign({}, base, { date: '2099-01-01' }) }).code, 'VALIDATION');
  assert.strictEqual(g.post({ action: 'submitVoucher', token: S(), data: Object.assign({}, base, { photos: {} }) }).code, 'VALIDATION');
  assert.strictEqual(g.post({ action: 'submitVoucher', token: S(), data: Object.assign({}, base, { amount: 0 }) }).code, 'VALIDATION');
  assert.strictEqual(g.post({ action: 'submitVoucher', token: S(), data: Object.assign({}, base, { outletId: npl() }) }).code, 'FORBIDDEN');
  assert.strictEqual(g.readAll_('Vouchers').length, 1);
});

ok('due bill + daily cash save; second daily cash same day refused', () => {
  const d = g.post({ action: 'submitDueBill', token: S(), data: { clientId: 'cccccccc-1', outletId: usn(), date: today, vendor: 'Freshville', amount: 500 } });
  assert(d.ok && /^DUE-USN-/.test(d.data.id), JSON.stringify(d));
  const c = g.post({ action: 'submitDailyCash', token: S(), data: { clientId: 'dddddddd-1', outletId: usn(), date: today, cashAdded: 100, cashCollected: 2000, deposit: 1500 } });
  assert(c.ok, JSON.stringify(c));
  const c2 = g.post({ action: 'submitDailyCash', token: S(), data: { clientId: 'dddddddd-2', outletId: usn(), date: today, cashAdded: 1 } });
  assert.strictEqual(c2.code, 'VALIDATION');
});

ok('roles: staff cannot mark paid / manage users; admin can', () => {
  const bill = g.readAll_('Due_Bills')[0].Bill_ID;
  assert.strictEqual(g.post({ action: 'markDuePaid', token: S(), data: { billId: bill } }).code, 'FORBIDDEN');
  assert.strictEqual(g.post({ action: 'listUsers', token: S() }).code, 'FORBIDDEN');
  assert(g.post({ action: 'markDuePaid', token: A(), data: { billId: bill } }).ok);
  assert.strictEqual(g.readAll_('Due_Bills')[0].Status, 'PAID');
});

ok('history returns own outlet data only', () => {
  const h = g.post({ action: 'history', token: S(), data: { outletId: usn() } });
  assert(h.ok);
  assert.strictEqual(h.data.vouchers.length, 1);
  assert.strictEqual(g.post({ action: 'history', token: S(), data: { outletId: npl() } }).code, 'FORBIDDEN');
});

let newAdminId;
ok('admin: create outlet, second admin, delete unused outlet, refuse delete of used one', () => {
  const r = g.post({ action: 'saveOutlet', token: A(), data: { name: 'Test', code: 'TST', area: 'X' } });
  assert(r.ok);
  const tst = r.data.outlets.find((o) => o.code === 'TST').id;
  const users = g.post({ action: 'saveUser', token: A(), data: { name: 'Area Admin', username: 'areaadmin', password: '1234', role: 'ADMIN',
    email: 'area@example.com', reportFrequency: 'WEEKLY' } });
  assert(users.ok, JSON.stringify(users));
  newAdminId = users.data.find((u) => u.username === 'areaadmin').id;
  const del = g.post({ action: 'deleteOutlet', token: A(), data: { id: tst } });
  assert(del.ok && !del.data.outlets.some((o) => o.id === tst));
  assert.strictEqual(g.post({ action: 'deleteOutlet', token: A(), data: { id: usn() } }).code, 'VALIDATION');
});

ok('admin: delete user; cannot delete self', () => {
  const me = admin.data.bootstrap.user.id;
  assert.strictEqual(g.post({ action: 'deleteUser', token: A(), data: { id: me } }).code, 'VALIDATION');
  const r = g.post({ action: 'deleteUser', token: A(), data: { id: newAdminId } });
  assert(r.ok && !r.data.some((u) => u.id === newAdminId));
});

ok('password change invalidates old session', () => {
  const r = g.post({ action: 'changePassword', token: S(), data: { oldPassword: '1234', newPassword: '5678' } });
  assert(r.ok);
  assert.strictEqual(g.post({ action: 'bootstrap', token: S() }).code, 'AUTH');
  assert(g.post({ action: 'bootstrap', token: r.data.token }).ok);
  staff.data.token = r.data.token;
  g.post({ action: 'changePassword', token: S(), data: { oldPassword: '5678', newPassword: '1234' } });
});

ok('email reports: save own settings, test send, scheduled daily send once', () => {
  const s = g.post({ action: 'saveMyReports', token: A(), data: { email: 'boss@example.com', reportFrequency: 'DAILY' } });
  assert(s.ok && s.data.reportFrequency === 'DAILY');
  assert.strictEqual(g.post({ action: 'saveMyReports', token: A(), data: { email: 'bad', reportFrequency: 'DAILY' } }).code, 'VALIDATION');
  // A voucher dated yesterday so the daily report has content.
  g.post({ action: 'submitVoucher', token: A(), data: { clientId: 'eeeeeeee-1', outletId: usn(), date: yesterday, vendor: 'Ice', category: 'Ice',
    amount: 250, photos: { voucher: { data: tinyJpeg, mime: 'image/jpeg' } } } });
  const before = g.__state.mails.length;
  assert(g.post({ action: 'sendTestReport', token: A() }).ok);
  g.sendScheduledReports();
  g.sendScheduledReports();
  const sent = g.__state.mails.slice(before);
  assert.strictEqual(sent.length, 2, 'test + one scheduled (not two)');
  assert(sent[1].htmlBody.indexOf('₹250') !== -1, 'report includes yesterday voucher');
  assert(sent[1].htmlBody.indexOf('Usha Nagar') !== -1);
});

ok('server errors are logged as ERROR', () => {
  const r = g.post({ action: 'login', data: null });
  assert.strictEqual(r.code, 'VALIDATION');
  assert(g.readAll_('Logs').length > 5);
});

ok('PDF voucher saves as .pdf; other file types refused', () => {
  const tinyPdf = Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64');
  const base = { outletId: usn(), date: today, vendor: 'Gas', category: 'Milk', amount: 50 };
  const r = g.post({ action: 'submitVoucher', token: A(), data: Object.assign({ clientId: 'pdfpdfpd-1111' }, base,
    { photos: { voucher: { data: tinyPdf, mime: 'application/pdf' } } }) });
  assert(r.ok, JSON.stringify(r));
  assert(/\.pdf$/.test(g.__state.files[g.__state.files.length - 1].name));
  const bad = g.post({ action: 'submitVoucher', token: A(), data: Object.assign({ clientId: 'gifgifgi-1111' }, base,
    { photos: { voucher: { data: tinyPdf, mime: 'image/gif' } } }) });
  assert.strictEqual(bad.code, 'VALIDATION');
});

ok('imprest: fixed float, spend, reimburse, ledger and register sheet', () => {
  const boot = g.post({ action: 'saveOutlet', token: A(), data: { name: 'Imprest Test', code: 'IMP', area: 'Indore', openingImprest: 20000 } });
  assert(boot.ok, JSON.stringify(boot));
  const imp = boot.data.outlets.find((o) => o.code === 'IMP');
  assert.strictEqual(imp.openingImprest, 20000);
  assert.deepStrictEqual(boot.data.reimburseModes, ['From cafe cash', 'Cash', 'Bank transfer', 'UPI', 'Cheque']);
  const month = today.slice(0, 7);
  const prev = g.prevMonth_(month);
  const photos = { voucher: { data: tinyJpeg, mime: 'image/jpeg' } };
  let n = 0;
  const v = (date, amount, mode) => g.post({ action: 'submitVoucher', token: A(), data: {
    clientId: 'impimpim-' + (++n), outletId: imp.id, date, vendor: 'Dairy', category: 'Milk', amount, paymentMode: mode, photos } });
  assert(v(prev + '-15', 1000, 'Imprest Cash').ok);
  assert(v(prev + '-16', 500, 'UPI').ok);
  assert(v(today, 300, 'Imprest Cash').ok);
  assert(v(today, 200, 'UPI').ok);
  const r = g.post({ action: 'submitReimbursement', token: A(), data: { clientId: 'reimreim-1', outletId: imp.id, date: today, amount: 1000, mode: 'Bank transfer', refNo: 'NEFT123' } });
  assert(r.ok, JSON.stringify(r));
  assert(/^RMB-IMP-\d{6}-001$/.test(r.data.id), r.data.id);
  assert.strictEqual(g.post({ action: 'submitReimbursement', token: A(), data: { clientId: 'reimreim-2', outletId: imp.id, date: today, amount: 5, mode: 'Gold' } }).code, 'VALIDATION');

  const L = g.post({ action: 'imprest', token: A(), data: { outletId: imp.id, month } }).data;
  assert.strictEqual(L.imprestAmount, 20000);
  assert.strictEqual(L.opening, 19000, 'last month spent 1000 from imprest; UPI 500 does not count');
  assert.strictEqual(L.received, 1000);
  assert.strictEqual(L.spent, 300);
  assert.strictEqual(L.closing, 19700);
  assert.strictEqual(L.toReimburse, 300);
  assert.strictEqual(L.otherPaid, 200);
  assert.strictEqual(L.byCategory.Milk, 500);
  assert.strictEqual(L.lines[0].kind, 'IN', 'money in comes first on the same day');
  assert.strictEqual(L.lines[L.lines.length - 1].balance, 19700);

  assert(g.post({ action: 'saveUser', token: A(), data: { name: 'Usha Staff 2', username: 'usha2', password: 'pass1', role: 'STAFF', outletIds: [usn()] } }).ok);
  const st = g.post({ action: 'login', data: { username: 'usha2', password: 'pass1' } });
  assert(st.ok, JSON.stringify(st));
  assert.strictEqual(g.post({ action: 'buildImprestSheet', token: st.data.token, data: { outletId: 'ALL', month } }).code, 'FORBIDDEN');
  assert.strictEqual(g.post({ action: 'imprest', token: st.data.token, data: { outletId: imp.id, month } }).code, 'FORBIDDEN');
  assert(g.post({ action: 'imprest', token: st.data.token, data: { outletId: usn(), month } }).ok);
  assert.strictEqual(g.post({ action: 'imprest', token: A(), data: { outletId: imp.id, month: '2026-13' } }).code, 'VALIDATION');
  // No category any more: voucher saves, and its head falls back to the vendor name.
  const nc = g.post({ action: 'submitVoucher', token: A(), data: { clientId: 'nocatnoc-1', outletId: imp.id, date: today, vendor: 'Ice Co', amount: 40, paymentMode: 'Imprest Cash', photos } });
  assert(nc.ok, JSON.stringify(nc));
  assert.strictEqual(g.post({ action: 'imprest', token: A(), data: { outletId: imp.id, month } }).data.byCategory['Ice Co'], 40);

  const b = g.post({ action: 'buildImprestSheet', token: A(), data: { outletId: 'ALL', month } });
  assert(b.ok, JSON.stringify(b));
  assert(b.data.sheets.indexOf('IMP ' + month) !== -1, b.data.sheets.join());
  assert(/BOOK1#gid=\d+$/.test(b.data.url), b.data.url);
  const book = g.__state.books.BOOK1;
  assert(!book.getSheetByName('Sheet1'));
  const rows = book.getSheetByName('IMP ' + month).rows;
  const total = rows.find((x) => x[0] === 'TOTAL');
  assert.deepStrictEqual(total.slice(5, 7), [1000, 340]);
  assert(rows[4].indexOf('MILK') > 7 && rows[4].indexOf('ICE CO') > 7);
  assert.strictEqual(rows.find((x) => /^To reimburse/.test(x[0]))[7], 340);

  // Building again rewrites the tab instead of adding rows; daily refresh reuses the same file.
  g.post({ action: 'buildImprestSheet', token: A(), data: { outletId: imp.id, month } });
  assert.strictEqual(book.getSheetByName('IMP ' + month).rows.length, rows.length);
  g.refreshImprestSheets();
  assert.strictEqual(Object.keys(g.__state.books).length, 2);
});

ok('deposit slip saves on daily cash; new vendors join the outlet drop-down for staff too', () => {
  const imp = g.readAll_('Outlets').find((o) => o.Outlet_Code === 'IMP');
  const r = g.post({ action: 'submitDailyCash', token: A(), data: { clientId: 'slipslip-1', outletId: imp.Outlet_ID, date: today,
    cashAdded: 500, deposit: 1000, photos: { slip: { data: tinyJpeg, mime: 'image/jpeg' } } } });
  assert(r.ok, JSON.stringify(r));
  const row = g.readAll_('Daily_Cash').find((x) => x.Client_ID === 'slipslip-1');
  assert(/^https:\/\/drive/.test(row.Deposit_Slip_URL), row.Deposit_Slip_URL);
  assert.strictEqual(Number(row.Cash_Collected), 500, 'cash collected = cash added when not asked');

  const st = g.post({ action: 'login', data: { username: 'usha2', password: 'pass1' } });
  const usnId = st.data.bootstrap.outlets[0].id;
  const v = (cid, vendor) => g.post({ action: 'submitVoucher', token: st.data.token, data: { clientId: cid, outletId: usnId, date: today,
    vendor, amount: 10, photos: { voucher: { data: tinyJpeg, mime: 'image/jpeg' } } } });
  assert(v('vendvend-1', 'Sharma Dairy').ok);
  assert(v('vendvend-2', 'sharma dairy').ok, 'same vendor, other case');
  const rows = g.readAll_('Lists').filter((l) => l.Type === 'VENDOR' && String(l.Value).toLowerCase() === 'sharma dairy');
  assert.strictEqual(rows.length, 1, 'added once');
  assert.strictEqual(String(rows[0].Outlet_ID), usnId);
  const boot = g.post({ action: 'bootstrap', token: st.data.token, data: {} }).data;
  assert(boot.lists.VENDOR.some((l) => l.value === 'Sharma Dairy' && l.outletId === usnId && l.active));
});

ok('add a missing photo later: fills empty slot once, never replaces, outlet-checked', () => {
  const st = g.post({ action: 'login', data: { username: 'usha2', password: 'pass1' } });
  const tok = st.data.token, usnId = st.data.bootstrap.outlets[0].id;
  const pic = { data: tinyJpeg, mime: 'image/jpeg' };
  const v = g.post({ action: 'submitVoucher', token: tok, data: { clientId: 'attatt-001', outletId: usnId, date: today,
    vendor: 'Late Bill Co', amount: 25, photos: { voucher: pic } } }).data.id;
  const add = (kind, extra) => g.post({ action: 'attachPhoto', token: tok, data: Object.assign({ clientId: 'attach-' + kind + '-' + v,
    recordType: 'voucher', recordId: v, kind, photos: { [kind]: pic } }, extra || {}) });
  const first = add('bill');
  assert(first.ok && !first.data.already, JSON.stringify(first));
  const row = () => g.readAll_('Vouchers').find((x) => x.Voucher_ID === v);
  const url = row().Bill_Photo_URL;
  assert(/^https:\/\/drive/.test(url));
  const again = add('bill');
  assert(again.ok && again.data.already, 'retry is safe');
  assert.strictEqual(row().Bill_Photo_URL, url, 'never replaced');
  assert(add('voucher').data.already, 'voucher photo already there');
  assert.strictEqual(add('slip').code, 'VALIDATION');
  assert.strictEqual(g.post({ action: 'attachPhoto', token: tok, data: { recordType: 'voucher', recordId: 'VCH-NOPE', kind: 'bill', photos: { bill: pic } } }).code, 'VALIDATION');
  // Staff of another outlet cannot touch it.
  const imp = g.readAll_('Outlets').find((o) => o.Outlet_Code === 'IMP');
  const v2 = g.post({ action: 'submitVoucher', token: A(), data: { clientId: 'attatt-002', outletId: imp.Outlet_ID, date: today,
    vendor: 'X', amount: 5, photos: { voucher: pic } } }).data.id;
  assert.strictEqual(g.post({ action: 'attachPhoto', token: tok, data: { recordType: 'voucher', recordId: v2, kind: 'bill', photos: { bill: pic } } }).code, 'FORBIDDEN');
  assert(g.readAll_('Logs').some((l) => /Added bill photo to/.test(l.Message || '')));
});

ok('accounts: date range, outlet scope, vendor filter, bills + vouchers', () => {
  const all = g.post({ action: 'accounts', token: A(), data: { outletId: 'ALL', from: yesterday, to: today } });
  assert(all.ok, JSON.stringify(all));
  assert(all.data.rows.some((r) => r.kind === 'Voucher') && all.data.rows.some((r) => r.kind === 'Due bill'));
  assert.strictEqual(all.data.total, Math.round(all.data.rows.reduce((s, r) => s + r.amount, 0) * 100) / 100);
  const late = g.post({ action: 'accounts', token: A(), data: { outletId: 'ALL', from: yesterday, to: today, vendor: 'late bill', type: 'vouchers' } }).data;
  assert(late.rows.length >= 1 && late.rows.every((r) => /late bill/i.test(r.vendor) && r.kind === 'Voucher'));
  const st = g.post({ action: 'login', data: { username: 'usha2', password: 'pass1' } });
  const mine = g.post({ action: 'accounts', token: st.data.token, data: { outletId: 'ALL', from: yesterday, to: today } }).data;
  const usnId = st.data.bootstrap.outlets[0].id;
  assert(mine.rows.length && mine.rows.every((r) => r.outletId === usnId), 'staff see only their outlet');
  const imp = g.readAll_('Outlets').find((o) => o.Outlet_Code === 'IMP');
  assert.strictEqual(g.post({ action: 'accounts', token: st.data.token, data: { outletId: imp.Outlet_ID, from: today, to: today } }).code, 'FORBIDDEN');
  assert.strictEqual(g.post({ action: 'accounts', token: A(), data: { outletId: 'ALL', from: today, to: yesterday } }).code, 'VALIDATION');
  assert.strictEqual(g.post({ action: 'accounts', token: A(), data: { outletId: 'ALL', from: '2020-01-01', to: today } }).code, 'VALIDATION');
});

ok('photos PDF: one file with the photos of the filtered entries, saved in Drive Exports', () => {
  const r = g.post({ action: 'photosPdf', token: A(), data: { outletId: 'ALL', from: yesterday, to: today, vendor: 'late bill', group: 'vendor' } });
  assert(r.ok, JSON.stringify(r));
  assert(r.data.photos >= 2, 'voucher + added bill photo');
  const f = g.__state.files.find((x) => / vendor wise filtered\.pdf$/.test(x.name));
  assert(f && /Exports/.test(f.path), f && f.path);
  assert(/data:image\/jpeg;base64,/.test(f.blob.html) && /Late Bill Co/.test(f.blob.html));
  assert.strictEqual(g.post({ action: 'photosPdf', token: A(), data: { outletId: 'ALL', from: today, to: today, vendor: 'zzz-none' } }).code, 'VALIDATION');
});

ok('booklet voucher no.: optional, unique per outlet, shown in accounts; hints for fast filling', () => {
  const st = g.post({ action: 'login', data: { username: 'usha2', password: 'pass1' } });
  const tok = st.data.token, usnId = st.data.bootstrap.outlets[0].id;
  const pic = { voucher: { data: tinyJpeg, mime: 'image/jpeg' } };
  const v = (cid, no, extra) => g.post({ action: 'submitVoucher', token: tok, data: Object.assign({ clientId: cid, outletId: usnId, date: today,
    vendor: 'Booklet Dairy', category: 'Milk', paymentMode: 'UPI', description: '20 L milk', amount: 60, bookletNo: no, photos: pic }, extra || {}) });
  assert(v('bookbook-1', '0457').ok);
  const dup = v('bookbook-2', '0457');
  assert.strictEqual(dup.code, 'VALIDATION');
  assert(/already used/.test(dup.error));
  assert(v('bookbook-3', '0458').ok);
  assert(v('bookbook-4', '').ok, 'booklet no. is optional');
  const imp = g.readAll_('Outlets').find((o) => o.Outlet_Code === 'IMP');
  assert(g.post({ action: 'submitVoucher', token: A(), data: { clientId: 'bookbook-5', outletId: imp.Outlet_ID, date: today, vendor: 'X', amount: 5, bookletNo: '0457', photos: pic } }).ok,
    'same number is fine at another outlet');
  const acc = g.post({ action: 'accounts', token: tok, data: { outletId: usnId, from: today, to: today, vendor: 'booklet' } }).data;
  assert(acc.rows.some((r) => r.booklet === '0458'));
  const h = g.post({ action: 'bootstrap', token: tok, data: {} }).data.hints[usnId];
  assert.strictEqual(h.lastBooklet, '0458');
  assert.deepStrictEqual(h.vendors['Booklet Dairy'], { category: 'Milk', paymentMode: 'UPI', description: '20 L milk' });
});

ok('banking due = opening + cash collected − deposits − cash used to refill imprest', () => {
  const sv = g.post({ action: 'saveOutlet', token: A(), data: { name: 'Bank Test', code: 'BNK', area: 'Indore', openingImprest: 10000, openingBankingDue: 2000 } });
  assert(sv.ok, JSON.stringify(sv));
  const o = sv.data.outlets.find((x) => x.code === 'BNK');
  assert.strictEqual(o.openingBankingDue, 2000);
  const month = today.slice(0, 7), prev = g.prevMonth_(month);
  const dc = (cid, date, cash, dep) => assert(g.post({ action: 'submitDailyCash', token: A(), data: { clientId: cid, outletId: o.id, date, cashAdded: cash, deposit: dep } }).ok);
  dc('bankbank-1', prev + '-10', 5000, 4000);          // last month: +1000 due
  dc('bankbank-2', today, 3000, 1000);
  const r = (cid, mode, amt) => assert(g.post({ action: 'submitReimbursement', token: A(), data: { clientId: cid, outletId: o.id, date: today, amount: amt, mode } }).ok);
  r('bankrmb-1', 'From cafe cash', 1500);
  r('bankrmb-2', 'Bank transfer', 700);                // head office money: banking untouched
  const L = g.post({ action: 'imprest', token: A(), data: { outletId: o.id, month } }).data;
  assert.deepStrictEqual([L.banking.opening, L.banking.collected, L.banking.deposited, L.banking.toImprest, L.banking.closing], [3000, 3000, 1000, 1500, 3500]);
  assert.strictEqual(L.received, 2200, 'both refills count as imprest received');
  g.post({ action: 'buildImprestSheet', token: A(), data: { outletId: o.id, month } });
  const rows = g.__state.books.BOOK1.getSheetByName('BNK ' + month).rows;
  const bt = rows.filter((x) => x[0] === 'TOTAL')[1];
  assert.deepStrictEqual(bt.slice(0, 6), ['TOTAL', 3000, 0, 1000, 1500, 3500]);
});

ok('same entry sent twice is saved once, even if the sheet read lags behind', () => {
  const o = g.readAll_('Outlets').find((x) => x.Outlet_Code === 'IMP');
  const send = () => g.post({ action: 'submitDueBill', token: A(), data: { clientId: 'twicetwice-1', outletId: o.Outlet_ID, date: today, vendor: 'Twice Co', amount: 291, billNo: '1060' } });
  const first = send();
  assert(first.ok && !first.data.duplicate);
  // Simulate a stale read: hide the row from the lookup, the cache marker must still stop it.
  const real = g.findByClientId_;
  g.findByClientId_ = () => null;
  const second = send();
  g.findByClientId_ = real;
  assert(second.ok && second.data.duplicate, JSON.stringify(second));
  assert.strictEqual(second.data.id, first.data.id);
  assert.strictEqual(g.readAll_('Due_Bills').filter((r) => r.Client_ID === 'twicetwice-1').length, 1);
});

ok('accounts: paid / unpaid filter and search', () => {
  const o = g.readAll_('Outlets').find((x) => x.Outlet_Code === 'IMP');
  const pic = { voucher: { data: tinyJpeg, mime: 'image/jpeg' } };
  assert(g.post({ action: 'submitVoucher', token: A(), data: { clientId: 'findfind-1', outletId: o.Outlet_ID, date: today, vendor: 'Zeta Farms', amount: 410, description: 'paneer 2kg', bookletNo: '9911', photos: pic } }).ok);
  assert(g.post({ action: 'submitDueBill', token: A(), data: { clientId: 'findfind-2', outletId: o.Outlet_ID, date: today, vendor: 'Zeta Farms', amount: 900, billNo: 'ZF-77' } }).ok);
  const bill = g.readAll_('Due_Bills').find((b) => b.Client_ID === 'findfind-2');
  const base = { outletId: o.Outlet_ID, from: today, to: today };
  const run = (x) => g.post({ action: 'accounts', token: A(), data: Object.assign({}, base, x) }).data;
  assert.deepStrictEqual(run({ q: 'zeta', status: 'unpaid' }).rows.map((r) => r.id), [bill.Bill_ID]);
  assert(run({ q: 'zeta', status: 'paid' }).rows.every((r) => r.kind === 'Voucher'));
  assert.strictEqual(run({ q: 'paneer' }).rows.length, 1);
  assert.strictEqual(run({ q: '9911' }).rows.length, 1, 'booklet no. is searchable');
  assert.strictEqual(run({ q: 'zf-77' }).rows.length, 1, 'bill no. is searchable');
  const all = run({ q: 'zeta' });
  assert.strictEqual(all.paidTotal, 410); assert.strictEqual(all.unpaidTotal, 900);
});

ok('photos PDF comes back to the app, second time from cache', () => {
  const o = g.readAll_('Outlets').find((x) => x.Outlet_Code === 'IMP');
  const d = { outletId: o.Outlet_ID, from: today, to: today, q: 'zeta', type: 'vouchers' };
  const r1 = g.post({ action: 'photosPdf', token: A(), data: d });
  assert(r1.ok && r1.data.data && !r1.data.cached, JSON.stringify(r1).slice(0, 200));
  const r2 = g.post({ action: 'photosPdf', token: A(), data: d });
  assert(r2.data.cached && r2.data.url === r1.data.url);
});

ok('edit: manager and admin can correct entries, staff cannot; every change is logged', () => {
  const o = g.readAll_('Outlets').find((x) => x.Outlet_Code === 'IMP');
  const v = g.readAll_('Vouchers').find((x) => x.Client_ID === 'findfind-1');
  const staff = g.post({ action: 'login', data: { username: 'usha2', password: 'pass1' } }).data.token;
  const denied = g.post({ action: 'editRecord', token: staff, data: { kind: 'voucher', id: v.Voucher_ID, changes: { Amount_INR: 1 }, reason: 'x' } });
  assert.strictEqual(denied.code, 'FORBIDDEN');
  const got = g.post({ action: 'getRecord', token: A(), data: { kind: 'voucher', id: v.Voucher_ID } }).data;
  assert.strictEqual(got.fields.Amount_INR, '410');
  assert.strictEqual(g.post({ action: 'editRecord', token: A(), data: { kind: 'voucher', id: v.Voucher_ID, changes: { Amount_INR: 450 } } }).code, 'VALIDATION', 'reason required');
  const e = g.post({ action: 'editRecord', token: A(), data: { kind: 'voucher', id: v.Voucher_ID, reason: 'wrong amount', changes: { Amount_INR: '450', Vendor_Name: 'Zeta Farms' } } });
  assert(e.ok && e.data.changed && e.data.changes.length === 1, JSON.stringify(e));
  assert.strictEqual(Number(g.readAll_('Vouchers').find((x) => x.Client_ID === 'findfind-1').Amount_INR), 450);
  assert(g.readAll_('Logs').some((l) => l.Action === 'editRecord' && /410.*450/.test(l.Details) && /wrong amount/.test(l.Message)));
  assert.strictEqual(g.post({ action: 'editRecord', token: A(), data: { kind: 'voucher', id: v.Voucher_ID, reason: 'x', changes: { Submitted_By: 'me' } } }).code, 'VALIDATION');
  const bill = g.readAll_('Due_Bills').find((b) => b.Client_ID === 'findfind-2');
  assert(g.post({ action: 'editRecord', token: A(), data: { kind: 'dueBill', id: bill.Bill_ID, reason: 'paid by cheque', changes: { Status: 'PAID' } } }).ok);
  const nb = g.readAll_('Due_Bills').find((b) => b.Client_ID === 'findfind-2');
  assert.strictEqual(nb.Status, 'PAID'); assert(nb.Paid_On);
  const dc = g.readAll_('Daily_Cash')[0]; assert(dc, 'need a daily cash row');
  if (dc) {
    assert(g.post({ action: 'editRecord', token: A(), data: { kind: 'dailyCash', id: dc.Entry_ID, reason: 'typo', changes: { Cash_Added_For_Banking: 777 } } }).ok);
    const ndc = g.readAll_('Daily_Cash').find((x) => x.Entry_ID === dc.Entry_ID);
    assert.strictEqual(Number(ndc.Cash_Collected), 777);
  }
});

ok('cancel: manager/admin only, reason required, row kept but counted nowhere, logged', () => {
  const sv = g.post({ action: 'saveOutlet', token: A(), data: { name: 'Cancel Test', code: 'CXL', area: 'Indore', openingImprest: 5000 } });
  const o = sv.data.outlets.find((x) => x.code === 'CXL');
  const pic = { voucher: { data: tinyJpeg, mime: 'image/jpeg' } };
  const v = g.post({ action: 'submitVoucher', token: A(), data: { clientId: 'cxlcxlcx-1', outletId: o.id, date: today, vendor: 'Oops Co', amount: 800, bookletNo: '0700', paymentMode: 'Imprest Cash', photos: pic } });
  assert(v.ok, JSON.stringify(v));
  const dc = g.post({ action: 'submitDailyCash', token: A(), data: { clientId: 'cxlcxlcx-2', outletId: o.id, date: today, cashAdded: 900, deposit: 0 } });
  assert(dc.ok);
  const month = today.slice(0, 7);
  assert.strictEqual(g.post({ action: 'imprest', token: A(), data: { outletId: o.id, month } }).data.spent, 800);
  const staff = g.post({ action: 'login', data: { username: 'usha2', password: 'pass1' } }).data.token;
  assert.strictEqual(g.post({ action: 'cancelRecord', token: staff, data: { kind: 'voucher', id: v.data.id, reason: 'x' } }).code, 'FORBIDDEN');
  assert.strictEqual(g.post({ action: 'cancelRecord', token: A(), data: { kind: 'voucher', id: v.data.id } }).code, 'VALIDATION', 'reason required');
  const c = g.post({ action: 'cancelRecord', token: A(), data: { kind: 'voucher', id: v.data.id, reason: 'entered twice' } });
  assert(c.ok && !c.data.already, JSON.stringify(c));
  assert(g.post({ action: 'cancelRecord', token: A(), data: { kind: 'voucher', id: v.data.id, reason: 'again' } }).data.already);
  assert(g.post({ action: 'cancelRecord', token: A(), data: { kind: 'dailyCash', id: dc.data.id, reason: 'wrong day' } }).ok);
  const row = g.readAll_('Vouchers').find((x) => x.Voucher_ID === v.data.id);
  assert(/by admin — entered twice/.test(row.Cancelled), row.Cancelled);
  const L = g.post({ action: 'imprest', token: A(), data: { outletId: o.id, month } }).data;
  assert.strictEqual(L.spent, 0); assert.strictEqual(L.lines.length, 0); assert.strictEqual(L.banking.collected, 0);
  const base = { outletId: o.id, from: today, to: today };
  assert.strictEqual(g.post({ action: 'accounts', token: A(), data: base }).data.rows.length, 0);
  const cx = g.post({ action: 'accounts', token: A(), data: Object.assign({ status: 'cancelled' }, base) }).data;
  assert.deepStrictEqual(cx.rows.map((r) => r.id), [v.data.id]); assert(cx.rows[0].cancelled);
  assert.strictEqual(g.post({ action: 'history', token: A(), data: { outletId: o.id } }).data.vouchers.length, 0);
  assert.strictEqual(g.post({ action: 'editRecord', token: A(), data: { kind: 'voucher', id: v.data.id, reason: 'x', changes: { Amount_INR: 5 } } }).code, 'VALIDATION');
  // A cancelled entry frees its booklet no. and its day for the right entry.
  assert(g.post({ action: 'submitVoucher', token: A(), data: { clientId: 'cxlcxlcx-3', outletId: o.id, date: today, vendor: 'Right Co', amount: 80, bookletNo: '0700', photos: pic } }).ok);
  assert(g.post({ action: 'submitDailyCash', token: A(), data: { clientId: 'cxlcxlcx-4', outletId: o.id, date: today, cashAdded: 950, deposit: 0 } }).ok);
  assert(g.readAll_('Logs').some((l) => l.Action === 'cancelRecord' && /Oops Co/.test(l.Details)));
});

ok('due bill paid later: payment details kept; paid in imprest cash comes out of the imprest', () => {
  const o = g.readAll_('Outlets').find((x) => x.Outlet_Code === 'CXL');
  const month = today.slice(0, 7);
  const add = (cid, amt) => g.post({ action: 'submitDueBill', token: A(), data: { clientId: cid, outletId: o.Outlet_ID, date: today, vendor: 'Credit Co', amount: amt, billNo: 'CC-' + cid.slice(-1) } }).data.id;
  const b1 = add('duepaydu-1', 600), b2 = add('duepaydu-2', 250);
  const before = g.post({ action: 'imprest', token: A(), data: { outletId: o.Outlet_ID, month } }).data.spent;
  assert(g.post({ action: 'markDuePaid', token: A(), data: { billId: b1, paidOn: today, payMode: 'Imprest Cash', payRef: 'V-0701' } }).ok);
  assert(g.post({ action: 'markDuePaid', token: A(), data: { billId: b2, paidOn: today, payMode: 'UPI', payRef: 'UTR998' } }).ok);
  const L = g.post({ action: 'imprest', token: A(), data: { outletId: o.Outlet_ID, month } }).data;
  assert.strictEqual(L.spent - before, 600, 'only the imprest-cash payment reduces the imprest');
  assert(L.lines.some((l) => l.ref === b1 && l.src === 'dueBill'));
  const acc = g.post({ action: 'accounts', token: A(), data: { outletId: o.Outlet_ID, from: today, to: today, type: 'bills' } }).data;
  const r2 = acc.rows.find((r) => r.id === b2);
  assert(r2.paid && /UPI · UTR998/.test(r2.status), r2.status);
  // Back to Due clears the payment details.
  assert(g.post({ action: 'editRecord', token: A(), data: { kind: 'dueBill', id: b2, reason: 'not paid yet', changes: { Status: 'DUE' } } }).ok);
  const nb = g.readAll_('Due_Bills').find((b) => b.Bill_ID === b2);
  assert.strictEqual(nb.Pay_Mode, ''); assert.strictEqual(nb.Paid_On, '');
  assert.strictEqual(g.post({ action: 'editRecord', token: A(), data: { kind: 'dueBill', id: b2, reason: 'x', changes: { Pay_Mode: 'UPI' } } }).code, 'VALIDATION');
});

ok('banking sheet: platform sales per day, each cafe with its own platform list', () => {
  const boot = g.post({ action: 'bootstrap', token: A() }).data;
  assert.deepStrictEqual(boot.lists.PLATFORM.map((l) => l.value), ['Card', 'UPI', 'Swiggy', 'Zomato']);
  assert.strictEqual(g.post({ action: 'submitPayout', token: A(), data: {} }).code, 'BAD_REQUEST', 'payout action is gone');
  const sv = g.post({ action: 'saveOutlet', token: A(), data: { name: 'Platform Test', code: 'PLT', area: 'Indore', openingImprest: 0, openingBankingDue: 0 } });
  const o = sv.data.outlets.find((x) => x.code === 'PLT');
  const month = today.slice(0, 7), prev = g.prevMonth_(month);
  const dc = (cid, date, cash, platforms) => g.post({ action: 'submitDailyCash', token: A(), data: { clientId: cid, outletId: o.id, date, cashAdded: cash, deposit: 0, platforms } });
  assert(dc('platplat-1', prev + '-20', 1000, { Swiggy: 2000, Card: '' }).ok);
  assert(dc('platplat-2', today, 3000, { Card: '1500', Swiggy: 2500, Zomato: 0 }).ok);
  assert.strictEqual(dc('platplat-3', yesterday, 10, { Card: -5 }).code, 'VALIDATION');
  assert.strictEqual(g.readAll_('Daily_Cash').find((r) => r.Client_ID === 'platplat-2').Platform_Sales, '{"Card":1500,"Swiggy":2500}');
  let B = g.post({ action: 'imprest', token: A(), data: { outletId: o.id, month } }).data.banking;
  // No list of its own yet: the common list, in list order, even platforms with no sales.
  assert.deepStrictEqual(B.platformNames, ['Card', 'UPI', 'Swiggy', 'Zomato']);
  assert.deepStrictEqual(B.platforms.map((p) => p.sales), [1500, 0, 2500, 0]);
  assert.strictEqual(B.totalSales, 7000); assert.strictEqual(B.platformSales, 4000);
  assert.strictEqual(B.days.find((x) => x.date === today).sales.Swiggy, 2500);
  // The cafe gets its own list: only those, plus any old name that still has sales this month.
  ['Swiggy', 'Paytm', 'Fudr'].forEach((v) => assert(g.post({ action: 'addListValue', token: A(), data: { type: 'PLATFORM', value: v, outletId: o.id } }).ok));
  B = g.post({ action: 'imprest', token: A(), data: { outletId: o.id, month } }).data.banking;
  assert.deepStrictEqual(B.platformNames, ['Swiggy', 'Paytm', 'Fudr', 'Card']);
  const other = g.post({ action: 'imprest', token: A(), data: { outletId: g.readAll_('Outlets').find((x) => x.Outlet_Code === 'BNK').Outlet_ID, month } }).data.banking;
  assert.deepStrictEqual(other.platformNames, ['Card', 'UPI', 'Swiggy', 'Zomato'], 'other cafes keep the common list');
  const dcid = g.readAll_('Daily_Cash').find((r) => r.Client_ID === 'platplat-2').Entry_ID;
  assert(g.post({ action: 'editRecord', token: A(), data: { kind: 'dailyCash', id: dcid, reason: 'card typo', changes: { Platform_Sales: { Card: 1600, Swiggy: 2500 } } } }).ok);
  g.post({ action: 'buildImprestSheet', token: A(), data: { outletId: o.id, month } });
  const rows = g.__state.books.BOOK1.getSheetByName('PLT ' + month).rows;
  const head = rows.find((x) => x[0] === 'BANKING SHEET (date wise)');
  assert.deepStrictEqual(head.slice(1, 11), ['Cash collected', 'Expenses (cash)', 'Deposited in bank', 'Used for imprest', 'Cash banking due',
    'Swiggy sales', 'Paytm sales', 'Fudr sales', 'Card sales', 'Total sales']);
  const tot = rows.filter((x) => x[0] === 'TOTAL').pop();
  assert.deepStrictEqual(tot.slice(6, 11), [2500, 0, 0, 1600, 7100]);
  assert(!rows.some((x) => /PAYOUT|PLATFORMS/.test(String(x[0]))), 'no payout blocks');
});

ok('expenses paid from sales cash: cafe setting, daily cash amount lowers banking due', () => {
  const sv = g.post({ action: 'saveOutlet', token: A(), data: { name: 'Cash Cafe', code: 'CSH', area: 'Indore', openingImprest: 0, openingBankingDue: 500, expenseFrom: 'SALES_CASH' } });
  assert(sv.ok, JSON.stringify(sv));
  const o = sv.data.outlets.find((x) => x.code === 'CSH');
  assert.strictEqual(o.expenseFrom, 'SALES_CASH');
  assert.strictEqual(sv.data.outlets.find((x) => x.code === 'BNK').expenseFrom, 'IMPREST', 'empty means imprest');
  assert.strictEqual(g.post({ action: 'saveOutlet', token: A(), data: { id: o.id, name: 'Cash Cafe', code: 'CSH', expenseFrom: 'BANK' } }).code, 'VALIDATION');
  const boot = g.post({ action: 'bootstrap', token: A() }).data;
  assert(boot.lists.PAYMENT_MODE.some((l) => l.value === 'Sales cash'));
  const month = today.slice(0, 7), prev = g.prevMonth_(month);
  const dc = (cid, date, cash, ex, dep) => g.post({ action: 'submitDailyCash', token: A(), data: { clientId: cid, outletId: o.id, date, cashAdded: cash, cashExpenses: ex, deposit: dep } });
  assert(dc('cashcash-1', prev + '-05', 4000, 600, 3000).ok);    // last month: +400 due
  assert(dc('cashcash-2', today, 5000, 500, 2000).ok);
  assert.strictEqual(dc('cashcash-3', yesterday, 10, -1, 0).code, 'VALIDATION');
  // A bill paid from sales cash is listed but never touches the imprest (the typed amount is what counts for banking).
  assert(g.post({ action: 'submitVoucher', token: A(), data: { clientId: 'cashvch-1', outletId: o.id, date: today, vendor: 'Ice Man', amount: 500, paymentMode: 'Sales cash', photos: { voucher: { data: tinyJpeg, mime: 'image/jpeg' } } } }).ok);
  const L = g.post({ action: 'imprest', token: A(), data: { outletId: o.id, month } }).data;
  assert.strictEqual(L.expenseFrom, 'SALES_CASH');
  assert.strictEqual(L.spent, 0); assert.strictEqual(L.otherPaid, 500);
  const B = L.banking;
  assert.deepStrictEqual([B.opening, B.collected, B.expenses, B.deposited, B.closing], [900, 5000, 500, 2000, 3400]);
  const id = g.readAll_('Daily_Cash').find((r) => r.Client_ID === 'cashcash-2').Entry_ID;
  assert(g.post({ action: 'editRecord', token: A(), data: { kind: 'dailyCash', id, reason: 'one more bill', changes: { Cash_Expenses: 700 } } }).ok);
  assert.strictEqual(g.post({ action: 'imprest', token: A(), data: { outletId: o.id, month } }).data.banking.closing, 3200);
  g.post({ action: 'buildImprestSheet', token: A(), data: { outletId: o.id, month } });
  const rows = g.__state.books.BOOK1.getSheetByName('CSH ' + month).rows;
  assert(/^BANKING REGISTER/.test(rows[0][0]), rows[0][0]);
  assert(!rows.some((x) => x[0] === 'Closing imprest balance'), 'no imprest block');
  const tot = rows.filter((x) => x[0] === 'TOTAL').pop();
  assert.deepStrictEqual(tot.slice(0, 6), ['TOTAL', 5000, 700, 2000, 0, 3200]);
});

ok('text starting with = + - @ is stored as text, never run as a formula', () => {
  const o = g.post({ action: 'saveOutlet', token: A(), data: { name: 'Text Test', code: 'TXT', area: 'Indore', openingImprest: 1000 } })
    .data.outlets.find((x) => x.code === 'TXT');
  const pic = { voucher: { data: tinyJpeg, mime: 'image/jpeg' } };
  const v = g.post({ action: 'submitVoucher', token: A(), data: { clientId: 'formform-1', outletId: o.id, date: today, vendor: '@Dairy',
    description: '-2 kg paneer', category: '=HYPERLINK("http://x")', amount: 10, paymentMode: 'UPI', photos: pic } });
  assert(v.ok, JSON.stringify(v));
  const raw = g.__state.getSS().getSheetByName('Vouchers').rows.find((r) => r.includes("'-2 kg paneer"));
  assert(raw, 'written with a leading apostrophe');
  assert(raw.includes("'=HYPERLINK(\"http://x\")") && raw.includes("'@Dairy"));
  const row = g.readAll_('Vouchers').find((x) => x.Voucher_ID === v.data.id);
  assert.strictEqual(row.Description, '-2 kg paneer', 'read back without the apostrophe');
  assert.strictEqual(row.Vendor_Name, '@Dairy');
  // A correction rewrites the whole row: the old formula-like cells stay protected.
  assert(g.post({ action: 'editRecord', token: A(), data: { kind: 'voucher', id: v.data.id, reason: 'typo', changes: { Amount_INR: 12 } } }).ok);
  const raw2 = g.__state.getSS().getSheetByName('Vouchers').rows.find((r) => r.includes(v.data.id));
  assert(raw2.includes("'-2 kg paneer") && !raw2.includes("''-2 kg paneer"), JSON.stringify(raw2));
  assert.strictEqual(g.readAll_('Vouchers').find((x) => x.Voucher_ID === v.data.id).Description, '-2 kg paneer');
});

ok('correction cannot move daily cash onto a day that already has one', () => {
  const o = g.post({ action: 'bootstrap', token: A() }).data.outlets.find((x) => x.code === 'TXT');
  assert(g.post({ action: 'submitDailyCash', token: A(), data: { clientId: 'movemove-0', outletId: o.id, date: today, cashAdded: 50, deposit: 0 } }).ok);
  const dc = g.post({ action: 'submitDailyCash', token: A(), data: { clientId: 'movemove-1', outletId: o.id, date: yesterday, cashAdded: 100, deposit: 0 } });
  assert(dc.ok, JSON.stringify(dc));
  const r = g.post({ action: 'editRecord', token: A(), data: { kind: 'dailyCash', id: dc.data.id, reason: 'wrong day', changes: { Date: today } } });
  assert.strictEqual(r.code, 'VALIDATION', JSON.stringify(r));
  assert(/already saved/.test(r.error));
  assert(g.post({ action: 'editRecord', token: A(), data: { kind: 'dailyCash', id: dc.data.id, reason: 'same day ok', changes: { Date: yesterday, Remarks: 'x' } } }).ok);
});

ok('imprest amount: a change counts from this month on, never rewrites the balance or earlier months', () => {
  const sv = g.post({ action: 'saveOutlet', token: A(), data: { name: 'Float Test', code: 'FLT', area: 'Indore', openingImprest: 20000 } });
  let o = sv.data.outlets.find((x) => x.code === 'FLT');
  // Still being set up (no entries): the amount is also the opening balance.
  const set = g.post({ action: 'saveOutlet', token: A(), data: { id: o.id, name: 'Float Test', code: 'FLT', openingImprest: 18000 } });
  o = set.data.outlets.find((x) => x.code === 'FLT');
  assert.strictEqual(o.openingImprest, 18000); assert.strictEqual(o.openingBalance, 18000);
  const month = today.slice(0, 7), prev = g.prevMonth_(month);
  const pic = { voucher: { data: tinyJpeg, mime: 'image/jpeg' } };
  assert(g.post({ action: 'submitVoucher', token: A(), data: { clientId: 'fltfltfl-1', outletId: o.id, date: prev + '-10', vendor: 'Dairy', amount: 1000, paymentMode: 'Imprest Cash', photos: pic } }).ok);
  const before = g.post({ action: 'imprest', token: A(), data: { outletId: o.id, month: prev } }).data;
  assert.deepStrictEqual([before.imprestAmount, before.opening, before.closing, before.toReimburse], [18000, 18000, 17000, 1000]);
  // Float raised to 25,000.
  o = g.post({ action: 'saveOutlet', token: A(), data: { id: o.id, name: 'Float Test', code: 'FLT', openingImprest: 25000, openingBalance: 18000 } })
    .data.outlets.find((x) => x.code === 'FLT');
  assert.strictEqual(o.openingImprest, 25000); assert.strictEqual(o.openingBalance, 18000);
  const old = g.post({ action: 'imprest', token: A(), data: { outletId: o.id, month: prev } }).data;
  assert.deepStrictEqual([old.imprestAmount, old.opening, old.closing, old.toReimburse], [18000, 18000, 17000, 1000], 'last month unchanged');
  const now = g.post({ action: 'imprest', token: A(), data: { outletId: o.id, month } }).data;
  assert.deepStrictEqual([now.imprestAmount, now.opening, now.toReimburse], [25000, 17000, 8000]);
  // Saving again without a change adds nothing; a second change in the same month replaces the first.
  g.post({ action: 'saveOutlet', token: A(), data: { id: o.id, name: 'Float Test', code: 'FLT', openingImprest: 25000 } });
  g.post({ action: 'saveOutlet', token: A(), data: { id: o.id, name: 'Float Test', code: 'FLT', openingImprest: 24000 } });
  const changes = JSON.parse(g.readAll_('Outlets').find((x) => x.Outlet_Code === 'FLT').Imprest_Amount);
  assert.deepStrictEqual(changes, [{ from: month, amount: 24000 }]);
  // The opening balance changes only when asked for.
  g.post({ action: 'saveOutlet', token: A(), data: { id: o.id, name: 'Float Test', code: 'FLT', openingImprest: 24000, openingBalance: 18500 } });
  assert.strictEqual(g.post({ action: 'imprest', token: A(), data: { outletId: o.id, month: prev } }).data.opening, 18500);
});

ok('daily cash / booklet number taken by another phone a moment earlier is refused inside the lock', () => {
  const o = g.post({ action: 'saveOutlet', token: A(), data: { name: 'Race Test', code: 'RCE', area: 'Indore', openingImprest: 1000 } })
    .data.outlets.find((x) => x.code === 'RCE');
  const pic = { voucher: { data: tinyJpeg, mime: 'image/jpeg' } };
  // The other phone's row lands after this request's first check, just before it takes the lock.
  const realFlush = g.SpreadsheetApp.flush;
  function raceWith(row) {
    let once = true;
    g.SpreadsheetApp.flush = function () { if (once) { once = false; g.appendObj_(row.sheet, row.data); } return realFlush.apply(this, arguments); };
  }
  try {
    raceWith({ sheet: 'Daily_Cash', data: { Entry_ID: 'DC-RCE-OTHER', Client_ID: 'otherphone-1', Outlet_ID: o.id, Date: today, Cash_Added_For_Banking: 50 } });
    const dc = g.post({ action: 'submitDailyCash', token: A(), data: { clientId: 'racedc-01', outletId: o.id, date: today, cashAdded: 100, deposit: 0 } });
    assert.strictEqual(dc.code, 'VALIDATION', JSON.stringify(dc));
    assert(/already saved/.test(dc.error));
    raceWith({ sheet: 'Vouchers', data: { Voucher_ID: 'VCH-RCE-OTHER', Client_ID: 'otherphone-2', Outlet_ID: o.id, Date: today, Booklet_No: '0900', Amount_INR: 5 } });
    const v = g.post({ action: 'submitVoucher', token: A(), data: { clientId: 'racevch-01', outletId: o.id, date: today, vendor: 'Ice Co', amount: 40, bookletNo: '0900', photos: pic } });
    assert.strictEqual(v.code, 'VALIDATION', JSON.stringify(v));
    assert(/already used/.test(v.error));
  } finally {
    g.SpreadsheetApp.flush = realFlush;
  }
  assert.strictEqual(g.readAll_('Daily_Cash').filter((r) => String(r.Outlet_ID) === o.id).length, 1);
  assert.strictEqual(g.readAll_('Vouchers').filter((r) => String(r.Outlet_ID) === o.id).length, 1);
});

ok('register spreadsheet: banking amounts are numbers, voucher numbers stay text', () => {
  const o = g.post({ action: 'saveOutlet', token: A(), data: { name: 'Sheet Test', code: 'SHT', area: 'Indore', openingImprest: 1000 } })
    .data.outlets.find((x) => x.code === 'SHT');
  assert(g.post({ action: 'submitDailyCash', token: A(), data: { clientId: 'shtdc-001', outletId: o.id, date: today, cashAdded: 12500, deposit: 2000 } }).ok);
  assert(g.post({ action: 'submitVoucher', token: A(), data: { clientId: 'shtvch-01', outletId: o.id, date: today, vendor: 'Dairy', amount: 60, bookletNo: '00457',
    photos: { voucher: { data: tinyJpeg, mime: 'image/jpeg' } } } }).ok);
  assert(g.post({ action: 'buildImprestSheet', token: A(), data: { outletId: o.id, month: today.slice(0, 7) } }).ok);
  const rows = g.imprestBook_().getSheetByName('SHT ' + today.slice(0, 7)).rows;
  const bankHead = rows.findIndex((r) => r[0] === 'BANKING SHEET (date wise)');
  const day = rows.slice(bankHead).find((r) => r[0] === today);
  assert.strictEqual(day[1], 12500, 'Cash collected is a number');
  assert(rows.slice(0, bankHead).some((r) => typeof r[1] === 'string' && /\/ 00457$/.test(r[1])), 'booklet no. kept as text with its zeros');
});

ok('outlet: an empty imprest amount or banking due is refused, a missing one keeps the amount', () => {
  let o = g.post({ action: 'saveOutlet', token: A(), data: { name: 'Blank Test', code: 'BLK', area: 'Indore', openingImprest: 20000, openingBankingDue: 300 } })
    .data.outlets.find((x) => x.code === 'BLK');
  assert(g.post({ action: 'submitReimbursement', token: A(), data: { clientId: 'blkrmb-01', outletId: o.id, date: today, amount: 100, mode: 'Cash' } }).ok);
  const blank = g.post({ action: 'saveOutlet', token: A(), data: { id: o.id, name: 'Blank Test', code: 'BLK', openingImprest: '' } });
  assert.strictEqual(blank.code, 'VALIDATION', JSON.stringify(blank));
  assert.strictEqual(g.post({ action: 'saveOutlet', token: A(), data: { id: o.id, name: 'Blank Test', code: 'BLK', openingImprest: 'abc' } }).code, 'VALIDATION');
  assert.strictEqual(g.post({ action: 'saveOutlet', token: A(), data: { id: o.id, name: 'Blank Test', code: 'BLK', openingImprest: 20000, openingBankingDue: '' } }).code, 'VALIDATION');
  assert.strictEqual(g.post({ action: 'saveOutlet', token: A(), data: { id: o.id, name: 'Blank Test', code: 'BLK', openingImprest: 20000, openingBankingDue: -5 } }).code, 'VALIDATION');
  o = g.post({ action: 'saveOutlet', token: A(), data: { id: o.id, name: 'Blank Test', code: 'BLK', area: 'Indore 2' } }).data.outlets.find((x) => x.code === 'BLK');
  assert.deepStrictEqual([o.openingImprest, o.openingBalance, o.openingBankingDue, o.area], [20000, 20000, 300, 'Indore 2']);
  assert.strictEqual(String(g.readAll_('Outlets').find((x) => x.Outlet_Code === 'BLK').Imprest_Amount || ''), '');
});

ok('payment and imprest-received modes: only known ones, kept in their usual spelling', () => {
  const o = g.post({ action: 'saveOutlet', token: A(), data: { name: 'Mode Test', code: 'MOD', area: 'Indore', openingImprest: 1000 } })
    .data.outlets.find((x) => x.code === 'MOD');
  const v = g.post({ action: 'submitVoucher', token: A(), data: { clientId: 'modvch-01', outletId: o.id, date: today, vendor: 'Dairy', amount: 60, paymentMode: 'UPI',
    photos: { voucher: { data: tinyJpeg, mime: 'image/jpeg' } } } });
  const edit = (kind, id, changes) => g.post({ action: 'editRecord', token: A(), data: { kind, id, reason: 'fix mode', changes } });
  assert.strictEqual(edit('voucher', v.data.id, { Payment_Mode: 'Gpay' }).code, 'VALIDATION');
  assert(edit('voucher', v.data.id, { Payment_Mode: 'imprest cash' }).ok);
  assert.strictEqual(g.readAll_('Vouchers').find((r) => r.Voucher_ID === v.data.id).Payment_Mode, 'Imprest Cash');
  assert.strictEqual(g.post({ action: 'imprest', token: A(), data: { outletId: o.id, month: today.slice(0, 7) } }).data.spent, 60);
  const r = g.post({ action: 'submitReimbursement', token: A(), data: { clientId: 'modrmb-01', outletId: o.id, date: today, amount: 100, mode: 'Cash' } });
  assert.strictEqual(edit('reimburse', r.data.id, { Mode: 'From Cafe Kitty' }).code, 'VALIDATION');
  assert(edit('reimburse', r.data.id, { Mode: 'from CAFE cash' }).ok);
  assert.strictEqual(g.readAll_('Imprest_Reimbursements').find((x) => x.Reimb_ID === r.data.id).Mode, 'From cafe cash');
  const b = g.post({ action: 'submitDueBill', token: A(), data: { clientId: 'moddue-01', outletId: o.id, date: today, vendor: 'Gas', amount: 500 } });
  assert.strictEqual(g.post({ action: 'markDuePaid', token: A(), data: { billId: b.data.id, paidOn: today, payMode: 'Imprest' } }).code, 'VALIDATION');
  assert(g.post({ action: 'markDuePaid', token: A(), data: { billId: b.data.id, paidOn: today, payMode: 'IMPREST CASH' } }).ok);
  assert.strictEqual(g.readAll_('Due_Bills').find((x) => x.Bill_ID === b.data.id).Pay_Mode, 'Imprest Cash');
  assert(edit('dueBill', b.data.id, { Pay_Mode: 'cheque' }).ok);
  assert.strictEqual(g.readAll_('Due_Bills').find((x) => x.Bill_ID === b.data.id).Pay_Mode, 'Cheque');
});

// ───────────── reliability release ─────────────

const PIC = { voucher: { data: tinyJpeg, mime: 'image/jpeg' } };
const call = (action, data, token) => g.post({ action, token: token || A(), data });
const newOutlet = (name, code, extra) => call('saveOutlet', Object.assign({ name, code, area: 'Indore', openingImprest: 10000 }, extra || {}))
  .data.outlets.find((x) => x.code === code);
const sheetOf = (name) => g.__state.getSS().getSheetByName(name);
/** Runs fn and returns how often the script fetched cells of this sheet. */
function readsOf(name, fn) {
  const sh = sheetOf(name), real = sh.getRange;
  let n = 0;
  sh.getRange = (...a) => { const r = real(...a), gv = r.getValues; r.getValues = () => { n++; return gv(); }; return r; };
  try { fn(); } finally { sh.getRange = real; }
  return n;
}
/** Runs fn with one function of an object replaced. */
function withStub(obj, key, stub, fn) {
  const real = obj[key];
  obj[key] = stub(real);
  try { return fn(); } finally { obj[key] = real; }
}

ok('schema: a missing column and a missing sheet are added by the first request, data untouched', () => {
  const outlets = sheetOf('Outlets'), ss = g.__state.getSS();
  const col = outlets.rows[0].indexOf('Imprest_Amount');
  assert.strictEqual(col, outlets.rows[0].length - 1);
  outlets.rows.forEach((r) => { r.length = Math.min(r.length, col); });
  ss.deleteSheet(sheetOf('Imprest_Reimbursements'));
  // A real date in a text column (typed by hand in the sheet) must still read as that date afterwards.
  const bills = sheetOf('Due_Bills'), paid = bills.rows[0].indexOf('Paid_On');
  const bill = bills.rows.find((r, i) => i && r[paid]);
  const was = bill[paid];
  bill[paid] = new g.__Date(was + 'T00:00:00Z');
  g.__state.props.SCHEMA_SIG = 'old version';
  assert(call('bootstrap').ok);
  assert.strictEqual(outlets.rows[0][col], 'Imprest_Amount');
  assert(sheetOf('Imprest_Reimbursements'), 'sheet made');
  assert.strictEqual(g.readAll_('Due_Bills').find((b) => b.Bill_ID === bill[0]).Paid_On, was);
  assert.notStrictEqual(g.__state.props.SCHEMA_SIG, 'old version');
  // Nothing more to do: the next request does not touch the header rows for it.
  withStub(g, 'ensureSheet_', () => () => { throw new Error('should not run'); }, () => assert(call('bootstrap').ok));
  assert(!g.readAll_('Logs').some((l) => l.Level === 'ERROR' && l.Action === 'schema'));
});

ok('schema: a failed update is logged, does not break the request, and is tried again later', () => {
  g.__state.props.SCHEMA_SIG = 'old version';
  let tries = 0;
  withStub(g, 'ensureSheet_', () => () => { tries++; throw new Error('Sheets is busy'); }, () => {
    assert(call('bootstrap').ok);
    assert(call('bootstrap').ok);
  });
  assert.strictEqual(tries, 1, 'not on every request');
  assert.strictEqual(g.__state.props.SCHEMA_SIG, 'old version', 'not marked as done');
  assert(g.readAll_('Logs').some((l) => l.Level === 'ERROR' && l.Action === 'schema' && /Sheets is busy/.test(l.Message)));
  g.CacheService.getScriptCache().remove('schema_failed');
  assert(call('bootstrap').ok);
  assert.notStrictEqual(g.__state.props.SCHEMA_SIG, 'old version');
});

ok('each sheet is read once per request; nothing is remembered between requests or across the lock', () => {
  const o = newOutlet('Memo Test', 'MEM');
  assert.strictEqual(readsOf('Users', () => call('bootstrap')), 2, 'header + rows');
  assert.strictEqual(readsOf('Vouchers', () => call('dashboard', { outletId: o.id })), 2);
  g.appendObj_('Lists', { Type: 'VENDOR', Value: 'Typed In Sheet', Outlet_ID: o.id, Active: 'TRUE' });
  assert(call('bootstrap').data.lists.VENDOR.some((l) => l.value === 'Typed In Sheet'));
  // Rows handed out are copies.
  g.resetMemo_(true);
  try {
    g.readAll_('Outlets')[0].Outlet_Name = 'Changed';
    assert.notStrictEqual(g.readAll_('Outlets')[0].Outlet_Name, 'Changed');
    // Another phone's row, added after this request's first read, is seen once the lock is taken.
    const before = g.readAll_('Lists').length;
    sheetOf('Lists').rows.push(['VENDOR', 'Other Phone', o.id, 'TRUE']);
    assert.strictEqual(g.readAll_('Lists').length, before);
    g.unlock_(g.lock_());
    assert.strictEqual(g.readAll_('Lists').length, before + 1);
  } finally { g.resetMemo_(false); }
});

ok('changing one field never rewrites the others (two people on the same row)', () => {
  const u = g.readAll_('Users').find((x) => x.Username === 'usha2');
  const sh = sheetOf('Users'), mail = sh.rows[0].indexOf('Email');
  // The admin's change lands between this request's read of the row and its write.
  withStub(sh, 'getRange', (real) => (r, c, nr, nc) => {
    const rng = real(r, c, nr, nc), set = rng.setValues;
    rng.setValues = (v) => { if (r === u._row) sh.rows[r - 1][mail] = 'new@example.com'; return set(v); };
    return rng;
  }, () => g.updateRow_('Users', u._row, { Last_Login: '2026-01-01 10:00:00' }));
  const now = g.readAll_('Users').find((x) => x.Username === 'usha2');
  assert.deepStrictEqual([now.Email, now.Last_Login], ['new@example.com', '2026-01-01 10:00:00']);
});

ok('a password change follows the user when their row has moved', () => {
  assert(call('saveUser', { name: 'Gone', username: 'gone1', password: 'pass1', role: 'STAFF', outletIds: [usn()] }).ok);
  assert(call('saveUser', { name: 'Stays', username: 'stays1', password: 'pass1', role: 'STAFF', outletIds: [usn()] }).ok);
  assert(call('saveUser', { name: 'Last', username: 'last1', password: 'pass1', role: 'STAFF', outletIds: [usn()] }).ok);
  const tok = g.post({ action: 'login', data: { username: 'stays1', password: 'pass1' } }).data.token;
  // "gone1" is deleted while this request is hashing the new password.
  withStub(g, 'checkPasswordRules_', (real) => (p) => { real(p); sheetOf('Users').rows.splice(g.readAll_('Users').find((x) => x.Username === 'gone1')._row - 1, 1); },
    () => assert(call('changePassword', { oldPassword: 'pass1', newPassword: 'pass2' }, tok).ok));
  assert(g.post({ action: 'login', data: { username: 'stays1', password: 'pass2' } }).ok);
  assert(g.post({ action: 'login', data: { username: 'last1', password: 'pass1' } }).ok, 'the next user keeps their own password');
});

ok('dashboard: same numbers as the Imprest screen, own outlet only', () => {
  const o = newOutlet('Dash Test', 'DSH', { openingImprest: 5000, openingBankingDue: 100 });
  const month = today.slice(0, 7), prev = g.prevMonth_(month);
  const v = (cid, date, amount, mode) => { const r = call('submitVoucher', { clientId: cid, outletId: o.id, date, vendor: 'Dairy', amount, paymentMode: mode, photos: PIC }); assert(r.ok, JSON.stringify(r)); return r.data.id; };
  v('dashdash-1', today, 100.1, 'Imprest Cash'); v('dashdash-2', today, 200.2, 'UPI'); v('dashdash-3', prev + '-10', 700, 'Imprest Cash');
  const x = v('dashdash-4', today, 999, 'Imprest Cash');
  assert(call('cancelRecord', { kind: 'voucher', id: x, reason: 'twice' }).ok);
  const b1 = call('submitDueBill', { clientId: 'dashdue-1', outletId: o.id, date: today, vendor: 'Gas', amount: 300 }).data.id;
  call('submitDueBill', { clientId: 'dashdue-2', outletId: o.id, date: prev + '-05', vendor: 'Gas', amount: 50, photos: { bill: PIC.voucher } });
  assert(call('markDuePaid', { billId: b1, payMode: 'Imprest Cash' }).ok);
  call('submitDailyCash', { clientId: 'dashcash-1', outletId: o.id, date: today, cashAdded: 1000, deposit: 400 });
  // A row without its photo, as in entries typed straight into the sheet.
  g.appendObj_('Vouchers', { Voucher_ID: 'VCH-DSH-X', Client_ID: 'nophoto-1', Outlet_ID: o.id, Date: today, Vendor_Name: 'Ice', Amount_INR: 10, Payment_Mode: 'UPI' });
  const D = call('dashboard', { outletId: o.id });
  assert(D.ok, JSON.stringify(D));
  const L = call('imprest', { outletId: o.id, month }).data, d = D.data;
  assert.deepStrictEqual(d.imprest, { amount: L.imprestAmount, balance: L.closing, toReimburse: L.toReimburse });
  assert.strictEqual(L.closing, 3899.9);
  assert.deepStrictEqual(d.banking, { due: L.banking.closing });
  assert.strictEqual(d.month.vouchersAmt, g.round2_(L.lines.filter((l) => l.src === 'voucher').reduce((s, l) => s + l.amount, 0)));
  assert.deepStrictEqual(d.month, { label: L.monthLabel, vouchers: 3, vouchersAmt: 310.3, dueBills: 1, dueAmt: 300 });
  assert.deepStrictEqual(d.today, { vouchers: 3, vouchersAmt: 310.3, dueBills: 1, dueAmt: 300, dailyCash: true });
  assert.deepStrictEqual(d.yesterday, { dailyCash: false });
  assert.deepStrictEqual(d.due, { count: 1, amount: 50, oldest: prev + '-05' });
  assert.strictEqual(d.missingPhotos, 2, 'voucher without photo + bill without photo');
  assert.strictEqual(d.week.length, 7);
  assert.deepStrictEqual(d.week[6], { date: today, amount: 310.3 });
  assert.strictEqual(d.week[5].date, yesterday);
  const st = g.post({ action: 'login', data: { username: 'usha2', password: 'pass1' } }).data.token;
  assert.strictEqual(call('dashboard', { outletId: o.id }, st).code, 'FORBIDDEN');
  assert(call('dashboard', { outletId: usn() }, st).ok);
  // Sales-cash cafe: no imprest block. A cafe with no entries at all: zeros, not an error.
  const c = newOutlet('Dash Cash', 'DSC', { openingImprest: 0, expenseFrom: 'SALES_CASH' });
  const e = call('dashboard', { outletId: c.id }).data;
  assert.strictEqual(e.imprest, null); assert.strictEqual(e.banking, null);
  assert.deepStrictEqual([e.month.vouchers, e.due.count, e.due.oldest, e.missingPhotos], [0, 0, '', 0]);
});

ok('dashboard: PDF status from pdfDays_, null when that is missing or fails', () => {
  const o = newOutlet('Pdf Status', 'PDS');
  const get = (stub) => withStub(g, 'pdfDays_', () => stub, () => call('dashboard', { outletId: o.id }).data.pdf);
  assert.strictEqual(get(undefined), null);
  assert.strictEqual(get(() => { throw new Error('no log sheet'); }), null);
  assert.deepStrictEqual(get((d) => { assert.strictEqual(d.outletId, o.id); return {
    days: [{ date: '2020-01-01', state: 'made' }, { date: '2020-01-02', state: 'none' }, { date: '2020-01-03', state: 'changed' }, { date: today, state: 'none' }],
    pdfs: [{ createdAt: '2026-01-02 10:00:00' }, { createdAt: '2026-01-05 09:00:00' }] }; }), { pendingDays: 2, lastMade: '2026-01-05 09:00:00' });
});

ok('clientError: phone crashes go to Logs, trimmed and limited, no email', () => {
  const st = g.post({ action: 'login', data: { username: 'usha2', password: 'pass1' } }).data.token;
  const mails = g.__state.mails.length;
  const r = call('clientError', { items: [{ at: '2026-12-30T10:00:00Z', kind: 'crash', message: 'm'.repeat(5000), stack: 's'.repeat(9000), route: '#/new/bill', version: '9', ua: 'Android', mem: { used: 5 } }, null, 'x'] }, st);
  assert.deepStrictEqual(r.data, { saved: 1 });
  const row = g.readAll_('Logs').filter((l) => l.Level === 'CLIENT').pop();
  assert.strictEqual(row.User, 'usha2'); assert.strictEqual(row.Action, 'crash');
  assert(row.Message.length === 300 && row.Details.length <= 2000 && /#\/new\/bill/.test(row.Details) && /"used":5/.test(row.Details));
  const many = { items: Array.from({ length: 50 }, (_, i) => ({ kind: 'error', message: 'e' + i })) };
  assert.strictEqual(call('clientError', many, st).data.saved, 20);
  assert.strictEqual(call('clientError', many, st).data.saved, 20);
  assert.strictEqual(call('clientError', many, st).data.saved, 19, '60 an hour');
  assert.strictEqual(call('clientError', many, st).data.saved, 0);
  assert.strictEqual(call('clientError', {}, st).data.saved, 0);
  assert.strictEqual(g.post({ action: 'clientError', data: many }).code, 'AUTH');
  assert.strictEqual(g.__state.mails.length, mails);
});

ok('login: "Scheme 140" finds scheme140; an exact name with a space wins; spaces give no extra guesses', () => {
  assert(call('saveUser', { name: 'Scheme 140', username: 'scheme140', password: 'pass1', role: 'STAFF', outletIds: [usn()] }).ok);
  const login = (username, password) => g.post({ action: 'login', data: { username, password } });
  ['scheme140', 'Scheme 140', ' SCHEME  140 '].forEach((n) => assert(login(n, 'pass1').ok, n));
  g.createUser_({ Name: 'Old', Username: 'old name', Role: 'STAFF', Outlet_IDs: usn(), password: 'pass3' });
  g.createUser_({ Name: 'Other', Username: 'oldname', Role: 'STAFF', Outlet_IDs: usn(), password: 'pass4' });
  assert.strictEqual(login('Old Name', 'pass3').data.bootstrap.user.username, 'old name');
  assert.strictEqual(login('oldname', 'pass4').data.bootstrap.user.username, 'oldname');
  const logs = g.readAll_('Logs').length;
  assert.strictEqual(login('scheme 140', 'bad').code, 'VALIDATION');
  const added = g.readAll_('Logs').slice(logs);
  assert.strictEqual(added.length, 1, 'one failure, one log row');
  assert.strictEqual(added[0].User, 'scheme 140');
  ['scheme140', 's cheme140', 'sc heme140', 'sch eme140'].forEach((n) => login(n, 'bad'));
  assert.strictEqual(login('scheme140', 'pass1').code, 'LOCKED');
  // The admin setting a new password lifts the lock.
  const u = g.readAll_('Users').find((x) => x.Username === 'scheme140');
  assert(call('saveUser', { id: u.User_ID, name: 'Scheme 140', username: 'scheme140', password: 'pass9', role: 'STAFF', outletIds: [usn()] }).ok);
  assert(login('scheme140', 'pass9').ok);
});

ok('junk requests are refused, not reported as server errors', () => {
  const mails = g.__state.mails.length;
  assert.strictEqual(g.post(null).code, 'BAD_REQUEST');
  assert.strictEqual(g.post({ action: 'constructor', token: A() }).code, 'BAD_REQUEST');
  withStub(g.Utilities, 'base64DecodeWebSafe', () => () => { throw new Error('Could not decode string.'); },
    () => assert.strictEqual(g.post({ action: 'bootstrap', token: '%%.%%' }).code, 'AUTH'));
  // Real CacheService refuses keys over 250 characters.
  const cache = g.CacheService.getScriptCache();
  withStub(g.CacheService, 'getScriptCache', () => () => Object.assign({}, cache, { put: (k, v) => { if (k.length > 250) throw new Error('Argument too large: key'); cache.put(k, v); } }),
    () => assert.strictEqual(g.post({ action: 'login', data: { username: 'x'.repeat(400), password: 'y' } }).code, 'VALIDATION'));
  assert.strictEqual(g.__state.mails.length, mails, 'owner not mailed');
});

ok('report email: names are escaped', () => {
  const o = newOutlet('A & B <Cafe>', 'ESC');
  assert(call('submitVoucher', { clientId: 'escesc-01', outletId: o.id, date: yesterday, vendor: '<img src=x onerror=1>', amount: 5, photos: PIC }).ok);
  g.sendReportTo_({ Email: 'a@example.com', Name: 'Tom <b>', Role: 'ADMIN' }, 'DAILY');
  const html = g.__state.mails[g.__state.mails.length - 1].htmlBody;
  assert(html.includes('A &amp; B &lt;Cafe&gt;') && html.includes('&lt;img src=x') && html.includes('Tom &lt;b&gt;'));
  assert(!html.includes('<img') && !html.includes('<Cafe>') && !html.includes('Tom <b>'));
});

ok('booklet number used: says what to do, and when it looks like the same voucher', () => {
  const o = newOutlet('Book Msg', 'BKM');
  const v = (cid, extra) => call('submitVoucher', Object.assign({ clientId: cid, outletId: o.id, date: today, vendor: 'Dairy', amount: 60, bookletNo: '0457', photos: PIC }, extra));
  const id = v('bkmbkm-01').data.id;
  const same = v('bkmbkm-02', { vendor: 'DAIRY', amount: '60.00' });
  assert.strictEqual(same.code, 'VALIDATION');
  assert(same.error.startsWith('Booklet voucher no. 0457 is already used on ' + id), same.error);
  assert(/looks already saved/.test(same.error) && /History/.test(same.error), same.error);
  const other = v('bkmbkm-03', { amount: 75 });
  assert(other.error.startsWith('Booklet voucher no. 0457 is already used on ' + id), other.error);
  assert(/right number/.test(other.error) && !/looks already saved/.test(other.error), other.error);
});

ok('entry not saved → its photos are removed; saved after all → they are kept', () => {
  const o = newOutlet('Orphan Test', 'ORP');
  const send = (cid) => call('submitVoucher', { clientId: cid, outletId: o.id, date: today, vendor: 'Dairy', amount: 60, photos: PIC });
  const lastFile = () => g.__state.files[g.__state.files.length - 1];
  withStub(g.LockService, 'getScriptLock', () => () => ({ tryLock: () => false, waitLock() { throw new Error('Lock timeout'); }, releaseLock() {} }),
    () => assert.strictEqual(send('orporp-01').code, 'SERVER'));
  assert(lastFile().trashed, 'lock not free');
  withStub(g, 'nextId_', () => () => { throw new Error('Properties are busy'); }, () => assert.strictEqual(send('orporp-02').code, 'SERVER'));
  assert(lastFile().trashed, 'no number');
  // Sheets reports an error although the row went in: the retry finds it, with its photo.
  withStub(g, 'appendObj_', (real) => (name, obj) => { real(name, obj); if (name === 'Vouchers') throw new Error('Service timed out'); },
    () => assert.strictEqual(send('orporp-03').code, 'SERVER'));
  assert(!lastFile().trashed, 'photo of a saved row stays');
  assert(send('orporp-03').data.duplicate);
  // The vendor list failing does not fail the entry.
  withStub(g, 'rememberVendor_', () => () => { throw new Error('x'); }, () => assert(send('orporp-04').ok));
});

ok('photo added later: refused if the entry was cancelled meanwhile, no stray file', () => {
  const o = newOutlet('Late Cancel', 'LCN');
  const id = call('submitDueBill', { clientId: 'lcnlcn-01', outletId: o.id, date: today, vendor: 'Gas', amount: 60 }).data.id;
  const n = g.__state.files.length;
  const r = withStub(g, 'savePhoto_', (real) => (...a) => { const f = real(...a); assert(call('cancelRecord', { kind: 'dueBill', id, reason: 'twice' }).ok); return f; },
    () => call('attachPhoto', { recordType: 'dueBill', recordId: id, kind: 'bill', photos: { bill: PIC.voucher } }));
  assert.strictEqual(r.code, 'VALIDATION', JSON.stringify(r));
  assert(g.__state.files.length === n + 1 && g.__state.files[n].trashed);
});

ok('entry numbers stay unique after 999 in a month', () => {
  g.__state.props['seq_VCH_ZZZ_202612'] = '998';
  const ids = [1, 2, 3].map(() => g.nextId_('VCH', 'ZZZ', '2026-12-05'));
  assert.deepStrictEqual(ids, ['VCH-ZZZ-202612-999', 'VCH-ZZZ-202612-1000', 'VCH-ZZZ-202612-1001']);
});

ok('uploads: broken data refused, type taken from the file itself; impossible dates and blank vendors refused', () => {
  const o = newOutlet('Check Test', 'CHK');
  let n = 0;
  const send = (extra) => call('submitVoucher', Object.assign({ clientId: 'chkchk-' + (++n) + '0', outletId: o.id, date: today, vendor: 'Dairy', amount: 60, photos: PIC }, extra));
  const photo = (data, mime) => ({ photos: { voucher: { data, mime: mime || 'image/jpeg' } } });
  assert.strictEqual(send(photo(Buffer.from('<html>not a photo').toString('base64'))).code, 'VALIDATION');
  assert.strictEqual(send(photo({ a: 1 })).code, 'VALIDATION');
  withStub(g.Utilities, 'base64Decode', () => () => { throw new Error('Could not decode string.'); }, () => assert.strictEqual(send({}).code, 'VALIDATION'));
  assert(send(photo(Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10]).toString('base64'))).ok);
  assert(/\.png$/.test(g.__state.files[g.__state.files.length - 1].name), 'a PNG sent as JPEG is stored as PNG');
  assert(send(photo(Buffer.from('RIFF1234WEBPVP8 ').toString('base64'), 'image/webp')).ok);
  assert.strictEqual(send({ date: '2026-02-31' }).code, 'VALIDATION');
  assert.strictEqual(send({ date: '2026-00-10' }).code, 'VALIDATION');
  assert.strictEqual(send({ vendor: '   ' }).code, 'VALIDATION');
  const low = send({ paymentMode: 'imprest cash' }).data.record;
  assert.strictEqual(low.Payment_Mode, 'Imprest Cash', 'other spelling still leaves the imprest');
});

ok('a note like "1/2" stays a note, not a date', () => {
  const o = newOutlet('Note Test', 'NOT');
  const id = call('submitVoucher', { clientId: 'notnot-01', outletId: o.id, date: today, vendor: '7/11', description: '1/2', amount: 60, photos: PIC }).data.id;
  const row = g.readAll_('Vouchers').find((v) => v.Voucher_ID === id);
  assert.deepStrictEqual([row.Vendor_Name, row.Description], ['7/11', '1/2']);
});

ok('register with more than 26 columns (many vendors as expense heads) is built', () => {
  const o = newOutlet('Wide Test', 'WID');
  for (let i = 0; i < 30; i++) g.appendObj_('Vouchers', { Voucher_ID: 'VCH-WID-' + i, Client_ID: 'widewide-' + i, Outlet_ID: o.id, Date: today, Vendor_Name: 'Vendor ' + i, Amount_INR: 10, Payment_Mode: 'Imprest Cash' });
  const r = call('buildImprestSheet', { outletId: o.id, month: today.slice(0, 7) });
  assert(r.ok, JSON.stringify(r));
});

ok('daily job: emails go first, one bad outlet or lack of time does not stop the rest', () => {
  const o = g.readAll_('Outlets').find((x) => x.Outlet_Code === 'WID');
  const col = sheetOf('Outlets').rows[0].indexOf('Imprest_Amount');
  sheetOf('Outlets').rows[o._row - 1][col] = 'not json';
  const order = [];
  withStub(g, 'sendReportTo_', () => () => { order.push('mail'); }, () =>
    withStub(g, 'writeImprestSheet_', (real) => (...a) => { order.push(a[1].outletCode); return real(...a); }, () => {
      const u = g.readAll_('Users').find((x) => x.Username === 'admin');
      g.updateRow_('Users', u._row, { Last_Report_Sent: '' });
      g.sendScheduledReports();
    }));
  assert.strictEqual(order[0], 'mail', order.join());
  assert(order.includes('DSH') && order.includes('NOT') && !order.includes('WID'), order.join());
  assert(g.readAll_('Logs').some((l) => l.Level === 'ERROR' && /not refreshed: .*WID/.test(l.Message)));
  sheetOf('Outlets').rows[o._row - 1][col] = '';
  assert.throws(() => g.refreshImprestSheets(Date.now() - 1), /not enough time/);
});

ok('daily job trims old logs, keeps corrections and cancellations; forgets old PDF keys, never the counters', () => {
  const logs = sheetOf('Logs');
  const audit = g.readAll_('Logs').filter((l) => /^(EDIT|CANCEL)$/.test(l.Level)).length;
  assert(audit > 5);
  const fill = [];
  for (let i = 0; i < 21000; i++) fill.push(['2026-01-01 00:00:00', i % 5000 === 0 ? 'EDIT' : 'INFO', 'old', '', 'row ' + i, '']);
  logs.rows.splice(1, 0, ...fill);
  for (let i = 0; i < 500; i++) g.__state.props['pdf_x' + i] = 'F' + i;
  const seqs = Object.keys(g.__state.props).filter((k) => /^seq_/.test(k)).length;
  g.sendScheduledReports();
  const after = g.readAll_('Logs');
  assert(after.length > 14900 && after.length < 15100, String(after.length));
  assert.strictEqual(after.filter((l) => /^(EDIT|CANCEL)$/.test(l.Level)).length, audit + 5);
  assert(!after.some((l) => l.Message === 'row 1') && after.some((l) => l.Message === 'row 20999'), 'the oldest went');
  assert(!Object.keys(g.__state.props).some((k) => /^pdf_x/.test(k)));
  assert.strictEqual(Object.keys(g.__state.props).filter((k) => /^seq_/.test(k)).length, seqs);
  assert.strictEqual(g.trimLogs_(), 0, 'nothing to do the next day');
});

ok('settings: a wrong alert email is refused, two addresses are fine', () => {
  assert.strictEqual(call('saveSettings', { Notification_Email: 'owner@' }).code, 'VALIDATION');
  const r = call('saveSettings', { Notification_Email: 'a@example.com, b@example.com', Company_Name: 'NBC' });
  assert.strictEqual(r.data.Company_Name, 'NBC'); assert.strictEqual(r.data.Notification_Email, 'a@example.com, b@example.com');
});

// ───────────── PDF of photos: layout, parts, PDF_Log ─────────────

/** A JPEG header with this pixel size (no picture data), with an APP1 block that contains a fake SOF marker. */
function jpeg(w, h, extra) {
  const app = Buffer.concat([Buffer.from([0xff, 0xe1, 0x00, 0x0c]), Buffer.from([0xff, 0xc0, 0, 17, 8, 0, 9, 0, 9, 3])]);
  const sof = Buffer.from([0xff, 0xff, 0xc2, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app, sof, Buffer.from([0xff, 0xda, 0, 2]), Buffer.alloc(extra || 0), Buffer.from([0xff, 0xd9])]);
}
const pic = (w, h, extra) => ({ data: jpeg(w, h, extra).toString('base64'), mime: 'image/jpeg' });

/** A fresh server with 2 outlets, for the PDF checks. */
function pdfServer() {
  const s = createContext({ codePath: path.join(__dirname, '../backend/Code.gs'), seed });
  const pass1 = /password: (\S+)/.exec(s.setup())[1];
  const tok = (u, p) => s.post({ action: 'login', data: { username: u, password: p } }).data.token;
  const x = { s, admin: tok('admin', pass1), usnStaff: tok('ushanagar', '1234'), nplStaff: tok('newpalasia', '1234') };
  s.readAll_('Outlets').forEach((o) => { x[String(o.Outlet_Code).toLowerCase()] = String(o.Outlet_ID); });
  x.call = (action, data, token) => s.post({ action, token: token || x.admin, data });
  x.good = (action, data, token) => { const r = x.call(action, data, token); assert(r.ok, action + ' ' + JSON.stringify(r)); return r.data; };
  let n = 0;
  x.voucher = (outletId, date, more) => x.good('submitVoucher', Object.assign({ clientId: 'pdf-vch-' + (++n), outletId, date, vendor: 'Dairy', category: 'Milk',
    amount: 100, paymentMode: 'UPI', photos: { voucher: pic(1200, 1600), bill: pic(1200, 1600) } }, more)).id;
  x.bill = (outletId, date, more) => x.good('submitDueBill', Object.assign({ clientId: 'pdf-due-' + (++n), outletId, date, vendor: 'Gas', amount: 50 }, more)).id;
  x.files = () => s.__state.files.filter((f) => /Exports/.test(f.path));
  x.html = (r) => s.__state.files.find((f) => f.getUrl() === r.url).blob.html;
  x.day = (outletId, date, token) => x.good('pdfDays', { outletId, month: date.slice(0, 7) }, token).days.find((d) => d.date === date);
  x.edit = (id, changes) => x.good('editRecord', { kind: /^VCH/.test(id) ? 'voucher' : 'dueBill', id, reason: 'fix', changes });
  return x;
}
/** Entry ids in the order they are printed (an entry is named once). */
const printed = (html) => html.match(/(?:VCH|DUE)-[A-Z]+-\d{6}-\d{3}/g) || [];
/** The page blocks of a PDF: everything between two page breaks. */
const pages = (html) => html.split('page-break-before:always');

ok('photo size: JPEG and PNG header with signed bytes, padding and other blocks before it', () => {
  const signed = (b) => Array.from(b).map((v) => (v > 127 ? v - 256 : v));
  const size = (b) => { const r = g.imageSize_(signed(b)); return r && [r.w, r.h].join('x'); };
  assert.strictEqual(size(jpeg(1200, 1600)), '1200x1600');
  assert.strictEqual(size(jpeg(4000, 180)), '4000x180');
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 3, 0xe8, 0, 0, 0xff, 0xf0, 8, 6]);
  assert.strictEqual(size(png), '1000x65520');
  [Buffer.from([0xff, 0xd8, 0xff, 0xd9]), Buffer.from([]), Buffer.from('hello world, not a photo'), jpeg(0, 100), jpeg(900, 900).slice(0, 16),
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1])].forEach((b) => assert.strictEqual(size(b), null));
});

ok('photo layout: portraits side by side, landscapes stacked, always the right shape and inside the page', () => {
  const P = { w: 1200, h: 1600 }, L = { w: 1600, h: 1200 }, T = { w: 500, h: 1600 };
  assert.strictEqual(g.pdfArrange_([P, P], 590, 700).side, true);
  assert.strictEqual(g.pdfArrange_([T, T], 590, 700).side, true);
  assert.strictEqual(g.pdfArrange_([L, L], 590, 700).side, false);
  [[P], [L], [T], [null], [P, P], [L, L], [P, L], [T, L], [P, null], [{ w: 9000, h: 40 }, { w: 40, h: 9000 }]].forEach((dims) => {
    const a = g.pdfArrange_(dims, 590, 700), h = a.sizes.map((s) => s.h + g.PDF_CAPTION_H), w = a.sizes.map((s) => s.w);
    assert((a.side ? Math.max(...h) : h.reduce((x, y) => x + y, 0)) <= 700 && (a.side ? w[0] + w[1] : Math.max(...w)) <= 590, JSON.stringify([dims, a]));
    dims.forEach((d, i) => { if (d && a.sizes[i].w > 20 && a.sizes[i].h > 20) assert(Math.abs(a.sizes[i].w / a.sizes[i].h / (d.w / d.h) - 1) < 0.05); });
  });
});

ok('PDF: outlet name instead of the company name, voucher + bill on one page, no-photo entries in a table', () => {
  const x = pdfServer();
  x.good('saveSettings', { Company_Name: 'Ops Mechanic' });
  const a = x.voucher(x.usn, today, { bookletNo: '5446', refNo: 'R-9', description: '20 L milk <b>', vendor: 'Sanchi & Co' });
  const b = x.voucher(x.usn, today, { photos: { voucher: pic(1600, 1200) } });
  const c = x.bill(x.usn, today);
  const r = x.good('photosPdf', { outletId: x.usn, from: yesterday, to: today });
  const html = x.html(r), pg = pages(html);
  assert(!/ops ?mechanic|outlet cms/i.test(html + r.name), 'company name must not be there');
  assert.strictEqual(r.name, 'Usha Nagar (USN) ' + yesterday + ' to ' + today + '.pdf');
  assert.strictEqual(pg.length, 4, 'two entries with photos + one table + vendor summary');
  assert(/Vendor wise summary/.test(pg[3]) && !/ops ?mechanic/i.test(pg[3]));
  assert(pg[0].includes('<div class="title">Usha Nagar</div>') && pg[0].includes('3 entries · Total ₹250.00'));
  assert(pg[0].includes(a) && (pg[0].match(/<img /g) || []).length === 2 && />Voucher<\/div>/.test(pg[0]) && />Bill<\/div>/.test(pg[0]));
  assert(/Booklet no\. 5446/.test(pg[0]) && /Sanchi &amp; Co/.test(pg[0]) && /20 L milk &lt;b&gt;/.test(pg[0]) && /₹100\.00/.test(pg[0]));
  assert(pg[1].includes(b) && (pg[1].match(/<img /g) || []).length === 1 && pg[1].includes('<div class="outlet">Usha Nagar</div>'));
  assert(pg[2].includes(c) && /Unpaid bills without a photo/.test(pg[2]) && !/<img /.test(pg[2]));
  assert(/<img width="\d+" height="\d+"/.test(pg[0]) && !/max-height|flex|grid/.test(html));
  assert.deepStrictEqual([r.photos, r.entries, r.skipped, r.failed, r.part, r.offset, r.nextOffset, r.totalEntries, r.from, r.to, r.cached],
    [3, 3, 0, 0, 1, 0, null, 3, today, today, false]);
  assert(r.data && r.id && r.listSig);
});

ok('PDF of several outlets: each page headed by its own outlet; staff only get their own', () => {
  const x = pdfServer();
  const a = x.voucher(x.usn, today), b = x.voucher(x.npl, today);
  const r = x.good('photosPdf', { outletId: 'ALL', from: today, to: today });
  const pg = pages(x.html(r));
  assert(pg[0].includes('<div class="title">New Palasia, Usha Nagar</div>') && /^New Palasia, Usha Nagar /.test(r.name), r.name);
  const of = (id) => pg.find((p) => p.includes(id));
  assert(of(a).includes('<div class="outlet">Usha Nagar</div>') && of(b).includes('<div class="outlet">New Palasia</div>'));
  const mine = x.good('photosPdf', { outletId: 'ALL', from: today, to: today }, x.nplStaff);
  assert.deepStrictEqual(printed(x.html(mine)), [b]);
  assert(/^New Palasia \(NPL\)/.test(mine.name));
  ['Third', 'Fourth'].forEach((name, i) => {
    const o = x.good('saveOutlet', { name, code: 'XT' + i, area: 'Indore' }).outlets.find((q) => q.name === name);
    x.voucher(o.id, today);
  });
  assert(x.html(x.good('photosPdf', { outletId: 'ALL', from: today, to: today })).includes('<div class="title">All outlets</div>'));
});

ok('PDF: a photo stored as PDF is linked, a missing photo is said to be missing and tried again later', () => {
  const x = pdfServer();
  const a = x.voucher(x.usn, today, { photos: { voucher: pic(1200, 1600), bill: { data: Buffer.from('%PDF-1.4').toString('base64'), mime: 'application/pdf' } } });
  const b = x.voucher(x.usn, today);
  const url = x.s.readAll_('Vouchers').find((v) => v.Voucher_ID === b).Bill_Photo_URL;
  const lost = x.s.__state.files.findIndex((f) => f.getUrl() === url), file = x.s.__state.files.splice(lost, 1)[0];
  const q = { outletId: x.usn, from: today, to: today };
  const r = x.good('photosPdf', q), pg = pages(x.html(r));
  assert(pg[0].includes(a) && /this is a PDF file/.test(pg[0]) && /<a href="https:\/\/drive/.test(pg[0]) && pg[0].match(/<img /g).length === 1);
  assert(/could not be opened/.test(pg[1]) && pg[1].match(/<img /g).length === 1);
  assert.deepStrictEqual([r.photos, r.failed], [2, 1]);
  assert(x.good('photosPdf', q).cached, 'a double tap still gets the same one');
  x.s.__state.files.push(file);
  const log = x.s.readAll_('PDF_Log')[0];
  x.s.updateRow_('PDF_Log', log._row, { Created_At: yesterday + ' 10:00:00' });
  const again = x.good('photosPdf', q);
  assert(!again.cached && again.photos === 3 && again.failed === 0);
});

ok('PDF parts: every entry exactly once, a day is kept in one part, old apps are told what is left out', () => {
  const x = pdfServer();
  const d = (n) => x.s.fmtDate_(new Date(Date.now() - n * 86400000));
  [[4, 2], [3, 2], [2, 3], [1, 1]].forEach(([ago, k]) => { for (let i = 0; i < k; i++) x.voucher(x.usn, d(ago)); });
  x.bill(x.usn, d(4)); x.bill(x.usn, d(0));
  x.s.PDF_MAX_PHOTOS = 8;
  const all = x.good('accounts', { outletId: x.usn, from: d(4), to: today }).rows.map((r) => r.id);
  ['date', 'vendor', 'voucher'].forEach((group) => {
    const seen = [], got = [];
    let offset = 0, listSig;
    do {
      const r = x.good('photosPdf', { outletId: x.usn, from: d(4), to: today, group, offset, listSig });
      seen.push(...printed(x.html(r))); got.push(r);
      assert.strictEqual(r.entries, printed(x.html(r)).length);
      assert(r.photos <= 8 && r.totalEntries === all.length && r.offset === offset && r.part === got.length);
      assert(new RegExp(' part ' + r.part + '\\.pdf$').test(r.name), r.name);
      assert.strictEqual(r.skipped > 0, r.nextOffset !== null);
      offset = r.nextOffset; listSig = r.listSig;
    } while (offset !== null && got.length < 20);
    assert.deepStrictEqual(seen.slice().sort(), all.slice().sort(), group);
    if (group === 'date') {
      assert.deepStrictEqual(got.map((r) => [r.from, r.to]), [[d(4), d(3)], [d(4), today]]);
      assert.strictEqual(got[0].skipped, 8);
    }
    const again = x.good('photosPdf', { outletId: x.usn, from: d(4), to: today, group, offset: got[1].offset });
    assert(again.cached && again.id === got[1].id && again.nextOffset === got[1].nextOffset && again.part === 2);
  });
  const q = { outletId: x.usn, from: d(4), to: today };
  assert.strictEqual(x.call('photosPdf', Object.assign({ offset: 99 }, q)).code, 'VALIDATION');
  assert.strictEqual(x.call('photosPdf', Object.assign({ offset: -1 }, q)).code, 'VALIDATION');
  const first = x.good('photosPdf', q);
  x.voucher(x.usn, d(4));
  assert.strictEqual(x.call('photosPdf', Object.assign({ offset: first.nextOffset, listSig: first.listSig }, q)).code, 'VALIDATION', 'list changed between parts');
});

ok('PDF parts: also cut by size and by time, never without progress; only no-photo entries left are not hidden', () => {
  const x = pdfServer();
  for (let i = 0; i < 3; i++) x.voucher(x.usn, today, { photos: { voucher: pic(1200, 1600, 3000), bill: pic(1200, 1600, 3000) } });
  const q = { outletId: x.usn, from: today, to: today };
  const limit = x.s.PDF_MAX_BYTES;
  x.s.PDF_MAX_BYTES = 1000;   // smaller than one entry
  assert.deepStrictEqual([0, 1, 2].map((offset) => x.good('photosPdf', Object.assign({ offset }, q))).map((r) => [r.entries, r.nextOffset, r.photos]), [[1, 1, 2], [1, 2, 2], [1, null, 2]]);
  x.s.PDF_MAX_BYTES = limit;
  x.s.PDF_COLLECT_MS = -1;
  x.bill(x.usn, today);
  const r = x.good('photosPdf', q);
  assert.deepStrictEqual([r.entries, r.nextOffset, r.photos, r.skipped], [1, 1, 2, 4]);
  x.s.PDF_COLLECT_MS = 240000;
  x.s.PDF_MAX_ENTRIES = 1;
  const y = pdfServer();
  y.s.PDF_MAX_ENTRIES = 1;
  y.bill(y.usn, today); y.bill(y.usn, today);
  assert.strictEqual(y.good('photosPdf', { outletId: y.usn, from: today, to: today }).skipped, 1);
});

ok('PDF: unpaid bills in their own section, vendor then date wise with totals; vendor summary on the last page only', () => {
  const x = pdfServer(), shot = { photos: { bill: pic(1200, 1600) } };
  const b1 = x.bill(x.usn, today, Object.assign({ vendor: 'Beta', amount: 30 }, shot)), a1 = x.bill(x.usn, today, Object.assign({ vendor: 'Alpha', amount: 20 }, shot));
  const b2 = x.bill(x.usn, yesterday, Object.assign({ vendor: 'beta ', amount: 10 }, shot)), c = x.bill(x.usn, today, { vendor: 'Gamma', amount: 7 });
  const paid = x.bill(x.usn, today, Object.assign({ vendor: 'Beta', amount: 5 }, shot)), v = x.voucher(x.usn, today, { vendor: 'Zed' });
  x.good('markDuePaid', { billId: paid, paidOn: today, mode: 'UPI' });
  const q = { outletId: x.usn, from: yesterday, to: today };
  const html = x.html(x.good('photosPdf', q)), pg = pages(html);
  assert.deepStrictEqual(printed(html), [paid, v, a1, b2, b1, c]);
  assert.strictEqual(pg.length, 7);
  assert(/Unpaid bills, vendor wise — 4 bills · ₹67\.00/.test(pg[2]) && /Alpha · 1 unpaid bill · ₹20\.00/.test(pg[2]));
  assert(/2 unpaid bills · ₹40\.00/.test(pg[3]) && !/vendor wise — /.test(pg[3]) && !/unpaid bill/.test(pg[0] + pg[1]));
  assert(/Gamma · 1 unpaid bill/.test(pg[5]));
  assert(/>Beta<\/td><td align="right" nowrap>3<\/td><td align="right" nowrap>₹5\.00<\/td><td align="right" nowrap>₹40\.00<\/td><td align="right" nowrap>₹45\.00/i.test(pg[6]), pg[6]);
  assert(/>Total<\/th><th align="right" nowrap style="text-align:right">6<\/th><th align="right" nowrap style="text-align:right">₹105\.00<\/th><th align="right" nowrap style="text-align:right">₹67\.00<\/th><th align="right" nowrap style="text-align:right">₹172\.00/.test(pg[6]));
  x.s.PDF_MAX_PHOTOS = 4;
  const p1 = x.good('photosPdf', Object.assign({ group: 'vendor' }, q)), p2 = x.good('photosPdf', Object.assign({ group: 'vendor', offset: p1.nextOffset }, q));
  assert(!/Vendor wise summary/.test(x.html(p1)) && /Vendor wise summary/.test(x.html(p2)) && p2.nextOffset === null);
  assert.deepStrictEqual(printed(x.html(p1) + x.html(p2)), [paid, v, a1, b2, b1, c]);
  assert.strictEqual(x.day(x.usn, today).state, 'made');
  const off = x.good('cancelRecord', { kind: 'dueBill', id: c, reason: 'wrong' }) && x.html(x.good('photosPdf', Object.assign({ status: 'cancelled' }, q)));
  assert(!/npaid/.test(off) && /Vendor wise summary/.test(off));
});

ok('PDF in pieces: plan, every entry once, reads as one PDF; a new entry remakes only its piece', () => {
  const x = pdfServer(), d = (n) => x.s.fmtDate_(new Date(Date.now() - n * 86400000));
  x.s.PDF_PIECE_PHOTOS = 4;
  for (let n = 5; n > 0; n--) { x.voucher(x.usn, d(n)); x.voucher(x.usn, d(n), { photos: { voucher: pic(900, 1200) } }); }
  const plain = [x.bill(x.usn, d(5), { vendor: 'Gas' }), x.bill(x.usn, d(4), { vendor: 'Ice' })];
  const due = x.bill(x.usn, d(3), { vendor: 'Alpha', photos: { bill: pic(900, 1200) } });
  const q = { outletId: x.usn, from: d(5), to: today };
  const all = () => {
    const plan = x.good('photosPdf', Object.assign({ plan: true }, q));
    const got = plan.pieces.map((p, i) => x.good('photosPdf', Object.assign({ piece: i + 1, listSig: plan.listSig, have: [] }, q)));
    return { plan, got, html: got.map((r) => x.html(r)) };
  };
  const a = all(), text = a.html.join('');
  assert(a.plan.pieces.length >= 4 && !a.plan.data && / to .*\.pdf$/.test(a.plan.name) && !/part/.test(a.plan.name));
  assert.deepStrictEqual(printed(text).slice().sort(), x.good('accounts', q).rows.map((r) => r.id).sort());
  assert.deepStrictEqual(printed(text).slice(-3), [due].concat(plain));
  assert.strictEqual(text.match(/class="title"/g).length, 1);
  assert.strictEqual(text.match(/Vendor wise summary/g).length, 1);
  assert(!/Part \d|Continues/.test(text) && a.got.every((r) => r.data && r.pieceNext === null));
  assert(['1', '2', '3', '4', '5'].every((n) => x.day(x.usn, d(n)).state === 'made'));
  // The same again: nothing is made, and a phone that still has the files gets no bytes.
  const files = x.files().length;
  const have = a.got.map((r) => r.id);
  assert(x.good('photosPdf', Object.assign({ piece: 1, listSig: a.plan.listSig, have }, q)).data === undefined);
  // A new entry today: only the first piece (total), the piece it is in and the last one (summary) are made.
  x.voucher(x.usn, today);
  assert.strictEqual(x.call('photosPdf', Object.assign({ piece: 1, listSig: a.plan.listSig }, q)).code, 'VALIDATION');
  const b = all();
  assert(b.got.some((r) => r.cached && have.includes(r.id)));
  assert(x.files().length - files <= 3, 'made again: ' + (x.files().length - files));
  assert(['1', '2', '3', '4', '5', '0'].every((n) => x.day(x.usn, d(n)).state === 'made'), 'reused pieces count for the new list');
  const listed = x.good('pdfDays', { outletId: x.usn, month: d(1).slice(0, 7) }).pdfs.filter((p) => p.list === b.plan.listSig);
  assert(listed.length && listed.every((p) => p.piece && p.total === b.plan.totalEntries));
  assert.strictEqual(x.call('photosPdf', Object.assign({ piece: 99, listSig: b.plan.listSig }, q)).code, 'VALIDATION');
  // A piece that is too heavy goes on where it stopped.
  x.edit(due, { Amount_INR: 77 });
  x.s.PDF_MAX_BYTES = 10;
  const p = x.good('photosPdf', Object.assign({ plan: true }, q)), one = x.good('photosPdf', Object.assign({ piece: 1, listSig: p.listSig }, q));
  assert(one.pieceNext > 0 && x.good('photosPdf', Object.assign({ piece: 1, listSig: p.listSig, offset: one.pieceNext }, q)).entries > 0);
});

ok('PDF days: none → made → changed → made; partial with a filter; cancelled lists do not count', () => {
  const x = pdfServer();
  const a = x.voucher(x.usn, today), c = x.bill(x.usn, today);
  x.voucher(x.usn, yesterday); x.voucher(x.npl, today);
  const make = (more) => x.good('photosPdf', Object.assign({ outletId: x.usn, from: today, to: today }, more));
  const state = () => x.day(x.usn, today).state;
  assert.deepStrictEqual(x.day(x.usn, today), { date: today, entries: 2, photos: 2, missing: 1, amount: 150, state: 'none', pdfId: '' });
  const p = make({ type: 'vouchers' });
  assert.deepStrictEqual([state(), x.day(x.usn, today).pdfId], ['partial', p.id]);
  const full = make();
  assert.deepStrictEqual([state(), x.day(x.usn, today).pdfId], ['made', full.id]);
  assert.strictEqual(x.day(x.usn, yesterday).state, 'none');
  assert.strictEqual(x.day(x.npl, today).state, 'none', 'another outlet is not touched');
  x.edit(a, { Amount_INR: 120 });
  assert.deepStrictEqual([state(), x.day(x.usn, today).pdfId], ['changed', full.id]);
  x.edit(a, { Amount_INR: 100 });
  assert.strictEqual(state(), 'made', 'corrected back = the PDF is right again');
  x.good('attachPhoto', { recordType: 'dueBill', recordId: c, kind: 'bill', photos: { bill: pic(800, 600) } });
  assert.strictEqual(state(), 'changed', 'photo added');
  make(); assert.strictEqual(state(), 'made');
  const extra = x.voucher(x.usn, today);
  assert.strictEqual(state(), 'changed', 'entry added');
  make(); assert.strictEqual(state(), 'made');
  x.good('cancelRecord', { kind: 'voucher', id: extra, reason: 'twice' });
  assert.strictEqual(state(), 'made', 'the PDF made before that entry is exactly right again');
  x.good('cancelRecord', { kind: 'voucher', id: a, reason: 'wrong' });
  assert.strictEqual(state(), 'changed', 'entry cancelled');
  make(); assert.strictEqual(state(), 'made');
  // A list of cancelled entries never makes a day "made".
  const only = x.voucher(x.npl, yesterday);
  x.good('cancelRecord', { kind: 'voucher', id: only, reason: 'wrong' });
  const cl = x.good('photosPdf', { outletId: x.npl, from: yesterday, to: yesterday, status: 'cancelled' });
  assert(/CANCELLED/.test(cl.name));
  assert.strictEqual(x.day(x.npl, yesterday), undefined, 'a day with only cancelled entries is not listed');
  x.voucher(x.npl, yesterday);
  assert.strictEqual(x.day(x.npl, yesterday).state, 'none');
  // A PDF of all outlets counts for each of them.
  const both = x.good('photosPdf', { outletId: 'ALL', from: yesterday, to: today });
  assert.deepStrictEqual([x.day(x.npl, today).state, x.day(x.npl, today).pdfId, x.day(x.npl, yesterday).state], ['made', both.id, 'made']);
  assert.strictEqual(x.s.readAll_('PDF_Log').filter((l) => l.PDF_ID === both.id).length, 2);
  const month = x.good('pdfDays', { outletId: x.usn, month: today.slice(0, 7) });
  assert.deepStrictEqual([month.outletId, month.outletName, month.pdfs[0].id], [x.usn, 'Usha Nagar', both.id]);
  assert.deepStrictEqual(month.pdfs[month.pdfs.length - 1], { id: p.id, list: p.listSig, createdAt: month.pdfs[month.pdfs.length - 1].createdAt, by: 'Owner (admin)', from: today, to: today,
    filters: { type: 'vouchers', status: 'all', vendor: '', q: '', group: 'date' }, entries: 1, photos: 2, part: 1, name: p.name, canOpen: true });
});

ok('PDF days: a day cut over two parts is made only when all parts exist; parts of different lists do not mix', () => {
  const x = pdfServer();
  for (let i = 0; i < 5; i++) x.voucher(x.usn, today);
  x.s.PDF_MAX_PHOTOS = 4;
  const q = { outletId: x.usn, from: today, to: today };
  const at = (offset, more) => x.good('photosPdf', Object.assign({ offset }, q, more));
  assert.strictEqual(at(0).nextOffset, 2);
  assert.strictEqual(x.day(x.usn, today).state, 'partial');
  at(4);
  assert.strictEqual(x.day(x.usn, today).state, 'partial', 'the middle part is missing');
  at(2, { vendor: 'dairy' });
  assert.strictEqual(x.day(x.usn, today).state, 'partial', 'a part of another list does not fill the gap');
  const mid = at(2);
  assert.deepStrictEqual([x.day(x.usn, today).state, mid.part, x.day(x.usn, today).pdfId], ['made', 2, mid.id]);
  x.voucher(x.usn, today);
  assert.strictEqual(x.day(x.usn, today).state, 'changed');
});

ok('PDF days / openPdf: only for outlets the user can see, one outlet at a time', () => {
  const x = pdfServer();
  x.voucher(x.usn, today); x.voucher(x.npl, today);
  const both = x.good('photosPdf', { outletId: 'ALL', from: today, to: today });
  const own = x.good('photosPdf', { outletId: x.usn, from: today, to: today }, x.usnStaff);
  const m = today.slice(0, 7);
  assert.strictEqual(x.call('pdfDays', { outletId: x.npl, month: m }, x.usnStaff).code, 'FORBIDDEN');
  ['ALL', '', 'nope'].forEach((outletId) => assert.strictEqual(x.call('pdfDays', { outletId, month: m }).code, 'VALIDATION'));
  assert.strictEqual(x.call('pdfDays', { outletId: x.usn, month: '2026-13' }).code, 'VALIDATION');
  assert.deepStrictEqual(x.good('pdfDays', { outletId: x.usn, month: '2099-01' }).days, []);
  assert.strictEqual(x.call('openPdf', { id: both.id }, x.usnStaff).code, 'FORBIDDEN');
  assert.strictEqual(x.call('openPdf', { id: 'PDF-none' }).code, 'VALIDATION');
  assert.strictEqual(x.call('openPdf', {}).code, 'VALIDATION');
  const o = x.good('openPdf', { id: own.id }, x.usnStaff);
  assert.deepStrictEqual(Object.assign({}, o, { cached: false }), own, 'same shape and content as photosPdf');
  // Staff see that the day is made, but are given only a PDF they can open.
  x.s.readAll_('PDF_Log').filter((l) => l.PDF_ID === own.id).forEach((l) => x.s.updateRow_('PDF_Log', l._row, { Status_Skipped: 'FILE_DELETED' }));
  const day = x.day(x.usn, today, x.usnStaff);
  assert.deepStrictEqual([day.state, day.pdfId], ['made', '']);
  assert.strictEqual(x.good('pdfDays', { outletId: x.usn, month: m }, x.usnStaff).pdfs[0].canOpen, false);
});

ok('PDF deleted from Drive: said plainly, no longer counts, made again; a Drive hiccup is not a deletion', () => {
  const x = pdfServer();
  x.voucher(x.usn, today);
  const q = { outletId: x.usn, from: today, to: today };
  const a = x.good('photosPdf', q);
  const real = x.s.DriveApp.getFileById;
  x.s.DriveApp.getFileById = () => { throw new Error('Service error: Drive'); };
  assert.strictEqual(x.call('openPdf', { id: a.id }).code, 'SERVER');
  x.s.DriveApp.getFileById = real;
  assert.strictEqual(x.day(x.usn, today).state, 'made');
  x.files()[0].setTrashed(true);
  const gone = x.call('openPdf', { id: a.id });
  assert(gone.code === 'VALIDATION' && /deleted/.test(gone.error));
  assert.strictEqual(x.day(x.usn, today).state, 'none');
  assert.strictEqual(x.good('pdfDays', { outletId: x.usn, month: today.slice(0, 7) }).pdfs.length, 0);
  const b = x.good('photosPdf', q);
  assert(!b.cached && b.id !== a.id);
  x.s.__state.files.splice(x.s.__state.files.findIndex((f) => f.getUrl() === b.url), 1);
  assert(!x.good('photosPdf', q).cached);
});

ok('PDF reuse: same list = same PDF; old look, renamed outlet or edited entry = new PDF; old property keys cleaned up', () => {
  const x = pdfServer(), props = x.s.__state.props;
  const v = x.voucher(x.usn, today);
  props.pdf_abc = 'Fold'; props.pdfmeta_abc = '{}';
  const counters = Object.keys(props).filter((k) => !/^pdf/.test(k)).map((k) => k + '=' + props[k]);
  const book = x.s.__state.getSS();
  book.deleteSheet(book.getSheetByName('PDF_Log'));   // a live sheet from before this version
  const q = { outletId: x.usn, from: today, to: today };
  const a = x.good('photosPdf', q);
  assert(book.getSheetByName('PDF_Log'), 'log sheet made by itself');
  assert.deepStrictEqual(Object.keys(props).filter((k) => /^pdf(meta)?_/.test(k)).sort(), ['pdf_abc', 'pdfmeta_abc'], 'no new keys');
  assert.strictEqual(x.s.trimPdfKeys_(), 2);
  assert(!Object.keys(props).some((k) => /^pdf(meta)?_/.test(k)), 'old keys gone');
  counters.forEach((c) => assert(Object.keys(props).some((k) => k + '=' + props[k] === c), c));
  assert.strictEqual(x.good('photosPdf', q).id, a.id);
  assert.strictEqual(x.good('photosPdf', q, x.usnStaff).id, a.id);
  x.s.PDF_LAYOUT = 'other';
  const b = x.good('photosPdf', q);
  assert(!b.cached && b.id !== a.id, 'other look');
  x.edit(v, { Description: 'corrected' });
  assert(!x.good('photosPdf', q).cached, 'edited');
  x.good('saveOutlet', { id: x.usn, name: 'Usha Nagar 2', code: 'USN', area: 'Indore' });
  const c = x.good('photosPdf', q);
  assert(!c.cached && /^Usha Nagar 2 /.test(c.name), c.name);
});

ok('PDF asked for twice at once: made once, the second waits; never while holding the script lock', () => {
  const x = pdfServer();
  x.voucher(x.usn, today);
  const q = { outletId: x.usn, from: today, to: today };
  let held = 0, whileMaking, inner, slept = 0;
  x.s.LockService.getScriptLock = () => ({ waitLock() { held++; }, releaseLock() { held--; } });
  // While the first is reading photos, the same request arrives; it must wait. The first finishes "during" its sleep.
  const real = x.s.DriveApp.getFileById, cache = x.s.CacheService.getScriptCache();
  const making = () => Object.keys(x.s.__cache).filter((k) => /^pdfmaking_/.test(k));
  x.s.DriveApp.getFileById = (id) => { if (whileMaking === undefined) whileMaking = [held, making().length]; return real(id); };
  const first = x.good('photosPdf', q);
  assert.deepStrictEqual(whileMaking, [0, 1], 'photos are read without the lock, with the marker set');
  assert.strictEqual(making().length, 0);
  // Second request of a pair: the marker is there and the log row is not there yet.
  const sheet = x.s.__state.getSS().getSheetByName('PDF_Log'), row = sheet.rows.pop();
  const sig = row[x.s.SCHEMA.PDF_Log.indexOf('Sig')];
  cache.put('pdfmaking_' + sig, '1');
  x.s.Utilities.sleep = () => { if (++slept === 2) { sheet.rows.push(row); cache.remove('pdfmaking_' + sig); } };
  inner = x.good('photosPdf', q);
  assert(inner.cached && inner.id === first.id && slept === 2 && x.files().length === 1);
  // The first one never ends: a clear message, no second copy.
  sheet.rows.pop();
  cache.put('pdfmaking_' + sig, '1');
  x.s.PDF_WAIT_MS = -1;
  const busy = x.call('photosPdf', q);
  assert(busy.code === 'VALIDATION' && /already being made/.test(busy.error) && x.files().length === 1);
  assert.strictEqual(held, 0);
});

// ───────────── stock count ─────────────

const L = (id, at, o) => Object.assign({ id: 'line-000' + id, at, n: 'Milk', cat: 'Dairy', pu: 'ltr.', cu: 'Ml', p: null, c: 1000, i: { o: '1000' } }, o);
let kt;
const K = () => {
  if (!kt) {
    const u = call('saveUser', { name: 'Counter', username: 'counter', password: 'count-1234', role: 'STAFF', outletIds: [usn()], active: true });
    assert(u.ok, JSON.stringify(u));
    kt = g.post({ action: 'login', data: { username: 'counter', password: 'count-1234' } }).data.token;
  }
  return kt;
};
const shelfOf = (r, name) => r.data.shelves.find((s) => s.cupboard === name);

ok('stock: phones counting the same cupboard never lose or double a line; order and retries do not matter', () => {
  const o = usn(), base = { outletId: o, date: today, cupboard: 'Cupboard 1' };
  const send = (lines, tok, more) => call('saveStock', Object.assign({}, base, { lines }, more), tok);
  const t = Date.now() - 100000;
  assert(send([L(1, t), L(2, t, { n: 'Cups', pu: 'nos', cu: '', p: 0, c: null })], K()).ok, 'staff can count');
  assert(send([L(3, t + 1, { n: '=Beans', p: 2, c: null })]).ok);
  assert(send([L(1, t + 5, { c: 500 })]).ok);
  assert(send([L(1, t), L(2, t, { n: 'Cups', pu: 'nos', cu: '', p: 0, c: null })], K()).ok, 'an old upload arrives late');
  assert(send([{ id: 'line-0003', at: t + 9, x: 1 }], K(), { cupboard: ' cupboard  1 ' }).ok, 'same cupboard, typed differently');
  let r = call('stock', { outletId: o, date: today }, K());
  assert.strictEqual(r.data.shelves.length, 1);
  const live = shelfOf(r, 'Cupboard 1').lines.filter((l) => !l.x);
  assert.deepStrictEqual(live.map((l) => [l.n, l.p, l.c]), [['Milk', undefined, 500], ['Cups', 0, undefined]]);
  assert.deepStrictEqual(r.data.dates, [{ date: today, items: 2 }]);
});

ok('stock: a phone with a wrong clock cannot block later corrections', () => {
  const o = usn(), q = { outletId: o, date: today, cupboard: 'Clock' };
  call('saveStock', Object.assign({ lines: [L(1, Date.now() + 9e9, { c: 1 })] }, q));
  const at = shelfOf(call('stock', { outletId: o, date: today }), 'Clock').lines[0].at;
  assert(at <= Date.now());
});

ok('stock: bad input and other outlets are refused; equipment is a standing list', () => {
  const o = usn(), q = { outletId: o, date: today, cupboard: 'C2' };
  const bad = (lines, more) => { const r = call('saveStock', Object.assign({}, q, { lines }, more)); assert.strictEqual(r.code, 'VALIDATION', JSON.stringify(r)); };
  bad([L(1, 5, { c: -1 })]); bad([L(1, 5, { c: 'x' })]); bad([L(1, 5, { c: null })]); bad([L(1, 5, { cu: '' })]); bad([]);
  bad([L(1, 5)], { cupboard: ' ' }); bad([L(1, 5)], { date: '2999-01-01' });
  bad(Array.from({ length: 399 }, (_, i) => L(1000 + i, 5, { r: 'x'.repeat(150) })));
  assert.strictEqual(call('saveStock', Object.assign({}, q, { outletId: npl(), lines: [L(1, 5)] }), K()).code, 'FORBIDDEN');
  assert.strictEqual(call('stock', { outletId: npl(), date: today }, K()).code, 'FORBIDDEN');
  // The biggest category (264 items) plus more must fit in one cupboard.
  const many = Array.from({ length: 300 }, (_, i) => ({ id: 'abcdefgh' + (1000 + i), at: Date.now(), n: 'Stainless steel serving item ' + i, cat: 'Assets', pu: 'nos', cu: '', p: 120, c: null, i: { x: '2', b: '50', l: '20' }  }));
  assert(call('saveStock', Object.assign({}, q, { cupboard: 'Big', lines: many })).ok, 'a big cupboard fits');
  assert(call('saveStock', Object.assign({}, q, { cupboard: 'Big', lines: many.map((l) => ({ id: l.id, at: l.at + 1, x: 1 })) })).ok);
  const eq = { outletId: o, kind: 'EQUIP', cupboard: 'C2' };
  assert.strictEqual(call('saveStock', Object.assign({ lines: [{ id: 'equip-01', at: 5, n: 'Grinder', q: 1, k: 'Odd' }] }, eq)).code, 'VALIDATION');
  assert(call('saveStock', Object.assign({ lines: [{ id: 'equip-01', at: 5, n: 'Grinder', q: 1, k: 'Damaged', r: 'blade' }] }, eq), K()).ok);
  for (const d of [today, yesterday]) {
    const r = call('stock', { outletId: o, date: d }).data;
    assert.strictEqual(r.equipment[0].lines[0].k, 'Damaged');
    assert.strictEqual(r.shelves.length, d === today ? 3 : 0);
  }
});

ok('stock: the last count is offered as a starting list', () => {
  const o = npl();
  call('saveStock', { outletId: o, date: yesterday, cupboard: 'Bar', lines: [L(1, 5, { i: { b: '50' } }), { id: 'line-0009', at: 6, x: 1 }] });
  const r = call('stock', { outletId: o, date: today }).data;
  assert.deepStrictEqual(r.last, { date: yesterday, shelves: [{ cupboard: 'Bar', items: [{ n: 'Milk', b: '50', s: '' }] }] });
  assert.deepStrictEqual(r.shelves, []); assert.deepStrictEqual(r.cupboards, ['Bar']);
});

ok('stock: a row broken by hand is reported, never overwritten', () => {
  const o = npl(), sh = sheetOf('Stock_Counts'), row = sh.rows.find((r) => String(r[5]) === 'Bar'), good = row[9];
  row[9] = '[{"id":';
  assert.strictEqual(call('saveStock', { outletId: o, date: yesterday, cupboard: 'Bar', lines: [L(2, 7)] }).code, 'SERVER');
  assert.strictEqual(row[9], '[{"id":');
  row[9] = good;
});

ok('stock items: admin replaces the list; a shorter list leaves nothing behind; sent only when changed', () => {
  const list = (n) => Array.from({ length: n }, (_, i) => ['Item ' + i, 'Food', 'kg', 'Gm', i ? '' : '00123']);
  assert.strictEqual(call('saveStockItems', { items: list(3) }, K()).code, 'FORBIDDEN');
  assert.strictEqual(call('saveStockItems', { items: list(1500) }).data.items.length, 1500);
  const r = call('saveStockItems', { items: list(3) }).data;
  assert.strictEqual(r.items.length, 3); assert.strictEqual(r.items[0][4], '00123');
  assert.deepStrictEqual(call('stockItems', { sig: r.sig }, K()).data, { same: true, sig: r.sig });
  assert.strictEqual(call('saveStockItems', { items: list(2).concat([['item 0', '', 'kg']]) }).code, 'VALIDATION');
  assert.strictEqual(r.bottles.length, 4);
  const b = call('saveStockBottles', { bottles: [{ label: 'Monin', ml: 700, tare: '480', density: '1.3' }] }).data;
  assert.strictEqual(b.bottles[0].tare, 480); assert.notStrictEqual(b.sig, r.sig);
  assert.strictEqual(call('saveStockBottles', { bottles: [] }).code, 'VALIDATION');
});

ok('stock: an outlet with only a stock count cannot be deleted', () => {
  const n = call('saveOutlet', { name: 'Stock only', code: 'STK', area: 'Indore', openingImprest: 0 });
  const id = n.data.outlets.find((x) => x.code === 'STK').id;
  assert(call('saveStock', { outletId: id, date: today, cupboard: 'A', lines: [L(1, 5)] }).ok);
  assert.strictEqual(call('deleteOutlet', { id }).code, 'VALIDATION');
});

console.log('\n' + pass + ' backend checks passed');
