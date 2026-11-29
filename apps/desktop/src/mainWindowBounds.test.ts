import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fitsConnectedDisplay,
  persistMainWindowPlacement,
  readMainWindowPlacement,
  showMainWindowWhenReady,
} from "./mainWindowBounds";

const bounds = { x: -1200, y: 50, width: 960, height: 720 };
const secondary = { x: -1280, y: 0, width: 1280, height: 900 };
const primary = { x: 0, y: 0, width: 1440, height: 900 };

describe("main window placement", () => {
  it.each([true, false])("reveals only after first paint (activate: %s)", (activate) => {
    const events = new EventEmitter();
    const show = vi.fn();
    const showInactive = vi.fn();
    const maximize = vi.fn();
    showMainWindowWhenReady(
      { once: events.once.bind(events), show, showInactive, maximize },
      activate,
      true,
      () => {},
    );
    expect(show).not.toHaveBeenCalled();
    expect(showInactive).not.toHaveBeenCalled();
    expect(maximize).not.toHaveBeenCalled();
    events.emit("ready-to-show");
    if (activate) {
      expect(maximize).toHaveBeenCalledBefore(show);
      expect(showInactive).not.toHaveBeenCalled();
    } else {
      expect(showInactive).toHaveBeenCalledOnce();
      expect(show).not.toHaveBeenCalled();
      expect(maximize).not.toHaveBeenCalled();
      events.emit("focus");
      expect(maximize).toHaveBeenCalledOnce();
    }
  });
  afterEach(() => vi.useRealTimers());

  it("fits a display to the left of the primary display and rejects a disconnected display", () => {
    expect(fitsConnectedDisplay(bounds, [primary, secondary])).toBe(true);
    expect(fitsConnectedDisplay(bounds, [primary])).toBe(false);
    expect(fitsConnectedDisplay({ ...bounds, width: 1240 }, [primary, secondary])).toBe(false);
  });

  it("debounces movement and flushes normal bounds when closing maximized", () => {
    vi.useFakeTimers();
    const directory = mkdtempSync(join(tmpdir(), "f5-placement-"));
    try {
      const path = join(directory, "placement.json");
      const events = new EventEmitter();
      const getNormalBounds = vi.fn(() => bounds);
      const isMaximized = vi.fn(() => false);
      persistMainWindowPlacement(
        { on: events.on.bind(events), getNormalBounds, isMaximized },
        path,
        null,
      );
      events.emit("move");
      vi.advanceTimersByTime(200);
      events.emit("resize");
      vi.advanceTimersByTime(100);
      expect(readMainWindowPlacement(path)).toBeNull();
      vi.advanceTimersByTime(150);
      expect(readMainWindowPlacement(path)).toEqual({ bounds, maximized: false });

      isMaximized.mockReturnValue(true);
      events.emit("maximize");
      events.emit("close");
      events.emit("closed");
      expect(readMainWindowPlacement(path)).toEqual({ bounds, maximized: true });
      expect(vi.getTimerCount()).toBe(0);

      writeFileSync(path, JSON.stringify({ bounds: { ...bounds, width: 1 }, maximized: true }));
      expect(readMainWindowPlacement(path)).toBeNull();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
