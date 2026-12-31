/*
 * Browser test of the Home dashboard, the PDF record and multi-part PDFs. `node test/ui.e2e.js` (E2E_PORT to move it).
 * The dashboard / pdfDays / openPdf / photosPdf answers are stubbed here; everything else is the mock server.
 */
'use strict';
const { chromium } = require('playwright');
const path = require('path');
const assert = require('assert');
const { start } = require('./server');
const P = Number(process.env.E2E_PORT || 8775);
const APP = 'http://localhost:' + P;
const shots = path.join(__dirname, 'shots');

const ymd = (d) => new Date(Date.now() + 330 * 60000 + d * 86400000).toISOString().slice(0, 10);
const T = ymd(0), M = T.slice(0, 7);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const UNKNOWN = (a) => ({ ok: false, code: 'BAD_REQUEST', error: 'Unknown action: ' + a });
const PDF64 = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 300]>>endobj\ntrailer<</Root 1 0 R>>').toString('base64');

function dash(oid, over) {
  return Object.assign({ outletId: oid, date: T, today: { vouchers: 12, vouchersAmt: 1234567, dueBills: 1, dueAmt: 500, dailyCash: false }, yesterday: { dailyCash: false },
    month: { label: M, vouchers: 210, vouchersAmt: 1234567, dueBills: 4, dueAmt: 90000 }, due: { count: 14, amount: 1234567, oldest: ymd(-20) },
    imprest: { amount: 1000000, balance: 1234567, toReimburse: 0 }, banking: null, missingPhotos: 7,
    week: [6, 5, 4, 3, 2, 1, 0].map((k) => ({ date: ymd(-k), amount: [1234567, 300000, 0, 820000, 640000, 410000, 90000][k] })),
    pdf: { pendingDays: 4, lastMade: ymd(-3) } }, over);
}
/** A month with every state; days: 1–4 made, 5 changed, 6 partial, 7 made, 9 none, 11 none (10 has no entries). */
function pdfDays(oid, month) {
  const s = { 1: 'made', 2: 'made', 3: 'made', 4: 'made', 5: 'changed', 6: 'partial', 7: 'made', 9: 'none', 11: 'none' };
  const day = (n) => month + '-' + String(n).padStart(2, '0');
  return { outletId: oid, outletName: 'X', month,
    days: Object.keys(s).map((n) => ({ date: day(n), entries: 8, photos: 11, missing: n === '9' ? 3 : 0, amount: 1234567.5, state: s[n], pdfId: s[n] === 'none' ? '' : n < 5 ? 'big1' : 'p' + n })),
    pdfs: [{ id: 'big1', createdAt: T + 'T08:30:00.000Z', by: 'Usha Nagar Manager', from: day(1), to: day(4), filters: '', entries: 60, photos: 120, part: 1, name: 'a.pdf' },
      { id: 'big2', createdAt: T + 'T08:31:00.000Z', by: 'Usha Nagar Manager', from: day(1), to: day(4), filters: '', entries: 20, photos: 31, part: 2, name: 'b.pdf' },
      { id: 'p7', createdAt: T + 'T09:00:00.000Z', by: '<img src=x onerror=window.xss=1>', from: day(7), to: day(7), filters: { type: 'vouchers', vendor: 'Milk <b>Dairy' }, entries: 8, photos: 11, part: 1, name: 'c.pdf' }] };
}

(async () => {
  require('fs').mkdirSync(shots, { recursive: true });
  const seed = [{ code: 'USN', name: 'Usha Nagar', area: 'Indore', username: 'ushanagar', password: '1234' },
    { code: 'NPL', name: 'New Palasia', area: 'Indore', username: 'newpalasia', password: '1234' }];
  const { srv, g, adminPass } = await start(P, seed);
  const outlets = g.readAll_('Outlets');
  const USN = outlets.find((o) => o.Outlet_Code === 'USN' || o.Outlet_Name === 'Usha Nagar').Outlet_ID;
  const NPL = outlets.find((o) => o.Outlet_Name === 'New Palasia').Outlet_ID;
  const browser = await chromium.launch();
  const errors = [];

  /** Opens a logged-in page. `stub` maps action → fn(data) → server answer; calls are recorded in `calls`. */
  async function open(stub, opt) {
    opt = opt || {};
    const ctx = await browser.newContext(Object.assign({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, serviceWorkers: 'block' }, opt));
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    const calls = [];
    await ctx.route('**/exec', async (route) => {
      const b = JSON.parse(route.request().postData());
      calls.push(b);
      if (!stub[b.action]) return route.continue();
      const r = await stub[b.action](b.data);
      if (r === 'abort') return route.abort();
      return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(r) });
    });
    await page.goto(APP + '/');
    await page.evaluate((u) => OM.db.put('kv', u, 'apiUrl'), APP + '/exec');
    await page.reload();
    await page.fill('#u', opt.user || 'admin'); await page.fill('#p', opt.user ? '1234' : adminPass);
    await page.click('button[type=submit]');
    await page.waitForSelector('text=Bill / voucher');
    return { ctx, page, calls, n: (a) => calls.filter((c) => c.action === a) };
  }
  const noOverflow = async (page, what) => {
    const bad = await page.evaluate(() => {
      const out = [];
      if (document.documentElement.scrollWidth > innerWidth) out.push('page scrolls sideways');
      document.querySelectorAll('.dash b, .dash span, .dash small, .dash-note, .cal-d, .cal-key span, .dash-todo b, .strip-t, .dash-jump').forEach((e) => {
        if (e.offsetParent && e.scrollWidth > e.clientWidth + 1) out.push('clipped: ' + e.textContent);
      });
      return out;
    });
    assert.deepStrictEqual(bad, [], what);
  };
  const goHome = (p) => p.evaluate(() => { location.hash = '#/home'; });

  // ───── Home ─────
  const good = { dashboard: (d) => ({ ok: true, data: dash(d.outletId) }), pdfDays: (d) => ({ ok: true, data: pdfDays(d.outletId, d.month) }) };
  for (const [w, h] of [[390, 844], [360, 640], [1280, 800]]) {
    const { ctx, page } = await open(good, { viewport: { width: w, height: h } });
    await page.waitForSelector('text=Updated just now');
    await noOverflow(page, 'home ' + w);
    if (w === 390) {
      const y = await page.evaluate(() => { const r = document.querySelector('.big.primary').getBoundingClientRect(); return [r.bottom, document.getElementById('tabs').getBoundingClientRect().top]; });
      assert(y[0] <= y[1], 'main button is visible without scrolling: ' + y);
    }
    await page.screenshot({ path: `${shots}/ui-home-${w}.png` });
    await page.screenshot({ path: `${shots}/ui-home-${w}-full.png`, fullPage: true });
    await page.click('#dashWeek');
    assert.strictEqual(await page.locator('#dashDays div').count(), 8);
    await page.screenshot({ path: `${shots}/ui-home-${w}-week.png` });
    await page.goto(APP + '/#/pdfs');
    await page.waitForSelector('text=5 of 9 days done');
    await noOverflow(page, 'pdfs ' + w);
    await page.screenshot({ path: `${shots}/ui-pdfs-${w}.png` });
    await page.screenshot({ path: `${shots}/ui-pdfs-${w}-full.png`, fullPage: true });
    await page.click(`[data-day="${M}-09"]`);
    await page.waitForSelector('text=Make PDF for this day');
    await page.screenshot({ path: `${shots}/ui-pdfs-${w}-sheet.png` });
    await page.click('.cal-sheet [data-x]');
    assert.strictEqual(await page.evaluate(() => window.xss), undefined, 'names from the server are escaped');
    await ctx.close();
  }
  console.log('  ✓ home and PDF record fit 390, 360 and 1280 px with large amounts');

  {
    const { ctx, page, n } = await open(good);
    await page.waitForSelector('text=Updated just now');
    const txt = await page.innerText('#app');
    ['Spent today', '₹12,34,567', '14 bills', 'Daily cash missing for yesterday', '7 entries have no photo', 'PDF not made for 4 days'].forEach((t) => assert(txt.includes(t), t));
    const before = n('dashboard').length;
    await page.click('a[data-tab=more]'); await page.waitForSelector('text=Log out');
    await goHome(page); await page.waitForSelector('text=Spent today');
    await wait(300);
    assert.strictEqual(n('dashboard').length, before, 'fresh copy: no second call');
    await page.click('.dash-cell[data-htab=due]');
    await page.waitForSelector('.seg button.on:has-text("Due bills")');
    await goHome(page);
    await page.click('[data-yday]');
    await page.waitForSelector('#date');
    assert.strictEqual(await page.inputValue('#date'), ymd(-1));
    await goHome(page); await page.waitForSelector('#dash');
    await page.click('a.big[href="#/new/dailyCash"]');
    await page.waitForSelector('#date');
    assert.strictEqual(await page.inputValue('#date'), T, 'the plain button still opens on today');
    await ctx.close();
  }
  console.log('  ✓ dashboard figures, to-do links, no refetch while fresh');

  {
    let gate = Promise.resolve();
    const { ctx, page } = await open({ dashboard: async (d) => { await gate; return { ok: true, data: dash(d.outletId) }; } });
    await page.waitForSelector('text=Updated just now');
    // Saved copy is drawn while the server is still working, and the refresh moves nothing.
    let release; gate = new Promise((r) => (release = r));
    await page.evaluate(() => OM.ui.markDirty());
    await page.click('a[data-tab=more]'); await page.waitForSelector('text=Log out');
    await goHome(page);
    await page.waitForSelector('text=refreshing…');
    assert((await page.innerText('#dash')).includes('₹12,34,567'));
    await page.evaluate(() => window.scrollTo(0, 150));
    const pos = () => page.evaluate(() => [scrollY, document.querySelector('.big.primary').getBoundingClientRect().top]);
    const a = await pos(); release();
    await page.waitForSelector('text=Updated just now');
    assert.deepStrictEqual(await pos(), a, 'no layout or scroll jump');
    // Offline: saved copy + the entry waiting on this phone.
    await ctx.setOffline(true);
    await page.evaluate(async ([oid, date]) => {
      OM.ui.markDirty();
      await OM.sync.enqueue('voucher', { clientId: 'c1', createdAt: new Date().toISOString(), outletId: oid, date, vendor: 'V', amount: 1000 }, {});
      await OM.sync.enqueue('dailyCash', { clientId: 'c2', createdAt: new Date().toISOString(), outletId: oid, date }, {});
      await OM.ui.refreshCounts(); OM.ui.render();
    }, [await page.evaluate(() => OM.ui.outlet().id), T]);
    await page.waitForSelector('text=₹1,000 waiting to upload');
    const t = await page.innerText('#app');
    assert(t.includes('₹12,35,567') && t.includes('13 vouchers') && t.includes('Saved copy from') && !t.includes('not entered today'), t);
    await page.screenshot({ path: shots + '/ui-home-offline.png' });
    await ctx.close();
  }
  console.log('  ✓ instant from the saved copy, no jump, offline adds the entries waiting here');

  {
    const { ctx, page, n } = await open({ dashboard: () => UNKNOWN('dashboard'), pdfDays: () => UNKNOWN('pdfDays') });
    await page.waitForSelector('text=Totals from this phone only');
    assert(await page.isVisible('text=Imprest received'));
    assert(await page.isHidden('#toast'), 'no error pop-up');
    await page.screenshot({ path: shots + '/ui-home-oldserver.png' });
    await page.evaluate(() => OM.ui.render()); await wait(300);
    assert.strictEqual(n('dashboard').length, 1, 'does not keep asking an old server');
    await page.goto(APP + '/#/pdfs');
    await page.waitForSelector('text=The PDF record is not switched on yet');
    await page.screenshot({ path: shots + '/ui-pdfs-oldserver.png' });
    await ctx.close();
    const off = await open({ dashboard: () => 'abort' });
    await off.page.waitForSelector('text=Totals from this phone only');
    await off.ctx.close();
  }
  console.log('  ✓ old server / no internet and no saved copy: home still works');

  {
    // Answers come back in the wrong order: the first outlet's late answer must not land on the second.
    const amounts = { [USN]: 111, [NPL]: 222 }, delay = { [USN]: 900, [NPL]: 50 };
    const st = { dashboard: async (d) => { await wait(delay[d.outletId]); return { ok: true, data: dash(d.outletId, { today: { vouchers: 1, vouchersAmt: amounts[d.outletId], dailyCash: true } }) }; },
      pdfDays: async (d) => { await wait(delay[d.outletId]); const r = pdfDays(d.outletId, d.month); if (d.outletId === USN) r.days = []; return { ok: true, data: r }; } };
    const { ctx, page } = await open(st);
    await page.selectOption('#outletPick', NPL); await page.waitForSelector('text=₹222');
    await page.evaluate(() => OM.ui.markDirty());
    await page.selectOption('#outletPick', USN);
    await page.waitForFunction((id) => OM.ui.outlet().id === id, USN);
    await page.selectOption('#outletPick', NPL);
    await wait(1500);
    assert((await page.innerText('.dash-now')).includes('₹222'));
    assert(!(await page.innerText('#dash')).includes('₹111'));
    await page.goto(APP + '/#/pdfs'); await page.waitForSelector('text=5 of 9 days done');
    await page.selectOption('#outletPick', USN); await page.selectOption('#outletPick', NPL);
    await wait(1500);
    assert(await page.isVisible('text=5 of 9 days done'));
    // The late answer was still kept for its own outlet.
    assert.strictEqual(await page.evaluate((k) => OM.db.get('cache', k).then((c) => c.today.vouchersAmt), 'dash_' + USN), 111);
    await ctx.close();
  }
  console.log('  ✓ switching outlets quickly shows only the chosen outlet');

  {
    // Café that spends from sales cash: banking due instead of imprest; the biggest amounts still fit a small phone.
    const big = 123456789;
    const { ctx, page } = await open({ dashboard: (d) => ({ ok: true, data: dash(d.outletId, { today: { vouchers: 1, vouchersAmt: big, dailyCash: true }, yesterday: { dailyCash: true }, missingPhotos: 0, pdf: { pendingDays: 0, lastMade: '' },
      month: { vouchers: 999, vouchersAmt: big }, due: { count: 0, amount: 0, oldest: '' }, imprest: null, banking: { due: -12345678 } }) }) }, { viewport: { width: 360, height: 640 } });
    await page.waitForSelector('text=Updated just now');
    await page.evaluate(() => { OM.ui.state.boot.outlets.forEach((o) => { o.expenseFrom = 'SALES_CASH'; }); OM.ui.render(); });
    await page.waitForSelector('text=Banking sheet');
    const t = await page.innerText('#app');
    assert(t.includes('Cash to bank') && t.includes('−₹1,23,45,678') && t.includes('nothing due') && !t.includes('Imprest received') && !/needs attention/i.test(t), t);
    await noOverflow(page, 'sales cash 360');
    await page.screenshot({ path: shots + '/ui-home-salescash.png', fullPage: true });
    await ctx.close();
  }
  console.log('  ✓ sales-cash café, crore amounts at 360 px');

  // ───── PDFs ─────
  const photos = (over) => ({ ok: true, data: Object.assign({ url: 'https://drive.google.com/x', name: 'p.pdf', photos: 60, skipped: 0, entries: 40, cached: false, data: PDF64, part: 1, nextOffset: null, totalEntries: 40 }, over) });
  {
    const asked = [];
    let failOnce = true, changed = false;
    const st = Object.assign({}, good, { photosPdf: async (d) => {
      asked.push(d); await wait(250);
      if (d.offset && changed) return { ok: false, code: 'VALIDATION', error: 'The list changed. Make the PDF again from the first part.' };
      if (d.offset === 40 && failOnce) { failOnce = false; return { ok: false, code: 'VALIDATION', error: 'Drive is busy' }; }
      if (d.offset && d.listSig !== 'L1') return { ok: false, code: 'VALIDATION', error: 'no listSig' };
      return photos(!d.offset ? { nextOffset: 40, totalEntries: 95, listSig: 'L1', skipped: 55, failed: 2 } : d.offset === 40 ? { part: 2, offset: 40, from: ymd(-1), to: T, nextOffset: 80, listSig: 'L1', name: 'p2.pdf' } : { part: 3, entries: 15, name: 'p3.pdf' });
    } });
    const { ctx, page } = await open(st);
    // A real voucher so Accounts has a list.
    await page.evaluate(([oid, date]) => OM.api.call('submitVoucher', { clientId: OM.uuid(), createdAt: new Date().toISOString(), outletId: oid, date, vendor: 'Milk', amount: 50, paymentMode: 'Cash', photos: { voucher: { data: '/9j/2Q==', mime: 'image/jpeg' } } }), [USN, T]);
    await page.goto(APP + '/#/accounts');
    await page.waitForSelector('#accPics');
    assert(await page.isVisible('a[href="#/pdfs"]'));
    await page.evaluate(() => { window.made = 0; window.freed = 0; const c = URL.createObjectURL, r = URL.revokeObjectURL;
      URL.createObjectURL = (x) => { window.made++; return c.call(URL, x); }; URL.revokeObjectURL = (x) => { window.freed++; return r.call(URL, x); };
      const b = document.getElementById('accPics'); b.click(); b.click(); });   // double tap
    assert.strictEqual(await page.locator('.pdfv').count(), 1);
    await page.waitForSelector('text=Making part 2');
    assert(await page.isVisible('.pdfv-part >> text=Open PDF'), 'part 1 can be opened while part 2 is made');
    await page.waitForSelector('text=Drive is busy');
    await page.screenshot({ path: shots + '/ui-pdf-part-error.png' });
    await page.click('[data-again]');
    await page.waitForSelector('text=All 3 parts are ready');
    await page.screenshot({ path: shots + '/ui-pdf-parts.png' });
    assert.deepStrictEqual(asked.map((d) => d.offset || 0), [0, 40, 40, 80]);
    await page.waitForSelector('text=/All parts in one PDF|Could not join/', { timeout: 30000 });
    const parts = await page.innerText('.pdfv-list');
    assert(parts.includes('2 photos could not be opened') && parts.includes(ymd(-1) + ' to ' + T) && !parts.includes('left out'), parts);
    await page.click('.pdfv [data-x]');
    assert.strictEqual(await page.evaluate(() => window.made), 4, '3 parts + the joined one');
    await wait(10300);
    assert.strictEqual(await page.evaluate(() => window.freed), 4, 'object URLs are given back');

    // Close and tap again while the same PDF is still being made: joins it.
    asked.length = 0;
    await page.click('#accPics'); await page.click('.pdfv [data-x]'); await page.click('#accPics');
    await page.waitForSelector('text=All 3 parts are ready');
    assert.deepStrictEqual(asked.map((d) => d.offset || 0), [0, 40, 80]);
    await page.click('.pdfv [data-x]');
    // In the background: other screens work, the strip shows it, Open brings the finished PDF back.
    asked.length = 0;
    await page.click('#accPics'); await page.click('[data-hide]');
    assert(!(await page.isVisible('.pdfv')));
    await page.waitForSelector('#pdfBg >> text=Making');
    await page.evaluate(() => { location.hash = '#/new/bill'; });
    await page.waitForSelector('#pdfBg >> text=PDF ready — tap to open');
    await page.screenshot({ path: shots + '/ui-pdf-background.png' });
    assert.deepStrictEqual(asked.map((d) => d.offset || 0), [0, 40, 80]);
    await page.click('#pdfBg [data-bg]');
    await page.waitForSelector('text=All 3 parts are ready');
    await page.click('.pdfv [data-x]');
    assert.strictEqual(await page.locator('#pdfBg').count(), 0);
    assert.strictEqual(await page.locator('.pdfv').count(), 0);
    // A lost connection is tried again by itself.
    await page.goto(APP + '/#/accounts'); await page.waitForSelector('#accPics');
    asked.length = 0;
    await page.evaluate(() => { const call = OM.api.call; let lost = false;
      OM.api.call = function (a) { if (a === 'photosPdf' && !lost) { lost = true; return Promise.reject(new Error('Failed to fetch')); } return call.apply(OM.api, arguments); }; });
    await page.click('#accPics'); await page.click('.pdfv [data-x]');
    await page.waitForSelector('#pdfBg >> text=PDF ready', { timeout: 15000 });
    // After a failure nobody saw: the strip says so and the retry is still there.
    await page.click('#pdfBg [data-bgx]');
    assert.strictEqual(await page.locator('#pdfBg').count(), 0);
    failOnce = true;
    await page.click('#accPics'); await page.click('.pdfv [data-x]');
    await page.waitForSelector('#pdfBg >> text=PDF not finished');
    await page.click('#pdfBg [data-bg]'); await page.click('[data-again]');
    await page.waitForSelector('text=All 3 parts are ready');
    await page.click('.pdfv [data-x]');
    // Stop ends the loop.
    asked.length = 0;
    await page.click('#accPics'); await page.click('[data-stop]');
    await wait(1000);
    assert.strictEqual(asked.length, 1, 'no part is made after Stop');

    // The list changed between parts: the server's words are shown, part 1 stays, and the button starts over.
    asked.length = 0; changed = true;
    await page.click('#accPics');
    await page.waitForSelector('text=Make the PDF again from the first part.');
    assert(await page.isVisible('.pdfv-part >> text=Open PDF'));
    changed = false;
    await page.click('[data-again]');
    await page.waitForSelector('text=All 3 parts are ready');
    assert.deepStrictEqual(asked.map((d) => d.offset || 0), [0, 40, 0, 40, 80]);
    await page.click('.pdfv [data-x]');

    // Printed list: outlet name, never the company name.
    for (const [id, name] of [['ALL', 'All outlets'], [USN, 'Usha Nagar']]) {
      const h1 = await page.evaluate(async (oid) => {
        OM.ui.state.boot.settings = { Company_Name: 'Ops Mechanic' };
        document.getElementById('aOut').value = oid; document.querySelector('#accF button').click();
        await new Promise((r) => setTimeout(r, 800));
        let html = ''; const o = window.open; window.open = () => ({ document: { write: (h) => { html = h; }, close() {} } });
        document.getElementById('accPrint').click(); window.open = o; return html;
      }, id);
      assert(h1.includes('<h1>' + name + '</h1>'), name); assert(!h1.includes('Ops Mechanic'));
    }
    await ctx.close();
  }
  console.log('  ✓ multi-part PDF: parts, retry, double tap, close, no company name in print');

  {
    let gone = false, answer = photos({ nextOffset: undefined, skipped: 9 }), asked = [];
    const st = Object.assign({}, good, { photosPdf: (d) => { asked.push(d); return answer; }, openPdf: (d) => { asked.push(d); return gone ? { ok: false, code: 'VALIDATION', error: 'This PDF was deleted from Drive.' } : photos({ name: d.id }); },
      pdfDays: (d) => { const r = pdfDays(d.outletId, d.month); if (gone) { r.days.forEach((x) => { x.pdfId = ''; }); r.pdfs.forEach((x) => { x.canOpen = false; }); } return { ok: true, data: r }; } });
    const { ctx, page, n } = await open(st, { userAgent: 'Mozilla/5.0 (Linux; Android 11) Chrome/120 Mobile' });
    await page.goto(APP + '/#/pdfs');
    await page.waitForSelector(`[data-day="${M}-09"]`);
    const days = n('pdfDays').length;
    await page.click(`[data-day="${M}-09"]`); await page.click('[data-make]');
    await page.waitForSelector('text=9 left out');   // an old server: finished, says what was skipped
    await page.waitForSelector('.pdfv >> text=PDF ready');
    await page.screenshot({ path: shots + '/ui-pdf-phone.png' });
    assert.strictEqual(asked.length, 1); assert.strictEqual(asked[0].from, M + '-09'); assert.strictEqual(asked[0].to, M + '-09');
    await page.click('.pdfv [data-x]'); await wait(400);
    assert(n('pdfDays').length > days, 'calendar is asked again after a PDF is made');
    // Made earlier in two parts: both can be opened.
    await page.click(`[data-day="${M}-02"]`);
    assert.strictEqual(await page.locator('.cal-sheet [data-open]').count(), 2);
    await page.click('.cal-sheet [data-open="big2"]');
    await page.waitForSelector('.pdfv >> text=PDF ready');
    assert.strictEqual(asked.pop().id, 'big2');
    await page.click('.pdfv [data-x]');
    // Opened before on this phone: no download the second time.
    asked.length = 0;
    await page.click(`[data-day="${M}-02"]`); await page.click('.cal-sheet [data-open="big2"]');
    await page.waitForSelector('.pdfv >> text=PDF ready');
    assert.strictEqual(asked.length, 0, 'comes from the phone');
    await page.click('.pdfv [data-x]');
    // One PDF for a date range.
    await page.fill('#prFrom', M + '-03'); await page.fill('#prTo', M + '-01'); await page.click('#pdfRange button');
    await page.waitForSelector('#toast >> text=after');
    await page.fill('#prFrom', M + '-01'); await page.fill('#prTo', M + '-03'); await page.click('#pdfRange button');
    await page.waitForSelector('.pdfv >> text=PDF ready');
    assert.deepStrictEqual(asked.map((d) => [d.from, d.to, d.type]), [[M + '-01', M + '-03', 'all']]);
    await page.click('.pdfv [data-x]'); await wait(400);
    await page.locator('#pdfRange').screenshot({ path: shots + '/ui-pdf-range.png' });
    // Deleted in Drive: say so and ask the calendar again; days and PDFs that cannot be opened have no Open button.
    gone = true;
    const asks = n('pdfDays').length;
    await page.click('.cal-list [data-open="big1"]');
    await page.waitForSelector('#toast >> text=This PDF was deleted from Drive.');
    await page.waitForFunction(() => !document.querySelector('.cal-list [data-open]'));
    assert.strictEqual(n('pdfDays').length, asks + 1);
    await page.click(`[data-day="${M}-05"]`);
    await page.waitForSelector('text=PDF made, entries changed since');
    assert.strictEqual(await page.locator('.cal-sheet [data-open]').count(), 0);
    await page.click('.cal-sheet [data-x]');
    // All pending: 5–6 and 9–11 (day 10 has no entries), nothing kept on the phone.
    asked = []; answer = photos();
    await page.click('#pdfAll');
    await page.waitForSelector('text=Done. Open them from the list');
    await page.screenshot({ path: shots + '/ui-pdf-bulk.png' });
    assert.deepStrictEqual(asked.map((d) => d.from.slice(8) + '-' + d.to.slice(8)), ['05-06', '09-11']);
    await page.click('.pdfv [data-x]');
    // Offline: saved calendar.
    await ctx.setOffline(true);
    await page.evaluate(() => { OM.ui.markDirty(); OM.ui.render(); });
    await page.waitForSelector('text=Saved copy from');
    assert(await page.isVisible('text=5 of 9 days done'));
    await page.click('#pdfAll'); await page.waitForSelector('#toast >> text=needs internet');
    await page.click('#calPrev'); await page.waitForSelector('#pdfRetry');
    await ctx.close();
  }
  console.log('  ✓ PDF record: make, open, all pending, saved copy offline');

  assert.deepStrictEqual(errors, []);
  console.log('  ✓ no page errors');
  await browser.close(); srv.close();
})().catch((e) => { console.error(e); process.exit(1); });
