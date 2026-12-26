import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { Rectangle } from "electron";

export interface MainWindowPlacement {
  readonly bounds: Rectangle;
  readonly maximized: boolean;
}

export function readMainWindowPlacement(path: string): MainWindowPlacement | null {
  try {
    const { bounds, maximized } = JSON.parse(readFileSync(path, "utf8")) as MainWindowPlacement;
    if (
      typeof maximized !== "boolean" ||
      !bounds ||
      ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isSafeInteger) ||
      bounds.width < 400 ||
      bounds.height < 360
    ) {
      return null;
    }
    return { bounds, maximized };
  } catch {
    return null;
  }
}

export function fitsConnectedDisplay(bounds: Rectangle, displays: readonly Rectangle[]): boolean {
  return displays.some(
    (display) =>
      bounds.x >= display.x &&
      bounds.y >= display.y &&
      bounds.x + bounds.width <= display.x + display.width &&
      bounds.y + bounds.height <= display.y + display.height,
  );
}

export function showMainWindowWhenReady(
  window: Pick<Electron.BrowserWindow, "show" | "showInactive" | "maximize"> & {
    once(event: "ready-to-show" | "focus", listener: () => void): unknown;
  },
  activate: boolean,
  maximized: boolean,
  onReady: () => void,
): void {
  window.once("ready-to-show", () => {
    onReady();
    if (!activate) {
      // Maximizing can activate a window. Restore that state when the user focuses it.
      if (maximized) window.once("focus", () => window.maximize());
      window.showInactive();
      return;
    }
    if (maximized) window.maximize();
    window.show();
  });
}

type PlacementEvent =
  | "move"
  | "resize"
  | "maximize"
  | "unmaximize"
  | "restore"
  | "leave-full-screen"
  | "close"
  | "closed";

interface PlacementWindow {
  on(event: PlacementEvent, listener: () => void): unknown;
  getNormalBounds(): Rectangle;
  isMaximized(): boolean;
}

export function persistMainWindowPlacement(
  window: PlacementWindow,
  path: string,
  previous: MainWindowPlacement | null,
): void {
  let lastSaved = previous ? JSON.stringify(previous) : null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let changed = false;
  const save = () => {
    clearTimeout(timer);
    timer = undefined;
    if (!changed) return;
    const placement: MainWindowPlacement = {
      bounds: window.getNormalBounds(),
      maximized: window.isMaximized(),
    };
    const serialized = JSON.stringify(placement);
    if (serialized === lastSaved) return;
    const temp = path + "." + process.pid + ".tmp";
    try {
      writeFileSync(temp, serialized);
      renameSync(temp, path);
      lastSaved = serialized;
    } catch (error) {
      console.warn("[desktop] Could not save main window placement", error);
      try {
        rmSync(temp, { force: true });
      } catch {
        // A future save can retry.
      }
    }
  };
  const schedule = () => {
    changed = true;
    clearTimeout(timer);
    timer = setTimeout(save, 250);
  };
  window.on("move", schedule);
  window.on("resize", schedule);
  window.on("maximize", schedule);
  window.on("unmaximize", schedule);
  window.on("restore", schedule);
  window.on("leave-full-screen", schedule);
  window.on("close", save);
  window.on("closed", () => clearTimeout(timer));
}
