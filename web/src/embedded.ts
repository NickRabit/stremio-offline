import type { View } from "./App";

export type AppMessage = {
  type: "session";
  account: string | null;
} | {
  type: "view";
  view: View;
};

type WebKitWindow = Window & {
  webkit?: {
    messageHandlers?: {
      stremioOffline?: {
        postMessage(message: AppMessage): void;
      };
    };
  };
};

export function insideApp(): boolean {
  const userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  return userAgent.includes("StremioOfflinePhone/") || userAgent.includes("StremioOfflinePad/");
}

export function tellApp(message: AppMessage): void {
  if (!insideApp()) return;
  (window as WebKitWindow).webkit?.messageHandlers?.stremioOffline?.postMessage(message);
}
