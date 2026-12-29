import { useEffect, useMemo, useState } from "react";
import type { HomeCard, HomeOrderEntry } from "../../server/src/home";
import { deviceAnswers, deviceCards, deviceShelf, type DeviceShelf } from "./device-library";
import { holdPicture } from "./held-pictures";
import { DEVICE_ROW } from "./home-cards";
import { homeRowsFor, type HomeRows } from "./home-state";
import { t } from "./i18n";
import type { PocketTitle } from "./pocket";

const HAD_ROW = "device-row";
const hadRow = (): boolean => {
  try { return localStorage.getItem(HAD_ROW) === "1"; } catch { return false; }
};
const keepHadRow = (had: boolean): void => {
  try { if (had) localStorage.setItem(HAD_ROW, "1"); else localStorage.removeItem(HAD_ROW); } catch { /* Home only jumps once more */ }
};

/** What the app keeps, as one more library. Read again when a film came or went, and with every `visit`. */
export function useDeviceLibrary(kept: readonly PocketTitle[] | null, visit: string) {
  const [shelf, setShelf] = useState<DeviceShelf>();
  const [cards, setCards] = useState<HomeCard[]>([]);
  /** The row was there last time and the app has not said yet, so Home keeps its place. */
  const [expected, setExpected] = useState(() => deviceAnswers() && hadRow());
  const here = kept?.filter((title) => title.state === "ready").map((title) => title.id).join(" ") ?? "";
  const known = kept !== null;
  useEffect(() => {
    if (!known) return;
    if (!here || !deviceAnswers()) {
      setShelf(undefined);
      setCards([]);
      setExpected(false);
      keepHadRow(false);
      return;
    }
    let live = true;
    void Promise.all([deviceShelf(), deviceCards()]).then(([nextShelf, nextCards]) => {
      if (!live) return;
      nextShelf?.posters.forEach((url) => holdPicture(url));
      setShelf(nextShelf);
      setCards(nextCards);
      setExpected(false);
      keepHadRow(nextCards.length > 0);
    });
    return () => { live = false; };
  }, [known, here, visit]);
  return { shelf, cards, expected };
}

/** Home with the device's own row right after Continue watching. */
export function useHomeWithDevice(rows: HomeRows, order: HomeOrderEntry[], { cards, expected }: { cards: HomeCard[]; expected: boolean }, admin: boolean) {
  return useMemo(() => {
    if (!cards.length && !expected) return { rows, order };
    const asked: HomeOrderEntry[] = order.length ? order : homeRowsFor(admin).map((id) => ({ id }));
    const at = asked.findIndex((entry) => entry.id === "resume") + 1;
    return {
      rows: { ...rows, [DEVICE_ROW]: { status: cards.length ? "ok" as const : "loading" as const, items: cards, hasMore: true, partial: false, request: 0, settled: cards.length > 0 } },
      order: [...asked.slice(0, at), { id: DEVICE_ROW, title: t("downloads.section.pocket") }, ...asked.slice(at)],
    };
  }, [rows, order, cards, expected, admin]);
}
