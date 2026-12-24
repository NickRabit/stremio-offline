import type { Download as DownloadJob } from "./types";

/** What `GET /api/downloads?active=1` answers with. */
const UNFINISHED: ReadonlySet<DownloadJob["status"]> = new Set(["queued", "waiting", "checking", "downloading", "paused"]);

/** The known queue with the unfinished jobs replaced by a fresh answer. Null when one of them is no
 *  longer there: it finished, failed or was removed, and only the whole list says which. */
export function mergeUnfinished(known: DownloadJob[], unfinished: DownloadJob[]): DownloadJob[] | null {
  const answered = new Set(unfinished.map((job) => job.id));
  if (known.some((job) => UNFINISHED.has(job.status) && !answered.has(job.id))) return null;
  return [...known.filter((job) => !answered.has(job.id)), ...unfinished].sort((left, right) => left.order - right.order);
}

/** Equal lists, without writing out the rows both share. */
export function sameJobs(left: DownloadJob[], right: DownloadJob[]): boolean {
  return left === right || (left.length === right.length
    && left.every((job, index) => job === right[index] || JSON.stringify(job) === JSON.stringify(right[index])));
}
