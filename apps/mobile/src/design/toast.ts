import { create } from "zustand";
import type { Status } from "./tokens";

export interface Toast {
  readonly id: number;
  readonly message: string;
  readonly tone: Status | "neutral";
  /** Stays until replaced or dismissed, for work in progress. */
  readonly sticky: boolean;
}

export const useToast = create<{ toast: Toast | null }>(() => ({ toast: null }));
let nextId = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

/** Shows a short, non-blocking message above the content. Returns its id. */
export function showToast(
  message: string,
  options: { tone?: Toast["tone"]; sticky?: boolean; durationMs?: number } = {},
) {
  clearTimeout(timer);
  const toast: Toast = {
    id: ++nextId,
    message,
    tone: options.tone ?? "neutral",
    sticky: options.sticky ?? false,
  };
  useToast.setState({ toast });
  if (!toast.sticky) timer = setTimeout(() => dismissToast(toast.id), options.durationMs ?? 3500);
  return toast.id;
}

export function dismissToast(id?: number) {
  const current = useToast.getState().toast;
  if (!current || (id !== undefined && current.id !== id)) return;
  clearTimeout(timer);
  useToast.setState({ toast: null });
}
