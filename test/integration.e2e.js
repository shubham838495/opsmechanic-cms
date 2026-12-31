/*
 * The new screens against the real backend/Code.gs on the mock (ui.e2e.js uses stubbed answers).
 * `node test/integration.e2e.js` (E2E_PORT to move it).
 */
'use strict';
const { chromium } = require('playwright');
const path = require('path');
const assert = require('assert');
const { start } = require('./server');
const P = Number(process.env.E2E_PORT || 8776), APP = 'http://localhost:' + P, shots = path.join(__dirname, 'shots');
const ymd = (d) => new Date(Date.now() + 330 * 60000 + d * 86400000).toISOString().slice(0, 10);
const T = ymd(0), M = T.slice(0, 7);
const JPG = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AL+AAAD/2Q==';

(async () => {
  require('fs').mkdirSync(shots, { recursive: true });
  const { srv, g, adminPass } = await start(P, [{ code: 'S140', name: 'Scheme 140', area: 'Indore', username: 'scheme140', password: '1234' }]);
  const call = (action, data, token) => {
    const r = JSON.parse(g.doPost({ postData: { contents: JSON.stringify({ action, token, data }) } }).content);
    assert(r.ok, action + ': ' + r.error);
    return r.data;
  };
  const token = call('login', { username: 'admin', password: adminPass }).token;
  const oid = g.readAll_('Outlets')[0].Outlet_ID;
  let n = 0;
  const voucher = (date, more) => call('submitVoucher', Object.assign({ clientId: 'aaaaaaaa-1111-2222-3333-' + String(++n).padStart(12, '0'), outletId: oid, date, vendor: 'Milk Dairy', category: 'Milk', amount: 100 + n, paymentMode: 'Imprest Cash',
    description: 'Milk', photos: { voucher: { mime: 'image/jpeg', data: JPG }, bill: { mime: 'image/jpeg', data: JPG } } }, more), token);
  // Days of this month up to today (on the 1st: only today).
  const days = [0, -1, -2].map(ymd).filter((d) => d.slice(0, 7) === M).sort();
  days.forEach((d) => { voucher(d); voucher(d); });

  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36', serviceWorkers: 'block' })).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(APP + '/');
  await page.evaluate((u) => OM.db.put('kv', u, 'apiUrl'), APP + '/exec');
  await page.reload();
  await page.fill('#u', 'admin'); await page.fill('#p', adminPass);
  await page.click('button[type=submit]');
  await page.waitForSelector('text=Updated just now');
  const home = await page.locator('.dash').innerText();
  const spent = [2, 1].reduce((t, k) => t + 100 + n - (k - 1), 0);
  assert(home.includes('₹' + spent), 'spent today ' + spent + ' in: ' + home);
  await page.screenshot({ path: shots + '/int-home.png', fullPage: true });
  console.log('  ✓ home shows the real numbers');

  await page.goto(APP + '/#/pdfs');
  await page.waitForSelector('text=0 of ' + days.length + ' day');
  await page.click('[data-day="' + T + '"]');
  await page.click('.cal-sheet [data-make]');
  await page.waitForSelector('text=PDF ready');
  await page.evaluate(() => history.back()).catch(() => {});
  await page.goto(APP + '/#/home'); await page.goto(APP + '/#/pdfs');
  await page.waitForSelector('text=1 of ' + days.length + ' day');
  console.log('  ✓ one day made, calendar says so');

  voucher(T);   // another phone adds an entry
  let st = call('pdfDays', { outletId: oid, month: M }, token);
  assert.strictEqual(st.days.find((d) => d.date === T).state, 'changed');
  console.log('  ✓ a new entry makes the day "changed"');

  // A long list: one photo pair per part.
  g.PDF_MAX_PHOTOS = 4; g.PDF_PIECE_PHOTOS = 4;
  const all = { outletId: oid, from: days[0], to: T, vendor: '', type: 'all', status: 'all', q: '', group: 'date' };
  await page.evaluate((r) => OM.ui.pdfProgress.make('Month', [{ label: 'x', req: r }], {}), all);
  await page.waitForSelector('text=/All \\d+ parts are ready/');
  // The mock's PDFs are not real ones: check the joiner with real PDFs of its own.
  const joined = await page.evaluate(async () => {
    const make = async (n) => { const d = await PDFLib.PDFDocument.create(); for (let i = 0; i < n; i++) d.addPage(); return new File([await d.save()], 'x part ' + n + '.pdf'); };
    const all = await OM.ui.pdfProgress.join([await make(2), await make(3)]);
    return (await PDFLib.PDFDocument.load(all)).getPageCount();
  });
  assert.strictEqual(joined, 5);
  await page.screenshot({ path: shots + '/int-parts.png' });
  st = call('pdfDays', { outletId: oid, month: M }, token);
  assert(st.days.every((d) => d.state === 'made'), JSON.stringify(st.days));
  const parts = st.pdfs.filter((p) => p.list === st.pdfs[0].list);
  assert(parts.length > 1 && parts.every((p) => /T\d\d:\d\d.*\+05:30$/.test(p.createdAt)), JSON.stringify(parts));
  const got = call('openPdf', { id: parts[0].id }, token);
  assert(got.data);
  const light = call('photosPdf', Object.assign({ noData: true }, all), token);
  assert(!light.data && call('photosPdf', Object.assign({ noData: true }, all), token).cached);
  console.log('  ✓ long list made in ' + parts.length + ' parts, all days done, old part opens');

  await page.reload();
  await page.goto(APP + '/#/pdfs');
  await page.waitForSelector('.cal-list .item');
  await page.screenshot({ path: shots + '/int-pdfs.png', fullPage: true });
  // With a real PDF in every piece: one file, listed once, and opened from the phone afterwards.
  await page.evaluate(async () => {
    const d = await PDFLib_(); const bytes = await d.save(); let s = ''; bytes.forEach((b) => { s += String.fromCharCode(b); });
    const call = OM.api.call; window.asked = [];
    OM.api.call = (a, q, o) => call.call(OM.api, a, q, o).then((r) => { if (a === 'photosPdf' || a === 'openPdf') { window.asked.push([a, !!r.data]); if (r.data) r.data = btoa(s); } return r; });
    async function PDFLib_() { await new Promise((ok) => { const e = document.createElement('script'); e.src = 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js'; e.onload = ok; document.head.append(e); }); const p = await PDFLib.PDFDocument.create(); p.addPage(); return p; }
    await OM.db.clear('cache');
  });
  const wholeRow = page.locator('[data-whole="' + parts[0].list + '"]');
  await wholeRow.click();
  await page.waitForSelector('.pdfv-tools');
  assert.strictEqual(await page.evaluate(() => window.asked.every((x) => x[0] === 'openPdf')), true);
  const opened = await page.evaluate(() => window.asked.length);
  await page.click('.pdfv [data-x]'); await page.waitForTimeout(500);
  await wholeRow.click(); await page.waitForSelector('.pdfv-tools');
  assert.strictEqual(await page.evaluate(() => window.asked.length), opened, 'second time from the phone');
  await page.click('.pdfv [data-x]');
  await page.evaluate((r) => { window.asked.length = 0; OM.ui.pdfProgress.make('Month', [{ label: 'x', req: r }], {}); }, all);
  await page.waitForSelector('.pdfv-tools');
  assert.deepStrictEqual(await page.evaluate(() => window.asked), [['photosPdf', false]], 'unchanged list: only the plan is asked');
  await page.click('.pdfv [data-x]');
  console.log('  ✓ pieces joined into one PDF, listed once, reopened without a download');
  // Another phone uses the next booklet numbers: this phone must suggest the one after them.
  voucher(T, { bookletNo: '0457' });
  const suggests = (no) => page.waitForFunction((x) => { const e = document.getElementById('bookletNo'); return e && e.value === x; }, no, { timeout: 8000 });
  await page.goto(APP + '/#/new/bill'); await suggests('0458');
  voucher(T, { bookletNo: '0458' });
  await page.goto(APP + '/#/home'); await page.waitForSelector('text=Bill / voucher');
  await page.evaluate((id) => OM.db.put('kv', { [id]: { lastBooklet: '0457', vendors: {}, at: Date.now() - 60000 } }, 'fast'), oid);
  await page.goto(APP + '/#/new/bill'); await suggests('0459');
  await page.fill('#bookletNo', '0777'); await page.waitForTimeout(1500);
  assert.strictEqual(await page.inputValue('#bookletNo'), '0777', 'a typed number is never replaced');
  console.log('  ✓ booklet number follows what other phones used');
  assert.deepStrictEqual(errors, []);
  console.log('  ✓ no page errors');
  await browser.close(); srv.close();
})().catch((e) => { console.error(e); process.exit(1); });
