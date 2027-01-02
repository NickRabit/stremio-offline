import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Camera, KeyRound, Lock, LogOut, Plus, Settings as SettingsIcon, Users } from "lucide-react";
import { useParty } from "./Party";
import { api } from "./api";
import { Avatar } from "./Avatar";
import { t } from "./i18n";
import type { ProfileEntry, Session } from "./types";
import { toCssPx } from "./ui-scale";

export function AccountMenu({ session, onSwitchTo, onAddAccount, onChangeAvatar, onSettings, onSignOut }: {
  session: Session;
  onSwitchTo?: (id?: string) => void;
  onAddAccount?: () => void;
  onChangeAvatar?: () => void;
  onSettings?: () => void;
  onSignOut: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [profiles, setProfiles] = useState<ProfileEntry[] | null>(null);
  const [canAdd, setCanAdd] = useState(false);
  const [canSignOut, setCanSignOut] = useState(true);
  const [profileFailure, setProfileFailure] = useState(false);
  const [position, setPosition] = useState({ top: 0, right: 8 });
  const trigger = useRef<HTMLButtonElement | null>(null);
  const menu = useRef<HTMLDivElement | null>(null);
  const canOpenProfiles = onSwitchTo !== undefined;

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const box = trigger.current?.getBoundingClientRect();
      if (!box) return;
      setPosition({
        top: toCssPx(box.bottom + 8),
        right: toCssPx(Math.max(8, window.innerWidth - box.right)),
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const close = (refocus: boolean) => {
      setOpen(false);
      if (refocus) trigger.current?.focus();
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") close(true); };
    const onOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menu.current?.contains(target) || trigger.current?.contains(target)) return;
      close(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("click", onOutside, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("click", onOutside, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open || !session.canSwitch || !canOpenProfiles) return;
    let alive = true;
    setProfiles(null);
    setCanAdd(false);
    // A child on a device that remembers adults may not sign out; the answer says when it may.
    setCanSignOut(!session.child);
    setProfileFailure(false);
    api.profiles()
      .then((answer) => {
        if (!alive) return;
        setProfiles(answer.profiles.filter((profile) => !profile.current));
        setCanAdd(answer.canAdd);
        setCanSignOut(answer.canSignOut);
      })
      .catch(() => { if (alive) setProfileFailure(true); });
    return () => { alive = false; };
  }, [open, session.canSwitch, session.child, canOpenProfiles]);

  const items = () => Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
  useLayoutEffect(() => {
    if (open) items()[0]?.focus({ preventScroll: true });
  }, [open]);

  const navigate = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      setOpen(false);
      trigger.current?.focus();
      return;
    }
    const buttons = items();
    const focused = buttons.findIndex((button) => button === document.activeElement);
    let next: number;
    switch (event.key) {
      case "ArrowDown": next = (focused + 1) % buttons.length; break;
      case "ArrowUp": next = (focused - 1 + buttons.length) % buttons.length; break;
      case "Home": next = 0; break;
      case "End": next = buttons.length - 1; break;
      default: return;
    }
    event.preventDefault();
    buttons[next]?.focus();
  };

  const choose = (action: () => void) => {
    setOpen(false);
    trigger.current?.focus();
    action();
  };

  const others = profiles ?? [];
  const party = useParty();
  return <>
    <button
      ref={trigger}
      type="button"
      className="account-trigger"
      aria-haspopup="menu"
      aria-expanded={open}
      aria-label={t("account.menu")}
      title={session.username}
      onClick={() => {
        if (!open && session.canSwitch && onSwitchTo) {
          setProfiles(null);
          setCanAdd(false);
          setProfileFailure(false);
        }
        setOpen((value) => !value);
      }}
    ><Avatar name={session.username} avatar={session.avatar} size={36}/></button>
    {open && createPortal(<div ref={menu} className="account-menu open" role="menu" aria-label={t("account.menu")} onKeyDown={navigate} style={position}>
      <div className="account-menu-head">
        <Avatar name={session.username} avatar={session.avatar} size={44}/>
        <div><strong>{session.username}</strong>{session.role === "admin" && <i className="library-badge">{t("users.administrator")}</i>}</div>
      </div>
      {session.canSwitch && onSwitchTo && <>
        {profileFailure &&
          <button type="button" role="menuitem" tabIndex={-1} onClick={() => choose(() => onSwitchTo(undefined))}>
            <span>{t("profiles.switch")}</span>
          </button>}
        {others.map((profile) => <button
          key={profile.id}
          type="button"
          role="menuitem" tabIndex={-1}
          aria-label={t("profiles.switchTo", { name: profile.username })}
          onClick={() => choose(() => onSwitchTo(profile.id))}
        >
          <Avatar name={profile.username} avatar={profile.avatar} size={32}/>
          <span>{profile.username}{profile.expired && <small> {t("profiles.expired")}</small>}</span>
          {profile.unlock === "pin" && <Lock aria-label={t("profiles.needsPin")}/>}
          {profile.unlock === "password" && <KeyRound aria-label={t("profiles.needsPassword")}/>}
        </button>)}
        {!profileFailure && profiles !== null && others.length === 0 && <p className="account-menu-empty">{t("profiles.empty")}</p>}
        {!profileFailure && canAdd && onAddAccount && <button type="button" role="menuitem" tabIndex={-1} onClick={() => choose(onAddAccount)}>
          <Plus/><span>{t("profiles.addAccount")}</span>
        </button>}
      </>}
      {party.canJoin && <button type="button" role="menuitem" tabIndex={-1} onClick={() => choose(party.askToJoin)}><Users/><span>{t("party.enter")}</span></button>}
      {onChangeAvatar && <button type="button" role="menuitem" tabIndex={-1} onClick={() => choose(onChangeAvatar)}><Camera/><span>{t("avatar.change")}</span></button>}
      {onSettings && <button type="button" role="menuitem" tabIndex={-1} onClick={() => choose(onSettings)}><SettingsIcon/><span>{t("nav.settings")}</span></button>}
      {(!onSwitchTo || canSignOut || !session.canSwitch) && <button type="button" role="menuitem" tabIndex={-1} onClick={() => choose(onSignOut)}>
        <LogOut/><span>{t("app.signOut")}</span>
      </button>}
    </div>, document.body)}
  </>;
}
