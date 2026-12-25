"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { CANONICAL_TREASURY } = require("../payment-config.cjs");
const { depositMessage } = require("../telegram-gateway.cjs");

const TWIN = "0x9b8a2786a3df7a7837ccfc4e792e9eb90a36f72f";
const RETIRED = "0x7861db4e";
const ROOT = path.join(__dirname, "..");

function sourceFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "tests") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (/\.(c?js|json|toml|txt|md)$/.test(entry.name)) out.push(full);
  }
  return out;
}

test("deposit instructions name the canonical treasury", () => {
  const msg = depositMessage();
  assert.ok(msg.includes(CANONICAL_TREASURY));
  assert.equal(CANONICAL_TREASURY, "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f");
});

test("deposit instructions never name the twin look-alike or the retired treasury", () => {
  const msg = depositMessage().toLowerCase();
  assert.ok(!msg.includes(TWIN.toLowerCase()), "deposit message contains the twin address");
  assert.ok(!msg.includes(RETIRED.toLowerCase()), "deposit message contains the retired treasury");
});

test("no runtime source file hard-codes the twin look-alike or the retired treasury", () => {
  const offenders = [];
  for (const file of sourceFiles(ROOT)) {
    const text = fs.readFileSync(file, "utf8");
    const lower = text.toLowerCase();
    // payment-config.cjs documents the retired address in a comment only; allow it there.
    const isPaymentConfig = path.basename(file) === "payment-config.cjs";
    if (lower.includes(TWIN.toLowerCase())) offenders.push(`${path.relative(ROOT, file)}: twin address`);
    if (!isPaymentConfig && lower.includes(RETIRED.toLowerCase())) {
      offenders.push(`${path.relative(ROOT, file)}: retired treasury`);
    }
  }
  assert.deepEqual(offenders, []);
});
