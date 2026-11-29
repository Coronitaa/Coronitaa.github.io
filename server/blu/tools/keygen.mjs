// Creates the signing key pair and the code key. Usage: node keygen.mjs <private-folder-outside-git>
// Writes the secrets there and prints the public key as the C++ array for src/overlay/blu_keys.h.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

const dir = process.argv[2];
if (!dir) throw new Error("usage: node keygen.mjs <folder>");
const file = join(dir, "blu_private.jwk");
if (existsSync(file)) throw new Error(file + " already exists: replacing it would invalidate every licence");
mkdirSync(dir, { recursive: true });
const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
writeFileSync(file, JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey)));
writeFileSync(join(dir, "blu_code_key.txt"), randomBytes(32).toString("hex"));
const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)).slice(1);   // drop the 0x04 prefix
console.log([...raw].map((b) => "0x" + b.toString(16).padStart(2, "0")).join(", "));
