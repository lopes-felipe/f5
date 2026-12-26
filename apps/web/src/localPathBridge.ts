import { environmentAllows, environmentAllowsLocalPath } from "./environmentCapabilities";

export function localPathBridge<T>(
  input: { readonly environmentId: string; readonly path: string },
  operation: (path: string) => T,
): T {
  if (
    !environmentAllows(input.environmentId, "localPath") ||
    !environmentAllowsLocalPath(input.path)
  )
    throw new Error("This action requires a path on this computer.");
  return operation(input.path);
}

export function normalizeLocalPath(environmentId = "local") {
  return (path: string) => {
    if (
      typeof window === "undefined" ||
      !environmentAllows(environmentId, "localPath") ||
      !environmentAllowsLocalPath(path)
    )
      return path;
    return localPathBridge(
      { environmentId, path },
      (value) => window.desktopBridge?.resolveRealPath?.(value) ?? value,
    );
  };
}
