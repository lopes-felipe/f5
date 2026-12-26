import { describe, expect, it } from "vitest";

import type { KeybindingWhenNode, ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";

import {
  findConflictsForCandidateKeybinding,
  findKeybindingConflicts,
  formatKeybindingCommandLabel,
  parseKeybindingShortcutValue,
} from "./keybindingConflicts";

function whenIdentifier(name: string): KeybindingWhenNode {
  return { type: "identifier", name };
}

function whenNot(node: KeybindingWhenNode): KeybindingWhenNode {
  return { type: "not", node };
}

function whenAnd(left: KeybindingWhenNode, right: KeybindingWhenNode): KeybindingWhenNode {
  return { type: "and", left, right };
}

function whenAllIdentifiers(prefix: string, count: number): KeybindingWhenNode {
  let node = whenIdentifier(`${prefix}-0`);
  for (let index = 1; index < count; index += 1) {
    node = whenAnd(node, whenIdentifier(`${prefix}-${index}`));
  }
  return node;
}

const modN = {
  key: "n",
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  modKey: true,
} as const;

const mod3 = {
  key: "3",
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  modKey: true,
} as const;

const modEnter = {
  key: "enter",
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  modKey: true,
} as const;

describe("parseKeybindingShortcutValue", () => {
  it("parses normalized shortcut tokens", () => {
    expect(parseKeybindingShortcutValue("mod+shift+n")).toEqual({
      key: "n",
      metaKey: false,
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
      modKey: true,
    });
  });
});

describe("findKeybindingConflicts", () => {
  it("finds no default binding that collides with the work log issue shortcuts", () => {
    const issueCommands = new Set(["timeline.nextIssue", "timeline.previousIssue"]);
    expect(
      findKeybindingConflicts(DEFAULT_RESOLVED_KEYBINDINGS).filter(
        (conflict) =>
          issueCommands.has(conflict.winner.command) ||
          issueCommands.has(conflict.shadowed.command),
      ),
    ).toEqual([]);
    expect(formatKeybindingCommandLabel("timeline.nextIssue")).toBe("Jump to next work log issue");
  });

  it("reports overlapping shortcuts and keeps later bindings as winners", () => {
    const conflicts = findKeybindingConflicts([
      {
        command: "chat.new",
        shortcut: modN,
      },
      {
        command: "workflow.new",
        shortcut: modN,
      },
    ] satisfies ResolvedKeybindingsConfig);

    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.shadowed.command).toBe("chat.new");
    expect(conflicts[0]?.winner.command).toBe("workflow.new");
  });

  it("does not report mutually-exclusive terminal-focus bindings", () => {
    const conflicts = findKeybindingConflicts([
      {
        command: "terminal.new",
        shortcut: modN,
        whenAst: whenIdentifier("terminalFocus"),
      },
      {
        command: "chat.new",
        shortcut: modN,
        whenAst: whenNot(whenIdentifier("terminalFocus")),
      },
    ] satisfies ResolvedKeybindingsConfig);

    expect(conflicts).toEqual([]);
  });

  it("does not report mutually-exclusive dialog-focus bindings", () => {
    const conflicts = findKeybindingConflicts([
      {
        command: "chat.scrollToBottom",
        shortcut: modEnter,
        whenAst: whenNot(whenIdentifier("dialogFocus")),
      },
      {
        command: "dialog.primaryAction",
        shortcut: modEnter,
        whenAst: whenIdentifier("dialogFocus"),
      },
    ] satisfies ResolvedKeybindingsConfig);

    expect(conflicts).toEqual([]);
  });

  it("conservatively reports overlap once clauses exceed the identifier cutoff", () => {
    const conflicts = findKeybindingConflicts([
      {
        command: "chat.new",
        shortcut: modN,
        whenAst: whenAllIdentifiers("left", 11),
      },
      {
        command: "workflow.new",
        shortcut: modN,
        whenAst: whenNot(whenAllIdentifiers("left", 11)),
      },
    ] satisfies ResolvedKeybindingsConfig);

    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.winner.command).toBe("workflow.new");
  });
});

describe("findConflictsForCandidateKeybinding", () => {
  it("flags overlaps against both global and terminal-only bindings", () => {
    const conflicts = findConflictsForCandidateKeybinding(
      [
        {
          command: "terminal.new",
          shortcut: modN,
          whenAst: whenIdentifier("terminalFocus"),
        },
        {
          command: "chat.new",
          shortcut: modN,
          whenAst: whenNot(whenIdentifier("terminalFocus")),
        },
      ] satisfies ResolvedKeybindingsConfig,
      {
        command: "script.build.run",
        shortcut: modN,
      },
    );

    expect(conflicts.map((binding) => binding.command)).toEqual(["terminal.new", "chat.new"]);
  });

  it("ignores the command currently being edited", () => {
    const conflicts = findConflictsForCandidateKeybinding(
      [
        {
          command: "script.build.run",
          shortcut: modN,
        },
      ] satisfies ResolvedKeybindingsConfig,
      {
        command: "script.build.run",
        shortcut: modN,
      },
    );

    expect(conflicts).toEqual([]);
  });

  it("flags global candidates that overlap model picker jump shortcuts", () => {
    const conflicts = findConflictsForCandidateKeybinding(
      [
        {
          command: "modelPicker.jump.3",
          shortcut: mod3,
          whenAst: whenIdentifier("modelPickerOpen"),
        },
      ] satisfies ResolvedKeybindingsConfig,
      {
        command: "chat.new",
        shortcut: mod3,
      },
    );

    expect(conflicts.map((binding) => binding.command)).toEqual(["modelPicker.jump.3"]);
  });
});

describe("formatKeybindingCommandLabel", () => {
  it("formats static and project action commands", () => {
    expect(formatKeybindingCommandLabel("chat.new")).toBe("New thread");
    expect(formatKeybindingCommandLabel("dialog.primaryAction")).toBe("Dialog primary action");
    expect(formatKeybindingCommandLabel("prHub.open")).toBe("Open Pull Requests");
    expect(formatKeybindingCommandLabel("home.open")).toBe("Open Home");
    expect(formatKeybindingCommandLabel("palette.files")).toBe("Search project files");
    expect(formatKeybindingCommandLabel("projectContentSearch.toggle")).toBe(
      "Search project content",
    );
    expect(formatKeybindingCommandLabel("modelPicker.toggle")).toBe("Toggle model picker");
    expect(formatKeybindingCommandLabel("modelPicker.jump.4")).toBe("Pick model 4");
    expect(formatKeybindingCommandLabel("help.shortcuts")).toBe("Show keyboard shortcuts");
    expect(
      formatKeybindingCommandLabel("script.build.run", [
        {
          id: "build",
          name: "Build",
          command: "bun run build",
          icon: "build",
          runOnWorktreeCreate: false,
        },
      ]),
    ).toBe("Action: Build");
    expect(formatKeybindingCommandLabel("script.missing.run")).toBe("Action: missing (unbound)");
  });
});
