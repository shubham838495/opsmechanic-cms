/* Browser test for photos and drafts: in-app camera, fallback, huge / rotated / broken photos, form kept over a reload.
   `node test/photo.e2e.js` (needs Playwright; E2E_PORT changes the ports) */
'use strict';
const { chromium } = require('playwright');
const path = require('path');
const assert = require('assert');
const { start } = require('./server');
const P = Number(process.env.E2E_PORT || 8785), Q = P + 1;   // app, API
const APP = 'http://localhost:' + P + '/';
const shots = path.join(__dirname, 'shots');

const done = (m) => console.log('  ✓ ' + m);
const kv = (page, k) => page.evaluate((x) => OM.db.get('kv', x), k);
const cam = '[data-cam="voucher"]', gal = '[data-file-gal="voucher"]';
const draftOf = (page) => page.evaluate(() => OM.db.get('kv', 'outletId').then((o) => OM.db.get('kv', 'draft_bill_' + o)));
const draftPhotos = (page) => page.evaluate(() => OM.db.get('kv', 'outletId').then((o) => OM.db.get('kv', 'draft_bill_' + o + '_photos')));

(async () => {
  const seed = [{ code: 'USN', name: 'Usha Nagar', area: 'Indore, MP', username: 'ushanagar', password: '1234' }];
  const { srv } = await start(P, seed);
  const api = await start(Q, seed);
  const errors = [];

  async function login(ctx, user, pass) {
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(APP);
    await page.evaluate((q) => OM.db.put('kv', 'http://localhost:' + q + '/exec', 'apiUrl'), Q);
    await page.reload();
    await signIn(page, user, pass);
    return page;
  }
  async function signIn(page, user, pass) {
    await page.fill('#u', user); await page.fill('#p', pass);
    await page.click('button[type=submit]');
    await page.waitForSelector('text=Bill / voucher');
  }
  async function form(page, type) { await page.goto(APP + '#/new/' + (type || 'bill')); await page.waitForSelector('#entry'); await page.waitForTimeout(250); }
  async function fill(page, vendor, amount) {
    await page.selectOption('#vendor', '__new'); await page.fill('#vendorNew', vendor);
    await page.fill('#amount', amount);
  }
  async function shoot(page) {
    await page.click(cam);
    await page.waitForSelector('.cam-shot:not([disabled])');
    await page.click('.cam-shot');
    await page.waitForSelector('.cropper');
  }
  const liveTracks = (page) => page.evaluate(() => window.__tracks.filter((t) => t.readyState === 'live').length);
  const watchTracks = (ctx) => ctx.addInitScript(() => {
    window.__tracks = [];
    const md = navigator.mediaDevices; if (!md) return;
    const raw = md.getUserMedia.bind(md);
    md.getUserMedia = (c) => raw(c).then((s) => { window.__tracks.push(...s.getTracks()); return s; });
  });
  const uploaded = async (n) => { for (let i = 0; i < 75 && api.g.readAll_('Vouchers').length < n; i++) await new Promise((r) => setTimeout(r, 200)); return api.g.readAll_('Vouchers'); };

  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, permissions: ['camera'] });
  await watchTracks(ctx);
  const page = await login(ctx, 'ushanagar', '1234');

  // ── in-app camera → crop → save → upload
  await form(page);
  await fill(page, 'Milk Dairy', '1180');
  await page.click(cam);
  await page.waitForSelector('.cam-shot:not([disabled])');
  assert.strictEqual((await kv(page, 'cameraOpen')).how, 'inapp');
  await page.waitForTimeout(300);
  await page.screenshot({ path: shots + '/p1-camera.png' });
  await page.click('[data-c=close]');
  assert.strictEqual(await page.locator('.cam').count(), 0);
  assert.strictEqual(await liveTracks(page), 0);
  assert.strictEqual(await kv(page, 'cameraOpen'), undefined);
  done('camera opens in the app; closing it stops the camera and removes the crash mark');

  await shoot(page);
  assert.strictEqual(await liveTracks(page), 0);
  await page.screenshot({ path: shots + '/p2-crop.png' });
  const before = await page.evaluate(() => { const c = document.querySelector('.cropper canvas'); return c.toDataURL().length > 5000; });
  assert(before, 'crop screen shows the photo');
  await page.click('[data-act=rotate]');
  await page.click('[data-act=use]');
  await page.waitForSelector('#ph-voucher img');
  const size = await page.evaluate(() => { const i = document.querySelector('#ph-voucher img'); return i.decode().then(() => [i.naturalWidth, i.naturalHeight]); });
  assert(size[1] > size[0], 'landscape shot turned to portrait: ' + size);
  await page.waitForTimeout(200);
  assert((await draftPhotos(page)).photos.voucher.blob, 'photo is in the draft');
  await page.click('button[data-next="0"]');
  await page.waitForSelector('text=Hi, ');
  let rows = await uploaded(1);
  assert.strictEqual(rows.length, 1);
  assert(rows[0].Voucher_Photo_URL);
  await page.waitForTimeout(800);             // longer than the autosave wait
  assert.strictEqual(await draftOf(page), undefined);
  assert.strictEqual(await draftPhotos(page), undefined);
  done('camera → crop → rotate → saved → uploaded; draft removed');

  await form(page);
  assert.strictEqual(await page.inputValue('#amount'), '');
  assert(await page.isHidden('#draftNote'));
  await page.waitForTimeout(700);
  assert.strictEqual(await draftOf(page), undefined);
  assert.strictEqual(await draftPhotos(page), undefined);
  done('new form is clean, and an untouched form makes no draft');

  // ── back button closes camera and crop screen
  await page.click(cam);
  await page.waitForSelector('.cam-shot:not([disabled])');
  await page.evaluate(() => { location.hash = '#/home'; });
  await page.waitForSelector('text=Hi, ');
  assert.strictEqual(await page.locator('.cam').count(), 0);
  assert.strictEqual(await liveTracks(page), 0);
  await form(page);
  await shoot(page);
  await page.evaluate(() => { location.hash = '#/home'; });
  await page.waitForSelector('text=Hi, ');
  assert.strictEqual(await page.locator('.cropper').count(), 0);
  done('leaving the screen closes the camera and the crop screen');

  // ── app hidden while the camera is open
  await form(page);
  await page.click(cam);
  await page.waitForSelector('.cam-shot:not([disabled])');
  const hide = (h) => page.evaluate((x) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => x });
    document.dispatchEvent(new Event('visibilitychange'));
  }, h);
  await hide(true);
  assert.strictEqual(await liveTracks(page), 0);
  await hide(false);
  await page.waitForSelector('.cam-shot:not([disabled])');
  assert.strictEqual(await liveTracks(page), 1);
  await page.click('[data-c=close]');
  done('camera is released in the background and comes back');

  // ── reload in the middle of a form
  await fill(page, 'Gas Agency', '940.50');
  await page.fill('#bookletNo', '0777');
  await page.fill('#description', 'Cylinder');
  await shoot(page);
  await page.click('[data-act=use]');
  await page.waitForSelector('#ph-voucher img');
  await page.fill('#billRef', 'G-55');
  await page.reload();
  await page.waitForSelector('#draftNote:not([hidden])');
  await page.waitForSelector('#ph-voucher img');
  await page.waitForTimeout(300);
  for (const [id, v] of [['vendor', '__new'], ['vendorNew', 'Gas Agency'], ['amount', '940.50'], ['bookletNo', '0777'], ['description', 'Cylinder'], ['billRef', 'G-55']]) {
    assert.strictEqual(await page.inputValue('#' + id), v, id);
  }
  assert(await page.isVisible('#vendorNew'));
  await page.screenshot({ path: shots + '/p3-restored.png' });
  await page.screenshot({ path: shots + '/p3-restored-full.png', fullPage: true });
  await page.dblclick('button[data-next="1"]');          // double tap must save once
  await page.waitForFunction(() => document.querySelector('#amount') && document.querySelector('#amount').value === '');
  rows = await uploaded(2);
  await page.waitForTimeout(800);
  rows = api.g.readAll_('Vouchers');
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[1].Vendor_Name, 'Gas Agency');
  assert(rows[1].Voucher_Photo_URL);
  assert.strictEqual(await page.locator('#ph-voucher img').count(), 0);
  assert(await page.isHidden('#draftNote'));
  assert.strictEqual(await page.inputValue('#bookletNo'), '0778');
  assert.strictEqual(await draftOf(page), undefined);
  assert.strictEqual(await draftPhotos(page), undefined);
  done('reload restores fields + photo; double tap saves once; Save & add next gives a clean form');

  // ── an entry saved just before the phone died is not offered again
  const cid = await page.evaluate(async () => {
    const o = await OM.db.get('kv', 'outletId'), b = await OM.db.get('kv', 'boot'), it = (await OM.db.all('outbox'))[0];
    await OM.db.put('kv', { type: 'bill', outletId: o, userId: b.user.id, clientId: it.clientId, savedAt: Date.now(), fields: { amount: '5' } }, 'draft_bill_' + o);
    return it.clientId;
  });
  assert(cid);
  await page.reload(); await page.waitForSelector('#entry'); await page.waitForTimeout(400);
  assert(await page.isHidden('#draftNote'));
  assert.strictEqual(await draftOf(page), undefined);
  assert.strictEqual(await draftPhotos(page), undefined);
  done('a draft whose entry is already saved is dropped');

  // ── unpaid toggle, Start fresh, other user, old draft
  await page.click('[data-pay="0"]');
  await fill(page, 'Veg Shop', '77');
  await page.waitForTimeout(700);
  await page.evaluate(() => { location.hash = '#/home'; });
  await page.waitForSelector('text=Hi, ');
  await page.click('text=Bill / voucher');
  await page.waitForSelector('#draftNote:not([hidden])');
  assert(await page.isHidden('#ph-voucher'));
  assert.strictEqual(await page.inputValue('#amount'), '77');
  const setDraft = (patch) => page.evaluate(async (p) => {
    const k = 'draft_bill_' + await OM.db.get('kv', 'outletId');
    await OM.db.put('kv', Object.assign(await OM.db.get('kv', k), p), k);
  }, patch);
  const mine = (await draftOf(page)).userId;
  await page.evaluate(() => { location.hash = '#/home'; }); await page.waitForSelector('text=Hi, ');
  await setDraft({ userId: 'someone-else' });
  await form(page); assert(await page.isHidden('#draftNote'), 'other user');
  await page.evaluate(() => { location.hash = '#/home'; }); await page.waitForSelector('text=Hi, ');
  await setDraft({ userId: mine });
  await form(page); assert(await page.isVisible('#draftNote'));
  await page.click('#draftFresh');
  await page.waitForFunction(() => document.querySelector('#draftNote').hidden);
  assert.strictEqual(await page.inputValue('#amount'), '');
  assert.strictEqual(await draftOf(page), undefined);
  assert.strictEqual(await draftPhotos(page), undefined);
  await fill(page, 'Old', '1'); await page.waitForTimeout(700);
  await page.evaluate(() => { location.hash = '#/home'; }); await page.waitForSelector('text=Hi, ');
  await setDraft({ savedAt: Date.now() - 49 * 3600000 });
  await form(page); assert(await page.isHidden('#draftNote'), '49 h old');
  assert.strictEqual(await draftOf(page), undefined);
  assert.strictEqual(await draftPhotos(page), undefined);
  done('unpaid form restored; Start fresh; other user\'s and 49 h old drafts are not shown');

  // ── daily cash with platform amounts
  await form(page, 'dailyCash');
  await page.fill('#cashAdded', '5000');
  const plats = await page.locator('[data-plat]').count();
  if (plats) await page.locator('[data-plat]').first().fill('250');
  await page.reload(); await page.waitForSelector('#draftNote:not([hidden])');
  assert.strictEqual(await page.inputValue('#cashAdded'), '5000');
  if (plats) assert.strictEqual(await page.locator('[data-plat]').first().inputValue(), '250');
  await page.click('#draftFresh');
  await page.waitForFunction(() => document.querySelector('#cashAdded').value === '0');
  done('daily cash restored' + (plats ? ' with platform amounts' : ' (no platforms in the test data)'));

  // ── huge photo
  await form(page);
  await page.click('[data-pay="1"]');
  await page.evaluate(async () => {
    const c = new OffscreenCanvas(8000, 6000), g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, 8000, 6000);
    for (let i = 0; i < 400; i++) { g.fillStyle = 'hsl(' + i * 7 + ' 70% 50%)'; g.fillRect((i * 397) % 7800, (i * 211) % 5900, 300, 60); }
    window.__huge = await c.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
    c.width = c.height = 0;
    window.__made = [];
    const raw = document.createElement.bind(document);
    document.createElement = (n) => { const e = raw(n); if (n === 'canvas') window.__made.push(e); return e; };
  });
  const give = (page2, expr) => page2.evaluate((e) => {
    const dt = new DataTransfer(); dt.items.add(new File([eval(e)], 'photo.jpg', { type: 'image/jpeg' }));
    const i = document.querySelector('[data-file-gal="voucher"]'); i.files = dt.files; i.dispatchEvent(new Event('change'));
  }, expr);
  await give(page, 'window.__huge');
  assert(await page.isDisabled('button[data-next="0"]'), 'Save is off while a photo is processed');
  await page.waitForSelector('.cropper', { timeout: 30000 });
  await page.click('[data-act=rotate]');
  await page.click('[data-act=use]');
  await page.waitForSelector('#ph-voucher img');
  assert(await page.isEnabled('button[data-next="0"]'));
  const big = await page.evaluate(async () => {
    const i = document.querySelector('#ph-voucher img'); await i.decode();
    return { w: i.naturalWidth, h: i.naturalHeight, left: window.__made.reduce((s, c) => s + c.width * c.height, 0) };
  });
  assert.deepStrictEqual([big.w, big.h], [1200, 1600]);
  assert.strictEqual(big.left, 0, 'every canvas was released');
  done('8000×6000 photo → ' + big.w + '×' + big.h + ', all canvases released');

  // ── the decoder really works on a small copy
  const small = await page.evaluate(async () => {
    const d = new ImageDecoder({ data: await window.__huge.arrayBuffer(), type: 'image/jpeg', desiredWidth: 2000, desiredHeight: 1500 });
    const r = await d.decode(); const o = [r.image.codedWidth, r.image.codedHeight]; r.image.close(); return o;
  });
  assert(small[0] <= 2000, 'decoded at ' + small);
  done('the browser decodes it at ' + small.join('×') + ', never at full size');

  // ── broken file: error, old photo kept, no hang
  await give(page, 'new Uint8Array(5000).map((_, i) => i * 31)');
  await page.waitForSelector('#ph-voucher .err');
  assert.strictEqual(await page.locator('#ph-voucher img').count(), 1);
  assert(await page.isEnabled('button[data-next="0"]'));
  await page.locator('#ph-voucher').screenshot({ path: shots + '/p4-error.png' });
  await give(page, 'new Uint8Array(0)');
  await page.waitForFunction(() => /empty/.test((document.querySelector('#ph-voucher .err') || {}).textContent));
  await give(page, 'new Blob([window.__huge.slice(0, 700)])');
  await page.waitForFunction(() => /not a photo/.test((document.querySelector('#ph-voucher .err') || {}).textContent));
  await give(page, 'new Uint8Array([0,0,0,24,0x66,0x74,0x79,0x70,0x68,0x65,0x69,0x63,0,0,0,0,1,2,3,4])');
  await page.waitForFunction(() => /HEIC/.test((document.querySelector('#ph-voucher .err') || {}).textContent));
  done('broken, empty, cut-off and HEIC files give a message; the photo already added stays');

  // ── EXIF: all 8 orientations, three decode paths, big and small, compared with how the browser itself shows the file
  const exif = await page.evaluate(async () => {
    const bad = []; const keep = { D: window.ImageDecoder, B: window.createImageBitmap };
    async function make(w, h, o) {
      const c = new OffscreenCanvas(w, h), g = c.getContext('2d');
      [['#f00', 0, 0], ['#0f0', 1, 0], ['#00f', 0, 1], ['#ff0', 1, 1]].forEach((q) => { g.fillStyle = q[0]; g.fillRect(q[1] * w / 2, q[2] * h / 2, w / 2, h / 2); });
      const b = await c.convertToBlob({ type: 'image/jpeg', quality: 0.95 });
      const e = new Uint8Array([0xFF, 0xE1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4D, 0x4D, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0]);
      return new Blob([b.slice(0, 2), e, b.slice(2)], { type: 'image/jpeg' });
    }
    const corners = (c) => { const g = c.getContext('2d'); return [[.25, .25], [.75, .25], [.25, .75], [.75, .75]].map((p) =>
      Array.from(g.getImageData(p[0] * c.width | 0, p[1] * c.height | 0, 1, 1).data.slice(0, 3)).map((v) => (v > 128 ? 1 : 0)).join('')).join(' '); };
    let n = 0;
    for (const [w, h] of [[4000, 3000], [800, 600]]) for (let o = 1; o <= 8; o++) {
      const f = await make(w, h, o), u = URL.createObjectURL(f), i = new Image(); i.src = u; await i.decode();
      const t = document.createElement('canvas'); t.width = i.naturalWidth / 4; t.height = i.naturalHeight / 4; t.getContext('2d').drawImage(i, 0, 0, t.width, t.height);
      const want = corners(t) + ' ' + (t.width > t.height); URL.revokeObjectURL(u);
      for (const via of ['decoder', 'bitmap', 'img']) {
        window.ImageDecoder = via === 'decoder' ? keep.D : undefined; window.createImageBitmap = via === 'img' ? undefined : keep.B;
        const c = await OM.photo.decode(f, 1600); const got = corners(c) + ' ' + (c.width > c.height); n++;
        if (got !== want || Math.max(c.width, c.height) > 1600) bad.push([via, w, o, want, got, c.width, c.height]);
      }
    }
    window.ImageDecoder = keep.D; window.createImageBitmap = keep.B;
    const six = await OM.photo.decode(await make(4000, 3000, 6), 1600);
    return { bad, n, six: [six.width, six.height, corners(six)] };
  });
  assert.deepStrictEqual(exif.bad, []);
  assert.deepStrictEqual(exif.six, [1200, 1600, '001 100 110 010']);       // red corner goes to the top right
  done('EXIF rotation right in ' + exif.n + ' cases (8 orientations × 3 decoders × 2 sizes)');

  // ── add a photo to a saved entry through the camera
  await page.evaluate(() => { location.hash = '#/history'; });
  await page.waitForSelector('.addph');
  await page.locator('.addph').first().click();
  await page.click('.sheet [data-s=cam]');
  await page.waitForSelector('.cam-shot:not([disabled])');
  await page.click('.cam-shot');
  await page.click('[data-act=use]');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  for (let i = 0; i < 50 && !api.g.readAll_('Vouchers').some((v) => v.Bill_Photo_URL); i++) await page.waitForTimeout(200);
  assert(api.g.readAll_('Vouchers').some((v) => v.Bill_Photo_URL));
  done('bill photo added to a saved entry with the in-app camera');
  await browser.close();

  // ── camera refused → native camera; file inputs leave crash evidence
  const b2 = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream=deny'] });
  const c2 = await b2.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  const p2 = await login(c2, 'ushanagar', '1234');
  await form(p2);
  await fill(p2, 'Fallback Co', '10');
  const reason = await p2.evaluate(() => OM.camera.open({}).catch((e) => e.reason));
  assert.strictEqual(reason, 'denied');
  let [ch] = await Promise.all([p2.waitForEvent('filechooser'), p2.click(cam)]);
  assert.strictEqual(await ch.element().getAttribute('data-file-cam'), 'voucher');
  await p2.waitForTimeout(200);
  const mark = await kv(p2, 'cameraOpen');
  assert.deepStrictEqual(Object.keys(mark).sort(), ['at', 'hash', 'how', 'outletId', 'type']);
  assert.deepStrictEqual([mark.how, mark.type, mark.hash], ['native', 'bill', '#/new/bill']);
  assert.strictEqual((await draftOf(p2)).fields.amount, '10', 'draft saved before the phone camera opens');
  await ch.setFiles(path.join(__dirname, '../web/icons/icon-512.png'));
  await p2.click('[data-act=use]');
  await p2.waitForSelector('#ph-voucher img');
  assert.strictEqual(await kv(p2, 'cameraOpen'), undefined);
  done('camera refused → phone camera opens by itself; crash mark written, then removed');

  // the tap is too old for a scripted click → a real button
  await p2.evaluate(() => Object.defineProperty(navigator, 'userActivation', { configurable: true, value: { isActive: false } }));
  await p2.click(cam);
  await p2.waitForSelector('.cam-fallback');
  await p2.screenshot({ path: shots + '/p5-fallback.png' });
  [ch] = await Promise.all([p2.waitForEvent('filechooser'), p2.click('[data-n=go]')]);
  assert.strictEqual(await p2.locator('.cam-fallback').count(), 0);
  done('"Use phone camera" button when the browser would block it');

  // a paid voucher still needs its photo
  await p2.click('#entry button[data-next="0"]');
  await p2.waitForTimeout(500);
  await form(p2, 'voucher');
  await fill(p2, 'No photo', '5');
  await p2.click('button[data-next="0"]');
  assert(/photo or PDF/.test(await p2.textContent('#formErr')));
  done('paid voucher without a photo is refused');

  // PDF still works and survives a reload
  await p2.setInputFiles('[data-file-doc="voucher"]', { name: 'bill.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 test') });
  await p2.waitForSelector('#ph-voucher .doc');
  await p2.waitForTimeout(200);
  await p2.reload();
  await p2.waitForSelector('#ph-voucher .doc');
  assert(/bill\.pdf/.test(await p2.textContent('#ph-voucher .meta')));
  done('PDF attached and restored');
  await b2.close();

  assert.deepStrictEqual(errors, []);
  done('no page errors');
  srv.close(); api.srv.close();
})().catch((e) => { console.error(e); process.exit(1); });
