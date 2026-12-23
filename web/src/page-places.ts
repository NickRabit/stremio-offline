import { useLayoutEffect, useRef } from "react";

/** Where one part of the page stands: `key` names the place, `value` is what it takes to return. */
interface Place { key: string; value: unknown }
export type PagePlace = ReadonlyMap<string, Place>;

interface Part { key: string; read: () => unknown; show: (value: never) => void }
const parts = new Map<string, Part>();
/** Places of parts that are not on the page yet; each takes its own as it appears. */
let waiting = new Map<string, unknown>();
let edition = 0;

/** Something was deleted, moved or renamed: a remembered place may name what is gone. */
export const placesOutdated = () => { edition += 1; };
export const placesEdition = () => edition;

/** Lets the device's Forward bring a part of the page back to a place it was left from. `read` is
 *  asked when the place is about to be left, so it can say how far the page was scrolled. */
export function usePagePlace<T>(name: string, key: string, read: () => T, show: (value: T) => void) {
  const latest = useRef({ key, read, show });
  latest.current = { key, read, show };
  useLayoutEffect(() => {
    const part: Part = {
      get key() { return latest.current.key; },
      read: () => latest.current.read(),
      show: (value: never) => latest.current.show(value as T),
    };
    parts.set(name, part);
    if (waiting.has(name)) {
      const value = waiting.get(name) as T;
      waiting.delete(name);
      latest.current.show(value);
    }
    return () => { if (parts.get(name) === part) parts.delete(name); };
  }, [name]);
}

export const readPlace = (): PagePlace =>
  new Map([...parts].map(([name, part]) => [name, { key: part.key, value: part.read() }]));

export const samePlace = (place: PagePlace): boolean =>
  place.size === parts.size && [...parts].every(([name, part]) => place.get(name)?.key === part.key);

export function showPlace(place: PagePlace) {
  waiting = new Map();
  for (const [name, { value }] of place) {
    const part = parts.get(name);
    if (part) part.show(value as never);
    else waiting.set(name, value);
  }
}

export const forgetPlaces = () => { waiting = new Map(); };
