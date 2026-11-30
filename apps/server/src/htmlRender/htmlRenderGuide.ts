import { HTML_RENDER_COLUMN_WIDTH, HTML_RENDER_MAX_FIT_HEIGHT } from "@t3tools/shared/htmlRender";
import { THEME_TOKEN_NAMES } from "@t3tools/shared/themeTokens";

export const HTML_RENDER_THEME_GUIDE =
  "Use theme CSS variables: " +
  THEME_TOKEN_NAMES.map((name) => "--" + name).join(", ") +
  "; --chart-1 to --chart-6, --radius, --font-sans, --font-mono. Colors are hex: use var(--primary) directly, never hsl(var(--primary)). Pair each surface with its matching foreground (e.g. --primary/--primary-foreground). Use --chart-1 through --chart-6 in order for chart series.";

export const HTML_RENDER_LAYOUT_GUIDE =
  "Fluid reply width (default " +
  HTML_RENDER_COLUMN_WIDTH +
  "px, about 360px on phones). Leave html, body and the outermost element without a background, card or side padding; F5 adds an 8px gutter. Colored boxes: 16px of padding and var(--radius) corners. Charts: fixed pixel heights. Content sets height; no vh, vb or vmax units or height:100% on html/body. Remote content needs reader permission.";

export const HTML_RENDER_IMAGE_GUIDE =
  "Pass inline html OR an absolute .html path (full-access only; snapshotted). Local images must be absolute project/worktree/attachment paths; F5 inlines them. JavaScript is sandboxed.";

export const HTML_RENDER_CHART_GUIDANCE =
  "Show data trends and comparisons with html_render unless text only or an exportable image was requested.";

export const HTML_RENDER_INTERACTIVE_GUIDE =
  "If the reader enabled interactive pages, window.f5 exists: await f5.sendMessage(text) from a click sends text as the user's next message after they confirm (resolves false if declined); await f5.setState(object) tells you the page's current state on the next turn (null clears, 64 KiB max). Call setState only in response to the reader's input, never on load: a reloaded page starts from its initial values and would overwrite the reader's choice. Check for window.f5 first; pages must work without it.";

export const HTML_RENDER_DESCRIPTION = [
  "Show finished HTML inline above your reply (height cap " +
    HTML_RENDER_MAX_FIT_HEIGHT +
    "px). Preview first; publish if Unavailable, fix and retry if rejected. Do not restate the page.",
  HTML_RENDER_CHART_GUIDANCE,
  HTML_RENDER_IMAGE_GUIDE,
  HTML_RENDER_LAYOUT_GUIDE,
  HTML_RENDER_THEME_GUIDE,
  HTML_RENDER_INTERACTIVE_GUIDE,
].join("\n\n");

export const HTML_PREVIEW_DESCRIPTION =
  "Check HTML before html_render. Connected desktop returns themed PNG, contentHeight, console output, missingImages and note. Unavailable without desktop; html_render still works.";
