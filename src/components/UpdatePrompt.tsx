import { useEffect, useRef, useState } from 'react';
import { registerSW } from 'virtual:pwa-register';
import { writesOnlyInMemory } from '../services/outbox';
import { savesDone } from '../services/persistStorage';
import { reportFailure } from '../services/failures';

// "Update available" prompt for the PWA service worker (path-forward §0.5).
// Installed-PWA users have no reload button and repeatedly wedged on stale
// builds; the SW precaches the shell and this surfaces new versions as a tap-
// to-reload banner (styled after App's actionError toast) instead of silently
// swapping code mid-session. Also re-checks for a new worker hourly and when
// the app returns to the foreground — an installed PWA can stay "open" for
// days, and the default update check only runs on navigation.
const UPDATE_CHECK_MS = 60 * 60 * 1000;
// A new version waiting is also put in when the learner leaves the app: closing
// and reopening it (what anyone tries first) otherwise loads the saved old build
// again, and a fix deployed Dec 5 sat unused on an iPhone that had been restarted
// until its banner was tapped. Never mid-task, and only once the state is saved.
const SAVE_WAIT_MS = 3000;
let armed = false;

/** `busy`: in an article, a player or a card session. Reloading would lose the place. */
export function UpdatePrompt({ busy }: { busy: boolean }) {
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const [needRefresh, setNeedRefresh] = useState(false);
  const updateSW = useRef<((reload?: boolean) => Promise<void>) | null>(null);

  useEffect(() => {
    updateSW.current = registerSW({
      onNeedRefresh: () => {
        setNeedRefresh(true);
        if (armed) return;
        armed = true;
        // One row per page load: when the banner came up, and on which build.
        reportFailure('update_ready', {});
        const onHide = async () => {
          if (document.visibilityState !== 'hidden') return;
          // Mid-article: wait for the next time they leave, or a tap on the banner.
          if (busyRef.current) return;
          // Writes IndexedDB couldn't take live only in this page: keep it.
          if (writesOnlyInMemory()) return;
          document.removeEventListener('visibilitychange', onHide);
          await Promise.race([savesDone(), new Promise((r) => setTimeout(r, SAVE_WAIT_MS))]);
          void updateSW.current?.(true);
        };
        document.addEventListener('visibilitychange', onHide);
      },
      onRegisteredSW: (_url, registration) => {
        if (!registration) return;
        const check = () => registration.update().catch(() => { /* offline — retry next tick */ });
        const interval = setInterval(check, UPDATE_CHECK_MS);
        const onVisible = () => { if (document.visibilityState === 'visible') check(); };
        document.addEventListener('visibilitychange', onVisible);
        // App-lifetime listeners: the prompt mounts once at the App root.
        void interval;
      },
    });
  }, []);

  if (!needRefresh) return null;

  return (
    <div
      role="status"
      onClick={() => updateSW.current?.(true)}
      style={{
        position: 'fixed',
        bottom: 'calc(5.5rem + env(safe-area-inset-bottom))',
        left: '50%',
        transform: 'translateX(-50%)',
        zIndex: 1000,
        maxWidth: 'min(90vw, 420px)',
        padding: '0.75rem 1.1rem',
        borderRadius: '14px',
        backgroundColor: 'var(--bg-card)',
        border: '1px solid var(--border-light)',
        boxShadow: '0 6px 30px rgba(0,0,0,0.12)',
        color: 'var(--text-main)',
        fontSize: '0.85rem',
        lineHeight: 1.4,
        cursor: 'pointer',
        textAlign: 'center',
      }}
    >
      新しいバージョンがあります — tap to update
    </div>
  );
}
