import { WS_METHOD_SINCE_PROTOCOL } from "@t3tools/contracts";

/** A remote environment's runtime predates a method this client wants to call. */
export class RemoteRuntimeTooOldError extends Error {
  readonly _tag = "RemoteRuntimeTooOld";
  constructor(
    readonly environmentName: string,
    readonly method: string,
    readonly requiredProtocol: number,
  ) {
    super(`Update the runtime on ${environmentName} to use this feature.`);
    this.name = "RemoteRuntimeTooOldError";
  }
}

export const isRemoteRuntimeTooOld = (error: unknown): error is RemoteRuntimeTooOldError =>
  error instanceof RemoteRuntimeTooOldError;

/** Throws before a call reaches a remote server whose protocol predates the method. */
export function assertRemoteSupports(
  method: string,
  serverProtocol: number,
  environmentName: string,
  since: Readonly<Record<string, number>> = WS_METHOD_SINCE_PROTOCOL,
): void {
  const required = since[method];
  if (required !== undefined && serverProtocol < required)
    throw new RemoteRuntimeTooOldError(environmentName, method, required);
}
