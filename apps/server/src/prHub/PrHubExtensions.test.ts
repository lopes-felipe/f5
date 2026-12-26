import { assert, it } from "@effect/vitest";
import { Effect, Layer, Scope } from "effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  PullRequestKey,
  type ForgePrepareOperationInput,
  type TrackedPullRequest,
} from "@t3tools/contracts";
import * as SqliteClient from "../persistence/NodeSqliteClient.ts";
import { SqlClient } from "effect/unstable/sql";
import Migration102 from "../persistence/Migrations/102_ForgeAccounts.ts";
import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { makeForgeSourceControlProvider } from "../sourceControl/ForgeSourceControlProvider.ts";
import { SourceControlProviderError } from "../sourceControl/SourceControlProvider.ts";
import { makeForgePrHubService } from "./forgeHub.ts";
import { PrHubFederation } from "./Layers/PrHubFederation.ts";
import { makePrHubExtensions } from "./PrHubExtensions.ts";

const key = PullRequestKey.makeUnsafe("gitlab:gitlab.example/team/repo#7");
const account = {
  id: "account-1",
  provider: "gitlab" as const,
  host: "gitlab.example",
  login: "alice",
  viewerId: "42",
  generation: "gen-1",
};
const prepared = (
  id: string,
  payload: ForgePrepareOperationInput["payload"] = {
    kind: "comment",
    body: "Keep this exact body",
  },
): ForgePrepareOperationInput => ({
  key,
  operationId: id,
  accountGeneration: account.generation,
  expectedHeadOid: "head-1",
  payload,
});
const identify = (input: ForgePrepareOperationInput) => ({
  key: input.key,
  operationId: input.operationId,
  accountGeneration: input.accountGeneration,
});
type Mode = "success" | "unsent" | "ambiguous";
interface State {
  head: string;
  base: string;
  patch: string;
  moveBase: boolean;
  inlineInputs: Parameters<ReturnType<typeof makeForgeSourceControlProvider>["writeComment"]>[0][];
  mode: Mode;
  verdictMode: Mode;
  comments: Readonly<Record<string, unknown>>[];
  writes: string[];
  reviews: { body: string; verdict: string }[];
  delay: boolean;
  canEdit?: boolean;
  canResolve?: boolean;
  itemWrites: string[];
  actionCalls: string[];
  branchCalls: boolean[];
  branchUrls: string[];
  canDeleteBranch: boolean;
  lifecycle: "opened" | "closed" | "merged";
  branchDeleted: boolean;
  branchMode: Mode;
}
const transportFailure = (mode: Exclude<Mode, "success">) =>
  new SourceControlProviderError({
    provider: "gitlab",
    operation: "fixture.write",
    kind: "network",
    detail: "Fixture provider refused the request.",
    requestDispatched: mode === "ambiguous",
  });
const fixture = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  yield* Migration102;
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig;
  const state: State = {
    head: "head-1",
    base: "base-1",
    patch: "@@ -3,2 +5,2 @@\n shared\n-old\n+new",
    moveBase: false,
    inlineInputs: [],
    mode: "success",
    verdictMode: "success",
    comments: [],
    writes: [],
    reviews: [],
    delay: false,
    itemWrites: [],
    actionCalls: [],
    branchCalls: [],
    branchUrls: [],
    canDeleteBranch: false,
    lifecycle: "opened",
    branchDeleted: false,
    branchMode: "success",
  };
  const native = makeForgeSourceControlProvider({
    kind: "gitlab",
    resolveAccount: () =>
      Effect.succeed({
        kind: "gitlab",
        host: account.host,
        repository: "team/repo",
        login: account.login,
        viewerId: account.viewerId,
        token: "token",
      }),
    fetch: (async (url: string) =>
      url.endsWith("/api/graphql")
        ? Response.json({
            data: {
              project: {
                mergeRequest: {
                  userPermissions: { removeSourceBranch: state.canDeleteBranch },
                },
              },
            },
          })
        : Response.json({
            iid: 7,
            title: "A native MR",
            source_branch: "topic",
            target_branch: "main",
            state: state.lifecycle,
            sha: state.head,
            diff_refs: { head_sha: state.head, base_sha: "merge-base", start_sha: state.base },
            web_url: "https://gitlab.example/team/repo/-/merge_requests/7",
            author: { username: "alice" },
            created_at: "2026-10-19T12:00:00.000Z",
          })) as unknown as typeof fetch,
  });
  const provider = {
    ...native,
    forgeCapabilities: {
      ...native.forgeCapabilities,
      actions: [...native.forgeCapabilities.actions, "delete-branch" as const],
    },
    performAction: (input: Parameters<typeof native.performAction>[0]) =>
      Effect.sync(() => {
        state.actionCalls.push(input.action);
        if (input.action === "merge") state.lifecycle = "merged";
        if (input.action === "close") state.lifecycle = "closed";
        return {};
      }),
    deletePullRequestBranch: (input: { url: string; inspectOnly?: boolean }) =>
      Effect.gen(function* () {
        state.branchCalls.push(input.inspectOnly === true);
        state.branchUrls.push(input.url);
        if (!input.inspectOnly) {
          if (state.branchMode !== "unsent") state.branchDeleted = true;
          if (state.branchMode !== "success") return yield* transportFailure(state.branchMode);
        }
        return {
          host: account.host,
          repository: "fork/repo",
          branch: "topic",
          headOid: "head-1",
          absent: state.branchDeleted,
        };
      }),
    getComments: () => Effect.succeed(state.comments),
    getReviewThreads: () =>
      Effect.succeed([
        {
          id: "thread-1",
          canResolve: state.canResolve,
          comments: [{ id: "comment-1", path: "a.ts", body: "Inline" }],
        },
      ]),
    editComment: () =>
      Effect.sync(() => {
        state.itemWrites.push("edit");
        return {};
      }),
    resolveThread: () =>
      Effect.sync(() => {
        state.itemWrites.push("resolve");
        return {};
      }),
    getFiles: () =>
      Effect.sync(() => {
        if (state.moveBase) state.base = "base-2";
        return [
          {
            path: "src/file.ts",
            previousPath: "src/old.ts",
            status: "changed" as const,
            patch: state.patch,
            revision: state.head,
          },
        ];
      }),
    writeComment: (input: Parameters<typeof native.writeComment>[0]) =>
      Effect.gen(function* () {
        state.writes.push(input.body);
        state.inlineInputs.push(input);
        if (state.delay)
          yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
        if (state.mode !== "success") return yield* transportFailure(state.mode);
        return { id: 1 };
      }),
    submitReview: (input: Parameters<typeof native.submitReview>[0]) =>
      Effect.gen(function* () {
        state.reviews.push({ body: input.body, verdict: input.verdict });
        if (state.verdictMode !== "success") return yield* transportFailure(state.verdictMode);
        return { id: 2 };
      }),
  };
  const hub = yield* makeForgePrHubService(account, provider).pipe(
    Effect.provide(ServerSettingsService.layerTest()),
  );
  const federation = {
    hub,
    resolve: () => Effect.succeed({ account, hub, provider }),
    parseUrl: () =>
      Effect.succeed({
        provider: "gitlab" as const,
        host: account.host,
        repository: "team/repo",
        number: 7,
      }),
  };
  const create = (getSnapshot = hub.getSnapshot) =>
    makePrHubExtensions.pipe(
      Effect.provideService(PrHubFederation, {
        ...federation,
        resolve: () => Effect.succeed({ account, provider, hub: { ...hub, getSnapshot } }),
      }),
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provideService(ServerConfig, config),
      Effect.provideService(Scope.Scope, scope),
    );
  const engine = yield* create();
  return { state, engine, create, sql, hub };
});
function run<A, E>(test: (value: Effect.Success<typeof fixture>) => Effect.Effect<A, E>) {
  return Effect.scoped(fixture.pipe(Effect.flatMap(test))).pipe(
    Effect.provide(
      Layer.mergeAll(
        SqliteClient.layerMemory(),
        ServerConfig.layerTest(process.cwd(), { prefix: "f5-forge-operations-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
  );
}

it.effect("enriches and caches untracked previews without adding tracked status", () =>
  run(({ engine, state }) =>
    Effect.gen(function* () {
      const input = { url: "https://gitlab.example/team/repo/-/merge_requests/7" };
      const value = yield* engine.peek(input);
      assert.strictEqual(value?.author, "alice");
      assert.strictEqual(value?.additions, null);
      assert.strictEqual(value?.status, undefined);
      state.lifecycle = "closed";
      assert.deepStrictEqual(yield* engine.peek(input), value);
    }),
  ),
);

it.effect("previews tracked rows using local facts, including recently resolved PRs", () =>
  run(({ create, hub, state }) =>
    Effect.gen(function* () {
      const url = "https://gitlab.example/team/repo/-/merge_requests/7";
      const row = yield* hub.track({ url });
      const snapshot = yield* hub.getSnapshot;
      const empty = { ...snapshot, pullRequests: [], recentlyResolved: [] };
      const tracked = {
        ...row,
        title: "Title from the tracked row",
        isDraft: true,
        checkRollup: "success",
        reviewDecision: "approved",
        mergeable: "mergeable",
        unresolvedThreadCount: 2,
      } satisfies TrackedPullRequest;
      // An uncached request to the forge would read this new state.
      state.lifecycle = "closed";
      for (const bucket of ["pullRequests", "recentlyResolved"] as const) {
        let current = { ...empty, [bucket]: [tracked] };
        const engine = yield* create(Effect.sync(() => current));
        const value = yield* engine.peek({ url });
        assert.strictEqual(value?.title, tracked.title);
        assert.strictEqual(value?.state, row.state);
        assert.strictEqual(value?.isDraft, true);
        assert.deepStrictEqual(value?.status, {
          checkRollup: "success",
          reviewDecision: "approved",
          mergeable: "mergeable",
          unresolvedThreadCount: 2,
        });
        current = {
          ...empty,
          [bucket]: [{ ...tracked, isDraft: false, checkRollup: "failure" as const }],
        };
        const refreshed = yield* engine.peek({
          url: "https://gitlab.example/team/repo/-/merge_requests/7",
        });
        assert.strictEqual(refreshed?.isDraft, false);
        assert.strictEqual(refreshed?.status?.checkRollup, "failure");
        current = empty;
        assert.strictEqual(
          (yield* engine.peek({ url: "https://gitlab.example/team/repo/-/merge_requests/7" }))
            ?.status,
          undefined,
        );
      }
    }),
  ),
);

it.effect("still previews when the tracked snapshot cannot be read", () =>
  run(({ create }) =>
    Effect.gen(function* () {
      const engine = yield* create(Effect.die(new Error("Snapshot unavailable")));
      const value = yield* engine.peek({
        url: "https://gitlab.example/team/repo/-/merge_requests/7",
      });
      assert.strictEqual(value?.author, "alice");
      assert.strictEqual(value?.status, undefined);
    }),
  ),
);

it.effect("prepares without HTTP writes, submits once and survives a service restart", () =>
  run(({ engine, state, create }) =>
    Effect.gen(function* () {
      const input = prepared("once");
      const first = yield* engine.prepareOperation(input);
      assert.equal(first.status, "prepared");
      assert.equal(state.writes.length, 0);
      const duplicate = yield* engine.prepareOperation({
        ...input,
        payload: { body: "Keep this exact body", kind: "comment" },
      });
      assert.equal(duplicate.status, "prepared");
      assert.equal((yield* engine.submitOperation(identify(input))).status, "succeeded");
      const restarted = yield* create();
      assert.equal((yield* restarted.submitOperation(identify(input))).status, "succeeded");
      assert.equal((yield* restarted.prepareOperation(input)).status, "succeeded");
      assert.equal(state.writes.length, 1);
      assert.ok(state.writes[0]?.includes("Keep this exact body"));
    }),
  ),
);
it.effect("cancels a prepared operation without dispatching it", () =>
  run(({ engine, state }) =>
    Effect.gen(function* () {
      const input = prepared("cancel-prepared");
      yield* engine.prepareOperation(input);
      assert.equal((yield* engine.cancelOperation(identify(input))).status, "canceled");
      assert.equal((yield* engine.submitOperation(identify(input))).status, "canceled");
      assert.equal(state.writes.length, 0);
    }),
  ),
);
it.effect("acknowledges an ambiguous dispatched write without allowing redispatch", () =>
  run(({ engine, state }) =>
    Effect.gen(function* () {
      const input = prepared("cancel-unknown");
      state.mode = "ambiguous";
      yield* engine.prepareOperation(input);
      assert.equal((yield* engine.submitOperation(identify(input))).status, "outcome_unknown");
      assert.equal((yield* engine.cancelOperation(identify(input))).status, "canceled");
      assert.equal((yield* engine.submitOperation(identify(input))).status, "canceled");
      assert.equal(state.writes.length, 1);
    }),
  ),
);
it.effect("claims a prepared mutation atomically across concurrent service instances", () =>
  run(({ engine, state, create }) =>
    Effect.gen(function* () {
      const input = prepared("concurrent");
      yield* engine.prepareOperation(input);
      state.delay = true;
      const second = yield* create();
      yield* Effect.all(
        [engine.submitOperation(identify(input)), second.submitOperation(identify(input))],
        { concurrency: 2 },
      );
      assert.equal(state.writes.length, 1);
      assert.equal((yield* engine.getOperation(identify(input)))?.status, "succeeded");
    }),
  ),
);
it.effect("binds an operation ID immutably to its original request", () =>
  run(({ engine, state }) =>
    Effect.gen(function* () {
      const input = prepared("immutable");
      yield* engine.prepareOperation(input);
      const changed = yield* engine
        .prepareOperation({ ...input, payload: { kind: "comment", body: "Mutated body" } })
        .pipe(Effect.result);
      assert.equal(changed._tag, "Failure");
      assert.equal(state.writes.length, 0);
      assert.equal((yield* engine.getOperation(identify(input)))?.payload.kind, "comment");
    }),
  ),
);
it.effect("rejects a changed pinned head before sending", () =>
  run(({ engine, state }) =>
    Effect.gen(function* () {
      const input = prepared("head-changed");
      yield* engine.prepareOperation(input);
      state.head = "head-2";
      assert.equal(
        (yield* engine.submitOperation(identify(input)).pipe(Effect.result))._tag,
        "Failure",
      );
      assert.equal(state.writes.length, 0);
    }),
  ),
);
it.effect(
  "distinguishes definitely unsent failures from ambiguous writes and never resends either",
  () =>
    run(({ engine, state, create }) =>
      Effect.gen(function* () {
        const unsent = prepared("unsent");
        yield* engine.prepareOperation(unsent);
        state.mode = "unsent";
        assert.equal((yield* engine.submitOperation(identify(unsent))).status, "failed");
        assert.equal((yield* engine.submitOperation(identify(unsent))).status, "failed");
        assert.equal(state.writes.length, 1);
        const ambiguous = prepared("ambiguous");
        yield* engine.prepareOperation(ambiguous);
        state.mode = "ambiguous";
        assert.equal(
          (yield* engine.submitOperation(identify(ambiguous))).status,
          "outcome_unknown",
        );
        const restarted = yield* create();
        assert.equal(
          (yield* restarted.submitOperation(identify(ambiguous))).status,
          "outcome_unknown",
        );
        assert.equal(state.writes.length, 2);
        const blocked = yield* restarted
          .prepareOperation(prepared("must-not-bypass-unknown"))
          .pipe(Effect.result);
        assert.equal(blocked._tag, "Failure");
      }),
    ),
);
it.effect("recovers only a marker written by the verified account identity", () =>
  run(({ engine, state }) =>
    Effect.gen(function* () {
      const input = prepared("recover-author");
      yield* engine.prepareOperation(input);
      state.mode = "ambiguous";
      yield* engine.submitOperation(identify(input));
      const body = state.writes[0]!;
      state.comments = [{ id: 1, body, author: { username: "alice", id: 99 } }];
      assert.equal((yield* engine.recoverOperation(identify(input))).status, "outcome_unknown");
      state.comments = [
        {
          id: 1,
          metadata: body,
          body: "An unrelated remark",
          author: { username: "alice", id: 42 },
        },
      ];
      assert.equal((yield* engine.recoverOperation(identify(input))).status, "outcome_unknown");
      state.comments = [
        { id: "discussion", notes: [{ id: 1, body, author: { username: "alice", id: 42 } }] },
      ];
      assert.equal((yield* engine.recoverOperation(identify(input))).status, "succeeded");
      assert.equal(state.writes.length, 1);
    }),
  ),
);
it.effect("records a separate comment and native verdict without dropping the review body", () =>
  run(({ engine, state }) =>
    Effect.gen(function* () {
      const input = prepared("review", {
        kind: "review",
        body: "Approval with an explanation",
        verdict: "approve",
      });
      yield* engine.prepareOperation(input);
      assert.equal((yield* engine.submitOperation(identify(input))).status, "succeeded");
      assert.equal(state.writes.length, 1);
      assert.ok(state.writes[0]?.includes("Approval with an explanation"));
      assert.deepEqual(state.reviews, [{ body: "", verdict: "approve" }]);
    }),
  ),
);
it.effect("recovers an ambiguous comment step and resumes only the unsent verdict", () =>
  run(({ engine, state, create }) =>
    Effect.gen(function* () {
      const input = prepared("review-comment-recovery", {
        kind: "review",
        body: "Preserve my body",
        verdict: "approve",
      });
      yield* engine.prepareOperation(input);
      state.mode = "ambiguous";
      assert.equal((yield* engine.submitOperation(identify(input))).status, "outcome_unknown");
      assert.equal(state.reviews.length, 0);
      state.comments = [{ id: 1, body: state.writes[0], author: { username: "alice", id: 42 } }];
      const restarted = yield* create();
      assert.equal((yield* restarted.recoverOperation(identify(input))).status, "prepared");
      state.mode = "success";
      assert.equal((yield* restarted.submitOperation(identify(input))).status, "succeeded");
      assert.equal(state.writes.length, 1);
      assert.equal(state.reviews.length, 1);
    }),
  ),
);
it.effect("does not infer a dispatched verdict from its explanation comment", () =>
  run(({ engine, state }) =>
    Effect.gen(function* () {
      const input = prepared("review-verdict-unknown", {
        kind: "review",
        body: "Reviewed",
        verdict: "approve",
      });
      yield* engine.prepareOperation(input);
      state.verdictMode = "ambiguous";
      assert.equal((yield* engine.submitOperation(identify(input))).status, "outcome_unknown");
      state.comments = [{ id: 1, body: state.writes[0], author: { username: "alice", id: 42 } }];
      assert.equal((yield* engine.recoverOperation(identify(input))).status, "outcome_unknown");
      yield* engine.submitOperation(identify(input));
      assert.equal(state.writes.length, 1);
      assert.equal(state.reviews.length, 1);
    }),
  ),
);
it.effect("rejects unadvertised operations before preparing or dispatching", () =>
  run(({ engine, state }) =>
    Effect.gen(function* () {
      const input = prepared("unsupported", {
        kind: "action",
        action: "rerun-failed-checks",
      });
      assert.equal((yield* engine.prepareOperation(input).pipe(Effect.result))._tag, "Failure");
      assert.equal(state.writes.length, 0);
      assert.equal(state.reviews.length, 0);
    }),
  ),
);

it.effect(
  "allows the same reader to inspect and cancel an old credential generation without dispatch",
  () =>
    run(({ engine, state, sql }) =>
      Effect.gen(function* () {
        const input = prepared("rotated-prepared");
        yield* engine.prepareOperation(input);
        yield* sql`UPDATE forge_operations SET payload_json=${JSON.stringify({ ...input, accountGeneration: "old-generation" })} WHERE operation_id=${input.operationId}`;
        assert.equal(
          (yield* engine.getOperation(identify(input)))?.accountGeneration,
          "old-generation",
        );
        assert.equal(
          (yield* engine.submitOperation(identify(input)).pipe(Effect.result))._tag,
          "Failure",
        );
        assert.equal((yield* engine.cancelOperation(identify(input))).status, "canceled");
        assert.equal(state.writes.length, 0);
      }),
    ),
);
it.effect(
  "recovers an old credential generation using the same verified reader's host evidence",
  () =>
    run(({ engine, state, sql }) =>
      Effect.gen(function* () {
        const input = prepared("rotated-unknown");
        yield* engine.prepareOperation(input);
        state.mode = "ambiguous";
        yield* engine.submitOperation(identify(input));
        yield* sql`UPDATE forge_operations SET payload_json=${JSON.stringify({ ...input, accountGeneration: "old-generation" })} WHERE operation_id=${input.operationId}`;
        state.comments = [{ body: state.writes[0], author: { id: 42, username: "alice" } }];
        assert.equal((yield* engine.recoverOperation(identify(input))).status, "succeeded");
        assert.equal(state.writes.length, 1);
      }),
    ),
);

const inline = (id: string, line = 5) =>
  prepared(id, {
    kind: "comment",
    body: "Pinned context",
    path: "src/file.ts",
    line,
    side: "new",
    baseOid: "base-1",
  });
it.effect(
  "derives native inline context coordinates and rename paths from the pinned complete diff",
  () =>
    run(({ engine, state }) =>
      Effect.gen(function* () {
        const input = inline("context");
        yield* engine.prepareOperation(input);
        assert.equal((yield* engine.submitOperation(identify(input))).status, "succeeded");
        assert.deepEqual(state.inlineInputs[0]?.position, {
          kind: "context",
          oldLine: 3,
          newLine: 5,
        });
        assert.equal(state.inlineInputs[0]?.oldPath, "src/old.ts");
        assert.equal(state.inlineInputs[0]?.baseSha, "merge-base");
        assert.equal(state.inlineInputs[0]?.startSha, "base-1");
      }),
    ),
);
it.effect("rejects missing or stale inline comparison pins during preparation", () =>
  run(({ engine, state }) =>
    Effect.gen(function* () {
      const input = inline("missing");
      if (input.payload.kind !== "comment") throw new Error("fixture");
      const { baseOid: _base, ...payload } = input.payload;
      assert.equal(
        (yield* Effect.exit(engine.prepareOperation({ ...input, payload })))._tag,
        "Failure",
      );
      state.base = "base-2";
      assert.equal((yield* Effect.exit(engine.prepareOperation(inline("stale"))))._tag, "Failure");
      assert.equal(state.writes.length, 0);
    }),
  ),
);
it.effect("rejects out-of-diff inline coordinates before sending a mutation", () =>
  run(({ engine, state }) =>
    Effect.gen(function* () {
      const input = inline("outside", 500);
      yield* engine.prepareOperation(input);
      assert.equal((yield* engine.submitOperation(identify(input))).status, "failed");
      assert.equal(state.writes.length, 0);
    }),
  ),
);
it.effect("fences inline comments when the base changes during file loading", () =>
  run(({ engine, state }) =>
    Effect.gen(function* () {
      const input = inline("moving-base");
      yield* engine.prepareOperation(input);
      state.moveBase = true;
      assert.equal((yield* engine.submitOperation(identify(input))).status, "failed");
      assert.equal(state.writes.length, 0);
    }),
  ),
);

it.effect("host item permissions override authorship and are rechecked before a saved edit", () =>
  run(({ engine, state }) =>
    Effect.gen(function* () {
      state.comments = [{ id: "comment-1", author: { id: "42" }, canEdit: false }];
      const input = prepared("edit-denied", {
        kind: "edit-comment",
        commentId: "comment-1",
        body: "Changed",
      });
      assert.equal((yield* engine.prepareOperation(input).pipe(Effect.result))._tag, "Failure");
      // An explicit grant can permit editing another author's remark.
      state.comments = [{ id: "comment-1", author: { id: "other" }, canEdit: true }];
      yield* engine.prepareOperation(input);
      state.comments = [{ id: "comment-1", author: { id: "other" }, canEdit: false }];
      assert.equal(
        (yield* engine.submitOperation(identify(input)).pipe(Effect.result))._tag,
        "Failure",
      );
      assert.deepEqual(state.itemWrites, []);
      state.comments = [{ id: "comment-1", author: { id: "other" }, canEdit: true }];
      assert.equal((yield* engine.submitOperation(identify(input))).status, "succeeded");
      assert.deepEqual(state.itemWrites, ["edit"]);
    }),
  ),
);
it.effect("per-thread resolution restrictions are rechecked before dispatch", () =>
  run(({ engine, state }) =>
    Effect.gen(function* () {
      const input = prepared("resolve-denied", {
        kind: "thread-state",
        threadId: "thread-1",
        resolved: true,
      });
      state.canResolve = false;
      assert.equal((yield* engine.prepareOperation(input).pipe(Effect.result))._tag, "Failure");
      state.canResolve = true;
      yield* engine.prepareOperation(input);
      state.canResolve = false;
      assert.equal(
        (yield* engine.submitOperation(identify(input)).pipe(Effect.result))._tag,
        "Failure",
      );
      assert.deepEqual(state.itemWrites, []);
      state.canResolve = true;
      assert.equal((yield* engine.submitOperation(identify(input))).status, "succeeded");
      assert.deepEqual(state.itemWrites, ["resolve"]);
    }),
  ),
);

it.effect(
  "refuses GitLab combined actions and verifies standalone permission before deletion",
  () =>
    run(({ engine, state }) =>
      Effect.gen(function* () {
        const input = prepared("merge-delete-once", {
          kind: "action",
          action: "merge",
          method: "squash",
          deleteBranch: true,
        });
        assert.equal((yield* engine.prepareOperation(input).pipe(Effect.result))._tag, "Failure");
        const standalone = prepared("gitlab-delete-once", {
          kind: "action",
          action: "delete-branch",
        });
        state.lifecycle = "merged";
        assert.equal(
          (yield* engine.prepareOperation(standalone).pipe(Effect.result))._tag,
          "Failure",
        );
        state.canDeleteBranch = true;
        yield* engine.prepareOperation(standalone);
        const first = yield* engine.submitOperation(identify(standalone));
        assert.equal(first.status, "succeeded");
        assert.equal(first.warning, undefined);
        yield* engine.submitOperation(identify(standalone));
        assert.deepEqual(state.actionCalls, []);
        assert.deepEqual(state.branchCalls, [false]);
        assert.deepEqual(state.branchUrls, ["https://gitlab.example/team/repo/-/merge_requests/7"]);
      }),
    ),
);
it.effect(
  "recovers branch absence after a lost response without replaying merge, delete or local cleanup",
  () =>
    run(({ engine, state, create }) =>
      Effect.gen(function* () {
        state.branchMode = "ambiguous";
        state.lifecycle = "merged";
        state.canDeleteBranch = true;
        const input = prepared("merge-delete-unknown", {
          kind: "action",
          action: "delete-branch",
        });
        yield* engine.prepareOperation(input);
        assert.equal((yield* engine.submitOperation(identify(input))).status, "outcome_unknown");
        const restarted = yield* create();
        assert.equal((yield* restarted.submitOperation(identify(input))).status, "outcome_unknown");
        const recovered = yield* restarted.recoverOperation(identify(input));
        assert.equal(recovered.status, "succeeded");
        assert.equal(recovered.warning, "Remote branch absence was verified.");
        assert.deepEqual(state.actionCalls, []);
        assert.deepEqual(state.branchCalls, [false, true]);
      }),
    ),
);
it.effect("reports standalone branch deletion that was definitely not sent", () =>
  run(({ engine, state }) =>
    Effect.gen(function* () {
      state.branchMode = "unsent";
      state.lifecycle = "closed";
      state.canDeleteBranch = true;
      const input = prepared("close-delete-unsent", {
        kind: "action",
        action: "delete-branch",
      });
      yield* engine.prepareOperation(input);
      const result = yield* engine.submitOperation(identify(input));
      assert.equal(result.status, "failed");
      assert.ok(result.error?.includes("Fixture provider refused"));
      yield* engine.submitOperation(identify(input));
      assert.deepEqual(state.actionCalls, []);
      assert.deepEqual(state.branchCalls, [false]);
    }),
  ),
);
it.effect("refuses combined GitLab close and branch deletion", () =>
  run(({ engine, state }) =>
    Effect.gen(function* () {
      const input = prepared("merge-delete-not-started", {
        kind: "action",
        action: "close",
        deleteBranch: true,
      });
      assert.equal((yield* engine.prepareOperation(input).pipe(Effect.result))._tag, "Failure");
      assert.deepEqual(state.actionCalls, []);
      assert.deepEqual(state.branchCalls, []);
    }),
  ),
);
it.effect("reads the linked threads of a page of pull requests in one pass", () =>
  run(({ engine, sql }) =>
    Effect.gen(function* () {
      yield* sql`CREATE TABLE projection_threads (thread_id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT)`;
      yield* sql`CREATE TABLE projection_thread_pull_requests (link_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, provider TEXT NOT NULL, host TEXT NOT NULL, repository TEXT NOT NULL, number INTEGER NOT NULL)`;
      const thread = (id: string, createdAt: string, deletedAt: string | null = null) =>
        sql`INSERT INTO projection_threads VALUES (${id}, ${`Thread ${id}`}, ${createdAt}, ${deletedAt})`;
      const link = (id: string, number: number, repository = "team/repo") =>
        sql`INSERT INTO projection_thread_pull_requests VALUES (${`${id}-${number}-${repository}`}, ${id}, 'gitlab', 'gitlab.example', ${repository}, ${number})`;
      yield* thread("old", "2026-01-01");
      yield* thread("new", "2026-02-01");
      yield* thread("deleted", "2026-03-01", "2026-03-02");
      yield* thread("other", "2026-01-15");
      yield* link("old", 7);
      yield* link("new", 7, "TEAM/Repo");
      yield* link("old", 7, "Team/Repo");
      yield* link("deleted", 7);
      yield* link("other", 8);
      const links = yield* engine.getThreadsForPrs([
        key,
        "gitlab:gitlab.example/team/repo#8",
        "gitlab:gitlab.example/team/repo#9",
        "not a key",
      ]);
      assert.deepEqual<unknown>(links, {
        [key]: [
          { threadId: "new", title: "Thread new" },
          { threadId: "old", title: "Thread old" },
        ],
        "gitlab:gitlab.example/team/repo#8": [{ threadId: "other", title: "Thread other" }],
      });
      assert.deepEqual(yield* engine.getThreadsForPr(key), links[key]);
      assert.deepEqual(yield* engine.getThreadsForPrs([]), {});
    }),
  ),
);
