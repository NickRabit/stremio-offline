import type { View } from "./App";
import { childViewAllowed } from "./child-policy";

export function viewAllowed(target: View, ctx: {
  role: "admin" | "user" | undefined;
  child: boolean;
  childCatalogue: boolean;
  restricted: boolean | undefined;
  /** The phone app answers from itself, and its Downloads page lists what it keeps. */
  pocket?: boolean;
  /** The signed-in account itself is a child, even when the pocket also makes the session narrow. */
  accountChild?: boolean;
}): boolean {
  if (ctx.pocket && target === "downloads") return true;
  if (ctx.pocket && ctx.accountChild !== true && (target === "resume" || target === "favorites" || target === "lists")) return true;
  if (ctx.child && !childViewAllowed(target, ctx.childCatalogue)) return false;
  if (target === "stats") return ctx.role === "admin";
  if (target === "home") return ctx.restricted === false;
  return true;
}
