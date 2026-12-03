/**
 * Tells the Cloudflare Worker this tab has l1nx open, so it can put the Nevia
 * backend to sleep soon after the last visible tab closes or is hidden.
 * Only the Cloudflare build enables it (VITE_PRESENCE=1); the Worker owns
 * /api/_presence, and the FastAPI backend doesn't know it.
 */

// Must stay below SESSION_TIMEOUT_MS in worker/index.js.
const HEARTBEAT_MS = 30_000;

export function startPresence(): void {
  if (import.meta.env.VITE_PRESENCE !== '1') return;
  const body = JSON.stringify({ session: crypto.randomUUID() });
  let timer: ReturnType<typeof setInterval> | undefined;

  const heartbeat = () => {
    void fetch('/api/_presence/heartbeat', { method: 'POST', body, keepalive: true }).catch(() => {});
  };
  const leave = () => {
    clearInterval(timer);
    timer = undefined;
    navigator.sendBeacon('/api/_presence/leave', body);
  };
  const onVisibility = () => {
    if (document.visibilityState === 'visible') {
      heartbeat();
      if (!timer) timer = setInterval(heartbeat, HEARTBEAT_MS);
    } else {
      leave();
    }
  };

  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', leave);
  onVisibility();
}
