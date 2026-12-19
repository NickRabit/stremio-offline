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
  const loads = useRef(0);
  const states = useRef(new Map<string, {
    confirmed?: TitleStatusAnswer;
    generation: number;
    settled: number;
    pending: number;
    /** A reload asked for while a save was on its way: it runs once the saves settle. */
    reloadWanted: boolean;
    tail: Promise<unknown>;
  }>());
  const show = useCallback((scope: string, answer: TitleStatusAnswer | null) => {
    const next = answer ? { scope, answer } : null;
    setLoaded((previous) => answer ? next : previous?.scope === scope ? null : previous);
  }, []);
  const stateOf = (scope: string) => {
    let state = states.current.get(scope);
    if (!state) {
      state = { generation: 0, settled: 0, pending: 0, reloadWanted: false, tail: Promise.resolve() };
      states.current.set(scope, state);
    }
    return state;
  };
  current.current = { type, id, enabled };
  const active = enabled && Boolean(id) && (type === "movie" || type === "series");
  const scope = active ? `${type}:${id}` : "";
  const answer = loaded?.scope === scope ? loaded.answer : null;

  const load = useCallback((titleType: "movie" | "series", titleId: string, key: string) => {
    const state = stateOf(key);
    // A save in flight would make this answer stale on arrival; ask again once it settles.
    if (state.pending > 0) { state.reloadWanted = true; return Promise.resolve(); }
    const ticket = ++loads.current;
    const generation = state.generation;
    const settled = state.settled;
    return api.titleStatus(titleType, titleId)
      .then((next) => {
        const latest = current.current;
        if (ticket !== loads.current || state.generation !== generation || state.settled !== settled
          || !latest.enabled || latest.id !== titleId || latest.type !== titleType) return;
        state.confirmed = next;
        show(key, next);
      })
      .catch(() => undefined);
  }, [show]);

  useEffect(() => {
    if (!active || !id) return;
    void load(type as "movie" | "series", id, scope);
  }, [type, id, active, scope, revision, load]);

  const set = useCallback(async (status: TitleStatus | null, name?: string): Promise<boolean> => {
    const wanted = current.current;
    if (!wanted.enabled || !wanted.id || (wanted.type !== "movie" && wanted.type !== "series")) return false;
    const key = `${wanted.type}:${wanted.id}`;
    const state = stateOf(key);
    state.generation += 1;
    state.pending += 1;
    show(key, { enabled: true, status, explicit: status !== null });
    const deliver = async (): Promise<boolean> => {
      try {
        const next = await api.setTitleStatus(wanted.type as "movie" | "series", wanted.id!, status, name);
        state.pending -= 1;
        state.settled += 1;
        const latest = current.current;
        if (latest.enabled && latest.id === wanted.id && latest.type === wanted.type) {
          state.confirmed = next;
          show(key, next);
        }
        setFailedScope((failed) => failed === key ? null : failed);
        if (state.pending === 0 && state.reloadWanted) {
          state.reloadWanted = false;
          void load(wanted.type as "movie" | "series", wanted.id!, key);
        }
        return true;
      } catch {
        state.pending -= 1;
        state.settled += 1;
        const latest = current.current;
        if (latest.enabled && latest.id === wanted.id && latest.type === wanted.type) {
          if (state.confirmed) show(key, state.confirmed);
          else {
            show(key, null);
            if (state.pending === 0) { state.reloadWanted = false; void load(wanted.type as "movie" | "series", wanted.id!, key); }
          }
        }
        if (state.pending === 0 && state.reloadWanted) {
          state.reloadWanted = false;
          void load(wanted.type as "movie" | "series", wanted.id!, key);
        }
        setFailedScope(key);
        return false;
      }
    };
    const run = state.pending === 1
      ? deliver()
      : state.tail.catch(() => undefined).then(deliver);
    state.tail = run.then(() => undefined, () => undefined);
    return run;
  }, [load, show]);

  const reload = useCallback(() => setRevision((value) => value + 1), []);
  return { answer, set, reload, failed: active && failedScope === scope };
}
