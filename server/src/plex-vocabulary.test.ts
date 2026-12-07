import assert from "node:assert/strict";
import { test } from "node:test";
import { createMediaServerTransport, createMediaServerTransportFor, type MediaServerFetch } from "./media-server-security.js";
import { plexTvVocabulary, plexVocabulary } from "./plex-vocabulary.js";

const host = "192-168-1-5.0123456789abcdef0123456789abcdef.plex.direct";
const lookupAll = async () => [{ address: "93.184.216.34", family: 4 }];

test("Plex identity refuses a token and owner operations carry the fixed headers", async () => {
  const requests: Array<{ url: string; headers: Headers }> = [];
  const fetch: MediaServerFetch = async (url, init) => {
    requests.push({ url, headers: new Headers(init.headers) });
    return new Response(JSON.stringify({ MediaContainer: {} }), { headers: { "content-type": "application/json" } });
  };
  const transport = createMediaServerTransport(
    { baseUrl: `https://${host}:32400`, allowLan: false, allowLoopback: false, deviceId: "mconn_client" },
    { lookupAll, fetch },
    plexVocabulary,
  );
  await assert.rejects(transport.requestJson("identity", {}, "secret"), { code: "invalid-input" });
  await transport.requestJson("identity", {});
  await transport.requestJson("ownerProbe", {}, "server-token");
  await transport.requestJson("sections", {}, "server-token");
  assert.equal(requests[0]!.url, `https://${host}:32400/identity`);
  for (const request of requests) {
    assert.equal(request.headers.get("accept"), "application/json");
    assert.equal(request.headers.get("x-plex-product"), "Stremio Offline");
    assert.equal(request.headers.get("x-plex-client-identifier"), "mconn_client");
    assert.equal(request.headers.get("x-plex-platform"), "Node");
    assert.equal(request.headers.get("x-plex-device"), "Server");
  }
  assert.equal(requests[0]!.headers.get("x-plex-token"), null);
  assert.equal(requests[1]!.headers.get("x-plex-token"), "server-token");
  assert.equal(requests[2]!.headers.get("x-plex-token"), "server-token");
  await transport.close();
});

test("the Plex factory refuses non-direct and insecure addresses", () => {
  for (const baseUrl of ["https://media.example", "http://192-168-1-5.0123456789abcdef0123456789abcdef.plex.direct:32400"]) {
    assert.throws(
      () => createMediaServerTransportFor("plex", { baseUrl, allowLan: false, allowLoopback: false }),
      { code: "invalid-input" },
    );
  }
});

test("Plex original, artwork and asset requests are explicitly unsupported", async () => {
  const transport = createMediaServerTransport(
    { baseUrl: `https://${host}:32400`, allowLan: false, allowLoopback: false },
    { lookupAll, fetch: async () => { throw new Error("network must not be reached"); } },
    plexVocabulary,
  );
  await assert.rejects(transport.requestOriginal({ itemId: "1", mediaSourceId: "2", method: "GET" }, "token"), { code: "unavailable" });
  await assert.rejects(transport.requestArtwork({ target: { kind: "item", id: "1" }, imageType: "Primary" }, "token"), { code: "unavailable" });
  await assert.rejects(transport.requestAsset({ kind: "subtitle", itemId: "1", mediaSourceId: "2", index: 0 }, "token"), { code: "unavailable" });
  await transport.close();
});

test("the plex.tv vocabulary uses only fixed hosts and creates a strong PIN with POST", async () => {
  const requests: Array<{ method: string; url: string; body: string; headers: Headers }> = [];
  const transport = createMediaServerTransport(
    { baseUrl: "https://plex.tv", allowLan: false, allowLoopback: false, deviceId: "mconn_pin" },
    {
      lookupAll,
      fetch: async (url, init) => {
        requests.push({ method: String(init.method), url, body: String(init.body ?? ""), headers: new Headers(init.headers) });
        return new Response(JSON.stringify({ id: 1, code: "code", expiresIn: 60 }), { headers: { "content-type": "application/json" } });
      },
    },
    plexTvVocabulary,
  );
  await transport.requestJson("createPin", { clientId: "mconn_pin" });
  assert.equal(requests[0]!.method, "POST");
  assert.equal(requests[0]!.url, "https://plex.tv/api/v2/pins?strong=true");
  assert.equal(requests[0]!.headers.get("x-plex-client-identifier"), "mconn_pin");
  assert.equal(requests[0]!.body, "");
  await transport.close();
});
