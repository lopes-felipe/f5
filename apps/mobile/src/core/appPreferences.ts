import {
  documentDirectory,
  getInfoAsync,
  makeDirectoryAsync,
  readAsStringAsync,
  writeAsStringAsync,
} from "expo-file-system/legacy";
import { create } from "zustand";

/** Settings that belong to this phone rather than to a paired host. */
export interface AppPreferences {
  readonly appearance: "system" | "light" | "dark";
  /** Ask for Face ID (or the passcode) when F5 opens and after it was away this long. */
  readonly lockEnabled: boolean;
  readonly lockAfterMinutes: 0 | 1 | 5 | 15;
  readonly confirmApprovals: boolean;
  /** Show turns started from this phone as Live Activities. */
  readonly followTurns: boolean;
  /** Use the paired host's active F5 theme instead of Graphite. */
  readonly useHostTheme: boolean;
}

export const defaultAppPreferences: AppPreferences = {
  appearance: "system",
  lockEnabled: false,
  lockAfterMinutes: 5,
  confirmApprovals: false,
  followTurns: true,
  useHostTheme: false,
};

const LOCK_MINUTES = new Set([0, 1, 5, 15]);

/** Reads stored preferences, keeping each valid field and defaulting the rest. */
export function decodeAppPreferences(raw: unknown): AppPreferences {
  const value = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const flag = (key: keyof AppPreferences) =>
    typeof value[key] === "boolean"
      ? (value[key] as boolean)
      : (defaultAppPreferences[key] as boolean);
  return {
    appearance:
      value.appearance === "light" || value.appearance === "dark" ? value.appearance : "system",
    lockEnabled: flag("lockEnabled"),
    lockAfterMinutes: LOCK_MINUTES.has(value.lockAfterMinutes as number)
      ? (value.lockAfterMinutes as AppPreferences["lockAfterMinutes"])
      : defaultAppPreferences.lockAfterMinutes,
    confirmApprovals: flag("confirmApprovals"),
    followTurns: flag("followTurns"),
    useHostTheme: flag("useHostTheme"),
  };
}

const directory = () => (documentDirectory ?? "") + "f5-app/";
const file = () => directory() + "preferences.json";

export const useAppPreferences = create<AppPreferences & { loaded: boolean }>(() => ({
  ...defaultAppPreferences,
  loaded: false,
}));

let writes: Promise<unknown> = Promise.resolve();
let loading: Promise<void> | undefined;

export function loadAppPreferences() {
  loading ??= (async () => {
    try {
      if ((await getInfoAsync(file())).exists) {
        const stored = decodeAppPreferences(JSON.parse(await readAsStringAsync(file())));
        useAppPreferences.setState({ ...stored, loaded: true });
        return;
      }
    } catch {
      // Unreadable preferences fall back to the defaults.
    }
    useAppPreferences.setState({ loaded: true });
  })();
  return loading;
}

export function setAppPreferences(change: Partial<AppPreferences>) {
  useAppPreferences.setState(change);
  const { loaded: _loaded, ...next } = useAppPreferences.getState();
  const write = writes.then(async () => {
    if (!(await getInfoAsync(directory())).exists)
      await makeDirectoryAsync(directory(), { intermediates: true });
    await writeAsStringAsync(file(), JSON.stringify(next));
  });
  writes = write.catch(() => {});
  return write;
}
