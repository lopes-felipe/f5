import { open } from "node:fs/promises";
import { win32 } from "node:path";
import type { ChromeNativeHostRegistration } from "./chromeNativeHost";
import { effectiveChromeRegistrations, parseNativeHostManifest, sha256 } from "./chromeNativeHost";

/** Certification supplies exact browser roots and registry views in Chrome lookup order. */
export type ChromeNativeHostLocation = {
  readonly browser: string;
  readonly hostName: string;
} & (
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "registry"; readonly key: string; readonly view: "32" | "64" }
);

export type ChromeRegistryDefault =
  | { readonly state: "key-absent" | "default-absent" | "too-large" }
  | { readonly state: "error"; readonly operation: "open" | "query"; readonly code: number }
  | {
      readonly state: "invalid-value";
      readonly reason: string;
      readonly valueType: number;
      readonly rawBase64: string;
    }
  | {
      readonly state: "value";
      readonly valueType: number;
      readonly rawBase64: string;
      readonly path: string;
    };

export interface ChromeNativeHostInspectionIo {
  /** null means positively absent; all permission and unknown errors throw. */
  readonly readManifest: (path: string) => Promise<string | null>;
  /** Windows callers must supply the typed result from a trusted desktop helper. */
  readonly queryRegistry?: (key: string, view: "32" | "64") => Promise<ChromeRegistryDefault>;
}

const MAX_MANIFEST_BYTES = 1024 * 1024;
export const nativeHostInspectionIo: ChromeNativeHostInspectionIo = {
  readManifest: async (path) => {
    let file;
    try {
      file = await open(path, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try {
      const buffer = Buffer.alloc(MAX_MANIFEST_BYTES + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > MAX_MANIFEST_BYTES)
        throw new Error("Native-host manifest exceeds the size limit.");
      return buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await file.close();
    }
  },
};

const localAbsoluteWindowsPath = (path: string) =>
  /^[A-Za-z]:[\\/]/.test(path) && !path.slice(3).includes(":") && !path.includes("\0");

/** Read-only and fail closed. No provider is launched and no registration is written. */
export async function inspectChromeNativeHosts(
  locations: ReadonlyArray<ChromeNativeHostLocation>,
  io: ChromeNativeHostInspectionIo = nativeHostInspectionIo,
): Promise<ReadonlyArray<ChromeNativeHostRegistration>> {
  const entries = await Promise.all(
    locations.map(async (slot): Promise<ChromeNativeHostRegistration> => {
      const location = slot.kind === "file" ? slot.path : `${slot.view}:${slot.key}`;
      const base = { browser: slot.browser, hostName: slot.hostName, location };
      try {
        let manifestPath: string;
        let registry: Extract<ChromeRegistryDefault, { state: "value" }> | undefined;
        if (slot.kind === "file") {
          manifestPath = slot.path;
        } else {
          const value = await io.queryRegistry?.(slot.key, slot.view);
          if (!value || value.state === "error" || value.state === "too-large")
            return { ...base, state: "unreadable" };
          if (value.state === "key-absent" || value.state === "default-absent")
            return { ...base, state: "absent" };
          if (value.state !== "value" || !localAbsoluteWindowsPath(value.path))
            return { ...base, state: "malformed" };
          registry = value;
          manifestPath = win32.normalize(value.path);
        }

        const manifestBytes = await io.readManifest(manifestPath);
        if (manifestBytes !== null && Buffer.byteLength(manifestBytes) > MAX_MANIFEST_BYTES)
          return { ...base, state: "malformed" };
        const entry = parseNativeHostManifest(slot.browser, location, manifestBytes);
        if (entry.state === "ok" && JSON.parse(manifestBytes!).name !== slot.hostName)
          return { ...base, state: "malformed" };
        if (!registry) return { ...entry, ...base };
        // A selected registry default with a missing manifest stops fallback.
        if (entry.state !== "ok") return { ...base, state: "malformed" };

        const target = entry.targetPath!;
        if (
          target.includes("\0") ||
          (!localAbsoluteWindowsPath(target) && (win32.isAbsolute(target) || target.includes(":")))
        )
          return { ...base, state: "malformed" };
        const bytes = JSON.stringify({
          valueType: registry.valueType,
          rawBase64: registry.rawBase64,
          manifestPath,
          manifestBytes,
        });
        return {
          ...entry,
          ...base,
          targetPath: win32.resolve(win32.dirname(manifestPath), target),
          bytes,
          sha256: sha256(bytes),
        };
      } catch {
        return { ...base, state: "unreadable" };
      }
    }),
  );
  return effectiveChromeRegistrations(entries);
}
