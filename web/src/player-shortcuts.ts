export type PlayerShortcut =
  | "toggle" | "back" | "forward" | "subtitles" | "slower" | "faster"
  | "subtitlesEarlier" | "subtitlesLater" | "fullscreen" | "pip" | "mute";

type Press = Pick<KeyboardEvent, "key" | "code" | "shiftKey" | "ctrlKey" | "metaKey" | "altKey" | "isComposing">;

const KEYS: Record<string, PlayerShortcut> = {
  " ": "toggle", k: "toggle", ArrowLeft: "back", ArrowRight: "forward", c: "subtitles", t: "subtitles",
  f: "fullscreen", p: "pip", m: "mute", "<": "slower", ">": "faster", ",": "subtitlesEarlier", ".": "subtitlesLater",
};

/** A layout without Latin letters (Cyrillic, Greek) is read by the place of the key. */
const latinKey = ({ key, code, shiftKey }: Press): string => {
  if (!/^\p{L}$/u.test(key) || /\p{Script=Latin}/u.test(key)) return key;
  if (code === "Comma") return shiftKey ? "<" : ",";
  if (code === "Period") return shiftKey ? ">" : ".";
  return /^Key[A-Z]$/.test(code) ? code.slice(3) : key;
};

/** What a key press asks of the player; a combination that belongs to the browser asks for nothing. */
export const playerShortcut = (event: Press): PlayerShortcut | undefined => {
  if (event.isComposing || event.metaKey) return undefined;
  const key = latinKey(event);
  const name = key.length === 1 ? key.toLowerCase() : key;
  // AltGr, which types < and > on a Czech keyboard, reports itself as Ctrl with Alt or as Alt alone.
  const typed = "<>,.".includes(name) && event.altKey;
  if ((event.ctrlKey || event.altKey) && !typed) return undefined;
  return Object.hasOwn(KEYS, name) ? KEYS[name] : undefined;
};
