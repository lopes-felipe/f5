/** Emit shutdown spans to the local desktop log, including phases cut short by a forced quit. */
export function startShutdownSpan(
  log: (message: string) => void,
  name: string,
  detail = "",
): (status?: "ok" | "error") => void {
  const start = performance.now();
  const context = detail ? " " + detail : "";
  log("shutdown span=" + name + " phase=start" + context);
  return (status = "ok") => {
    const elapsed = Math.round(performance.now() - start);
    log("shutdown span=" + name + " phase=end status=" + status + " ms=" + elapsed + context);
  };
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
