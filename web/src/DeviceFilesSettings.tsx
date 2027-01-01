import { FileVideo } from "lucide-react";
import { useState } from "react";
import { airPlaySkill, allowAirPlay, useAirPlay } from "./airplay";
import { deviceFileSkills, deviceFilesOn, writeDeviceFiles } from "./device-files";
import { useI18n } from "./i18n";
import { SettingControl, SettingsSectionHead } from "./settings-ui";

/** Kept in this device: another one may play the same films worse. */
export function DeviceFilesSettings() {
  const { t } = useI18n();
  const [on, setOn] = useState(deviceFilesOn);
  const files = deviceFileSkills();
  const airPlay = useAirPlay();
  const canAirPlay = airPlaySkill();
  if (!files && !canAirPlay) return null;
  return <section className="panel settings-section device-files-settings">
    <SettingsSectionHead icon={<FileVideo/>} title={t("devices.thisDevice")}/>
    {files && <SettingControl title={t("tv.directFiles")} text={t("tv.directFilesNote")}>
      <select aria-label={t("tv.directFiles")} value={on ? "1" : "0"} onChange={(event) => {
        const next = event.target.value === "1";
        writeDeviceFiles(next);
        setOn(next);
      }}>
        <option value="1">{t("tv.on")}</option><option value="0">{t("tv.off")}</option>
      </select>
    </SettingControl>}
    {canAirPlay && <SettingControl title={t("airplay.setting")} text={t("airplay.settingHint")}>
      <select aria-label={t("airplay.setting")} value={airPlay ? "1" : "0"} onChange={(event) => {
        void allowAirPlay(event.target.value === "1").catch(() => undefined);
      }}>
        <option value="1">{t("tv.on")}</option><option value="0">{t("tv.off")}</option>
      </select>
    </SettingControl>}
  </section>;
}
