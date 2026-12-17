import { assert, describe, it, vi } from "vitest";

import {
  type KeybindingCommand,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import {
  formatShortcutLabel,
  isChatNewShortcut,
  isChatNewLocalShortcut,
  isDiffToggleShortcut,
  isOpenFavoriteEditorShortcut,
  isThreadSwitchRecentNextShortcut,
  isThreadSwitchRecentPreviousShortcut,
  isTerminalClearShortcut,
  isTerminalCloseShortcut,
  isTerminalNewShortcut,
  isTerminalSplitShortcut,
  isTerminalToggleShortcut,
  modelFavoriteJumpIndexFromCommand,
  modelPickerJumpCommandForIndex,
  modelPickerJumpIndexFromCommand,
  resolveShortcutBinding,
  resolveShortcutCommand,
  shortcutLabelForCommand,
  terminalDeleteShortcutData,
  terminalNavigationShortcutData,
  terminalScrollbackShortcut,
  type ShortcutEventLike,
} from "./keybindings";

function event(overrides: Partial<ShortcutEventLike> = {}): ShortcutEventLike {
  return {
    key: "j",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...overrides,
  };
}

function modShortcut(
  key: string,
  overrides: Partial<Omit<KeybindingShortcut, "key">> = {},
): KeybindingShortcut {
  return {
    key,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    modKey: true,
    ...overrides,
  };
}

function whenIdentifier(name: string): KeybindingWhenNode {
  return { type: "identifier", name };
}

function whenNot(node: KeybindingWhenNode): KeybindingWhenNode {
  return { type: "not", node };
}

function whenAnd(left: KeybindingWhenNode, right: KeybindingWhenNode): KeybindingWhenNode {
  return { type: "and", left, right };
}

interface TestBinding {
  shortcut: KeybindingShortcut;
  command: KeybindingCommand;
  whenAst?: KeybindingWhenNode;
}

function compile(bindings: TestBinding[]): ResolvedKeybindingsConfig {
  return bindings.map((binding) => ({
    command: binding.command,
    shortcut: binding.shortcut,
    ...(binding.whenAst ? { whenAst: binding.whenAst } : {}),
  }));
}

const DEFAULT_BINDINGS = compile([
  { shortcut: modShortcut("j"), command: "terminal.toggle" },
  {
    shortcut: modShortcut("d"),
    command: "terminal.split",
    whenAst: whenIdentifier("terminalFocus"),
  },
  {
    shortcut: modShortcut("n"),
    command: "terminal.new",
    whenAst: whenIdentifier("terminalFocus"),
  },
  {
    shortcut: modShortcut("w"),
    command: "terminal.close",
    whenAst: whenIdentifier("terminalFocus"),
  },
  {
    shortcut: modShortcut("d"),
    command: "diff.toggle",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  {
    shortcut: modShortcut("n"),
    command: "chat.new",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  {
    shortcut: modShortcut("n", { shiftKey: true }),
    command: "workflow.new",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  {
    shortcut: modShortcut("enter"),
    command: "chat.scrollToBottom",
    whenAst: whenNot(whenIdentifier("dialogFocus")),
  },
  {
    shortcut: modShortcut("enter"),
    command: "dialog.primaryAction",
    whenAst: whenIdentifier("dialogFocus"),
  },
  { shortcut: modShortcut("o"), command: "editor.openFavorite" },
  {
    shortcut: modShortcut("p", { shiftKey: true }),
    command: "prHub.open",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  {
    shortcut: modShortcut("p"),
    command: "palette.files",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  {
    shortcut: modShortcut("f", { shiftKey: true }),
    command: "projectContentSearch.toggle",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  {
    shortcut: modShortcut("m", { shiftKey: true }),
    command: "modelPicker.toggle",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  ...Array.from({ length: 9 }, (_, index) => ({
    shortcut: modShortcut(String(index + 1)),
    command: `modelPicker.jump.${index + 1}` as KeybindingCommand,
    whenAst: whenIdentifier("modelPickerOpen"),
  })),
  {
    shortcut: { ...modShortcut("tab"), modKey: false, ctrlKey: true },
    command: "thread.switchRecentNext",
  },
  {
    shortcut: { ...modShortcut("tab"), modKey: false, ctrlKey: true, shiftKey: true },
    command: "thread.switchRecentPrevious",
  },
]);

describe("isTerminalToggleShortcut", () => {
  it("matches Cmd+J on macOS", () => {
    assert.isTrue(
      isTerminalToggleShortcut(event({ metaKey: true }), DEFAULT_BINDINGS, {
        platform: "MacIntel",
      }),
    );
  });

  it("matches Ctrl+J on non-macOS", () => {
    assert.isTrue(
      isTerminalToggleShortcut(event({ ctrlKey: true }), DEFAULT_BINDINGS, { platform: "Win32" }),
    );
  });
});

describe("split/new/close terminal shortcuts", () => {
  it("requires terminalFocus for default split/new/close bindings", () => {
    assert.isFalse(
      isTerminalSplitShortcut(event({ key: "d", metaKey: true }), DEFAULT_BINDINGS, {
        platform: "MacIntel",
        context: { terminalFocus: false },
      }),
    );
    assert.isFalse(
      isTerminalNewShortcut(event({ key: "n", ctrlKey: true }), DEFAULT_BINDINGS, {
        platform: "Linux",
        context: { terminalFocus: false },
      }),
    );
    assert.isFalse(
      isTerminalCloseShortcut(event({ key: "w", ctrlKey: true }), DEFAULT_BINDINGS, {
        platform: "Linux",
        context: { terminalFocus: false },
      }),
    );
  });

  it("matches split/new when terminalFocus is true", () => {
    assert.isTrue(
      isTerminalSplitShortcut(event({ key: "d", metaKey: true }), DEFAULT_BINDINGS, {
        platform: "MacIntel",
        context: { terminalFocus: true },
      }),
    );
    assert.isTrue(
      isTerminalNewShortcut(event({ key: "n", ctrlKey: true }), DEFAULT_BINDINGS, {
        platform: "Linux",
        context: { terminalFocus: true },
      }),
    );
    assert.isTrue(
      isTerminalCloseShortcut(event({ key: "w", ctrlKey: true }), DEFAULT_BINDINGS, {
        platform: "Linux",
        context: { terminalFocus: true },
      }),
    );
  });

  it("supports when expressions", () => {
    const keybindings = compile([
      {
        shortcut: modShortcut("\\"),
        command: "terminal.split",
        whenAst: whenAnd(whenIdentifier("terminalOpen"), whenNot(whenIdentifier("terminalFocus"))),
      },
      {
        shortcut: modShortcut("n", { shiftKey: true }),
        command: "terminal.new",
        whenAst: whenAnd(whenIdentifier("terminalOpen"), whenNot(whenIdentifier("terminalFocus"))),
      },
      { shortcut: modShortcut("j"), command: "terminal.toggle" },
    ]);
    assert.isTrue(
      isTerminalSplitShortcut(event({ key: "\\", ctrlKey: true }), keybindings, {
        platform: "Win32",
        context: { terminalOpen: true, terminalFocus: false },
      }),
    );
    assert.isFalse(
      isTerminalSplitShortcut(event({ key: "\\", ctrlKey: true }), keybindings, {
        platform: "Win32",
        context: { terminalOpen: false, terminalFocus: false },
      }),
    );
    assert.isTrue(
      isTerminalNewShortcut(event({ key: "n", ctrlKey: true, shiftKey: true }), keybindings, {
        platform: "Win32",
        context: { terminalOpen: true, terminalFocus: false },
      }),
    );
  });

  it("supports when boolean literals", () => {
    const keybindings = compile([
      { shortcut: modShortcut("n"), command: "terminal.new", whenAst: whenIdentifier("true") },
      { shortcut: modShortcut("m"), command: "terminal.new", whenAst: whenIdentifier("false") },
    ]);

    assert.isTrue(
      isTerminalNewShortcut(event({ key: "n", ctrlKey: true }), keybindings, {
        platform: "Linux",
      }),
    );
    assert.isFalse(
      isTerminalNewShortcut(event({ key: "m", ctrlKey: true }), keybindings, {
        platform: "Linux",
      }),
    );
  });
});

describe("shortcutLabelForCommand", () => {
  it("returns the most recent binding label", () => {
    const bindings = compile([
      {
        shortcut: modShortcut("\\"),
        command: "terminal.split",
        whenAst: whenIdentifier("terminalFocus"),
      },
      {
        shortcut: modShortcut("\\", { shiftKey: true }),
        command: "terminal.split",
        whenAst: whenNot(whenIdentifier("terminalFocus")),
      },
    ]);
    assert.strictEqual(
      shortcutLabelForCommand(bindings, "terminal.split", "Linux"),
      "Ctrl+Shift+\\",
    );
  });

  it("returns labels for non-terminal commands", () => {
    assert.strictEqual(shortcutLabelForCommand(DEFAULT_BINDINGS, "chat.new", "MacIntel"), "⌘N");
    assert.strictEqual(
      shortcutLabelForCommand(DEFAULT_BINDINGS, "workflow.new", "MacIntel"),
      "⇧⌘N",
    );
    assert.strictEqual(
      shortcutLabelForCommand(DEFAULT_BINDINGS, "chat.scrollToBottom", "Linux"),
      "Ctrl+Enter",
    );
    assert.strictEqual(
      shortcutLabelForCommand(DEFAULT_BINDINGS, "dialog.primaryAction", "MacIntel"),
      "⌘Enter",
    );
    assert.strictEqual(shortcutLabelForCommand(DEFAULT_BINDINGS, "diff.toggle", "Linux"), "Ctrl+D");
    assert.strictEqual(
      shortcutLabelForCommand(DEFAULT_BINDINGS, "editor.openFavorite", "Linux"),
      "Ctrl+O",
    );
    assert.strictEqual(shortcutLabelForCommand(DEFAULT_BINDINGS, "prHub.open", "MacIntel"), "⇧⌘P");
    assert.strictEqual(
      shortcutLabelForCommand(DEFAULT_BINDINGS, "palette.files", "MacIntel"),
      "⌘P",
    );
    assert.strictEqual(
      shortcutLabelForCommand(DEFAULT_BINDINGS, "projectContentSearch.toggle", "MacIntel"),
      "⇧⌘F",
    );
    assert.strictEqual(
      shortcutLabelForCommand(DEFAULT_BINDINGS, "modelPicker.toggle", "MacIntel"),
      "⇧⌘M",
    );
    assert.strictEqual(
      shortcutLabelForCommand(DEFAULT_BINDINGS, "modelPicker.jump.3", "Linux"),
      "Ctrl+3",
    );
  });
});

describe("chat/editor shortcuts", () => {
  it("matches chat.new shortcut", () => {
    assert.isTrue(
      isChatNewShortcut(event({ key: "n", metaKey: true }), DEFAULT_BINDINGS, {
        platform: "MacIntel",
        context: { terminalFocus: false },
      }),
    );
    assert.isTrue(
      isChatNewShortcut(event({ key: "n", ctrlKey: true }), DEFAULT_BINDINGS, {
        platform: "Linux",
        context: { terminalFocus: false },
      }),
    );
  });

  it("matches recent thread switching shortcuts", () => {
    assert.isTrue(
      isThreadSwitchRecentNextShortcut(event({ key: "Tab", ctrlKey: true }), DEFAULT_BINDINGS, {
        platform: "Linux",
      }),
    );
    assert.isTrue(
      isThreadSwitchRecentPreviousShortcut(
        event({ key: "Tab", ctrlKey: true, shiftKey: true }),
        DEFAULT_BINDINGS,
        { platform: "Linux" },
      ),
    );
  });

  it("matches chat.newLocal shortcut", () => {
    const keybindings = compile([
      { shortcut: modShortcut("l", { shiftKey: true }), command: "chat.newLocal" },
    ]);

    assert.isTrue(
      isChatNewLocalShortcut(event({ key: "l", metaKey: true, shiftKey: true }), keybindings, {
        platform: "MacIntel",
      }),
    );
    assert.isTrue(
      isChatNewLocalShortcut(event({ key: "l", ctrlKey: true, shiftKey: true }), keybindings, {
        platform: "Linux",
      }),
    );
  });

  it("matches editor.openFavorite shortcut", () => {
    assert.isTrue(
      isOpenFavoriteEditorShortcut(event({ key: "o", metaKey: true }), DEFAULT_BINDINGS, {
        platform: "MacIntel",
      }),
    );
    assert.isTrue(
      isOpenFavoriteEditorShortcut(event({ key: "o", ctrlKey: true }), DEFAULT_BINDINGS, {
        platform: "Linux",
      }),
    );
  });

  it("matches diff.toggle shortcut outside terminal focus", () => {
    assert.isTrue(
      isDiffToggleShortcut(event({ key: "d", metaKey: true }), DEFAULT_BINDINGS, {
        platform: "MacIntel",
        context: { terminalFocus: false },
      }),
    );
    assert.isFalse(
      isDiffToggleShortcut(event({ key: "d", metaKey: true }), DEFAULT_BINDINGS, {
        platform: "MacIntel",
        context: { terminalFocus: true },
      }),
    );
  });
});

describe("steered working ribbon", () => {
  function plainShortcut(key: string): KeybindingShortcut {
    return { ...modShortcut(key), modKey: false };
  }

  const bindings = compile([
    { shortcut: plainShortcut("escape"), command: "thread.stop" },
    { shortcut: plainShortcut("arrowright"), command: "diff.toggle" },
    { shortcut: plainShortcut("w"), command: "chat.new" },
    { shortcut: modShortcut("j"), command: "terminal.toggle" },
  ]);
  const options = { platform: "MacIntel" };

  function withActiveElement(insideRibbon: boolean, run: () => void) {
    vi.stubGlobal("document", {
      activeElement: {
        closest: (selector: string) =>
          insideRibbon && selector === '[data-slot="working-ribbon"]' ? {} : null,
      },
    });
    try {
      run();
    } finally {
      vi.unstubAllGlobals();
    }
  }

  it("owns unmodified keys while the ribbon has focus", () => {
    withActiveElement(true, () => {
      assert.isNull(resolveShortcutBinding(event({ key: "Escape" }), bindings, options));
      assert.isNull(resolveShortcutCommand(event({ key: "ArrowRight" }), bindings, options));
      assert.isNull(resolveShortcutCommand(event({ key: "w" }), bindings, options));
      assert.strictEqual(
        resolveShortcutCommand(event({ key: "j", metaKey: true }), bindings, options),
        "terminal.toggle",
      );
    });
  });

  it("resolves as usual elsewhere", () => {
    withActiveElement(false, () => {
      assert.strictEqual(
        resolveShortcutCommand(event({ key: "Escape" }), bindings, options),
        "thread.stop",
      );
      assert.strictEqual(
        resolveShortcutCommand(event({ key: "ArrowRight" }), bindings, options),
        "diff.toggle",
      );
      assert.strictEqual(
        resolveShortcutCommand(event({ key: "w" }), bindings, options),
        "chat.new",
      );
    });
  });
});

describe("expanded composer", () => {
  const bindings = compile([
    { shortcut: { ...modShortcut("escape"), modKey: false }, command: "thread.stop" },
    { shortcut: modShortcut("escape"), command: "chat.new" },
  ]);
  const options = { platform: "MacIntel" };

  function withActiveElement(insideExpandedComposer: boolean, run: () => void) {
    vi.stubGlobal("document", {
      activeElement: {
        closest: (selector: string) =>
          insideExpandedComposer && selector === '[data-composer-expanded="true"]' ? {} : null,
      },
    });
    try {
      run();
    } finally {
      vi.unstubAllGlobals();
    }
  }

  it("resolves no binding for a bare Escape inside the composer or its popups", () => {
    withActiveElement(true, () => {
      assert.isNull(resolveShortcutCommand(event({ key: "Escape" }), bindings, options));
      assert.strictEqual(
        resolveShortcutCommand(event({ key: "Escape", metaKey: true }), bindings, options),
        "chat.new",
      );
    });
  });

  it("resolves Escape as usual when focus is elsewhere", () => {
    withActiveElement(false, () => {
      assert.strictEqual(
        resolveShortcutCommand(event({ key: "Escape" }), bindings, options),
        "thread.stop",
      );
    });
  });
});

describe("cross-command precedence", () => {
  it("uses when + order so a later focused rule overrides a global rule", () => {
    const keybindings = compile([
      { shortcut: modShortcut("n"), command: "chat.new" },
      {
        shortcut: modShortcut("n"),
        command: "terminal.new",
        whenAst: whenIdentifier("terminalFocus"),
      },
    ]);

    assert.isTrue(
      isTerminalNewShortcut(event({ key: "n", metaKey: true }), keybindings, {
        platform: "MacIntel",
        context: { terminalFocus: true },
      }),
    );
    assert.isFalse(
      isChatNewShortcut(event({ key: "n", metaKey: true }), keybindings, {
        platform: "MacIntel",
        context: { terminalFocus: true },
      }),
    );
    assert.isFalse(
      isTerminalNewShortcut(event({ key: "n", metaKey: true }), keybindings, {
        platform: "MacIntel",
        context: { terminalFocus: false },
      }),
    );
    assert.isTrue(
      isChatNewShortcut(event({ key: "n", metaKey: true }), keybindings, {
        platform: "MacIntel",
        context: { terminalFocus: false },
      }),
    );
  });

  it("still lets a later global rule win when both rules match", () => {
    const keybindings = compile([
      {
        shortcut: modShortcut("n"),
        command: "terminal.new",
        whenAst: whenIdentifier("terminalFocus"),
      },
      { shortcut: modShortcut("n"), command: "chat.new" },
    ]);

    assert.isFalse(
      isTerminalNewShortcut(event({ key: "n", ctrlKey: true }), keybindings, {
        platform: "Linux",
        context: { terminalFocus: true },
      }),
    );
    assert.isTrue(
      isChatNewShortcut(event({ key: "n", ctrlKey: true }), keybindings, {
        platform: "Linux",
        context: { terminalFocus: true },
      }),
    );
  });
});

describe("resolveShortcutCommand", () => {
  it("returns dynamic script commands", () => {
    const keybindings = compile([{ shortcut: modShortcut("r"), command: "script.setup.run" }]);

    assert.strictEqual(
      resolveShortcutCommand(event({ key: "r", ctrlKey: true }), keybindings, {
        platform: "Linux",
      }),
      "script.setup.run",
    );
  });

  it("returns recent thread switching commands", () => {
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "Tab", ctrlKey: true }), DEFAULT_BINDINGS, {
        platform: "Linux",
      }),
      "thread.switchRecentNext",
    );
    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "Tab", ctrlKey: true, shiftKey: true }),
        DEFAULT_BINDINGS,
        {
          platform: "Linux",
        },
      ),
      "thread.switchRecentPrevious",
    );
  });

  it("returns workflow and scroll-to-bottom commands", () => {
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "n", metaKey: true, shiftKey: true }), DEFAULT_BINDINGS, {
        platform: "MacIntel",
        context: { terminalFocus: false },
      }),
      "workflow.new",
    );
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "Enter", ctrlKey: true }), DEFAULT_BINDINGS, {
        platform: "Linux",
        context: { dialogFocus: false },
      }),
      "chat.scrollToBottom",
    );
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "Enter", ctrlKey: true }), DEFAULT_BINDINGS, {
        platform: "Linux",
        context: { dialogFocus: true },
      }),
      "dialog.primaryAction",
    );
  });

  it("returns Pull Requests navigation only outside terminal focus", () => {
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "p", metaKey: true, shiftKey: true }), DEFAULT_BINDINGS, {
        platform: "MacIntel",
        context: { terminalFocus: false },
      }),
      "prHub.open",
    );
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "p", metaKey: true, shiftKey: true }), DEFAULT_BINDINGS, {
        platform: "MacIntel",
        context: { terminalFocus: true },
      }),
      null,
    );
  });

  it("returns project search commands only outside terminal focus", () => {
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "p", metaKey: true }), DEFAULT_BINDINGS, {
        platform: "MacIntel",
        context: { terminalFocus: false },
      }),
      "palette.files",
    );
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "f", metaKey: true, shiftKey: true }), DEFAULT_BINDINGS, {
        platform: "MacIntel",
        context: { terminalFocus: false },
      }),
      "projectContentSearch.toggle",
    );
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "f", metaKey: true, shiftKey: true }), DEFAULT_BINDINGS, {
        platform: "MacIntel",
        context: { terminalFocus: true },
      }),
      null,
    );
  });

  it("returns model picker commands only when their when clauses match", () => {
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "m", metaKey: true, shiftKey: true }), DEFAULT_BINDINGS, {
        platform: "MacIntel",
        context: { terminalFocus: false },
      }),
      "modelPicker.toggle",
    );
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "m", metaKey: true, shiftKey: true }), DEFAULT_BINDINGS, {
        platform: "MacIntel",
        context: { terminalFocus: true },
      }),
      null,
    );
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "3", ctrlKey: true }), DEFAULT_BINDINGS, {
        platform: "Linux",
        context: { modelPickerOpen: false },
      }),
      null,
    );
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "3", ctrlKey: true }), DEFAULT_BINDINGS, {
        platform: "Linux",
        context: { modelPickerOpen: true },
      }),
      "modelPicker.jump.3",
    );
  });

  it("maps model picker jump commands to visible-row indexes", () => {
    assert.strictEqual(modelPickerJumpCommandForIndex(0), "modelPicker.jump.1");
    assert.strictEqual(modelPickerJumpCommandForIndex(8), "modelPicker.jump.9");
    assert.strictEqual(modelPickerJumpCommandForIndex(9), null);
    assert.strictEqual(modelPickerJumpIndexFromCommand("modelPicker.jump.1"), 0);
    assert.strictEqual(modelPickerJumpIndexFromCommand("modelPicker.jump.9"), 8);
    assert.strictEqual(modelPickerJumpIndexFromCommand("modelPicker.toggle"), null);
  });

  it("lets the last matching recent-thread rule win", () => {
    const keybindings = compile([
      {
        shortcut: { ...modShortcut("tab"), modKey: false, ctrlKey: true },
        command: "thread.switchRecentNext",
      },
      {
        shortcut: { ...modShortcut("tab"), modKey: false, ctrlKey: true },
        command: "chat.new",
      },
    ]);

    assert.strictEqual(
      resolveShortcutCommand(event({ key: "Tab", ctrlKey: true }), keybindings, {
        platform: "Linux",
      }),
      "chat.new",
    );
  });

  it("returns the matched binding for recent-thread commands", () => {
    const binding = resolveShortcutBinding(
      event({ key: "Tab", ctrlKey: true, shiftKey: true }),
      DEFAULT_BINDINGS,
      { platform: "Linux" },
    );

    assert.deepEqual(binding, {
      command: "thread.switchRecentPrevious",
      shortcut: {
        key: "tab",
        metaKey: false,
        ctrlKey: true,
        shiftKey: true,
        altKey: false,
        modKey: false,
      },
    });
  });

  it("respects when clauses for recent-thread commands", () => {
    const keybindings = compile([
      {
        shortcut: { ...modShortcut("tab"), modKey: false, ctrlKey: true },
        command: "thread.switchRecentNext",
        whenAst: whenIdentifier("terminalFocus"),
      },
    ]);

    assert.isTrue(
      isThreadSwitchRecentNextShortcut(event({ key: "Tab", ctrlKey: true }), keybindings, {
        platform: "Linux",
        context: { terminalFocus: true },
      }),
    );
    assert.isFalse(
      isThreadSwitchRecentNextShortcut(event({ key: "Tab", ctrlKey: true }), keybindings, {
        platform: "Linux",
        context: { terminalFocus: false },
      }),
    );
  });
});

describe("formatShortcutLabel", () => {
  it("formats labels for macOS", () => {
    assert.strictEqual(
      formatShortcutLabel(modShortcut("d", { shiftKey: true }), "MacIntel"),
      "⇧⌘D",
    );
  });

  it("formats labels for non-macOS", () => {
    assert.strictEqual(
      formatShortcutLabel(modShortcut("d", { shiftKey: true }), "Linux"),
      "Ctrl+Shift+D",
    );
  });

  it("formats labels for plus key", () => {
    assert.strictEqual(formatShortcutLabel(modShortcut("+"), "MacIntel"), "⌘+");
    assert.strictEqual(formatShortcutLabel(modShortcut("+"), "Linux"), "Ctrl++");
  });

  it("abbreviates page keys", () => {
    assert.strictEqual(formatShortcutLabel(modShortcut("pageup"), "MacIntel"), "⌘PgUp");
    assert.strictEqual(formatShortcutLabel(modShortcut("pagedown"), "Linux"), "Ctrl+PgDn");
  });
});

describe("isTerminalClearShortcut", () => {
  it("matches Ctrl+L on all platforms", () => {
    assert.isTrue(isTerminalClearShortcut(event({ key: "l", ctrlKey: true }), "Linux"));
    assert.isTrue(isTerminalClearShortcut(event({ key: "l", ctrlKey: true }), "MacIntel"));
  });

  it("matches Cmd+K on macOS", () => {
    assert.isTrue(isTerminalClearShortcut(event({ key: "k", metaKey: true }), "MacIntel"));
  });

  it("ignores non-keydown events", () => {
    assert.isFalse(
      isTerminalClearShortcut(event({ type: "keyup", key: "l", ctrlKey: true }), "Linux"),
    );
  });
});

describe("terminalDeleteShortcutData", () => {
  it("maps Cmd+Backspace on macOS to delete-to-line-start", () => {
    assert.strictEqual(
      terminalDeleteShortcutData(event({ key: "Backspace", metaKey: true }), "MacIntel"),
      "\u0015",
    );
  });

  it("ignores non-macOS platforms and modified variants", () => {
    assert.isNull(terminalDeleteShortcutData(event({ key: "Backspace", metaKey: true }), "Linux"));
    assert.isNull(terminalDeleteShortcutData(event({ key: "Backspace", metaKey: true }), "Win32"));
    assert.isNull(
      terminalDeleteShortcutData(
        event({ key: "Backspace", metaKey: true, altKey: true }),
        "MacIntel",
      ),
    );
  });

  it("ignores non-keydown events", () => {
    assert.isNull(
      terminalDeleteShortcutData(
        event({ type: "keyup", key: "Backspace", metaKey: true }),
        "MacIntel",
      ),
    );
  });
});

describe("terminalScrollbackShortcut", () => {
  it("selects all with Cmd+A on macOS and Ctrl+Shift+A elsewhere, leaving Ctrl+A to the shell", () => {
    assert.strictEqual(
      terminalScrollbackShortcut(event({ key: "a", metaKey: true }), "MacIntel"),
      "select-all",
    );
    assert.strictEqual(
      terminalScrollbackShortcut(event({ key: "A", ctrlKey: true, shiftKey: true }), "Linux"),
      "select-all",
    );
    assert.isNull(terminalScrollbackShortcut(event({ key: "a", ctrlKey: true }), "Linux"));
    assert.isNull(terminalScrollbackShortcut(event({ key: "a", ctrlKey: true }), "MacIntel"));
    assert.isNull(
      terminalScrollbackShortcut(event({ key: "a", metaKey: true, shiftKey: true }), "MacIntel"),
    );
  });

  it("jumps to the start and latest output with the primary modifier and Shift", () => {
    assert.strictEqual(
      terminalScrollbackShortcut(event({ key: "Home", metaKey: true, shiftKey: true }), "MacIntel"),
      "top",
    );
    assert.strictEqual(
      terminalScrollbackShortcut(event({ key: "End", ctrlKey: true, shiftKey: true }), "Win32"),
      "bottom",
    );
    assert.isNull(terminalScrollbackShortcut(event({ key: "End", ctrlKey: true }), "Win32"));
    assert.isNull(
      terminalScrollbackShortcut(
        event({ key: "End", ctrlKey: true, shiftKey: true, altKey: true }),
        "Win32",
      ),
    );
    assert.isNull(
      terminalScrollbackShortcut(
        event({ type: "keyup", key: "End", ctrlKey: true, shiftKey: true }),
        "Linux",
      ),
    );
  });
});

describe("terminalNavigationShortcutData", () => {
  it("maps Option+Arrow on macOS to word movement", () => {
    assert.strictEqual(
      terminalNavigationShortcutData(event({ key: "ArrowLeft", altKey: true }), "MacIntel"),
      "\u001bb",
    );
    assert.strictEqual(
      terminalNavigationShortcutData(event({ key: "ArrowRight", altKey: true }), "MacIntel"),
      "\u001bf",
    );
  });

  it("maps Cmd+Arrow on macOS to line movement", () => {
    assert.strictEqual(
      terminalNavigationShortcutData(event({ key: "ArrowLeft", metaKey: true }), "MacIntel"),
      "\u0001",
    );
    assert.strictEqual(
      terminalNavigationShortcutData(event({ key: "ArrowRight", metaKey: true }), "MacIntel"),
      "\u0005",
    );
  });

  it("lets the terminal encode Ctrl+Arrow on Windows and Linux", () => {
    assert.isNull(
      terminalNavigationShortcutData(event({ key: "ArrowLeft", ctrlKey: true }), "Win32"),
    );
    assert.isNull(
      terminalNavigationShortcutData(event({ key: "ArrowRight", ctrlKey: true }), "Linux"),
    );
  });

  it("rejects unsupported combinations", () => {
    assert.isNull(
      terminalNavigationShortcutData(
        event({ key: "ArrowLeft", shiftKey: true, altKey: true }),
        "MacIntel",
      ),
    );
    assert.isNull(
      terminalNavigationShortcutData(event({ key: "ArrowLeft", metaKey: true }), "Linux"),
    );
    assert.isNull(terminalNavigationShortcutData(event({ key: "a", altKey: true }), "MacIntel"));
  });

  it("ignores non-keydown events", () => {
    assert.isNull(
      terminalNavigationShortcutData(
        event({ type: "keyup", key: "ArrowLeft", altKey: true }),
        "MacIntel",
      ),
    );
  });
});

describe("plus key parsing", () => {
  it("matches the plus key shortcut", () => {
    const plusBindings = compile([{ shortcut: modShortcut("+"), command: "terminal.toggle" }]);
    assert.isTrue(
      isTerminalToggleShortcut(event({ key: "+", metaKey: true }), plusBindings, {
        platform: "MacIntel",
      }),
    );
    assert.isTrue(
      isTerminalToggleShortcut(event({ key: "+", ctrlKey: true }), plusBindings, {
        platform: "Linux",
      }),
    );
  });
});

import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  compileResolvedKeybindingsConfig,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";

describe("Agents panel shortcut", () => {
  it.each(["MacIntel", "Win32", "Linux"])("toggles outside the terminal on %s", (platform) => {
    const pressed = event({
      key: "B",
      shiftKey: true,
      metaKey: platform === "MacIntel",
      ctrlKey: platform !== "MacIntel",
    });
    assert.equal(
      resolveShortcutCommand(pressed, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform,
        context: { composerFocus: true, terminalFocus: false },
      }),
      "agents.toggle",
    );
    assert.isNull(
      resolveShortcutCommand(pressed, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform,
        context: { terminalFocus: true },
      }),
    );
  });

  it("gives a saved shortcut priority where its condition matches", () => {
    const bindings = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "mod+shift+b", command: "script.custom-action.run", when: "composerFocus" },
      ]),
    );
    const pressed = event({ key: "B", ctrlKey: true, shiftKey: true });
    assert.equal(
      resolveShortcutCommand(pressed, bindings, {
        platform: "Linux",
        context: { composerFocus: true },
      }),
      "script.custom-action.run",
    );
    assert.equal(resolveShortcutCommand(pressed, bindings, { platform: "Linux" }), "agents.toggle");
  });

  it("replaces the default when the Agents panel shortcut is reassigned", () => {
    const bindings = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([{ key: "mod+alt+b", command: "agents.toggle" }]),
    );
    assert.equal(
      resolveShortcutCommand(event({ key: "b", altKey: true, ctrlKey: true }), bindings, {
        platform: "Linux",
      }),
      "agents.toggle",
    );
    assert.isNull(
      resolveShortcutCommand(event({ key: "B", shiftKey: true, ctrlKey: true }), bindings, {
        platform: "Linux",
      }),
    );
  });
});

describe("Phase 3 shortcut contexts", () => {
  it.each([
    ["w", false, "rightPanel.closeTab"],
    ["e", true, "composer.effort"],
    ["a", true, "composer.runtimeMode"],
    ["x", true, "composer.envMode"],
    ["g", true, "composer.branch"],
    ["u", true, "composer.interactionMode"],
    ["k", true, "prHub.copyNumber"],
  ])("keeps %s defaults desktop-only", (key, shiftKey, command) => {
    const pressed = event({ key, shiftKey, ctrlKey: true });
    assert.equal(
      resolveShortcutCommand(pressed, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "Linux",
        context: { isElectron: true },
      }),
      command,
    );
    assert.notEqual(
      resolveShortcutCommand(pressed, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "Linux",
        context: { isElectron: false },
      }),
      command,
    );
    const rebound = compileResolvedKeybindingsConfig([
      { key: "ctrl+alt+r", command: command as KeybindingCommand },
    ]);
    assert.equal(
      resolveShortcutCommand(event({ key: "r", ctrlKey: true, altKey: true }), rebound, {
        platform: "Linux",
        context: { isElectron: false },
      }),
      command,
    );
  });
  it("maps mod+U to the Usage page unless the terminal has focus", () => {
    const pressed = event({ key: "u", metaKey: true });
    assert.equal(
      resolveShortcutCommand(pressed, DEFAULT_RESOLVED_KEYBINDINGS, { platform: "MacIntel" }),
      "usage.open",
    );
    assert.notEqual(
      resolveShortcutCommand(pressed, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "MacIntel",
        context: { terminalFocus: true },
      }),
      "usage.open",
    );
  });
  it("maps mod+/ to the shortcuts reference unless the terminal has focus", () => {
    const slash = event({ key: "/", ctrlKey: true });
    assert.equal(
      resolveShortcutCommand(slash, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "Linux",
        context: { terminalFocus: false },
      }),
      "help.shortcuts",
    );
    assert.notEqual(
      resolveShortcutCommand(slash, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "Linux",
        context: { terminalFocus: true },
      }),
      "help.shortcuts",
    );
    assert.equal(
      shortcutLabelForCommand(DEFAULT_RESOLVED_KEYBINDINGS, "help.shortcuts", "MacIntel"),
      "⌘/",
    );
  });
  it("only maps undo with a visible toast outside editable elements", () => {
    const undo = event({ key: "z", ctrlKey: true });
    assert.equal(
      resolveShortcutCommand(undo, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "Linux",
        context: { threadUndoAvailable: true, editableFocus: false },
      }),
      "thread.undo",
    );
    for (const context of [
      { threadUndoAvailable: false, editableFocus: false },
      { threadUndoAvailable: true, editableFocus: true },
    ]) {
      assert.notEqual(
        resolveShortcutCommand(undo, DEFAULT_RESOLVED_KEYBINDINGS, { platform: "Linux", context }),
        "thread.undo",
      );
    }
  });
  it("gives background send priority only in the new-thread composer", () => {
    const send = event({ key: "Enter", ctrlKey: true });
    assert.equal(
      resolveShortcutCommand(send, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "Linux",
        context: { newThreadComposer: true },
      }),
      "chat.newBackground",
    );
    assert.notEqual(
      resolveShortcutCommand(send, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "Linux",
        context: { newThreadComposer: false },
      }),
      "chat.newBackground",
    );
  });
});

describe("favorite model shortcuts", () => {
  const desktop = { isElectron: true, terminalFocus: false, dialogFocus: false };

  it("resolves ctrl+N to favorite N on macOS and elsewhere", () => {
    for (const platform of ["MacIntel", "Linux", "Win32"]) {
      assert.strictEqual(
        resolveShortcutCommand(event({ key: "2", ctrlKey: true }), DEFAULT_RESOLVED_KEYBINDINGS, {
          platform,
          context: desktop,
        }),
        "model.favorite.2",
      );
    }
    assert.strictEqual(modelFavoriteJumpIndexFromCommand("model.favorite.9"), 8);
    assert.isNull(modelFavoriteJumpIndexFromCommand("modelPicker.jump.1"));
  });

  it("hands ctrl+N to the open picker's row jump off macOS", () => {
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "2", ctrlKey: true }), DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "Linux",
        context: { ...desktop, modelPickerOpen: true },
      }),
      "modelPicker.jump.2",
    );
    assert.isNull(
      resolveShortcutCommand(event({ key: "2", ctrlKey: true }), DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "MacIntel",
        context: { ...desktop, modelPickerOpen: true },
      }),
    );
  });

  it("leaves ctrl+N alone in a terminal, a dialog or the web build", () => {
    for (const context of [
      { ...desktop, terminalFocus: true },
      { ...desktop, dialogFocus: true },
      { ...desktop, isElectron: false },
    ]) {
      assert.isNull(
        resolveShortcutCommand(event({ key: "1", ctrlKey: true }), DEFAULT_RESOLVED_KEYBINDINGS, {
          platform: "MacIntel",
          context,
        }),
      );
    }
  });

  it("cycles favorites and steps effort with mod+alt arrows", () => {
    const resolve = (key: string) =>
      resolveShortcutCommand(
        event({ key, metaKey: true, altKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        { platform: "MacIntel", context: { ...desktop, isElectron: false } },
      );
    assert.strictEqual(resolve("ArrowRight"), "model.favorite.next");
    assert.strictEqual(resolve("ArrowLeft"), "model.favorite.previous");
    assert.strictEqual(resolve("ArrowUp"), "composer.effortUp");
    assert.strictEqual(resolve("ArrowDown"), "composer.effortDown");
  });

  it("jumps between work log issues with alt arrows outside text fields", () => {
    const resolve = (key: string, context: Record<string, boolean> = desktop) =>
      resolveShortcutCommand(event({ key, altKey: true }), DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "MacIntel",
        context,
      });
    assert.strictEqual(resolve("ArrowDown"), "timeline.nextIssue");
    assert.strictEqual(resolve("ArrowUp"), "timeline.previousIssue");
    // Option+arrow keeps moving the caret in the composer and other fields.
    assert.isNull(resolve("ArrowDown", { ...desktop, editableFocus: true }));
    assert.isNull(resolve("ArrowUp", { ...desktop, terminalFocus: true }));
    assert.isNull(resolve("ArrowDown", { ...desktop, dialogFocus: true }));
  });

  it("matches an Option binding on macOS by its physical key", () => {
    const keybindings = compile([
      { shortcut: modShortcut("1", { modKey: false, altKey: true }), command: "model.favorite.1" },
      { shortcut: modShortcut("k", { altKey: true }), command: "model.favorite.next" },
    ]);
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "¡", code: "Digit1", altKey: true }), keybindings, {
        platform: "MacIntel",
      }),
      "model.favorite.1",
    );
    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "˚", code: "KeyK", altKey: true, metaKey: true }),
        keybindings,
        { platform: "MacIntel" },
      ),
      "model.favorite.next",
    );
    // Without Option, the typed key still decides.
    assert.isNull(
      resolveShortcutCommand(event({ key: "a", code: "Digit1" }), keybindings, {
        platform: "MacIntel",
      }),
    );
  });

  it("never matches by physical key off macOS, so AltGr characters stay typeable", () => {
    // AltGr+Q types `@` on a German Windows layout; Chromium reports Ctrl+Alt.
    const keybindings = compile([
      {
        shortcut: modShortcut("q", { modKey: false, ctrlKey: true, altKey: true }),
        command: "model.favorite.next",
      },
      { shortcut: modShortcut("7", { altKey: true }), command: "model.favorite.1" },
    ]);
    for (const platform of ["Win32", "Linux"]) {
      assert.isNull(
        resolveShortcutCommand(
          event({ key: "@", code: "KeyQ", ctrlKey: true, altKey: true }),
          keybindings,
          { platform },
        ),
      );
      assert.isNull(
        resolveShortcutCommand(
          event({ key: "{", code: "Digit7", ctrlKey: true, altKey: true }),
          keybindings,
          { platform },
        ),
      );
    }
    // Ctrl+Option on macOS is not an Option rewrite either.
    assert.isNull(
      resolveShortcutCommand(
        event({ key: "@", code: "KeyQ", ctrlKey: true, altKey: true }),
        keybindings,
        { platform: "MacIntel" },
      ),
    );
  });

  it("matches a letter layout by the typed key only", () => {
    // AZERTY: the physical Q key types `a`.
    const keybindings = compile([
      { shortcut: modShortcut("a", { modKey: false, altKey: true }), command: "model.favorite.1" },
      { shortcut: modShortcut("q", { modKey: false, altKey: true }), command: "model.favorite.2" },
    ]);
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "a", code: "KeyQ", altKey: true }), keybindings, {
        platform: "MacIntel",
      }),
      "model.favorite.1",
    );
  });

  it("prefers a rule for the typed character over a physical-key rule", () => {
    const keybindings = compile([
      { shortcut: modShortcut("¡", { modKey: false, altKey: true }), command: "model.favorite.2" },
      { shortcut: modShortcut("1", { modKey: false, altKey: true }), command: "model.favorite.1" },
    ]);
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "¡", code: "Digit1", altKey: true }), keybindings, {
        platform: "MacIntel",
      }),
      "model.favorite.2",
    );
  });

  it("keeps the existing alt defaults", () => {
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "Tab", altKey: true }), DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "MacIntel",
      }),
      "model.switchRecent",
    );
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "Enter", altKey: true }), DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "MacIntel",
        context: { dialogFocus: false },
      }),
      "chat.queueTurnNext",
    );
  });
});

it("omits desktop-only compound labels while retaining web alternatives", () => {
  const electron = whenIdentifier("isElectron");
  const focus = whenIdentifier("composerFocus");
  const label = (whenAst: KeybindingWhenNode) =>
    shortcutLabelForCommand(
      compile([{ shortcut: modShortcut("e"), command: "composer.effort", whenAst }]),
      "composer.effort",
      "Linux",
    );
  assert.isNull(label({ type: "and", left: electron, right: focus }));
  assert.isNull(label({ type: "and", left: focus, right: electron }));
  assert.isNotNull(label({ type: "or", left: electron, right: focus }));
  assert.isNotNull(label({ type: "not", node: electron }));
});
