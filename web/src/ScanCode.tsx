import { useMemo, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { renderSVG } from "uqr";
import { copyText } from "./clipboard";
import { useI18n } from "./i18n";

/** The code to type, set the same wherever one is shown. A long key takes smaller letters. */
export function TypedCode({ code, label, long }: { code: string; label?: string; long?: boolean }) {
  return <code className={long ? "scan-code long" : "scan-code"} aria-label={label ? `${label} ${code}` : undefined}>{code}</code>;
}

/** A picture to scan with the code to type under it. Every place that offers both looks the same:
 *  what to do, the picture, the code, Copy, and then whatever that place has to add. */
export function ScanCode({ lead, link, alt, code, label, long, copyLabel, onError, children }: {
  lead?: ReactNode;
  /** What the picture holds; without it only the code is shown. */
  link?: string | null;
  alt: string;
  code: string;
  label?: string;
  long?: boolean;
  /** Leave out where the place has its own way to pass the code on. */
  copyLabel?: string;
  onError?: (error: unknown) => void;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState("");
  const picture = useMemo(() => link ? renderSVG(link, { ecc: "M", border: 1 }) : "", [link]);
  const copy = async () => {
    try { await copyText(long ? code : code.replace(/\s/g, "")); setCopied(code); }
    catch (error) { onError?.(error); }
  };
  return <div className="scan-block">
    {lead}
    {picture && <img className="scan-qr" src={"data:image/svg+xml;utf8," + encodeURIComponent(picture)} alt={alt} data-link={link}/>}
    <TypedCode code={code} label={label} long={long}/>
    {copyLabel && <button type="button" className="link-button scan-copy" onClick={() => void copy()}>
      {copied === code ? <Check/> : <Copy/>} {copied === code ? t("twoFactor.copied") : copyLabel}
    </button>}
    {children}
  </div>;
}
