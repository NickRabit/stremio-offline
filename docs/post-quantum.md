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
| Media server tokens at rest (`media-server-secrets.ts`) | AES-256-GCM, versioned envelope (`v`) bound into the additional data | No known quantum break. The version field lets the cipher change later without losing data. |
| Settings export locked with a password (`backup-encryption.ts`) | AES-256-GCM, key derived from the password by scrypt (N=2^15, r=8, p=3), versioned format | No known quantum break. The file is only as strong as the password. |
| Server backup as a file (`backup-file.ts`) | AES-256-GCM in chunks, key derived from the password by the same scrypt, versioned format | No known quantum break. The file is only as strong as the password. |
| Addon installation tokens (`addon-installation.ts`) | AES-256-GCM, key derived from the account secret by HMAC-SHA256, versioned (`v1.`) | No known quantum break |
| Sealed playlist child addresses (`media-resources.ts`) | AES-256-GCM with a key generated at every start | No known quantum break; addresses sealed before a restart stop opening after it |
| Passwords and PINs | salted scrypt | No known quantum break. Resistance to guessing still rests on the secret's length, the hashing cost and the sign-in rate limits, as it does today. |
| Two-factor codes (`totp.ts`) | TOTP over HMAC-SHA1, 160-bit secret, six digits | No known quantum break; guessing is held off by the rate limits |
| Recovery codes, desktop recovery keys, pairing tokens | random values stored as SHA-256 digests | No known quantum break |
| Signed tokens and links | HMAC-SHA256 | No known quantum break |
| Outgoing HTTPS from the server (addons, metadata, media servers) | Node's TLS defaults | Offers hybrid **X25519MLKEM768** on every new connection; see below |
| HTTPS between browsers or apps and the server | Whatever the reverse proxy in front of the app negotiates | **Depends on the proxy**; see below |
| Android TV client | Android's system TLS | Classical only on Android 9–11; nothing to change in the app |
| Web push sender identity (`notifications/web-push.ts`) | VAPID, ES256 (ECDSA P-256) | Classical signature; the push services define it. Notifications carry no body, so there is no encrypted payload to record. |
| Android TV APK signature | RSA or EC, Android's APK signing | Classical; waits on Android. The desktop installers are not code-signed. |

A quantum computer breaks a signature only once it exists; it cannot forge one
retroactively. Only recorded key exchanges are at risk today, which is why the
rest of this page is about TLS.

## Outgoing connections

The Docker image runs Node 26 with OpenSSL 3.5, whose default key exchange
groups put the hybrid X25519MLKEM768 first. The server does not override them,
so every new outgoing TLS connection offers it. Which group is used is still up
to both ends: a peer that supports it (Cloudflare, Google and a growing number
of others) normally picks it, and a reused connection keeps the group of its
original handshake. The server test `tls-key-exchange.test.ts` fails if a Node
update stops negotiating the group by default, or if server code sets
`ecdhCurve` or another group list on its own connections. Keep it that way.

The desktop app runs the server inside Electron's Node, which links Chromium's
BoringSSL rather than OpenSSL; its defaults have not been checked here.

## Incoming connections: the reverse proxy

The app speaks plain HTTP and leaves HTTPS to the reverse proxy in front of it,
so the proxy decides the key exchange with browsers. Current Chrome, Edge,
Firefox and Safari all offer X25519MLKEM768.

These are the defaults; an explicit group or curve list in the proxy's own
configuration overrides them, so check the deployed address as below either way.

- **Caddy** 2.10 and newer: on by default.
- **Traefik** and other proxies built with Go 1.24 or newer: on by default,
  unless their configuration sets curve preferences.
- **nginx** with OpenSSL 3.5 or newer: on by default while `ssl_ecdh_curve` is
  left at `auto`. If the configuration sets an explicit list, put the hybrid
  group first: `ssl_ecdh_curve X25519MLKEM768:X25519:prime256v1;`. With an
  older OpenSSL the group is not available at all.
- **Synology DSM reverse proxy**: depends on the OpenSSL version in the DSM
  release. Check it as below; if it does not negotiate the hybrid group, put
  Caddy in front of the app instead.
- **Cloudflare tunnel**: Cloudflare's edge offers the hybrid group to browsers.
  The tunnel between `cloudflared` and Cloudflare is a separate connection; to
  require a post-quantum key exchange there, run it over QUIC:
  `cloudflared tunnel --protocol quic --post-quantum run <tunnel>`. It then
  refuses to fall back to a classical exchange, so it fails where QUIC (UDP) is
  blocked.

Browsers offer the group in current Chrome, Edge, Firefox and Safari, subject to
the platform and any enterprise policy that turns it off.

## Checking

In Chrome or Edge, open the app over HTTPS, then the developer tools, the
**Privacy and security** (formerly **Security**) panel: the connection section
names the key exchange. `X25519MLKEM768` means the connection is hybrid
post-quantum.

From a terminal with OpenSSL 3.5 or newer, first see what a normal handshake
picks:

```bash
openssl s_client -connect media.example.net:443 -tls1_3 </dev/null | grep "Negotiated TLS1.3 group"
```

It shows the group this OpenSSL client ended up with, which depends on both
sides' preferences. `X25519MLKEM768` there already confirms support. If it names
a classical group, force the hybrid one:

```bash
openssl s_client -connect media.example.net:443 -tls1_3 -groups X25519MLKEM768 </dev/null
```

A completed handshake confirms the proxy supports the hybrid group; a browser
that prefers it will normally get it. A handshake failure while the first
command succeeded means the proxy does not support it. Errors about DNS, connection or certificates are a different problem.
