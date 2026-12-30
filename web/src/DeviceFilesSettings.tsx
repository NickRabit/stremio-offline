import { FileVideo } from "lucide-react";
import { useState } from "react";
import { deviceFileSkills, deviceFilesOn, writeDeviceFiles } from "./device-files";
import { useI18n } from "./i18n";
import { SettingControl, SettingsSectionHead } from "./settings-ui";

/** Kept in this device: another one may play the same films worse. */
export function DeviceFilesSettings() {
  const { t } = useI18n();
  const [on, setOn] = useState(deviceFilesOn);
  if (!deviceFileSkills()) return null;
  return <section className="panel settings-section device-files-settings">
    <SettingsSectionHead icon={<FileVideo/>} title={t("devices.thisDevice")}/>
    <SettingControl title={t("tv.directFiles")} text={t("tv.directFilesNote")}>
      <select aria-label={t("tv.directFiles")} value={on ? "1" : "0"} onChange={(event) => {
        const next = event.target.value === "1";
        writeDeviceFiles(next);
        setOn(next);
      }}>
        <option value="1">{t("tv.on")}</option><option value="0">{t("tv.off")}</option>
      </select>
    </SettingControl>
  </section>;
}
