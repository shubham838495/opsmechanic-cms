# Setup — about 10 minutes, once

## 1. Backend (Google Apps Script) — makes the server URL

1. Open <https://script.google.com> → **New project**. Name it `Ops Mechanic CMS`.
2. Delete everything in `Code.gs`, paste the whole of `backend/Code.gs`, press **Save**.
   *(Optional)* Fill `FIRST_RUN_OUTLETS` near the top to create outlets and their logins automatically.
3. In the toolbar function list pick **setup** → **Run** → allow the permissions
   (Google shows "unverified app" for your own scripts: **Advanced → Go to … (unsafe)** — it is your script).
4. Open **Execution log**. Copy the **admin password** it prints. It also shows links to the
   new database sheet and photo folder in your Drive.
5. **Deploy → New deployment** → gear ⚙ → **Web app**.
   - Execute as: **Me**
   - Who has access: **Anyone**
   → **Deploy** → copy the **Web app URL** (ends in `/exec`).

> Changing the code later? **Deploy → Manage deployments → ✏ → Version: New version → Deploy.**
> Editor saves are not live until you do this. The URL stays the same.

## 2. App link

Your share link is the app address plus the server URL:

```
https://<github-user>.github.io/<repo>/?server=<Web app URL>
```

Or put the Web app URL in `web/config.js` (`apiUrl`) and the plain app address is enough.

## 3. Install on phones

- **Android (Chrome):** open the link → log in → More → **Install app** (or menu ⋮ → Install app).
- **iPhone (Safari):** open the link → Share → **Add to Home Screen**.

## 4. Your own domain (optional)

GitHub repo → Settings → Pages → Custom domain: `cms.<your-domain>`.
At your domain provider add a **CNAME** record: name `cms` → value `<github-user>.github.io`.
Tick **Enforce HTTPS** once it appears.

## Where things are

- Data: Google Sheet `Ops Mechanic CMS — Data` (tabs: Outlets, Users, Lists, Vouchers, Due_Bills, Daily_Cash, Settings, Logs)
- Photos: Drive folder `Ops Mechanic CMS — Photos` (private to you)
- Forgot admin password: in the Apps Script editor run **resetAdminPassword** and read the log.
