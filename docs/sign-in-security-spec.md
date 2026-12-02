# Sign-in security

This feature gives administrators a history of sign-in attempts, controls for blocking new
sign-ins, three sign-in alerts and four account security alerts through the existing
notification service. The proposed defaults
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
- Lock fresh sign-ins for one name for 15 minutes after 30 failures across at least
  three distinct sources in a rolling hour. Apply equivalent counters, verification work and
  public responses for unknown, disabled and existing names. A locked name receives the usual
  generic credential failure. Show a lock on a real account only to administrators in
  **Settings → Users**. Attempts during a lock cannot refresh its deadline or add failures to
  the next window. Expiry or manual unlock starts a fresh window. Preserve source history
  across successful sign-ins.
- Key the lock and its failure counters by what the typed name resolves to at the moment of
  the attempt. A name that belongs to an existing account counts against that account's ID.
  Any other name counts against its normalized form. Both keys use the same thresholds,
  verification work and public responses, so the key never shows publicly. A name-keyed lock
  or counter applies only while no account holds that name.
- An account-bound lock follows the account, not its name. Renaming an account keeps its
  active lock and counters on the same ID with the original expiry. A rename never extends,
  shortens or clears them, and needs no policy write. Administrators see and unlock the lock
  by account ID under the current name. An account later created under the freed name has its
  own ID and inherits neither the lock nor the counters of the renamed account. Attempts on the
  freed name follow the usual rules for whatever that name now resolves to.
- Support manual IPv4 or IPv6 addresses and CIDRs for one hour, one day, seven days or
  indefinitely. Store the actor, reason, start and expiry. Allow administrators to list and
  remove individual rules. Show overlapping active rules after removal. Normalize before
  matching and reject a rule covering the acting administrator's current address, a trusted
  proxy or an allow-listed address.
- When several active bans match one address, automatic or manual, host or CIDR, the
  strictest one decides. A permanent ban wins over any timed ban: the response carries the
  permanent-ban key and no Retry-After. If every matching ban is timed, use the latest expiry
  for both the Retry-After header and the remaining seconds in the body. The result does not
  depend on the order in which the rules were created. Evaluate it from the rules active at
  request time, never from a cached verdict, so removing a rule or reaching an expiry
  immediately yields the result of the remaining rules, or no ban when none remain.
- Seed the allow-list with loopback, RFC 1918 and IPv6 unique-local ranges. Allow
  administrators to add or remove home-network exceptions. Always exempt private, loopback and
  link-local addresses from automatic bans. Allow-list entries suppress address bans only.
  Retain short throttling and account protection. If the current address is unresolved,
  disable manual ban creation until the administrator connects from a resolvable address.
  Reject conflicting manual rules when changing either list.
- The scope of a successful recovery depends on its method and on the role of the recovered
  account:

  | Recovery | Clears |
  | --- | --- |
  | Operator `ADMIN_PASSWORD_RESET`, any target role | Installation-wide: every automatic and manual source ban, every account lock, and the source and account failure counters behind them. |
  | Desktop recovery key, administrator account | The same installation-wide scope. |
  | Desktop recovery key, ordinary account | Only that account: its lock and its account-keyed failure counters across all sources. |

  Desktop recovery of an ordinary account leaves every source ban, every source counter and
  every other account's lock and counters in force. No recovery changes the allow-list,
  removes audit history or changes the account's disabled status. Failed, cancelled and
  remote recovery cannot clear policy. Store a pending cleanup ID and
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
`NotificationStore.stage` in the same SQLite batch as the security transition. Use the
triggering security event's stable, opaque ID in the dedupe key. Extend both recipient selection and the
administrator-only kind set. Existing saved preferences need explicit defaults for the new
keys. Enable the three kinds by default for eligible administrators with a configured
destination. An administrator can disable each independently.

Use generic external text even for detailed destinations, for example “Repeated sign-in
failures detected. Open Statistics for details.” Keep names, addresses and device descriptions
inside the administrator view. Distinguish a security event from a delivered message. Every
committed automatic ban writes exactly one audit record of the ban transition, with a stable
event ID, to the security history. That record exists whether or not anyone is notified.
`NotificationStore.stage` then writes one notification event row for each eligible recipient
who has the kind enabled and an active destination, as it does today. Each row carries the
stable event ID in its dedupe key, so every recipient's row refers to the same ban. Zero
eligible recipients means no notification rows. A retried or replayed transition writes
neither a second audit record nor a second row for any recipient: the audit record is unique
by event ID, and notification rows are unique by recipient and dedupe key. Select recipients
and destinations only on the first successful commit of a security transition. A replay of
that commit skips notification staging entirely, even after preferences change or a new
destination is added. On dispatch, recheck the original recipient's current access and
preferences. A rolled-back transition remains eligible for its first successful commit.
Delivery reuses
the existing folding in `NotificationStore.stage`: events of one kind for one recipient and
one destination join the same waiting delivery, whose due time follows the existing fold
delay and quiet hours. The new kinds are not urgent kinds. A folded ban message
states the localized number of bans, for example “3 sign-in sources were banned. Open
Statistics for details.”, and never lists addresses, names or devices. Record at most one
burst event per source per hour. Deduplicate new-address alerts per administrator account and address within
the baseline period. All three kinds respect quiet hours and existing delivery caps. Preserve
a committed security decision when notifications are disabled, unavailable or retried.
Delivery must run outside the authentication request.

## Account security alerts

The three kinds above watch sign-in attempts. Nothing yet tells an administrator that an
account's security changed after a successful sign-in. A takeover typically needs that
step: a stolen password and one code are enough to add an attacker's authenticator app,
switch two-factor sign-in off or create a second administrator. Comparable products log
these changes and alert on few of them: Google Workspace alerts on suspicious sign-ins and
only logs two-factor changes, and Plex's per-sign-in mail is widely ignored. NIST SP
800-63B-4 §4.6 requires telling the subscriber when an authenticator is added. These alerts
therefore cover only rare changes that hand out control of the instance. They never fire on
ordinary sign-ins, profile switches or sign-outs.

### Kinds

Add four administrator-only kinds:

| Kind | Raised when | Raised in |
| --- | --- | --- |
| `security.admins` | The set of active administrators changes: an account is created as an administrator, promoted, demoted, disabled, re-enabled while an administrator, or deleted while an administrator. | `routes/users.ts` (`POST /api/users`, `PATCH /api/users/:id`, `DELETE /api/users/:id`) |
| `security.twoFactorWeakened` | Two-factor sign-in is turned off on an administrator account, by its owner (`DELETE /api/auth/two-factor`) or by another administrator (`DELETE /api/users/:id/two-factor`). The instance requirement for administrators is switched off (`PUT /api/users/two-factor-requirement` with `required: false`). | `routes/auth.ts`, `routes/users.ts` |
| `security.adminSignIn` | On an administrator account: an authenticator app is added or removed, recovery codes are regenerated, the password is changed by the owner or reset by another administrator, or a sign-in completes with a recovery code. | `routes/auth.ts`, `routes/users.ts` |
| `security.passwordEnvReset` | `ADMIN_PASSWORD_RESET` is applied at startup. | `env-reset.ts` |

An account counts as an administrator by its role *before* the change. A promotion is
judged after it. Ordinary and child accounts raise none of these kinds. The first account
created by `POST /api/auth/setup` raises nothing, because no administrator exists yet to
tell. Turning two-factor sign-in on, adding a first app and other changes that only
strengthen an account raise nothing.

Every eligible administrator receives each event, including the actor and the affected
account. A takeover cannot be told apart from the owner's own change, so the owner is
told either way. In a household with one administrator that one account is the only
recipient.

Device pairing approvals and desktop recovery keys also grant long-lived access. They are
left out of this release and listed as a follow-up, so the first release stays small enough
to be read.

### Delivery

- **Always on.** These four kinds cannot be switched off. Settings shows them as always on.
  An attacker holding an administrator session could otherwise silence them before acting.
  Saved preferences need no migration, because the kinds are not preference keys.
- **Urgent.** They join the urgent kinds. They are delivered at once, bypass the fold delay
  and quiet hours, and fold only with events of the same kind that are already due.
- **Silencing is visible.** Removing an administrator's last active destination or
  regenerating its ntfy topic raises a `security.adminSignIn` event, which reaches every
  other eligible administrator and the history. One administrator alone cannot be
  protected this way. The history entry and the in-app notice below are the record.
- **In-app notice.** Every event is written to the security history. Administrators see
  unread account security events as a count on **Statistics → Sign-in security** and on
  the administrator's Settings entry. Opening the list marks them read for that
  administrator. Without an ntfy destination this is the only channel, so it is not
  optional.
- **Text.** It uses the same generic style as the sign-in alerts, for example “An
  administrator account's sign-in settings changed. Open Statistics for details.” The
  account name, actor and address stay inside the administrator view. Open question for
  the owner: should a destination set to "with titles" also carry the account name
  (“A new authenticator app was added to *ondra*”)?
- **JSON fallback.** As with the rest of this feature, an installation without SQLite
  shows these alerts as unavailable and keeps today's log lines.

### Recording without loss or duplicates

Accounts live in `state.json`, written by `Store.update`. Security history and
notifications live in SQLite. One change cannot commit in both at once, so it goes through
an intent row:

1. Before `Store.update`, write a `security_intents` row in SQLite. It holds a new stable
   event ID, the kind, the affected account ID, the actor and a fingerprint of the account's
   security fields as they will be after the change. The fingerprint is a hash of the role,
   disabled flag, presence of the account, password hash, two-factor app IDs and recovery
   hash count. It never holds the fields themselves.
2. Run the change. When it commits, write the history record and the
   `NotificationStore.stage` statements in one SQLite batch keyed by the event ID, and delete
   the intent in the same batch.
3. When the change throws or is refused, delete the intent.
4. At startup, after the store loads, complete each remaining intent whose fingerprint
   matches the live account, as in step 2, and drop the others. A crash between the two
   writes therefore leads to exactly one alert or none, and never to one for a change that
   did not happen.

A recovery-code sign-in has no account change to fingerprint beyond the spent hash. Its
fingerprint uses the recovery hash count after the spend. `ADMIN_PASSWORD_RESET` goes
through the same intent around its own `Store.update`. Run it after the startup pass in
step 4. The existing ledger (`envResetPending`) already skips a value that was applied, so
a restart with the same value raises nothing new.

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
   - Recovery scope: lock an ordinary account while an unrelated source ban is active. Recover
     the account with the desktop key and verify the lock and its counters are gone while the
     source ban still refuses that source with its original expiry. Recreate the same state and
     recover the same account with `ADMIN_PASSWORD_RESET`; verify the source ban, the lock and
     the counters are all gone. Repeat the desktop path for an administrator and verify the
     installation-wide result.
   - Overlap: create a host ban and a covering CIDR ban for the same address in both orders.
     With two timed bans, both the header and the body report the later expiry. With one
     permanent rule, the response is the permanent ban without Retry-After. Remove the
     permanent rule while the timed ban is still active and verify the next response reports
     the timed ban and its own expiry. Remove the last rule and verify sign-in is admitted.
   - Rename: lock account A, then rename it. Create account B under A's original name. Verify
     an administrator still sees A's lock in **Settings → Users** with its original expiry and
     can unlock it there. Verify B signs in with correct credentials. Verify that a wrong
     password for A's new name, B's name and an unknown name gets the same public response.
4. Wire the three alerts to the shipped notification pipeline. Verify one event per crossing
   under concurrency and restart, preference migration, generic English/Czech content, quiet
   hours, delivery failure and a recipient demoted or disabled before send.
   - Event records: commit an automatic ban with no eligible recipient and verify the ban and
     exactly one audit record. Commit another with two eligible administrators and verify
     one audit record and two notification event rows that share its event ID. Replay each
     transition and verify that neither count grows.
   - Changed destinations: after the first ban commits with no recipients, enable alerts
     for an administrator and replay that ban. Verify zero notification rows and deliveries.
     After a subsequent ban is delivered, add a second eligible administrator with a
     destination and replay the delivered ban. Verify no new event rows, delivery rows or
     outbound messages. A fresh ban reaches both administrators.
   - Burst before a ban: start with empty counters and one eligible administrator with an
     active ntfy destination. Record ten verified failures from one public address within
     ten minutes. Verify one burst notification event and no ban. Replay the burst with
     the same event ID, then run delivery after the fold delay with quiet hours off.
     Verify one notification event and one delivered burst message in total.
   - Folding: with one eligible administrator, one ntfy destination and quiet hours active,
     commit two automatic bans on different sources. Verify two audit records, two
     notification event rows and no message during quiet hours, then exactly one message after quiet hours end that reports
     two bans in English and Czech and contains no address or account name.
5. Wire the account security alerts. They depend on the history from step 2 and the
   pipeline from step 4. Every scenario uses two eligible administrators, A and B, each with
   an active ntfy destination, plus an ordinary account U.
   - Coverage: for each change in the kinds table, perform it through its real route and
     verify one history record and one event row per administrator. Perform the same
     changes on U and verify none.
   - Always on and urgent: with quiet hours active and every switchable kind off for both
     administrators, A adds an authenticator app. Verify immediate delivery to both, and
     that the preferences route refuses to switch the kind off.
   - Silencing: A removes its only destination. Verify B receives a `security.adminSignIn`
     message and the history records the removal. Then A promotes U. Verify B receives a
     `security.admins` message and A sees an unread count in Statistics.
   - Crash between writes: inject a failure after `Store.update` commits and before the
     SQLite batch, then restart. Verify exactly one history record and one message per
     administrator. Inject a failure inside `Store.update` instead, restart, and verify none.
   - Environment reset: apply `ADMIN_PASSWORD_RESET`, restart twice with the same value,
     and verify exactly one `security.passwordEnvReset` event in total.
   - Privacy: verify the English and Czech messages carry no account name, actor or address
     at either detail level, unless the owner answers the open question otherwise.

   Verify the administrator UI at desktop and mobile sizes after functional checks pass.
