import { useRef, useState, type FormEvent } from "react";
import { Plus, X } from "lucide-react";
import { ROLE_RIGHTS, offeredRoles, roleName, roleSummary } from "./account-roles";
import { api, describeError } from "./api";
import { askConfirm } from "./confirm-dialog";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { t, useI18n } from "./i18n";
import type { AccountRole, RoleRights } from "./types";

const NOTHING: RoleRights = { downloadToLibrary: false, downloadToDevice: true, editMetadata: false, manageFiles: false };

/** The roles accounts can hold. The built-in ones are only listed; an administrator adds their own. */
export function RoleManager({ roles, restricted = false, onChanged, onNotify, onError }: {
  roles: AccountRole[]; restricted?: boolean;
  /** A role was added, changed or removed: the accounts holding it may do something else now. */
  onChanged: () => Promise<void>;
  onNotify: (message: string) => void; onError: (error: unknown) => void;
}) {
  useI18n();
  const [editing, setEditing] = useState<AccountRole | "new" | null>(null);
  const [busy, setBusy] = useState(false);
  const inUse = (role: AccountRole) => role.accounts.length + role.libraries.length;
  const listed = roles.filter((role) => inUse(role) || offeredRoles([role]).length);
  const holders = (role: AccountRole) => [
    ...role.accounts.map((account) => account.username),
    ...role.libraries.map((library) => t("roles.inLibrary", { name: library.username, library: library.name })),
  ].join(", ");

  const remove = async (role: AccountRole) => {
    if (!await askConfirm(t("roles.deleteConfirm", { name: roleName(role) }), t("common.delete"))) return;
    setBusy(true);
    try {
      await api.deleteRole(role.id);
      onNotify(t("roles.deleted"));
      await onChanged();
    } catch (error) { onError(error); }
    finally { setBusy(false); }
  };

  return <section className="role-manager" aria-labelledby="role-manager-title">
    <div className="role-manager-head">
      <h3 id="role-manager-title">{t("roles.title")}</h3>
      {!restricted && <button type="button" disabled={busy} onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); setEditing("new"); }}><Plus/> {t("roles.add")}</button>}
    </div>
    <p className="identify-hint">{t("roles.hint")}</p>
    <ul className="role-list">
      {listed.map((role) => <li key={role.id} className="role-row">
        <div className="role-text">
          <strong>{roleName(role)}</strong>
          <small>{roleSummary(role)}</small>
          <small {...(inUse(role) ? { title: holders(role) } : {})}>{inUse(role) ? t("roles.usedBy", { who: holders(role) }) : t("roles.unused")}</small>
        </div>
        {!role.builtIn && !restricted && <div className="role-actions">
          <button type="button" disabled={busy} aria-label={t("roles.editNamed", { name: roleName(role) })}
            onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); setEditing(role); }}>{t("users.edit")}</button>
          <button type="button" className="danger" disabled={busy} aria-label={t("roles.deleteNamed", { name: roleName(role) })}
            onClick={() => void remove(role)}>{t("common.delete")}</button>
        </div>}
      </li>)}
    </ul>
    {editing && <RoleDialog role={editing === "new" ? null : editing} onClose={() => setEditing(null)}
      onSaved={async () => { setEditing(null); onNotify(t("roles.saved")); await onChanged().catch(onError); }}/>}
  </section>;
}

function RoleDialog({ role, onClose, onSaved }: { role: AccountRole | null; onClose: () => void; onSaved: () => Promise<void> }) {
  const overlay = useRef<HTMLDivElement>(null);
  const [name, setName] = useState(role?.name ?? "");
  const [rights, setRights] = useState<RoleRights>(role?.rights ?? NOTHING);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useDialogFocus(overlay, () => { if (!busy) onClose(); });
  useDialogViewport(overlay);
  const title = role ? t("roles.editNamed", { name: roleName(role) }) : t("roles.add");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      const body = { name: name.trim(), rights };
      await (role ? api.updateRole(role.id, body) : api.createRole(body));
    } catch (caught) {
      setError(describeError(caught));
      setBusy(false);
      return;
    }
    await onSaved();
  };
  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={title}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <form className="panel identify-card dialog-split role-card" onSubmit={(event) => void submit(event)}>
      <div className="identify-head">
        <h2>{title}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} disabled={busy} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body"><div className="user-edit-section">
        <label className="user-edit-field"><span>{t("roles.name")}</span>
          <input value={name} maxLength={40} autoFocus disabled={busy} onChange={(event) => setName(event.target.value)}/></label>
        <div className="user-edit-switches">
          {ROLE_RIGHTS.map(({ right, label, hint }) => <label className="user-switch" key={right}>
            <span className="switch"><input type="checkbox" checked={rights[right]} disabled={busy} aria-label={t(label)}
              onChange={(event) => { const on = event.target.checked; setRights((current) => ({ ...current, [right]: on })); }}/><span/></span>
            <span><strong>{t(label)}</strong><small>{t(hint)}</small></span>
          </label>)}
        </div>
      </div></div>
      <footer className="dialog-foot">
        {error && <p className="login-error" role="alert">{error}</p>}
        {role && role.accounts.length + role.libraries.length > 0 && <p className="identify-hint">{t("roles.changesNow")}</p>}
        <button type="button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
        <button type="submit" className="primary" disabled={busy || !name.trim()}>{t("common.save")}</button>
      </footer>
    </form>
  </div>;
}
