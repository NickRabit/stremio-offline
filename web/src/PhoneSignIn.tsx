import { useEffect, useMemo, useRef, useState } from "react";
import { renderSVG } from "uqr";
import { announceAccountChange, api, ApiError, describeError } from "./api";
import { deviceName } from "./device-name";
import { useI18n } from "./i18n";
import { viewerIdentity } from "./push-subscription";
import { changeViewer, reconcileViewer } from "./push-viewer";
import { withSignInLock } from "./sign-in-lock";
import type { PairingStart, Session } from "./types";

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

const LOOPBACK = /^(?:localhost|.*\.localhost|127(?:\.\d{1,3}){3}|\[?::1\]?|0\.0\.0\.0)$/i;

export const isLoopbackHost = (hostname: string) => LOOPBACK.test(hostname);

/** The approval link a phone opens: this page's own address, reverse-proxy prefix included,
 *  unless that address is loopback and would open the phone itself. Then only an address the
 *  operator configured is used, and without one there is no link at all. */
export function phoneApprovalUrl(code: string, here: URL, publicUrl?: string): string | null {
  let base: URL;
  if (!isLoopbackHost(here.hostname)) {
    const path = here.pathname.endsWith("/") ? here.pathname : here.pathname.replace(/[^/]*\.html?$/i, "");
    base = new URL(path.endsWith("/") ? path : `${path}/`, here.origin);
  } else if (publicUrl) {
    base = new URL(publicUrl);
  } else {
    return null;
  }
  base.searchParams.set("pair", code);
  return base.href;
}

/** What the approving phone shows as the device asking to sign in. */
export function browserDeviceLabel(ua = navigator.userAgent): string {
  const browser = /Edg\//.test(ua) ? "Edge"
    : /OPR\//.test(ua) ? "Opera"
    : /Firefox\/|FxiOS\//.test(ua) ? "Firefox"
    : /Chrome\/|CriOS\//.test(ua) ? "Chrome"
    : /Safari\//.test(ua) ? "Safari"
    : "Browser";
  const os = /iPhone|iPad|iPod/.test(ua) ? "iOS"
    : /Android/.test(ua) ? "Android"
    : /CrOS/.test(ua) ? "ChromeOS"
    : /Mac OS X|Macintosh/.test(ua) ? "macOS"
    : /Windows/.test(ua) ? "Windows"
    : /Linux/.test(ua) ? "Linux"
    : "";
  return os ? `${browser} · ${os}` : browser;
}

type Phase = "starting" | "waiting" | "signingIn" | "expired" | "denied" | "failed";

/** Signs this browser in through a phone that approves it. The private poll token lives only
 *  in this component; the QR carries the approval link and the short code. Every request it
 *  gives up on -- cancelled, expired, replaced or left behind -- is cancelled on the server,
 *  which also revokes a session an answer still in flight had already issued. */
const pause = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

/** A cancel that revokes an issued session must not be lost to one failed request. */
async function cancelFirmly(pollToken: string): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await api.cancelPairing(pollToken);
      return;
    } catch (value) {
      if (value instanceof ApiError && value.status === 400) return;
      if (attempt < 3) await pause(attempt * 1000);
    }
  }
}

export function PhoneSignIn({ adding = false, onSession, onCancel }: {
  /** Another account is signed in and is to be replaced; otherwise its session wins. */
  adding?: boolean;
  onSession: (session: Session) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const generation = useRef(0);
  const token = useRef<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const inFlight = useRef<Promise<{ answer: Awaited<ReturnType<typeof api.pollPairing>>; me: Awaited<ReturnType<typeof api.me>> | null }> | null>(null);
  const interval = useRef(5);
  const [started, setStarted] = useState<(PairingStart & { deadline: number }) | null>(null);
  const [phase, setPhase] = useState<Phase>("starting");
  const [remaining, setRemaining] = useState(0);
  const [error, setError] = useState("");
  const [ban, setBan] = useState("");
  const [leaving, setLeaving] = useState(false);

  const link = useMemo(() => started ? phoneApprovalUrl(started.code, new URL(location.href), started.publicUrl) : null, [started]);
  const qr = useMemo(() => link ? renderSVG(link, { ecc: "M", border: 1 }) : "", [link]);

  const stop = () => {
    generation.current += 1;
    window.clearTimeout(timer.current);
    timer.current = undefined;
  };

  /** Stops this request and waits until nothing it started can still sign the browser in.
   *  True when an approval replaced the account that was here first: the session of that one is
   *  over, so taking the new one back would leave nobody signed in. */
  const abandon = async (): Promise<boolean> => {
    stop();
    const pending = token.current;
    token.current = null;
    const last = await inFlight.current?.catch(() => undefined);
    if (adding && last && last.answer.status !== "pending") {
      const me = await api.me().catch(() => null);
      if (me && !("setup" in me)) {
        announceAccountChange();
        await reconcileViewer(viewerIdentity(me));
        onSession(me);
        return true;
      }
    }
    if (pending) await cancelFirmly(pending);
    return false;
  };

  /** Enters as the session the browser holds now. When that is not the account that approved,
   *  a newer sign-in in another tab won: the session this request issued is revoked unused. */
  const enter = async (current: number, me: Awaited<ReturnType<typeof api.me>> | null, username?: string) => {
    if (current !== generation.current) return;
    if (!me || "setup" in me) {
      setPhase("failed");
      setError(t("err.pairInvalid"));
      return;
    }
    const pending = token.current;
    // The session is this browser's now: leaving the screen must not cancel it.
    token.current = null;
    stop();
    if (pending && username !== undefined && me.username !== username) await cancelFirmly(pending);
    // The cookie now names this account: record it before anything titled can be shown for it.
    await reconcileViewer(viewerIdentity(me));
    onSession(me);
  };

  const poll = async (current: number) => {
    const pollToken = token.current;
    if (!pollToken || current !== generation.current) return;
    // Under the sign-in lock, and /auth/me with it, so no other tab's sign-in lands in between.
    const request = withSignInLock(async () => {
      const answer = await api.pollPairing(pollToken, !adding);
      if (answer.status !== "pending" && current === generation.current) announceAccountChange();
      if (answer.status === "pending" || current !== generation.current) return { answer, me: null };
      setPhase("signingIn");
      if (!adding) return { answer, me: await api.me().catch(() => null) };
      // Notifications of the account that was here until now stop before the new one is shown.
      let me: Awaited<ReturnType<typeof api.me>> | null = null;
      await changeViewer(async () => undefined, async () => {
        me = await api.me().catch(() => null);
        return viewerIdentity(me);
      });
      return { answer, me };
    });
    inFlight.current = request;
    let result: Awaited<typeof request>;
    try {
      result = await request;
    } catch (value) {
      if (current !== generation.current) return;
      if (value instanceof ApiError && value.messageKey === "err.pairAlreadySignedIn") {
        // A password sign-in in another tab won: carry on as that session.
        token.current = null;
        setPhase("signingIn");
        await enter(current, await api.me().catch(() => null));
        return;
      }
      if (value instanceof ApiError && (value.status === 410 || value.status === 400)) {
        token.current = null;
        stop();
        setPhase("denied");
        return;
      }
      const banSeconds = value instanceof ApiError ? Number(value.vars?.seconds) : NaN;
      // A timed ban that names no usable wait cannot be resumed on time, so it ends like a
      // permanent one rather than polling into it at the base interval.
      const timedBan = value instanceof ApiError && value.messageKey === "err.signInBanned";
      if (value instanceof ApiError && (value.messageKey === "err.signInBannedPermanent"
        || (timedBan && !(Number.isFinite(banSeconds) && banSeconds > 0)))) {
        stop();
        setPhase("failed");
        setError(describeError(value));
        return;
      }
      if (timedBan) {
        if (!started || Date.now() + banSeconds * 1000 >= started.deadline) {
          stop();
          setPhase("failed");
          setError(describeError(value));
          return;
        }
        setPhase("waiting");
        setError("");
        setBan(describeError(value));
        schedule(current, banSeconds);
        return;
      }
      const seconds = value instanceof ApiError && value.status === 429 ? Number(value.vars?.seconds) : NaN;
      if (value instanceof ApiError && value.status !== 429 && value.status !== 408 && value.status < 500) {
        stop();
        setPhase("failed");
        setError(describeError(value));
        return;
      }
      // A busy or unreachable server is worth asking again until the code runs out; the ban it
      // may have answered before no longer stands, so its line goes.
      setBan("");
      schedule(current, Number.isFinite(seconds) && seconds > 0 ? seconds : undefined);
      return;
    } finally {
      if (inFlight.current === request) inFlight.current = null;
    }
    if (current !== generation.current) return;
    setBan("");
    if (result.answer.status === "pending") schedule(current);
    else await enter(current, result.me, result.answer.username);
  };

  const schedule = (current: number, seconds?: number) => {
    if (current !== generation.current) return;
    timer.current = window.setTimeout(() => void poll(current), Math.max(interval.current, seconds ?? 0) * 1000);
  };

  const begin = async () => {
    stop();
    const current = generation.current;
    setPhase("starting");
    setError("");
    setBan("");
    setStarted(null);
    try {
      const next = await api.startPairing(deviceName() ?? browserDeviceLabel());
      if (current !== generation.current) {
        void api.cancelPairing(next.pollToken).catch(() => undefined);
        return;
      }
      token.current = next.pollToken;
      interval.current = next.interval;
      setStarted({ ...next, deadline: Date.now() + next.expiresIn * 1000 });
      setPhase("waiting");
    } catch (value) {
      if (current !== generation.current) return;
      setPhase("failed");
      setError(describeError(value));
    }
  };

  // The first poll waits for the state that carries the interval, then each answer schedules the next.
  useEffect(() => {
    if (phase !== "waiting" || !started || timer.current !== undefined) return;
    const current = generation.current;
    timer.current = window.setTimeout(() => void poll(current), started.interval * 1000);
  }, [phase, started]);

  useEffect(() => {
    if (!started || phase !== "waiting") return;
    const tick = () => {
      const left = Math.max(0, Math.ceil((started.deadline - Date.now()) / 1000));
      setRemaining(left);
      if (left > 0) return;
      void abandon();
      setPhase("expired");
    };
    tick();
    const ticker = window.setInterval(tick, 1000);
    return () => window.clearInterval(ticker);
  }, [started, phase]);

  useEffect(() => {
    void begin();
    const leave = () => {
      stop();
      const pending = token.current;
      token.current = null;
      if (adding && inFlight.current) return;
      if (pending) void api.cancelPairing(pending).catch(() => undefined);
    };
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      leave();
    };
  }, []);

  const cancel = async () => {
    setLeaving(true);
    if (await abandon().catch(() => false)) return;
    onCancel();
  };

  const fresh = async () => {
    setLeaving(true);
    const entered = await abandon().catch(() => false);
    setLeaving(false);
    if (!entered) await begin();
  };

  const waiting = phase === "waiting" && started;
  const code = started ? `${started.code.slice(0, 4)} ${started.code.slice(4)}` : "";
  return <div className="phone-sign-in" data-phase={phase}>
    <p className="login-lead">{t("pair.phone")}</p>
    {phase === "starting" && <p className="login-lead" role="status">{t("common.loading")}</p>}
    {waiting && <>
      {qr
        ? <img className="two-factor-qr phone-sign-in-qr" src={"data:image/svg+xml;utf8," + encodeURIComponent(qr)} alt={t("phone.qrAlt")} data-link={link ?? undefined}/>
        : <p className="login-warning phone-sign-in-local">{t("phone.localhost")}</p>}
      {qr && <p className="login-lead">{t("phone.scan")}</p>}
      <code className="pair-device-code" aria-label={t("pair.code")}>{code}</code>
      {qr && <p className="login-lead">{t("phone.manual")}</p>}
      <dl className="pair-facts">
        <dt>{t("pair.validFor")}</dt><dd>{clock(remaining)}</dd>
      </dl>
      <p className="login-lead" role="status">{t("phone.waiting")}</p>
      {ban && <p className="login-lead" role="status">{ban}</p>}
    </>}
    {phase === "signingIn" && <p className="login-lead" role="status">{t("phone.signingIn")}</p>}
    {phase === "expired" && <p className="login-error" role="alert">{t("phone.expired")}</p>}
    {phase === "denied" && <p className="login-error" role="alert">{t("phone.denied")}</p>}
    {phase === "failed" && <p className="login-error" role="alert">{error}</p>}
    {(phase === "expired" || phase === "denied" || phase === "failed")
      && <button type="button" className="primary" disabled={leaving} onClick={() => void fresh()}>{t("phone.newCode")}</button>}
    <button type="button" disabled={leaving || phase === "signingIn"} onClick={() => void cancel()}>{t("common.cancel")}</button>
  </div>;
}
