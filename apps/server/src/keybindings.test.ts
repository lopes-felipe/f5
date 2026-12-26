import { KeybindingCommand, KeybindingRule, KeybindingsConfig } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { assertFailure } from "@effect/vitest/utils";
import { Effect, Fiber, FileSystem, Layer, Path, PlatformError, Schema, Stream } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { writeFileStringAtomically } from "./atomicWrite.ts";
import { ServerConfig, type ServerConfigShape } from "./config";

import {
  DEFAULT_KEYBINDINGS,
  Keybindings,
  KeybindingsConfigError,
  KeybindingsLive,
  ResolvedKeybindingFromConfig,
  compileResolvedKeybindingRule,
  compileResolvedKeybindingsConfig,
  parseKeybindingShortcut,
} from "./keybindings";

const KeybindingsConfigJson = Schema.fromJsonString(KeybindingsConfig);
const makeKeybindingsLayer = () =>
  KeybindingsLive.pipe(
    Layer.provideMerge(
      Layer.effect(
        ServerConfig,
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { join } = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-server-config-test-" });
          const configPath = join(dir, "keybindings.json");
          return { keybindingsConfigPath: configPath } as ServerConfigShape;
        }),
      ),
    ),
  );

const toDetailResult = <A, R>(effect: Effect.Effect<A, KeybindingsConfigError, R>) =>
  effect.pipe(
    Effect.mapError((error) => error.detail),
    Effect.result,
  );

const writeKeybindingsConfig = (configPath: string, rules: readonly KeybindingRule[]) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const encoded = yield* Schema.encodeEffect(KeybindingsConfigJson)(rules);
    yield* fileSystem.writeFileString(configPath, encoded);
  });

const readKeybindingsConfig = (configPath: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const rawConfig = yield* fileSystem.readFileString(configPath);
    return yield* Schema.decodeUnknownEffect(KeybindingsConfigJson)(rawConfig);
  });

it.layer(NodeServices.layer)("keybindings", (it) => {
  it.effect(
    "preserves linked keybindings and observes an external save immediately after a self-write",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig;
        const service = yield* Keybindings;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "f5-keybindings-dotfiles-" });
        const destination = path.join(directory, "keybindings.json");
        yield* fs.writeFileString(destination, "[]");
        yield* fs.symlink(destination, config.keybindingsConfigPath);
        yield* service.start;
        const changes = yield* Stream.runCollect(service.streamChanges.pipe(Stream.take(2))).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        const local: KeybindingRule = { key: "mod+shift+9", command: "terminal.split" };
        yield* service.upsertKeybindingRule(local);
        const external: KeybindingRule = { key: "mod+shift+8", command: "terminal.split" };
        yield* writeFileStringAtomically({
          filePath: destination,
          contents: JSON.stringify([external]),
        });
        const observed = yield* Fiber.join(changes).pipe(Effect.timeout("2 seconds"));
        assert.deepEqual(
          observed.map((event) => event.customKeybindings),
          [[local], [external]],
        );
        assert.equal(yield* fs.readLink(config.keybindingsConfigPath), destination);
        assert.deepEqual((yield* service.getSnapshot).customKeybindings, [external]);
      }).pipe(Effect.scoped, TestClock.withLive, Effect.provide(makeKeybindingsLayer())),
  );

  it.effect("parses shortcuts including plus key", () =>
    Effect.sync(() => {
      assert.deepEqual(parseKeybindingShortcut("mod+j"), {
        key: "j",
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        modKey: true,
      });
      assert.deepEqual(parseKeybindingShortcut("mod++"), {
        key: "+",
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        modKey: true,
      });
    }),
  );

  it.effect("compiles valid rule with parsed when AST", () =>
    Effect.sync(() => {
      const compiled = compileResolvedKeybindingRule({
        key: "mod+d",
        command: "terminal.split",
        when: "terminalOpen && !terminalFocus",
      });

      assert.deepEqual(compiled, {
        command: "terminal.split",
        shortcut: {
          key: "d",
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          modKey: true,
        },
        whenAst: {
          type: "and",
          left: { type: "identifier", name: "terminalOpen" },
          right: {
            type: "not",
            node: { type: "identifier", name: "terminalFocus" },
          },
        },
      });
    }),
  );

  it.effect("compiles recent thread switching shortcuts", () =>
    Effect.sync(() => {
      assert.deepEqual(
        compileResolvedKeybindingRule({
          key: "ctrl+tab",
          command: "thread.switchRecentNext",
        }),
        {
          command: "thread.switchRecentNext",
          shortcut: {
            key: "tab",
            metaKey: false,
            ctrlKey: true,
            shiftKey: false,
            altKey: false,
            modKey: false,
          },
        },
      );

      assert.deepEqual(
        compileResolvedKeybindingRule({
          key: "ctrl+shift+tab",
          command: "thread.switchRecentPrevious",
        }),
        {
          command: "thread.switchRecentPrevious",
          shortcut: {
            key: "tab",
            metaKey: false,
            ctrlKey: true,
            shiftKey: true,
            altKey: false,
            modKey: false,
          },
        },
      );
    }),
  );

  it.effect("includes recent thread switching defaults", () =>
    Effect.sync(() => {
      assert.isTrue(
        DEFAULT_KEYBINDINGS.some(
          (entry) => entry.key === "ctrl+tab" && entry.command === "thread.switchRecentNext",
        ),
      );
      assert.isTrue(
        DEFAULT_KEYBINDINGS.some(
          (entry) =>
            entry.key === "ctrl+shift+tab" && entry.command === "thread.switchRecentPrevious",
        ),
      );
    }),
  );

  it.effect("includes workflow and scroll defaults without a default chat.newLocal binding", () =>
    Effect.sync(() => {
      assert.isTrue(
        DEFAULT_KEYBINDINGS.some(
          (entry) => entry.key === "mod+shift+n" && entry.command === "workflow.new",
        ),
      );
      assert.isTrue(
        DEFAULT_KEYBINDINGS.some(
          (entry) => entry.key === "mod+enter" && entry.command === "chat.scrollToBottom",
        ),
      );
      assert.isFalse(DEFAULT_KEYBINDINGS.some((entry) => entry.command === "chat.newLocal"));
    }),
  );

  it.effect("includes model picker toggle and jump defaults", () =>
    Effect.sync(() => {
      assert.isTrue(
        DEFAULT_KEYBINDINGS.some(
          (entry) =>
            entry.key === "mod+shift+m" &&
            entry.command === "modelPicker.toggle" &&
            entry.when === "!terminalFocus",
        ),
      );

      for (let index = 1; index <= 9; index += 1) {
        assert.isTrue(
          DEFAULT_KEYBINDINGS.some(
            (entry) =>
              entry.key === `mod+${index}` &&
              entry.command === `modelPicker.jump.${index}` &&
              entry.when === "modelPickerOpen",
          ),
        );
      }
    }),
  );

  it.effect("encodes resolved plus-key shortcuts", () =>
    Effect.gen(function* () {
      const encoded = yield* Schema.encodeEffect(ResolvedKeybindingFromConfig)({
        command: "terminal.toggle",
        shortcut: {
          key: "+",
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          modKey: true,
        },
      });

      assert.equal(encoded.key, "mod++");
      assert.equal(encoded.command, "terminal.toggle");
    }),
  );

  it.effect("rejects invalid rules", () =>
    Effect.sync(() => {
      assert.isNull(
        compileResolvedKeybindingRule({
          key: "mod+shift+d+o",
          command: "terminal.new",
        }),
      );

      assert.isNull(
        compileResolvedKeybindingRule({
          key: "mod+d",
          command: "terminal.split",
          when: "terminalFocus && (",
        }),
      );

      assert.isNull(
        compileResolvedKeybindingRule({
          key: "mod+d",
          command: "terminal.split",
          when: `${"!".repeat(300)}terminalFocus`,
        }),
      );
    }),
  );

  it.effect("creates an empty custom config when the file is missing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig;
      assert.isFalse(yield* fs.exists(keybindingsConfigPath));

      const state = yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
        return yield* keybindings.loadConfigState;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(persisted, []);
      assert.deepEqual(state.customKeybindings, []);
      assert.deepEqual(state.keybindings, compileResolvedKeybindingsConfig(DEFAULT_KEYBINDINGS));
    }).pipe(Effect.provide(makeKeybindingsLayer())),
  );

  it.effect("uses defaults in runtime when config is malformed without overriding file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig;
      yield* fs.writeFileString(keybindingsConfigPath, "{ not-json");

      const configState = yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings;
        return yield* keybindings.loadConfigState;
      });

      assert.deepEqual(
        configState.keybindings,
        compileResolvedKeybindingsConfig(DEFAULT_KEYBINDINGS),
      );
      assert.deepEqual(configState.issues, [
        {
          kind: "keybindings.malformed-config",
          message: configState.issues[0]?.message ?? "",
        },
      ]);
      assert.equal(yield* fs.readFileString(keybindingsConfigPath), "{ not-json");
    }).pipe(Effect.provide(makeKeybindingsLayer())),
  );

  it.effect("ignores invalid entries in runtime and reports them as issues", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig;
      yield* fs.writeFileString(
        keybindingsConfigPath,
        JSON.stringify([
          { key: "mod+j", command: "terminal.toggle" },
          { key: "mod+shift+d+o", command: "terminal.new" },
          { key: "mod+x", command: "invalid.command" },
        ]),
      );

      const configState = yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings;
        return yield* keybindings.loadConfigState;
      });

      assert.isTrue(configState.keybindings.some((entry) => entry.command === "terminal.toggle"));
      assert.isFalse(
        configState.keybindings.some((entry) => String(entry.command) === "invalid.command"),
      );
      assert.deepEqual(configState.issues, [
        {
          kind: "keybindings.invalid-entry",
          index: 1,
          message: configState.issues[0]?.message ?? "",
        },
        {
          kind: "keybindings.invalid-entry",
          index: 2,
          message: configState.issues[1]?.message ?? "",
        },
      ]);
    }).pipe(Effect.provide(makeKeybindingsLayer())),
  );

  it.effect(
    "keeps startup config custom-only without backfilling missing default keybindings",
    () =>
      Effect.gen(function* () {
        const { keybindingsConfigPath } = yield* ServerConfig;
        yield* writeKeybindingsConfig(keybindingsConfigPath, [
          { key: "mod+shift+t", command: "terminal.toggle" },
          { key: "mod+shift+r", command: "script.run-tests.run" },
        ]);

        yield* Effect.gen(function* () {
          const keybindings = yield* Keybindings;
          yield* keybindings.syncDefaultKeybindingsOnStartup;
        });

        const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
        const byCommand = new Map(persisted.map((entry) => [entry.command, entry]));

        const persistedToggle = byCommand.get("terminal.toggle");
        assert.isNotNull(persistedToggle);
        assert.equal(persistedToggle?.key, "mod+shift+t");
        assert.isFalse(
          persisted.some((entry) => entry.command === "terminal.toggle" && entry.key === "mod+j"),
        );
        assert.isTrue(byCommand.has("script.run-tests.run"));
        assert.equal(persisted.length, 2);
      }).pipe(Effect.provide(makeKeybindingsLayer())),
  );

  it.effect(
    "removes legacy persisted defaults on startup without backfilling current defaults",
    () =>
      Effect.gen(function* () {
        const { keybindingsConfigPath } = yield* ServerConfig;
        yield* writeKeybindingsConfig(keybindingsConfigPath, [
          { key: "mod+shift+o", command: "chat.new", when: "!terminalFocus" },
          { key: "mod+shift+n", command: "chat.newLocal", when: "!terminalFocus" },
          { key: "mod+shift+r", command: "script.run-tests.run" },
        ]);

        yield* Effect.gen(function* () {
          const keybindings = yield* Keybindings;
          yield* keybindings.syncDefaultKeybindingsOnStartup;
        });

        const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
        assert.isFalse(
          persisted.some(
            (entry) =>
              entry.key === "mod+shift+o" &&
              entry.command === "chat.new" &&
              entry.when === "!terminalFocus",
          ),
        );
        assert.isFalse(
          persisted.some(
            (entry) =>
              entry.key === "mod+shift+n" &&
              entry.command === "chat.newLocal" &&
              entry.when === "!terminalFocus",
          ),
        );
        assert.deepEqual(persisted, [{ key: "mod+shift+r", command: "script.run-tests.run" }]);

        const state = yield* Effect.gen(function* () {
          const keybindings = yield* Keybindings;
          return yield* keybindings.loadConfigState;
        });
        assert.deepEqual(state.customKeybindings, persisted);
        assert.isTrue(state.keybindings.some((entry) => entry.command === "chat.new"));
        assert.isTrue(state.keybindings.some((entry) => entry.command === "workflow.new"));
      }).pipe(Effect.provide(makeKeybindingsLayer())),
  );

  it.effect("keeps an individual unassignment across startup default cleanup", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig;
      const unassigned = { key: "f6", command: "workspace.focusNext", when: "false" } as const;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [unassigned]);
      const keybindings = yield* Keybindings;
      yield* keybindings.syncDefaultKeybindingsOnStartup;
      assert.deepEqual(yield* readKeybindingsConfig(keybindingsConfigPath), [unassigned]);
      const state = yield* keybindings.loadConfigState;
      const bindings = state.keybindings.filter(({ command }) => command === "workspace.focusNext");
      assert.strictEqual(bindings.length, 2);
      assert.deepEqual(bindings.find(({ shortcut }) => !shortcut.modKey)?.whenAst, {
        type: "identifier",
        name: "false",
      });
      assert.isUndefined(bindings.find(({ shortcut }) => shortcut.modKey)?.whenAst);
    }).pipe(Effect.provide(makeKeybindingsLayer())),
  );

  it.effect("does not persist defaults when a custom shortcut conflicts with a default", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig;
      const custom = [
        { key: "mod+shift+b", command: "script.custom-action.run" },
        { key: "mod+shift+b", command: "script.custom-composer.run", when: "composerFocus" },
      ] as const;
      yield* writeKeybindingsConfig(keybindingsConfigPath, custom);

      const keybindings = yield* Keybindings;
      yield* keybindings.syncDefaultKeybindingsOnStartup;

      assert.deepEqual(yield* readKeybindingsConfig(keybindingsConfigPath), custom);
      const state = yield* keybindings.loadConfigState;
      assert.deepEqual(
        state.keybindings
          .filter(({ shortcut }) => shortcut.key === "b" && shortcut.modKey && shortcut.shiftKey)
          .map(({ command }) => command),
        ["agents.toggle", "script.custom-action.run", "script.custom-composer.run"],
      );
    }).pipe(Effect.provide(makeKeybindingsLayer())),
  );

  it.effect("upserts custom keybindings to configured path", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+j", command: "terminal.toggle" },
      ]);

      const state = yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings;
        return yield* keybindings.upsertKeybindingRule({
          key: "mod+shift+r",
          command: "script.run-tests.run",
        });
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      const persistedView = persisted.map(({ key, command }) => ({ key, command }));

      assert.deepEqual(persistedView, [{ key: "mod+shift+r", command: "script.run-tests.run" }]);
      assert.isTrue(state.keybindings.some((entry) => entry.command === "script.run-tests.run"));
      assert.deepEqual(state.customKeybindings, persisted);
    }).pipe(Effect.provide(makeKeybindingsLayer())),
  );

  it.effect("replaces existing custom keybinding for the same command", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+r", command: "script.run-tests.run" },
      ]);
      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings;
        return yield* keybindings.upsertKeybindingRule({
          key: "mod+shift+r",
          command: "script.run-tests.run",
        });
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      const persistedView = persisted.map(({ key, command }) => ({ key, command }));
      assert.deepEqual(persistedView, [{ key: "mod+shift+r", command: "script.run-tests.run" }]);
    }).pipe(Effect.provide(makeKeybindingsLayer())),
  );

  it.effect("adds duplicate keybindings idempotently and preserves distinct when clauses", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, []);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings;
        yield* keybindings.addKeybindingRule({
          key: "cmd+r",
          command: "script.run-tests.run",
          when: "terminalFocus",
        });
        yield* keybindings.addKeybindingRule({
          key: "meta+r",
          command: "script.run-tests.run",
          when: "(terminalFocus)",
        });
        yield* keybindings.addKeybindingRule({
          key: "mod+r",
          command: "script.run-tests.run",
          when: "!terminalFocus",
        });
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(persisted, [
        { key: "cmd+r", command: "script.run-tests.run", when: "terminalFocus" },
        { key: "mod+r", command: "script.run-tests.run", when: "!terminalFocus" },
      ]);
    }).pipe(Effect.provide(makeKeybindingsLayer())),
  );

  it.effect("updates keybindings in place using canonical target matching", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "cmd+r", command: "script.run-tests.run", when: "a && b" },
        { key: "mod+t", command: "terminal.toggle" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings;
        yield* keybindings.updateKeybindingRule({
          target: { key: "meta+r", command: "script.run-tests.run", when: "(a && b)" },
          rule: { key: "mod+shift+r", command: "script.run-tests.run", when: "a && b" },
        });
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(persisted, [
        { key: "mod+shift+r", command: "script.run-tests.run", when: "a && b" },
        { key: "mod+t", command: "terminal.toggle" },
      ]);
    }).pipe(Effect.provide(makeKeybindingsLayer())),
  );

  it.effect("updates coalesce duplicate equivalent rules", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+r", command: "script.run-tests.run" },
        { key: "mod+t", command: "terminal.toggle" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings;
        yield* keybindings.updateKeybindingRule({
          target: { key: "mod+t", command: "terminal.toggle" },
          rule: { key: "mod+r", command: "script.run-tests.run" },
        });
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(persisted, [{ key: "mod+r", command: "script.run-tests.run" }]);
    }).pipe(Effect.provide(makeKeybindingsLayer())),
  );

  it.effect("preserves unreadable rules and reports their current positions after edits", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig;
      yield* fs.writeFileString(
        keybindingsConfigPath,
        JSON.stringify([
          { key: "mod+r", command: "script.run-tests.run" },
          { key: "mod+shift+d+o", command: "terminal.new" },
          { key: "mod+k", command: "future.command", extra: { keep: true } },
        ]),
      );

      const states = yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings;
        const added = yield* keybindings.addKeybindingRule({
          key: "mod+t",
          command: "terminal.toggle",
        });
        const updated = yield* keybindings.updateKeybindingRule({
          target: { key: "mod+t", command: "terminal.toggle" },
          rule: { key: "mod+shift+t", command: "terminal.toggle" },
        });
        const removed = yield* keybindings.removeKeybindingRule({
          target: { key: "mod+shift+t", command: "terminal.toggle" },
        });
        const upserted = yield* keybindings.upsertKeybindingRule({
          key: "mod+shift+r",
          command: "script.run-tests.run",
        });
        assert.deepEqual(JSON.parse(yield* fs.readFileString(keybindingsConfigPath)), [
          { key: "mod+shift+d+o", command: "terminal.new" },
          { key: "mod+k", command: "future.command", extra: { keep: true } },
          { key: "mod+shift+r", command: "script.run-tests.run" },
        ]);
        const reset = yield* keybindings.resetKeybindingRules;
        return [added, updated, removed, upserted, reset] as const;
      });

      assert.deepEqual(
        states.map(({ issues }) =>
          issues.map((issue) => issue.kind === "keybindings.invalid-entry" && issue.index),
        ),
        [[1, 2], [1, 2], [1, 2], [0, 1], []],
      );
      assert.deepEqual(JSON.parse(yield* fs.readFileString(keybindingsConfigPath)), []);
    }).pipe(Effect.provide(makeKeybindingsLayer())),
  );

  it.effect("fails update when the target is missing", () =>
    Effect.gen(function* () {
      const result = yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings;
        return yield* keybindings.updateKeybindingRule({
          target: { key: "mod+x", command: "script.missing.run" },
          rule: { key: "mod+y", command: "script.missing.run" },
        });
      }).pipe(Effect.result);

      assert.isTrue(result._tag === "Failure");
    }).pipe(Effect.provide(makeKeybindingsLayer())),
  );

  it.effect("removes keybindings idempotently and resets custom config", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+r", command: "script.run-tests.run" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings;
        yield* keybindings.removeKeybindingRule({
          target: { key: "mod+r", command: "script.run-tests.run" },
        });
        yield* keybindings.removeKeybindingRule({
          target: { key: "mod+r", command: "script.run-tests.run" },
        });
        yield* keybindings.addKeybindingRule({
          key: "mod+t",
          command: "terminal.toggle",
        });
        yield* keybindings.resetKeybindingRules;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(persisted, []);
    }).pipe(Effect.provide(makeKeybindingsLayer())),
  );

  it.effect("refuses to overwrite malformed keybindings config", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig;
      yield* fs.writeFileString(keybindingsConfigPath, "{ not-json");

      const result = yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings;
        return yield* keybindings.upsertKeybindingRule({
          key: "mod+shift+r",
          command: "script.run-tests.run",
        });
      }).pipe(toDetailResult);
      assertFailure(result, "expected JSON array");

      const persistedRaw = yield* fs.readFileString(keybindingsConfigPath);
      assert.equal(persistedRaw, "{ not-json");
    }).pipe(Effect.provide(makeKeybindingsLayer())),
  );

  it.effect("reports non-array config parse errors without duplicate prefix", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig;
      yield* fs.writeFileString(
        keybindingsConfigPath,
        '{"key":"mod+j","command":"terminal.toggle"}',
      );

      const firstResult = yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings;
        return yield* keybindings.upsertKeybindingRule({
          key: "mod+shift+r",
          command: "script.run-tests.run",
        });
      }).pipe(toDetailResult);
      assertFailure(firstResult, "expected JSON array");

      const secondResult = yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings;
        return yield* keybindings.upsertKeybindingRule({
          key: "mod+shift+r",
          command: "script.run-tests.run",
        });
      }).pipe(toDetailResult);
      assertFailure(secondResult, "expected JSON array");
    }).pipe(Effect.provide(makeKeybindingsLayer())),
  );

  it.effect("fails when config directory is not writable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+j", command: "terminal.toggle" },
      ]);

      const result = yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings;
        return yield* keybindings.upsertKeybindingRule({
          key: "mod+shift+r",
          command: "script.run-tests.run",
        });
      }).pipe(
        Effect.provide(Layer.fresh(KeybindingsLive)),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          open: (path) =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "open",
                pathOrDescriptor: path,
                description: "Test directory is not writable",
              }),
            ),
        }),
        toDetailResult,
      );
      assertFailure(result, "failed to write keybindings config");

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      const persistedView = persisted.map(({ key, command }) => ({ key, command }));
      assert.deepEqual(persistedView, [{ key: "mod+j", command: "terminal.toggle" }]);
    }).pipe(Effect.provide(makeKeybindingsLayer())),
  );

  it.effect("caches loaded resolved config across repeated reads", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+j", command: "terminal.toggle" },
      ]);

      const [first, second] = yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings;
        const firstLoad = (yield* keybindings.loadConfigState).keybindings;
        const secondLoad = (yield* keybindings.loadConfigState).keybindings;
        return [firstLoad, secondLoad] as const;
      });

      assert.deepEqual(first, second);
      assert.isTrue(second.some((entry) => entry.command === "terminal.toggle"));
    }).pipe(Effect.provide(makeKeybindingsLayer())),
  );

  it.effect("updates cached resolved config after upsert", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+j", command: "terminal.toggle" },
      ]);

      const loadedAfterUpsert = yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings;
        yield* keybindings.loadConfigState;
        yield* keybindings.upsertKeybindingRule({
          key: "mod+shift+r",
          command: "script.run-tests.run",
        });
        return (yield* keybindings.loadConfigState).keybindings;
      });

      assert.isTrue(loadedAfterUpsert.some((entry) => entry.command === "script.run-tests.run"));
      assert.isTrue(loadedAfterUpsert.some((entry) => entry.command === "terminal.toggle"));
    }).pipe(Effect.provide(makeKeybindingsLayer())),
  );

  it.effect("serializes concurrent upserts to avoid lost updates", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, []);

      const commands = Array.from(
        { length: 20 },
        (_, index): KeybindingCommand => `script.concurrent-${index}.run`,
      );
      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings;
        yield* Effect.all(
          commands.map((command, index) =>
            keybindings.upsertKeybindingRule({
              key: `mod+${String.fromCharCode(97 + index)}`,
              command,
            }),
          ),
          { concurrency: "unbounded", discard: true },
        );
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      const persistedCommands = new Set(persisted.map((entry) => entry.command));
      for (const command of commands) {
        assert.isTrue(persistedCommands.has(command), `expected persisted command ${command}`);
      }
    }).pipe(Effect.provide(makeKeybindingsLayer())),
  );
});
