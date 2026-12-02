import { useSyncExternalStore } from 'react';
import { isOffline, subscribeConnectivity } from '../services/connectivity';

// Whether the device has a connection (services/connectivity.ts), for the offline
// states in existing UI (docs/offline-mode-plan.md, phase 5): create buttons
// dim, ハルカ waits, the feed says why it's empty.

const subscribe = (fn: () => void) => {
  window.addEventListener('online', fn);
  window.addEventListener('offline', fn);
  const off = subscribeConnectivity(fn);
  return () => {
    window.removeEventListener('online', fn);
    window.removeEventListener('offline', fn);
    off();
  };
};

export const useOnline = () => useSyncExternalStore(subscribe, () => !isOffline(), () => true);
