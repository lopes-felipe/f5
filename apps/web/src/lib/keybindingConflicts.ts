import type {
  KeybindingCommand,
  KeybindingShortcut,
  KeybindingWhenNode,
  ProjectScript,
  ResolvedKeybindingRule,
  ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { STATIC_KEYBINDING_COMMANDS } from "@t3tools/contracts";
import {
  evaluateWhenNode,
  parseKeybindingShortcut,
  shortcutSignature,
} from "@t3tools/shared/keybindings";

import { projectScriptIdFromCommand } from "../projectScripts";

// Conflict checks brute-force every truth assignment across the identifiers used by
// both `when` clauses. Cap the enumeration to keep UI validation responsive even if
// the DSL grows; once we cross this ceiling we conservatively assume overlap, which
// can over-report conflicts for very complex clauses.
const MAX_CONFLICT_IDENTIFIER_ENUMERATION = 10;

type StaticKeybindingCommand = (typeof STATIC_KEYBINDING_COMMANDS)[number];
const STATIC_KEYBINDING_COMMAND_SET = new Set<string>(STATIC_KEYBINDING_COMMANDS);

export interface KeybindingConflict {
  readonly shortcut: KeybindingShortcut;
  readonly shadowed: ResolvedKeybindingRule;
  readonly winner: ResolvedKeybindingRule;
}

export function parseKeybindingShortcutValue(value: string): KeybindingShortcut | null {
  return parseKeybindingShortcut(value);
}

function collectIdentifiers(
  node: KeybindingWhenNode | undefined,
  identifiers: Set<string>,
): Set<string> {
  if (!node) {
    return identifiers;
  }

  switch (node.type) {
    case "identifier":
      if (node.name !== "true" && node.name !== "false") {
        identifiers.add(node.name);
      }
      return identifiers;
    case "not":
      return collectIdentifiers(node.node, identifiers);
    case "and":
    case "or":
      collectIdentifiers(node.left, identifiers);
      collectIdentifiers(node.right, identifiers);
      return identifiers;
  }
}

function doWhenClausesOverlap(
  left: KeybindingWhenNode | undefined,
  right: KeybindingWhenNode | undefined,
): boolean {
  const identifiers = [...collectIdentifiers(left, collectIdentifiers(right, new Set<string>()))];

  if (identifiers.length === 0) {
    return evaluateWhenNode(left, {}) && evaluateWhenNode(right, {});
  }
  if (identifiers.length > MAX_CONFLICT_IDENTIFIER_ENUMERATION) {
    return true;
  }

  const assignments = 1 << identifiers.length;
  for (let mask = 0; mask < assignments; mask += 1) {
    const context: Record<string, boolean> = {};
    for (const [index, identifier] of identifiers.entries()) {
      context[identifier] = (mask & (1 << index)) !== 0;
    }
    if (evaluateWhenNode(left, context) && evaluateWhenNode(right, context)) {
      return true;
    }
  }

  return false;
}

export function findKeybindingConflicts(
  keybindings: ResolvedKeybindingsConfig,
): ReadonlyArray<KeybindingConflict> {
  const conflicts: KeybindingConflict[] = [];

  for (let shadowedIndex = 0; shadowedIndex < keybindings.length; shadowedIndex += 1) {
    const shadowed = keybindings[shadowedIndex];
    if (!shadowed) continue;

    for (let winnerIndex = shadowedIndex + 1; winnerIndex < keybindings.length; winnerIndex += 1) {
      const winner = keybindings[winnerIndex];
      if (!winner || winner.command === shadowed.command) continue;
      if (shortcutSignature(winner.shortcut) !== shortcutSignature(shadowed.shortcut)) continue;
      if (!doWhenClausesOverlap(winner.whenAst, shadowed.whenAst)) continue;
      conflicts.push({
        shortcut: winner.shortcut,
        shadowed,
        winner,
      });
    }
  }

  return conflicts;
}

export function findConflictsForCandidateKeybinding(
  keybindings: ResolvedKeybindingsConfig,
  candidate: {
    readonly command: KeybindingCommand;
    readonly shortcut: KeybindingShortcut;
    readonly whenAst?: KeybindingWhenNode | undefined;
  },
  options?: {
    readonly ignoreCommands?: Iterable<KeybindingCommand>;
  },
): ReadonlyArray<ResolvedKeybindingRule> {
  const ignoredCommands = new Set(options?.ignoreCommands ?? []);
  const conflicts: ResolvedKeybindingRule[] = [];
  const candidateSignature = shortcutSignature(candidate.shortcut);

  for (const binding of keybindings) {
    if (!binding) continue;
    if (binding.command === candidate.command || ignoredCommands.has(binding.command)) continue;
    if (shortcutSignature(binding.shortcut) !== candidateSignature) continue;
    if (!doWhenClausesOverlap(binding.whenAst, candidate.whenAst)) continue;
    conflicts.push(binding);
  }

  return conflicts;
}

export function formatKeybindingCommandLabel(
  command: KeybindingCommand,
  scripts: ReadonlyArray<ProjectScript> = [],
): string {
  const scriptId = projectScriptIdFromCommand(command);
  if (scriptId) {
    const matchingScripts = scripts.filter((script) => script.id === scriptId);
    const distinctNames = [
      ...new Set(matchingScripts.map((script) => script.name.trim()).filter(Boolean)),
    ];

    if (distinctNames.length === 1) {
      return `Action: ${distinctNames[0]}`;
    }

    return `Action: ${scriptId} (unbound)`;
  }

  if (!STATIC_KEYBINDING_COMMAND_SET.has(command)) {
    return command;
  }

  const staticCommand = command as StaticKeybindingCommand;
  switch (staticCommand) {
    case "workspace.focusNext":
      return "Focus next workspace area";
    case "workspace.focusPrevious":
      return "Focus previous workspace area";
    case "thread.stop":
      return "Stop active turn";
    case "thread.regenerateTitle":
      return "Regenerate thread title";
    case "thread.toggleSettled":
      return "Toggle thread settlement";
    case "thread.togglePin":
      return "Pin or unpin thread";
    case "project.togglePin":
      return "Pin or unpin project";
    case "thread.copyReference":
      return "Copy thread reference";
    case "thread.undo":
      return "Undo thread action";
    case "navigation.back":
      return "Navigate back";
    case "navigation.forward":
      return "Navigate forward";
    case "chat.pageUp":
      return "Page chat up";
    case "chat.pageDown":
      return "Page chat down";
    case "chat.newBackground":
      return "Send new thread in background";
    case "chat.sendAndNew":
      return "Send and open a new thread";
    case "rightPanel.tabMenu":
      return "Switch right panel tab";
    case "rightPanel.reopenClosed":
      return "Reopen closed right panel tab";
    case "rightPanel.closeTab":
      return "Close active right panel tab";
    case "composer.effortUp":
      return "Increase reasoning effort";
    case "composer.effortDown":
      return "Decrease reasoning effort";
    case "composer.effort":
      return "Choose effort";
    case "composer.runtimeMode":
      return "Choose permissions";
    case "composer.envMode":
      return "Choose workspace mode";
    case "composer.branch":
      return "Choose branch";
    case "composer.interactionMode":
      return "Toggle Plan mode";
    case "modelPicker.previousProvider":
      return "Previous provider";
    case "modelPicker.nextProvider":
      return "Next provider";
    case "prHub.copyNumber":
      return "Copy PR number";
    case "upstream.next":
      return "Next upstream topic";
    case "upstream.previous":
      return "Previous upstream topic";
    case "upstream.toggleSelect":
      return "Select upstream topic";
    case "upstream.selectAll":
      return "Select all upstream topics";
    case "upstream.acceptSuggestion":
      return "Accept triage suggestion";
    case "upstream.port":
      return "Mark ready to port";
    case "upstream.skip":
      return "Skip topic";
    case "upstream.watch":
      return "Watch topic";
    case "upstream.decline":
      return "Decline topic";
    case "upstream.reopen":
      return "Reopen topic";
    case "upstream.openDetail":
      return "Open topic details";
    case "upstream.openUpstreamPr":
      return "Open upstream PR";
    case "upstream.startPort":
      return "Start port";
    case "upstream.equivalent":
      return "Record topic as already in f5";
    case "upstream.extendNext":
      return "Extend selection down";
    case "upstream.extendPrevious":
      return "Extend selection up";
    case "upstream.clearSelection":
      return "Clear upstream selection";
    case "upstream.nextList":
      return "Next upstream list";
    case "upstream.previousList":
      return "Previous upstream list";
    case "upstream.focusSearch":
      return "Search upstream topics";
    case "upstream.undo":
      return "Undo upstream decision";

    case "sidebar.toggle":
      return "Toggle main sidebar";
    case "terminal.toggle":
      return "Toggle terminal";
    case "terminal.split":
      return "Split terminal";
    case "terminal.new":
      return "New terminal";
    case "terminal.close":
      return "Close terminal";
    case "diff.toggle":
      return "Toggle diff panel";
    case "agents.toggle":
      return "Toggle Agents panel";
    case "chat.new":
      return "New thread";
    case "chat.newLocal":
      return "Reuse project draft";
    case "chat.newScratch":
      return "New thread without a project";
    case "workflow.new":
      return "New workflow";
    case "chat.scrollToBottom":
      return "Scroll to bottom";
    case "chat.find":
      return "Find in thread";
    case "timeline.nextIssue":
      return "Jump to next work log issue";
    case "timeline.previousIssue":
      return "Jump to previous work log issue";
    case "chat.queueTurn":
      return "Queue turn at end";
    case "chat.queueTurnNext":
      return "Queue turn next";
    case "composer.stash":
      return "Stash prompt";
    case "dialog.primaryAction":
      return "Dialog primary action";
    case "editor.openFavorite":
      return "Open in preferred editor";
    case "thread.switchRecentNext":
      return "Next recent thread";
    case "thread.switchRecentPrevious":
      return "Previous recent thread";
    case "model.switchRecent":
      return "Switch recent model";
    case "model.favorite.next":
      return "Next favorite model";
    case "model.favorite.previous":
      return "Previous favorite model";
    case "model.favorite.1":
      return "Use favorite model 1";
    case "model.favorite.2":
      return "Use favorite model 2";
    case "model.favorite.3":
      return "Use favorite model 3";
    case "model.favorite.4":
      return "Use favorite model 4";
    case "model.favorite.5":
      return "Use favorite model 5";
    case "model.favorite.6":
      return "Use favorite model 6";
    case "model.favorite.7":
      return "Use favorite model 7";
    case "model.favorite.8":
      return "Use favorite model 8";
    case "model.favorite.9":
      return "Use favorite model 9";
    case "model.favorite.saveCurrent":
      return "Save current model and effort as favorite";
    case "prHub.open":
      return "Open Pull Requests";
    case "home.open":
      return "Open Home";
    case "notifications.toggle":
      return "Show notifications";
    case "palette.files":
      return "Search project files";
    case "projectContentSearch.toggle":
      return "Search project content";
    case "modelPicker.toggle":
      return "Toggle model picker";
    case "modelPicker.jump.1":
      return "Pick model 1";
    case "modelPicker.jump.2":
      return "Pick model 2";
    case "modelPicker.jump.3":
      return "Pick model 3";
    case "modelPicker.jump.4":
      return "Pick model 4";
    case "modelPicker.jump.5":
      return "Pick model 5";
    case "modelPicker.jump.6":
      return "Pick model 6";
    case "modelPicker.jump.7":
      return "Pick model 7";
    case "modelPicker.jump.8":
      return "Pick model 8";
    case "modelPicker.jump.9":
      return "Pick model 9";
    case "chat.steerTurn":
      return "Steer the active turn";
    case "composer.pasteAsText":
      return "Paste as text without folding";
    case "usage.open":
      return "Open Usage";
    case "usage.tokens":
      return "Usage: show tokens";
    case "usage.cost":
      return "Usage: show cost";
    case "usage.turns":
      return "Usage: show recorded turns";
    case "usage.limits":
      return "Usage: show limits";
    case "usage.pricing":
      return "Usage: show pricing";
    case "usage.period.day":
      return "Usage: past 24 hours";
    case "usage.period.week":
      return "Usage: past 7 days";
    case "usage.period.month":
      return "Usage: past 30 days";
    case "usage.period.quarter":
      return "Usage: past 90 days";
    case "commandPalette.toggle":
      return "Toggle command palette";
    case "help.shortcuts":
      return "Show keyboard shortcuts";
    default: {
      const _exhaustive: never = staticCommand;
      return _exhaustive;
    }
  }
}
