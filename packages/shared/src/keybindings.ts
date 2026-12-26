import {
  type KeybindingCommand,
  type KeybindingRule,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  MAX_KEYBINDINGS_COUNT,
  MAX_WHEN_EXPRESSION_DEPTH,
  MODEL_FAVORITE_JUMP_KEYBINDING_COMMANDS,
  MODEL_PICKER_JUMP_KEYBINDING_COMMANDS,
  type ResolvedKeybindingRule,
  type ResolvedKeybindingsConfig,
  UPSTREAM_KEYBINDING_COMMANDS,
} from "@t3tools/contracts";

type WhenToken =
  | { type: "identifier"; value: string }
  | { type: "not" }
  | { type: "and" }
  | { type: "or" }
  | { type: "lparen" }
  | { type: "rparen" };

/** Upstream page list shortcuts; the list container provides `upstreamListFocus`. */
const UPSTREAM_LIST_WHEN = "upstreamListFocus && !editableFocus && !dialogFocus";
/** Default keys for `UPSTREAM_KEYBINDING_COMMANDS`, index for index. */
const UPSTREAM_DEFAULT_KEYS = [
  "j",
  "k",
  "x",
  "shift+a",
  "a",
  "p",
  "s",
  "w",
  "d",
  "u",
  "enter",
  "o",
  "shift+p",
  "e",
  "shift+j",
  "shift+k",
  "escape",
  "]",
  "[",
  "/",
  "z",
] as const satisfies { readonly length: (typeof UPSTREAM_KEYBINDING_COMMANDS)["length"] };

export const DEFAULT_KEYBINDINGS: ReadonlyArray<KeybindingRule> = [
  { key: "f6", command: "workspace.focusNext" },
  { key: "shift+f6", command: "workspace.focusPrevious" },
  // Some browsers keep plain F6 for their own toolbars; mod+F6 reaches the page in all of them.
  { key: "mod+f6", command: "workspace.focusNext" },
  { key: "mod+shift+f6", command: "workspace.focusPrevious" },
  { key: "mod+t", command: "rightPanel.tabMenu", when: "!terminalFocus && !dialogFocus" },
  {
    key: "mod+shift+t",
    command: "rightPanel.reopenClosed",
    when: "!terminalFocus && !dialogFocus",
  },
  { key: "mod+[", command: "navigation.back", when: "!terminalFocus && !dialogFocus" },
  { key: "mod+]", command: "navigation.forward", when: "!terminalFocus && !dialogFocus" },
  {
    key: "mod+z",
    command: "thread.undo",
    when: "threadUndoAvailable && !editableFocus && !dialogFocus",
  },
  {
    key: "pageup",
    command: "chat.pageUp",
    when: "!composerFocus && !terminalFocus && !dialogFocus",
  },
  {
    key: "pagedown",
    command: "chat.pageDown",
    when: "!composerFocus && !terminalFocus && !dialogFocus",
  },
  {
    key: "mod+w",
    command: "rightPanel.closeTab",
    when: "isElectron && !terminalFocus && !dialogFocus",
  },
  {
    key: "mod+shift+e",
    command: "composer.effort",
    when: "isElectron && !terminalFocus && !dialogFocus",
  },
  {
    key: "mod+alt+arrowup",
    command: "composer.effortUp",
    when: "!terminalFocus && !dialogFocus",
  },
  // Outside text fields only, so Option+arrow keeps moving the caret in the composer.
  {
    key: "alt+arrowdown",
    command: "timeline.nextIssue",
    when: "!editableFocus && !terminalFocus && !dialogFocus",
  },
  {
    key: "alt+arrowup",
    command: "timeline.previousIssue",
    when: "!editableFocus && !terminalFocus && !dialogFocus",
  },
  {
    key: "mod+alt+arrowdown",
    command: "composer.effortDown",
    when: "!terminalFocus && !dialogFocus",
  },
  {
    key: "mod+shift+a",
    command: "composer.runtimeMode",
    when: "isElectron && !terminalFocus && !dialogFocus",
  },
  {
    key: "mod+shift+x",
    command: "composer.envMode",
    when: "isElectron && !terminalFocus && !dialogFocus",
  },
  {
    key: "mod+shift+g",
    command: "composer.branch",
    when: "isElectron && !terminalFocus && !dialogFocus",
  },
  {
    key: "mod+shift+u",
    command: "composer.interactionMode",
    when: "isElectron && !terminalFocus && !dialogFocus",
  },
  { key: "mod+shift+arrowup", command: "modelPicker.previousProvider", when: "modelPickerOpen" },
  { key: "mod+shift+arrowdown", command: "modelPicker.nextProvider", when: "modelPickerOpen" },
  {
    key: "mod+shift+k",
    command: "prHub.copyNumber",
    when: "isElectron && !terminalFocus && !dialogFocus",
  },
  {
    key: "mod+b",
    command: "sidebar.toggle",
    when: "!terminalFocus && !dialogFocus",
  },
  { key: "mod+j", command: "terminal.toggle" },
  { key: "mod+d", command: "terminal.split", when: "terminalFocus" },
  { key: "mod+n", command: "terminal.new", when: "terminalFocus" },
  { key: "mod+w", command: "terminal.close", when: "terminalFocus" },
  { key: "mod+d", command: "diff.toggle", when: "!terminalFocus" },
  { key: "mod+shift+b", command: "agents.toggle", when: "!terminalFocus && !dialogFocus" },
  { key: "mod+n", command: "chat.new", when: "!terminalFocus" },
  { key: "mod+shift+n", command: "workflow.new", when: "!terminalFocus" },
  { key: "mod+enter", command: "chat.scrollToBottom", when: "!dialogFocus" },
  { key: "mod+f", command: "chat.find", when: "!terminalFocus && !dialogFocus" },
  { key: "mod+shift+enter", command: "chat.queueTurn", when: "!dialogFocus" },
  {
    key: "mod+alt+enter",
    command: "chat.sendAndNew",
    when: "composerFocus && !newThreadComposer && !terminalFocus && !dialogFocus",
  },
  { key: "alt+enter", command: "chat.queueTurnNext", when: "!dialogFocus" },
  {
    key: "mod+shift+v",
    command: "composer.pasteAsText",
    when: "isElectron && composerFocus && !dialogFocus",
  },
  { key: "mod+s", command: "composer.stash", when: "composerFocus && !dialogFocus" },
  { key: "mod+enter", command: "dialog.primaryAction", when: "dialogFocus" },
  { key: "mod+o", command: "editor.openFavorite" },
  { key: "ctrl+tab", command: "thread.switchRecentNext" },
  { key: "ctrl+shift+tab", command: "thread.switchRecentPrevious" },
  { key: "alt+tab", command: "model.switchRecent" },
  {
    key: "mod+alt+arrowright",
    command: "model.favorite.next",
    when: "!terminalFocus && !dialogFocus",
  },
  {
    key: "mod+alt+arrowleft",
    command: "model.favorite.previous",
    when: "!terminalFocus && !dialogFocus",
  },
  // Literal ctrl on every platform: macOS keeps cmd+N for the open picker's row
  // jumps. Elsewhere ctrl+N is that same key, so the picker owns it while open.
  // Browsers reserve ctrl+1..9 for tab switching, hence desktop-only.
  ...MODEL_FAVORITE_JUMP_KEYBINDING_COMMANDS.map((command, index) => ({
    key: `ctrl+${index + 1}`,
    command,
    when: "isElectron && !terminalFocus && !dialogFocus && !modelPickerOpen",
  })),
  { key: "mod+shift+p", command: "prHub.open", when: "!terminalFocus" },
  { key: "mod+shift+h", command: "home.open", when: "!terminalFocus" },
  // Not mod+shift+i: on Windows and Linux that chord opens DevTools in Electron and Chromium.
  { key: "mod+shift+l", command: "notifications.toggle", when: "!terminalFocus" },
  { key: "mod+p", command: "palette.files", when: "!terminalFocus" },
  { key: "mod+shift+f", command: "projectContentSearch.toggle", when: "!terminalFocus" },
  { key: "mod+shift+m", command: "modelPicker.toggle", when: "!terminalFocus" },
  ...MODEL_PICKER_JUMP_KEYBINDING_COMMANDS.map((command, index) => ({
    key: `mod+${index + 1}`,
    command,
    when: "modelPickerOpen",
  })),
  { key: "mod+k", command: "commandPalette.toggle", when: "!terminalFocus" },
  { key: "mod+/", command: "help.shortcuts", when: "!terminalFocus" },
  { key: "mod+u", command: "usage.open", when: "!terminalFocus" },
  // Usage page keys; the page ignores them while typing or in a popup.
  { key: "t", command: "usage.tokens", when: "usagePageOpen" },
  { key: "c", command: "usage.cost", when: "usagePageOpen" },
  { key: "r", command: "usage.turns", when: "usagePageOpen" },
  { key: "l", command: "usage.limits", when: "usagePageOpen" },
  { key: "p", command: "usage.pricing", when: "usagePageOpen" },
  { key: "1", command: "usage.period.day", when: "usagePageOpen" },
  { key: "2", command: "usage.period.week", when: "usagePageOpen" },
  { key: "3", command: "usage.period.month", when: "usagePageOpen" },
  { key: "4", command: "usage.period.quarter", when: "usagePageOpen" },
  { key: "mod+enter", command: "chat.newBackground", when: "newThreadComposer && !dialogFocus" },
  ...UPSTREAM_KEYBINDING_COMMANDS.map((command, index) => ({
    key: UPSTREAM_DEFAULT_KEYS[index]!,
    command,
    when: UPSTREAM_LIST_WHEN,
  })),
];

export const OBSOLETE_DEFAULT_KEYBINDINGS: ReadonlyArray<KeybindingRule> = [
  { key: "mod+shift+o", command: "chat.new", when: "!terminalFocus" },
  { key: "mod+shift+n", command: "chat.newLocal", when: "!terminalFocus" },
];

function normalizeKeyToken(token: string): string {
  if (token === "space") return " ";
  if (token === "esc") return "escape";
  return token;
}

export function parseKeybindingShortcut(value: string): KeybindingShortcut | null {
  const rawTokens = value
    .toLowerCase()
    .split("+")
    .map((token) => token.trim());
  const tokens = [...rawTokens];
  let trailingEmptyCount = 0;
  while (tokens[tokens.length - 1] === "") {
    trailingEmptyCount += 1;
    tokens.pop();
  }
  if (trailingEmptyCount > 0) {
    tokens.push("+");
  }
  if (tokens.some((token) => token.length === 0)) {
    return null;
  }
  if (tokens.length === 0) return null;

  let key: string | null = null;
  let metaKey = false;
  let ctrlKey = false;
  let shiftKey = false;
  let altKey = false;
  let modKey = false;

  for (const token of tokens) {
    switch (token) {
      case "cmd":
      case "meta":
        metaKey = true;
        break;
      case "ctrl":
      case "control":
        ctrlKey = true;
        break;
      case "shift":
        shiftKey = true;
        break;
      case "alt":
      case "option":
        altKey = true;
        break;
      case "mod":
        modKey = true;
        break;
      default: {
        if (key !== null) return null;
        key = normalizeKeyToken(token);
      }
    }
  }

  if (key === null) return null;
  return {
    key,
    metaKey,
    ctrlKey,
    shiftKey,
    altKey,
    modKey,
  };
}

export function encodeKeybindingShortcut(shortcut: KeybindingShortcut): string | null {
  const modifiers: string[] = [];
  if (shortcut.modKey) modifiers.push("mod");
  if (shortcut.metaKey) modifiers.push("meta");
  if (shortcut.ctrlKey) modifiers.push("ctrl");
  if (shortcut.altKey) modifiers.push("alt");
  if (shortcut.shiftKey) modifiers.push("shift");
  if (!shortcut.key) return null;
  if (shortcut.key !== "+" && shortcut.key.includes("+")) return null;
  const key = shortcut.key === " " ? "space" : shortcut.key;
  return [...modifiers, key].join("+");
}

function tokenizeWhenExpression(expression: string): WhenToken[] | null {
  const tokens: WhenToken[] = [];
  let index = 0;

  while (index < expression.length) {
    const current = expression[index];
    if (!current) break;

    if (/\s/.test(current)) {
      index += 1;
      continue;
    }
    if (expression.startsWith("&&", index)) {
      tokens.push({ type: "and" });
      index += 2;
      continue;
    }
    if (expression.startsWith("||", index)) {
      tokens.push({ type: "or" });
      index += 2;
      continue;
    }
    if (current === "!") {
      tokens.push({ type: "not" });
      index += 1;
      continue;
    }
    if (current === "(") {
      tokens.push({ type: "lparen" });
      index += 1;
      continue;
    }
    if (current === ")") {
      tokens.push({ type: "rparen" });
      index += 1;
      continue;
    }

    const identifier = /^[A-Za-z_][A-Za-z0-9_.-]*/.exec(expression.slice(index));
    if (!identifier) {
      return null;
    }
    tokens.push({ type: "identifier", value: identifier[0] });
    index += identifier[0].length;
  }

  return tokens;
}

export function parseWhenAst(expression: string): KeybindingWhenNode | null {
  const tokens = tokenizeWhenExpression(expression);
  if (!tokens || tokens.length === 0) return null;
  let index = 0;

  const parsePrimary = (depth: number): KeybindingWhenNode | null => {
    if (depth > MAX_WHEN_EXPRESSION_DEPTH) {
      return null;
    }
    const token = tokens[index];
    if (!token) return null;

    if (token.type === "identifier") {
      index += 1;
      return { type: "identifier", name: token.value };
    }

    if (token.type === "lparen") {
      index += 1;
      const expressionNode = parseOr(depth + 1);
      const closeToken = tokens[index];
      if (!expressionNode || !closeToken || closeToken.type !== "rparen") {
        return null;
      }
      index += 1;
      return expressionNode;
    }

    return null;
  };

  const parseUnary = (depth: number): KeybindingWhenNode | null => {
    let notCount = 0;
    while (tokens[index]?.type === "not") {
      index += 1;
      notCount += 1;
      if (notCount > MAX_WHEN_EXPRESSION_DEPTH) {
        return null;
      }
    }

    let node = parsePrimary(depth);
    if (!node) return null;

    while (notCount > 0) {
      node = { type: "not", node };
      notCount -= 1;
    }

    return node;
  };

  const parseAnd = (depth: number): KeybindingWhenNode | null => {
    let left = parseUnary(depth);
    if (!left) return null;

    while (tokens[index]?.type === "and") {
      index += 1;
      const right = parseUnary(depth);
      if (!right) return null;
      left = { type: "and", left, right };
    }

    return left;
  };

  const parseOr = (depth: number): KeybindingWhenNode | null => {
    let left = parseAnd(depth);
    if (!left) return null;

    while (tokens[index]?.type === "or") {
      index += 1;
      const right = parseAnd(depth);
      if (!right) return null;
      left = { type: "or", left, right };
    }

    return left;
  };

  const ast = parseOr(0);
  if (!ast || index !== tokens.length) return null;
  return ast;
}

export const parseKeybindingWhenExpression = parseWhenAst;

export function encodeWhenAst(node: KeybindingWhenNode): string {
  switch (node.type) {
    case "identifier":
      return node.name;
    case "not":
      return `!(${encodeWhenAst(node.node)})`;
    case "and":
      return `(${encodeWhenAst(node.left)} && ${encodeWhenAst(node.right)})`;
    case "or":
      return `(${encodeWhenAst(node.left)} || ${encodeWhenAst(node.right)})`;
  }
}

export function compileResolvedKeybindingRule(rule: KeybindingRule): ResolvedKeybindingRule | null {
  const shortcut = parseKeybindingShortcut(rule.key);
  if (!shortcut) return null;

  if (rule.when !== undefined) {
    const whenAst = parseWhenAst(rule.when);
    if (!whenAst) return null;
    return {
      command: rule.command,
      shortcut,
      whenAst,
    };
  }

  return {
    command: rule.command,
    shortcut,
  };
}

export function compileResolvedKeybindingsConfig(
  config: ReadonlyArray<KeybindingRule>,
): ResolvedKeybindingsConfig {
  const compiled: ResolvedKeybindingRule[] = [];
  for (const rule of config) {
    const result = compileResolvedKeybindingRule(rule);
    if (result) {
      compiled.push(result);
    }
  }
  return compiled;
}

export const DEFAULT_RESOLVED_KEYBINDINGS = compileResolvedKeybindingsConfig(DEFAULT_KEYBINDINGS);

export function mergeWithDefaultKeybindings(
  custom: ResolvedKeybindingsConfig,
): ResolvedKeybindingsConfig {
  if (custom.length === 0) {
    return [...DEFAULT_RESOLVED_KEYBINDINGS];
  }

  const unassigned = new Map<KeybindingCommand, KeybindingShortcut[]>();
  const overriddenCommands = new Set<KeybindingCommand>();
  for (const binding of custom) {
    if (binding.whenAst?.type === "identifier" && binding.whenAst.name === "false") {
      const shortcuts = unassigned.get(binding.command) ?? [];
      shortcuts.push(binding.shortcut);
      unassigned.set(binding.command, shortcuts);
    } else {
      overriddenCommands.add(binding.command);
    }
  }
  const retainedDefaults = DEFAULT_RESOLVED_KEYBINDINGS.filter(
    (binding) =>
      !overriddenCommands.has(binding.command) &&
      !unassigned
        .get(binding.command)
        ?.some((shortcut) => shortcutEquals(binding.shortcut, shortcut)),
  );
  const merged = [...retainedDefaults, ...custom];

  if (merged.length <= MAX_KEYBINDINGS_COUNT) {
    return merged;
  }

  return merged.slice(-MAX_KEYBINDINGS_COUNT);
}

export function evaluateWhenNode(
  node: KeybindingWhenNode | undefined,
  context: Record<string, boolean>,
): boolean {
  if (!node) {
    return true;
  }

  switch (node.type) {
    case "identifier":
      if (node.name === "true") return true;
      if (node.name === "false") return false;
      return Boolean(context[node.name]);
    case "not":
      return !evaluateWhenNode(node.node, context);
    case "and":
      return evaluateWhenNode(node.left, context) && evaluateWhenNode(node.right, context);
    case "or":
      return evaluateWhenNode(node.left, context) || evaluateWhenNode(node.right, context);
  }
}

export function shortcutSignature(shortcut: KeybindingShortcut): string {
  return [
    shortcut.modKey ? "1" : "0",
    shortcut.metaKey ? "1" : "0",
    shortcut.ctrlKey ? "1" : "0",
    shortcut.altKey ? "1" : "0",
    shortcut.shiftKey ? "1" : "0",
    shortcut.key,
  ].join(":");
}

export function shortcutEquals(left: KeybindingShortcut, right: KeybindingShortcut): boolean {
  return shortcutSignature(left) === shortcutSignature(right);
}

export function isSameKeybindingRule(left: KeybindingRule, right: KeybindingRule): boolean {
  return (
    left.command === right.command &&
    left.key === right.key &&
    (left.when ?? undefined) === (right.when ?? undefined)
  );
}

export function keybindingShortcutContext(rule: KeybindingRule): string | null {
  const parsed = parseKeybindingShortcut(rule.key);
  if (!parsed) return null;
  const encoded = encodeKeybindingShortcut(parsed);
  if (!encoded) return null;
  const whenAst = rule.when ? parseWhenAst(rule.when) : undefined;
  const whenCanonical = whenAst ? encodeWhenAst(whenAst) : "";
  return `${encoded}\u0000${whenCanonical}`;
}

export function hasSameShortcutContext(left: KeybindingRule, right: KeybindingRule): boolean {
  const leftContext = keybindingShortcutContext(left);
  const rightContext = keybindingShortcutContext(right);
  if (!leftContext || !rightContext) return false;
  return leftContext === rightContext;
}

export function canonicalizeKeybindingTarget(rule: KeybindingRule): {
  readonly command: KeybindingRule["command"];
  readonly shortcut: KeybindingShortcut;
  readonly whenCanonical: string | null;
} | null {
  const shortcut = parseKeybindingShortcut(rule.key);
  if (!shortcut) return null;
  const whenAst = rule.when ? parseWhenAst(rule.when) : undefined;
  if (rule.when && !whenAst) return null;
  return {
    command: rule.command,
    shortcut,
    whenCanonical: whenAst ? encodeWhenAst(whenAst) : null,
  };
}

export function matchesKeybindingTarget(stored: KeybindingRule, target: KeybindingRule): boolean {
  if (stored.command !== target.command) return false;
  const storedCanonical = canonicalizeKeybindingTarget(stored);
  const targetCanonical = canonicalizeKeybindingTarget(target);
  if (!storedCanonical || !targetCanonical) return false;
  return (
    shortcutEquals(storedCanonical.shortcut, targetCanonical.shortcut) &&
    storedCanonical.whenCanonical === targetCanonical.whenCanonical
  );
}

export function hasEquivalentKeybindingRule(
  entries: ReadonlyArray<KeybindingRule>,
  rule: KeybindingRule,
): boolean {
  return entries.some((entry) => matchesKeybindingTarget(entry, rule));
}

function formatShortcutKeyLabel(key: string): string {
  if (key === " ") return "Space";
  if (key.length === 1) return key.toUpperCase();
  if (key === "escape") return "Esc";
  if (key === "arrowup") return "Up";
  if (key === "arrowdown") return "Down";
  if (key === "arrowleft") return "Left";
  if (key === "arrowright") return "Right";
  if (key === "pageup") return "PgUp";
  if (key === "pagedown") return "PgDn";
  return key.slice(0, 1).toUpperCase() + key.slice(1);
}

function isMacPlatform(platform: string): boolean {
  return /mac|iphone|ipad|ipod/i.test(platform);
}

function defaultPlatform(): string {
  return globalThis.navigator?.platform ?? "";
}

export function formatShortcutLabel(
  shortcut: KeybindingShortcut,
  platform = defaultPlatform(),
): string {
  const keyLabel = formatShortcutKeyLabel(shortcut.key);
  const useMetaForMod = isMacPlatform(platform);
  const showMeta = shortcut.metaKey || (shortcut.modKey && useMetaForMod);
  const showCtrl = shortcut.ctrlKey || (shortcut.modKey && !useMetaForMod);
  const showAlt = shortcut.altKey;
  const showShift = shortcut.shiftKey;

  if (useMetaForMod) {
    return `${showCtrl ? "\u2303" : ""}${showAlt ? "\u2325" : ""}${showShift ? "\u21e7" : ""}${showMeta ? "\u2318" : ""}${keyLabel}`;
  }

  const parts: string[] = [];
  if (showCtrl) parts.push("Ctrl");
  if (showAlt) parts.push("Alt");
  if (showShift) parts.push("Shift");
  if (showMeta) parts.push("Meta");
  parts.push(keyLabel);
  return parts.join("+");
}
