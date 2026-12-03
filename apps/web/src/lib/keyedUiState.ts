import { useCallback, useSyncExternalStore } from "react";

/**
 * Component state that survives a remount, keyed by the caller. For UI that
 * moves between parents (a card that moves into the wide-window gutter), where
 * React would otherwise drop an in-flight flag or an error on screen.
 *
 * A key holding its initial value is not stored, so idle keys never accumulate.
 */
const values = new Map<string, unknown>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function readKeyedUiState<T>(key: string, initial: T): T {
  return values.has(key) ? (values.get(key) as T) : initial;
}

export function subscribeKeyedUiState(listener: () => void): () => void {
  return subscribe(listener);
}

export function writeKeyedUiState(key: string, value: unknown, initial: unknown): void {
  const stored = values.has(key);
  if (Object.is(value, initial)) {
    if (!stored) return;
    values.delete(key);
  } else {
    if (stored && Object.is(values.get(key), value)) return;
    values.set(key, value);
  }
  for (const listener of listeners) listener();
}

/** `initial` must be a primitive or otherwise stable across renders. */
export function useKeyedUiState<T>(key: string, initial: T): [T, (value: T) => void] {
  const value = useSyncExternalStore(subscribe, () => readKeyedUiState(key, initial));
  const setValue = useCallback((next: T) => writeKeyedUiState(key, next, initial), [key, initial]);
  return [value, setValue];
}

export function resetKeyedUiStateForTests(): void {
  values.clear();
  for (const listener of listeners) listener();
}
