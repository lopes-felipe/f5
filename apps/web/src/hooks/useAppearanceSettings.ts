import { useLayoutEffect, useMemo, useRef } from "react";

import { type AppSettings, useAppSettingsSelector } from "../appSettings";
import {
  applyAppearanceSettings,
  normalizeAppearanceSettings,
  type AppearanceSettings,
  type ChatContentWidth,
} from "../appearanceSettings";

function selectAppearanceSettings(settings: AppSettings) {
  return {
    chatContentWidth: settings.chatContentWidth,
    chatFontFamily: settings.chatFontFamily,
    chatFontSize: settings.chatFontSize,
    monoFontFamily: settings.monoFontFamily,
    terminalFontSize: settings.terminalFontSize,
    uiFontFamily: settings.uiFontFamily,
    uiFontSize: settings.uiFontSize,
  };
}

export function useAppearanceSettings(): AppearanceSettings {
  // The selection keeps its identity until an appearance field changes.
  const settings = useAppSettingsSelector(selectAppearanceSettings);
  return useMemo(() => normalizeAppearanceSettings(settings), [settings]);
}

export const CHAT_WIDTH_ANIMATING_ATTRIBUTE = "data-chat-width-animating";
/** Matches the 220ms column transition in index.css, plus a frame of slack. */
const CHAT_WIDTH_ANIMATION_MS = 260;

export function useAppearanceSettingsSync(): AppearanceSettings {
  const settings = useAppearanceSettings();
  const previousChatContentWidth = useRef<ChatContentWidth | null>(null);
  useLayoutEffect(() => {
    const root = document.documentElement;
    const previous = previousChatContentWidth.current;
    previousChatContentWidth.current = settings.chatContentWidth;
    // Ease the column only for a deliberate width change. Window and panel
    // resizes must track the pointer directly, so the attribute is a pulse.
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (previous !== null && previous !== settings.chatContentWidth) {
      root.setAttribute(CHAT_WIDTH_ANIMATING_ATTRIBUTE, "");
      timer = setTimeout(
        () => root.removeAttribute(CHAT_WIDTH_ANIMATING_ATTRIBUTE),
        CHAT_WIDTH_ANIMATION_MS,
      );
    }
    applyAppearanceSettings(root, settings);
    return () => {
      if (timer === undefined) return;
      clearTimeout(timer);
      root.removeAttribute(CHAT_WIDTH_ANIMATING_ATTRIBUTE);
    };
  }, [settings]);
  return settings;
}
