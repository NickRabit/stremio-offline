import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { t } from "./i18n";

interface Question { text: string; action: string; danger: boolean; answer: (confirmed: boolean) => void }

let show: ((question: Question) => void) | null = null;

/**
 * Asks before something is lost. `action` is the word on the confirming button, the same one that
 * opened the question; `danger` is off where nothing is lost. Cancel, Escape and a click outside
 * answer no.
 */
export function askConfirm(text: string, action: string, danger = true): Promise<boolean> {
  // Without the host (a component drawn alone) the browser asks.
  const ask = show;
  return ask ? new Promise((answer) => ask({ text, action, danger, answer })) : Promise.resolve(window.confirm(text));
}

/** The one place questions are drawn, above whatever dialog asked. */
export function ConfirmHost() {
  const [waiting, setWaiting] = useState<Question[]>([]);
  useEffect(() => {
    show = (question) => setWaiting((current) => [...current, question]);
    return () => { show = null; };
  }, []);
  const question = waiting[0];
  if (!question) return null;
  return <ConfirmDialog key={question.text} question={question} onAnswer={(confirmed) => {
    setWaiting((current) => current.filter((item) => item !== question));
    question.answer(confirmed);
  }}/>;
}

function ConfirmDialog({ question, onAnswer }: { question: Question; onAnswer: (confirmed: boolean) => void }) {
  const dialog = useRef<HTMLDivElement | null>(null);
  const refuse = () => onAnswer(false);
  useDialogFocus(dialog, refuse);
  useDialogViewport(dialog);
  // The player and the page listen on the window: Space would play or pause under the question
  // instead of pressing its button.
  useEffect(() => {
    const node = dialog.current!;
    const keep = (event: KeyboardEvent) => event.stopPropagation();
    node.addEventListener("keydown", keep);
    return () => node.removeEventListener("keydown", keep);
  }, []);
  // The question leads; what follows it is the consequence.
  const [, title, detail] = /^(.*?\?)\s+(\S[\s\S]*)$/.exec(question.text) ?? [undefined, question.text, ""];
  return createPortal(<div
    ref={dialog} className="identify-overlay confirm-overlay" role="dialog" aria-modal="true" tabIndex={-1}
    aria-labelledby="confirm-title" {...(detail ? { "aria-describedby": "confirm-detail" } : {})}
    onClick={(event) => { if (event.target === event.currentTarget) refuse(); }}
  >
    <div className="panel identify-card confirm-card">
      <h2 id="confirm-title">{title}</h2>
      {detail && <p id="confirm-detail">{detail}</p>}
      <footer className="dialog-foot">
        <button type="button" onClick={refuse}>{t("common.cancel")}</button>
        <button type="button" className={question.danger ? "primary danger" : "primary"} onClick={() => onAnswer(true)}>{question.action}</button>
      </footer>
    </div>
  </div>, document.body);
}
