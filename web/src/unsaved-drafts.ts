import { useEffect, useRef } from "react";

const drafts = new Set<number>();
let nextDraftId = 0;

export function useUnsavedDraft(dirty: boolean): void {
  const id = useRef(0);
  if (id.current === 0) id.current = ++nextDraftId;

  useEffect(() => {
    if (!dirty) {
      drafts.delete(id.current);
      return;
    }
    drafts.add(id.current);
    return () => { drafts.delete(id.current); };
  }, [dirty]);
}

export function hasUnsavedDrafts(): boolean {
  return drafts.size > 0;
}

export function resetDraftsForTests(): void {
  drafts.clear();
}
