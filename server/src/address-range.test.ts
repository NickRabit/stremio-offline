import assert from "node:assert/strict";
import test from "node:test";
import {
  formatAddressRange,
  hostRange,
  isPrivateAddress,
  lockSource,
  parseAddressRange,
  rangeContains,
  rangesOverlap,
} from "./address-range.js";

test("address ranges are normalized and masked", () => {
  assert.deepEqual(parseAddressRange("10.1.2.3/8"), { family: 4, network: "10.0.0.0", prefix: 8 });
  assert.deepEqual(parseAddressRange("::ffff:10.0.0.0/104"), { family: 4, network: "10.0.0.0", prefix: 8 });
  assert.deepEqual(parseAddressRange("2001:DB8::1/32"), { family: 6, network: "2001:db8::", prefix: 32 });
  assert.deepEqual(parseAddressRange("203.0.113.5"), { family: 4, network: "203.0.113.5", prefix: 32 });
  assert.equal(formatAddressRange(hostRange("2001:db8::1")), "2001:db8::1/128");
});

test("invalid ranges, zones, ports and blank prefixes are rejected", () => {
  for (const value of ["", "0.0.0.0/0", "::/0", "10.0.0.1/", "10.0.0.1/x", "10.0.0.1/33", "::1/129", "fe80::1%eth0/64", "10.0.0.1:80", "::ffff:10.0.0.0/95"]) {
    assert.equal(parseAddressRange(value), undefined, value);
  }
});

test("range membership and overlap never cross families", () => {
  const privateV4 = parseAddressRange("10.0.0.0/8")!;
  const allV6 = parseAddressRange("::/1")!;
  assert.equal(rangeContains(privateV4, "10.2.3.4"), true);
  assert.equal(rangeContains(privateV4, "::ffff:10.2.3.4"), true);
  assert.equal(rangeContains(allV6, "10.2.3.4"), false);
  assert.equal(rangesOverlap(privateV4, allV6), false);
  assert.equal(rangesOverlap(parseAddressRange("10.0.0.0/9")!, parseAddressRange("10.128.0.0/9")!), false);
  assert.equal(rangesOverlap(parseAddressRange("10.0.0.0/8")!, parseAddressRange("10.128.0.0/9")!), true);
});

test("lock sources and the fixed private address set use their specified forms", () => {
  assert.equal(lockSource("2001:db8:1:2:3::9"), "2001:db8:1:2::/64");
  assert.equal(lockSource("203.0.113.5"), "203.0.113.5");
  for (const value of ["127.1.2.3", "10.2.3.4", "172.31.1.1", "192.168.2.3", "169.254.1.2", "::1", "fd00::1", "fe80::1"]) {
    assert.equal(isPrivateAddress(value), true, value);
  }
  assert.equal(isPrivateAddress("203.0.113.5"), false);
});
