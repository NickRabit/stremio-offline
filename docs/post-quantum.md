# Post-quantum readiness

A large quantum computer would break today's public-key cryptography: key
exchange (X25519, ECDH) and signatures (RSA, ECDSA). It barely affects
symmetric ciphers and hashes; Grover's algorithm at most halves their strength,
so a 256-bit key keeps about 128 bits. The practical risk now is "record now,
decrypt later": someone who stores encrypted traffic today can read it once
such a computer exists. That makes the key exchange of HTTPS connections the
part worth fixing first.

## What the app uses

| Where | What | Post-quantum status |
| --- | --- | --- |
| Media server tokens at rest (`media-server-secrets.ts`) | AES-256-GCM, versioned envelope (`v`) bound into the additional data | Safe. The version field lets the cipher change later without losing data. |
| Sealed playlist addresses (`media-resources.ts`) | AES-256-GCM with a key generated at every start | Safe, and nothing persists across restarts. |
| Passwords | scrypt | Safe |
| Signed tokens and links | HMAC-SHA256 | Safe |
| Two-factor codes | TOTP (HMAC) | Safe |
| Outgoing HTTPS from the server (addons, metadata, media servers) | Node's TLS defaults | Hybrid **X25519MLKEM768** whenever the other side supports it; see below |
| HTTPS between browsers or apps and the server | Whatever the reverse proxy in front of the app negotiates | **Depends on the proxy**; see below |
| Android TV client | Android's system TLS | Classical only on Android 9–11; nothing to change in the app |
| Web push, APK and release signatures | ECDH P-256, RSA/EC | Classical; waits on browsers, Android and Google, not on this project |

## Outgoing connections

The Docker image runs Node 26 with OpenSSL 3.5, whose default key exchange
groups put the hybrid X25519MLKEM768 first. The server does not override them, so every
outgoing HTTPS request offers it, and a peer that supports it (Cloudflare,
Google and a growing number of others) uses it. The server test
`tls-key-exchange.test.ts` fails if a Node update or a code change stops
offering the group. Do not set `ecdhCurve` or a narrower group list on outgoing
requests.

The desktop app runs the server inside Electron's Node, which links Chromium's
BoringSSL rather than OpenSSL; its defaults have not been checked here.

## Incoming connections: the reverse proxy

The app speaks plain HTTP and leaves HTTPS to the reverse proxy in front of it,
so the proxy decides the key exchange with browsers. Current Chrome, Edge,
Firefox and Safari all offer X25519MLKEM768.

- **Caddy** 2.10 and newer: on by default.
- **Traefik** and other proxies built with Go 1.24 or newer: on by default.
- **nginx** with OpenSSL 3.5 or newer: on by default while `ssl_ecdh_curve` is
  left at `auto`. If the configuration sets an explicit list, put the hybrid
  group first: `ssl_ecdh_curve X25519MLKEM768:X25519:prime256v1;`. With an
  older OpenSSL the group is not available at all.
- **Synology DSM reverse proxy**: depends on the OpenSSL version in the DSM
  release. Check it as below; if it does not negotiate the hybrid group, put
  Caddy in front of the app instead.
- **Cloudflare tunnel**: Cloudflare's edge offers the hybrid group to browsers.
  The tunnel between `cloudflared` and Cloudflare is a separate connection;
  `cloudflared --post-quantum` requires a post-quantum key exchange there.

## Checking

In Chrome or Edge, open the app over HTTPS, then the developer tools, the
**Privacy and security** (formerly **Security**) panel: the connection section
names the key exchange. `X25519MLKEM768` means the connection is hybrid
post-quantum.

From a terminal with OpenSSL 3.5 or newer:

```bash
openssl s_client -connect media.example.net:443 -groups X25519MLKEM768 </dev/null 2>/dev/null | grep "Negotiated TLS1.3 group"
```

`Negotiated TLS1.3 group: X25519MLKEM768` means the proxy supports it; a
handshake failure means it does not.
