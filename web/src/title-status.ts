import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { TitleStatus, TitleStatusAnswer } from "./types";

export function useTitleStatus(type: string, id: string | undefined, enabled: boolean): {
  answer: TitleStatusAnswer | null;
  set: (status: TitleStatus | null, name?: string) => Promise<boolean>;
  reload: () => void;
  failed: boolean;
} {
  const [loaded, setLoaded] = useState<{ scope: string; answer: TitleStatusAnswer } | null>(null);
  const [revision, setRevision] = useState(0);
  const [failedScope, setFailedScope] = useState<string | null>(null);
  const current = useRef({ type, id, enabled });
  const loadedRef = useRef(loaded);
  const sequence = useRef(0);
  const shown = useRef(0);
  const show = useCallback((next: { scope: string; answer: TitleStatusAnswer }) => {
    loadedRef.current = next;
    setLoaded(next);
  }, []);
  const accept = useCallback((ticket: number, next: { scope: string; answer: TitleStatusAnswer }) => {
    if (ticket < shown.current) return;
    shown.current = ticket;
    show(next);
  }, [show]);
  current.current = { type, id, enabled };
  loadedRef.current = loaded;
  const active = enabled && Boolean(id) && (type === "movie" || type === "series");
  const scope = active ? `${type}:${id}` : "";
  const answer = loaded?.scope === scope ? loaded.answer : null;

  useEffect(() => {
    if (!active || !id) return;
    let live = true;
    const ticket = ++sequence.current;
    api.titleStatus(type as "movie" | "series", id)
      .then((next) => { if (live) accept(ticket, { scope, answer: next }); })
      .catch(() => undefined);
    return () => { live = false; };
  }, [type, id, active, scope, revision, accept]);

  const set = useCallback(async (status: TitleStatus | null, name?: string): Promise<boolean> => {
    const wanted = current.current;
    if (!wanted.enabled || !wanted.id || (wanted.type !== "movie" && wanted.type !== "series")) return false;
    const key = `${wanted.type}:${wanted.id}`;
    const previous = loadedRef.current?.scope === key
      ? loadedRef.current.answer
      : { status: null, explicit: false };
    const ticket = ++sequence.current;
    shown.current = ticket;
    show({ scope: key, answer: { status, explicit: status !== null } });
    try {
      const next = await api.setTitleStatus(wanted.type, wanted.id, status, name);
      const latest = current.current;
      if (latest.enabled && latest.id === wanted.id && latest.type === wanted.type) {
        accept(ticket, { scope: key, answer: next });
      }
      setFailedScope((failed) => failed === key ? null : failed);
      return true;
    } catch {
      const latest = current.current;
      if (ticket === sequence.current && latest.enabled && latest.id === wanted.id && latest.type === wanted.type) {
        accept(ticket, { scope: key, answer: previous });
        setFailedScope(key);
      }
      return false;
    }
  }, [accept, show]);

  const reload = useCallback(() => setRevision((value) => value + 1), []);
  return { answer, set, reload, failed: active && failedScope === scope };
}
