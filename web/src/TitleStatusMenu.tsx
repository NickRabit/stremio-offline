import { Bookmark } from "lucide-react";
import { t } from "./i18n";
import { TitleMenu } from "./TitleMenu";
import type { TitleStatus, TitleStatusAnswer } from "./types";

const choices = [
  { value: "watching", label: "titleStatus.watching" },
  { value: "planned", label: "titleStatus.planned" },
  { value: "finished", label: "titleStatus.finished" },
  { value: "dropped", label: "titleStatus.dropped" },
  { value: null, label: "titleStatus.none" },
] as const;

export function TitleStatusMenu({ answer, onTitleStatus }: {
  answer: TitleStatusAnswer | null;
  onTitleStatus: (status: TitleStatus | null) => void | Promise<boolean>;
}) {
  const shown = answer?.status ?? null;
  const label = shown ? t(`titleStatus.${shown}`) : t("titleStatus.action");
  return <TitleMenu<TitleStatus | null>
    icon={<Bookmark aria-hidden="true"/>}
    label={label}
    title={shown && !answer?.explicit ? `${label} · ${t("titleStatus.fromWatching")}` : label}
    name={t("titleStatus.menu")}
    choices={choices.map(({ value, label: key }) => ({ value, label: t(key) }))}
    chosen={answer?.explicit === true ? shown : null}
    {...(shown === "dropped" ? { hint: t("titleStatus.droppedHint") } : {})}
    failure={t("titleStatus.failed")}
    onChoose={onTitleStatus}
  />;
}
