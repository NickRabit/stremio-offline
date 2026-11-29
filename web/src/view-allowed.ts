import type { View } from "./App";
import { childViewAllowed } from "./child-policy";

export function viewAllowed(target: View, ctx: {
  role: "admin" | "user" | undefined;
  child: boolean;
  childCatalogue: boolean;
  restricted: boolean | undefined;
}): boolean {
  if (ctx.child && !childViewAllowed(target, ctx.childCatalogue)) return false;
  if (target === "stats") return ctx.role === "admin";
  if (target === "home") return ctx.restricted === false;
  return true;
}
