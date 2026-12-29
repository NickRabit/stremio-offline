export const HELD_LIMIT = 200;
/** The pictures of the Library drawn lately. A browser forgets a picture soon after its page is left, and one it is
 *  told to decode when it has time leaves its tile empty for a moment. */
const held = new Map<string, HTMLImageElement>();

export const isHeld = (url: string | undefined): boolean => url !== undefined && held.has(url);

export function holdPicture(url: string, loaded?: HTMLImageElement): void {
  const image = held.get(url) ?? loaded ?? new Image();
  if (image.getAttribute("src") !== url) image.src = url;
  held.delete(url);
  held.set(url, image);
  if (held.size <= HELD_LIMIT) return;
  const oldest = held.keys().next().value;
  if (oldest !== undefined) held.delete(oldest);
}

/** How a tile loads its picture: one that is held stands in the first frame. */
export const drawing = (url: string | undefined): { loading: "eager" | "lazy"; decoding: "sync" | "async" } =>
  isHeld(url) ? { loading: "eager", decoding: "sync" } : { loading: "lazy", decoding: "async" };

export function forgetHeldPictures(): void {
  held.clear();
}
