/**
 * Runs `callback` when the browser is idle (at most 5 s later), or after 1 s where
 * `requestIdleCallback` is unavailable. Returns a function that cancels it.
 */
export function requestIdle(callback: () => void): () => void {
  if (typeof window.requestIdleCallback === "function") {
    const handle = window.requestIdleCallback(callback, { timeout: 5_000 });
    return () => window.cancelIdleCallback(handle);
  }
  const handle = window.setTimeout(callback, 1_000);
  return () => window.clearTimeout(handle);
}
