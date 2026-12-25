import { ThumbsUp } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { t } from "./i18n";
import { TitleMenu } from "./TitleMenu";

/** What a rating is given to: a title the app knows, or an item of a media server, with its
 *  rating where the page itself reads it. */
export type RatedTitle = { type: "movie" | "series"; id: string } | { libraryId: string; itemId: string; rating?: number | null | "loading" };
export const ratedKey = (title: RatedTitle): string => `rating:${"itemId" in title ? `${title.libraryId}:${title.itemId}` : `${title.type}:${title.id}`}`;

const read = async (title: RatedTitle, signal: AbortSignal): Promise<number | null> =>
  ("itemId" in title ? await api.remoteState(title.libraryId, title.itemId, signal) : await api.titleRating(title.type, title.id, signal)).rating ?? null;
const save = async (title: RatedTitle, rating: number | null): Promise<void> => {
  if ("itemId" in title) await api.saveRemoteState(title.libraryId, title.itemId, { rating });
  else await api.setTitleRating(title.type, title.id, rating);
};

const VALUES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;

/** The account's own rating of a film or a series. Mount it with the key of the title. */
export function TitleRating({ title }: { title: RatedTitle }) {
  const given = "itemId" in title ? title.rating : undefined;
  const [rating, setRating] = useState<number | null>();
  /** What the server is known to hold. */
  const held = useRef<number | null>(null);
  const saves = useRef(0);
  const saving = useRef<Promise<unknown>>(Promise.resolve());
  const take = (value: number | null) => { held.current = value; setRating(value); };
  useEffect(() => {
    if (given !== undefined) return;
    const controller = new AbortController();
    read(title, controller.signal).then((value) => { if (!controller.signal.aborted) take(value); }, () => undefined);
    return () => controller.abort();
  }, []);
  useEffect(() => { if (given !== undefined && given !== "loading" && !saves.current) take(given); }, [given]);
  const choose = async (value: number | null): Promise<boolean> => {
    if (value === rating) return true;
    const ticket = ++saves.current;
    setRating(value);
    const sent = saving.current.then(() => save(title, value));
    saving.current = sent.catch(() => undefined);
    try {
      await sent;
      held.current = value;
      return true;
    } catch {
      if (ticket === saves.current) setRating(held.current);
      return false;
    }
  };
  const label = rating == null ? t("titleRating.action") : t("titleRating.value", { value: rating });
  return <TitleMenu<number | null>
    icon={<ThumbsUp aria-hidden="true"/>}
    label={label}
    title={rating == null ? t("titleRating.menu") : `${t("titleRating.menu")} · ${label}`}
    name={rating == null ? t("titleRating.menu") : `${t("titleRating.menu")} · ${label}`}
    choices={[...VALUES.map((value) => ({ value, label: String(value), name: t("titleRating.value", { value }) })), ...(rating == null ? [] : [{ value: null, label: t("titleRating.none"), wide: true }])]}
    chosen={rating}
    disabled={rating === undefined}
    columns={5}
    short={rating == null ? undefined : String(rating)}
    failure={t("titleRating.failed")}
    onChoose={choose}
  />;
}
