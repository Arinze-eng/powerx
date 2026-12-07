// Step 2 of the auth interop check: node verifies python's output, then emits
// its own hash and sealed code for python to verify in step 3.
//
//   node tests/auth_interop_node.cjs /tmp/py1.json <keys.json> > /tmp/node.json
const { scrypt, randomBytes, createCipheriv, createDecipheriv, hkdfSync } = require("node:crypto");
const { promisify } = require("node:util");
const fs = require("fs");

const scryptAsync = promisify(scrypt);
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const PASSWORD = "correct horse battery staple";
const CODE = "ABCDEFGHJKLMNP234567";

const py = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const keys = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));

// --- the ReceiptGuard primitives, copied from packages/web/src/api ---
function encryptionKey() {
  const raw = (keys.RECOVERY_CODE_KEY || "").trim();
  if (raw) return /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  return Buffer.from(hkdfSync("sha256", keys.JWT_SECRET || "dev-only-insecure-secret", "receiptguard", "recovery-code-v1", 32));
}
function seal(code, key) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([c.update(code, "utf8"), c.final()]);
  return ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"), data.toString("base64")].join(".");
}
const verifyPw = async (pw, stored) => {
  const parts = stored.split(":");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltHex, keyHex] = parts;
  const expected = Buffer.from(keyHex, "hex");
  const actual = await scryptAsync(pw, Buffer.from(saltHex, "hex"), expected.length, {
    N: Number(n), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem,
  });
  return actual.equals(expected);
};
const open = (sealed, key) => {
  const p = sealed.split(".");
  if (p.length !== 4 || p[0] !== "v1") return null;
  try {
    const d = createDecipheriv("aes-256-gcm", key, Buffer.from(p[1], "base64"));
    d.setAuthTag(Buffer.from(p[2], "base64"));
    return Buffer.concat([d.update(Buffer.from(p[3], "base64")), d.final()]).toString("utf8");
  } catch { return null; }
};

(async () => {
  const key = encryptionKey();
  let pass = 0, fail = 0;
  const ok = (l, c) => { console.error((c ? "  PASS  " : "  FAIL  ") + l); c ? pass++ : fail++; };

  console.error("\nStep 2 — node verifying python:");
  ok("python hash has the stored shape", /^scrypt:16384:8:1:[0-9a-f]{32}:[0-9a-f]{128}$/.test(py.hash));
  ok("node verifies python's password hash", await verifyPw(PASSWORD, py.hash));
  ok("node rejects wrong password on it", !(await verifyPw("wrong password", py.hash)));
  ok("node opens python's sealed code", open(py.sealed, key) === CODE);
  ok("python JWT is 3-part b64url", py.token_parts.length === 3 && !py.token_parts.some((s) => s.includes("=")));

  const salt = randomBytes(16);
  const nk = await scryptAsync(PASSWORD, salt, 64, SCRYPT);
  const out = {
    node_hash: `scrypt:16384:8:1:${salt.toString("hex")}:${nk.toString("hex")}`,
    node_sealed: seal(CODE, key),
    py_sealed_roundtrip: py.sealed,
    py_token_parts: py.token_parts,
    // A seal made with a different key must be rejected by both sides.
    foreign_sealed: seal(CODE, randomBytes(32)),
  };
  fs.writeFileSync(1, JSON.stringify(out));
  console.error(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();