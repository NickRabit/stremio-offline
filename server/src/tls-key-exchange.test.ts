import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import tls from "node:tls";

const PQ_GROUP = "X25519MLKEM768";
const psk = Buffer.alloc(32, 7);

/** A TLS 1.3 handshake over loopback, authenticated by a pre-shared key so the test needs no
 *  certificate. The server accepts only the groups it is given; the client keeps whatever the
 *  caller passes, by default Node's own defaults, which every outgoing request of the server uses. */
function handshake(serverGroups: string, clientGroups?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = tls.createServer(
      { minVersion: "TLSv1.3", ecdhCurve: serverGroups, ciphers: "TLS_AES_128_GCM_SHA256", pskCallback: () => psk },
      (socket) => socket.end(),
    );
    server.listen(0, "127.0.0.1", () => {
      const client = tls.connect({
        host: "127.0.0.1",
        port: (server.address() as AddressInfo).port,
        minVersion: "TLSv1.3",
        ...(clientGroups ? { ecdhCurve: clientGroups } : {}),
        checkServerIdentity: () => undefined,
        pskCallback: () => ({ psk, identity: "key-exchange-test" }),
      });
      client.once("secureConnect", () => {
        client.destroy();
        server.close();
        resolve();
      });
      client.once("error", (error) => {
        server.close();
        reject(error);
      });
    });
  });
}

test("outgoing TLS offers the hybrid post-quantum key exchange by default", async () => {
  await handshake(PQ_GROUP);
});

test("a server that accepts only the hybrid group refuses a client without it", async () => {
  await assert.rejects(handshake(PQ_GROUP, "X25519"));
});
