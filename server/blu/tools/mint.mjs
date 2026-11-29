// A code given by hand (gift, other payment method): prints it and the SQL that registers it.
// Usage: node mint.mjs   then run the SQL with: npx wrangler d1 execute refix-blu --remote --command "<sql>"
import { randomBytes } from "node:crypto";
import { codeFor, sha256 } from "../src/worker.js";

const code = await codeFor("gift-" + randomBytes(16).toString("hex"), randomBytes(32).toString("hex"));
console.log("code: " + code);
console.log(`sql:  INSERT INTO licences (code_hash) VALUES ('${await sha256(code)}')`);
