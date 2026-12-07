import type {
  Download as DownloadJob,
  DownloadBulkResponse,
  DownloadWindowState,
} from "./types";

export type DownloadSection = "attention" | "active" | "queued" | "paused" | "completed";

export function sectionOf(job: DownloadJob): DownloadSection {
  if (job.status === "failed") return "attention";
  if (job.status === "paused") return job.pauseReason === "permission" ? "attention" : "paused";
  if (job.status === "checking" || job.status === "downloading") return "active";
  if (job.status === "queued" || job.status === "waiting") return "queued";
  return "completed";
}

export function waitingForWindow(job: DownloadJob, queueWindow: DownloadWindowState | null): boolean {
  return Boolean(queueWindow && (
    (!queueWindow.open && !job.windowExempt && job.status === "queued")
    || (job.status === "paused" && job.pauseReason === "schedule")
  ));
}

export const eligible = {
  now: (job: DownloadJob, queueWindow: DownloadWindowState | null) => waitingForWindow(job, queueWindow),
  pause: (job: DownloadJob) => ["queued", "waiting", "checking", "downloading"].includes(job.status),
  resume: (job: DownloadJob) => job.status === "paused" && (!job.pauseReason || job.pauseReason === "user" || job.pauseReason === "permission"),
  retry: (job: DownloadJob) => job.status === "failed",
  move: (job: DownloadJob, admin: boolean) => admin && job.status !== "checking" && job.status !== "downloading" && job.status !== "completed",
};

export function queuePositions(jobs: DownloadJob[]): Map<string, number> {
  const queue = jobs
    .filter((job) => job.status === "queued" || job.status === "waiting")
    .sort((left, right) => left.order - right.order);
  return new Map(queue.map((job, index) => [job.id, index + 1]));
}

export function chunk<T>(items: T[], size: number): T[][] {
  if (!Number.isFinite(size) || size <= 0) throw new RangeError("Chunk size must be positive");
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size));
  return chunks;
}

export function summarizeBulk(responses: DownloadBulkResponse[]): DownloadBulkResponse {
  return responses.reduce<DownloadBulkResponse>((summary, response) => ({
    applied: summary.applied + response.applied,
    skipped: summary.skipped + response.skipped,
    failed: summary.failed + response.failed,
    notFound: summary.notFound + response.notFound,
    results: [...summary.results, ...response.results],
  }), { applied: 0, skipped: 0, failed: 0, notFound: 0, results: [] });
}

export function selectionCounts(
  jobs: DownloadJob[],
  selected: ReadonlySet<string>,
  admin: boolean,
  queueWindow: DownloadWindowState | null,
) {
  const picked = jobs.filter((job) => selected.has(job.id));
  return {
    selected: picked.length,
    pause: picked.filter(eligible.pause).length,
    resume: picked.filter(eligible.resume).length,
    retry: picked.filter(eligible.retry).length,
    move: picked.filter((job) => eligible.move(job, admin)).length,
  };
}
