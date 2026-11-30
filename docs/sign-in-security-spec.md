# Sign-in security

This feature gives administrators a history of sign-in attempts, controls for blocking new
sign-ins and three alerts through the existing notification service. The proposed defaults
below are acceptance criteria for the first release.

## Client address

Use one address resolver for sign-in enforcement, its audit trail and source-based request
limits. By default use the socket peer. Accept an explicit list of proxy addresses or CIDRs in
`TRUST_PROXY`. Reject malformed settings, blanket trust and hop counts at startup. For a
direct untrusted peer, ignore forwarding headers entirely. For a trusted peer, walk
X-Forwarded-For from right to left, stopping at the first untrusted address. Ignore entries
to its left. An absent client, an all-trusted chain or malformed data in the suffix needed
to identify the client yields an unresolved address. Support
CF-Connecting-IP only in an explicitly configured Cloudflare ingress mode with a trusted
immediate peer that overwrites that header. Document direct, reverse-proxy and cloudflared
deployments, including the requirement that only the trusted proxy may reach the trusted
ingress.

Normalize IPv4-mapped IPv6 and canonicalize IPv6 before lookup. Missing or malformed forwarded
identity gets the short peer-based throttle and an unresolved-address marker. Keep unresolved
identities out of durable source counters, distinct-source counts, alerts and known-address
history. Record at most an anonymous unresolved total. Never create a durable ban against an
unresolved identity or a configured proxy. Reapply proxy exclusions when matching stored
rules, including after an operator changes the trusted ranges. Keep socket-local setup and recovery checks, cookie
security and host/origin validation independent of forwarded client identity.

## What counts

Keep the existing in-memory reservation before expensive password and factor verification,
including the source-wide and source-plus-normalized-name keys. Pairing already has separate
start, poll and approval limits. Persistent enforcement applies across web, desktop and TV.

| Outcome | Persistent policy |
| --- | --- |
| Rejected password, including unknown or disabled account | One failure for the source and typed identity. Use the existing normalization and decoy verification. |
| Rejected authenticator or recovery code on a valid challenge | One failure for the source and challenged identity. Count the final outcome once, including a code rejected when committing the sign-in. |
| Password accepted pending a factor | Keep the attempt pending for sign-in purposes. Record success only when a session is issued. |
| Expired or invalid challenge, pending pairing poll, expired session, short throttle or policy refusal | No contribution to escalation. Aggregate repeated refusals for display. |
| Profile switch, signed-in credential checks and desktop recovery | Preserve their own verification and limits. Keep these events out of public sign-in counters. |

Check an active source ban on password login, login/code and pairing start and poll. Check the
account lock before issuing a challenge or session, including approval and redemption of a
paired device. Serialize final policy evaluation and session issuance after asynchronous
verification. Commit the credential transition, successful audit outcome and eligible alert
before setting a cookie or returning a pairing token. For transitions spanning state.json and
SQLite, use an idempotent issuance ID and durable pending marker, reconcile at startup, and
withhold the session on any write failure. Revalidate live account and policy before
completing a pending issuance. For pairing, use the polling device’s address for the resulting
sign-in. A repeated poll that redelivers the same session must pass the current policy and
must not record another successful sign-in. Cancellation must remain available. Existing
authenticated sessions keep working so an administrator can undo a mistake.

## Policy and recovery

- Automatically ban a public source after 20 verified failures in a rolling hour for 24 hours.
  A second automatic ban within 30 days lasts seven days. Start a fresh counting window after
  expiry or explicit unban. Requests during a ban never extend it. Return a localized 429 for
  any name at that source. Include Retry-After for a timed ban and omit it for a permanent
  rule. Distinguish a source ban from the short throttle with localized error keys for timed
  and permanent bans. For a timed ban, return the same remaining seconds in the response
  body and header. Web and TV show the ban on password and code entry. On a pairing poll,
  stop and explain a permanent ban or a wait beyond the remaining pairing lifetime. For a
  shorter wait, resume at the indicated time. Test both clients with all three outcomes.
- Lock fresh sign-ins for one normalized name for 15 minutes after 30 failures across at least
  three distinct sources in a rolling hour. Apply equivalent counters, verification work and
  public responses for unknown, disabled and existing names. A locked name receives the usual
  generic credential failure. Show a lock on a real account only to administrators in
  **Settings → Users**. Attempts during a lock cannot refresh its deadline or add failures to
  the next window. Expiry or manual unlock starts a fresh window. Preserve source history
  across successful sign-ins.
- Support manual IPv4 or IPv6 addresses and CIDRs for one hour, one day, seven days or
  indefinitely. Store the actor, reason, start and expiry. Allow administrators to list and
  remove individual rules. Show overlapping active rules after removal. Normalize before
  matching and reject a rule covering the acting administrator's current address, a trusted
  proxy or an allow-listed address.
- Seed the allow-list with loopback, RFC 1918 and IPv6 unique-local ranges. Allow
  administrators to add or remove home-network exceptions. Always exempt private, loopback and
  link-local addresses from automatic bans. Allow-list entries suppress address bans only.
  Retain short throttling and account protection. If the current address is unresolved,
  disable manual ban creation until the administrator connects from a resolvable address.
  Reject conflicting manual rules when changing either list.
- A successful operator `ADMIN_PASSWORD_RESET` restores access by clearing bans, account locks
  and their triggering counters. A successful local desktop recovery with the existing
  one-time recovery key restores the recovered account. Only recovery of an administrator may
  clear installation-wide bans. Preserve the audit trail and the account’s disabled status.
  Failed, cancelled and remote recovery cannot clear policy. Store a pending cleanup ID and
  scope in the same state.json write that changes the credential and consumes the recovery
  key. Before accepting sign-ins, apply that ID once in a SQLite transaction, record
  completion there, then remove the pending marker. Resume an interrupted cleanup on boot
  without another key. Report recovery as complete only after the applicable cleanup commits. An unchanged environment reset on a later boot must leave subsequent
  bans intact. In supported JSON-only mode, complete the existing credential reset and key
  consumption without creating a SQLite cleanup marker. A later first SQLite boot must never
  replay that reset against new rules.

## Storage and administrator interface

Use indexed SQLite tables and changed-row transactions for attempts, rolling counters,
expiring locks, CIDR rules and administrator actions. An attempt, threshold crossing and its
alert identity commit together. Serialize concurrent updates and make retries idempotent.
Persist active enforcement independently of audit pruning. Expired rules cease to match by
timestamp even before cleanup. On an installation running the supported JSON fallback, retain
the existing in-memory limits and show persistent security controls as unavailable. Do not
switch a SQLite installation to this mode on a read or migration error. A failed policy write
must never acknowledge a ban or unlock. If policy cannot be read, refuse new sign-ins with a
service error and preserve existing sessions. A corrupt or unreadable application database
follows the existing fail-stop startup policy. Operators must restore a readable database
before applying either reset. Recovery clears valid policy records and never deletes or
rebuilds the shared database.

Add **Statistics → Sign-in security** with a period selector, failure totals, top sources and
a paginated time-ordered list. Show time, outcome, normalized source, bounded and escaped
typed name, an administrator-only account match, and a coarse device description. Show
first-seen address/device changes after a completed sign-in. Use the prior successful sign-ins
of that account within 30 days as the baseline. The first observed success seeds it silently, as does the first success after all observations
have aged out. Compare address and device independently. A new browser at a familiar address
adds a device change to Statistics and leaves the new-address alert silent.
Maintain a separate 30-day last-seen table, updated on success, with at most 256
address/device records per account. Evict the least recently seen at the cap and treat a
returning evicted address as new. Keep alert deduplication independent of audit pruning. Use
canonical host addresses (/32 or /128) for source bans and new-address alerts. Count IPv6
addresses within one /64 as one source for the cross-source lock. A device description is a
user-agent family and platform, not a stable device identifier.

Retain detailed attempts for up to 30 days or 50,000 rows, whichever limit is reached first.
Keep hourly aggregates and administrative actions for 90 days. Limit attacker-controlled
strings before storage and rendering. Use an opaque event reference in general authentication
logs and diagnostics instead of a name, address or device. Apply this to success, failure and
refusal paths. Never record credentials, codes, tokens, cookies or raw headers. Exclude
security history and enforcement state from portable settings exports and keep the tables
intact on settings import. Bound counter cardinality and storage growth independently of audit
history. Never evict an active lock to admit a new counter.

Provide ban/unban actions next to sources, an active rules and exceptions view, and account
unlock in Users. Validate authorization on every read and mutation using existing
administrator and restricted-mode guards. Explicitly deny all new history, rule and exception
GET routes in restricted mode, including any equivalent data added to existing responses. Use
the existing mutation origin checks, dialog conventions and English/Czech catalogues. Return
bounded pages and validate filters, ranges, addresses and reasons server-side. Send
`Cache-Control: private, no-store` on every response containing history, rules, exceptions
or account lock state, including existing endpoints. Clear displayed and in-memory security
data on profile change or sign-out and discard outstanding responses from the prior session.

## Notifications

Extend `server/src/notifications` with administrator-only kinds for an automatic IP ban, a
burst (10 verified failures from one source in ten minutes), and a completed administrator
sign-in from a newly seen address. Reuse the existing preferences, destination setup, ntfy
delivery, localized rendering and send-time access checks. Stage eligible events with
NotificationStore.stage in the same SQLite batch as the security transition. Use an opaque
transition identifier in the dedupe key. Extend both recipient selection and the
administrator-only kind set. Existing saved preferences need explicit defaults for the new
keys. Enable the three kinds by default for eligible administrators with a configured
destination. An administrator can disable each independently.

Use generic external text even for detailed destinations, for example “Repeated sign-in
failures detected. Open Statistics for details.” Keep names, addresses and device descriptions
inside the administrator view. Send one alert per committed ban and at most one burst per
source per hour. Deduplicate new-address alerts per administrator account and address within
the baseline period. All three kinds respect quiet hours and existing delivery caps. Preserve
a committed security decision when notifications are disabled, unavailable or retried.
Delivery must run outside the authentication request.

## Delivery and acceptance

1. Ship trusted address resolution and operator configuration first. Cover direct and
   multi-hop requests, Cloudflare mode, malformed inputs, IPv4/IPv6 normalization and
   unchanged socket-local authorization. Test irrelevant headers from direct peers and entries
   beyond the first untrusted hop, an all-trusted chain, and an existing rule after a proxy
   configuration change.
2. Ship SQLite audit history and the administrator overview. Verify period totals, paging,
   retention at both bounds, bounded inputs and denial of reads and writes to ordinary and
   child accounts and restricted-mode clients. Check cache headers and switch from an
   administrator to an ordinary account while a history request is in flight.
3. Ship persistent enforcement, controls and recovery together. With an injected clock, cover
   exact thresholds, rollover, concurrent outcomes, restart, expiry, overlap, protected CIDRs,
   recovery failure and the last administrator regaining access. Inject failures between
   credential, policy and audit writes. Verify that no session cookie or pairing token is
   exposed prematurely. Repeat a request during a lock and verify its original expiry.
   Exercise password, factor and web/TV pairing session issuance through their real routes.
   Confirm the response for a locked identity preserves account privacy. Exercise both reset
   paths in JSON-only mode, restart, then enable SQLite and verify newly created bans survive.
4. Wire the three alerts to the shipped notification pipeline. Verify one event per crossing
   under concurrency and restart, preference migration, generic English/Czech content, quiet
   hours, delivery failure and a recipient demoted or disabled before send. Verify the
   administrator UI at desktop and mobile sizes after functional checks pass.
