type ShutdownStatus = "ok" | "error" | "timeout";

/** Emit shutdown spans to the local desktop log, including phases cut short by a forced quit. */
export function startShutdownSpan(
  log: (message: string) => void,
  name: string,
  detail = "",
): (status?: ShutdownStatus) => void {
  const start = performance.now();
  const context = detail ? " " + detail : "";
  log("shutdown span=" + name + " phase=start" + context);
  return (status = "ok") => {
    const elapsed = Math.round(performance.now() - start);
    log("shutdown span=" + name + " phase=end status=" + status + " ms=" + elapsed + context);
  };
}

export async function waitForShutdownCleanup(
  tasks: readonly (Promise<unknown> | undefined)[],
  timeoutMs: number,
): Promise<ShutdownStatus> {
  let cancelDeadline: (() => void) | undefined;
  try {
    const results = await Promise.race([
      Promise.allSettled(tasks),
      new Promise<undefined>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        cancelDeadline = () => clearTimeout(timer);
      }),
    ]);
    if (!results) return "timeout";
    return results.some((result) => result.status === "rejected") ? "error" : "ok";
  } finally {
    cancelDeadline?.();
  }
}

export async function withShutdownSpan<T>(
  log: (message: string) => void,
  name: string,
  run: () => Promise<T>,
  detail?: string,
): Promise<T> {
  const end = startShutdownSpan(log, name, detail);
  try {
    const result = await run();
    end();
    return result;
  } catch (error) {
    end("error");
    throw error;
  }
}
