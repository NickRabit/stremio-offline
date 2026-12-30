import { Server } from "lucide-react";
import { withoutServer } from "./device-library";
import { changesServerInApp, tellApp } from "./embedded";
import { useI18n } from "./i18n";
import { SettingsSectionHead } from "./settings-ui";
import type { Session } from "./types";

/** The page's own address says which server this is. Only an app can go to another one; a browser just opens it. */
export function ServerAddressSettings({ session }: { session: Session }) {
  const { t } = useI18n();
  if (withoutServer()) return null;
  const address = window.location.href.split(/[?#]/)[0]!.replace(/\/+$/, "");
  return <section className="panel settings-section server-address-settings">
    <SettingsSectionHead icon={<Server/>} title={t("tv.serverAddress")} text={address}/>
    {!session.child && changesServerInApp() && <div className="setting-actions">
      <button type="button" onClick={() => tellApp({ type: "changeServer" })}>{t("tv.changeServer")}</button>
    </div>}
  </section>;
}
