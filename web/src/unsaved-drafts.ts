import { useEffect, useRef } from "react";

const drafts = new Set<number>();
let nextDraftId = 0;
let editCount = 0;

export function useUnsavedDraft(dirty: boolean, content: string): void {
  const id = useRef(0);
  if (id.current === 0) id.current = ++nextDraftId;
  const lastContent = useRef(content);

  useEffect(() => {
    if (lastContent.current === content) return;
    lastContent.current = content;
    if (dirty) editCount += 1;
  }, [content]);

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

export function draftEdits(): number {
  return editCount;
}

export function resetDraftsForTests(): void {
  drafts.clear();
  editCount = 0;
}
