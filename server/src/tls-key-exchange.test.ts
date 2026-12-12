import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

const PQ_GROUP = "X25519MLKEM768";
const psk = Buffer.alloc(32, 7);

interface Outcome { group?: string; serverError?: string; clientError?: string }

/** A TLS 1.3 handshake over loopback, authenticated by a pre-shared key so the test needs no
 *  certificate. The server accepts only the groups it is given; the client uses the caller's
 *  groups, by default Node's own, which every outgoing request of the server inherits. */
async function handshake(serverGroups: string, clientGroups?: string): Promise<Outcome> {
  // honorCipherOrder off: the server follows the client's group preference, so the test sees
  // which group the client prefers, not only which ones it supports.
  const outcome: Outcome = {};
  const server = tls.createServer(
    { minVersion: "TLSv1.3", ecdhCurve: serverGroups, honorCipherOrder: false, ciphers: "TLS_AES_128_GCM_SHA256", pskCallback: () => psk },
    (socket) => socket.end(),
  );
  server.on("tlsClientError", (error: NodeJS.ErrnoException) => { outcome.serverError = error.code; });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const client = tls.connect({
      host: "127.0.0.1",
      port: (server.address() as AddressInfo).port,
      minVersion: "TLSv1.3",
      ...(clientGroups ? { ecdhCurve: clientGroups } : {}),
      checkServerIdentity: () => undefined,
      pskCallback: () => ({ psk, identity: "key-exchange-test" }),
    });
    await new Promise<void>((resolve) => {
      client.once("secureConnect", () => {
        outcome.group = (client.getEphemeralKeyInfo() as { name?: string } | null)?.name;
        resolve();
      });
      client.once("error", (error: NodeJS.ErrnoException) => {
        outcome.clientError = error.code ?? error.message;
        resolve();
      });
    });
    client.destroy();
    // The server reports a failed handshake on its own socket, which may arrive after the client's.
    if (outcome.clientError && !outcome.serverError) await new Promise((resolve) => setImmediate(resolve));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  return outcome;
}

test("outgoing TLS negotiates the hybrid post-quantum key exchange by default", async () => {
  const outcome = await handshake(PQ_GROUP);
  assert.deepEqual(outcome, { group: PQ_GROUP });
});

test("the client prefers the hybrid group over a classical one the server lists first", async () => {
  const outcome = await handshake(`X25519:${PQ_GROUP}`);
  assert.deepEqual(outcome, { group: PQ_GROUP });
});

test("a server that accepts only the hybrid group refuses a client without it", async () => {
  const outcome = await handshake(PQ_GROUP, "X25519");
  assert.equal(outcome.group, undefined);
  assert.equal(outcome.serverError, "ERR_SSL_NO_SUITABLE_KEY_SHARE");
});

test("no server code narrows the TLS key exchange groups of its own connections", async () => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const offenders: string[] = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;
    const file = path.join(entry.parentPath, entry.name);
    if (/\becdhCurve\b|DEFAULT_ECDH_CURVE|setGroups|sigalgs/.test(await readFile(file, "utf8"))) {
      offenders.push(path.relative(root, file));
    }
  }
  assert.deepEqual(offenders, [], "keep Node's default groups, which offer X25519MLKEM768 first");
});
