import assert from "node:assert/strict";
import test from "node:test";
import type { Request } from "express";
import { configureClientAddresses, DEFAULT_CLIENT_ADDRESS_CONFIG } from "./client-address.js";
import { AppError } from "./errors.js";
import { homeVerdict, isAway, parseHomeNetworks, requestIsAway } from "./home-network.js";

const refused = (input: unknown, entry?: string) => assert.throws(
  () => parseHomeNetworks(input),
  (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.messageKey, "err.homeNetworkInvalid");
    assert.equal(error.status, 400);
    if (entry !== undefined) assert.deepEqual(error.vars, { entry });
    return true;
  },
);

test("home networks are trimmed, normalized, de-duplicated and keep their order", () => {
  assert.deepEqual(
    parseHomeNetworks([
      " 100.101.42.9/16 ",
      "",
      " 192.0.2.7 ",
      "100.101.0.0/16",
      "2001:DB8:0:0::1",
      "::ffff:198.51.100.8",
    ]),
    ["100.101.0.0/16", "192.0.2.7/32", "2001:db8::1/128", "198.51.100.8/32"],
  );
  assert.deepEqual(parseHomeNetworks([]), []);
  assert.deepEqual(parseHomeNetworks(["", "   "]), []);
});

test("home networks refuse unusable ranges and inputs with more than 64 entries", () => {
  for (const [entry, input] of [
    ["10.0.0.0/0", ["10.0.0.0/0"]],
    ["::/0", ["::/0"]],
    ["::/1", ["::/1"]],
    ["::ffff:192.0.2.0/95", ["::ffff:192.0.2.0/95"]],
    ["::ffff:0:0/96", ["::ffff:0:0/96"]],
    ["not-an-address", ["not-an-address"]],
    ["*", ["*"]],
    ["10.0.0.1/33", ["10.0.0.1/33"]],
  ] as const) {
    refused(input, entry);
  }
  refused("100.101.0.0/16");
  refused([42], "42");
  refused(Array.from({ length: 65 }, (_value, index) => `203.0.113.${index + 1}`), "more than 64 entries");
  assert.equal(parseHomeNetworks(Array.from({ length: 64 }, (_value, index) => `203.0.113.${index + 1}`)).length, 64);
});

test("private, loopback, link-local, ULA and mapped private addresses are home", () => {
  for (const address of [
    "10.2.3.4",
    "172.31.1.1",
    "192.168.1.20",
    "127.0.0.1",
    "169.254.1.2",
    "::1",
    "fe80::1",
    "fd00::1",
    "fc00::1",
    "::ffff:192.168.1.2",
  ]) {
    assert.equal(homeVerdict(address, []), "home", address);
    assert.equal(isAway(address, []), false, address);
  }
});

test("configured ranges add home addresses without making all carrier-grade NAT home", () => {
  assert.equal(homeVerdict("100.64.12.3", []), "away");
  assert.equal(homeVerdict("100.64.12.3", ["100.64.0.0/16"]), "home");
  assert.equal(homeVerdict("100.65.12.3", ["100.64.0.0/16"]), "away");
  assert.equal(homeVerdict("203.0.113.9", ["203.0.113.0/24"]), "home");
  assert.equal(homeVerdict("::ffff:203.0.113.9", ["203.0.113.0/24"]), "home");
  assert.equal(homeVerdict("2001:db8::10", ["2001:db8::/32"]), "home");
});

test("an absent or unparsable address is unknown and counts as away", () => {
  for (const address of [undefined, "", "not-an-address", "300.1.1.1"]) {
    assert.equal(homeVerdict(address, ["203.0.113.0/24"]), "unknown", String(address));
    assert.equal(isAway(address, ["203.0.113.0/24"]), true, String(address));
  }
  assert.equal(homeVerdict("203.0.113.9", []), "away");
  assert.equal(isAway("203.0.113.9", []), true);
});

test("a request is away unless its resolved address is private or a listed home range", () => {
  const request = (peer: string) => ({
    socket: { remoteAddress: peer },
    headers: {},
  }) as unknown as Request;
  const store = (homeNetworks?: string[]) => ({ settings: () => ({ homeNetworks }) });

  configureClientAddresses(DEFAULT_CLIENT_ADDRESS_CONFIG);
  assert.equal(requestIsAway(request("192.168.1.20"), store()), false);
  assert.equal(requestIsAway(request("203.0.113.9"), store(["203.0.113.0/24"])), false);
  assert.equal(requestIsAway(request("203.0.113.9"), store()), true);
  assert.equal(requestIsAway(request("not-an-address"), store(["203.0.113.0/24"])), true);
});
