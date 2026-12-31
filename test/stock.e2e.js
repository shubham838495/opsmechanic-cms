/*
 * Stock count on two phones against the real backend/Code.gs on the mock.
 * `node test/stock.e2e.js` (E2E_PORT to move it). Uses petpooja-items.personal.csv when it is there, else a short list.
 */
'use strict';
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path'), assert = require('assert');
const { start } = require('./server');
const P = Number(process.env.E2E_PORT || 8777), APP = 'http://localhost:' + P, shots = path.join(__dirname, 'shots');
const T = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
const HEAD = 'Category,Raw Material,Update Stock For Purchase Unit,Purchase Unit,Update Stock For Consumption Unit,Consumption Unit,Comments,Barcode/SKU ID\r\n';
const LIST = HEAD + ['Test,Zz Syrup 700ml,,bottle,,Ml,,', 'Test,"Zz Cups, 8 oz",,nos,,,,00123', 'Test,Zz Coffee,,kg,,Gm,,', 'Test,Zz Milk,,ltr.,,Ml,,', 'Assets,Zz Grinder,,nos,,,,'].join('\r\n') + '\r\n';

(async () => {
  fs.mkdirSync(shots, { recursive: true });
  const own = path.join(__dirname, '../petpooja-items.personal.csv');
  const file = path.join(shots, 'items.csv');
  fs.writeFileSync(file, fs.existsSync(own) ? fs.readFileSync(own, 'utf8') + LIST.slice(HEAD.length) : LIST);
  const { srv, g, adminPass } = await start(P, [{ code: 'S140', name: 'Scheme 140', area: 'Indore', username: 'scheme140', password: 'demo-1234' }]);
  const browser = await chromium.launch();
  const errors = [];
  const phone = async (user, pass) => {
    const ctx = await browser.newContext({ viewport: { width: 360, height: 740 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, serviceWorkers: 'block', timezoneId: 'Asia/Kolkata' });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('dialog', (d) => { page.said = d.message(); d.type() === 'prompt' ? d.accept('Store room') : d.accept(); });
    await page.goto(APP + '/');
    await page.evaluate((u) => OM.db.put('kv', u, 'apiUrl'), APP + '/exec');
    await page.reload();
    await page.fill('#u', user); await page.fill('#p', pass);
    await page.click('button[type=submit]');
    await page.waitForSelector('text=Stock count');
    page.ctx = ctx;
    return page;
  };
  const row = (page, name) => page.locator('.st-row', { hasText: name }).first();
  const add = async (page, q, name) => { await page.fill('#stFind', q); await page.locator('#stHits button', { hasText: name }).first().click(); await row(page, name).waitFor(); };
  const put = (page, name, k, v) => row(page, name).locator('[data-k=' + k + ']').fill(v);
  const out = (page, name) => row(page, name).locator('.st-out').innerText();
  const idle = (page) => page.waitForFunction(() => OM.db.all('outbox').then((a) => a.length && a.every((i) => i.status === 'done')));
  const saved = async (page) => { await page.waitForSelector('#stSave:has-text("Nothing new")'); await idle(page); };
  const open = async (page, tab) => { await page.goto(APP + '/#/home'); await page.goto(APP + '/#/stock'); await page.click('.seg [data-tab=' + tab + ']'); await page.waitForSelector('.seg [data-tab=' + tab + '].on'); };

  const a = await phone('admin', adminPass);
  await a.click('a[href="#/stock"]');
  await a.click('text=Load the Petpooja item list');
  await a.setInputFiles('#itFile', file);
  await a.waitForSelector('.banner.ok');
  await a.click('#itSave');
  await a.waitForSelector('#stFind');
  console.log('  ✓ item list loaded from the CSV: ' + g.readAll_('Stock_Items').length + ' items');

  const b = await phone('scheme140', 'demo-1234');
  await b.goto(APP + '/#/stock'); await b.waitForSelector('#stFind');
  await add(b, 'zz cup', 'Zz Cups');
  await put(b, 'Zz Cups', 'x', '2');
  assert(/in one box/.test(await out(b, 'Zz Cups')), 'boxes without per box is an error, not 0');
  await put(b, 'Zz Cups', 'b', '50'); await put(b, 'Zz Cups', 'l', '7');
  assert.strictEqual(await out(b, 'Zz Cups'), '= 107 nos');
  await add(b, 'zz syrup', 'Zz Syrup');
  assert.strictEqual(await row(b, 'Zz Syrup').locator('[data-k=s]').inputValue(), '700', 'size read from the name');
  await put(b, 'Zz Syrup', 'f', '3'); await put(b, 'Zz Syrup', 'o', '250');
  assert.strictEqual(await out(b, 'Zz Syrup'), '= 2350 Ml');
  assert.strictEqual(await out(b, 'Zz Cups'), '= 107 nos', 'typing survives adding another item');
  await b.screenshot({ path: shots + '/stock-count.png' });

  await b.waitForTimeout(400);
  await b.reload(); await b.waitForSelector('.st-row');
  assert.strictEqual(await out(b, 'Zz Syrup'), '= 2350 Ml', 'what was typed survives a crash');
  console.log('  ✓ units add up, unfinished sheet comes back after a crash');

  await b.ctx.setOffline(true);
  await b.click('#stSave'); await b.waitForSelector('text=2 saved on phone');
  await b.waitForSelector('text=still to upload');
  assert.strictEqual(g.readAll_('Stock_Counts').length, 0);
  await b.ctx.setOffline(false);
  await b.evaluate(() => OM.ui.kickSync('net')); await idle(b);
  assert.strictEqual(g.readAll_('Stock_Counts').length, 1);
  console.log('  ✓ saved offline, uploaded later');

  // The other phone counts another cupboard and the same syrup in the same one.
  await open(a, 'count');
  await a.waitForFunction(() => document.querySelectorAll('.st-row').length === 2);
  await a.selectOption('#stCup', '+'); await a.waitForSelector('text=No items in Store room');
  await add(a, '00123', 'Zz Cups'); await put(a, 'Zz Cups', 'l', '10');
  await add(a, 'zz coffee', 'Zz Coffee'); await put(a, 'Zz Coffee', 'l', '1,5'); await put(a, 'Zz Coffee', 'o', '200');
  assert.strictEqual(await out(a, 'Zz Coffee'), '= 1.5 kg + 200 Gm');
  await add(a, 'zz milk', 'Zz Milk'); await put(a, 'Zz Milk', 'o', '0');
  await a.click('#stSave'); await saved(a);

  // Correcting a saved line changes it, it does not add one.
  await open(b, 'count'); await b.waitForSelector('.st-row');
  await put(b, 'Zz Cups', 'l', '8'); await b.click('#stSave'); await saved(b);

  // Weigh.
  await a.goto(APP + '/#/stock/bottles'); await a.waitForSelector('#btForm');
  const f = (k) => a.locator('#btForm [data-k=' + k + ']').nth(2);
  await f('label').fill('Zz 700'); await f('tare').fill('500'); await f('density').fill('1.3');
  await a.screenshot({ path: shots + '/stock-bottles.png' });
  await a.click('#btForm .accent'); await a.waitForSelector('#stFind');
  await a.selectOption('#stCup', 'Front Bar'); await add(a, 'zz syrup', 'Zz Syrup');
  await row(a, 'Zz Syrup').locator('[data-weigh]').click();
  await a.fill('#wG', '760'); assert.strictEqual(await a.innerText('#wOut'), '= 200 ml');
  await a.screenshot({ path: shots + '/stock-weigh.png' });
  await a.click('#wOk'); await a.waitForSelector('text== 200 Ml');
  await a.click('#stSave'); await saved(a);
  console.log('  ✓ second phone, new cupboard, correction, weighing');

  await open(a, 'total');
  await a.waitForSelector('text=4');
  const [dl] = await Promise.all([a.waitForEvent('download'), a.click('#stCsv')]);
  const text = fs.readFileSync(await dl.path(), 'utf8');
  const cells = await a.evaluate((t) => OM.stock.parseCsv(t), text);
  const get = (n) => cells.find((r) => r[1] === n);
  assert.strictEqual(text.replace('\ufeff', '').split('\r\n')[0] + '\r\n', HEAD);
  assert.deepStrictEqual(get('Zz Cups, 8 oz').slice(2, 6), ['118', 'nos', '', '']);
  assert.strictEqual(get('Zz Cups, 8 oz')[6], 'Cupboard 1: 108 nos | Store room: 10 nos'); assert.strictEqual(get('Zz Cups, 8 oz')[7], '00123');
  assert.deepStrictEqual(get('Zz Syrup 700ml').slice(2, 6), ['', 'bottle', '2550', 'Ml']);
  assert.deepStrictEqual(get('Zz Coffee').slice(2, 6), ['1.5', 'kg', '200', 'Gm']);
  assert.deepStrictEqual(get('Zz Milk').slice(2, 6), ['', 'ltr.', '0', 'Ml'], 'counted 0 is written as 0');
  assert.deepStrictEqual(get('Zz Grinder').slice(2, 7), ['', 'nos', '', '', ''], 'not counted stays empty');
  assert.strictEqual(cells.length - 1, g.readAll_('Stock_Items').length, 'every item is in the file');
  assert(dl.suggestedFilename() === 'Petpooja_Closing_Scheme_140_' + T + '.csv');
  await a.screenshot({ path: shots + '/stock-total.png', fullPage: true });
  const [slip] = await Promise.all([a.ctx.waitForEvent('page'), a.evaluate(() => { window.open = ((o) => function () { const w = o.apply(window, arguments); w.print = () => {}; return w; })(window.open); document.getElementById('stSlip').click(); })]);
  await slip.waitForSelector('.i'); assert(/Scheme 140/.test(await slip.innerText('h1')));
  await slip.screenshot({ path: shots + '/stock-slip.png' }); await slip.close();
  console.log('  ✓ Petpooja file: totals over cupboards and phones, 0 and "not counted" kept apart; slip');

  await open(b, 'count');
  await b.waitForSelector('.st-row');
  await row(b, 'Zz Cups').locator('[data-del]').click();
  await b.waitForFunction(() => document.querySelectorAll('.st-row').length === 1); await idle(b);
  await b.click('.seg [data-tab=equip]'); await b.waitForSelector('#eqForm');
  await b.fill('#eqName', 'Zz Grinder'); await b.fill('#eqQty', '2'); await b.selectOption('#eqCond', 'Needs Repair'); await b.fill('#eqNote', 'blade');
  await b.click('#eqForm .accent'); await b.waitForSelector('.item >> text=Zz Grinder'); await idle(b);
  await b.waitForTimeout(500); await b.screenshot({ path: shots + '/stock-equipment.png', fullPage: true });
  await open(a, 'equip'); await a.waitForSelector('.item >> text=Zz Grinder');
  await open(a, 'total'); await a.waitForFunction(() => /Store room: 10 nos/.test(document.body.innerText) && !/108 nos/.test(document.body.innerText));
  console.log('  ✓ removed line is gone on the other phone; equipment is shared');

  assert.strictEqual(await b.evaluate(() => document.documentElement.scrollWidth), 360, 'no sideways scrolling');
  await b.goto(APP + '/#/uploads'); await b.waitForSelector('text=Stock count · Cupboard 1');
  await b.goto(APP + '/#/home'); await b.waitForSelector('text=Stock count'); await b.screenshot({ path: shots + '/stock-home.png', fullPage: true });
  assert.deepStrictEqual(errors, []);
  console.log('  ✓ no page errors');
  await browser.close(); srv.close();
})().catch((e) => { console.error(e); process.exit(1); });
