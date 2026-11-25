/**
 * Register public/sw.js (WALLET-06). Returns the registration, or null where
 * there are no service workers (old browsers, plain-http pages other than
 * localhost) or registration fails: the wallet then works online only.
 */
export async function registerWorker({ navigator = globalThis.navigator, url = "/sw.js" } = {}) {
  if (!navigator?.serviceWorker?.register) return null;
  try {
    return await navigator.serviceWorker.register(url, { scope: "/" });
  } catch {
    return null;
  }
}
