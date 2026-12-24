import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronLeft, ChevronRight, Copy, Crown, Link2, LogOut, Play, Tv, UserPlus, Users, X } from "lucide-react";
import { renderSVG } from "uqr";
import { api, ApiError, describeError, partyReportsSent } from "./api";
import { copyText } from "./clipboard";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { t, useI18n } from "./i18n";
import { commandId, followLive } from "./live-tv";
import { sameTitle, ServerClock } from "./party-sync";
import { isLoopbackHost } from "./PhoneSignIn";
import type { LiveTelevision, LiveTitle, PartyCommand, PartyMember, PartyPreview, PartyStatus, PartyTitle, PartyView } from "./types";

export interface PartyRequest {
  title: LiveTitle;
  /** What is asked for when the server cannot answer for the title: the very file or version. */
  fallback?: LiveTitle;
  source?: string;
  position: number;
}

interface PartyValue {
  /** This account may start a party. */
  available: boolean;
  /** This account may join one with a code. */
  canJoin: boolean;
  party: PartyView | null;
  connected: boolean;
  /** Names what one of the others just did, for a few seconds. */
  notice: string;
  code: { value: string; until: number } | null;
  now(): number;
  /** Starts a party, paused at the position. True once the time line is here. */
  start(request: PartyRequest): Promise<boolean>;
  /** Whether a player showing one of these titles is the one that follows the party. */
  owns(titles: Array<LiveTitle | null | undefined>): boolean;
  /** Another source of the party's title, chosen here. */
  alias(title: LiveTitle | null | undefined): void;
  attach(): () => void;
  /** The viewer closed the party's player or opened something else. */
  closed(over: boolean): void;
  send(command: PartyCommand): Promise<void>;
  report(status: PartyStatus, duration?: number): Promise<void>;
  setControl(control: "all" | "host"): void;
  renewCode(): void;
  leave(): Promise<void>;
  askToJoin(): void;
}

const idle: PartyValue = {
  available: false, canJoin: false, party: null, connected: false, notice: "", code: null, now: Date.now, start: async () => false, owns: () => false,
  alias: () => undefined, attach: () => () => undefined, closed: () => undefined, send: async () => undefined, report: async () => undefined,
  setControl: () => undefined, renewCode: () => undefined, leave: async () => undefined, askToJoin: () => undefined,
};
const PartyContext = createContext<PartyValue>(idle);
export const useParty = () => useContext(PartyContext);

const KEPT = "party";
const NOTICE_MS = 5_000;
const OPENING_MS = 25_000;
const FIRST_MS = 8_000;
const CLOCK_MS = 60_000;
/** Long enough for another tab to say that it is in the party. */
const TABS_MS = 400;
/** The other tabs of this browser. */
const tabs = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(KEPT);

const kept = (account: string): string | null => {
  try {
    const value = JSON.parse(localStorage.getItem(KEPT) ?? "null") as { account: string; id: string } | null;
    return value?.account === account ? value.id : null;
  } catch { return null; }
};
const keep = (account: string, id: string | null) => {
  try { if (id) localStorage.setItem(KEPT, JSON.stringify({ account, id })); else localStorage.removeItem(KEPT); } catch { /* storage may be unavailable */ }
};

/** The code of an invitation link (`?party=`), if this page was opened from one. */
export const partyLinkCode = (search = location.search): string | null => {
  const value = new URLSearchParams(search).get("party")?.trim();
  return value && value.length <= 16 ? value : null;
};
const clearPartyLink = () => {
  const url = new URL(location.href);
  if (!url.searchParams.has("party")) return;
  url.searchParams.delete("party");
  history.replaceState(history.state, "", url);
};
/** The link others open. A loopback address would lead them to their own device. */
export function partyLink(code: string, here = new URL(location.href)): string | null {
  if (isLoopbackHost(here.hostname)) return null;
  const path = here.pathname.endsWith("/") ? here.pathname : here.pathname.replace(/[^/]*$/, "");
  const url = new URL(path, here.origin);
  url.searchParams.set("party", code);
  return url.href;
}

const clock = (value: number) => {
  const total = Math.max(0, Math.floor(value));
  const hours = Math.floor(total / 3600);
  return `${hours ? `${hours}:` : ""}${String(Math.floor((total % 3600) / 60)).padStart(hours ? 2 : 1, "0")}:${String(total % 60).padStart(2, "0")}`;
};
const spaced = (code: string) => `${code.slice(0, 4)} ${code.slice(4)}`;
const named = (title: { name: string; episode?: string }) => [title.name, title.episode].filter(Boolean).join(" · ");

/** What somebody just did, said by name. */
function deed(before: PartyView | null, after: PartyView): string {
  const { last } = after;
  if (!last || before?.id !== after.id || last.seq === before.last?.seq) return "";
  return t(`party.did.${last.deed}`, { name: last.by, time: clock(after.timeline.position), title: named(after.own) });
}

export function PartyProvider({ account, child, enabled, onOpen, onNotify, children }: {
  account: string;
  child: boolean;
  enabled: boolean;
  /** Opens a title this account may play, with the source the host has as a hint. */
  onOpen: (own: PartyTitle, source?: string) => void;
  onNotify: (message: string) => void;
  children: ReactNode;
}) {
  const [id, setId] = useState<string | null>(null);
  const [party, setParty] = useState<PartyView | null>(null);
  const [connected, setConnected] = useState(false);
  const [notice, setNotice] = useState("");
  const [code, setCode] = useState<PartyValue["code"]>(null);
  const [following, setFollowing] = useState(false);
  const [attached, setAttached] = useState(0);
  const [aliases, setAliases] = useState<LiveTitle[]>([]);
  const [joining, setJoining] = useState<{ code?: string; id?: string; instead?: () => void } | null>(() => {
    const linked = partyLinkCode();
    return linked ? { code: linked } : null;
  });
  const partyRef = useRef(party);
  partyRef.current = party;
  const idRef = useRef(id);
  idRef.current = id;
  const followingRef = useRef(following);
  followingRef.current = following;
  const openRef = useRef(onOpen);
  openRef.current = onOpen;
  const notifyRef = useRef(onNotify);
  notifyRef.current = onNotify;
  /** The title a player here was opened for, or is about to be. */
  const opened = useRef<LiveTitle | null>(null);
  /** The revision this device is changing the title from; the player here already has the new one. */
  const changing = useRef<number | null>(null);
  /** The title taken for already open here because this device asked for it. */
  const taken = useRef<LiveTitle | null>(null);
  const openedAt = useRef(-Infinity);
  const actedAt = useRef(-Infinity);
  const firstView = useRef<((here: boolean) => void) | null>(null);
  /** Whoever asked to start a party while the choice of joining another one is open. */
  const undecided = useRef<((started: boolean) => void) | null>(null);
  const leaving = useRef<Promise<unknown>>(Promise.resolve());
  const serverClock = useMemo(() => new ServerClock(api.liveClock), []);

  useEffect(() => { clearPartyLink(); }, []);
  const forget = useCallback((elsewhere = false) => {
    if (!elsewhere) keep(account, null);
    firstView.current?.(false);
    firstView.current = null;
    opened.current = null;
    changing.current = null;
    setId(null); setParty(null); setFollowing(false); setCode(null); setNotice(""); setAliases([]);
  }, [account]);

  const enter = useCallback((next: string, follow: boolean) => {
    keep(account, next);
    tabs?.postMessage({ taken: next });
    setParty(null); setCode(null); setNotice(""); setAliases([]);
    setFollowing(follow);
    followingRef.current = follow;
    if (follow) openedAt.current = performance.now();
    setId(next);
  }, [account]);

  // The tabs of one browser are one device to the server: only one of them can be in the party.
  useEffect(() => {
    if (!tabs) return;
    const hear = ({ data }: MessageEvent<{ taken?: string; asked?: string }>) => {
      if (!idRef.current) return;
      if (data.asked === idRef.current) tabs.postMessage({ taken: idRef.current });
      else if (data.taken) forget(true);
    };
    tabs.addEventListener("message", hear);
    return () => { tabs.removeEventListener("message", hear); };
  }, [forget]);

  // A reload or a closed app does not leave the party; the server lets go of it after two minutes.
  useEffect(() => {
    setId(null); setParty(null); setFollowing(false);
    const last = enabled ? kept(account) : null;
    if (!last) return;
    let left = false;
    let taken = false;
    const hear = ({ data }: MessageEvent<{ taken?: string }>) => { taken ||= data.taken === last; };
    tabs?.addEventListener("message", hear);
    tabs?.postMessage({ asked: last });
    const answered = new Promise((resolve) => setTimeout(resolve, tabs ? TABS_MS : 0));
    void Promise.all([api.parties(), answered]).then(([{ parties }]) => {
      if (left || taken || idRef.current) return;
      if (parties.some((entry) => entry.id === last && entry.here)) enter(last, false); else keep(account, null);
    }, () => undefined);
    return () => { left = true; tabs?.removeEventListener("message", hear); };
  }, [account, enabled]);

  useEffect(() => {
    if (!id) return;
    setConnected(false);
    void serverClock.measure(5);
    const timer = setInterval(() => void serverClock.measure(3), CLOCK_MS);
    const stop = followLive(api.partyStreamUrl(id), {
      hidden: true,
      on: (event, data) => {
        if (event === "party-end") {
          const { reason } = data as { reason: string };
          if (reason === "access") notifyRef.current(t("party.noAccess"));
          else if (reason !== "left") notifyRef.current(t("party.ended"));
          forget();
          return;
        }
        if (event !== "party") return;
        const next = data as PartyView;
        const before = partyRef.current;
        if (!before) serverClock.assume(next.now);
        const said = deed(before, next);
        const mine = next.last?.by === next.members.find((member) => member.you)?.name && performance.now() - actedAt.current < 1_500;
        if (said && !mine) setNotice(said);
        setConnected(true);
        partyRef.current = next;
        setParty(next);
        if (before && !sameTitle(before.own.title, next.own.title)) setAliases([]);
        const first = firstView.current;
        firstView.current = null;
        if (first) { opened.current = next.own.title; first(true); return; }
        const byMe = next.last?.by === next.members.find((member) => member.you)?.name;
        if (changing.current !== null && next.timeline.revision > changing.current && next.last?.deed === "title" && byMe) {
          changing.current = null;
          opened.current = taken.current = next.own.title;
          return;
        }
        if (followingRef.current && !sameTitle(opened.current, next.own.title)) open(next);
      },
      lost: () => setConnected(false),
      gone: () => { notifyRef.current(t("party.ended")); forget(); },
    });
    return () => { clearInterval(timer); stop(); };
  }, [id]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  const open = (view: PartyView) => {
    opened.current = view.own.title;
    openedAt.current = performance.now();
    openRef.current(view.own, view.source);
  };

  const create = async ({ title, fallback, source, position }: PartyRequest): Promise<boolean> => {
    const body = { ...(source ? { source } : {}), position };
    try {
      const made = await api.startParty({ title, ...body }).catch((failure: unknown) => {
        const refused = failure instanceof ApiError && failure.messageKey === "err.partyTitle";
        if (!refused || !fallback) throw failure;
        return api.startParty({ title: fallback, ...body });
      });
      const here = new Promise<boolean>((resolve) => {
        firstView.current?.(false);
        firstView.current = resolve;
        setTimeout(() => resolve(false), FIRST_MS);
      });
      enter(made.id, true);
      setCode({ value: made.code, until: Date.now() + made.expiresIn * 1000 });
      return await here;
    } catch (failure) { notifyRef.current(describeError(failure)); return false; }
  };

  const start = async (request: PartyRequest): Promise<boolean> => {
    const now = partyRef.current;
    if (now?.host) {
      changing.current = now.timeline.revision;
      taken.current = null;
      try {
        await api.changeParty(now.id, { revision: now.timeline.revision, title: request.title, ...(request.source ? { source: request.source } : {}), position: request.position })
          .catch((failure: unknown) => {
            if (!request.fallback || !(failure instanceof ApiError) || failure.messageKey !== "err.partyTitle") throw failure;
            return api.changeParty(now.id, { revision: now.timeline.revision, title: request.fallback, position: request.position });
          });
        // Only until the server has said what this account calls it.
        if (changing.current !== null) opened.current = request.title;
        openedAt.current = performance.now();
        setFollowing(true);
        return true;
      } catch (failure) {
        changing.current = null;
        // The party did move on, by a change whose answer got lost or by another device of this account.
        if (partyRef.current && taken.current && opened.current === taken.current) open(partyRef.current);
        notifyRef.current(describeError(failure));
        return false;
      }
    }
    // Another device of this account may already be in one; joining it is what is usually meant.
    const elsewhere = (await api.parties().catch(() => ({ parties: [] }))).parties.find((entry) => !entry.here);
    if (!elsewhere) return create(request);
    return new Promise<boolean>((resolve) => {
      undecided.current?.(false);
      undecided.current = resolve;
      setJoining({ id: elsewhere.id, instead: () => { undecided.current = null; setJoining(null); void create(request).then(resolve); } });
    });
  };
  const decided = () => {
    setJoining(null);
    undecided.current?.(false);
    undecided.current = null;
  };

  const leave = async () => {
    const left = idRef.current;
    if (!left) return;
    forget();
    leaving.current = (async () => {
      // The last report still counts for the party: the server has to have it before this device goes.
      await new Promise((resolve) => setTimeout(resolve, 0));
      await partyReportsSent();
      await api.leaveParty(left).catch(() => undefined);
    })();
    await leaving.current;
  };

  const value: PartyValue = {
    available: enabled && !child, canJoin: enabled, party, connected, notice, code, now: serverClock.now, start, leave,
    owns: (titles) => Boolean(party && following && titles.some((title) =>
      sameTitle(title, party.own.title) || aliases.some((other) => sameTitle(other, title)))),
    alias: (title) => { if (title) setAliases((current) => current.some((other) => sameTitle(other, title)) ? current : [...current, title]); },
    attach: () => { setAttached((count) => count + 1); return () => setAttached((count) => count - 1); },
    closed: (over) => {
      if (over || partyRef.current?.members.length === 1) void leave();
      else setFollowing(false);
    },
    send: async (command) => {
      if (!idRef.current) return;
      actedAt.current = performance.now();
      try { await api.commandParty(idRef.current, command); }
      catch (failure) {
        // Somebody was faster; the time line that came with their change is what counts.
        if (!(failure instanceof ApiError && failure.status === 409)) setNotice(describeError(failure));
        throw failure;
      }
    },
    report: async (status, duration) => {
      const now = partyRef.current;
      if (now) await api.reportToParty(now.id, { revision: now.timeline.revision, status, ...(duration ? { duration } : {}) });
    },
    setControl: (control) => {
      actedAt.current = performance.now();
      if (idRef.current) void api.changeParty(idRef.current, { control }).catch((failure) => setNotice(describeError(failure)));
    },
    renewCode: () => {
      if (idRef.current) void api.partyCode(idRef.current).then((made) => setCode({ value: made.code, until: Date.now() + made.expiresIn * 1000 }), (failure) => setNotice(describeError(failure)));
    },
    askToJoin: () => setJoining({}),
  };

  // The others do not wait for a device without the player, nor does it record for its account.
  const mine = party?.members.find((member) => member.you)?.status;
  useEffect(() => {
    if (party && !following && mine !== "apart") void value.report("apart").catch(() => undefined);
  }, [party?.id, following, connected, mine, party?.timeline.revision]);

  // Following without a player happens while one is being opened. Longer than that, it failed or
  // was closed some other way, and the bar offers the way back.
  useEffect(() => {
    if (!following || attached) return;
    const wait = Math.max(3_000, OPENING_MS - (performance.now() - openedAt.current));
    const timer = setTimeout(() => setFollowing(false), wait);
    return () => clearTimeout(timer);
  }, [following, attached, party?.own.title]);

  return <PartyContext.Provider value={value}>
    {children}
    {party && !following && <PartyBar party={party} connected={connected} notice={notice}
      onReturn={() => { setFollowing(true); followingRef.current = true; open(party); }} onLeave={() => void leave()}/>}
    {joining && enabled && <JoinDialog {...joining} left={() => leaving.current} onClose={decided} onNotify={onNotify}
      onJoined={(next) => { decided(); opened.current = null; enter(next, true); }}/>}
  </PartyContext.Provider>;
}

/** The entry in a file's menu. */
export function PartyMenuItem({ title, position, onSelect, onStarted }: { title: LiveTitle; position: number; onSelect: () => void; onStarted: () => void }) {
  const party = useParty();
  if (!party.available || (party.party && !party.party.host)) return null;
  return <button type="button" onClick={() => { onSelect(); void party.start({ title, position }).then((started) => { if (started) onStarted(); }); }}><Users/> {t("party.title")}</button>;
}

function PartyBar({ party, connected, notice, onReturn, onLeave }: {
  party: PartyView; connected: boolean; notice: string; onReturn: () => void; onLeave: () => void;
}) {
  useI18n();
  const others = party.members.filter((member) => !member.you).map((member) => member.name).join(", ");
  return createPortal(<div className="live-tv-bar party-bar" role="region" aria-label={t("party.title")}>
    <button type="button" className="live-tv-bar-open" onClick={onReturn}>
      <Users/><span><strong>{named(party.own)}</strong><small role="status">{!connected ? t("party.reconnecting") : notice || (others ? t("party.with", { names: others }) : t("party.title"))}</small></span>
    </button>
    <button type="button" className="party-bar-return" onClick={onReturn}>{t("party.return")}</button>
    <button type="button" className="party-bar-leave" aria-label={t("party.leave")} title={t("party.leave")} onClick={onLeave}><LogOut/></button>
  </div>, document.body);
}

function JoinDialog({ code: linked, id, instead, left, onClose, onJoined, onNotify }: {
  code?: string;
  /** A party this account already watches on another device. */
  id?: string;
  instead?: () => void;
  /** Settled once the server knows that this device left its last party. */
  left: () => Promise<unknown>;
  onClose: () => void;
  onJoined: (id: string) => void;
  onNotify: (message: string) => void;
}) {
  useI18n();
  const overlay = useRef<HTMLDivElement | null>(null);
  const [code, setCode] = useState(linked ?? "");
  const [preview, setPreview] = useState<PartyPreview | null>(null);
  const [televisions, setTelevisions] = useState<LiveTelevision[]>([]);
  const [replacing, setReplacing] = useState<LiveTelevision | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const alive = useRef(true);
  useDialogFocus(overlay, onClose);
  useDialogViewport(overlay);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const act = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try { await action(); }
    catch (failure) {
      if (!alive.current) return;
      setError(describeError(failure));
      if (failure instanceof ApiError && failure.status === 410) setPreview(null);
    } finally { if (alive.current) setBusy(false); }
  };
  const inspect = (wanted: { code: string } | { id: string }) => act(async () => {
    const found = await api.inspectParty(wanted);
    if (!alive.current) return;
    setPreview(found);
    void api.liveTelevisions().then(({ targets }) => { if (alive.current) setTelevisions(targets.filter((entry) => entry.reachable)); }, () => undefined);
  });
  useEffect(() => { if (id) void inspect({ id }); else if (linked) void inspect({ code: linked }); }, []);

  const joinHere = () => act(async () => { await left(); onJoined((await api.joinParty(preview!.nonce)).id); });
  const joinOn = (television: LiveTelevision, replace: boolean) => act(async () => {
    setReplacing(null);
    const { result } = await api.inviteTelevision(television.id, { commandId: commandId(), nonce: preview!.nonce, ...(replace ? { replace: true as const } : {}) });
    if (!alive.current) return;
    if (result === "accepted") { onNotify(t("party.joinedOn", { tv: television.name })); onClose(); }
    else if (result === "busy") setReplacing(television);
    else setError(t(result === "refused" ? "live.refused" : "live.unreachable", { tv: television.name }));
  });

  return createPortal(<div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={t("party.title")}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="panel identify-card dialog-split live-tv-card party-card">
      <div className="identify-head">
        <h2>{t("party.title")}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} onClick={onClose}><X/></button>
      </div>
      <form id="party-join" className="dialog-body" onSubmit={(event) => { event.preventDefault(); if (code.trim()) void inspect({ code: code.trim() }); }}>
        {replacing ? <p className="live-tv-question">{replacing.playing
          ? t("live.replaceTitle", { title: replacing.playing, tv: replacing.name }) : t("live.replaceAny", { tv: replacing.name })}</p>
          : preview ? <div className="party-preview">
            {preview.poster ? <img src={preview.poster} alt=""/> : <span className="party-preview-blank" aria-hidden="true"><Users/></span>}
            <div>
              <strong>{preview.name}</strong>
              {preview.episode && <span>{preview.episode}</span>}
              <span>{id ? t("party.already") : t("party.startedBy", { name: preview.host })}</span>
              {preview.members.length > 1 && <span>{t("party.with", { names: preview.members.join(", ") })}</span>}
              {preview.position >= 1 && <span>{t(preview.state === "playing" ? "party.playingAt" : "party.pausedAt", { time: clock(preview.position) })}</span>}
            </div>
          </div>
          : id || (linked && busy) ? <p className="identify-hint" role="status">{error ? "" : t("common.loading")}</p>
            : <>
              <p className="identify-hint">{t("party.enterHint")}</p>
              <label><span>{t("party.code")}</span>
                <input autoFocus value={code} onChange={(event) => { setCode(event.target.value); setError(""); }} autoComplete="off" autoCapitalize="characters" spellCheck={false}/></label>
            </>}
        {preview && !replacing && televisions.length > 0 && <ul className="live-tv-list">
          {televisions.map((television) => <li key={television.id}>
            <button type="button" className="live-tv-row" disabled={busy} onClick={() => void joinOn(television, false)}>
              <Tv/><span><strong>{t("party.joinOn", { tv: television.name })}</strong>{television.playing && <small>{t("live.nowPlaying", { title: television.playing })}</small>}</span><ChevronRight/>
            </button></li>)}
        </ul>}
      </form>
      <footer className="dialog-foot">
        {error && <p className="login-error" role="alert">{error}</p>}
        {replacing ? <>
          <button type="button" onClick={() => setReplacing(null)}>{t("common.cancel")}</button>
          <button type="button" className="primary" onClick={() => void joinOn(replacing, true)}>{t("live.replace")}</button>
        </> : preview ? <>
          {instead ? <button type="button" disabled={busy} onClick={instead}>{t("party.startNew")}</button> : <button type="button" onClick={onClose}>{t("common.cancel")}</button>}
          <button type="button" className="primary" disabled={busy} onClick={() => void joinHere()}><Play/> {t("party.joinHere")}</button>
        </> : <>
          {instead ? <button type="button" disabled={busy} onClick={instead}>{t("party.startNew")}</button> : <button type="button" onClick={onClose}>{t("common.cancel")}</button>}
          {!id && <button type="submit" form="party-join" className="primary" disabled={busy || !code.trim()}>{busy ? t("common.loading") : t("party.find")}</button>}
        </>}
      </footer>
    </div>
  </div>, document.body);
}

const memberStatus = (member: PartyMember): string => [member.device, t(`party.status.${member.status}`)].filter(Boolean).join(" · ");

/** The panel beside the picture: whom to invite, who is here and who controls it. */
export function PartyPanel({ otherCut, onClose, onLeave }: { otherCut: boolean; onClose: () => void; onLeave: () => void }) {
  useI18n();
  const { party, code, renewCode, setControl } = useParty();
  const canInvite = party?.canInvite === true;
  const [left, setLeft] = useState(0);
  const [copied, setCopied] = useState(false);
  const [refused, setRefused] = useState(false);
  const [asking, setAsking] = useState(false);
  const alone = (party?.members.length ?? 0) < 2;
  const inviting = canInvite && (alone || asking);
  const panel = useRef<HTMLDivElement>(null);
  // The panel itself scrolls on a short screen, its body on a tall one.
  useEffect(() => { for (const box of [panel.current, panel.current?.children[1]]) if (box) box.scrollTop = 0; }, [inviting]);
  const [televisions, setTelevisions] = useState<LiveTelevision[]>([]);
  const [asked, setAsked] = useState<{ id: string; text: string; busy?: boolean } | null>(null);
  useEffect(() => {
    if (!code) { setLeft(0); return; }
    const tick = () => setLeft(Math.max(0, Math.ceil((code.until - Date.now()) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [code]);
  useEffect(() => {
    if (!canInvite) return;
    if (!code) renewCode();
    void api.liveTelevisions().then(({ targets }) => setTelevisions(targets.filter((entry) => entry.reachable)), () => undefined);
  }, [canInvite, party?.members.length]);
  const link = code ? partyLink(code.value) : null;
  const qr = useMemo(() => link ? renderSVG(link, { border: 2 }) : "", [link]);
  if (!party) return null;
  const shares = typeof navigator.share === "function" && window.matchMedia("(pointer: coarse)").matches;
  const share = async () => {
    if (!link) return;
    if (shares) {
      await navigator.share({ title: t("party.title"), text: named(party.own), url: link }).catch(() => undefined);
      return;
    }
    setRefused(false);
    try { await copyText(link); } catch { setRefused(true); return; }
    setCopied(true);
    setTimeout(() => setCopied(false), 2_500);
  };
  const add = async (television: LiveTelevision, replace: boolean) => {
    setAsked({ id: television.id, text: t("live.sending"), busy: true });
    try {
      const { nonce } = await api.inspectParty({ id: party.id });
      const { result } = await api.inviteTelevision(television.id, { commandId: commandId(), nonce, ...(replace ? { replace: true as const } : {}) });
      setAsked(result === "accepted" ? null : { id: television.id, text: result === "busy"
        ? (television.playing ? t("live.replaceTitle", { title: television.playing, tv: television.name }) : t("live.replaceAny", { tv: television.name }))
        : t(result === "refused" ? "live.refused" : "live.unreachable", { tv: television.name }) });
      return result;
    } catch (failure) { setAsked({ id: television.id, text: describeError(failure) }); }
  };

  return <div id="player-party" ref={panel} className="player-settings player-party" role="region" aria-label={t("party.title")}>
    <div className="player-settings-head">
      {inviting && !alone && <button type="button" className="player-settings-back" aria-label={t("person.back")} title={t("person.back")} onClick={() => setAsking(false)}><ChevronLeft/></button>}
      <strong>{t(inviting && !alone ? "party.invite" : "party.title")}</strong><button aria-label={t("common.close")} onClick={onClose}><X/></button>
    </div>
    <div className="player-settings-body">
      {otherCut && <p className="notice">{t("party.otherCut")}</p>}
      {!inviting && <section className="player-settings-group" aria-labelledby="party-members">
        <strong id="party-members">{t("party.members")}</strong>
        <ul className="party-members">
          {party.members.map((member) => <li key={member.id}>
            <span className={`party-dot ${member.status}`} aria-hidden="true"/>
            <span><strong>{member.name}{member.you ? ` (${t("party.you")})` : ""}</strong><small>{memberStatus(member)}</small></span>
            {member.host && <Crown role="img" aria-label={t("party.host")}/>}
          </li>)}
        </ul>
        {party.host && <label className="player-sound-option">
          <span className="switch"><input type="checkbox" role="switch" aria-checked={party.control === "host"} aria-label={t("party.onlyMe")}
            checked={party.control === "host"} onChange={(event) => setControl(event.target.checked ? "host" : "all")}/><span/></span>
          <span><strong>{t("party.onlyMe")}</strong><small>{t("party.onlyMeNote")}</small></span>
        </label>}
        {!party.canControl && <p className="party-hint">{t("party.hostControls")}</p>}
      </section>}
      {inviting && <section className="player-settings-group" aria-label={t("party.invite")}>
        <p className="party-hint">{t("party.inviteHint")}</p>
        {left > 0 && code ? <>
          <div className="party-code-card">
          {qr && <span className="party-qr" role="img" aria-label={t("party.qr")} dangerouslySetInnerHTML={{ __html: qr }}/>}
          <code className="party-code">{spaced(code.value)}</code>
          <small className="party-hint">{t("party.codeValid", { time: clock(left) })}</small>
          {link && <button type="button" className="player-settings-row" onClick={() => void share()}>
            {copied ? <Check/> : shares ? <Link2/> : <Copy/>}<span>{t(copied ? "party.copied" : shares ? "party.share" : "party.copy")}</span></button>}
          </div>
          {link && refused && <p className="party-hint" role="alert">{t("api.copyRefused")} <span className="party-link">{link}</span></p>}
        </> : <button type="button" className="player-settings-row" onClick={renewCode}><Link2/><span>{t("party.newCode")}</span></button>}
        {televisions.map((television) => <div key={television.id} className="party-tv">
          <button type="button" className="player-settings-row" disabled={asked?.busy} onClick={() => void add(television, false)}><Tv/><span>{t("party.addTv")}</span><small>{television.name}</small></button>
          {asked?.id === television.id && <small role="status">{asked.text}</small>}
          {asked?.id === television.id && !asked.busy && <button type="button" onClick={() => void add(television, true)}>{t("live.replace")}</button>}
        </div>)}
      </section>}
      {canInvite && !inviting && <button type="button" className="player-settings-row" onClick={() => setAsking(true)}><UserPlus/><span>{t("party.invite")}</span></button>}
    </div>
    <div className="player-settings-foot"><button type="button" className="player-action" onClick={onLeave}><LogOut/> <span>{t("party.leave")}</span></button></div>
  </div>;
}
