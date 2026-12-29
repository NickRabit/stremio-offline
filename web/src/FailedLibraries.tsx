import { useI18n } from "./i18n";
import { providerLabel } from "./source-rows";

/** One line however many libraries are away: a line for each left no room for the sources. */
export function FailedLibraries({ failed, retry }: { failed: { libraryId: string; provider: string; name: string }[]; retry: (libraryId: string) => void }) {
  const { t } = useI18n();
  if (!failed.length) return null;
  return <p className="notice libraries-away" role="alert"><span>{t(failed.length > 1 ? "sources.remoteFailedMany" : "sources.remoteFailed")} <b>{failed.map((group) => `${providerLabel(group.provider)} · ${group.name}`).join(", ")}</b></span><button className="link-button" onClick={() => failed.forEach((group) => retry(group.libraryId))}>{t("home.retry")}</button></p>;
}
