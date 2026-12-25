// Stremio Offline service worker: notifications only. No fetch handler, nothing cached.
// A push carries no content; the worker asks the server what to show, with the cookie of
// whoever is signed in in this browser now. Names must match `src/push-viewer.ts`.
const PUSH_DB = "stremio-offline-push";
const PUSH_STORE = "state";
const PUSH_KEY = "viewer";
const VIEWER_LOCK = "stremio-offline-viewer";
const TITLE = "Stremio Offline";
const FALLBACK = {
  signIn: "Something new in Stremio Offline. Sign in to see it.",
  something: "Something new in Stremio Offline",
};
const VIEWS = new Set(["home", "following", "downloads"]);

self.addEventListener("install", () => { self.skipWaiting(); });
self.addEventListener("activate", (event) => { event.waitUntil(self.clients.claim()); });

function readState() {
  return new Promise((resolve) => {
    let request;
    try {
      request = indexedDB.open(PUSH_DB, 1);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => { request.result.createObjectStore(PUSH_STORE); };
    request.onerror = () => resolve(null);
    request.onsuccess = () => {
      const db = request.result;
      try {
        const get = db.transaction(PUSH_STORE, "readonly").objectStore(PUSH_STORE).get(PUSH_KEY);
        get.onsuccess = () => { db.close(); resolve(get.result || null); };
        get.onerror = () => { db.close(); resolve(null); };
      } catch {
        db.close();
        resolve(null);
      }
    };
  });
}

function lockManager() {
  return self.navigator && self.navigator.locks && typeof self.navigator.locks.request === "function"
    ? self.navigator.locks
    : null;
}

// Every notification gets its own tag: on an iPhone one that reuses the tag of a notification
// already on screen is neither shown nor replaces the old one.
let sequence = 0;
function show(title, body, open, tag) {
  sequence += 1;
  return self.registration.showNotification(title, {
    body,
    tag: tag || `so-${Date.now()}-${sequence}`,
    icon: "/icon-192.png",
    data: { open: VIEWS.has(open) ? open : "home" },
  });
}

const UNREACHABLE = "unreachable";

async function fetchPending() {
  try {
    const subscription = await self.registration.pushManager.getSubscription();
    const response = await fetch("/api/notifications/pending", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: subscription ? subscription.endpoint : "" }),
    });
    const type = response.headers.get("content-type") || "";
    // The server is there but cannot answer now: that says nothing about who is signed in.
    if (response.status >= 500 || response.status === 429) return UNREACHABLE;
    if (!response.ok || response.type !== "basic" || !type.includes("application/json")) return null;
    const answer = await response.json();
    return answer && typeof answer.viewer === "string" && Array.isArray(answer.messages) ? answer : null;
  } catch {
    return UNREACHABLE;
  }
}

async function handlePush() {
  const locks = lockManager();
  const before = locks ? await locks.request(VIEWER_LOCK, { mode: "exclusive" }, () => readState()) : null;
  const texts = (before && before.texts) || FALLBACK;
  const answer = await fetchPending();
  if (!answer) return show(TITLE, texts.signIn, "home");
  if (answer === UNREACHABLE) return show(TITLE, texts.something, "home");
  if (answer.messages.length === 0) {
    return show(TITLE, answer.placeholder && typeof answer.placeholder.body === "string" ? answer.placeholder.body : texts.something, "home");
  }
  // Titles only for a viewer both snapshots agree on, confirmed by the page, adult, and the one
  // the server answered for. Anything else gets the text with no title.
  if (!locks) return show(TITLE, texts.something, "home");
  return locks.request(VIEWER_LOCK, { mode: "exclusive" }, async () => {
    const after = await readState();
    const trusted = Boolean(before && after)
      && before.generation === after.generation
      && !before.switching && !after.switching
      && after.viewer !== null
      && after.viewer === answer.viewer
      && !after.child
      && answer.child === false;
    if (!trusted) return show(TITLE, texts.something, "home");
    await Promise.all(answer.messages.map((message) =>
      show(String(message.title || TITLE), String(message.body || ""), message.open, `so-${message.id}`)));
  });
}

self.addEventListener("push", (event) => {
  event.waitUntil(handlePush().catch(() => show(TITLE, FALLBACK.something, "home")));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const open = VIEWS.has(data.open) ? data.open : "home";
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const client = windows.find((candidate) => new URL(candidate.url).origin === self.location.origin);
    if (client) {
      await client.focus();
      client.postMessage({ type: "stremio-offline-open", view: open });
      return;
    }
    await self.clients.openWindow(open === "home" ? "/" : `/?open=${open}`);
  })());
});
