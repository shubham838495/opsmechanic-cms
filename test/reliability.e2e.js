/*
 * Browser test: storage, uploads, Fix, login, updates, crash card, error reports.
 * `node test/reliability.e2e.js` (needs Playwright; ports E2E_PORT … E2E_PORT+2)
 */
'use strict';
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const { execFileSync } = require('child_process');
const { start } = require('./server');
const P = Number(process.env.E2E_PORT || 8820), API = P + 1, BACK = P + 2;
const WEB = path.join(__dirname, '../web');
const PNG = path.join(WEB, 'icons/icon-192.png');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const OLD_COMMIT = 'cba970b';    // last version before the app files of a version were kept together

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'om-rel-'));
/** A copy of web/ stamped as another version; the stamp is in three files, so a mix of versions shows. */
function build(name, change) {
  const dir = path.join(tmp, name);
  fs.cpSync(WEB, dir, { recursive: true });
  const edit = (f, fn) => fs.writeFileSync(path.join(dir, f), fn(fs.readFileSync(path.join(dir, f), 'utf8')));
  edit('sw.js', (s) => s.replace(/var VERSION = '[^']+'/, `var VERSION = 'om-cms-${name}'`));
  edit('index.html', (s) => s.replace('<head>', `<head><meta name="build" content="${name}">`));
  edit('js/core.js', (s) => s + `\nself.CORE_BUILD='${name}';`);
  edit('js/app.js', (s) => s + `\nself.APP_BUILD='${name}';`);
  if (change) change(dir, edit);
  return dir;
}

(async () => {
  const seed = [{ code: 'S140', name: 'Scheme 140', area: 'Indore, MP', username: 'scheme140', password: '1234' }];
  const back = await start(BACK, seed);
  const rows = (t) => back.g.readAll_(t);

  // API in front of the real backend code, with faults on request.
  const reports = [], calls = [];
  let fault = () => null, knowsClientError = true;
  const api = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', async () => {
      const body = b ? JSON.parse(b) : {};
      const head = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };
      calls.push({ action: body.action, clientId: body.data && body.data.clientId, username: body.data && body.data.username });
      if (body.action === 'clientError') {
        if (!knowsClientError) { res.writeHead(200, head); return res.end('{"ok":false,"code":"BAD_REQUEST","error":"Unknown action: clientError"}'); }
        reports.push(...body.data.items);
      }
      const f = fault(body);
      if (f === 'reset') return req.socket.destroy();
      if (f && f.delay) await wait(f.delay);
      if (f && f.json) { res.writeHead(200, head); return res.end(JSON.stringify(f.json)); }
      const r = await fetch('http://localhost:' + BACK + '/exec', { method: 'POST', body: b });
      res.writeHead(200, head); res.end(await r.text());
    });
  }).listen(API);

  // Web server whose folder can be swapped = a new deploy.
  let root = build('v900'), staleSw = null;     // staleSw: the plain sw.js address still answers with this older deploy
  const web = http.createServer((req, res) => {
    let p = decodeURIComponent(req.url.split('?')[0]);
    if (p.endsWith('/')) p += 'index.html';
    const f = path.join(staleSw && req.url === '/sw.js' ? staleSw : root, p);
    if (!fs.existsSync(f)) { res.writeHead(404); return res.end('nf'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'max-age=600' });   // like GitHub Pages
    fs.createReadStream(f).pipe(res);
  }).listen(P);

  const URL0 = 'http://localhost:' + P + '/';
  const shots = path.join(__dirname, 'shots');
  fs.mkdirSync(shots, { recursive: true });
  const browser = await chromium.launch();
  const errors = [];
  const newPhone = async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(URL0);
    await page.waitForSelector('#loginForm');
    await page.evaluate((q) => OM.db.put('kv', 'http://localhost:' + q + '/exec', 'apiUrl'), API);
    return { ctx, page };
  };
  const login = async (page, user) => {
    await page.fill('#u', user || 'scheme140'); await page.fill('#p', '1234');
    await page.click('#loginForm button[type=submit]');
    await page.waitForSelector('text=Bill / voucher');
  };
  const outbox = (page) => page.evaluate(() => OM.db.all('outbox').then((a) => a.map((i) => ({ id: i.clientId, status: i.status, attempts: i.attempts, err: i.lastError, photos: Object.keys(i.photos) }))));
  const until = async (fn, what, ms) => {
    for (const end = Date.now() + (ms || 15000); Date.now() < end; await wait(150)) if (await fn()) return;
    throw new Error('Timed out: ' + what);
  };
  /** Puts an entry in the outbox without the form. */
  const queue = (page, type, payload, noPhoto) => page.evaluate(async ([type, payload, noPhoto]) => {
    const boot = await OM.db.get('kv', 'boot');
    const c = document.createElement('canvas'); c.width = 60; c.height = 90;
    c.getContext('2d').fillStyle = '#c33'; c.getContext('2d').fillRect(0, 0, 60, 90);
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg'));
    const p = Object.assign({ clientId: OM.uuid(), outletId: boot.outlets[0].id, date: OM.ui.today(), createdAt: new Date().toISOString(), vendor: 'Milk', amount: '10', paymentMode: 'Imprest Cash' }, payload);
    await OM.sync.enqueue(type, p, noPhoto ? {} : { [type === 'dailyCash' ? 'slip' : 'voucher']: { blob, mime: 'image/jpeg' } });
    await OM.ui.refreshCounts();
    return p.clientId;
  }, [type, payload, noPhoto]);

  // ── login ──
  const { ctx, page } = await newPhone();
  await page.fill('#p', '1234');
  await page.click('#showPass');
  assert.strictEqual(await page.getAttribute('#p', 'type'), 'text');
  await page.fill('#u', ' Scheme 140 ');
  await page.screenshot({ path: shots + '/r1-login.png' });
  await page.click('#showPass');
  assert.strictEqual(await page.getAttribute('#p', 'type'), 'password');
  await page.click('#loginForm button[type=submit]');
  await page.waitForSelector('text=Bill / voucher');
  assert.strictEqual(calls.filter((c) => c.action === 'login')[0].username, 'scheme140');
  console.log('  ✓ "Scheme 140" logs in as scheme140; show password works');

  // ── storage ──
  const db = await page.evaluate(async () => {
    const out = {};
    // Close the live connection from underneath: the version change makes core.js close its own.
    const orig = IDBFactory.prototype.open;
    let conn; IDBFactory.prototype.open = function () { const r = orig.apply(this, arguments); r.addEventListener('success', () => { conn = r.result; }); return r; };
    await new Promise((r) => { const q = indexedDB.open('opsmechanic-cms', 1); q.onsuccess = () => { q.result.close(); r(); }; });
    const real = IDBDatabase.prototype.transaction;
    let dead = null;      // first connection used now is closed for good
    IDBDatabase.prototype.transaction = function () { if (!dead) { dead = this; this.close(); } return real.apply(this, arguments); };
    out.read = !!(await OM.db.get('kv', 'boot'));
    IDBDatabase.prototype.transaction = real;
    conn.close();
    await OM.db.put('kv', 7, 'zz'); out.write = await OM.db.get('kv', 'zz');
    // A failed open must not be remembered.
    conn.close();
    IDBFactory.prototype.open = function () { throw new Error('storage busy'); };
    out.failed = await OM.db.get('kv', 'zz').then(() => 'ok', () => 'rejected');
    IDBFactory.prototype.open = orig;
    out.after = await OM.db.get('kv', 'zz');
    out.fnError = await OM.db.update('kv', 'zz', () => { throw new Error('boom'); }).then(() => 'ok', (e) => e.message);
    out.kept = await OM.db.get('kv', 'zz');
    await OM.db.del('kv', 'zz');
    return out;
  });
  assert.deepStrictEqual(db, { read: true, write: 7, failed: 'rejected', after: 7, fnError: 'boom', kept: 7 });
  console.log('  ✓ storage closed underneath, or failing to open once: next call works; errors reject');

  // ── one bad entry does not block the rest ──
  await page.evaluate(() => navigator.serviceWorker.ready);
  let bad = '';
  fault = (b) => (b.data && b.data.clientId === bad ? { json: { ok: false, code: 'SERVER', error: 'Server error: Drive is busy' } } : null);
  bad = await page.evaluate(() => OM.uuid());
  await queue(page, 'voucher', { clientId: bad, vendor: 'Bad one', createdAt: '2020-01-01T00:00:00Z' });
  for (const v of ['A', 'B', 'C']) await queue(page, 'voucher', { vendor: 'Good ' + v });
  await page.evaluate(() => OM.ui.kickSync(true));
  await until(() => rows('Vouchers').length === 3, 'three good entries saved');
  await until(async () => (await outbox(page)).filter((i) => i.status === 'done').length === 3, 'three done');
  assert.strictEqual((await outbox(page)).filter((i) => i.id === bad)[0].status, 'pending');
  // the same with a connection that breaks for that entry only
  fault = (b) => (b.data && b.data.clientId === bad ? 'reset' : null);
  await queue(page, 'voucher', { vendor: 'Good D' });
  await page.evaluate(() => OM.ui.kickSync(true));
  await until(() => rows('Vouchers').length === 4, 'fourth good entry saved');
  fault = () => null;
  await page.evaluate(() => OM.ui.kickSync(true));
  await until(() => rows('Vouchers').length === 5, 'bad entry saved once the server recovers');
  await until(async () => (await outbox(page)).every((i) => i.status === 'done'), 'all done');
  console.log('  ✓ server fault / broken connection on one entry: the others upload, it follows later');

  // ── "Upload now" and new entries during a running upload are not lost ──
  let slow = true;
  fault = (b) => (slow && /^submit/.test(b.action) ? { delay: 900 } : null);
  await queue(page, 'voucher', { vendor: 'Slow 1' });
  const late = await page.evaluate(async () => {
    const first = OM.sync.run(false);
    await new Promise((r) => setTimeout(r, 300));
    // a refused entry waiting on the phone: only a forced run sends it
    const all = await OM.db.all('outbox');
    const it = Object.assign({}, all[0], { clientId: OM.uuid(), status: 'error', serverId: '', attempts: 1, lastError: 'x', payload: Object.assign({}, all[0].payload, { vendor: 'Forced' }) });
    it.payload.clientId = it.clientId;
    const c = document.createElement('canvas'); c.width = c.height = 20;
    it.photos = { voucher: { blob: await new Promise((r) => c.toBlob(r, 'image/jpeg')), mime: 'image/jpeg' } };
    await OM.db.put('outbox', it);
    await Promise.all([first, OM.sync.run(true)]);
    return (await OM.db.get('outbox', it.clientId)).status;
  });
  assert.strictEqual(late, 'done');
  slow = false;
  assert.strictEqual(new Set(rows('Vouchers').map((r) => r.Client_ID)).size, rows('Vouchers').length);
  console.log('  ✓ "Upload now" during a running upload still counts; no duplicates');

  // ── missing photo, leftover "uploading", frozen lock holder ──
  const lost = await queue(page, 'voucher', { vendor: 'Lost photo' });
  const stuck = await queue(page, 'voucher', { vendor: 'Stuck' });
  await page.evaluate(async ([lost, stuck]) => {
    await OM.db.update('outbox', lost, (c) => { c.photos.voucher.blob = new Blob([]); return c; });
    await OM.db.update('outbox', stuck, (c) => { c.status = 'uploading'; return c; });
    await OM.ui.kickSync(false);
  }, [lost, stuck]);
  await until(async () => { const o = await outbox(page); return o.filter((i) => i.id === lost)[0].status === 'error' && o.filter((i) => i.id === stuck)[0].status === 'done'; }, 'lost → error, stuck → done');
  assert(/photo/i.test((await outbox(page)).filter((i) => i.id === lost)[0].err));
  const took = await page.evaluate(async () => {
    navigator.locks.request('om-sync', () => new Promise(() => {})).catch(() => {});      // holder that never lets go and never beats
    await new Promise((r) => setTimeout(r, 200));
    await OM.db.put('kv', 0, 'syncBeat');
    OM.sync.cfg.lockCheckMs = 300; OM.sync.cfg.lockDeadMs = 900;
    const r = await Promise.race([OM.sync.run(false).then(() => 'ran'), new Promise((r) => setTimeout(() => r('hung'), 8000))]);
    OM.sync.cfg.lockCheckMs = 15000; OM.sync.cfg.lockDeadMs = 210000;
    return r;
  });
  assert.strictEqual(took, 'ran');
  console.log('  ✓ missing photo → clear error; leftover "uploading" → sent; a frozen tab cannot block uploads');

  // ── Fix ──
  await queue(page, 'voucher', { vendor: 'Paper', bookletNo: '0457' });
  await page.evaluate(() => OM.ui.kickSync(true));
  await until(() => rows('Vouchers').some((r) => r.Booklet_No === '0457'), 'booklet 0457 saved');
  const dup = await queue(page, 'voucher', { vendor: 'Gas', amount: '900', bookletNo: '0457' });
  await queue(page, 'dailyCash', { cashAdded: '500', deposit: '0', cashExpenses: '0', platforms: { Card: '200' }, amount: undefined, vendor: undefined }, true);
  await page.evaluate(() => OM.ui.kickSync(true));
  await until(() => rows('Daily_Cash').length === 1, 'daily cash saved');
  const dc = await queue(page, 'dailyCash', { cashAdded: '700', deposit: '100', cashExpenses: '0', platforms: { Card: '300' }, amount: undefined, vendor: undefined });
  await page.evaluate(() => OM.ui.kickSync(true));
  await until(async () => (await outbox(page)).filter((i) => i.status === 'error').length === 3, 'three refused');
  await page.evaluate(() => { location.hash = '#/uploads'; });
  await page.waitForSelector('[data-fix="' + dup + '"]');
  await page.waitForTimeout(3500);
  await page.screenshot({ path: shots + '/r2-uploads.png' });
  await page.click('[data-photo="' + dup + '"]');
  await page.waitForFunction(() => { const i = document.querySelector('.up-photo'); return i && i.naturalWidth === 60; });
  await page.screenshot({ path: shots + '/r3-photo.png' });
  await page.click('.sheet [data-x]');
  await page.click('[data-fix="' + dup + '"]');
  await page.waitForSelector('#fx_bookletNo');
  assert.strictEqual(await page.inputValue('#fx_bookletNo'), '0457');
  await page.screenshot({ path: shots + '/r4-fix-booklet.png' });
  assert(!/Look in History first/.test(await page.textContent('.sheet')));
  await page.fill('#fx_bookletNo', '0458'); await page.fill('#fx_amount', '950');
  await page.click('.sheet button[type=submit]');
  await until(() => rows('Vouchers').some((r) => r.Booklet_No === '0458'), 'fixed voucher saved');
  const fixed = rows('Vouchers').filter((r) => r.Booklet_No === '0458')[0];
  assert.strictEqual(fixed.Client_ID, dup); assert.strictEqual(Number(fixed.Amount_INR), 950); assert(fixed.Voucher_Photo_URL);

  await page.waitForSelector('[data-fix="' + dc + '"]');
  await page.click('[data-fix="' + dc + '"]');
  await page.waitForSelector('#fx_date');
  await page.screenshot({ path: shots + '/r5-fix-daily.png' });
  const yday = await page.evaluate(() => new Date(Date.now() + 330 * 60000 - 86400000).toISOString().slice(0, 10));
  await page.fill('#fx_date', yday);
  await page.click('.sheet button[type=submit]');
  await until(() => rows('Daily_Cash').length === 2, 'daily cash saved on the other day');
  const day = rows('Daily_Cash').filter((r) => r.Client_ID === dc)[0];
  assert.strictEqual(day.Date, yday); assert.strictEqual(day.Platform_Sales, '{"Card":300}'); assert(day.Deposit_Slip_URL);

  await page.waitForSelector('[data-fix="' + lost + '"]');
  await page.click('[data-fix="' + lost + '"]');
  await page.fill('#fx_bookletNo', '');
  await page.click('.sheet button[type=submit]');
  await page.waitForSelector('#fxErr:has-text("again")');
  await page.setInputFiles('.fix-ph input[type=file]', PNG);
  await page.click('.cropper [data-act=use]');
  await page.waitForSelector('.fix-ph small:has-text("ready")');
  await page.screenshot({ path: shots + '/r6-fix-photo.png' });
  await page.click('.sheet button[type=submit]');
  await until(() => rows('Vouchers').some((r) => r.Client_ID === lost && r.Voucher_Photo_URL), 'entry with new photo saved');
  await until(async () => (await outbox(page)).every((i) => i.status === 'done'), 'nothing left');
  console.log('  ✓ Fix: duplicate booklet, daily cash on a taken day, lost photo → saved under the same entry');

  // The same voucher typed twice: do not lead staff to save it again without a number.
  const twin = await queue(page, 'voucher', { vendor: 'Gas', amount: '950', bookletNo: '0458' });
  await page.evaluate(() => OM.ui.kickSync(true));
  await page.waitForSelector('[data-fix="' + twin + '"]');
  await page.click('[data-fix="' + twin + '"]');
  await page.waitForSelector('.sheet:has-text("Look in History first")');
  await page.click('.sheet [data-x]');
  page.once('dialog', (d) => d.accept());
  await page.click('[data-del="' + twin + '"]');
  await until(async () => (await outbox(page)).every((i) => i.status === 'done'), 'copy deleted');
  console.log('  ✓ same voucher sent twice: Fix says to check History, Delete removes the copy after a confirm');

  // ── session ends while a form is open ──
  await page.evaluate(() => { location.hash = '#/new/bill'; });
  await page.waitForSelector('#amount');
  await page.fill('#amount', '321');
  await page.evaluate(async () => { await OM.db.put('kv', 'bad.token', 'token'); });
  await queue(page, 'voucher', { vendor: 'Waiting' });
  await page.evaluate(() => OM.ui.kickSync(false));
  await page.waitForSelector('#net:has-text("session ended")');
  assert.strictEqual(await page.inputValue('#amount'), '321');
  await page.screenshot({ path: shots + '/r7-session.png' });
  await page.evaluate(() => { location.hash = '#/home'; });
  await page.waitForSelector('#loginForm');
  await page.fill('#p', 'typed');
  const loginsBefore = calls.length;
  await page.evaluate(() => OM.ui.kickSync(false));        // the minute timer used to clear the login form
  await page.waitForTimeout(500);
  assert.strictEqual(await page.inputValue('#p'), 'typed');
  assert.strictEqual(calls.length, loginsBefore);
  await login(page);
  await until(() => rows('Vouchers').some((r) => r.Vendor_Name === 'Waiting'), 'uploaded after login');
  console.log('  ✓ session end keeps the open form; login form is left alone; entry uploads after login');

  // ── crash card + reports ──
  assert.deepStrictEqual(reports, []);                          // nothing above may have counted as a fault
  knowsClientError = false;
  const expected = errors.length;
  await page.evaluate(() => { OM.views = OM.views || {}; OM.views.boom = () => { throw new Error('view broke at https://x.test/a.js?token=SECRET'); }; OM.views.later = () => { Promise.reject(new Error('late fault')); }; location.hash = '#/boom'; });
  await page.waitForSelector('text=Something went wrong');
  await page.screenshot({ path: shots + '/r8-crash.png' });
  await page.click('#crashHome');
  await page.waitForSelector('text=Bill / voucher');
  await page.evaluate(() => { location.hash = '#/later'; });
  await page.waitForSelector('text=Something went wrong');
  errors.splice(expected);                                      // made on purpose
  await page.evaluate(() => { location.hash = '#/boom'; });
  await until(() => page.evaluate(() => OM.db.get('kv', 'clientErrors').then((l) => l && l.some((x) => x.n === 2))), 'repeat counted, not added');
  // A server that does not know the action: asked once, reports stay.
  await page.evaluate(async () => { await OM.ui.kickSync(false); await OM.ui.kickSync(false); await new Promise((r) => setTimeout(r, 500)); await OM.ui.kickSync(false); });
  await page.waitForTimeout(500);
  assert.strictEqual(calls.filter((c) => c.action === 'clientError').length, 1);
  assert.strictEqual((await page.evaluate(() => OM.db.get('kv', 'clientErrors'))).length, 2);
  knowsClientError = true;
  await page.click('#crashReload');
  await page.waitForLoadState('load');
  await until(() => reports.length === 2, 'reports sent after reload');
  await until(() => page.evaluate(() => OM.db.get('kv', 'clientErrors').then((l) => (l || []).length === 0)), 'reports cleared');
  assert(reports.every((r) => Object.keys(r).sort().join() === 'at,kind,mem,message,route,stack,ua,version'));
  assert(!/SECRET/.test(JSON.stringify(reports)));
  const logged = rows('Logs').filter((r) => r.Level === 'CLIENT');
  assert.strictEqual(logged.length, 2); assert(logged.some((r) => /view broke/.test(r.Message)));      // real backend action
  assert(reports.some((r) => /×2/.test(r.message)));
  assert.strictEqual(await page.evaluate(async () => { for (let i = 0; i < 25; i++) await OM.ui.report('t', new Error('n' + i)); const n = (await OM.db.get('kv', 'clientErrors')).length; await OM.db.put('kv', [], 'clientErrors'); return n; }), 20);
  console.log('  ✓ crash card instead of a blank screen; faults queued, sent once, cleared');

  // ── browser killed during the camera ──
  reports.length = 0;
  const outletId = await page.evaluate(() => OM.ui.state.outletId);
  await page.evaluate(() => { location.hash = '#/new/bill'; });
  await page.waitForSelector('#entry #amount');
  await page.fill('#amount', '777'); await page.fill('#description', 'half done');
  await page.setInputFiles('[data-file-gal="bill"]', PNG);
  await page.click('.cropper [data-act=use]');
  await page.waitForSelector('#ph-bill img');
  await page.waitForTimeout(800);
  await page.evaluate((o) => OM.db.put('kv', { at: new Date().toISOString(), how: 'native', type: 'bill', outletId: o, hash: '#/new/bill' }, 'cameraOpen'), outletId);
  await page.goto('about:blank');
  await page.goto(URL0 + '#/home');
  await page.waitForSelector('#entry #amount');
  assert.strictEqual(await page.evaluate(() => location.hash), '#/new/bill');
  await page.waitForFunction(() => document.querySelector('#amount').value === '777' && document.querySelector('#description').value === 'half done');
  await page.waitForSelector('#ph-bill img');
  await page.screenshot({ path: shots + '/r9-camera-back.png' });
  await until(() => reports.some((r) => r.kind === 'killed-in-camera'), 'killed-in-camera reported');
  assert.strictEqual(await page.evaluate(() => OM.db.get('kv', 'cameraOpen').then((x) => x === undefined)), true);
  for (const c of [{ at: new Date().toISOString(), hash: '#/admin/users' }, { at: Date.now() - 40 * 60000, hash: '#/new/bill' }]) {
    await page.evaluate((c) => OM.db.put('kv', c, 'cameraOpen'), c);
    await page.goto('about:blank'); await page.goto(URL0 + '#/home');
    await page.waitForSelector('text=Bill / voucher');
    assert.strictEqual(await page.evaluate(() => location.hash), '#/home');
  }
  console.log('  ✓ killed during the camera: back on the entry form with its draft and photo, and reported; bad or old notes ignored');

  // ── updates ──
  const stamp = () => page.evaluate(() => [document.querySelector('meta[name=build]').content, self.CORE_BUILD, self.APP_BUILD].join());
  const cacheNames = () => page.evaluate(() => caches.keys().then((k) => k.join()));
  let loads = 0;
  page.on('load', () => loads++);
  assert.strictEqual(await stamp(), 'v900,v900,v900');
  await page.evaluate(() => { location.hash = '#/new/bill'; });
  await page.waitForSelector('#amount'); await page.fill('#amount', '55');
  root = build('v901');
  await page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => r.update()));
  await until(() => page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => !!r.waiting)), 'new version waiting');
  await page.waitForTimeout(7000);
  assert.strictEqual(loads, 0); assert.strictEqual(await page.inputValue('#amount'), '55'); assert.strictEqual(await stamp(), 'v900,v900,v900');
  await page.evaluate(() => { location.hash = '#/home'; });
  await until(() => loads === 1, 'reload after leaving the form');
  await page.waitForSelector('text=Bill / voucher');
  await page.waitForTimeout(8000);
  assert.strictEqual(loads, 1); assert.strictEqual(await stamp(), 'v901,v901,v901'); assert.strictEqual(await cacheNames(), 'om-cms-v901');
  console.log('  ✓ update: waits while a form is open, then one reload into a whole new version');

  // Release while the network still hands out the old sw.js under its plain address; the user is in Accounts with a typed date.
  await page.evaluate(() => { location.hash = '#/accounts'; }); await page.waitForSelector('#aFrom'); await page.fill('#aFrom', '2026-01-01');
  staleSw = root; root = build('v904');
  await page.evaluate(() => { const b = Date.now; Date.now = () => b() + 6 * 60000; document.dispatchEvent(new Event('visibilitychange')); });
  await page.waitForSelector('#pdfBg >> text=New version ready', { timeout: 20000 });
  assert.strictEqual(await stamp(), 'v901,v901,v901');
  await page.click('[data-upd]');
  await until(() => stamp().then((s) => s === 'v904,v904,v904').catch(() => false), 'updated by tapping');
  await page.reload(); await page.waitForTimeout(1500);
  assert.strictEqual(await stamp(), 'v904,v904,v904', 'the old sw.js does not bring the old version back');
  await page.evaluate(() => { location.hash = '#/more'; }); await page.click('#updCheck'); await page.waitForSelector('text=This is the newest version');
  staleSw = null;
  await page.evaluate(() => { location.hash = '#/home'; }); await page.waitForSelector('text=Bill / voucher');
  console.log('  ✓ update found past a stale copy, offered while busy, applied on tap');

  root = build('v902', (dir) => fs.unlinkSync(path.join(dir, 'js/pdfs.js')));       // half-finished deploy
  await page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => r.update()).catch(() => {}));
  await page.waitForTimeout(1500);
  assert.strictEqual(await cacheNames(), 'om-cms-v904');
  await ctx.setOffline(true);
  await page.reload(); await page.waitForSelector('text=Bill / voucher');
  assert.strictEqual(await stamp(), 'v904,v904,v904');
  await page.waitForSelector('#net:has-text("Offline")');
  await ctx.setOffline(false);
  console.log('  ✓ a deploy with a missing file is ignored; the old version keeps working offline');

  root = build('v904');
  await page.evaluate(() => caches.delete('om-cms-v904'));                         // phone cleared the cache
  await page.reload(); await page.waitForSelector('text=Bill / voucher');
  await until(() => page.evaluate(() => caches.open('om-cms-v904').then((c) => c.keys()).then((k) => k.length >= 14)), 'cache filled again');
  console.log('  ✓ cleared app cache fills itself again');

  // First visit, and phones still on the version before this one.
  const first = await newPhone();
  let firstLoads = 0; first.page.on('load', () => firstLoads++);
  await first.page.evaluate(() => navigator.serviceWorker.ready);
  await first.page.waitForTimeout(6500);
  assert.strictEqual(firstLoads, 0);
  await first.ctx.close();
  console.log('  ✓ first install does not reload');

  let old = null;
  try {
    old = path.join(tmp, 'old');
    execFileSync('git', ['--version']);
    for (const f of execFileSync('git', ['ls-tree', '-r', '--name-only', OLD_COMMIT, 'web/'], { cwd: path.join(__dirname, '..') }).toString().trim().split('\n')) {
      const to = path.join(old, f.slice(4));
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, execFileSync('git', ['show', OLD_COMMIT + ':' + f], { cwd: path.join(__dirname, '..') }));
    }
  } catch (e) { old = null; console.log('  – old version not in this git clone: upgrade from it not tested'); }
  if (old) {
    root = old;
    const ph = await newPhone();
    await login(ph.page);
    await ph.page.evaluate(() => navigator.serviceWorker.ready);
    await ph.page.reload(); await ph.page.waitForSelector('text=Bill / voucher');
    await queue(ph.page, 'voucher', { vendor: 'From old app', createdAt: '2020-01-01T00:00:00Z' }).catch(() => {});
    root = build('v905');
    await ph.page.reload(); await ph.page.waitForSelector('text=Bill / voucher');
    await until(() => ph.page.evaluate(() => caches.keys().then((k) => k.join() === 'om-cms-v905')).catch(() => false), 'old cache replaced');
    await ph.page.reload(); await ph.page.waitForSelector('text=Bill / voucher');
    assert.strictEqual(await ph.page.evaluate(() => [document.querySelector('meta[name=build]').content, self.CORE_BUILD, self.APP_BUILD].join()), 'v905,v905,v905');
    await until(() => rows('Vouchers').some((r) => r.Vendor_Name === 'From old app'), 'entry saved by the old app uploads');
    await ph.ctx.close();
    console.log('  ✓ phone on the previous live version moves over whole, with its waiting entry');
  }

  assert.deepStrictEqual(errors, []);
  console.log('  ✓ no page errors');
  await browser.close(); web.close(); api.close(); back.srv.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
