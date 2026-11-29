// Manual membership (gift, other payment method) without the admin page: prints the code once and the SQL that registers it.
// Usage: CODE_KEY=<your CODE_KEY> node mint.mjs [days=365]
//   then: npx wrangler d1 execute refix-blu --remote --command "<sql>"
import { hashCode, makeCode } from "../src/worker.js";

if (!process.env.CODE_KEY) throw new Error("set CODE_KEY (same value as the Worker secret)");
const days = Number(process.argv[2] ?? 365);
const now = Math.floor(Date.now() / 1000);
const code = makeCode();
console.log("code: " + code);
console.log(`sql:  INSERT INTO licences (code_hash, expires, created, source) VALUES ('${await hashCode(process.env, code)}', ${now + days * 86400}, ${now}, 'manual')`);
