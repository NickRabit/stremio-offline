import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Request } from "express";
import {
  canonicalAddress,
  clientAddress,
  clientAddressKey,
  clientAddressLabel,
  ClientAddressConfigError,
  configureClientAddresses,
  DEFAULT_CLIENT_ADDRESS_CONFIG,
  isTrustedProxy,
  parseClientAddressConfig,
  resolveClientAddress,
  type ClientAddressConfig,
} from "./client-address.js";

const config = (trusted: string[], header: ClientAddressConfig["header"] = "x-forwarded-for"): ClientAddressConfig =>
  ({ trusted, header });

afterEach(() => configureClientAddresses(DEFAULT_CLIENT_ADDRESS_CONFIG));

test("canonicalAddress normalizes mapped IPv4, compressed IPv6 and zones", () => {
  assert.equal(canonicalAddress("::ffff:1.2.3.4"), "1.2.3.4");
  assert.equal(canonicalAddress("::FFFF:102:304"), "1.2.3.4");
  assert.equal(canonicalAddress("2001:DB8:0:0:0:0:0:1"), "2001:db8::1");
  assert.equal(canonicalAddress("fe80::1%eth0"), "fe80::1");
  assert.equal(canonicalAddress("1.2.3.4:80"), undefined);
  assert.equal(canonicalAddress("01.2.3.4"), undefined);
  assert.equal(canonicalAddress("256.1.1.1"), undefined);
});

test("parseClientAddressConfig still drops an IPv6 zone from a trusted proxy", () => {
  assert.deepEqual(parseClientAddressConfig({ TRUST_PROXY: "fe80::1%eth0, fe80::1%eth0/64" }).trusted, ["fe80::1/128", "fe80::/64"]);
  assert.throws(() => parseClientAddressConfig({ TRUST_PROXY: "10.0.0.1%eth0" }), /TRUST_PROXY/);
});

test("parseClientAddressConfig canonicalizes accepted proxies and ignores empty entries", () => {
  const parsed = parseClientAddressConfig({
    TRUST_PROXY: " 127.0.0.1, 10.1.2.3/8, fd00:0:0:0::/8, 2001:db8:1::5/32, ::ffff:192.0.2.1/128, , ",
    TRUST_PROXY_HEADER: "CF-CONNECTING-IP",
  });
  assert.deepEqual(parsed, {
    trusted: ["127.0.0.1/32", "10.0.0.0/8", "fd00::/8", "2001:db8::/32", "192.0.2.1/32"],
    header: "cf-connecting-ip",
  });
  assert.deepEqual(parseClientAddressConfig({ TRUST_PROXY: " , " }), DEFAULT_CLIENT_ADDRESS_CONFIG);
  assert.equal(parseClientAddressConfig({ TRUST_PROXY_HEADER: "" }).header, "x-forwarded-for");
  assert.equal(parseClientAddressConfig({ TRUST_PROXY_HEADER: "X-Forwarded-For" }).header, "x-forwarded-for");
});

test("parseClientAddressConfig rejects blanket trust, hop counts and malformed entries", () => {
  for (const entry of [
    "*", "true", "1", "2", "0.0.0.0/0", "::/0", "10.0.0.0/33",
    "300.1.1.1", "fe80::1/129", "abc", "all", "yes", "::ffff:192.0.2.0/95",
  ]) {
    assert.throws(
      () => parseClientAddressConfig({ TRUST_PROXY: entry }),
      (error: Error) => error.message.includes("TRUST_PROXY") && error.message.includes(entry),
      entry,
    );
  }
});

test("parseClientAddressConfig validates the header mode", () => {
  assert.throws(
    () => parseClientAddressConfig({ TRUST_PROXY_HEADER: "cf-connecting-ip" }),
    /TRUST_PROXY_HEADER.*TRUST_PROXY/,
  );
  assert.throws(
    () => parseClientAddressConfig({ TRUST_PROXY: "127.0.0.1", TRUST_PROXY_HEADER: "forwarded" }),
    (error: Error) => error.message.includes("TRUST_PROXY_HEADER") && error.message.includes("forwarded"),
  );
});

test("resolveClientAddress trusts nobody by default", () => {
  assert.deepEqual(
    resolveClientAddress({ peer: "127.0.0.1", forwardedFor: "203.0.113.9" }),
    { resolved: true, address: "127.0.0.1" },
  );
});

test("resolveClientAddress walks X-Forwarded-For from the trusted edge", () => {
  const trusted = config(["127.0.0.1/32"]);
  assert.deepEqual(
    resolveClientAddress({ peer: "127.0.0.1", forwardedFor: "198.51.100.7, 203.0.113.9" }, trusted),
    { resolved: true, address: "203.0.113.9" },
  );
  assert.deepEqual(
    resolveClientAddress(
      { peer: "127.0.0.1", forwardedFor: "198.51.100.7, 203.0.113.9" },
      config(["127.0.0.1/32", "203.0.113.0/24"]),
    ),
    { resolved: true, address: "198.51.100.7" },
  );
  assert.deepEqual(
    resolveClientAddress({ peer: "127.0.0.1", forwardedFor: "garbage, 203.0.113.9" }, trusted),
    { resolved: true, address: "203.0.113.9" },
  );
  assert.deepEqual(
    resolveClientAddress({ peer: "127.0.0.1", forwardedFor: "203.0.113.9, garbage" }, trusted),
    { resolved: false, peer: "127.0.0.1" },
  );
  assert.deepEqual(
    resolveClientAddress({ peer: "127.0.0.1", forwardedFor: "127.0.0.1" }, trusted),
    { resolved: false, peer: "127.0.0.1" },
  );
  assert.deepEqual(
    resolveClientAddress({ peer: "127.0.0.1" }, trusted),
    { resolved: false, peer: "127.0.0.1" },
  );
});

test("resolveClientAddress accepts arrays, multiple lines and ports", () => {
  const trusted = config(["127.0.0.1/32"]);
  assert.deepEqual(
    resolveClientAddress({ peer: "127.0.0.1", forwardedFor: ["198.51.100.7", "203.0.113.9"] }, trusted),
    { resolved: true, address: "203.0.113.9" },
  );
  assert.deepEqual(
    resolveClientAddress({ peer: "127.0.0.1", forwardedFor: "1.2.3.4:5678" }, trusted),
    { resolved: true, address: "1.2.3.4" },
  );
  assert.deepEqual(
    resolveClientAddress({ peer: "127.0.0.1", forwardedFor: "[2001:db8::7]:443" }, trusted),
    { resolved: true, address: "2001:db8::7" },
  );
});

test("resolveClientAddress canonicalizes IPv6 peers and proxy chains", () => {
  const trusted = config(["2001:db8::1/128", "2001:db8::/32"]);
  assert.deepEqual(
    resolveClientAddress(
      { peer: "2001:DB8:0:0:0:0:0:1%eth0", forwardedFor: "2001:DB9::8, 2001:db8::2" },
      trusted,
    ),
    { resolved: true, address: "2001:db9::8" },
  );
});

test("resolveClientAddress skips a configured proxy instead of returning it", () => {
  assert.deepEqual(
    resolveClientAddress(
      { peer: "127.0.0.1", forwardedFor: "198.51.100.7, 203.0.113.9" },
      config(["127.0.0.1/32", "203.0.113.9/32"]),
    ),
    { resolved: true, address: "198.51.100.7" },
  );
});

test("resolveClientAddress matches a mapped IPv4 peer against an IPv4 proxy", () => {
  assert.deepEqual(
    resolveClientAddress(
      { peer: "::ffff:127.0.0.1", forwardedFor: "203.0.113.9" },
      config(["127.0.0.1/32"]),
    ),
    { resolved: true, address: "203.0.113.9" },
  );
});

test("resolveClientAddress reads only CF-Connecting-IP in Cloudflare mode", () => {
  const trusted = config(["127.0.0.1/32"], "cf-connecting-ip");
  assert.deepEqual(
    resolveClientAddress({ peer: "127.0.0.1", cfConnectingIp: "203.0.113.9", forwardedFor: "198.51.100.7" }, trusted),
    { resolved: true, address: "203.0.113.9" },
  );
  assert.deepEqual(
    resolveClientAddress({ peer: "198.51.100.7", cfConnectingIp: "203.0.113.9" }, trusted),
    { resolved: true, address: "198.51.100.7" },
  );
  assert.deepEqual(
    resolveClientAddress({ peer: "127.0.0.1", forwardedFor: "203.0.113.9" }, trusted),
    { resolved: false, peer: "127.0.0.1" },
  );
  for (const cfConnectingIp of [undefined, ["203.0.113.9", "198.51.100.7"], "203.0.113.9, 198.51.100.7", "garbage", "127.0.0.1"]) {
    assert.deepEqual(
      resolveClientAddress({ peer: "127.0.0.1", cfConnectingIp }, trusted),
      { resolved: false, peer: "127.0.0.1" },
      String(cfConnectingIp),
    );
  }
});

test("unresolved addresses have a stable key and a log label that cannot collide", () => {
  const unresolved = resolveClientAddress({ peer: "not-an-ip", forwardedFor: "203.0.113.9" });
  assert.deepEqual(unresolved, { resolved: false, peer: "unknown" });
  assert.equal(clientAddressKey(unresolved), "unresolved:unknown");
  assert.equal(clientAddressLabel(unresolved), "unresolved");
  assert.equal(clientAddressKey({ resolved: true, address: "203.0.113.9" }), "203.0.113.9");
  assert.equal(clientAddressLabel({ resolved: true, address: "203.0.113.9" }), "203.0.113.9");
});

test("isTrustedProxy reads the installed config after it changes", () => {
  configureClientAddresses(config(["127.0.0.1/32"]));
  assert.equal(isTrustedProxy("127.0.0.1"), true);
  assert.equal(isTrustedProxy("10.0.0.1"), false);
  configureClientAddresses(config(["10.0.0.0/8"]));
  assert.equal(isTrustedProxy("127.0.0.1"), false);
  assert.equal(isTrustedProxy("10.2.3.4"), true);
});

test("clientAddress resolves once per request", () => {
  const request = {
    socket: { remoteAddress: "127.0.0.1" },
    headers: { "x-forwarded-for": "203.0.113.9" },
  } as unknown as Request;
  assert.deepEqual(clientAddress(request), { resolved: true, address: "127.0.0.1" });
  configureClientAddresses(config(["127.0.0.1/32"]));
  assert.deepEqual(clientAddress(request), { resolved: true, address: "127.0.0.1" });
  assert.deepEqual(clientAddress({
    socket: { remoteAddress: "127.0.0.1" },
    headers: { "x-forwarded-for": "203.0.113.9" },
  } as unknown as Request), { resolved: true, address: "203.0.113.9" });
});

test("parseClientAddressConfig refuses an IPv6 range that covers the mapped IPv4 space", () => {
  for (const entry of ["::/1", "::/64", "::1/64", "::/80", "::/96"]) {
    if (entry === "::/96") {
      assert.deepEqual(parseClientAddressConfig({ TRUST_PROXY: entry }).trusted, ["::/96"]);
      continue;
    }
    assert.throws(() => parseClientAddressConfig({ TRUST_PROXY: entry }), ClientAddressConfigError, entry);
  }
  assert.deepEqual(parseClientAddressConfig({ TRUST_PROXY: "fd00::/8,2001:db8::/32" }).trusted, ["fd00::/8", "2001:db8::/32"]);
});
