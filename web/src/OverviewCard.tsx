import type { ReactElement, ReactNode } from "react";
import { MoreVertical } from "lucide-react";

/** One card on an overview page (Favourites, Lists): the open button the page draws, and an
 *  optional overflow menu on the artwork, the way Continue watching draws it. */
export function OverviewCard({ className, open, menu }: {
  className?: string;
  open: ReactElement;
  menu?: { label: string; open: boolean; onToggle: () => void; children: ReactNode };
}) {
  return <article className={className ? `browse-item favorite-card ${className}` : "browse-item favorite-card"}>
    <div className="browse-frame">
      {open}
      {menu && <button type="button" className="browse-menu" aria-label={menu.label} aria-expanded={menu.open} onClick={menu.onToggle}><MoreVertical/></button>}
    </div>
    {menu?.open && <span className="browse-actions" onClick={(event) => event.stopPropagation()}>{menu.children}</span>}
  </article>;
}
