/* Browser test: login → offline voucher with photo → back online → uploaded. `node test/e2e.js` */
'use strict';
const { chromium } = require('playwright');
const path = require('path');
const assert = require('assert');
const { start } = require('./server');
const P = Number(process.env.E2E_PORT || 8765), Q = P + 1;   // app, API
(async () => {
  const seed = [{ code: 'USN', name: 'Usha Nagar', area: 'Indore, MP', username: 'ushanagar', password: '1234' }];
  const { srv, g, adminPass } = await start(P, seed);
  // API on a different port = cross-origin, like Apps Script vs your domain.
  const api = await start(Q, seed);
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const shots = path.join(__dirname, 'shots');
  require('fs').mkdirSync(shots, { recursive: true });

  await page.goto('http://localhost:' + P + '/?server=' + encodeURIComponent('https://script.google.com/macros/s/AKfyTEST/exec'));
  // Point the stored API URL at the local mock (the ?server= param only accepts real Apps Script URLs).
  await page.evaluate((q) => OM.db.put('kv', 'http://localhost:' + q + '/exec', 'apiUrl'), Q);
  await page.reload();
  await page.fill('#u', 'ushanagar'); await page.fill('#p', '1234');
  await page.click('button[type=submit]');
  await page.waitForSelector('text=Bill / voucher');
  await page.screenshot({ path: shots + '/1-home.png' });
  console.log('  ✓ login + home');

  await page.evaluate(() => navigator.serviceWorker.ready);
  await ctx.setOffline(true);
  await page.click('text=Bill / voucher');
  await page.selectOption('#vendor', '__new');
  await page.fill('#vendorNew', 'Milk Dairy');
  
  await page.fill('#amount', '1180');
  await page.fill('#description', '20 L milk');
  await page.setInputFiles('[data-file-gal="voucher"]', path.join(__dirname, '../web/icons/icon-512.png'));
  await page.click('.cropper [data-act=use]');
  await page.waitForSelector('#ph-voucher img');
  await page.screenshot({ path: shots + '/2-form.png', fullPage: true });
  await page.click('button[type=submit]');
  await page.waitForSelector('text=Bill / voucher');
  await page.waitForSelector('#badge:not([hidden])');
  await page.waitForTimeout(1500);
  const pending = await page.evaluate(() => OM.db.all('outbox').then((a) => a.map((i) => i.status)));
  assert.deepStrictEqual(pending, ['pending']);
  assert.strictEqual(api.g.readAll_('Vouchers').length, 0);
  await page.screenshot({ path: shots + '/3-offline-saved.png' });
  console.log('  ✓ offline save → waiting on phone');

  // App reload while offline still works (service worker shell).
  await page.reload();
  await page.waitForSelector('text=Bill / voucher');
  console.log('  ✓ app opens offline');

  await ctx.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(() => OM.db.all('outbox').then((a) => a[0] && a[0].status === 'done'), null, { timeout: 15000 });
  for (let i = 0; i < 50 && api.g.readAll_('Vouchers').length === 0; i++) await page.waitForTimeout(200);
  await page.waitForTimeout(1000);
  assert.strictEqual(await page.evaluate(() => OM.db.all('outbox').then((a) => a[0].status)), 'done');
  const rows = api.g.readAll_('Vouchers');
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].Vendor_Name, 'Milk Dairy');
  assert(rows[0].Voucher_Photo_URL);
  console.log('  ✓ back online → uploaded automatically: ' + rows[0].Voucher_ID);

  await page.click('a[data-tab=history]');
  await page.waitForSelector('text=Milk Dairy');
  await page.screenshot({ path: shots + '/4-history.png' });
  console.log('  ✓ history shows server record');

  // Admin flow on a fresh context.
  const ctx2 = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  const p2 = await ctx2.newPage();
  p2.on('pageerror', (e) => errors.push(e.message));
  await p2.goto('http://localhost:' + P + '/');
  await p2.evaluate((q) => OM.db.put('kv', 'http://localhost:' + q + '/exec', 'apiUrl'), Q);
  await p2.reload();
  await p2.fill('#u', 'admin'); await p2.fill('#p', api.adminPass);
  await p2.click('button[type=submit]');
  await p2.waitForSelector('text=Bill / voucher');
  await p2.goto('http://localhost:' + P + '/#/admin/users/new');
  await p2.waitForSelector('#un');
  await p2.fill('#un', 'Region Admin'); await p2.fill('#uu', 'regionadmin'); await p2.fill('#up', '1234');
  await p2.selectOption('#ur', 'ADMIN'); await p2.fill('#ue', 'region@example.com'); await p2.selectOption('#ufq', 'WEEKLY');
  await p2.screenshot({ path: shots + '/5-user-form.png', fullPage: true });
  await p2.click('text=Save user');
  await p2.waitForSelector('text=Region Admin');
  await p2.screenshot({ path: shots + '/6-users.png', fullPage: true });
  assert(api.g.readAll_('Users').some((u) => u.Username === 'regionadmin' && u.Email === 'region@example.com' && u.Report_Frequency === 'WEEKLY'));
  console.log('  ✓ admin creates admin user with weekly email report');
  await p2.goto('http://localhost:' + P + '/#/reports');
  await p2.waitForSelector('#rtest');
  await p2.screenshot({ path: shots + '/7-reports.png' });

  assert.deepStrictEqual(errors, []);
  console.log('  ✓ no page errors');
  await browser.close(); srv.close(); api.srv.close();
})().catch((e) => { console.error(e); process.exit(1); });
