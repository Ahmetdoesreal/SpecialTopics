// Wallet service worker (WALLET-06): the app opens without a connection.
//
// - Page loads (navigations): network first, so a new version arrives at once;
//   offline, the last page that loaded is served from the cache.
// - Built files under /assets/ carry a content hash in their name: cache first.
// - Everything else, the API (/api/) above all, goes to the network untouched:
//   ticket data is cached by the app itself (src/offline/ticketCache.js), with
//   its age shown, never silently by the worker.
const VERSION = "wallet-shell-v1";
const SHELL = "/";

function strategyFor(request) {
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return "network";
  if (url.pathname.startsWith("/api/")) return "network";
  if (request.mode === "navigate") return "page";
  if (url.pathname.startsWith("/assets/")) return "asset";
  return "network";
}

async function page(request) {
  const cache = await caches.open(VERSION);
  try {
    const response = await fetch(request);
    if (response.ok) await cache.put(SHELL, response.clone());
    return response;
  } catch (error) {
    const saved = await cache.match(SHELL);
    if (saved) return saved;
    throw error;
  }
}

async function asset(request) {
  const cache = await caches.open(VERSION);
  const saved = await cache.match(request);
  if (saved) return saved;
  const response = await fetch(request);
  if (response.ok) await cache.put(request, response.clone());
  return response;
}

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((name) => name !== VERSION).map((name) => caches.delete(name))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const strategy = strategyFor(event.request);
  if (strategy === "page") event.respondWith(page(event.request));
  else if (strategy === "asset") event.respondWith(asset(event.request));
});

// For tests (tests/wallet/offline.test.js), which run this file with fake globals.
self.walletWorker = { VERSION, strategyFor, page, asset };
