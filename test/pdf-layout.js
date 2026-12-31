/*
 * Prints the photo PDF's real HTML with Chromium on A4 and Letter (1 inch margins) and checks that every
 * entry with photos takes exactly one page. Needs Playwright: `node test/pdf-layout.js [folder for the PDFs]`
 * Google's own HTML → PDF converter is a different program: check one real PDF after deploying.
 */
'use strict';
const { chromium } = require('playwright');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { createContext } = require('./gas-mock');

const HINDI = 'दूध, पनीर और दही की खरीद — सुबह की डिलीवरी, आधा पैसा नकद दिया गया और बाकी अगले सप्ताह दिया जाएगा। ';
const LONG = (HINDI + 'Paid to the driver at the back gate, checked by the shift in-charge, two crates returned. ').repeat(4).slice(0, 498);

/** A photo-like JPEG of this size, with a border and corner marks so a cropped or squeezed photo is easy to see. */
function drawPhoto([w, h, label]) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const x = c.getContext('2d');
  x.fillStyle = '#fef9e7'; x.fillRect(0, 0, w, h);
  x.lineWidth = 24; x.strokeStyle = '#c0392b'; x.strokeRect(12, 12, w - 24, h - 24);
  x.fillStyle = '#1f2937'; x.font = Math.round(Math.min(w, h) / 9) + 'px Arial';
  x.fillText(label, 60, h / 4); x.fillText(w + ' x ' + h, 60, h / 4 + Math.min(w, h) / 7);
  x.lineWidth = 6; x.beginPath(); x.arc(w / 2, h * 0.65, Math.min(w, h) / 5, 0, 7); x.stroke();
  return c.toDataURL('image/jpeg', 0.8).split(',')[1];
}

(async () => {
  const out = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-layout-'));
  fs.mkdirSync(out, { recursive: true });
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const photo = async (w, h, label) => ({ mime: 'image/jpeg', data: await page.evaluate(drawPhoto, [w, h, label]) });

  const g = createContext({ codePath: path.join(__dirname, '../backend/Code.gs'), seed: [
    { code: 'USN', name: 'Usha Nagar', area: 'Indore' },
    { code: 'NPL', name: 'New Palasia Food Court, Near Industry House Square, Agra Bombay Road, Indore', area: 'Indore' }] });
  const pass = /password: (\S+)/.exec(g.setup())[1];
  const token = g.post({ action: 'login', data: { username: 'admin', password: pass } }).data.token;
  const call = (action, data) => { const r = g.post({ action, token, data }); assert(r.ok, JSON.stringify(r)); return r.data; };
  const [usn, npl] = g.readAll_('Outlets').map((o) => String(o.Outlet_ID));
  const today = g.fmtDate_(new Date());
  let n = 0, withPhotos = 0;
  const save = (outletId, photos, more) => {
    n++;
    const bill = !photos || !photos.voucher;
    if (photos) withPhotos++;
    return call(bill ? 'submitDueBill' : 'submitVoucher', Object.assign({ clientId: 'layout-' + n, outletId, date: today, vendor: 'Sanchi Dairy',
      category: 'Milk', amount: 1180.5, paymentMode: 'Imprest Cash', description: '20 L milk', photos: photos || {} }, more));
  };
  const P = [1200, 1600], L = [1600, 1200], T = [500, 1600], W = [1600, 300];
  const pair = async (a, b) => ({ voucher: await photo(...a, 'Voucher'), bill: await photo(...b, 'Bill') });
  const long = { description: LONG, vendor: 'श्री महालक्ष्मी दूध डेयरी एंड स्वीट्स प्राइवेट लिमिटेड, Vijay Nagar', refNo: 'INV/2026-27/000123456789', bookletNo: '54460' };
  save(usn, await pair(P, P), { bookletNo: '5446' });
  save(usn, await pair(P, P), long);
  save(usn, await pair(L, L));
  save(usn, await pair(L, L), Object.assign({}, long, { bookletNo: '54461' }));
  save(usn, await pair(P, L));
  save(usn, await pair(T, T), Object.assign({}, long, { bookletNo: '54462' }));
  save(usn, await pair(T, L));
  save(usn, await pair(W, P));
  save(usn, { voucher: await photo(...P, 'Voucher only') });
  save(usn, { voucher: await photo(...T, 'Receipt') });
  save(usn, { voucher: await photo(...L, 'Voucher only') }, { description: 'x'.repeat(490), bookletNo: '54463' });
  save(usn, { bill: await photo(...P, 'Bill only') });
  save(usn, { voucher: await photo(...P, 'Voucher'), bill: { mime: 'application/pdf', data: Buffer.from('%PDF-1.4').toString('base64') } });
  for (const s of [P, L, T]) save(usn, { bill: await photo(...s, 'Unpaid') }, { vendor: long.vendor, note: LONG });
  save(usn, null); save(usn, null, { note: LONG });
  const oneOutlet = withPhotos;
  save(npl, await pair(P, P), Object.assign({}, long));
  save(npl, await pair(L, L), Object.assign({}, long, { bookletNo: '54464' }));
  save(npl, null);

  const runs = [['one-outlet', { outletId: usn }, oneOutlet + 2], ['all-outlets', { outletId: 'ALL' }, withPhotos + 2],
    ['long-first', { outletId: npl, vendor: 'श्री', q: 'दूध', group: 'vendor' }, 3]];
  for (const [name, q, expected] of runs) {
    const r = call('photosPdf', Object.assign({ from: today, to: today }, q));
    const html = g.__state.files.find((f) => f.getUrl() === r.url).blob.html;
    fs.writeFileSync(path.join(out, name + '.html'), html);
    await page.setContent(html);
    for (const format of ['A4', 'Letter']) {
      // Chromium shrinks a page that is too wide, which would hide the mistake: check the width too.
      await page.setViewportSize({ width: format === 'A4' ? 601 : 624, height: 900 });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + ' is wider than ' + format);
      const pdf = await page.pdf({ format, margin: { top: '1in', bottom: '1in', left: '1in', right: '1in' }, path: path.join(out, name + '-' + format + '.pdf') });
      const count = (pdf.toString('latin1').match(/\/Type\s*\/Page\b(?!s)/g) || []).length;
      assert.strictEqual(count, expected, name + ' on ' + format + ': pages');
      console.log('  ✓ ' + name + ' on ' + format + ': ' + count + ' pages');
    }
    // How close the fullest page is to the limit.
    const tallest = await page.evaluate(() => Math.max(...[...document.body.children].map((d) => d.getBoundingClientRect().height)));
    assert(tallest <= g.PDF_PAGE_H, name + ': a page is ' + tallest + 'px high, more than PDF_PAGE_H');
    console.log('    fullest page ' + Math.round(tallest) + ' of ' + g.PDF_PAGE_H + ' px');
  }
  await browser.close();
  console.log('\nPDFs to look at: ' + out);
})().catch((e) => { console.error(e); process.exit(1); });
