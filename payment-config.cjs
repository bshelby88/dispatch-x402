"use strict";

const EVM_ADDRESS = /^0x[a-fA-F0-9]{40}$/;

// Canonical fleet treasury (Base mainnet) — Royal Agentic Enterprises.
// Lingua-hardening pattern (POWER-PACK-BUY-1 / ROYALRUBY-BUY-1, 2026-09-15):
// a valid-but-wrong X402_PAY_TO silently misroutes every sale, so production
// boot now fails closed unless the recipient IS the canonical treasury.
// 2026-10-07 CORRECTION: this constant held the PAYER address, not the treasury —
// so the "fail closed" rule actually forced every sale to the payer wallet and
// rejected the treasury.
// 2026-12-24 CORRECTION: the canonical treasury is 0x9b8a27e0…f72f (Base mainnet).
// The previously noted 0x7861db4e…1393 is RETIRED and must not appear in live config.
const CANONICAL_TREASURY = "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f";

function resolveProductionRecipient(env = process.env) {
  const recipient = env.X402_PAY_TO;
  if (typeof recipient !== "string" || !EVM_ADDRESS.test(recipient)) {
    throw new Error("X402_PAY_TO must be an explicitly configured valid EVM address");
  }
  if (recipient.toLowerCase() !== CANONICAL_TREASURY.toLowerCase()) {
    throw new Error(
      `X402_PAY_TO must be the canonical fleet treasury ${CANONICAL_TREASURY} (got ${recipient})`
    );
  }
  return recipient;
}

module.exports = { resolveProductionRecipient, CANONICAL_TREASURY };
