# ReFix BLU server

Cloudflare Worker + D1. Sells a one-year code for 5 USD (PayPal) and signs the licence that binds it to one PC.
The overlay checks that licence offline with the public key in `src/overlay/blu_keys.h` of the ReFix repository.

## Deploy (once)

Run inside this folder.

1. `npx wrangler login`
2. `npx wrangler d1 create refix-blu`, then paste the id in `wrangler.jsonc`.
3. `npx wrangler d1 execute refix-blu --remote --file schema.sql`
4. At developer.paypal.com create an app (start with Sandbox) and set the secrets:
   - `npx wrangler secret put PAYPAL_CLIENT_ID`
   - `npx wrangler secret put PAYPAL_SECRET`
   - `npx wrangler secret put BLU_PRIVATE_JWK` (contents of `blu_private.jwk`)
   - `npx wrangler secret put BLU_CODE_KEY` (contents of `blu_code_key.txt`)
5. `npx wrangler deploy`. If the address is not `refix-blu.coronitaa.workers.dev`, change it in `blu/blu.js`,
   in the CSP of `blu/index.html` and in `src/overlay/blu_keys.h` (then rebuild ReFix).
6. Buy once with a Sandbox account, activate in a game, then set `PAYPAL_API` to `https://api-m.paypal.com`
   with the Live credentials, deploy again and only then publish the website changes.

The signing keys are outside git (made with `node tools/keygen.mjs <folder>`). Keep a backup: losing the private
key means new licences need a new ReFix build; leaking it lets anyone create licences. Never regenerate
`BLU_CODE_KEY` while orders may still be collected.

## Day to day

- Gift a code: `node tools/mint.mjs`, then run the SQL it prints with `wrangler d1 execute --remote --command`.
- Refund or chargeback: `UPDATE licences SET revoked = 1 WHERE code_hash = '<sha256 of the code>'`. This stops new
  activations and moves; a licence already on a PC keeps working until it ends, because the overlay never phones home.
- A buyer lost the code: it can be shown again in the same browser they bought with.
- Tests: `node --test test/*.test.mjs`

## Privacy

The database holds code hashes, device hashes and dates. Observability is off, so the Worker keeps no request logs.
Cloudflare and PayPal still see what any host and payment processor see; ReFix does not store it.

## What this does not protect against

ReFix is open source and runs on the player's PC. Signatures stop forged, shared or extended licences; they do not
stop someone who edits the program and rebuilds it.
