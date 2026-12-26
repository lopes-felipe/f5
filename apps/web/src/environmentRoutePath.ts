let readVisiblePath: (() => string) | undefined;

export function setVisibleEnvironmentPathReader(reader: (() => string) | undefined): void {
  readVisiblePath = reader;
}

export function visibleEnvironmentPath(): string {
  return (
    readVisiblePath?.() ?? (typeof window === "undefined" ? "" : (window.location?.pathname ?? ""))
  );
}
