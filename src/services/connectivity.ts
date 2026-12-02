// Whether the device is offline. navigator.onLine alone isn't trusted: an iOS
// home-screen app can keep reporting false while connected (after a network
// change or sleep) until it's restarted. Through November that put the app in
// its offline mode for hours at a time while online: article taps failed ("not
// saved for offline"), writes waited in the outbox, the feed showed the offline
// pack's month-old news, and the pack's refresh saved that copy again.
//
// So offline means the browser says so AND nothing has reached the server in
// the last minute. While it says so, a quick probe of the auth health endpoint
// checks every 20 seconds, and every Supabase response counts (foreground.ts).
// When a probe finds the server, an 'online' event goes out, so what waits for
// one (the outbox, the offline pack, auth recovery, useOnline) moves on.

const REACHED_FRESH_MS = 60_000;
const PROBE_EVERY_MS = 20_000;
const PROBE_TIMEOUT_MS = 4000;

let lastReached = 0;
let lastFailed = 0;
const listeners = new Set<() => void>();

/** For useOnline: called when isOffline() may have changed. */
export function subscribeConnectivity(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

const browserOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

export function isOffline(): boolean {
  if (!browserOffline()) return false;
  return !(lastReached > lastFailed && Date.now() - lastReached < REACHED_FRESH_MS);
}

/** A response came back from the server (any status): the network works. */
export function reachedServer(): void {
  const was = isOffline();
  lastReached = Date.now();
  if (was && !isOffline()) { announceOnline(); listeners.forEach((fn) => fn()); }
}

/** A request failed without a response (network error or timeout). */
export function missedServer(): void {
  lastFailed = Date.now();
  listeners.forEach((fn) => fn());
}

function announceOnline() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('online'));
}

const probeUrl = () => {
  const base = import.meta.env.VITE_SUPABASE_URL?.replace(/['"]/g, '');
  return base ? `${base}/auth/v1/health` : null;
};

let probing = false;
async function probe(): Promise<void> {
  const url = probeUrl();
  if (probing || !url || !browserOffline()) return;
  probing = true;
  try {
    const anon = import.meta.env.VITE_SUPABASE_ANON_KEY?.replace(/['"]/g, '') ?? '';
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), PROBE_TIMEOUT_MS);
    try {
      await fetch(url, { headers: { apikey: anon }, cache: 'no-store', signal: ac.signal });
      reachedServer();
    } finally {
      clearTimeout(timer);
    }
  } catch {
    missedServer();
  } finally {
    probing = false;
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('offline', () => { void probe(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void probe();
  });
  window.setInterval(() => { if (browserOffline()) void probe(); }, PROBE_EVERY_MS);
  void probe();
}
