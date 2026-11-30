import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { setDnsLookup, setFetchTransport } from "../security.js";
import {
  checkedNotificationLookup,
  notificationFetch,
  type DnsLookupSeam,
} from "./outbound.js";

const answer = (address: string): DnsLookupSeam =>
  (_hostname, options, callback) => {
    if (options.all) callback(null, [{ address, family: 4 }]);
    else callback(null, address, 4);
  };

test("a LAN answer is admitted only when allowLan is true", async () => {
  const checked = checkedNotificationLookup(answer("192.168.1.20"));
  const result = await new Promise<{ address?: string; error?: Error }>((resolve) => {
    checked("lan.test", {}, (error, address) => {
      resolve({
        ...(typeof address === "string" ? { address } : {}),
        ...(error ? { error } : {}),
      });
    });
  });
  assert.deepEqual(result, { address: "192.168.1.20" });
});

test("the non-LAN path refuses a private answer", async (t) => {
  setDnsLookup(answer("192.168.1.20"));
  t.after(() => setDnsLookup());
  await assert.rejects(
    notificationFetch("http://lan.test/", {}, { allowLan: false, timeoutMs: 1_000 }),
    (error: { messageKey?: string }) => {
      assert.equal(error.messageKey, "err.privateAddon");
      return true;
    },
  );
});

test("loopback stays refused even with allowLan and never opens a request", async (t) => {
  const hits: string[] = [];
  const server = createServer((request, response) => {
    hits.push(request.url ?? "");
    response.end("unexpected");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const { port } = server.address() as AddressInfo;

  await assert.rejects(
    notificationFetch(`http://loopback.test:${port}/`, {}, { allowLan: true, lookup: answer("127.0.0.1"), timeoutMs: 1_000 }),
  );
  assert.deepEqual(hits, []);
});

test("credentials in the URL are refused before a lookup", async () => {
  let lookups = 0;
  await assert.rejects(
    notificationFetch("https://user:password@ntfy.test/", {}, {
      allowLan: true,
      lookup: (_hostname, _options, callback) => {
        lookups += 1;
        callback(null, "93.184.216.34", 4);
      },
    }),
  );
  assert.equal(lookups, 0);
});

test("a redirect is not followed", async (t) => {
  setDnsLookup(answer("93.184.216.34"));
  t.after(() => setDnsLookup());
  let calls = 0;
  let canceled = 0;
  setFetchTransport(async (_url, init) => {
    calls += 1;
    assert.equal(init.redirect, "manual");
    return new Response(new ReadableStream({ cancel() { canceled += 1; } }), {
      status: 302,
      headers: { location: "https://elsewhere.test/" },
    });
  });
  t.after(() => setFetchTransport());

  await assert.rejects(notificationFetch("https://ntfy.test/start", {}, { allowLan: false }));
  assert.equal(calls, 1);
  assert.equal(canceled, 1);
});
