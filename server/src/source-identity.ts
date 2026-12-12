/** Which version of a file an answer belongs to. The proxy stitches one response together from
 *  several answers of the source -- blocks read ahead, a cached start, a transfer picked up after
 *  it broke off -- and a source may serve another version of the film at the same address (a
 *  debrid link re-resolved after it expired). Bytes of two versions must never meet in one
 *  response, nor in one player's reads of the film. */
export interface SourceIdentity {
  /** The whole file's length, when the answer told it. */
  size?: number;
  etag?: string;
  lastModified?: string;
}

export interface ContentRange { start: number; end: number; total: number }

/** A `bytes start-end/total` header whose numbers are safe integers that make sense together. */
export const parseContentRange = (value: string | null | undefined): ContentRange | undefined => {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(value ?? "");
  if (!match) return undefined;
  const [start, end, total] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (![start, end, total].every(Number.isSafeInteger) || start > end || end >= total) return undefined;
  return { start, end, total };
};

/** The validators an answer carries, and the file's size when it says it: the total of its
 *  Content-Range, or the length of a whole-file 200. */
export const identityOf = (response: Pick<Response, "status" | "headers">, size?: number): SourceIdentity => {
  const identity: SourceIdentity = {};
  const told = size ?? (response.status === 206
    ? parseContentRange(response.headers.get("content-range"))?.total
    : response.status === 200 ? Number(response.headers.get("content-length") ?? NaN) : undefined);
  if (told !== undefined && Number.isSafeInteger(told) && told > 0) identity.size = told;
  const etag = response.headers.get("etag");
  if (etag) identity.etag = etag;
  const lastModified = response.headers.get("last-modified");
  if (lastModified) identity.lastModified = lastModified;
  return identity;
};

/** Whether two answers may belong to one version: nothing either of them says contradicts the other. */
export const compatible = (a: SourceIdentity | undefined, b: SourceIdentity | undefined): boolean => {
  if (!a || !b) return true;
  if (a.size !== undefined && b.size !== undefined && a.size !== b.size) return false;
  if (a.etag !== undefined && b.etag !== undefined && a.etag !== b.etag) return false;
  if (a.lastModified !== undefined && b.lastModified !== undefined && a.lastModified !== b.lastModified) return false;
  return true;
};

/** Everything both say, for checking the answers that follow against all of it at once: a block
 *  with no ETag between two with different ones must not bridge them. */
export const merged = (a: SourceIdentity | undefined, b: SourceIdentity | undefined): SourceIdentity => ({ ...b, ...a });

/** Whether `next` provably continues the version `original` describes: every validator the original
 *  carried comes back unchanged (an answer without it cannot show it is the same file), and the
 *  size agrees. */
export const continues = (original: SourceIdentity, next: SourceIdentity): boolean => {
  if (original.size !== undefined && next.size !== original.size) return false;
  if (original.etag !== undefined && next.etag !== original.etag) return false;
  if (original.lastModified !== undefined && next.lastModified !== original.lastModified) return false;
  return true;
};

/** The validators `known` -- the version the source serves now -- adds to an answer that carries
 *  none of its own, when nothing in the answer contradicts it. They only make checks of that answer
 *  stricter: it leaves with that version, and what continues it must be of it too. They never
 *  vouch for its bytes to anyone else (see `validated`). */
export const inherited = (identity: SourceIdentity, known: SourceIdentity | undefined): SourceIdentity => {
  const generation: SourceIdentity = {};
  if (!known || !compatible(known, identity)) return generation;
  if (identity.etag === undefined && known.etag !== undefined) generation.etag = known.etag;
  if (identity.lastModified === undefined && known.lastModified !== undefined) generation.lastModified = known.lastModified;
  return generation;
};

/** The generation to give an answer kept from before `known` was recorded: none when the answer
 *  carries a validator, or was already given one, or contradicts `known`. */
export const lateGeneration = (identity: SourceIdentity | undefined, generation: SourceIdentity | undefined, known: SourceIdentity): SourceIdentity | undefined => {
  if (validated(identity) || validated(generation) || !compatible(identity, known)) return undefined;
  const late = inherited(identity ?? {}, known);
  return validated(late) ? late : undefined;
};

/** Whether an identity says enough to trust that another request for the same address got the
 *  same bytes: without a validator, only the size would vouch for it. */
export const validated = (identity: SourceIdentity | undefined): boolean => !!identity && (identity.etag !== undefined || identity.lastModified !== undefined);
