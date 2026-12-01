// @effect-diagnostics globalTimers:off
const unavailableCodes = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "UND_ERR_SOCKET"]);

/** A committed handoff can precede HTTP readiness and publication of the credential. */
export async function waitForCliBootstrap(
  url: string,
  stopped: () => boolean,
  diagnostics: () => string | Promise<string>,
  timeoutMs = 90_000,
  authToken?: () => Promise<string | undefined>,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (stopped()) throw new Error("CLI server exited: " + (await diagnostics()));
    let response: Response | undefined;
    const token = await authToken?.();
    try {
      response = await fetch(url + "/api/bootstrap", {
        signal: AbortSignal.timeout(1000),
        headers: token ? { Authorization: "Bearer " + token } : {},
      });
    } catch (error) {
      const failure = error as { name?: string; cause?: { code?: string } };
      if (failure.name !== "TimeoutError" && !unavailableCodes.has(failure.cause?.code ?? ""))
        throw error;
    }
    if (response?.ok) {
      const body: unknown = await response.json();
      if (!body || typeof body !== "object" || !("protocolVersion" in body))
        throw new Error("CLI bootstrap protocol is missing");
      return body as Record<string, unknown>;
    }
    if (response) {
      await response.body?.cancel();
      if (response.status !== 503 && !(response.status === 401 && authToken && !token))
        throw new Error("CLI bootstrap returned HTTP " + response.status);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("CLI server did not become ready: " + (await diagnostics()));
}
