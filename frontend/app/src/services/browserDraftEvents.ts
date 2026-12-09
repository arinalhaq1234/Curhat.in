// Perubahan draft tab ini; tidak membawa isi cerita atau rekaman.
const EVENT = 'curhat-draft-changed';

export function notifyDraftChange(owner: string) {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(EVENT, { detail: { owner } }));
  }
}

export function watchDraftChanges(owner: string, refresh: () => void) {
  if (typeof window === 'undefined') return () => {};
  const changed = (event: Event) => {
    if ((event as CustomEvent).detail?.owner === owner) refresh();
  };
  const storage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(`curhat-drafts:${encodeURIComponent(owner)}:`)) refresh();
  };
  const visible = () => { if (document.visibilityState === 'visible') refresh(); };
  window.addEventListener(EVENT, changed);
  window.addEventListener('storage', storage);
  window.addEventListener('focus', refresh);
  window.addEventListener('pageshow', refresh);
  document.addEventListener('visibilitychange', visible);
  return () => {
    window.removeEventListener(EVENT, changed);
    window.removeEventListener('storage', storage);
    window.removeEventListener('focus', refresh);
    window.removeEventListener('pageshow', refresh);
    document.removeEventListener('visibilitychange', visible);
  };
}
