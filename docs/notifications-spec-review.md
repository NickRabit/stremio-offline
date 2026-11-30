# Notifications specification review

Reviewed revision `43f3c9e1` against the server in the same checkout. Line references point to [the reviewed specification](notifications-spec.md).

## P1 · A push can still display the previous viewer's title (lines 269–282)

A worker can start after the page increments the epoch but before the switch replaces the cookie. It reads the new epoch twice and gets the old viewer's response. If display finishes after the final close, the title remains visible to the child. An epoch change can also land between the worker's final read and display. Coordinate switching and display across tabs and the worker. Mark the transition before starting the request, suppress titles until the new viewer is confirmed, and serialize the last viewer check and display with notification cleanup. Test both orderings with a delayed response or display.

## P1 · The push wake-up and the browser receipt share one delivery state (lines 185–194, 246–265, 370–380)

If the sender marks a delivery sent when the push service accepts it, the worker's pending request finds no undelivered message. If it leaves the delivery waiting for the worker, the sender can wake the browser repeatedly, including while a child is using it. Also, an unrestricted read of undelivered messages could consume a later batch still inside quiet hours. Define a durable state for a dispatched wake-up awaiting collection, the exact batches eligible for pending, and their expiry. Test provider acceptance followed by a delayed worker, a different viewer, and a second batch that is not yet due.

## P1 · Global deduplication discards a recipient (lines 125–130, 176–182)

A completed job can generate one event for its owner and another for an opted-in administrator. Both rows describe the same transition, but the example deduplication key contains no recipient and the column is globally unique. The second insert either conflicts or silently loses a recipient. Scope uniqueness to the recipient and the transition. Test a job with an owner and two opted-in administrators, then replay the same transition and verify each has exactly one event.

## P1 · Queue changes and outbox writes need a common commit (lines 77–84, 206–219)

In `DownloadQueue.write`, `trackRun()` runs before the SQLite batch succeeds, and the persisted map advances after the batch. A separate outbox commit can therefore announce a transition whose job write fails, or lose a notification if the process stops after the job commit. On restart the terminal job already appears persisted. Require the job change and its event and delivery rows to commit in the same SQLite batch, and apply the same invariant when advancing a release watermark. Test a failed batch and a restart immediately after a successful commit.

## P2 · A shared release watermark misses late metadata (lines 90–101)

Suppose one episode advances the watermark to noon. At 13:00 a metadata refresh first supplies a release time of 11:00 for a different episode. Every later sweep excludes it, even though it was released today and is unwatched. `FollowService.runCheck` already reconciles dates as metadata arrives. Evaluate new or corrected episode dates within the catch-up period and deduplicate per episode, preserving a separate activation cutoff for opt-in. Test this with two episodes of the same follow.

## P2 · The failure key cannot represent a recurring failure kind (lines 117–121, 181, 213–214)

For failures A, B, then A on one manually retried job, the last-key rule requires three notices. The proposed job-and-error key rejects the third until pruning. Conversely, after pruning, another consecutive A looks new. Record the last notified failure kind for the retryable lifetime of the job and identify each qualifying transition separately. Cover A–A, A–B–A, and a retry after pruning.

## P2 · Quiet hours can start while a message is waiting (lines 346–348, 352–366)

With quiet hours starting at 22:00, an event at 21:59 creates a folded delivery due at 22:01. Checking only whether the first event happened during quiet hours allows a nighttime send. Retries and cap delays can cross the same boundary. Check quiet hours against the actual dispatch time and reschedule held kinds until the window ends. Include the 21:59 case and a retry that becomes due overnight.
