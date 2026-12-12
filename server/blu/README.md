# ReFix BLU server

Cloudflare Worker + D1. Pay-what-you-want membership (5 to 500 USD via PayPal, or ARS via MercadoPago Checkout Pro for Argentina; one year, up to 2 PCs). The
membership code is the identity: the database stores only `HMAC(CODE_KEY, code)`, device tags and dates.
The overlay checks the signed `BLU2` token offline with the public key in `src/overlay/blu_keys.h`.

`/activate` takes an optional `refresh: true` (automatic renewals of the token): if the device is no longer in the
code's slots it answers 409 `slot_lost` and changes nothing. Only a typed-code activation (no `refresh`) may add a
device and evict the oldest `first_seen`.

`/order`, `/claim`, `/mp/preference`, `/mp/claim`, `/activate` and `/status` are rate limited (Workers Rate Limiting binding `RATE_LIMIT`, 20 per
minute per `CF-Connecting-IP`, edit `wrangler.jsonc` to change); over the limit: 429 `rate_limited`.

Endpoints: `/order`, `/claim` (PayPal), `/mp/preference`, `/mp/claim`, `/mp/webhook` (MercadoPago), `/paypal/webhook`, `/activate`, `/status`, `/auth/github/login`, `/auth/github/callback`,
`/admin/*` (GitHub bearer token, only the login in `ADMIN_LOGIN`), `/community/summary`, `/community/game/:appId`, `/community/report`.

## Setup (once)

A separate Cloudflare account just for this Worker is recommended (keeps it apart from other projects and
from whatever else that account logs). Run inside this folder.

1. `npx wrangler login`
2. `npx wrangler d1 create refix-blu`, then paste the id in `wrangler.jsonc` (`database_id`).
3. `npx wrangler d1 execute refix-blu --remote --file schema.sql`
4. Keys (outside git): `node tools/keygen.mjs <folder>` writes `blu_private.jwk` and `blu_code_key.txt` and
   prints the public key for `blu_keys.h`.
5. PayPal: at developer.paypal.com create an app (Sandbox first).
6. GitHub OAuth App (github.com > Settings > Developer settings > OAuth Apps > New):
   - Homepage URL: `https://coronitaa.github.io/bluestar/admin/`
   - Authorization callback URL: `https://<worker>.workers.dev/auth/github/callback`
   - Generate a client secret.
7. Secrets, one `wrangler secret put <NAME>` each (paste the value when asked, never put them in files):
   - `SIGNING_KEY` (contents of `blu_private.jwk`)
   - `CODE_KEY` (contents of `blu_code_key.txt`)
   - `PAYPAL_CLIENT_ID`, `PAYPAL_SECRET`
   - `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`
8. PayPal webhook (revokes the code on refund or chargeback): `npx wrangler deploy` first, then in the PayPal app
   add a webhook to `https://<worker>.workers.dev/paypal/webhook` for `PAYMENT.CAPTURE.REFUNDED` and
   `PAYMENT.CAPTURE.REVERSED`, and store its id: `npx wrangler secret put PAYPAL_WEBHOOK_ID`. A partial refund also
   revokes; use unrevoke in the admin page if that is not wanted.
   Then `npx wrangler deploy`. If the address is not `refix-blu.coronitaa.workers.dev`, update it in the web pages and
   in `src/overlay/blu_keys.h` (then rebuild ReFix).
9. Test with a Sandbox buyer, then set `PAYPAL_API` to `https://api-m.paypal.com` with Live credentials and redeploy.

10. MercadoPago (Checkout Pro, ARS; optional, skip it and keep `mpEnabled: false` in `assets/config.js`):
   - Existing database: run once `npx wrangler d1 execute refix-blu --remote --command "CREATE TABLE IF NOT EXISTS mp_pending (ref TEXT PRIMARY KEY, renew_hash TEXT, amount INTEGER NOT NULL, created INTEGER NOT NULL)"`
     (a new database already gets it from `schema.sql`).
   - At mercadopago.com.ar/developers > Tus integraciones > Crear aplicacion (Checkout Pro, "Pagos online").
   - Credenciales de produccion: copy the Access Token and store it: `npx wrangler secret put MP_ACCESS_TOKEN`.
   - `MP_USER_ID` (var in `wrangler.jsonc`): the numeric id of the seller account. It is the "User ID" shown in the app's
     credentials / the Detalles de la aplicacion page, or `curl -H "Authorization: Bearer <token>" https://api.mercadopago.com/users/me` -> `"id"`.
     Payments whose collector is not this id are refused.
   - Webhooks > Configurar notificaciones > modo produccion: URL `https://<worker>.workers.dev/mp/webhook`, event
     "Pagos". Copy the "Clave secreta" and store it: `npx wrangler secret put MP_WEBHOOK_SECRET`. (Each new purchase also
     sends its own `notification_url`, signed with the same secret.)
   - Adjust `MP_MIN_ARS` / `MP_MAX_ARS` (whole pesos, default 8000 and 700000) and the same minimum as `mpMinArs` in
     `assets/config.js`. Then `npx wrangler deploy` and set `mpEnabled: true`.
   - Flow: the page calls `/mp/preference` and redirects to MercadoPago; on return (`?mp=return&payment_id=...`) it calls
     `/mp/claim`, which re-reads the payment from MercadoPago (approved, ARS, amount >= minimum, collector = `MP_USER_ID`,
     `external_reference` created by this Worker) and is idempotent through `orders` (`order_id` = `mp:<payment id>`).
   - A refund or chargeback (payment status `refunded` / `charged_back`) revokes the code via the webhook. A partial refund
     leaves the payment `approved`: revoke by hand. MercadoPago orders store `amount_cents` = 0 (the stat is USD).

11. Community compatibility & GitHub issue reporting (`/community/*`):
   - Existing database migration (a new database already gets these tables from `schema.sql`):
     `npx wrangler d1 execute refix-blu --remote --file schema.sql`
     (all statements in `schema.sql` use `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`, so re-running it safely creates `community_reports` and `community_issues` and their indexes).
   - GitHub Issues automation (optional; if unset, reports still save to D1 and the API returns `issueWarning: "github_token_unconfigured"` with pre-filled issue templates):
     Create a fine-grained GitHub Personal Access Token with **Issues: Read and write** on `Coronitaa/ReFix` and `Coronitaa/BlueStar`, then store it:
     `npx wrangler secret put GITHUB_ISSUES_TOKEN`
     Then redeploy with `npx wrangler deploy`.

Plain vars in `wrangler.jsonc`: `SITE`, `ADMIN_LOGIN` (Coronitaa), `ADMIN_ID`, `ADMIN_URL`, `PAYPAL_API`, `MP_USER_ID`, `MP_MIN_ARS`, `MP_MAX_ARS`.
`ADMIN_ID` is the numeric GitHub id (admin access needs login and id to match): open
`https://api.github.com/users/Coronitaa` and copy the `"id"` value.
Never regenerate `CODE_KEY` once codes exist (every code would stop matching). Back up the signing key: losing it
means a new ReFix build; leaking it lets anyone mint tokens.

## Day to day

- Gift / USDT / MercadoPago without the checkout (transfer, QR): use the admin page (`POST /admin/licences`), or `CODE_KEY=... node tools/mint.mjs 365`
  and run the SQL it prints.
- Refund or chargeback: revoke from the admin page. A token already on a PC works until its `token_exp` (7 days max).
- The code is shown once at purchase; the server cannot recover it. A repeated `/claim` returns `already_claimed`, the end
  date and the `order_id`; the buyer sends that number to the contact and the admin mints a replacement manually.
- `/claim` only accepts orders created by this Worker (`custom_id` = `refix-blu`).
- Tests: `node --test test/*.test.mjs` (pure helpers only; endpoints are not covered by automated tests).

## Privacy

No personal data stored. Observability is off. Cloudflare and PayPal still see what any host and payment
processor see; ReFix does not store it.

## Limits

ReFix is open source and runs on the player's PC: signatures stop forged or extended tokens, not someone who
edits the program. The admin token cache is per isolate (5 min), so a revoked GitHub token can work a few minutes.
