import { useEffect } from "react";

const FOCUSABLE = "input, textarea, select, button, [tabindex]";

/**
 * Scrolls a settings item's card or field into view on pages outside Settings (System
 * status, Archive), for links from search and old Settings URLs. A focusable target (such
 * as a search field) also takes focus. Cards can appear after their data loads, so it
 * watches for the target for up to 3 s.
 */
export function useScrollToSettingsItem(item: string | undefined, key?: unknown): void {
  useEffect(() => {
    if (!item) return;
    const selector = `[data-settings-search-target="${CSS.escape(item)}"]`;
    const reveal = () => {
      const target = document.querySelector<HTMLElement>(selector);
      if (!target) return false;
      target.scrollIntoView({ block: "start" });
      // A wrapping <label> focuses its field, so search fields can be targeted.
      const field = target instanceof HTMLLabelElement ? target.control : target;
      if (field instanceof HTMLElement && field.matches(FOCUSABLE)) {
        field.focus({ preventScroll: true });
      }
      return true;
    };
    if (reveal()) return;
    const observer = new MutationObserver(() => {
      if (reveal()) observer.disconnect();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const timeout = window.setTimeout(() => observer.disconnect(), 3000);
    return () => {
      observer.disconnect();
      window.clearTimeout(timeout);
    };
  }, [item, key]);
}
