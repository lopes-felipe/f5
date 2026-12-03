import type { TerminalEvent, TerminalSessionSnapshot } from "@t3tools/contracts";
import {
  DEFAULT_TERMINAL_ID,
  ORCHESTRATION_WS_METHODS,
  PROJECT_READ_FILE_MAX_SIZE,
  WS_CHANNELS,
  WS_METHODS,
  type OrchestrationReadModel,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Layer } from "effect";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { GitCommandError, GitManagerError } from "./git/Errors.ts";
import { canonicalWorktreePath } from "./git/worktreePaths.ts";
import { makeSqlitePersistenceLive } from "./persistence/Layers/Sqlite.ts";
import { type GitManagerShape } from "./git/Services/GitManager.ts";
import { withProviderThreadAccess } from "./provider/providerThreadAccess.ts";
import { TerminalError } from "./terminal/Services/Manager.ts";
import { resolveWorkspaceReadPath } from "./wsServer";
import * as scratchProject from "./project/scratchProject.ts";
import {
  connectAndAwaitWelcome,
  createWsServerTestHarness,
  MockTerminalManager,
  sendRequest,
  TestRealPathError,
  waitForPush,
} from "./wsServer.testHarness.ts";

describe("WebSocket Server", () => {
  const h = createWsServerTestHarness();
  const { connections, makeTempDir, sha256Hex, createTestServer, closeTestServer } = h;

  it("serializes first scratch creation and skips filesystem preparation for existing scratch projects", async () => {
    h.server = await createTestServer({ autoBootstrapProjectFromCwd: false });
    const address = h.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    // The test response helper has one response consumer per socket.
    const sockets = await Promise.all(
      Array.from({ length: 4 }, async () => {
        const [ws] = await connectAndAwaitWelcome(port);
        connections.push(ws);
        return ws;
      }),
    );
    const prepare = vi.spyOn(scratchProject, "prepareScratchRoot");
    try {
      const results = await Promise.all(
        sockets.map((ws) => sendRequest(ws, WS_METHODS.projectsEnsureScratch)),
      );
      for (const result of results) expect(result.error).toBeUndefined();
      expect(
        new Set(results.map((result) => (result.result as { projectId: string }).projectId)).size,
      ).toBe(1);
      expect(prepare).toHaveBeenCalledTimes(1);
      prepare.mockRejectedValue(new Error("must not touch the filesystem"));
      const repeated = await Promise.all(
        sockets.map((ws) => sendRequest(ws, WS_METHODS.projectsEnsureScratch)),
      );
      for (const result of repeated) expect(result.result).toEqual(results[0]!.result);
      expect(prepare).toHaveBeenCalledTimes(1);
      const snapshot = await sendRequest(sockets[0]!, ORCHESTRATION_WS_METHODS.getSnapshot);
      expect(
        (snapshot.result as OrchestrationReadModel).projects.filter(
          (project) => project.kind === "scratch",
        ),
      ).toHaveLength(1);
    } finally {
      prepare.mockRestore();
    }
  });

  it("returns checkout conflicts as structured recovery data without a stack trace", async () => {
    const cwd = makeTempDir("f5-checkout-conflict-");
    fs.mkdirSync(path.join(cwd, ".git"));
    const checkoutConflict = { cwd, branch: "main", files: ["index.css"] };
    h.server = await createTestServer({
      gitCore: {
        listBranches: () => Effect.die("unused"),
        initRepo: () => Effect.die("unused"),
        pullCurrentBranch: () => Effect.die("unused"),
        checkoutBranch: () =>
          Effect.fail(
            new GitCommandError({
              cwd: checkoutConflict.cwd,
              operation: "GitCore.checkoutBranch.checkout",
              command: "git checkout main --",
              detail: "error: Your local changes would be overwritten by checkout.",
              checkoutConflict,
            }),
          ),
      },
    });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);
    const response = await sendRequest(ws, WS_METHODS.gitCheckout, {
      cwd: checkoutConflict.cwd,
      branch: "main",
    });
    expect(response.error).toEqual({
      code: "GitCheckoutConflict",
      message: `Local changes in ${checkoutConflict.cwd} would be overwritten by switching to 'main'.`,
      checkoutConflict,
    });
  });

  describe("switching a draft's project folder branch in place", () => {
    const repoWithTopic = () => {
      const cwd = fs.realpathSync(makeTempDir("f5-draft-switch-"));
      const run = (...args: string[]) =>
        execFileSync(
          "git",
          ["-c", "user.name=F5 Test", "-c", "user.email=f5@example.com", ...args],
          { cwd, encoding: "utf8" },
        ).trim();
      run("init", "-q", "-b", "main");
      fs.writeFileSync(path.join(cwd, "README.md"), "hello\n");
      run("add", ".");
      run("commit", "-qm", "init");
      run("branch", "topic");
      return { cwd, run };
    };

    it("switches past an idle local thread", async () => {
      const { cwd, run } = repoWithTopic();
      h.server = await createTestServer({ cwd, autoBootstrapProjectFromCwd: true });
      const addr = h.server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      const [ws, welcome] = await connectAndAwaitWelcome(port);
      connections.push(ws);
      expect((welcome.data as { bootstrapThreadId?: string }).bootstrapThreadId).toBeTruthy();
      const response = await sendRequest(ws, WS_METHODS.gitCheckout, { cwd, branch: "topic" });
      expect(response.error).toBeUndefined();
      expect(run("branch", "--show-current")).toBe("topic");
    });

    it.each([
      { managed: true, shared: false },
      { managed: false, shared: false },
      { managed: false, shared: true },
    ])(
      "follows a worktree's branch switch with managed=$managed shared=$shared",
      async ({ managed, shared }) => {
        const { cwd, run } = repoWithTopic();
        const baseDir = fs.realpathSync(makeTempDir("f5-observed-branch-"));
        const stateDir = path.join(baseDir, "state");
        const worktreeLocation = path.join(baseDir, "worktrees", "topic");
        run("worktree", "add", "-q", worktreeLocation, "topic");
        const worktree = await canonicalWorktreePath(worktreeLocation);
        h.server = await createTestServer({
          cwd,
          stateDir,
          autoBootstrapProjectFromCwd: true,
          persistenceLayer: makeSqlitePersistenceLive(path.join(stateDir, "state.sqlite")).pipe(
            Layer.provide(NodeServices.layer),
          ),
        });
        const addr = h.server.address();
        const [ws] = await connectAndAwaitWelcome(typeof addr === "object" && addr ? addr.port : 0);
        connections.push(ws);
        const before = await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot);
        const project = (before.result as OrchestrationReadModel).projects[0]!;
        const createThread = (threadId: string, sharedFilesystemConfirmed = false) =>
          sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
            type: "thread.create",
            commandId: "create-" + threadId,
            threadId,
            projectId: project.id,
            title: "Observed branch",
            model: "gpt-5-codex",
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "topic",
            worktreePath: worktree,
            sharedFilesystemConfirmed,
            createdAt: new Date().toISOString(),
          });
        const created = await createThread("observed-branch");
        expect(created.error).toBeUndefined();
        if (shared) expect((await createThread("sharing-branch", true)).error).toBeUndefined();
        const db = new DatabaseSync(path.join(stateDir, "state.sqlite"));
        try {
          if (managed) {
            db.prepare("INSERT INTO worktree_groups(workspace_path, plan_json) VALUES (?, ?)").run(
              worktree,
              JSON.stringify({
                path: worktree,
                projectId: project.id,
                projectRoot: await canonicalWorktreePath(cwd),
                threadId: "observed-branch",
                branch: "topic",
                root: {
                  identity: await canonicalWorktreePath(
                    run("rev-parse", "--path-format=absolute", "--git-common-dir"),
                  ),
                  baseOid: run("rev-parse", "topic"),
                },
                repositories: [],
                members: [],
              }),
            );
          }
          run("-C", worktree, "switch", "-qc", "next-topic");
          const statusPath = path.join(baseDir, "checkout-alias");
          fs.symlinkSync(worktree, statusPath, "junction");
          const status = await sendRequest(ws, WS_METHODS.gitStatus, {
            cwd: statusPath,
            includeRemote: false,
            includePullRequest: false,
          });
          expect(status.result).toMatchObject({ branch: "next-topic" });
          const threadById = (id: string) => async () => {
            const after = await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot);
            return (after.result as OrchestrationReadModel).threads.find(
              (thread) => thread.id === id,
            );
          };
          // Every thread in the folder follows it, and none is left in an error state.
          for (const id of shared ? ["observed-branch", "sharing-branch"] : ["observed-branch"]) {
            await expect
              .poll(threadById(id))
              .toMatchObject({ branch: "next-topic", worktreePath: worktree });
            expect((await threadById(id)())?.activities).toContainEqual(
              expect.objectContaining({
                kind: "workspace.branch-changed",
                summary: "Now on next-topic (was topic)",
              }),
            );
          }
          const state = await sendRequest(ws, WS_METHODS.worktreesThreadState, {
            threadId: "observed-branch",
          });
          expect(state.result).toMatchObject({
            kind: "ready",
            location: "worktree",
            branch: "next-topic",
          });
          if (managed)
            expect(
              db
                .prepare(
                  "SELECT json_extract(plan_json, '$.branch') AS branch FROM worktree_groups WHERE workspace_path = ?",
                )
                .get(worktree),
            ).toMatchObject({ branch: "next-topic" });
        } finally {
          db.close();
        }
      },
    );

    it("commits a feature branch in a nested checkout and leaves the thread at the project root", async () => {
      const { cwd, run } = repoWithTopic();
      const nested = path.join(cwd, "nested");
      fs.mkdirSync(nested);
      run("-C", nested, "init", "-q", "-b", "main");
      run("-C", nested, "config", "user.name", "F5 Test");
      run("-C", nested, "config", "user.email", "f5@example.test");
      fs.writeFileSync(path.join(nested, "app.txt"), "initial\n");
      run("-C", nested, "add", "app.txt");
      run("-C", nested, "commit", "-qm", "init nested");
      const before = run("-C", nested, "rev-parse", "HEAD");
      h.server = await createTestServer({ cwd, autoBootstrapProjectFromCwd: true });
      const address = h.server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const [ws, welcome] = await connectAndAwaitWelcome(port);
      connections.push(ws);
      const threadId = (welcome.data as { bootstrapThreadId: string }).bootstrapThreadId;
      expect(threadId).toBeTruthy();
      const nonMember = makeTempDir("f5-nonmember-");
      const rejected = await sendRequest(ws, WS_METHODS.gitCheckout, {
        threadId,
        cwd: nonMember,
        branch: "topic",
      });
      expect(rejected.error?.message).toContain("does not match this conversation's workspace");
      fs.writeFileSync(path.join(nested, "app.txt"), "edited\n");
      run("-C", nested, "add", "app.txt");

      const empty = await sendRequest(ws, WS_METHODS.gitRunStackedAction, {
        threadId,
        cwd: nested,
        action: "commit",
        commitMessage: "Exclude all files",
        filePaths: [],
      });
      expect(empty.error).toBeUndefined();
      expect(empty.result).toMatchObject({ commit: { status: "skipped_no_changes" } });
      expect(run("-C", nested, "rev-parse", "HEAD")).toBe(before);

      const result = await sendRequest(ws, WS_METHODS.gitRunStackedAction, {
        threadId,
        cwd: nested,
        action: "commit",
        commitMessage: "Update nested app",
        featureBranch: true,
      });
      expect(result.error).toBeUndefined();
      expect(result.result).toMatchObject({
        branch: { status: "created" },
        commit: { status: "created" },
      });
      expect(run("-C", nested, "branch", "--show-current")).not.toBe("main");
      expect(run("-C", nested, "log", "-1", "--format=%s")).toBe("Update nested app");
      expect(run("branch", "--show-current")).toBe("main");
      const snapshot = await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot);
      expect(
        (snapshot.result as OrchestrationReadModel).threads.find(
          (thread) => thread.id === threadId,
        ),
      ).toMatchObject({ worktreePath: null });
    });

    it("refuses while a terminal is open in it, naming the conversation", async () => {
      const { cwd, run } = repoWithTopic();
      const terminalManager = new MockTerminalManager();
      let threadId = "";
      Object.defineProperty(terminalManager, "listSessions", {
        value: Effect.sync(() =>
          threadId ? [{ threadId, terminalId: "default", cwd, status: "running" as const }] : [],
        ),
      });
      h.server = await createTestServer({
        cwd,
        autoBootstrapProjectFromCwd: true,
        terminalManager,
      });
      const addr = h.server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      const [ws, welcome] = await connectAndAwaitWelcome(port);
      connections.push(ws);
      threadId = (welcome.data as { bootstrapThreadId: string }).bootstrapThreadId;
      const response = await sendRequest(ws, WS_METHODS.gitCheckout, { cwd, branch: "topic" });
      expect(response.error?.code).toBe("WorkspaceRequiresNewWorktree");
      expect(response.error?.message).toMatch(
        /^In use by .+ \(open terminal\)\. Start a new worktree instead\.$/,
      );
      expect(run("branch", "--show-current")).toBe("main");
      const availability = await sendRequest(ws, WS_METHODS.worktreesSwitchAvailability, {
        projectId: (welcome.data as { bootstrapProjectId: string }).bootstrapProjectId,
        path: cwd,
      });
      expect(availability.error).toBeUndefined();
      expect(availability.result).toEqual({
        blockers: [{ kind: "terminal", threadId, title: expect.any(String) }],
      });
      // The asking conversation's own idle reference never blocks it; its terminal does.
      const own = await sendRequest(ws, WS_METHODS.worktreesSwitchAvailability, {
        projectId: (welcome.data as { bootstrapProjectId: string }).bootstrapProjectId,
        path: cwd,
        threadId,
      });
      expect((own.result as { blockers: unknown[] }).blockers).toHaveLength(1);
    });

    it("refuses while another thread's turn was accepted but not delivered yet", async () => {
      const { cwd, run } = repoWithTopic();
      const stateDir = makeTempDir("f5-draft-switch-state-");
      h.server = await createTestServer({
        cwd,
        autoBootstrapProjectFromCwd: true,
        stateDir,
        persistenceLayer: makeSqlitePersistenceLive(path.join(stateDir, "state.sqlite")).pipe(
          Layer.provide(NodeServices.layer),
        ),
      });
      const addr = h.server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      const [ws, welcome] = await connectAndAwaitWelcome(port);
      connections.push(ws);
      const threadId = (welcome.data as { bootstrapThreadId: string }).bootstrapThreadId;
      // A pending turn start with no projected session: only the turn repository sees it.
      const db = new DatabaseSync(path.join(stateDir, "state.sqlite"));
      try {
        db.exec("PRAGMA busy_timeout = 5000");
        db.prepare(
          `INSERT INTO projection_turns(thread_id,pending_message_id,state,requested_at,checkpoint_files_json)
           VALUES (?, 'pending-message', 'pending', ?, '[]')`,
        ).run(threadId, new Date().toISOString());
      } finally {
        db.close();
      }
      const response = await sendRequest(ws, WS_METHODS.gitCheckout, { cwd, branch: "topic" });
      expect(response.error?.code).toBe("WorkspaceRequiresNewWorktree");
      expect(response.error?.message).toMatch(/\(running turn\)/);
      expect(run("branch", "--show-current")).toBe("main");
    });

    it("answers availability only for the project folder and managed worktrees", async () => {
      const { cwd } = repoWithTopic();
      h.server = await createTestServer({ cwd, autoBootstrapProjectFromCwd: true });
      const addr = h.server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      const [ws, welcome] = await connectAndAwaitWelcome(port);
      connections.push(ws);
      const elsewhere = fs.realpathSync(makeTempDir("f5-not-a-checkout-"));
      const response = await sendRequest(ws, WS_METHODS.worktreesSwitchAvailability, {
        projectId: (welcome.data as { bootstrapProjectId: string }).bootstrapProjectId,
        path: elsewhere,
      });
      expect(response.error?.message).toMatch(/Only the project folder/);
    });
  });

  it("keeps checkout conflict details in ordinary failures from other Git routes", async () => {
    const checkoutConflict = { cwd: "/repo", branch: "main", files: ["index.css"] };
    h.server = await createTestServer({
      gitCore: {
        listBranches: () => Effect.die("unused"),
        initRepo: () => Effect.die("unused"),
        pullCurrentBranch: () =>
          Effect.fail(
            new GitCommandError({
              cwd: "/repo",
              operation: "checkout during pull",
              command: "git checkout main --",
              detail: "Local changes in index.css would be overwritten",
              checkoutConflict,
            }),
          ),
      },
    });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);
    const response = await sendRequest(ws, WS_METHODS.gitPull, { cwd: "/repo" });
    expect(response.error?.code).toBeUndefined();
    expect(response.error?.checkoutConflict).toBeUndefined();
    expect(response.error?.message).toContain("index.css");
  });

  it("rejects GitHub CLI imports for invalid hosts or logins immediately", async () => {
    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);
    for (const params of [
      { host: "https://github.com", login: "octocat" },
      { host: "github.com", login: "-not-a-login" },
    ]) {
      const response = await sendRequest(ws, WS_METHODS.githubAccountCliImport, params);
      expect(response.result).toBeUndefined();
      expect(response.error?.message).toContain("Invalid request format");
      expect(response.id).not.toBe("unknown");
    }
  });

  it("routes terminal RPC methods and broadcasts terminal events", async () => {
    const cwd = makeTempDir("t3code-ws-terminal-cwd-");
    const terminalManager = new MockTerminalManager();
    h.server = await createTestServer({
      cwd: "/test",
      terminalManager,
    });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const unlock = new Promise<void>((resolve) => {
      release = resolve;
    });
    const launch = Effect.runPromise(
      withProviderThreadAccess(
        "thread-1",
        Effect.promise(async () => {
          entered();
          await unlock;
        }),
      ),
    );
    await held;
    try {
      for (const method of [WS_METHODS.terminalOpen, WS_METHODS.terminalRestart]) {
        const liveTerminal = await sendRequest(ws, method, {
          threadId: "thread-1",
          cwd,
          cols: 100,
          rows: 24,
        });
        expect(liveTerminal.error).toBeUndefined();
        expect((liveTerminal.result as TerminalSessionSnapshot).threadId).toBe("thread-1");
      }
    } finally {
      release();
      await launch;
    }

    const open = await sendRequest(ws, WS_METHODS.terminalOpen, {
      threadId: "thread-1",
      cwd,
      cols: 100,
      rows: 24,
    });
    expect(open.error).toBeUndefined();
    expect((open.result as TerminalSessionSnapshot).threadId).toBe("thread-1");
    expect((open.result as TerminalSessionSnapshot).terminalId).toBe(DEFAULT_TERMINAL_ID);

    const write = await sendRequest(ws, WS_METHODS.terminalWrite, {
      threadId: "thread-1",
      data: "echo hello\n",
    });
    expect(write.error).toBeUndefined();

    const resize = await sendRequest(ws, WS_METHODS.terminalResize, {
      threadId: "thread-1",
      cols: 120,
      rows: 30,
    });
    expect(resize.error).toBeUndefined();

    const clear = await sendRequest(ws, WS_METHODS.terminalClear, {
      threadId: "thread-1",
    });
    expect(clear.error).toBeUndefined();

    const restart = await sendRequest(ws, WS_METHODS.terminalRestart, {
      threadId: "thread-1",
      cwd,
      cols: 120,
      rows: 30,
    });
    expect(restart.error).toBeUndefined();

    const close = await sendRequest(ws, WS_METHODS.terminalClose, {
      threadId: "thread-1",
      deleteHistory: true,
    });
    expect(close.error).toBeUndefined();

    const manualEvent: TerminalEvent = {
      epoch: "test",
      generation: 1,
      revision: 1,
      type: "output",
      threadId: "thread-1",
      terminalId: DEFAULT_TERMINAL_ID,
      createdAt: new Date().toISOString(),
      data: "manual test output\n",
    };
    terminalManager.emitEvent(manualEvent);

    const push = await waitForPush(
      ws,
      WS_CHANNELS.terminalEvent,
      (candidate) => (candidate.data as TerminalEvent).type === "output",
    );
    expect(push.type).toBe("push");
    expect(push.channel).toBe(WS_CHANNELS.terminalEvent);
  });

  it("detaches terminal event listener on stop for injected manager", async () => {
    const terminalManager = new MockTerminalManager();
    h.server = await createTestServer({
      cwd: "/test",
      terminalManager,
    });

    expect(terminalManager.subscriptionCount()).toBe(1);

    await closeTestServer();
    h.server = null;

    expect(terminalManager.subscriptionCount()).toBe(0);
  });

  it("tells the client what the terminal manager refused", async () => {
    const terminalManager = new MockTerminalManager();
    const refusal = new TerminalError({ message: "Unknown terminal thread: thread-1" });
    Object.assign(terminalManager, { write: () => Effect.fail(refusal) });
    h.server = await createTestServer({ cwd: "/test", terminalManager });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, WS_METHODS.terminalWrite, {
      threadId: "thread-1",
      data: "ls\n",
    });
    // The message alone: no error name in front, no stack trace after.
    expect(response.error).toEqual({ message: "Unknown terminal thread: thread-1" });
  });

  it("returns validation errors for invalid terminal open params", async () => {
    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, WS_METHODS.terminalOpen, {
      threadId: "",
      cwd: "",
      cols: 1,
      rows: 1,
    });
    expect(response.error).toBeDefined();
  });

  it("returns errors for removed projects CRUD methods", async () => {
    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const listResponse = await sendRequest(ws, WS_METHODS.projectsList);
    expect(listResponse.result).toBeUndefined();
    expect(listResponse.error?.message).toContain("Invalid request format");

    const addResponse = await sendRequest(ws, WS_METHODS.projectsAdd, {
      cwd: "/tmp/project-a",
    });
    expect(addResponse.result).toBeUndefined();
    expect(addResponse.error?.message).toContain("Invalid request format");

    const removeResponse = await sendRequest(ws, WS_METHODS.projectsRemove, {
      id: "project-a",
    });
    expect(removeResponse.result).toBeUndefined();
    expect(removeResponse.error?.message).toContain("Invalid request format");
  });

  it("supports projects.searchEntries", async () => {
    const workspace = makeTempDir("t3code-ws-workspace-entries-");
    fs.mkdirSync(path.join(workspace, "src", "components"), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, "src", "components", "Composer.tsx"),
      "export {};",
      "utf8",
    );
    fs.writeFileSync(path.join(workspace, "README.md"), "# test", "utf8");
    fs.mkdirSync(path.join(workspace, ".git"), { recursive: true });
    fs.writeFileSync(path.join(workspace, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");

    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, WS_METHODS.projectsSearchEntries, {
      cwd: workspace,
      query: "comp",
      limit: 10,
    });
    expect(response.error).toBeUndefined();
    expect(response.result).toEqual({
      entries: expect.arrayContaining([
        expect.objectContaining({ path: "src/components", kind: "directory" }),
        expect.objectContaining({ path: "src/components/Composer.tsx", kind: "file" }),
      ]),
      truncated: false,
    });
    const restricted = await sendRequest(ws, WS_METHODS.projectsSearchEntries, {
      cwd: path.parse(workspace).root,
      query: "comp",
      limit: 10,
    });
    expect(restricted.error).toEqual({
      code: "WorkspaceSearchRestricted",
      message: "Workspace search is unavailable at the filesystem root.",
    });
  });

  it("creates a committed project from a name in the configured projects folder", async () => {
    const projectsRoot = makeTempDir("f5-ws-new-projects-");
    fs.mkdirSync(path.join(projectsRoot, "my-app"));
    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);
    expect(
      (
        await sendRequest(ws, WS_METHODS.serverUpdateSettings, {
          projectsRoot,
          gitAuthorName: "F5 Test",
          gitAuthorEmail: "f5@example.com",
        })
      ).error,
    ).toBeUndefined();

    const response = await sendRequest(ws, WS_METHODS.projectsCreateNew, { name: "My App" });
    expect(response.error).toBeUndefined();
    const result = response.result as { projectId: string; workspaceRoot: string; warning: null };
    // The taken name gets a suffix rather than reusing a folder that already exists.
    expect(result.workspaceRoot).toBe(path.join(projectsRoot, "my-app-2"));
    expect(result.warning).toBeNull();
    expect(
      execFileSync("git", ["log", "--format=%s"], { cwd: result.workspaceRoot }).toString().trim(),
    ).toBe("Initial commit");
    const snapshot = await sendRequest(ws, ORCHESTRATION_WS_METHODS.getSnapshot);
    expect(
      (snapshot.result as OrchestrationReadModel).projects.find(
        (project) => project.id === result.projectId,
      ),
    ).toMatchObject({ title: "My App", workspaceRoot: result.workspaceRoot, kind: "standard" });
  });

  it("finds the projects whose GitHub remote names a repository", async () => {
    const repo = (remote: string) => {
      const folder = makeTempDir("f5-ws-find-repo-");
      execFileSync("git", ["init", "-q"], { cwd: folder });
      execFileSync("git", ["remote", "add", "origin", remote], { cwd: folder });
      return folder;
    };
    const matching = repo("git@github.com:Lopes-Felipe/F5.git");
    const other = repo("https://github.com/lopes-felipe/f5-docs.git");
    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);
    for (const [projectId, workspaceRoot] of [
      ["project-find-match", matching],
      ["project-find-other", other],
    ] as const) {
      const created = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
        type: "project.create",
        commandId: `cmd-${projectId}`,
        projectId,
        title: projectId,
        workspaceRoot,
        defaultModel: "gpt-5-codex",
        createdAt: new Date().toISOString(),
      });
      expect(created.error).toBeUndefined();
    }

    const response = await sendRequest(ws, WS_METHODS.projectsFindByRepository, {
      owner: "lopes-felipe",
      name: "f5",
    });
    expect(response.error).toBeUndefined();
    expect(response.result).toEqual([
      { projectId: "project-find-match", title: "project-find-match", workspaceRoot: matching },
    ]);
  });

  it("keeps file and Git requests below the scratch root inside one thread folder", async () => {
    const stateDir = makeTempDir("f5-ws-scratch-state-");
    const folder = path.join(stateDir, "scratch", "2026-10-22-notes-abc12345");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "notes.md"), "# notes", "utf8");
    h.server = await createTestServer({ cwd: "/test", stateDir });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const own = await sendRequest(ws, WS_METHODS.projectsSearchEntries, {
      cwd: folder,
      query: "notes",
      limit: 10,
    });
    expect(own.error).toBeUndefined();
    const shared = await sendRequest(ws, WS_METHODS.projectsSearchEntries, {
      cwd: path.join(stateDir, "scratch"),
      query: "notes",
      limit: 10,
    });
    expect(shared.error?.message).toContain("not a workspace");
    const status = await sendRequest(ws, WS_METHODS.gitStatus, { cwd: folder });
    expect(status.error?.message).toContain("no Git repository");
  });

  it("loads checked-in project defaults through a registered project identity", async () => {
    const workspace = makeTempDir("f5-ws-project-config-");
    fs.writeFileSync(
      path.join(workspace, "f5.json"),
      JSON.stringify({
        defaultThreadEnvMode: "worktree",
        ignoreRepositories: ["vendor"],
        scripts: [{ command: "ignored" }],
      }),
      "utf8",
    );
    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const projectId = "project-checked-in-config";
    const createdAt = new Date().toISOString();
    const created = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
      type: "project.create",
      commandId: "cmd-project-checked-in-config",
      projectId,
      title: "Checked-in config",
      workspaceRoot: workspace,
      defaultModel: "gpt-5-codex",
      createdAt,
    });
    expect(created.error).toBeUndefined();

    const response = await sendRequest(ws, WS_METHODS.projectsGetCheckedInConfig, { projectId });
    expect(response.error).toBeUndefined();
    expect(response.result).toMatchObject({
      projectId,
      sourceFile: "f5.json",
      defaultThreadEnvMode: "worktree",
      ignoreRepositories: ["vendor"],
      iconPath: null,
      diagnostics: [expect.objectContaining({ field: "scripts" })],
    });

    fs.mkdirSync(path.join(workspace, "packages", "app", ".git"), { recursive: true });
    fs.mkdirSync(path.join(workspace, "vendor", "lib", ".git"), { recursive: true });
    const repositories = await sendRequest(ws, WS_METHODS.projectsListRepositories, { projectId });
    expect(repositories.error).toBeUndefined();
    expect(repositories.result).toEqual([
      { path: path.join(workspace, "packages", "app"), relativePath: "packages/app" },
    ]);
  });

  it("searches project contents through registered identities", async () => {
    const workspace = makeTempDir("f5-ws-content-search-");
    fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, "src", "unicode.ts"),
      "export const value = '😀 café needle';\n",
      "utf8",
    );

    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const createdAt = new Date().toISOString();
    const created = await sendRequest(ws, ORCHESTRATION_WS_METHODS.dispatchCommand, {
      type: "project.create",
      commandId: "cmd-content-project-create",
      projectId: "project-content",
      title: "Content Project",
      workspaceRoot: workspace,
      defaultModel: "gpt-5-codex",
      createdAt,
    });
    expect(created.error).toBeUndefined();

    const response = await sendRequest(ws, WS_METHODS.projectsSearchContents, {
      requestId: "content-search-1",
      projectId: "project-content",
      query: "café",
      limit: 500,
      caseSensitive: false,
      wholeWord: false,
      useRegex: false,
    });
    expect(response.error).toBeUndefined();
    expect(response.result).toEqual(
      expect.objectContaining({
        requestId: "content-search-1",
        truncated: false,
        matches: [
          expect.objectContaining({
            path: "src/unicode.ts",
            lineNumber: 1,
            matchRanges: [{ start: 24, end: 28 }],
          }),
        ],
      }),
    );

    const unavailable = await sendRequest(ws, WS_METHODS.projectsSearchContents, {
      requestId: "content-search-outside",
      projectId: workspace,
      query: "needle",
      limit: 10,
      caseSensitive: false,
      wholeWord: false,
      useRegex: false,
    });
    expect(unavailable.result).toBeUndefined();
    expect(unavailable.error?.message).toBe("Project content search target is unavailable.");

    const cancelled = await sendRequest(ws, WS_METHODS.projectsCancelContentSearch, {
      requestId: "missing-content-search",
    });
    expect(cancelled.result).toEqual({ cancelled: false });
  });

  it("supports projects.listEntries", async () => {
    const workspace = makeTempDir("t3code-ws-workspace-list-entries-");
    fs.mkdirSync(path.join(workspace, "src", "components"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "src", "components", "Composer.tsx"), "export {};");
    fs.writeFileSync(path.join(workspace, "README.md"), "# test", "utf8");
    fs.mkdirSync(path.join(workspace, ".git"), { recursive: true });
    fs.writeFileSync(path.join(workspace, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");

    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, WS_METHODS.projectsListEntries, {
      cwd: workspace,
    });

    expect(response.error).toBeUndefined();
    expect(response.result).toEqual({
      entries: expect.arrayContaining([
        expect.objectContaining({ path: "src", kind: "directory" }),
        expect.objectContaining({ path: "src/components", kind: "directory" }),
        expect.objectContaining({ path: "src/components/Composer.tsx", kind: "file" }),
        expect.objectContaining({ path: "README.md", kind: "file" }),
      ]),
      truncated: false,
      totalEntries: 4,
    });
  });

  it("supports projects.writeFile within the workspace root", async () => {
    const workspace = makeTempDir("t3code-ws-write-file-");

    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, WS_METHODS.projectsWriteFile, {
      cwd: workspace,
      relativePath: "plans/effect-rpc.md",
      condition: { type: "create" },
      contents: "# Plan\n\n- step 1\n",
    });

    expect(response.error).toBeUndefined();
    expect(response.result).toEqual({
      relativePath: "plans/effect-rpc.md",
      byteLength: Buffer.byteLength("# Plan\n\n- step 1\n"),
      contentSha256: sha256Hex("# Plan\n\n- step 1\n"),
    });
    expect(fs.readFileSync(path.join(workspace, "plans", "effect-rpc.md"), "utf8")).toBe(
      "# Plan\n\n- step 1\n",
    );
  });

  it("rejects stale projects.writeFile precondition hashes", async () => {
    const workspace = makeTempDir("t3code-ws-write-file-conflict-");
    fs.mkdirSync(path.join(workspace, "plans"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "plans", "effect-rpc.md"), "original\n", "utf8");

    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, WS_METHODS.projectsWriteFile, {
      cwd: workspace,
      relativePath: "plans/effect-rpc.md",
      contents: "next\n",
      condition: { type: "match", contentSha256: sha256Hex("stale\n") },
    });

    expect(response.result).toMatchObject({ conflict: true });
    expect(response.error).toBeUndefined();
    expect(fs.readFileSync(path.join(workspace, "plans", "effect-rpc.md"), "utf8")).toBe(
      "original\n",
    );
  });

  it("rejects projects.writeFile precondition hashes for oversized files without reading them", async () => {
    const workspace = makeTempDir("t3code-ws-write-file-large-precondition-");
    fs.writeFileSync(
      path.join(workspace, "large.txt"),
      Buffer.alloc(PROJECT_READ_FILE_MAX_SIZE + 1, "a"),
    );

    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, WS_METHODS.projectsWriteFile, {
      cwd: workspace,
      relativePath: "large.txt",
      contents: "next\n",
      condition: { type: "match", contentSha256: sha256Hex("stale\n") },
    });

    expect(response.result).toMatchObject({ conflict: true });
    expect(response.error).toBeUndefined();
    expect(fs.statSync(path.join(workspace, "large.txt")).size).toBe(
      PROJECT_READ_FILE_MAX_SIZE + 1,
    );
  });

  it("rejects projects.writeFile paths outside the workspace root", async () => {
    const workspace = makeTempDir("t3code-ws-write-file-reject-");

    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, WS_METHODS.projectsWriteFile, {
      cwd: workspace,
      relativePath: "../escape.md",
      condition: { type: "create" },
      contents: "# no\n",
    });

    expect(response.result).toBeUndefined();
    expect(response.error?.message).toContain(
      "Workspace file path must stay within the project root.",
    );
    expect(fs.existsSync(path.join(workspace, "..", "escape.md"))).toBe(false);
  });

  it("rejects symlink escapes for projects.writeFile", async () => {
    const workspace = makeTempDir("t3code-ws-write-file-symlink-");
    const outside = makeTempDir("t3code-ws-write-file-outside-");
    fs.symlinkSync(outside, path.join(workspace, "outside-link"));

    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, WS_METHODS.projectsWriteFile, {
      cwd: workspace,
      relativePath: "outside-link/escape.md",
      condition: { type: "create" },
      contents: "# no\n",
    });

    expect(response.result).toBeUndefined();
    expect(response.error?.message).toContain(
      "Workspace file path must stay within the project root.",
    );
    expect(fs.existsSync(path.join(outside, "escape.md"))).toBe(false);
  });

  it("supports projects.readFile within the workspace root", async () => {
    const workspace = makeTempDir("t3code-ws-read-file-");
    fs.mkdirSync(path.join(workspace, "plans"), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, "plans", "effect-rpc.md"),
      "# Plan\n\n- step 1\n",
      "utf8",
    );

    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, WS_METHODS.projectsReadFile, {
      cwd: workspace,
      relativePath: "plans/effect-rpc.md",
    });

    expect(response.error).toBeUndefined();
    expect(response.result).toEqual({
      workspaceIdentity: fs.realpathSync(workspace),
      fileIdentity: fs.realpathSync(path.join(workspace, "plans", "effect-rpc.md")),
      relativePath: "plans/effect-rpc.md",
      contents: "# Plan\n\n- step 1\n",
      byteLength: Buffer.byteLength("# Plan\n\n- step 1\n"),
      truncated: false,
      contentSha256: sha256Hex("# Plan\n\n- step 1\n"),
    });
  });

  it("reads and lists home-relative files while the project is elsewhere", async () => {
    const workspace = makeTempDir("f5-home-link-project-");
    const directory = fs.mkdtempSync(path.join(homedir(), "f5-home-link-"));
    try {
      fs.writeFileSync(path.join(directory, "report.md"), "# Home");
      h.server = await createTestServer({ cwd: workspace, autoBootstrapProjectFromCwd: true });
      const addr = h.server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const [ws, welcome] = await connectAndAwaitWelcome(port);
      connections.push(ws);
      const cwd = "~/" + path.basename(directory);
      const read = await sendRequest(ws, WS_METHODS.projectsReadFile, {
        cwd,
        relativePath: "report.md",
      });
      expect(read.error).toBeUndefined();
      expect(read.result).toMatchObject({
        contents: "# Home",
        workspaceIdentity: fs.realpathSync(directory),
      });
      const list = await sendRequest(ws, WS_METHODS.projectsListDirectory, {
        cwd,
        relativePath: "",
        includeIgnored: true,
      });
      expect(list.error).toBeUndefined();
      expect(list.result).toMatchObject({ entries: [{ path: "report.md", kind: "file" }] });
      fs.writeFileSync(path.join(directory, "report.pdf"), "%PDF-1.4\n");
      const assets = await sendRequest(ws, WS_METHODS.projectsIssueAssetUrl, {
        identity: {
          kind: "project",
          projectId: (welcome.data as { bootstrapProjectId: string }).bootstrapProjectId,
        },
        files: [
          { relativePath: cwd + "/report.pdf", grant: "file" },
          { relativePath: cwd + "/report.md", grant: "file" },
          { relativePath: cwd + "/report.pdf", grant: "html-document" },
        ],
      });
      expect(assets.error).toBeUndefined();
      const [pdf, text, document] = assets.result as Array<{ url: string } | null>;
      expect(text).toBeNull();
      expect(document).toBeNull();
      const response = await fetch("http://127.0.0.1:" + port + pdf!.url);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/pdf");
      expect(await response.text()).toBe("%PDF-1.4\n");
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("reads an external preview through a canonicalized parent without changing the project root", async () => {
    const workspace = makeTempDir("t3code-preview-project-");
    const external = makeTempDir("t3code-preview-external-");
    const aliasRoot = makeTempDir("t3code-preview-alias-");
    const alias = path.join(aliasRoot, "external");
    fs.writeFileSync(path.join(external, "report.json"), '{"images":8}', "utf8");
    fs.symlinkSync(external, alias, "dir");
    h.server = await createTestServer({ cwd: workspace });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, WS_METHODS.projectsReadFile, {
      cwd: alias,
      relativePath: "report.json",
    });
    expect(response.error).toBeUndefined();
    expect(response.result).toMatchObject({
      workspaceIdentity: fs.realpathSync(external),
      fileIdentity: fs.realpathSync(path.join(external, "report.json")),
      contents: '{"images":8}',
      truncated: false,
    });
  });

  it("authorizes binary workspace files without reading their contents", async () => {
    const workspace = makeTempDir("t3code-ws-authorize-entry-");
    fs.writeFileSync(path.join(workspace, "image.bin"), Buffer.from([0, 1, 2, 3]));
    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, WS_METHODS.projectsAuthorizeEntry, {
      cwd: workspace,
      relativePath: "image.bin",
      kind: "file",
    });
    expect(response.error).toBeUndefined();
    expect(response.result).toEqual({ relativePath: "image.bin", kind: "file" });
  });

  it("rejects changed kinds and symlink escapes when authorizing workspace entries", async () => {
    const workspace = makeTempDir("t3code-ws-authorize-entry-symlink-");
    const outside = makeTempDir("t3code-ws-authorize-entry-outside-");
    fs.mkdirSync(path.join(workspace, "docs"));
    fs.writeFileSync(path.join(outside, "secret.txt"), "outside\n", "utf8");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(workspace, "secret-link.txt"));
    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const changedKind = await sendRequest(ws, WS_METHODS.projectsAuthorizeEntry, {
      cwd: workspace,
      relativePath: "docs",
      kind: "file",
    });
    expect(changedKind.error?.message).toContain("Workspace entry type changed: docs");

    const symlinkEscape = await sendRequest(ws, WS_METHODS.projectsAuthorizeEntry, {
      cwd: workspace,
      relativePath: "secret-link.txt",
      kind: "file",
    });
    expect(symlinkEscape.error?.message).toContain(
      "Workspace file path must stay within the project root.",
    );
  });

  it("resolves projects.readFile targets to the validated real path before reading", async () => {
    const workspace = makeTempDir("t3code-ws-read-file-realpath-");
    fs.mkdirSync(path.join(workspace, "docs"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "docs", "guide.md"), "# Guide\n", "utf8");
    fs.symlinkSync(path.join(workspace, "docs", "guide.md"), path.join(workspace, "guide-link.md"));

    const resolved = await Effect.runPromise(
      resolveWorkspaceReadPath({
        workspaceRoot: workspace,
        relativePath: "guide-link.md",
        path: path as never,
        fileSystem: {
          realPath: (targetPath: string) =>
            Effect.tryPromise({
              try: () => fs.promises.realpath(targetPath),
              catch: (cause) => new TestRealPathError({ cause }),
            }),
        } as never,
      }),
    );

    expect(resolved.relativePath).toBe("guide-link.md");
    expect(resolved.absolutePath).toBe(
      await fs.promises.realpath(path.join(workspace, "guide-link.md")),
    );
  });

  it("rejects projects.readFile paths outside the workspace root", async () => {
    const workspace = makeTempDir("t3code-ws-read-file-reject-");

    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, WS_METHODS.projectsReadFile, {
      cwd: workspace,
      relativePath: "../escape.md",
    });

    expect(response.result).toBeUndefined();
    expect(response.error?.message).toContain(
      "Workspace file path must stay within the project root.",
    );
  });

  it("rejects symlink escapes for projects.readFile", async () => {
    const workspace = makeTempDir("t3code-ws-read-file-symlink-");
    const outside = makeTempDir("t3code-ws-read-file-outside-");
    fs.writeFileSync(path.join(outside, "secret.txt"), "outside\n", "utf8");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(workspace, "secret-link.txt"));

    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, WS_METHODS.projectsReadFile, {
      cwd: workspace,
      relativePath: "secret-link.txt",
    });

    expect(response.result).toBeUndefined();
    expect(response.error?.message).toContain(
      "Workspace file path must stay within the project root.",
    );
  });

  it("returns a truncated preview for oversized text files in projects.readFile", async () => {
    const workspace = makeTempDir("t3code-ws-read-file-large-");
    fs.writeFileSync(
      path.join(workspace, "large.txt"),
      Buffer.alloc(PROJECT_READ_FILE_MAX_SIZE + 1, "a"),
    );

    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, WS_METHODS.projectsReadFile, {
      cwd: workspace,
      relativePath: "large.txt",
    });

    expect(response.error).toBeUndefined();
    expect(response.result).toEqual({
      workspaceIdentity: fs.realpathSync(workspace),
      fileIdentity: fs.realpathSync(path.join(workspace, "large.txt")),
      relativePath: "large.txt",
      contents: "a".repeat(PROJECT_READ_FILE_MAX_SIZE),
      byteLength: PROJECT_READ_FILE_MAX_SIZE + 1,
      truncated: true,
    });
  });

  it.each(["utf8", "binary", "early-eof"] as const)(
    "finishes short preview reads for projects.readFile (%s)",
    async (scenario) => {
      const workspace = makeTempDir("f5-ws-short-read-");
      const filePath = path.join(workspace, "short.txt");
      const bytes = Buffer.from("é".repeat(PROJECT_READ_FILE_MAX_SIZE));
      if (scenario === "binary") bytes[3] = 0;
      fs.writeFileSync(filePath, bytes);
      const target = fs.realpathSync(filePath);

      h.server = await createTestServer({ cwd: "/test" });
      const addr = h.server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      const [ws] = await connectAndAwaitWelcome(port);
      connections.push(ws);

      const nativeOpen = fsPromises.open;
      const reads = vi.fn();
      const close = vi.fn();
      const open = vi.spyOn(fsPromises, "open").mockImplementation(async (file, flags, mode) => {
        const handle = await nativeOpen(file, flags, mode);
        if (file === target) {
          const nativeRead = handle.read.bind(handle);
          const nativeClose = handle.close.bind(handle);
          Object.defineProperty(handle, "read", {
            value: async (buffer: Buffer, offset: number, length: number, position: number) => {
              reads(offset, length, position);
              if (scenario === "early-eof" && offset > 0) {
                return { bytesRead: 0, buffer };
              }
              return nativeRead(
                buffer,
                offset,
                Math.min(length, offset === 0 ? 2 : 4093),
                position,
              );
            },
          });
          Object.defineProperty(handle, "close", {
            value: async () => {
              close();
              await nativeClose();
            },
          });
        }
        return handle;
      });
      try {
        const response = await sendRequest(ws, WS_METHODS.projectsReadFile, {
          cwd: workspace,
          relativePath: "short.txt",
        });
        expect(reads).toHaveBeenNthCalledWith(1, 0, PROJECT_READ_FILE_MAX_SIZE, 0);
        expect(reads).toHaveBeenNthCalledWith(2, 2, PROJECT_READ_FILE_MAX_SIZE - 2, 2);
        expect(close).toHaveBeenCalledOnce();
        if (scenario === "binary") {
          expect(response.result).toBeUndefined();
          expect(response.error?.message).toContain("Binary file cannot be displayed: short.txt");
        } else {
          expect(response.error).toBeUndefined();
          expect(response.result).toEqual({
            workspaceIdentity: fs.realpathSync(workspace),
            fileIdentity: target,
            relativePath: "short.txt",
            contents: scenario === "early-eof" ? "é" : "é".repeat(PROJECT_READ_FILE_MAX_SIZE / 2),
            byteLength: bytes.length,
            truncated: true,
          });
          if (scenario === "early-eof") expect(reads).toHaveBeenCalledTimes(2);
        }
      } finally {
        open.mockRestore();
      }
    },
  );

  it("returns not found errors for missing projects.readFile targets", async () => {
    const workspace = makeTempDir("t3code-ws-read-file-missing-");

    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, WS_METHODS.projectsReadFile, {
      cwd: workspace,
      relativePath: "missing.txt",
    });

    expect(response.result).toBeUndefined();
    expect(response.error?.message).toContain("File not found: missing.txt");
  });

  it("rejects binary files for projects.readFile", async () => {
    const workspace = makeTempDir("t3code-ws-read-file-binary-");
    fs.writeFileSync(path.join(workspace, "image.bin"), Buffer.from([0, 1, 2, 3]));

    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, WS_METHODS.projectsReadFile, {
      cwd: workspace,
      relativePath: "image.bin",
    });

    expect(response.result).toBeUndefined();
    expect(response.error?.message).toContain("Binary file cannot be displayed: image.bin");
  });

  it("rejects directories for projects.readFile", async () => {
    const workspace = makeTempDir("t3code-ws-read-file-directory-");
    fs.mkdirSync(path.join(workspace, "notes"), { recursive: true });

    h.server = await createTestServer({ cwd: "/test" });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, WS_METHODS.projectsReadFile, {
      cwd: workspace,
      relativePath: "notes",
    });

    expect(response.result).toBeUndefined();
    expect(response.error?.message).toContain("Path is a directory: notes");
  });

  it("routes git core methods over websocket", async () => {
    const listBranches = vi.fn(() =>
      Effect.succeed({
        branches: [],
        isRepo: false,
        hasOriginRemote: false,
      }),
    );
    const initRepo = vi.fn(() => Effect.void);
    const pullCurrentBranch = vi.fn(() =>
      Effect.fail(
        new GitCommandError({
          operation: "GitCore.test.pullCurrentBranch",
          detail: "No upstream configured",
          command: "git pull",
          cwd: "/repo/path",
        }),
      ),
    );

    h.server = await createTestServer({
      cwd: "/test",
      gitCore: {
        listBranches,
        initRepo,
        pullCurrentBranch,
      },
    });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const listResponse = await sendRequest(ws, WS_METHODS.gitListBranches, { cwd: "/repo/path" });
    expect(listResponse.error).toBeUndefined();
    expect(listResponse.result).toEqual({ branches: [], isRepo: false, hasOriginRemote: false });
    expect(listBranches).toHaveBeenCalledWith({ cwd: "/repo/path" });

    const initResponse = await sendRequest(ws, WS_METHODS.gitInit, { cwd: "/repo/path" });
    expect(initResponse.error).toBeUndefined();
    expect(initRepo).toHaveBeenCalledWith({ cwd: "/repo/path" });

    const pullResponse = await sendRequest(ws, WS_METHODS.gitPull, { cwd: "/repo/path" });
    expect(pullResponse.result).toBeUndefined();
    expect(pullResponse.error?.message).toContain("No upstream configured");
    expect(pullCurrentBranch).toHaveBeenCalledWith("/repo/path");
  });

  it("supports git.status over websocket", async () => {
    const statusResult = {
      branch: "feature/test",
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [{ path: "src/index.ts", insertions: 7, deletions: 2 }],
        insertions: 7,
        deletions: 2,
      },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
    };

    const status = vi.fn<GitManagerShape["status"]>((_input, interim) =>
      (interim?.({ ...statusResult, hasWorkingTreeChanges: false }) ?? Effect.void).pipe(
        Effect.as(statusResult),
      ),
    );
    const runStackedAction = vi.fn(() => Effect.void as any);
    const resolvePullRequest = vi.fn(() => Effect.void as any);
    const preparePullRequestThread = vi.fn(() => Effect.void as any);
    const gitManager: GitManagerShape = {
      invalidateStatus: () => Effect.void,
      sourceControlIdentity: () => Effect.succeed(undefined),
      branchPullRequest: () => Effect.succeed(null),
      status,
      resolvePullRequest,
      preparePullRequestThread,
      runStackedAction,
    };

    h.server = await createTestServer({ cwd: "/test", gitManager });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, WS_METHODS.gitStatus, {
      cwd: "/test",
    });
    expect(response.error).toBeUndefined();
    expect(response.result).toEqual(statusResult);
    expect(status).toHaveBeenCalledWith({ cwd: "/test" });
    const [other] = await connectAndAwaitWelcome(port);
    connections.push(other);
    const leaked: string[] = [];
    other.on("message", (raw) => {
      if (JSON.parse(String(raw)).channel === WS_CHANNELS.gitStatusProgress)
        leaked.push(String(raw));
    });
    const progress = waitForPush(ws, WS_CHANNELS.gitStatusProgress, () => true);
    const enriched = await sendRequest(ws, WS_METHODS.gitStatus, {
      cwd: "/test",
      progressId: "own-request",
    });
    expect((await progress).data).toMatchObject({
      progressId: "own-request",
      status: { hasWorkingTreeChanges: false },
    });
    expect(enriched.result).toEqual(statusResult);
    await sendRequest(other, WS_METHODS.serverProbe);
    expect(leaked).toEqual([]);
  });

  it("supports git pull request routing over websocket", async () => {
    const resolvePullRequestResult = {
      pullRequest: {
        number: 42,
        title: "PR thread flow",
        url: "https://github.com/pingdotgg/codething-mvp/pull/42",
        baseBranch: "main",
        headBranch: "feature/pr-threads",
        state: "open" as const,
      },
    };
    const preparePullRequestThreadResult = {
      ...resolvePullRequestResult,
      branch: "feature/pr-threads",
      worktreePath: "/tmp/pr-threads",
    };

    const gitManager: GitManagerShape = {
      invalidateStatus: () => Effect.void,
      sourceControlIdentity: () => Effect.succeed(undefined),
      branchPullRequest: () => Effect.succeed(null),
      status: vi.fn(() => Effect.void as any),
      resolvePullRequest: vi.fn(() => Effect.succeed(resolvePullRequestResult)),
      preparePullRequestThread: vi.fn(() => Effect.succeed(preparePullRequestThreadResult)),
      runStackedAction: vi.fn(() => Effect.void as any),
    };

    h.server = await createTestServer({ cwd: "/test", gitManager });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const resolveResponse = await sendRequest(ws, WS_METHODS.gitResolvePullRequest, {
      cwd: "/test",
      reference: "#42",
    });
    expect(resolveResponse.error).toBeUndefined();
    expect(resolveResponse.result).toEqual(resolvePullRequestResult);

    const prepareResponse = await sendRequest(ws, WS_METHODS.gitPreparePullRequestThread, {
      cwd: "/test",
      reference: "42",
      mode: "worktree",
    });
    expect(prepareResponse.error).toBeUndefined();
    expect(prepareResponse.result).toEqual(preparePullRequestThreadResult);
    expect(gitManager.resolvePullRequest).toHaveBeenCalledWith({
      cwd: "/test",
      reference: "#42",
    });
    expect(gitManager.preparePullRequestThread).toHaveBeenCalledWith({
      cwd: "/test",
      reference: "42",
      mode: "worktree",
    });
  });

  it("returns errors from git.runStackedAction", async () => {
    const runStackedAction = vi.fn(() =>
      Effect.fail(
        new GitManagerError({
          operation: "GitManager.test.runStackedAction",
          detail: "Cannot push from detached HEAD.",
        }),
      ),
    );
    const gitManager: GitManagerShape = {
      invalidateStatus: () => Effect.void,
      sourceControlIdentity: () => Effect.succeed(undefined),
      branchPullRequest: () => Effect.succeed(null),
      status: vi.fn(() => Effect.void as any),
      resolvePullRequest: vi.fn(() => Effect.void as any),
      preparePullRequestThread: vi.fn(() => Effect.void as any),
      runStackedAction,
    };

    h.server = await createTestServer({ cwd: "/test", gitManager });
    const addr = h.server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const [ws] = await connectAndAwaitWelcome(port);
    connections.push(ws);

    const response = await sendRequest(ws, WS_METHODS.gitRunStackedAction, {
      cwd: "/test",
      action: "commit_push",
    });
    expect(response.result).toBeUndefined();
    expect(response.error?.message).toContain("detached HEAD");
    expect(runStackedAction).toHaveBeenCalledWith(
      {
        cwd: "/test",
        action: "commit_push",
      },
      expect.objectContaining({
        actionId: expect.any(String),
        progressReporter: expect.objectContaining({
          publish: expect.any(Function),
        }),
      }),
    );
  });
});
