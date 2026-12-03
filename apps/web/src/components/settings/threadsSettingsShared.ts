import { THREAD_TITLE_INSTRUCTIONS_MAX_CHARS } from "@t3tools/contracts";

import { RUNTIME_MODE_PRESENTATION } from "../chat/runtimeModePresentation";

/**
 * Labels and copy shared by the global Threads page and the project-scope override
 * page. Kept out of `categories/ThreadsSettings` so the project page doesn't load it.
 */
export const RUNTIME_MODE_LABELS = {
  "full-access": RUNTIME_MODE_PRESENTATION["full-access"].label,
  "approval-required": RUNTIME_MODE_PRESENTATION["approval-required"].label,
  "auto-accept-edits": RUNTIME_MODE_PRESENTATION["auto-accept-edits"].label,
  auto: RUNTIME_MODE_PRESENTATION.auto.label,
} as const;

export const THREAD_TITLE_INSTRUCTIONS_PLACEHOLDER =
  "Keep titles to a few words. Lead with the main subject.";

export const THREAD_TITLE_INSTRUCTIONS_HINT = `Up to ${THREAD_TITLE_INSTRUCTIONS_MAX_CHARS.toLocaleString("en-US")} characters.`;
