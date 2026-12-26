import { Schema } from "effect";
import { ForwardCompatibleArray, TrimmedString } from "./baseSchemas";

export const MAX_KEYBINDING_VALUE_LENGTH = 64;
export const MAX_KEYBINDING_WHEN_LENGTH = 256;
export const MAX_WHEN_EXPRESSION_DEPTH = 64;
export const MAX_SCRIPT_ID_LENGTH = 24;
export const MAX_KEYBINDINGS_COUNT = 256;

export const MODEL_PICKER_JUMP_KEYBINDING_COMMANDS = [
  "modelPicker.jump.1",
  "modelPicker.jump.2",
  "modelPicker.jump.3",
  "modelPicker.jump.4",
  "modelPicker.jump.5",
  "modelPicker.jump.6",
  "modelPicker.jump.7",
  "modelPicker.jump.8",
  "modelPicker.jump.9",
] as const;
export type ModelPickerJumpKeybindingCommand =
  (typeof MODEL_PICKER_JUMP_KEYBINDING_COMMANDS)[number];

export const MODEL_PICKER_KEYBINDING_COMMANDS = [
  "modelPicker.toggle",
  ...MODEL_PICKER_JUMP_KEYBINDING_COMMANDS,
] as const;
export type ModelPickerKeybindingCommand = (typeof MODEL_PICKER_KEYBINDING_COMMANDS)[number];

/** Apply favorite preset N (model plus optional pinned effort) without opening the picker. */
export const MODEL_FAVORITE_JUMP_KEYBINDING_COMMANDS = [
  "model.favorite.1",
  "model.favorite.2",
  "model.favorite.3",
  "model.favorite.4",
  "model.favorite.5",
  "model.favorite.6",
  "model.favorite.7",
  "model.favorite.8",
  "model.favorite.9",
] as const;
export type ModelFavoriteJumpKeybindingCommand =
  (typeof MODEL_FAVORITE_JUMP_KEYBINDING_COMMANDS)[number];

export const MODEL_FAVORITE_KEYBINDING_COMMANDS = [
  "model.favorite.next",
  "model.favorite.previous",
  ...MODEL_FAVORITE_JUMP_KEYBINDING_COMMANDS,
  "model.favorite.saveCurrent",
] as const;
export type ModelFavoriteKeybindingCommand = (typeof MODEL_FAVORITE_KEYBINDING_COMMANDS)[number];

/** Upstream page list commands, in the order of their default keys. */
export const UPSTREAM_KEYBINDING_COMMANDS = [
  "upstream.next",
  "upstream.previous",
  "upstream.toggleSelect",
  "upstream.selectAll",
  "upstream.acceptSuggestion",
  "upstream.port",
  "upstream.skip",
  "upstream.watch",
  "upstream.decline",
  "upstream.reopen",
  "upstream.openDetail",
  "upstream.openUpstreamPr",
  "upstream.startPort",
  "upstream.equivalent",
  "upstream.extendNext",
  "upstream.extendPrevious",
  "upstream.clearSelection",
  "upstream.nextList",
  "upstream.previousList",
  "upstream.focusSearch",
  "upstream.undo",
] as const;
export type UpstreamKeybindingCommand = (typeof UPSTREAM_KEYBINDING_COMMANDS)[number];

export const STATIC_KEYBINDING_COMMANDS = [
  "workspace.focusNext",
  "workspace.focusPrevious",
  "thread.stop",
  "thread.regenerateTitle",
  "thread.togglePin",
  "project.togglePin",
  "thread.toggleSettled",
  "thread.copyReference",
  "thread.undo",
  "navigation.back",
  "navigation.forward",
  "chat.pageUp",
  "chat.pageDown",
  "chat.newBackground",
  "chat.sendAndNew",
  "rightPanel.closeTab",
  "rightPanel.tabMenu",
  "rightPanel.reopenClosed",
  "composer.effort",
  "composer.effortUp",
  "composer.effortDown",
  "composer.runtimeMode",
  "composer.envMode",
  "composer.branch",
  "composer.interactionMode",
  "modelPicker.previousProvider",
  "modelPicker.nextProvider",
  "prHub.copyNumber",
  ...UPSTREAM_KEYBINDING_COMMANDS,
  "sidebar.toggle",
  "terminal.toggle",
  "terminal.split",
  "terminal.new",
  "terminal.close",
  "diff.toggle",
  "agents.toggle",
  "chat.new",
  "chat.newLocal",
  "chat.newScratch",
  "workflow.new",
  "chat.scrollToBottom",
  "chat.find",
  "timeline.nextIssue",
  "timeline.previousIssue",
  "chat.queueTurn",
  "chat.steerTurn",
  "chat.queueTurnNext",
  "composer.stash",
  "composer.pasteAsText",
  "dialog.primaryAction",
  "editor.openFavorite",
  "thread.switchRecentNext",
  "thread.switchRecentPrevious",
  "model.switchRecent",
  ...MODEL_FAVORITE_KEYBINDING_COMMANDS,
  "prHub.open",
  "home.open",
  "notifications.toggle",
  "palette.files",
  "projectContentSearch.toggle",
  ...MODEL_PICKER_KEYBINDING_COMMANDS,
  "usage.open",
  "usage.tokens",
  "usage.cost",
  "usage.turns",
  "usage.limits",
  "usage.pricing",
  "usage.period.day",
  "usage.period.week",
  "usage.period.month",
  "usage.period.quarter",
  "commandPalette.toggle",
  "help.shortcuts",
] as const;

export const SCRIPT_RUN_COMMAND_PATTERN = Schema.TemplateLiteral([
  Schema.Literal("script."),
  Schema.NonEmptyString.check(
    Schema.isMaxLength(MAX_SCRIPT_ID_LENGTH),
    Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/),
  ),
  Schema.Literal(".run"),
]);

export const KeybindingCommand = Schema.Union([
  Schema.Literals(STATIC_KEYBINDING_COMMANDS),
  SCRIPT_RUN_COMMAND_PATTERN,
]);
export type KeybindingCommand = typeof KeybindingCommand.Type;

const KeybindingValue = TrimmedString.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_KEYBINDING_VALUE_LENGTH),
);

const KeybindingWhen = TrimmedString.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_KEYBINDING_WHEN_LENGTH),
);
export const KeybindingRule = Schema.Struct({
  key: KeybindingValue,
  command: KeybindingCommand,
  when: Schema.optional(KeybindingWhen),
});
export type KeybindingRule = typeof KeybindingRule.Type;

export const KeybindingsConfig = Schema.Array(KeybindingRule).check(
  Schema.isMaxLength(MAX_KEYBINDINGS_COUNT),
);
export type KeybindingsConfig = typeof KeybindingsConfig.Type;

/**
 * Server->client view of the user's customized rules. A newer server may have
 * accepted rules whose command this build does not know; decoding drops them
 * instead of failing the payload. Input and persistence keep the strict
 * `KeybindingsConfig`.
 */
export const ForwardCompatibleKeybindingsConfig = ForwardCompatibleArray(KeybindingRule, {
  maxItems: MAX_KEYBINDINGS_COUNT,
});

export const KeybindingShortcut = Schema.Struct({
  key: KeybindingValue,
  metaKey: Schema.Boolean,
  ctrlKey: Schema.Boolean,
  shiftKey: Schema.Boolean,
  altKey: Schema.Boolean,
  modKey: Schema.Boolean,
});
export type KeybindingShortcut = typeof KeybindingShortcut.Type;

export const KeybindingWhenNode: Schema.Codec<KeybindingWhenNode> = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("identifier"),
    name: Schema.NonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal("not"),
    node: Schema.suspend((): Schema.Codec<KeybindingWhenNode> => KeybindingWhenNode),
  }),
  Schema.Struct({
    type: Schema.Literal("and"),
    left: Schema.suspend((): Schema.Codec<KeybindingWhenNode> => KeybindingWhenNode),
    right: Schema.suspend((): Schema.Codec<KeybindingWhenNode> => KeybindingWhenNode),
  }),
  Schema.Struct({
    type: Schema.Literal("or"),
    left: Schema.suspend((): Schema.Codec<KeybindingWhenNode> => KeybindingWhenNode),
    right: Schema.suspend((): Schema.Codec<KeybindingWhenNode> => KeybindingWhenNode),
  }),
]);
export type KeybindingWhenNode =
  | { type: "identifier"; name: string }
  | { type: "not"; node: KeybindingWhenNode }
  | { type: "and"; left: KeybindingWhenNode; right: KeybindingWhenNode }
  | { type: "or"; left: KeybindingWhenNode; right: KeybindingWhenNode };

export const ResolvedKeybindingRule = Schema.Struct({
  command: KeybindingCommand,
  shortcut: KeybindingShortcut,
  whenAst: Schema.optional(KeybindingWhenNode),
}).annotate({ parseOptions: { onExcessProperty: "ignore" } });
export type ResolvedKeybindingRule = typeof ResolvedKeybindingRule.Type;

/**
 * The command set grows over time, so a client may receive rules it cannot
 * represent (a command or `when` node added after that client shipped).
 * Decoding drops those rules instead of failing the whole payload: a
 * shortcut the client couldn't dispatch is not worth losing the config over.
 */
export const ResolvedKeybindingsConfig = ForwardCompatibleArray(ResolvedKeybindingRule, {
  maxItems: MAX_KEYBINDINGS_COUNT,
});
export type ResolvedKeybindingsConfig = typeof ResolvedKeybindingsConfig.Type;
