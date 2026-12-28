import { useEffect, useMemo, useState } from "react";
import type { HomeCard, HomeOrderEntry } from "../../server/src/home";
import { deviceAnswers, deviceCards, deviceShelf, type DeviceShelf } from "./device-library";
import { DEVICE_ROW } from "./home-cards";
import { homeRowsFor, type HomeRows } from "./home-state";
import { t } from "./i18n";
import type { PocketTitle } from "./pocket";

/** What the app keeps, as one more library. Read again when a film came or went, and with every `visit`. */
export function useDeviceLibrary(kept: readonly PocketTitle[] | null, visit: string) {
  const [shelf, setShelf] = useState<DeviceShelf>();
  const [cards, setCards] = useState<HomeCard[]>([]);
  const here = kept?.filter((title) => title.state === "ready").map((title) => title.id).join(" ") ?? "";
  useEffect(() => {
    if (!here || !deviceAnswers()) { setShelf(undefined); setCards([]); return; }
    let live = true;
    void Promise.all([deviceShelf(), deviceCards()]).then(([nextShelf, nextCards]) => {
      if (!live) return;
      setShelf(nextShelf);
      setCards(nextCards);
    });
    return () => { live = false; };
  }, [here, visit]);
  return { shelf, cards };
}

/** Home with the device's own row right after Continue watching. */
export function useHomeWithDevice(rows: HomeRows, order: HomeOrderEntry[], cards: HomeCard[], admin: boolean) {
  return useMemo(() => {
    if (!cards.length) return { rows, order };
    const asked: HomeOrderEntry[] = order.length ? order : homeRowsFor(admin).map((id) => ({ id }));
    const at = asked.findIndex((entry) => entry.id === "resume") + 1;
    return {
      rows: { ...rows, [DEVICE_ROW]: { status: "ok" as const, items: cards, hasMore: true, partial: false, request: 0, settled: true } },
      order: [...asked.slice(0, at), { id: DEVICE_ROW, title: t("downloads.section.pocket") }, ...asked.slice(at)],
    };
  }, [rows, order, cards, admin]);
}
