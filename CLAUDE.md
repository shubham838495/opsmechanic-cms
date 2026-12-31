# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

**Outlet CMS** is a petty-cash, imprest and banking app for a small chain of cafés. It's live at https://cms.opsmechanic.com.

There is no build step and no npm dependencies:

- `web/` is a plain-JS installable PWA, served by GitHub Pages from `main` through `.github/workflows/pages.yml`. The custom domain is set in the repo's Pages settings, with Cloudflare DNS (CNAME `cms` → GitHub Pages).
- `backend/Code.gs` is one Google Apps Script file. It is the only server. It stores rows in a Google Sheet (the "DB") and files in Google Drive. Everything lives in the owner's Google account.

## Commands

```bash
node test/backend.test.js          # all backend checks (Code.gs run against test/gas-mock.js); CI runs this before deploying
node test/e2e.js                   # browser flow (offline save → online → uploaded); needs Playwright installed
node -e "new Function(require('fs').readFileSync('web/js/app.js','utf8'))"   # quick syntax check of the app
```

The tests have no filter flag. To run a single check, temporarily put `return;` at the top of the other `ok(...)` blocks, or simply run them all, since they take about a second.

## Two backend files: always edit both

- `backend/Code.gs` is public. It has `FIRST_RUN_OUTLETS = []`.
- `backend/Code.personal.gs` is **gitignored**. It holds the owner's seed outlets, and it is the file actually pasted into Apps Script.

Every backend change must be applied identically to both files. Check that they still differ only in the seed block:

```bash
diff <(sed 's/\r//' backend/Code.gs) <(sed 's/\r//' backend/Code.personal.gs) | grep -c "^[<>]"   # must print 7
```

## Deploying

- **Web:** commit and push to `main`. The GitHub Action tests and publishes in about a minute. **Bump the `VERSION` string in `web/sw.js`** on every web change (`om-cms-vN`), or phones keep the old cached shell. Also bump `APP_VERSION` in `web/js/app.js` for user-visible releases.
- **Backend:**
  1. Paste `Code.personal.gs` into the Apps Script editor and save.
  2. Go to Deploy → Manage deployments → edit (pencil) → Version: *New version* → Deploy.

  The `/exec` URL in `web/config.js` stays the same across versions.
- **New sheet columns:** `ensureSheet_` only runs inside `setup()`. When you add a column to `SCHEMA`, also add the header cell to the live sheet by hand (or through the Sheets API). Otherwise reads and writes silently ignore it.

## Architecture

**Request flow.** The app sends `POST {action, token, data}` as `text/plain` to the Apps Script `/exec` URL. `doPost` handles it like this:

1. It looks up `ACTIONS[action]`, which holds `{fn, roles}`.
2. It checks the session token: `makeToken_`/`sign_` build `userId|expiry|salt`, HMAC-signed with Script Property `TOKEN_SECRET`, valid for `TOKEN_DAYS`. Changing a password changes the salt, which logs that user out.
3. It checks the role and calls `fn(data, user)`.
4. It returns `{ok, data}` or `{ok:false, code, error}`. Codes are `VALIDATION`, `FORBIDDEN` and `AUTH`.

To add a feature: write a `foo_(d, user)` function, register it in `ACTIONS`, call it from the app with `OM.api.call('foo', {...})`, and add an `ok('…', () => {…})` test.

**Roles.**
- `ADMIN`: everything.
- `MANAGER`: assigned outlets. Can mark bills paid, correct entries, add vendors and build the imprest sheets.
- `STAFF`: can only add entries for assigned outlets.

Outlet access always goes through `canAccessOutlet_`, `requireOutlet_` (writes; the outlet must be active) and `requireOutletForRead_`.

**Saving entries is offline-first and idempotent.**
- Every form goes into the IndexedDB `outbox` (`web/js/core.js`, `OM.sync`) with a client UUID. It is then uploaded by the page or by the service worker. A `navigator.locks` lock named `om-sync` keeps those two from overlapping.
- On the server, `saveRecord_` dedupes by `Client_ID` inside a script lock. It calls `SpreadsheetApp.flush()` and also keeps a CacheService `cid_` marker, because a stale read once let a retried upload in twice.
- IDs come from `nextId_`, a per-outlet, per-month counter in Script Properties: `VCH-NPL-202612-001`, `DUE-…`, `DC-…`, `RMB-…`.

**Photos.**
- The phone crops them (`web/js/crop.js`), compresses them to JPEG at 1600 px or less, and sends them as base64.
- `savePhoto_` stores them in `Drive/<root>/<OUTLET>/<YYYY-MM>/`. PDFs are accepted up to 8 MB.
- `attachPhoto_` only fills an empty slot. The slots are listed in `ATTACH_SLOTS`, which also maps each kind to its sheet and ID column.

**Money logic.** Read these before changing anything around money:

- **Imprest** (`imprestLedger_`):
  - Opening = the outlet's `Opening_Imprest` + earlier reimbursements − earlier imprest-paid vouchers.
  - Only vouchers whose `Payment_Mode` is in `IMPREST_PAYMENT_MODES` reduce the cash. UPI does not.
  - To reimburse = imprest amount − closing. The imprest amount for a month comes from `imprestAmountFor_`: `Opening_Imprest` until the first change, then the JSON list in `Outlets.Imprest_Amount` (`[{from: 'yyyy-MM', amount}]`). Changing the amount adds an entry from the current month on, so it never moves the balance or an earlier month. An outlet with no imprest entries yet is still being set up, so for it the amount also replaces `Opening_Imprest`.
- **Banking due** (`bankingLedger_`): opening banking due + `Cash_Added_For_Banking` − `Cash_Expenses` − `Deposit` − reimbursements with mode `From cafe cash` (`CAFE_CASH_MODE`).
  - Due bills paid later with `Pay_Mode` exactly `Imprest Cash` leave the imprest on `Paid_On`.
- **Platforms** (`bankingLedger_`): daily cash keeps per-platform sales as JSON in `Platform_Sales` (`platformSales_`). There are no payouts: only sales per day and per month. A café's platforms are its own `PLATFORM` Lists rows (`Outlet_ID` set) if it has any active ones, else the common rows (`platformsFor_` on the server, `platformsFor` in the app; keep them the same).
- **Expense mode** (`Outlets.Expense_From`, `expenseFrom_`): `IMPREST` (default) or `SALES_CASH`. Sales-cash cafés default bills to payment mode `Sales cash` (not an imprest mode), hide the imprest screens, and get only the banking block in the register sheet. Money spent from sales cash is typed on daily cash as `Cash_Expenses`; bills marked `Sales cash` do not change any balance themselves.
- **Cancelled entries** (`cancelRecord_`, ADMIN/MANAGER): the row stays with text in its `Cancelled` column and is logged. Every total, balance, history, hint and duplicate check reads entries through `liveAll_`, never `readAll_`; Accounts shows them only with status `cancelled`.
- **Expense head** = `Category || Vendor_Name || 'Other'`. Category is optional.
- **Booklet numbers** (`Booklet_No`) are optional and unique per outlet. The server rejects repeats. The app suggests the next number from `bootstrap.hints`.

**Reports.**
- `accounts_` returns filtered rows: type all/vouchers/bills, `status` all/paid/unpaid (vouchers count as paid), vendor, and the `q` search.
- The app's live search (`accMatches`) must match `accSearchText_` on the server, so that the PDF contains exactly what is on screen.
- `photosPdf_` renders HTML to PDF: vouchers and paid bills first (one entry's voucher + bill share a page), then unpaid bills vendor → date wise, then a vendor summary. It works in parts of `PDF_MAX_PHOTOS` photos (`d.part`), which `fetchPhotosPdf` in the app joins with pdf-lib (loaded from jsDelivr, pinned by hash). Bump `PDF_LAYOUT` when the layout changes. It stores the result in `Exports/`, caches it by a hash of the filters and rows (Script Properties `pdf_<sig>`), and returns the bytes as base64 when they are 25 MB or less. The app shows the PDF itself (`pdfProgress`), because staff can't open the owner's Drive links.
- `buildImprestSheets_` writes the "Outlet CMS — Imprest Registers" spreadsheet, one tab per outlet per month. `sendScheduledReports` refreshes it daily.
- **Corrections** (`getRecord_` / `editRecord_`): ADMIN and MANAGER only. Editable fields are whitelisted per kind in `EDIT_FIELDS`. A reason is required. Each change is logged to `Logs` with action `editRecord`, the old and new values, and the user.

**Front end** (`web/js/app.js`).
- It is a single hash router (`render()`), and each `view*` function writes `$app.innerHTML`.
- `state.boot` caches the `bootstrap` response: user, outlets, lists, hints and settings.
- Use the existing helpers: `esc`, `inr`, `toast`, `busy`, `apiError`, `listFor`, `addPhotoBtn`/`bindAddPhoto`, `editBtn`/`bindEdit` (the editor also holds Cancel entry) and `payDue`/`bindPaid`.
- The home **Bill / voucher** form (`#/new/bill`) saves a `voucher` when *Paid now* and a `dueBill` when *Unpaid*; the old `#/new/voucher` and `#/new/dueBill` routes still work.

## Gotchas

- Every value written goes through `cellText_`, which puts an apostrophe before text starting with `=`, `+`, `-` or `@` so Sheets keeps it as text and never runs it as a formula. `unquote_` takes the apostrophe off again in `readAll_`, `findById_` and `findByClientId_`. Read rows through those functions, not with raw `getValues`.
- Outbox entries record who saved them (`owner`). `OM.sync.run` uploads only the logged-in user's entries, so on a shared phone nothing is sent under the next person's login.
- Sheets turns IDs like `54460` and dates into numbers or Dates unless the column is listed in `TEXT_COLUMNS`. `readAll_` and `fmtDate_` normalise dates to `yyyy-MM-dd` strings, and all date comparisons are string comparisons.
- The app lets the browser compute "today" in local time (IST). On the server, `fmtDate_(new Date())` uses the script time zone.
- Never commit `backend/Code.personal.gs` or any password.
