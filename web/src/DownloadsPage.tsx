import { createRef, useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { ArrowDownToLine, ArrowUpToLine, ChevronDown, ChevronRight, Download, Gauge, ListOrdered, MoreHorizontal, Pause, Play, RefreshCw, Search, Trash2, TriangleAlert, X } from "lucide-react";
import { api } from "./api";
import { Empty } from "./app-chrome";
import { bytes, fmtEta, speed, statusLabel } from "./download-format";
import { DownloadRowMenu, type DownloadMenuItem } from "./DownloadRowMenu";
import { DownloadsRemoveDialog } from "./DownloadsRemoveDialog";
import {
  chunk,
  eligible,
  queuePositions,
  sectionOf,
  selectionCounts,
  summarizeBulk,
  waitingForWindow,
  type DownloadSection,
} from "./downloads-selection";
import { label } from "./languages";
import { mediaServerLabel } from "./media-server-kinds";
import { usePocket } from "./pocket";
import { PocketSection } from "./PocketSection";
import type { SourceProfile } from "./types";
import { queueDestination } from "./queue-target";
import { Heading } from "./settings-ui";
import { localeTag, serverText, t } from "./i18n";
import type {
  DeviceTransfer,
  Download as DownloadJob,
  DownloadBulkAction,
  DownloadBulkResponse,
  DownloadDateField,
  DownloadPageSize,
  DownloadSort,
  DownloadStatusFilter,
  DownloadsViewPrefs,
  DownloadWindowState,
  LibraryOrder,
  LibraryView,
  QueueHalt,
} from "./types";

const SECTIONS: ReadonlyArray<{ key: DownloadSection; heading: Parameters<typeof t>[0] }> = [
  { key: "attention", heading: "downloads.group.attention" },
  { key: "active", heading: "downloads.group.active" },
  { key: "queued", heading: "downloads.group.queued" },
  { key: "paused", heading: "downloads.group.paused" },
  { key: "completed", heading: "downloads.group.completed" },
];
const PAGED_SECTIONS = ["attention", "queued", "paused", "completed"] as const;
type PagedSection = (typeof PAGED_SECTIONS)[number];
type MenuState = { kind: "row"; id: string } | { kind: "bar" } | null;

export function Downloads({ jobs, known = true, failed = false, deviceTransfers: allTransfers, libraries, halt, queueWindow, speedLimitMbps, admin, userId, refresh, onError, onReveal, onOpenDevice = () => undefined, sourceProfiles = null, preferredProfileId, prefs, onPrefs, onOpenSettings }: { jobs: DownloadJob[]; /** False until the queue was read once: nothing is known about it yet. */ known?: boolean; /** The last read did not arrive. */ failed?: boolean; deviceTransfers: DeviceTransfer[]; libraries: LibraryView[]; halt: QueueHalt | null; queueWindow: DownloadWindowState | null; speedLimitMbps: number | null; admin: boolean; userId?: string; refresh: () => Promise<void>; onError: (e: unknown) => void; onReveal: (target: string) => void; /** The library of what this phone or tablet keeps. */ onOpenDevice?: () => void; /** The rules a trip chooses its sources by. */ sourceProfiles?: readonly SourceProfile[] | null; preferredProfileId?: string; prefs: DownloadsViewPrefs; onPrefs: (prefs: DownloadsViewPrefs) => void; onOpenSettings?: () => void }) {
  const pocket = usePocket();
  // The app lists its own films itself; the server's record of the same transfer would be a second row.
  const deviceTransfers = pocket ? allTransfers.filter((item) => !item.app || item.userId !== userId) : allTransfers;
  const [query, setQuery] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [expandedJobs, setExpandedJobs] = useState<Set<string>>(() => new Set());
  const [completedOpen, setCompletedOpen] = useState(false);
  const [sectionPages, setSectionPages] = useState<Record<PagedSection, number>>({ attention: 1, queued: 1, paused: 1, completed: 1 });
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [phone, setPhone] = useState(() => typeof window.matchMedia === "function" && window.matchMedia("(max-width: 700px)").matches);
  const [selectMode, setSelectMode] = useState(false);
  const [menu, setMenu] = useState<MenuState>(null);
  const [removeJobs, setRemoveJobs] = useState<DownloadJob[] | null>(null);
  /** The dialog is about the whole finished history, which the server clears in one go. */
  const [clearing, setClearing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ text: string; token: number } | null>(null);
  const resultToken = useRef(0);
  const rowTriggers = useRef(new Map<string, RefObject<HTMLButtonElement | null>>());
  const barMoreTrigger = useRef<HTMLButtonElement | null>(null);
  const previousFilters = useRef("");
  const previousAdmin = useRef(admin);

  const { status, sort, direction, dateField, pageSize } = prefs;
  const duration = (job: DownloadJob) => job.startedAt && job.completedAt
    ? Math.max(0, Date.parse(job.completedAt) - Date.parse(job.startedAt))
    : undefined;
  const formatDate = (value?: string) => value ? new Date(value).toLocaleString(localeTag(), { dateStyle: "short", timeStyle: "short" }) : "—";
  const filtered = jobs.filter((job) => {
    const date = job[dateField] ? new Date(job[dateField]!) : undefined;
    const day = date ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}` : "";
    return (!status || job.status === status)
      && `${job.title} ${job.target} ${queueDestination(job.target, libraries).library ?? ""}`.toLocaleLowerCase(localeTag()).includes(query.trim().toLocaleLowerCase(localeTag()))
      && (!from || !!day && day >= from)
      && (!to || !!day && day <= to);
  }).sort((left, right) => {
    const value = (job: DownloadJob) => sort === "duration" ? duration(job) : sort === "order" ? job.order : sort === "titleSort" ? job.title : job[sort as "createdAt" | "startedAt" | "completedAt"];
    const leftValue = value(left);
    const rightValue = value(right);
    if (leftValue == null || rightValue == null) return leftValue == null ? rightValue == null ? left.order - right.order : 1 : -1;
    const delta = typeof leftValue === "number" && typeof rightValue === "number"
      ? leftValue - rightValue
      : String(leftValue).localeCompare(String(rightValue), localeTag());
    return delta * (direction === "asc" ? 1 : -1) || left.order - right.order;
  });
  const grouped: Record<DownloadSection, DownloadJob[]> = {
    attention: filtered.filter((job) => sectionOf(job) === "attention"),
    active: filtered.filter((job) => sectionOf(job) === "active"),
    queued: filtered.filter((job) => sectionOf(job) === "queued"),
    paused: filtered.filter((job) => sectionOf(job) === "paused"),
    completed: filtered.filter((job) => sectionOf(job) === "completed"),
  };
  const activeJobs = jobs.filter((job) => job.status === "checking" || job.status === "downloading");
  const summaryQueued = jobs.filter((job) => job.status === "queued" || job.status === "waiting").length;
  const summaryAttention = jobs.filter((job) => job.status === "failed" || job.status === "paused" && job.pauseReason === "permission").length;
  const positions = queuePositions(jobs);
  const counts = selectionCounts(jobs, selected, admin, queueWindow);
  const selectedJobs = jobs.filter((job) => selected.has(job.id));
  const filterResetKey = [query, status, sort, direction, dateField, from, to, pageSize].join("\u0000");
  const selectionResetKey = [query, status, sort, direction, dateField, from, to].join("\u0000");
  const visibleFor = (key: DownloadSection): DownloadJob[] => {
    if (key === "active") return grouped[key];
    const pageCount = Math.max(1, Math.ceil(grouped[key].length / pageSize));
    const page = Math.min(sectionPages[key], pageCount);
    return grouped[key].slice((page - 1) * pageSize, page * pageSize);
  };
  const renderedIds = new Set([
    ...visibleFor("attention").map((job) => job.id),
    ...grouped.active.map((job) => job.id),
    ...visibleFor("queued").map((job) => job.id),
    ...visibleFor("paused").map((job) => job.id),
    ...(completedOpen ? visibleFor("completed").map((job) => job.id) : []),
  ]);
  const offPage = selectedJobs.filter((job) => !renderedIds.has(job.id)).length;
  const selecting = !phone || selectMode;
  const activeFilterCount = Number(Boolean(status)) + Number(Boolean(from || to)) + Number(sort !== "order" || direction !== "asc");

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(max-width: 700px)");
    const update = () => setPhone(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    setSelected((current) => {
      const existing = new Set(jobs.map((job) => job.id));
      const next = new Set([...current].filter((id) => existing.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [jobs]);

  useEffect(() => {
    if (!previousFilters.current) {
      previousFilters.current = selectionResetKey;
      return;
    }
    if (previousFilters.current !== selectionResetKey) {
      previousFilters.current = selectionResetKey;
      setSelected(new Set());
    }
  }, [selectionResetKey]);

  useEffect(() => {
    if (previousAdmin.current !== admin) {
      previousAdmin.current = admin;
      setSelected(new Set());
    }
  }, [admin]);

  const previousPageFilters = useRef(filterResetKey);
  useEffect(() => {
    if (previousPageFilters.current === filterResetKey) return;
    previousPageFilters.current = filterResetKey;
    setSectionPages({ attention: 1, queued: 1, paused: 1, completed: 1 });
  }, [filterResetKey]);

  useEffect(() => {
    setSectionPages((current) => {
      const next = { ...current };
      let changed = false;
      for (const key of PAGED_SECTIONS) {
        const page = Math.min(current[key], Math.max(1, Math.ceil(grouped[key].length / pageSize)));
        if (page !== current[key]) {
          next[key] = page;
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [grouped.attention.length, grouped.queued.length, grouped.paused.length, grouped.completed.length, pageSize]);

  useEffect(() => {
    if (query.trim() || status === "completed" || from || to) setCompletedOpen(true);
  }, [query, status, from, to]);

  useEffect(() => {
    if (!result) return;
    const timer = window.setTimeout(() => setResult((current) => current?.token === result.token ? null : current), 6000);
    return () => window.clearTimeout(timer);
  }, [result]);

  const showResult = (text: string) => {
    resultToken.current += 1;
    setResult({ text, token: resultToken.current });
  };

  const eta = (job: DownloadJob) => job.speed > 0 && job.total ? fmtEta((job.total - job.received) / job.speed) : "—";

  const runAction = async (operation: () => Promise<unknown>) => {
    try {
      await operation();
      await refresh();
    } catch (error) {
      onError(error);
    }
  };

  const resultText = (summary: DownloadBulkResponse) => {
    const parts = [
      summary.applied > 0 ? t("downloads.result.applied", { count: summary.applied }) : "",
      summary.skipped > 0 ? t("downloads.result.skipped", { count: summary.skipped }) : "",
      summary.failed > 0 ? t("downloads.result.failed", { count: summary.failed }) : "",
      summary.notFound > 0 ? t("downloads.result.notFound", { count: summary.notFound }) : "",
    ].filter(Boolean);
    const firstFailure = summary.results.find((item) => item.outcome === "failed" && item.error);
    if (firstFailure) parts.push(serverText(firstFailure.errorKey, firstFailure.error ?? "", firstFailure.errorVars));
    return parts.join(" · ");
  };

  const runBulk = async (action: DownloadBulkAction, ids: string[]) => {
    const unique = [...new Set(ids)];
    if (!unique.length || busy) return;
    setBusy(true);
    try {
      const responses: DownloadBulkResponse[] = [];
      let failure: unknown = null;
      for (const part of chunk(unique, 500)) {
        try {
          // randomUUID exists only on secure origins; a NAS opened over plain HTTP sends no request id.
          responses.push(await api.downloadsBulkAction(action, part, globalThis.crypto?.randomUUID?.()));
        } catch (error) {
          failure = error;
          break;
        }
      }
      // Chunks the server acknowledged stay acknowledged even when a later one fails.
      if (responses.length) {
        const summary = summarizeBulk(responses);
        const settled = new Set(summary.results.filter((item) => item.outcome === "applied" || item.outcome === "notFound").map((item) => item.id));
        setSelected((current) => new Set([...current].filter((id) => !settled.has(id))));
        const text = resultText(summary);
        if (text) showResult(text);
      }
      if (failure) onError(failure);
      try { await refresh(); } catch (refreshError) { onError(refreshError); }
    } finally {
      setBusy(false);
    }
  };

  const runMove = async (position: "top" | "bottom") => {
    const ids = selectedJobs
      .filter((job) => eligible.move(job, admin))
      .sort((left, right) => left.order - right.order)
      .map((job) => job.id);
    if (!ids.length || busy) return;
    setBusy(true);
    try {
      let moved = 0;
      // Each call moves one block to the edge, so for "top" the last chunk goes first to keep queue order.
      const parts = chunk(ids, 1000);
      for (const part of position === "top" ? parts.reverse() : parts) moved += (await api.reorderDownloads(part, position)).moved;
      await refresh();
      showResult(t("downloads.result.moved", { count: moved }));
    } catch (error) {
      onError(error);
      try { await refresh(); } catch (refreshError) { onError(refreshError); }
    } finally {
      setBusy(false);
    }
  };

  const rowTrigger = (id: string) => {
    let trigger = rowTriggers.current.get(id);
    if (!trigger) {
      trigger = createRef<HTMLButtonElement>();
      rowTriggers.current.set(id, trigger);
    }
    return trigger;
  };
  const closeMenu = useCallback((focusTrigger: boolean) => {
    if (focusTrigger) {
      if (menu?.kind === "row") rowTriggers.current.get(menu.id)?.current?.focus();
      else if (menu?.kind === "bar") barMoreTrigger.current?.focus();
    }
    setMenu(null);
  }, [menu]);

  const toggleSelection = (id: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const openRemove = (ids: string[], everyCompleted = false) => {
    setRemoveJobs(jobs.filter((job) => ids.includes(job.id)));
    setClearing(everyCompleted);
  };

  const rowMenuJob = menu?.kind === "row" ? jobs.find((job) => job.id === menu.id) : undefined;
  const rowMenuGroups = (job: DownloadJob): DownloadMenuItem[][] => [
    [
      ...(eligible.now(job, queueWindow) ? [{ key: "now", label: t("downloads.downloadNow"), onSelect: () => void runAction(() => api.downloadAction(job.id, "now")) }] : []),
      ...(eligible.pause(job) ? [{ key: "pause", label: t("downloads.action.pause"), onSelect: () => void runAction(() => api.downloadAction(job.id, "pause")) }] : []),
      ...(eligible.resume(job) ? [{ key: "resume", label: t("downloads.action.resume"), onSelect: () => void runAction(() => api.downloadAction(job.id, "resume")) }] : []),
      ...(eligible.retry(job) ? [{ key: "retry", label: t("downloads.retry"), onSelect: () => void runAction(() => api.downloadAction(job.id, "retry")) }] : []),
      ...(job.status === "completed" && job.target ? [{ key: "library", label: t("downloads.showInLibrary"), onSelect: () => onReveal(job.target) }] : []),
    ],
    eligible.move(job, admin) ? [
      { key: "top", label: t("downloads.action.moveTop"), onSelect: () => void runAction(() => api.reorderDownloads([job.id], "top")) },
      { key: "bottom", label: t("downloads.action.moveBottom"), onSelect: () => void runAction(() => api.reorderDownloads([job.id], "bottom")) },
    ] : [],
    [
      {
        key: "select",
        label: t("downloads.action.select"),
        onSelect: () => {
          setSelected((current) => new Set([...current, job.id]));
          if (phone) setSelectMode(true);
        },
      },
      {
        key: "remove",
        label: job.status === "completed" ? t("downloads.action.removeHistory") : t("downloads.action.removeQueue"),
        danger: true,
        onSelect: () => openRemove([job.id]),
      },
    ],
  ];
  const barMenuItems: DownloadMenuItem[][] = [[
    { key: "pause", label: `${t("downloads.action.pause")} · ${t("downloads.bar.ofCount", { count: counts.pause, total: counts.selected })}`, disabled: counts.pause === 0, onSelect: () => void runBulk("pause", selectedJobs.filter(eligible.pause).map((job) => job.id)) },
    { key: "resume", label: `${t("downloads.action.resume")} · ${t("downloads.bar.ofCount", { count: counts.resume, total: counts.selected })}`, disabled: counts.resume === 0, onSelect: () => void runBulk("resume", selectedJobs.filter(eligible.resume).map((job) => job.id)) },
    { key: "retry", label: `${t("downloads.retry")} · ${t("downloads.bar.ofCount", { count: counts.retry, total: counts.selected })}`, disabled: counts.retry === 0, onSelect: () => void runBulk("retry", selectedJobs.filter(eligible.retry).map((job) => job.id)) },
    ...(admin ? [
      { key: "top", label: `${t("downloads.bar.moveTop")} · ${t("downloads.bar.ofCount", { count: counts.move, total: counts.selected })}`, disabled: counts.move === 0, onSelect: () => void runMove("top") },
      { key: "bottom", label: `${t("downloads.bar.moveBottom")} · ${t("downloads.bar.ofCount", { count: counts.move, total: counts.selected })}`, disabled: counts.move === 0, onSelect: () => void runMove("bottom") },
    ] : []),
    { key: "remove", label: `${t("downloads.bar.remove")} · ${t("downloads.bar.ofCount", { count: counts.selected, total: counts.selected })}`, danger: true, onSelect: () => openRemove([...selected]) },
  ]];
  const barButton = (key: string, icon: React.ReactNode, label: string, count: number, run: () => void, className?: string) => (
    <button key={key} type="button" className={className} title={label} aria-label={`${label}: ${count}`} disabled={busy || count === 0} onClick={run}>
      {icon}<span className="dl-bar-label">{label}</span><i>{count}</i>
    </button>
  );
  const renderPager = (key: PagedSection) => {
    const total = grouped[key].length;
    if (total <= pageSize) return null;
    const pages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(sectionPages[key], pages);
    const changePage = (value: number) => {
      setSectionPages((current) => ({ ...current, [key]: value }));
      document.getElementById(`dl-${key}`)?.scrollIntoView({ block: "start" });
    };
    return <div className="dl-pager">
      <span role="status">{t("downloads.page", { page, pages, count: total })}</span>
      <button type="button" disabled={page <= 1} onClick={() => changePage(page - 1)}>{t("downloads.previous")}</button>
      <button type="button" disabled={page >= pages} onClick={() => changePage(page + 1)}>{t("downloads.next")}</button>
    </div>;
  };

  const quickFor = (job: DownloadJob) => {
    if (eligible.retry(job)) return { label: t("downloads.retry"), action: "retry" as const };
    if (job.status === "paused" && job.pauseReason === "permission") return { label: t("downloads.action.resume"), action: "resume" as const };
    if (eligible.now(job, queueWindow)) return { label: t("downloads.downloadNow"), action: "now" as const };
    return null;
  };
  const quickButton = (job: DownloadJob, quick: ReturnType<typeof quickFor>) => quick
    ? <button type="button" className="dl-quick" aria-label={`${quick.label}: ${job.title}`} disabled={busy} onClick={() => void runAction(() => api.downloadAction(job.id, quick.action))}>{quick.label}</button>
    : null;
  const pauseReasonText = (job: DownloadJob) => {
    if (job.pauseReason === "user") return t("downloads.why.user");
    if (job.pauseReason === "library") return t("downloads.why.library");
    if (job.pauseReason === "storage") return t("downloads.why.storage");
    if (job.pauseReason === "schedule") return queueWindow ? t("downloads.why.schedule", { time: queueWindow.start }) : "";
    return "";
  };
  const originText = (job: DownloadJob) => {
    if (!job.origin) return "";
    const source = [
      job.origin.addon,
      job.origin.remote ? mediaServerLabel(job.origin.remote) : undefined,
      job.origin.debrid ? "Real-Debrid" : undefined,
      job.origin.localCopy ? t("downloads.sourceLocalCopy") : undefined,
    ].filter(Boolean).join(" · ");
    return t("downloads.source", { source });
  };
  const audioText = (job: DownloadJob) => {
    const resolution = job.resolution;
    if (!resolution) return "";
    const audio = resolution.audioLanguage || resolution.audioEvidence === "none"
      ? resolution.audioEvidence === "none"
        ? t("downloads.audioUnverified", { count: resolution.checkedCandidates })
        : `${t(resolution.fallbackUsed ? "downloads.checkedFallbackSource" : "downloads.checkedSource", { audio: label(resolution.audioLanguage), count: resolution.checkedCandidates })}${resolution.audioEvidence === "listing" ? ` · ${t("downloads.audioFromListing")}` : ""}`
      : "";
    const subtitles = resolution.subtitleLanguage
      ? t("downloads.subtitleReady", { language: label(resolution.subtitleLanguage) })
      : resolution.subtitleStatus === "missing" ? t("downloads.subtitleMissing") : "";
    return [audio, subtitles].filter(Boolean).join(" · ");
  };
  const statusFor = (job: DownloadJob) => {
    if (job.status === "queued" && queueWindow && !queueWindow.open && !job.windowExempt) return { text: t("downloads.pill.windowWait"), variant: "st-schedule" };
    if (job.status !== "paused") return { text: statusLabel(job.status), variant: `st-${job.status}` };
    if (job.pauseReason === "library") return { text: t("downloads.pill.library"), variant: "st-auto" };
    if (job.pauseReason === "storage") return { text: t("downloads.pill.storage"), variant: "st-auto" };
    if (job.pauseReason === "schedule") return { text: t("downloads.pill.schedule"), variant: "st-auto" };
    if (job.pauseReason === "permission") return { text: t("downloads.pill.permission"), variant: "st-failed" };
    return { text: statusLabel("paused"), variant: "st-paused" };
  };
  const subline = (job: DownloadJob) => {
    if (job.error) return <small className="dl-sub err">{serverText(job.errorKey, job.error, job.errorVars)}</small>;
    const destination = job.target ? queueDestination(job.target, libraries) : { path: "" };
    const parts = [
      destination.library,
      job.status === "completed"
        ? t("downloads.row.completedAt", { date: formatDate(job.completedAt) })
        : job.status === "paused"
          ? pauseReasonText(job)
          : originText(job) || (job.pending ? t("downloads.sourcePickedLater") : ""),
      admin && job.mine === false ? t("downloads.row.otherAccount") : "",
    ].filter(Boolean);
    return <small className="dl-sub">{parts.join(" · ")}</small>;
  };
  const progressText = (job: DownloadJob) => job.total == null
    ? job.received > 0 ? bytes(job.received) : ""
    : job.received > 0 ? t("downloads.row.ofTotal", { received: bytes(job.received), total: bytes(job.total) }) : bytes(job.total);
  const progressPercent = (job: DownloadJob) => job.total ? Math.round(Math.min(1, job.received / job.total) * 100) : 0;
  const progressBar = (job: DownloadJob, className = "") => <div className={`dl-bar ${className}`}><i style={{ width: `${progressPercent(job)}%` }}/></div>;
  const metric = (job: DownloadJob) => {
    const position = positions.get(job.id);
    if (job.status === "waiting") {
      const percent = Math.round(job.debridProgress ?? 0);
      return <><span>{t("downloads.row.debrid", { percent })}</span><div className="dl-bar warm"><i style={{ width: `${Math.max(0, Math.min(100, percent))}%` }}/></div></>;
    }
    if (job.status === "queued") {
      const prefix = position ? `#${position}` : "";
      if (job.pending) return <><span>{prefix ? `${prefix} · ` : ""}{t("downloads.sourcePickedLater")}</span></>;
      if (queueWindow && !queueWindow.open && !job.windowExempt) return <><span>{prefix} · {t("downloads.row.startsAt", { time: queueWindow.start })}</span></>;
      return <><span>{job.total != null ? `${prefix} · ${bytes(job.total)}` : prefix}</span></>;
    }
    if (job.status === "checking") return <span>{audioText(job)}</span>;
    if (job.status === "completed") return <span>{bytes(job.total)}</span>;
    return <>
      <span>{progressText(job) && <span className="dl-of">{progressText(job)} · </span>}<span className="dl-pct">{progressPercent(job)} %</span>{job.status === "downloading" && <span className="dl-inline-speed"> · {speed(job.speed)} · {eta(job)}</span>}</span>
      {progressBar(job, job.status === "downloading" ? "" : "idle")}
    </>;
  };
  const mobileText = (job: DownloadJob) => {
    if (job.status === "waiting") return t("downloads.row.debrid", { percent: Math.round(job.debridProgress ?? 0) });
    if (job.status === "queued") {
      const detail = job.pending ? t("downloads.sourcePickedLater")
        : queueWindow && !queueWindow.open && !job.windowExempt ? t("downloads.row.startsAt", { time: queueWindow.start })
        : job.total != null ? bytes(job.total) : "";
      return [positions.has(job.id) ? `#${positions.get(job.id)}` : "", detail].filter(Boolean).join(" · ");
    }
    if (job.status === "checking") return audioText(job);
    if (job.status === "completed") return t("downloads.row.completedAt", { date: formatDate(job.completedAt) });
    const reason = job.status === "paused" ? pauseReasonText(job) : "";
    return [`${progressPercent(job)} %`, reason || progressText(job)].filter(Boolean).join(" · ");
  };
  const renderRow = (job: DownloadJob, section: DownloadSection) => {
    const state = statusFor(job);
    const quick = quickFor(job);
    const expanded = expandedJobs.has(job.id);
    const destination = job.target ? queueDestination(job.target, libraries) : { path: "" };
    const pathText = job.target ? [destination.library, destination.path].filter(Boolean).join(" · ") : job.pending ? t("downloads.sourcePickedLater") : "—";
    const elapsed = duration(job);
    return <div className="dl-row" data-id={job.id} data-status={job.status} data-selected={selected.has(job.id) ? "true" : undefined} data-expanded={expanded ? "true" : undefined} key={job.id}>
      <div className="dl-cell-check">
        <button type="button" className="dl-check" role="checkbox" aria-checked={selected.has(job.id)} aria-label={t("downloads.row.select", { title: job.title })} onClick={() => toggleSelection(job.id)}/>
      </div>
      <div className="dl-title">
        <button
          type="button"
          className="dl-disclose"
          aria-expanded={expanded}
          aria-controls={`dl-details-${job.id}`}
          aria-label={t("downloads.row.details", { title: job.title })}
          onClick={() => setExpandedJobs((current) => {
            const next = new Set(current);
            if (next.has(job.id)) next.delete(job.id);
            else next.add(job.id);
            return next;
          })}
        ><ChevronRight aria-hidden="true"/></button>
        <div className="dl-title-text">
          <div className="dl-name">
            {job.status === "completed" && job.target
              ? <button type="button" className="link-button job-link" title={t("downloads.showInLibrary")} onClick={() => onReveal(job.target)}>{job.title}</button>
              : <span>{job.title}</span>}
            {job.follow && <span className="dl-follow-pill">{t("follow.autoJob")}</span>}
          </div>
          {subline(job)}
        </div>
      </div>
      <div className="dl-cell-status">
        {quick && section === "attention" ? quickButton(job, quick) : <span className={`dl-pill ${state.variant}`}>{state.text}</span>}
      </div>
      <div className="dl-metric">{metric(job)}</div>
      <div className="dl-speed">
        {job.status === "downloading"
          ? <><b>{speed(job.speed)}</b><small>{eta(job)}</small>{job.segments && job.segments > 1 && <span className="dl-segments" title={t("downloads.segments", { count: job.segments })}>×{job.segments}</span>}</>
          : section === "attention" ? null : quickButton(job, quick)}
      </div>
      <div className="dl-mobile-meta">
        <div className="dl-mobile-line">
          <span className={`dl-pill ${state.variant}`}>{state.text}</span>
          <span className="dl-mobile-text">{mobileText(job)}</span>
          {job.status === "downloading" ? <b>{speed(job.speed)} · {eta(job)}</b> : quickButton(job, quick)}
        </div>
        {(job.status === "downloading" || job.status === "waiting" || job.status === "paused" || job.status === "failed")
          && (job.status === "waiting" ? <div className="dl-bar warm"><i style={{ width: `${Math.max(0, Math.min(100, job.debridProgress ?? 0))}%` }}/></div> : progressBar(job, job.status === "downloading" ? "" : "idle"))}
      </div>
      <div className="dl-cell-menu">
        <button
          ref={rowTrigger(job.id)}
          type="button"
          className="dl-menu-btn"
          aria-haspopup="menu"
          aria-expanded={menu?.kind === "row" && menu.id === job.id}
          aria-label={t("downloads.row.actions", { title: job.title })}
          onClick={() => setMenu((current) => current?.kind === "row" && current.id === job.id ? null : { kind: "row", id: job.id })}
        ><MoreHorizontal aria-hidden="true"/></button>
      </div>
      {expanded && <dl className="dl-details" id={`dl-details-${job.id}`}>
        {job.error && <div className="wide dl-error"><dd>{serverText(job.errorKey, job.error, job.errorVars)}</dd></div>}
        <div className="wide"><dt>{t("downloads.row.path")}</dt><dd>{pathText}</dd></div>
        {originText(job) && <div className="wide"><dd>{originText(job)}</dd></div>}
        {audioText(job) && <div className="wide"><dd>{audioText(job)}</dd></div>}
        {(["createdAt", "startedAt", "completedAt"] as const).map((field) => <div key={field}><dt>{t(`downloads.${field}`)}</dt><dd>{formatDate(job[field])}</dd></div>)}
        <div><dt>{t("downloads.duration")}</dt><dd>{elapsed == null ? "—" : t("downloads.durationValue", { hours: Math.floor(elapsed / 3600000), minutes: Math.floor(elapsed / 60000) % 60, seconds: Math.floor(elapsed / 1000) % 60 })}</dd></div>
      </dl>}
    </div>;
  };

  const changeSettings = admin && onOpenSettings
    ? <button type="button" className="link-button dl-link" onClick={onOpenSettings}>{t("downloads.changeSettings")}</button>
    : null;
  // A summary chip keeps one row: the full label shows while there is room and
  // gives way to its icon and number in a narrower page (screen readers keep it).
  const summaryChip = (key: string, className: string, icon: React.ReactNode, full: string, short: React.ReactNode, lead?: React.ReactNode) => (
    <span key={key} className={`dl-chip ${className}`} title={full}>
      {icon}{lead}<span className="dl-chip-label">{full}</span><span className="dl-chip-short" aria-hidden="true">{short}</span>
    </span>
  );
  const limitText = speedLimitMbps == null ? "" : t("downloads.speedLimited", { limit: speedLimitMbps });
  const limitBody = <>
    <Gauge aria-hidden="true"/>
    <span aria-hidden="true">{t("settings.speedLimitValue", { limit: speedLimitMbps ?? 0 })}</span>
    <span className="visually-hidden">{limitText}</span>
  </>;
  return <section className={`dl-page${counts.selected > 0 ? " dl-has-selection" : ""}`} data-selecting={selecting ? "true" : undefined}>
    <div className="dl-head">
      <Heading eyebrow={t("downloads.eyebrow")} title={t("downloads.title")}/>
      <div className="dl-summary">
        {jobs.length > 0 && activeJobs.length > 0 && summaryChip("active", "dl-active", <Download aria-hidden="true"/>, t("downloads.summary.active", { count: activeJobs.length }), `· ${activeJobs.length}`, <b>{speed(activeJobs.reduce((sum, job) => sum + job.speed, 0))}</b>)}
        {jobs.length > 0 && summaryChip("queued", "", <ListOrdered aria-hidden="true"/>, t("downloads.summary.queued", { count: summaryQueued }), summaryQueued)}
        {jobs.length > 0 && summaryAttention > 0 && summaryChip("attention", "dl-attention", <TriangleAlert aria-hidden="true"/>, t("downloads.summary.attention", { count: summaryAttention }), summaryAttention)}
        {speedLimitMbps != null && (admin && onOpenSettings
          ? <button type="button" className="dl-chip dl-limit" title={`${limitText} ${t("downloads.changeSettings")}`} onClick={onOpenSettings}>{limitBody}<span className="dl-link">{t("downloads.changeSettings")}</span></button>
          : <span className="dl-chip dl-limit" title={limitText}>{limitBody}</span>)}
      </div>
    </div>
    {known && failed && <div className="dl-banner stop" role="status">{t("tv.downloads.loadError")} <button type="button" className="link-button dl-link" onClick={() => void refresh()}>{t("common.retry")}</button></div>}
    {halt && <div className="dl-banner stop" role="status">{serverText(halt.messageKey, halt.message)} {t("downloads.haltResumes")}</div>}
    {queueWindow && !queueWindow.open && <div className="dl-banner info" role="status">{t("downloads.windowClosed", { start: queueWindow.start, end: queueWindow.end, zone: queueWindow.timeZone })} {changeSettings}</div>}
    {pocket && <PocketSection titles={pocket} onOpen={onOpenDevice} profiles={sourceProfiles} preferredProfileId={preferredProfileId}/>}
    {(jobs.length > 0 || deviceTransfers.length > 0) && <>
      <div className="dl-toolbar">
        <label className="dl-search">
          <Search aria-hidden="true"/>
          <input autoCorrect="off" aria-label={t("downloads.search")} placeholder={t("downloads.searchPlaceholder")} value={query} onChange={(event) => setQuery(event.target.value)}/>
        </label>
        <button type="button" className="dl-more-filters" aria-expanded={filtersOpen} onClick={() => setFiltersOpen((open) => !open)}>
          {t("downloads.moreFilters")}{activeFilterCount > 0 && <span>{activeFilterCount}</span>}<ChevronDown aria-hidden="true"/>
        </button>
        <button
          type="button"
          className="dl-select-toggle"
          aria-pressed={selectMode}
          onClick={() => {
            if (selectMode) setSelected(new Set());
            setSelectMode(!selectMode);
          }}
        >{selectMode ? t("downloads.selectModeDone") : t("downloads.selectMode")}</button>
      </div>
      {filtersOpen && <div className="dl-filters">
        <label>{t("downloads.filterStatus")}<select aria-label={t("downloads.filterStatus")} value={status} onChange={(event) => onPrefs({ ...prefs, status: event.target.value as DownloadStatusFilter })}><option value="">{t("downloads.all")}</option>{(["queued", "waiting", "checking", "downloading", "paused", "completed", "failed"] as const).map((value) => <option key={value} value={value}>{statusLabel(value)}</option>)}</select></label>
        <label>{t("downloads.sort")}<select aria-label={t("downloads.sort")} value={sort} onChange={(event) => onPrefs({ ...prefs, sort: event.target.value as DownloadSort })}>{(["order", "titleSort", "createdAt", "startedAt", "completedAt", "duration"] as const).map((value) => <option key={value} value={value}>{t(`downloads.${value}`)}</option>)}</select></label>
        <label>{t("downloads.direction")}<select aria-label={t("downloads.direction")} value={direction} onChange={(event) => onPrefs({ ...prefs, direction: event.target.value as LibraryOrder })}><option value="asc">{t("downloads.asc")}</option><option value="desc">{t("downloads.desc")}</option></select></label>
        <label>{t("downloads.dateField")}<select aria-label={t("downloads.dateField")} value={dateField} onChange={(event) => onPrefs({ ...prefs, dateField: event.target.value as DownloadDateField })}>{(["createdAt", "startedAt", "completedAt"] as const).map((value) => <option key={value} value={value}>{t(`downloads.${value}`)}</option>)}</select></label>
        <label>{t("downloads.from")}<input aria-label={t("downloads.from")} type="date" value={from} max={to || undefined} onChange={(event) => setFrom(event.target.value)}/></label>
        <label>{t("downloads.to")}<input aria-label={t("downloads.to")} type="date" value={to} min={from || undefined} onChange={(event) => setTo(event.target.value)}/></label>
        <label>{t("downloads.pageSize")}<select aria-label={t("downloads.pageSize")} value={pageSize} onChange={(event) => onPrefs({ ...prefs, pageSize: Number(event.target.value) as DownloadPageSize })}>{[20, 50, 100].map((size) => <option key={size}>{size}</option>)}</select></label>
        <button type="button" onClick={() => { setQuery(""); setFrom(""); setTo(""); onPrefs({ ...prefs, status: "" }); }}>{t("downloads.reset")}</button>
      </div>}
      {(status || from || to || sort !== "order" || direction !== "asc") && <div className="dl-chips">
        {status && (() => {
          const label = t("downloads.chip.status", { value: statusLabel(status) });
          return <span className="dl-chip dl-filter-chip">{label}<button type="button" aria-label={t("downloads.chip.remove", { name: label })} onClick={() => onPrefs({ ...prefs, status: "" })}><X aria-hidden="true"/></button></span>;
        })()}
        {(from || to) && (() => {
          const range = from && to ? `${from} – ${to}` : from || to;
          const label = t("downloads.chip.dates", { field: t(`downloads.${dateField}`), range });
          return <span className="dl-chip dl-filter-chip">{label}<button type="button" aria-label={t("downloads.chip.remove", { name: label })} onClick={() => { setFrom(""); setTo(""); }}><X aria-hidden="true"/></button></span>;
        })()}
        {(sort !== "order" || direction !== "asc") && (() => {
          const label = t("downloads.chip.sort", { value: `${t(`downloads.${sort}`)} ${direction === "asc" ? "↑" : "↓"}` });
          return <span className="dl-chip dl-filter-chip">{label}<button type="button" aria-label={t("downloads.chip.remove", { name: label })} onClick={() => onPrefs({ ...prefs, sort: "order", direction: "asc" })}><X aria-hidden="true"/></button></span>;
        })()}
      </div>}
      {result && <div className="dl-result" role="status"><span>{result.text}</span><button type="button" aria-label={t("common.close")} onClick={() => setResult(null)}><X aria-hidden="true"/></button></div>}
    </>}
    {jobs.length === 0 && deviceTransfers.length === 0
      ? pocket?.length ? null : !known ? failed
        ? <Empty icon={<Download/>} title={t("tv.downloads.loadError")} onRetry={() => void refresh()}/>
        : <div className="loading">{t("common.loading")}</div> : <Empty icon={<Download/>} title={t("downloads.emptyTitle")} text={pocket ? t("downloads.pocket.empty", { save: t("library.downloadToDevice") }) : t("downloads.emptyText")}/>
      : <>
        {jobs.length > 0 && filtered.length === 0 && <div className="dl-empty"><h3>{t("downloads.noMatches")}</h3><button type="button" onClick={() => { setQuery(""); setFrom(""); setTo(""); onPrefs({ ...prefs, status: "" }); }}>{t("downloads.reset")}</button></div>}
        {SECTIONS.map(({ key, heading }) => {
          const items = grouped[key];
          if (!items.length) return null;
          const visible = visibleFor(key);
          const selectedVisible = visible.filter((job) => selected.has(job.id)).length;
          const allVisible = visible.length > 0 && selectedVisible === visible.length;
          const someVisible = selectedVisible > 0;
          const allSelected = items.every((job) => selected.has(job.id));
          const sectionName = t(heading);
          const paged = items.length > visible.length;
          const collapsed = key === "completed" && !completedOpen;
          const body = !collapsed && <>
            {key !== "active" && allVisible && items.length > visible.length && <div className="dl-select-banner">
              <span>{allSelected ? t("downloads.select.all", { count: items.length, section: sectionName }) : t("downloads.select.page", { count: visible.length })}</span>
              <button
                type="button"
                className="link-button"
                onClick={() => {
                  if (allSelected) setSelected(new Set());
                  else setSelected((current) => new Set([...current, ...items.map((job) => job.id)]));
                }}
              >{allSelected ? t("downloads.select.clear") : t("downloads.select.allMatching", { count: items.length, section: sectionName })}</button>
            </div>}
            {visible.map((job) => renderRow(job, key))}
            {key !== "active" && renderPager(key)}
          </>;
          const failed = items.filter(eligible.retry).length;
          const manualPaused = items.filter((job) => job.pauseReason === "user").length;
          const sectionSpeed = items.reduce((sum, job) => sum + job.speed, 0);
          return <section id={`dl-${key}`} className={`dl-section dl-section-${key}`} aria-labelledby={`dl-heading-${key}`} key={key}>
            <div className="dl-sec-head">
              <button
                type="button"
                className="dl-check"
                role="checkbox"
                aria-checked={allVisible ? "true" : someVisible ? "mixed" : "false"}
                aria-label={paged ? t("downloads.row.selectPage", { section: sectionName }) : t("downloads.row.selectSection", { section: sectionName })}
                disabled={visible.length === 0}
                onClick={() => setSelected((current) => {
                  const next = new Set(current);
                  for (const job of visible) {
                    if (allVisible) next.delete(job.id);
                    else next.add(job.id);
                  }
                  return next;
                })}
              />
              <h2 id={`dl-heading-${key}`}>
                {key === "completed"
                  ? <button type="button" className="dl-sec-toggle" aria-expanded={completedOpen} aria-controls="dl-completed-content" onClick={() => setCompletedOpen((open) => !open)}>
                    <span className="dl-dot"/><span>{t(heading)}</span><span className="dl-count">{items.length}</span><ChevronDown aria-hidden="true"/>
                  </button>
                  : <><span className="dl-dot"/><span>{t(heading)}</span><span className="dl-count">{items.length}</span></>}
              </h2>
              <span className="dl-spacer"/>
              {key === "attention" && failed > 0 && <button type="button" className="dl-sec-action" disabled={busy} onClick={() => void runBulk("retry", items.filter(eligible.retry).map((job) => job.id))}>{t("downloads.action.retryFailed", { count: failed })}</button>}
              {key === "active" && <span className="dl-live">{speed(sectionSpeed)}</span>}
              {key === "paused" && manualPaused > 0 && <button type="button" className="dl-sec-action" disabled={busy} onClick={() => void runBulk("resume", items.filter((job) => job.pauseReason === "user").map((job) => job.id))}>{t("downloads.action.resumeManual", { count: manualPaused })}</button>}
              {key === "completed" && admin && <button type="button" className="dl-sec-action danger" disabled={busy} onClick={() => openRemove(grouped.completed.map((job) => job.id), !(query || status || from || to))}>{t("downloads.clearCompleted")}</button>}
            </div>
            {body && <div className="dl-section-body" id={key === "completed" ? "dl-completed-content" : undefined}>{body}</div>}
          </section>;
        })}
        {deviceTransfers.length > 0 && <section id="dl-device" className="dl-section dl-section-device" aria-labelledby="dl-heading-device">
          <div className="dl-sec-head">
            <h2 id="dl-heading-device"><span className="dl-dot"/><span>{t("downloads.section.device")}</span><span className="dl-count">{deviceTransfers.length}</span></h2>
            <span className="dl-spacer"/>
            {deviceTransfers.some((item) => item.state !== "running") && <button type="button" className="dl-device-clear" disabled={busy} onClick={() => void runAction(api.clearDeviceTransfers)}>{t("downloads.device.clear")}</button>}
          </div>
          <div className="dl-section-body">
            {deviceTransfers.map((item) => {
              const state = deviceStatus(item.state);
              return <div className="dl-row dl-device-row" data-id={item.id} data-status={state} data-kind="device" key={item.id}>
                <div className="dl-title">
                  <div className="dl-title-text">
                    <div className="dl-name"><span>{item.filename}</span></div>
                    <small className="dl-sub">{item.source === "library" ? t("downloads.device.source.library") : item.source === "addon" ? t("downloads.device.source.addon", { addon: item.addonName ?? "" }) : t("downloads.device.source.hls")}</small>
                    {admin && <small className="dl-sub dl-device-user">{t("downloads.device.user", { username: item.username ?? "" })}</small>}
                  </div>
                </div>
                <div className="dl-cell-status"><span className={`dl-pill st-${state}`}>{t(`downloads.device.state.${item.state}`)}</span></div>
                <div className="dl-metric"><span>{item.total != null ? t("downloads.row.ofTotal", { received: bytes(item.sent), total: bytes(item.total) }) : bytes(item.sent)}</span><div className={`dl-bar${item.total == null ? " indeterminate" : ""}`}><i style={item.total != null ? { width: `${Math.min(100, item.sent / item.total * 100)}%` } : undefined}/></div></div>
                <div className="dl-speed">{item.state === "running" && <b>{speed(item.speed)}</b>}</div>
                <div className="dl-mobile-meta"><div className="dl-mobile-line"><span className={`dl-pill st-${state}`}>{t(`downloads.device.state.${item.state}`)}</span><span className="dl-mobile-text">{item.total != null ? t("downloads.row.ofTotal", { received: bytes(item.sent), total: bytes(item.total) }) : bytes(item.sent)}</span>{item.state === "running" && <b>{speed(item.speed)}</b>}</div><div className={`dl-bar${item.total == null ? " indeterminate" : ""}`}><i style={item.total != null ? { width: `${Math.min(100, item.sent / item.total * 100)}%` } : undefined}/></div></div>
                <div className="dl-cell-menu">{item.state === "running" && <button type="button" className="dl-stop" title={t("downloads.device.abort")} aria-label={t("downloads.device.abort")} disabled={busy} onClick={() => void runAction(() => api.abortDeviceTransfer(item.id))}><X aria-hidden="true"/></button>}</div>
              </div>;
            })}
          </div>
        </section>}
      </>}

    {counts.selected > 0 && <div className="dl-selbar" role="region" aria-label={t("downloads.bar.label")}>
      <div className="dl-sel-count"><b>{t("downloads.bar.selected", { count: counts.selected })}</b>{offPage > 0 && <small>{t("downloads.bar.offPage", { count: offPage })}</small>}</div>
      <div className="dl-selbar-full">
        {barButton("pause", <Pause aria-hidden="true"/>, t("downloads.action.pause"), counts.pause, () => void runBulk("pause", selectedJobs.filter(eligible.pause).map((job) => job.id)))}
        {barButton("resume", <Play aria-hidden="true"/>, t("downloads.action.resume"), counts.resume, () => void runBulk("resume", selectedJobs.filter(eligible.resume).map((job) => job.id)))}
        {barButton("retry", <RefreshCw aria-hidden="true"/>, t("downloads.retry"), counts.retry, () => void runBulk("retry", selectedJobs.filter(eligible.retry).map((job) => job.id)))}
        {admin && <>
          {barButton("top", <ArrowUpToLine aria-hidden="true"/>, t("downloads.bar.moveTop"), counts.move, () => void runMove("top"), "dl-bar-move")}
          {barButton("bottom", <ArrowDownToLine aria-hidden="true"/>, t("downloads.bar.moveBottom"), counts.move, () => void runMove("bottom"), "dl-bar-move")}
        </>}
        {barButton("remove", <Trash2 aria-hidden="true"/>, t("downloads.bar.remove"), counts.selected, () => openRemove([...selected]), "danger")}
        {admin && <button type="button" className="dl-bar-more-inline" title={t("downloads.bar.more")} aria-label={t("downloads.bar.more")} aria-haspopup="menu" aria-expanded={menu?.kind === "bar"} disabled={busy} onClick={(event) => { barMoreTrigger.current = event.currentTarget; setMenu((current) => current?.kind === "bar" ? null : { kind: "bar" }); }}><MoreHorizontal aria-hidden="true"/></button>}
      </div>
      <button type="button" className="dl-selbar-close" aria-label={t("downloads.select.clear")} onClick={() => setSelected(new Set())}><X aria-hidden="true"/></button>
    </div>}

    {rowMenuJob && <DownloadRowMenu
      open={menu?.kind === "row"}
      label={t("downloads.row.actions", { title: rowMenuJob.title })}
      groups={rowMenuGroups(rowMenuJob)}
      trigger={rowTrigger(rowMenuJob.id)}
      onClose={closeMenu}
    />}
    <DownloadRowMenu
      open={menu?.kind === "bar"}
      label={t("downloads.bar.moreTitle", { count: counts.selected })}
      groups={barMenuItems}
      trigger={barMoreTrigger}
      onClose={closeMenu}
    />
    {removeJobs && <DownloadsRemoveDialog
      jobs={removeJobs}
      onClose={() => setRemoveJobs(null)}
      onConfirm={(ids) => {
        setRemoveJobs(null);
        if (clearing) void runAction(api.clearCompleted);
        else void runBulk("remove", ids);
      }}
    />}
  </section>;
}

const deviceStatus = (state: DeviceTransfer["state"]) => state === "running" ? "downloading" : state === "completed" ? "completed" : "failed";
