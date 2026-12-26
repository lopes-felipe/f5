import "../../index.css";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cdp, page } from "vitest/browser";
import { render } from "vitest-browser-react";

import { parsePersistedAppSettings } from "../../appSettings";
import { applyThemePalette, CLASSIC_BLACK_THEME_ID, resolveThemePalette } from "../../themePalette";
import { JumpToLatestButton } from "./JumpToLatestButton";
import type { TimelineTailSnapshot } from "./MessagesTimeline.logic";
import {
  TimelineHarness,
  makeAssistantEntry,
  makeUserEntry,
  type TimelineHarnessApi,
} from "../../test/timeline";

const APP_SETTINGS_STORAGE_KEY = "t3code:app-settings:v1";

function persistAppSettings(settings: Record<string, unknown> = {}) {
  localStorage.setItem(
    APP_SETTINGS_STORAGE_KEY,
    JSON.stringify({ ...parsePersistedAppSettings(null), ...settings }),
  );
}

async function renderHarness(
  props: Omit<Parameters<typeof TimelineHarness>[0], "onIsAtEndChangeSpy" | "setApi">,
) {
  let api: TimelineHarnessApi | null = null;
  const host = document.body.appendChild(document.createElement("div"));
  const screen = await render(
    <TimelineHarness
      {...props}
      onIsAtEndChangeSpy={() => {}}
      setApi={(next) => {
        api = next;
      }}
    />,
    { container: host },
  );
  return { host, screen, api: () => api! };
}

const longCode = (lines: number) =>
  `\`\`\`ts\n${Array.from({ length: lines }, (_, index) => `const line${index} = ${index};`).join("\n")}\n\`\`\``;

beforeEach(() => {
  localStorage.clear();
  persistAppSettings();
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("user message markup", () => {
  it("renders inline code when rich text is on and keeps the raw text when it is off", async () => {
    persistAppSettings({ composerRichTextEnabled: true });
    const text = "Run `bun run test` with **care**, not __init__";
    const { host, screen } = await renderHarness({
      initialEntries: [makeUserEntry("markup-user", text, 0)],
    });
    try {
      await vi.waitFor(() =>
        expect(host.querySelector("code.user-message-inline-code")?.textContent).toBe(
          "bun run test",
        ),
      );
      expect(host.querySelector('[data-message-id="markup-user"] strong')?.textContent).toBe(
        "care",
      );
      expect(host.textContent).toContain("__init__");
    } finally {
      await screen.unmount();
    }

    persistAppSettings({ composerRichTextEnabled: false });
    const plain = await renderHarness({ initialEntries: [makeUserEntry("plain-user", text, 0)] });
    try {
      await vi.waitFor(() =>
        expect(plain.host.querySelector('[data-message-id="plain-user"] pre')?.textContent).toBe(
          text,
        ),
      );
      expect(plain.host.querySelector("code.user-message-inline-code")).toBeNull();
    } finally {
      await plain.screen.unmount();
    }
  });

  it.each([true, false])(
    "renders thread references as chips with rich text %s",
    async (composerRichTextEnabled) => {
      persistAppSettings({ composerRichTextEnabled });
      const text =
        "See [Gone `source`](f5://thread/missing-source) and **[Bold](f5://thread/other)**";
      const { host, screen } = await renderHarness({
        initialEntries: [makeUserEntry("reference-user", text, 0)],
      });
      try {
        await vi.waitFor(() => {
          const chips = host.querySelectorAll("[data-thread-reference]");
          expect(Array.from(chips, (chip) => chip.textContent)).toEqual(["Gone `source`", "Bold"]);
        });
        // A thread that is not in the app keeps its saved label and does not link.
        expect(
          host.querySelector('[data-thread-reference="missing-source"]')?.closest("a"),
        ).toBeNull();
      } finally {
        await screen.unmount();
      }
    },
  );

  it("shows a collapsed bubble as a prefix of the expanded one", async () => {
    persistAppSettings({ composerRichTextEnabled: true });
    const text = `Intro\n\`\`\`ts\n${Array.from({ length: 12 }, (_, index) => `code ${index}`).join("\n")}\n\`\`\`\nOutro`;
    const { host, screen } = await renderHarness({
      initialEntries: [makeUserEntry("prefix-user", text, 0)],
    });
    try {
      const bubbleText = () =>
        host.querySelector('[data-message-id="prefix-user"] [data-user-message-markup]')
          ?.textContent ?? "";
      await vi.waitFor(() => expect(bubbleText()).toContain("code 5"));
      const collapsed = bubbleText();
      expect(collapsed).not.toContain("code 11");
      expect(host.querySelector(".user-message-codeblock")).not.toBeNull();
      await page.getByRole("button", { name: "Show more" }).click();
      await vi.waitFor(() => expect(bubbleText()).toContain("Outro"));
      expect(bubbleText().startsWith(collapsed)).toBe(true);
    } finally {
      await screen.unmount();
    }
  });

  it("expands a collapsed message while it holds the active find match", async () => {
    const tail = "FIND_TAIL";
    const { host, screen, api } = await renderHarness({
      initialEntries: [makeUserEntry("find-user", `${"a".repeat(620)} ${tail}`, 0)],
    });
    try {
      await vi.waitFor(() => expect(host.textContent).toContain("Show more"));
      expect(host.textContent).not.toContain(tail);
      api().setFind({ entryId: "find-user", query: tail, occurrence: 0 });
      await vi.waitFor(() => expect(host.textContent).toContain(tail));
      expect(host.textContent).not.toContain("Show less");
      expect(host.textContent).not.toContain("Show more");
      api().setFind(null);
      await vi.waitFor(() => expect(host.textContent).not.toContain(tail));
      expect(host.textContent).toContain("Show more");
    } finally {
      await screen.unmount();
    }
  });
});

describe("assistant message actions", () => {
  it("copies the raw text and quotes into the composer", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
    const onQuote = vi.fn();
    const raw = "## Result\n\nDone with `code`.";
    const { screen } = await renderHarness({
      initialEntries: [
        makeUserEntry("q-user", "Question", 0),
        makeAssistantEntry("q-assistant", raw, 1),
      ],
      onQuoteAssistantMessage: onQuote,
    });
    try {
      const assistant = page.getByRole("button", { name: "Copy message" }).last();
      await assistant.click();
      await vi.waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(raw));
      await page.getByRole("button", { name: "Reply to response" }).click();
      expect(onQuote).toHaveBeenCalledWith("q-assistant", raw, true);
      onQuote.mockClear();
      await page.getByRole("button", { name: "Message actions" }).click();
      await page.getByRole("menuitem", { name: "Quote in reply" }).click();
      expect(onQuote).toHaveBeenCalledWith("q-assistant", raw);
    } finally {
      await screen.unmount();
    }
  });

  it("keeps the latest turn's blocks open and folds them once the user starts a new turn", async () => {
    const first = makeAssistantEntry("fold-first", longCode(40), 1);
    const { host, screen, api } = await renderHarness({
      initialEntries: [makeUserEntry("fold-user", "Question", 0), first],
      initialHeight: 900,
    });
    const folded = (rowId: string) =>
      host.querySelector(`[data-timeline-row-id="${rowId}"] [data-folded="true"]`) !== null;
    try {
      await vi.waitFor(() =>
        expect(
          host.querySelector('[data-timeline-row-id="fold-first"] .chat-markdown-codeblock'),
        ).not.toBeNull(),
      );
      expect(folded("fold-first")).toBe(false);
      const codeBlock = host.querySelector(
        '[data-timeline-row-id="fold-first"] .chat-markdown-codeblock',
      );
      // A newer assistant row in the same turn (text, tool call, text) does
      // not fold a block the reader may still be reading.
      const midTurn = makeAssistantEntry("fold-mid-turn", "More text", 1.5);
      api().setEntries([makeUserEntry("fold-user", "Question", 0), first, midTurn]);
      await vi.waitFor(() =>
        expect(host.querySelector('[data-timeline-row-id="fold-mid-turn"]')).not.toBeNull(),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(folded("fold-first")).toBe(false);
      api().setEntries([
        makeUserEntry("fold-user", "Question", 0),
        first,
        midTurn,
        makeUserEntry("fold-user-2", "Again", 2),
        makeAssistantEntry("fold-second", longCode(40), 3),
      ]);
      await vi.waitFor(() => expect(folded("fold-first")).toBe(true));
      expect(folded("fold-second")).toBe(false);
      // Folding flips a context value; the highlighted block is not remounted.
      expect(
        host.querySelector('[data-timeline-row-id="fold-first"] .chat-markdown-codeblock'),
      ).toBe(codeBlock);
    } finally {
      await screen.unmount();
    }
  });

  it("re-renders only the new row on an in-turn append, and the old turn's replies on a new turn", async () => {
    const user = makeUserEntry("rc-user", "Question", 0);
    const older = makeAssistantEntry("rc-older", "Older answer", 1);
    const latest = makeAssistantEntry("rc-latest", "Latest answer", 2);
    const { host, screen, api } = await renderHarness({
      initialEntries: [user, older, latest],
      initialHeight: 900,
    });
    const renderCount = (rowId: string) =>
      host.querySelector<HTMLElement>(`[data-timeline-row-id="${rowId}"][data-render-count]`)
        ?.dataset.renderCount;
    try {
      await vi.waitFor(() => expect(renderCount("rc-latest")).toBeDefined());
      const before = {
        user: renderCount("rc-user"),
        older: renderCount("rc-older"),
        latest: renderCount("rc-latest"),
      };
      const appended = makeAssistantEntry("rc-new", "New answer", 3);
      api().setEntries([user, older, latest, appended]);
      await vi.waitFor(() => expect(renderCount("rc-new")).toBeDefined());
      expect(renderCount("rc-user")).toBe(before.user);
      expect(renderCount("rc-older")).toBe(before.older);
      expect(renderCount("rc-latest")).toBe(before.latest);

      // A new user turn moves the earlier replies out of the latest turn (their
      // blocks may now fold); the user row itself is untouched.
      api().setEntries([
        user,
        older,
        latest,
        appended,
        makeUserEntry("rc-user-2", "Next question", 4),
      ]);
      await vi.waitFor(() => expect(renderCount("rc-user-2")).toBeDefined());
      expect(renderCount("rc-user")).toBe(before.user);
      expect(Number(renderCount("rc-latest"))).toBeGreaterThan(Number(before.latest));
    } finally {
      await screen.unmount();
    }
  });
});

describe("row entrance", () => {
  const entering = (host: HTMLElement, rowId: string) =>
    host
      .querySelector(`[data-timeline-row-id="${rowId}"]`)
      ?.classList.contains("motion-safe:animate-row-enter") ?? false;

  it("animates a row appended during a turn, never mounted or prepended rows", async () => {
    const user = makeUserEntry("rise-user", "Question", 2);
    const { host, screen, api } = await renderHarness({
      initialEntries: [user],
      initialIsWorking: true,
      initialHeight: 900,
    });
    try {
      await vi.waitFor(() =>
        expect(host.querySelector('[data-timeline-row-id="rise-user"]')).not.toBeNull(),
      );
      expect(entering(host, "rise-user")).toBe(false);

      const answer = makeAssistantEntry("rise-answer", "Answer", 3);
      api().setEntries([user, answer]);
      await vi.waitFor(() => expect(entering(host, "rise-answer")).toBe(true));
      expect(entering(host, "rise-user")).toBe(false);

      api().setEntries([makeUserEntry("rise-older", "Older", 0), user, answer]);
      await vi.waitFor(() =>
        expect(host.querySelector('[data-timeline-row-id="rise-older"]')).not.toBeNull(),
      );
      expect(entering(host, "rise-older")).toBe(false);
      // The animation class is dropped once the arrival window passes.
      await vi.waitFor(() => expect(entering(host, "rise-answer")).toBe(false), {
        timeout: 2_000,
      });
    } finally {
      await screen.unmount();
    }
  });
});

describe("JumpToLatestButton", () => {
  const tail = (overrides: Partial<TimelineTailSnapshot> = {}): TimelineTailSnapshot => ({
    rowId: "tail",
    textEpoch: null,
    textRevision: null,
    text: "Streaming",
    ...overrides,
  });
  const dot = () => document.querySelector('[data-slot="jump-to-latest-new-content"]');
  const surfaceStyle = () =>
    getComputedStyle(document.querySelector('[data-slot="jump-to-latest-surface"]')!);

  function backgroundAlpha(style: CSSStyleDeclaration): number {
    const context = document.createElement("canvas").getContext("2d")!;
    context.fillStyle = style.backgroundColor;
    context.fillRect(0, 0, 1, 1);
    return context.getImageData(0, 0, 1, 1).data[3]!;
  }

  it("keeps the translucent pill label readable over bright content in the classic dark theme", async () => {
    const host = document.body.appendChild(document.createElement("div"));
    applyThemePalette(host, resolveThemePalette(CLASSIC_BLACK_THEME_ID, []), "dark");
    host.className = "relative h-16 bg-white";
    host.style.setProperty("--composer-dock-height", "0px");
    const screen = await render(
      <JumpToLatestButton tail={tail()} shortcutLabel={null} onJump={() => {}} />,
      { container: host },
    );
    try {
      const button = screen.getByRole("button", { name: "Jump to latest" }).element();
      expect(getComputedStyle(button).color).toBe("rgb(245, 245, 245)");
      const surface = surfaceStyle();
      expect(surface.backdropFilter).toContain("blur(");
      const alpha = backgroundAlpha(surface);
      expect(alpha).toBeGreaterThan(0);
      expect(alpha).toBeLessThan(255);
    } finally {
      await screen.unmount();
    }
  });

  it("uses a solid surface in forced-colors mode", async () => {
    const session = cdp();
    await session.send("Emulation.setEmulatedMedia", {
      features: [{ name: "forced-colors", value: "active" }],
    });
    try {
      const screen = await render(
        <JumpToLatestButton tail={tail()} shortcutLabel={null} onJump={() => {}} />,
      );
      try {
        expect(window.matchMedia("(forced-colors: active)").matches).toBe(true);
        const surface = surfaceStyle();
        expect(surface.backdropFilter).toBe("none");
        expect(backgroundAlpha(surface)).toBe(255);
      } finally {
        await screen.unmount();
      }
    } finally {
      await session.send("Emulation.setEmulatedMedia", { features: [] });
    }
  });

  it("places the new-content indicator to the right of the jump button", async () => {
    const props = {
      shortcutLabel: null,
      onJump: () => {},
      following: false,
      isAtEnd: false,
    };
    const screen = await render(<JumpToLatestButton {...props} tail={tail()} />);
    try {
      await screen.rerender(
        <JumpToLatestButton {...props} tail={tail({ rowId: "new-message" })} />,
      );
      await vi.waitFor(() => expect(dot()).not.toBeNull());
      expect(document.querySelector('[role="switch"]')).toBeNull();
      const button = document.querySelector("button");
      expect(button).not.toBeNull();
      const indicator = dot()!.getBoundingClientRect();
      expect(indicator.left + indicator.width / 2).toBeGreaterThanOrEqual(
        button!.getBoundingClientRect().right,
      );
    } finally {
      await screen.unmount();
    }
  });

  it("latches the dot on same-message streaming but not on unrelated rerenders", async () => {
    const screen = await render(
      <JumpToLatestButton tail={tail()} shortcutLabel={null} onJump={() => {}} />,
    );
    try {
      // A clock tick re-renders with the same tail.
      await screen.rerender(
        <JumpToLatestButton tail={tail()} shortcutLabel={null} onJump={() => {}} />,
      );
      expect(dot()).toBeNull();
      await screen.rerender(
        <JumpToLatestButton
          tail={tail({ text: "Streaming more" })}
          shortcutLabel={null}
          onJump={() => {}}
        />,
      );
      await vi.waitFor(() => expect(dot()).not.toBeNull());
      expect(document.body.textContent).toContain("response updated");
      expect(document.body.textContent).toContain("Jump to latest");
      await screen.rerender(
        <JumpToLatestButton
          tail={tail({ rowId: "next" })}
          shortcutLabel={null}
          onJump={() => {}}
        />,
      );
      await vi.waitFor(() => expect(document.body.textContent).toContain("new messages"));
    } finally {
      await screen.unmount();
    }
  });

  it("marks a row that arrived between leaving the end and the pill mounting", async () => {
    const screen = await render(
      <JumpToLatestButton
        tail={tail({ rowId: "arrived-during-debounce" })}
        leftEndTail={tail()}
        shortcutLabel={null}
        onJump={() => {}}
      />,
    );
    try {
      await vi.waitFor(() => expect(dot()).not.toBeNull());
      expect(document.body.textContent).toContain("new messages");
    } finally {
      await screen.unmount();
    }
  });
});
