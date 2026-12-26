import type { RatedTitle } from "./TitleRating";
import type { TitleStatus, TitleStatusAnswer } from "./types";

/** Why a detail leaves an action of the whole title out. An action is never just missing: the
 *  detail that has none says which of these it is, so a new detail or a new action cannot forget one. */
export type ActionGap =
  /** The account may not do this at all. */
  | "account"
  /** Nobody can say which title this is, so there is nothing to keep the answer under. */
  | "unknown-title"
  /** The app that holds the detail did not hand the action over. */
  | "not-offered";

export interface FavoriteAction {
  on: boolean;
  toggle: (favorite: boolean) => void | Promise<unknown>;
  disabled?: boolean;
  /** Replaces the control's accessible name. The visible label stays Favourite. */
  ariaLabel?: string;
  title?: string;
}

/** The viewer's status of a title, as `useTitleStatus` keeps it. */
export interface StatusControl {
  answer: TitleStatusAnswer | null;
  set: (status: TitleStatus | null, name?: string) => Promise<boolean>;
  reload: () => void;
}

export interface TitleActions {
  favorite: FavoriteAction | ActionGap;
  /** Opens the dialog that adds the title to a list. */
  list: (() => void) | ActionGap;
  /** What the account rates here; an episode stands for its series. */
  rating: RatedTitle | ActionGap;
  /** `answer` stays null until the server has said whether it keeps one; nothing is drawn before. */
  status: { answer: TitleStatusAnswer | null; set: (status: TitleStatus | null) => Promise<boolean> } | ActionGap;
}

/** The action itself, or nothing where the detail gave a reason instead. */
export const offered = <T extends object>(action: T | ActionGap): T | undefined => typeof action === "string" ? undefined : action;

/** What a detail knows about its title: the one place that turns it into the title's own actions,
 *  shared by the catalogue's page, a library's own detail and a media server's. */
export function titleActions({ child, name, favorite, openLists, rated, status }: {
  child: boolean;
  /** The title's name, kept beside a status. */
  name: string;
  favorite: FavoriteAction | ActionGap;
  /** A child's account keeps no lists, whatever the detail says here. */
  openLists: (() => void) | ActionGap;
  rated: RatedTitle | ActionGap;
  status: StatusControl | ActionGap;
}): TitleActions {
  const star = offered(favorite);
  const kept = offered(status);
  return {
    // A starred title counts as planned, so the status is read again once the star has landed.
    favorite: star && kept ? {
      ...star,
      toggle: async (next) => { try { await star.toggle(next); } finally { kept.reload(); } },
    } : favorite,
    list: child ? "account" : openLists,
    rating: rated,
    status: kept ? { answer: kept.answer, set: (next) => kept.set(next, name) } : status as ActionGap,
  };
}
