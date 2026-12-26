/** Normalize optional backoff metadata from native provider notifications. */
export function providerRetryDelayMs(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(Number.MAX_SAFE_INTEGER - 15 * 60_000, Math.max(0, Math.trunc(value)))
    : 0;
}
