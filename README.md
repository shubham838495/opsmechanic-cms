# Ops Mechanic CMS

Cash management for multi-outlet F&B and retail: petty vouchers, due bills and
daily cash, with bill photos. Installable PWA. **Works offline**: entries and
photos are saved on the phone and upload by themselves when the internet is back.

| Part | Where it runs | What it does |
| --- | --- | --- |
| `web/` | Static site (GitHub Pages → your domain) | The app staff install on their phones |
| `backend/Code.gs` | Google Apps Script in the owner's Google account | Login, roles, saves rows to a Google Sheet and photos to Google Drive, email reports |

All data stays in the owner's own Google Drive. No paid services.

## Features

- Login per user; roles **ADMIN** (everything, all outlets), **MANAGER** (assigned outlets, mark bills paid, add vendors), **STAFF** (add entries for assigned outlets)
- Admin: create / edit / close / delete outlets and users, manage vendors, categories, payment modes
- Petty voucher (voucher photo required, bill photo optional), due bill, daily cash
- Photos shrunk on the phone to ~200 KB before upload; stored in Drive as `Photos/<OUTLET>/<YYYY-MM>/`
- Offline queue with automatic retry and backoff; background upload after the app is closed (Android/Chrome)
- A retried upload never creates a duplicate (each entry carries its own ID)
- History per outlet, due list with "mark paid", month summary by category
- Email reports per user: off / daily / weekly (Mondays) / monthly (1st), plus "send test now"
- Server errors logged to the `Logs` tab and emailed to the owner

## Set up

See [`docs/SETUP.md`](docs/SETUP.md).

## Tests

```bash
node test/backend.test.js   # backend against an in-memory Google mock
node test/e2e.js            # browser: offline save → back online → uploaded
```
