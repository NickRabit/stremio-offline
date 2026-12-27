import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import { Link2 } from "lucide-react";
import { renderSVG } from "uqr";
import { api, ApiError } from "./api";
import { askConfirm } from "./confirm-dialog";
import { localeTag, useI18n } from "./i18n";
import { SettingsLoad, SettingsSectionHead } from "./settings-ui";
import type { TrackerConnectStatus, TrackerOverview } from "./types";

const POLL_MS = 3_000;

const trackersUnavailable = (error: unknown) =>
  error instanceof ApiError && error.status === 409 && error.messageKey === "err.trackersUnavailable";

export function TraktAccountCard(props: {
  restricted: boolean;
  trackProgress: boolean;
  admin: boolean;
  onOpenServices(): void;
  onNotify(text: string): void;
  onError(error: unknown): void;
}): JSX.Element | null {
  const { restricted, trackProgress, admin, onOpenServices, onNotify, onError } = props;
  const { t } = useI18n();
  const [overview, setOverview] = useState<TrackerOverview | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [connectStatus, setConnectStatus] = useState<TrackerConnectStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  const [failed, setFailed] = useState(false);
  const overviewGeneration = useRef(0);
  const pollGeneration = useRef(0);
  const pollTimer = useRef<number | undefined>(undefined);
  const syncTimer = useRef<number | undefined>(undefined);
  // The last sync time seen when Sync now was pressed: undefined when no sync was asked for,
  // null when Trakt had never been read. Only a newer time is announced as done.
  const syncFrom = useRef<string | null | undefined>(undefined);
  const notifyRef = useRef(onNotify);
  const errorRef = useRef(onError);
  notifyRef.current = onNotify;
  errorRef.current = onError;

  const clearPoll = () => {
    window.clearTimeout(pollTimer.current);
    pollTimer.current = undefined;
  };

  const loadOverview = async (): Promise<boolean> => {
    const request = ++overviewGeneration.current;
    setFailed(false);
    try {
      const next = await api.trackers();
      if (!mounted.current || request !== overviewGeneration.current) return false;
      setUnavailable(false);
      setOverview(next);
      return true;
    } catch (error) {
      if (!mounted.current || request !== overviewGeneration.current) return false;
      if (trackersUnavailable(error)) {
        setOverview(null);
        setUnavailable(true);
      } else {
        setFailed(true);
        errorRef.current(error);
      }
      return false;
    }
  };

  const schedulePoll = () => {
    clearPoll();
    const generation = ++pollGeneration.current;
    pollTimer.current = window.setTimeout(() => {
      pollTimer.current = undefined;
      void poll(generation);
    }, POLL_MS);
  };

  const acceptStatus = (next: TrackerConnectStatus) => {
    clearPoll();
    pollGeneration.current += 1;
    setConnectStatus(next);
    if (next.status === "pending") {
      schedulePoll();
      return;
    }
    if (next.status === "linked") {
      notifyRef.current(t("trakt.linkedNotice", { name: next.serviceUserName }));
      void loadOverview().then(() => {
        if (mounted.current) setConnectStatus((current) => current === next ? null : current);
      });
    }
  };

  const poll = async (generation: number) => {
    if (!mounted.current || generation !== pollGeneration.current) return;
    try {
      const next = await api.traktConnectStatus();
      if (!mounted.current || generation !== pollGeneration.current) return;
      acceptStatus(next);
    } catch (error) {
      if (!mounted.current || generation !== pollGeneration.current) return;
      clearPoll();
      pollGeneration.current += 1;
      errorRef.current(error);
    }
  };

  useEffect(() => {
    mounted.current = true;
    void loadOverview();
    // A code started before the page was left is still being polled by the server: pick it
    // up again rather than offer a second Connect. Restricted mode refuses this read.
    if (!restricted) {
      const generation = ++pollGeneration.current;
      void api.traktConnectStatus().then((next) => {
        if (!mounted.current || generation !== pollGeneration.current) return;
        if (next.status === "pending") acceptStatus(next);
      }).catch(() => undefined);
    }
    return () => {
      mounted.current = false;
      overviewGeneration.current += 1;
      pollGeneration.current += 1;
      clearPoll();
      window.clearTimeout(syncTimer.current);
    };
  }, []);

  const traktLink = overview?.links?.find((candidate) => candidate.provider === "trakt");
  const syncing = traktLink?.syncing === true;
  // While the server reads Trakt history, re-read the overview so the card shows when it ends;
  // a failed read tries again rather than leaving the card on "reading".
  useEffect(() => {
    if (!syncing) {
      const from = syncFrom.current;
      if (from !== undefined) {
        syncFrom.current = undefined;
        if (traktLink?.lastSyncAt && traktLink.lastSyncAt !== from) notifyRef.current(t("trakt.synced"));
      }
      return;
    }
    const schedule = () => {
      window.clearTimeout(syncTimer.current);
      syncTimer.current = window.setTimeout(() => {
        syncTimer.current = undefined;
        void loadOverview().then((loaded) => {
          if (!loaded && mounted.current) schedule();
        });
      }, POLL_MS);
    };
    schedule();
    return () => window.clearTimeout(syncTimer.current);
  }, [overview]);

  const syncNow = async () => {
    setBusy(true);
    try {
      const before = traktLink?.lastSyncAt ?? null;
      await api.syncTrakt();
      if (!mounted.current) return;
      syncFrom.current = before;
      await loadOverview();
    } catch (error) {
      if (mounted.current) errorRef.current(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const start = async () => {
    clearPoll();
    pollGeneration.current += 1;
    setBusy(true);
    try {
      const next = await api.startTraktConnect();
      if (mounted.current) acceptStatus(next);
    } catch (error) {
      if (mounted.current) errorRef.current(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const cancel = async () => {
    clearPoll();
    pollGeneration.current += 1;
    setBusy(true);
    try {
      await api.cancelTraktConnect();
      if (mounted.current) setConnectStatus(null);
    } catch (error) {
      if (mounted.current) errorRef.current(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const disconnect = async () => {
    if (!await askConfirm(t("trakt.disconnectConfirm"), t("trakt.disconnect"))) return;
    setBusy(true);
    try {
      await api.disconnectTrakt();
      if (!mounted.current) return;
      syncFrom.current = undefined;
      setOverview(null);
      notifyRef.current(t("trakt.disconnected"));
      await loadOverview();
    } catch (error) {
      if (mounted.current) errorRef.current(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const pending = connectStatus?.status === "pending" ? connectStatus : null;
  const qr = useMemo(() => pending
    ? renderSVG(pending.verificationUrl, { ecc: "M", border: 1 })
    : "", [pending]);
  const link = overview?.links?.find((candidate) => candidate.provider === "trakt");
  const linkedName = link?.serviceUserName
    ?? (connectStatus?.status === "linked" ? connectStatus.serviceUserName : undefined);
  const finalStatus = connectStatus && (connectStatus.status === "denied"
    || connectStatus.status === "expired"
    || connectStatus.status === "failed") ? connectStatus : null;
  const canConnect = !restricted && overview?.clientIdConfigured === true && overview.keyAvailable;
  const connectButton = () => <button type="button" className="primary" disabled={busy} onClick={() => void start()}>
    {t("trakt.connect")}
  </button>;

  return <section className="panel settings-section trakt-section">
    <SettingsSectionHead icon={<Link2/>} title={t("trakt.title")} text={t("trakt.sectionText")}/>
    {unavailable
      ? <p>{t("trakt.unavailable")}</p>
      : !overview
        ? <SettingsLoad failed={failed} onRetry={() => void loadOverview()}/>
        : pending
          ? <>
            <div className="scan-block">
              <p>{t("trakt.codeLead")}</p>
              <code className="pair-device-code trakt-code">{pending.userCode}</code>
              <p><a href={pending.verificationUrl} target="_blank" rel="noreferrer">{pending.verificationUrl}</a></p>
              {qr && <img className="two-factor-qr phone-sign-in-qr" src={"data:image/svg+xml;utf8," + encodeURIComponent(qr)}
                alt="" data-link={pending.verificationUrl}/>}
              <p className="credentials-status" role="status">{t("trakt.waiting")}</p>
            </div>
            {!restricted && <div className="setting-actions">
              <button type="button" disabled={busy} onClick={() => void cancel()}>{t("common.cancel")}</button>
            </div>}
          </>
          : finalStatus
            ? <>
              <p className="notice" role="status">
                {t(finalStatus.status === "denied" ? "trakt.denied"
                  : finalStatus.status === "expired" ? "trakt.expired" : "trakt.failed")}
              </p>
              {canConnect && <div className="setting-actions">{connectButton()}</div>}
            </>
            : linkedName
              ? <>
                <p className="credentials-status" role="status">{t("trakt.linkedAs", { name: linkedName })}</p>
                {link?.state === "needs-sign-in" && <p className="notice">{t("trakt.needsSignIn")}</p>}
                {link?.state === "limit" && <p className="notice">{t("trakt.limit")}</p>}
                {(link?.pending ?? 0) > 0 && <p>{t("trakt.pending", { count: link!.pending })}</p>}
                {(link?.couldNotSend ?? 0) > 0 && <p>{t("trakt.couldNotSend", { count: link!.couldNotSend })}</p>}
                {link && <p className="credentials-status muted" role="status">
                  {link.syncing ? t("trakt.syncing")
                    : link.lastSyncAt ? t("trakt.lastSync", { when: new Date(link.lastSyncAt).toLocaleString(localeTag(), { dateStyle: "short", timeStyle: "short" }) })
                      : t("trakt.notSynced")}
                </p>}
                {(link?.skipped ?? 0) > 0 && <p>{t("trakt.skipped", { count: link!.skipped! })}</p>}
                <small className="setting-note">{t("trakt.syncNote")}</small>
                <small className="setting-note">{t("trakt.mediaServersNote")}</small>
                {!trackProgress && <p className="notice">{t("trakt.trackingOff")}</p>}
                {!restricted && <div className="setting-actions">
                  {link?.state === "needs-sign-in" && connectButton()}
                  {link && link.state !== "needs-sign-in" && <button type="button" disabled={busy || link.syncing === true}
                    onClick={() => void syncNow()}>{t("trakt.syncNow")}</button>}
                  <button type="button" className="danger" disabled={busy} onClick={() => void disconnect()}>
                    {t("trakt.disconnect")}
                  </button>
                </div>}
              </>
              : <>
                {!overview.enabled
                  ? <p>{t("trakt.unavailable")}</p>
                  : <>
                    {!overview.clientIdConfigured && <>
                      <p>{t("trakt.noClientId")}</p>
                      {!restricted && admin && <div className="setting-actions">
                        <button type="button" onClick={onOpenServices}>{t("trakt.openServices")}</button>
                      </div>}
                    </>}
                    {!overview.keyAvailable && <p>{t("trakt.noKey")}</p>}
                    {overview.clientIdConfigured && overview.keyAvailable && <>
                        <p>{t("trakt.notLinked")}</p>
                        {canConnect && <div className="setting-actions">{connectButton()}</div>}
                    </>}
                  </>}
              </>}
    <small className="setting-note">{t("trakt.attribution")}</small>
  </section>;
}
