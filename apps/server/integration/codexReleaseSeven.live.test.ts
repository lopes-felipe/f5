import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ThreadId, type ProviderEvent } from "@t3tools/contracts";
import { expect, it, vi } from "vitest";
import { CodexAppServerManager } from "../src/codexAppServerManager";

// Model-backed, in a fresh thread. Only the isolated certification account is copied.
it.skipIf(process.env.F5_CODEX_LIVE_TEST !== "1")(
  "steers a sleeping persistent turn and streams an aside without adding a turn",
  async () => {
    const binaryPath = process.env.CODEX_BINARY_PATH;
    const source = process.env.F5_CODEX_CERTIFICATION_HOME ?? process.env.CODEX_HOME;
    if (!binaryPath || !source)
      throw new Error("Set CODEX_BINARY_PATH and F5_CODEX_CERTIFICATION_HOME (or CODEX_HOME).");
    const root = await mkdtemp(join(tmpdir(), "f5-codex-release-seven-"));
    const homePath = join(root, "home");
    const cwd = join(root, "workspace");
    const manager = new CodexAppServerManager();
    const threadId = ThreadId.makeUnsafe("codex-release-seven");
    const model = "gpt-6.3-astra";
    const events: ProviderEvent[] = [];
    manager.on("event", (event) => {
      events.push(event);
      if (event.kind === "request" && event.requestId)
        void manager.respondToRequest(threadId, event.requestId, "decline").catch(() => {});
    });
    try {
      await mkdir(homePath, { mode: 0o700 });
      await mkdir(cwd);
      await copyFile(join(source, "auth.json"), join(homePath, "auth.json"));
      await chmod(join(homePath, "auth.json"), 0o600);
      await manager.startSession({
        threadId,
        cwd,
        model,
        runtimeMode: "approval-required",
        disablePlugins: true,
        providerOptions: { codex: { binaryPath, homePath } },
      });
      const turn = await manager.sendTurn({
        threadId,
        model,
        effort: "persistent",
        input:
          "Use only the built-in clock.sleep tool to sleep for 20 seconds, then reply READY. Do not run any shell commands or use any other tools.",
      });
      const config = events.filter((e) => e.method === "session/configured").at(-1)?.payload;
      expect(config).toMatchObject({ config: { model, effort: "persistent" } });
      const completed = () => events.find((e) => e.method === "turn/completed");
      const sleeping = () =>
        events.some(
          (e) =>
            e.method === "item/started" &&
            (e.payload as { item?: { type?: string } }).item?.type === "sleep",
        );
      await vi.waitFor(() => expect(sleeping() || completed() !== undefined).toBe(true), {
        timeout: 60_000,
      });
      expect(sleeping(), "No native sleep item received").toBe(true);
      expect(completed()).toBeUndefined();
      expect(manager.listSessions()[0]).toMatchObject({
        status: "running",
        activeTurnId: turn.turnId,
      });
      const steered = await manager.sendTurn({
        threadId,
        expectedTurnId: turn.turnId,
        input: "Stop waiting now and reply only STEERED. No other tools.",
      });
      expect(steered.turnId).toBe(turn.turnId);
      await vi.waitFor(
        () => expect(completed()?.payload).toMatchObject({ turn: { status: "completed" } }),
        { timeout: 60_000 },
      );
      const before = await manager.readThread(threadId);
      expect(
        before.turns
          .at(-1)
          ?.items.some(
            (item) =>
              (item as { type?: string }).type === "agentMessage" &&
              JSON.stringify(item).includes("STEERED"),
          ),
      ).toBe(true);
      const previews: string[] = [];
      const result = (await manager.executeNativeOperation(
        {
          threadId,
          generation: 1,
          operationId: randomUUID(),
          command: {
            kind: "aside",
            question:
              "Write the integers from 1 to 150 in order, separated by spaces. Do not use tools.",
          },
        },
        undefined,
        AbortSignal.timeout(60_000),
        (text) => previews.push(text),
      )) as { text: string | null };
      expect(previews.at(-1)).toBe("");
      expect(previews.length).toBeGreaterThan(1);
      for (const [index, preview] of previews.slice(0, -1).entries()) {
        expect(preview.length).toBeGreaterThan(0);
        expect(preview.startsWith(previews[index - 1] ?? "")).toBe(true);
        expect(result.text?.startsWith(preview)).toBe(true);
      }
      expect(events.filter((e) => e.method === "f5/aside/completed")).toHaveLength(1);
      expect((await manager.readThread(threadId)).turns.map((t) => t.id)).toEqual(
        before.turns.map((t) => t.id),
      );
    } finally {
      manager.stopAll();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  },
  200_000,
);
