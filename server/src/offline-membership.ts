import { createHash } from "node:crypto";
import { AppError } from "./errors.js";

export function membershipVersion(owner: string, collection: string, rows: unknown): string {
  return createHash("sha256").update(JSON.stringify([owner, collection, rows])).digest("hex");
}

export interface MembershipEdit {
  type: "movie" | "series";
  id: string;
  name: string;
  wanted: boolean;
}

export function membershipEdits(body: unknown): { revision: string; edits: MembershipEdit[] } {
  const invalid = () => new AppError("Invalid collection changes.", "err.invalidRequest", 400);
  const { revision, edits } = (body ?? {}) as Record<string, unknown>;
  if (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision) ||
      !Array.isArray(edits) || !edits.length || edits.length > 100) throw invalid();
  const keys = new Set<string>();
  for (const edit of edits) {
    const { type, id, name, wanted } = edit ?? {};
    if ((type !== "movie" && type !== "series") || typeof id !== "string" || !id.trim() || id.trim() !== id ||
        id.length > 256 || typeof name !== "string" || !name.trim() || name.length > 300 ||
        typeof wanted !== "boolean" || keys.has(type + ":" + id)) throw invalid();
    keys.add(type + ":" + id);
  }
  return { revision, edits };
}
