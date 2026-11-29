import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  base32Decode, base32Encode, hashRecoveryCode, matchRecoveryCode, newRecoveryCodes, newTotpSecret,
  normalizeRecoveryCode, secretTag, SignInChallenges, totpAt, totpCounter, verifyTotp,
} from "./totp.js";

const RFC_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

test("TOTP matches the RFC 6238 SHA-1 vectors", () => {
  const vectors: Array<[number, string]> = [
    [59, "287082"],
    [1111111109, "081804"],
    [1111111111, "050471"],
    [1234567890, "005924"],
    [2000000000, "279037"],
    [20000000000, "353130"],
  ];
  for (const [seconds, expected] of vectors) {
    assert.equal(totpAt(RFC_SECRET, totpCounter(seconds * 1000)), expected, String(seconds));
  }
});

test("Base32 round trips and accepts the input forms authenticator keys use", () => {
  const bytes = randomBytes(20);
  assert.deepEqual(base32Decode(base32Encode(bytes)), bytes);
  const encoded = base32Encode(Buffer.from("12345678901234567890", "ascii"));
  assert.equal(encoded, RFC_SECRET);
  assert.deepEqual(base32Decode(` ${encoded.toLowerCase().replace(/(.{4})/g, "$1 ")} `), Buffer.from("12345678901234567890"));
  assert.equal(newTotpSecret().length, 32);
  for (const invalid of ["1", "8", "0", encoded.slice(0, -1) + "!"]) {
    assert.throws(() => base32Decode(invalid), /Invalid Base32/);
  }
});

test("TOTP accepts one step of drift, refuses wider drift and never replays a step", () => {
  const now = 1_234_567_890_000;
  const current = totpCounter(now);
  assert.equal(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, current - 1), current - 2, now), current - 1);
  assert.equal(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, current), current - 1, now), current);
  assert.equal(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, current + 1), current, now), current + 1);
  assert.equal(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, current - 2), current - 3, now), undefined);
  assert.equal(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, current + 2), current + 1, now), undefined);
  assert.equal(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, current), current, now), undefined);
  assert.equal(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, current - 1), current, now), undefined);
  for (const code of ["12345", "1234567", "12a456", "", "１２３４５６"]) {
    assert.equal(verifyTotp(RFC_SECRET, code, -1, now), undefined, code);
  }
});

test("recovery codes have the documented shape and normalisation", () => {
  const codes = newRecoveryCodes();
  assert.equal(codes.length, 10);
  assert.equal(new Set(codes).size, 10);
  for (const code of codes) assert.match(code, /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{5}-[0-9ABCDEFGHJKMNPQRSTVWXYZ]{5}$/);
  assert.equal(normalizeRecoveryCode(" abcd-oil1 "), "ABCD0111");
  assert.equal(hashRecoveryCode("abcd-oil1"), hashRecoveryCode(" ABCD OIL1 "));
});

test("recovery matching reports the index and compares every entry", () => {
  const hashes = [hashRecoveryCode("AAAAA-AAAAA"), hashRecoveryCode("BBBBB-BBBBB"), hashRecoveryCode("CCCCC-CCCCC")];
  assert.equal(matchRecoveryCode(hashes, "bbbbb bbbbb"), 1);
  assert.equal(matchRecoveryCode(hashes, "DDDDD-DDDDD"), -1);
});

test("sign-in challenges round trip, reject tampering and expire", () => {
  let now = 1_000_000;
  const challenges = new SignInChallenges(() => now, 1000);
  const token = challenges.issue("usr_00000001", true, "account-secret");
  assert.deepEqual(challenges.read(token), {
    userId: "usr_00000001",
    remember: true,
    secretTag: secretTag("account-secret"),
    expiresAt: 1_001_000,
    id: challenges.read(token)!.id,
  });
  assert.equal(challenges.read(token.slice(0, -1) + (token.endsWith("A") ? "B" : "A")), undefined);
  now = 1_001_000;
  assert.equal(challenges.read(token), undefined);
});

test("a challenge is voided by its fifth failure and consumed after success", () => {
  const failures = new SignInChallenges(() => 1_000_000);
  const failed = failures.issue("usr_00000001", false, "secret");
  const id = failures.read(failed)!.id;
  assert.deepEqual([1, 2, 3, 4].map(() => failures.fail(id)), [false, false, false, false]);
  assert.equal(failures.fail(id), true);
  assert.equal(failures.read(failed), undefined);

  const consumed = failures.issue("usr_00000002", false, "secret");
  const consumedId = failures.read(consumed)!.id;
  failures.consume(consumedId);
  assert.equal(failures.read(consumed), undefined);
});

test("a challenge can be taken once, and not after its budget is spent", () => {
  const challenges = new SignInChallenges();
  const first = challenges.read(challenges.issue("usr_00000001", true, "secret"))!;
  assert.equal(challenges.take(first.id), true);
  assert.equal(challenges.take(first.id), false);
  const second = challenges.read(challenges.issue("usr_00000001", true, "secret"))!;
  for (let attempt = 0; attempt < 5; attempt += 1) challenges.fail(second.id);
  assert.equal(challenges.take(second.id), false);
});
