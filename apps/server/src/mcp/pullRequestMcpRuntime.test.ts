import { Effect, Schema } from "effect";
import { ShipPolicy } from "@t3tools/contracts";
import { describe, expect, it } from "vitest";
import {
  type OrchestrationCommand,
  type PrPullRequestState,
  type PullRequestKey,
  ThreadId,
  type ForgePrepareOperationInput,
  type OrchestrationThread,
  type SourceControlPullRequestRef,
} from "@t3tools/contracts";
import {
  formatSourceControlPullRequestKey,
  parseSourceControlPullRequestKey,
  parseSourceControlPullRequestUrl,
} from "@t3tools/shared/sourceControl";
import type { PrHubAccountRuntime } from "../prHub/Layers/PrHubFederation";
import { OrchestrationCommandInvariantError } from "../orchestration/Errors";
import { SourceControlProviderError } from "../sourceControl/SourceControlProvider";
import { makePullRequestMcpHandler, REPOSITORY_FILE_BYTE_LIMIT } from "./pullRequestMcpRuntime";
import { decodePullRequestMcpRequest } from "./pullRequestMcpTools";
import { isThreadCreatedPullRequestLink } from "../orchestration/pullRequestCreatedLink";

const ref: SourceControlPullRequestRef = {
  provider: "github",
  host: "github.com",
  repository: "team/repo",
  number: 12,
};
const thread = {
  id: ThreadId.makeUnsafe("pr-thread"),
  archivedAt: null,
  worktreePath: "/repo",
  branch: "work",
} as OrchestrationThread;
const detail = {
  number: 12,
  url: "https://github.com/team/repo/pull/12",
  headRefOid: "current-head",
  baseRefName: "main",
  headRefName: "work",
  title: "Stack layer",
};

function fixture(
  options: {
    provider?: "github" | "gitlab" | "bitbucket";
    candidates?: unknown;
    checks?: () => unknown;
    log?: unknown;
    diff?: string;
    comments?: readonly Record<string, unknown>[];
    reviewThreads?: readonly Record<string, unknown>[];
    pullRequests?: readonly Record<string, unknown>[];
    knownStates?: readonly { key: PullRequestKey | string; state: PrPullRequestState }[];
    failDispatchNumber?: number;
    /** Wires the ship-policy merge gate with this policy and PR state. */
    gate?: {
      /** Null when the settings cannot be read. */
      readonly policy: ShipPolicy | null;
      readonly headRefName?: string;
      readonly labels?: readonly string[];
      readonly labelsTruncated?: boolean;
      readonly unresolved?: number;
      readonly checkStatus?: "success" | "pending" | "failure" | "none";
      /** PR Hub served a cached read after a forge error. */
      readonly stale?: boolean;
      /** PR Hub does not track the PR, so its reads fail. */
      readonly untracked?: boolean;
    };
    /** False for a thread whose workspace has no recognized forge repository. */
    home?: boolean;
    /** The forge identity lookup fails with this error. */
    identityError?: never;
    content?: (input: {
      ref: SourceControlPullRequestRef;
      path: string;
      revision?: string;
    }) => unknown;
  } = {},
) {
  const prepared: ForgePrepareOperationInput[] = [];
  const dispatched: OrchestrationCommand[] = [];
  const resolved: SourceControlPullRequestRef[] = [];
  const contentReads: Array<{
    ref: SourceControlPullRequestRef;
    path: string;
    revision?: string;
  }> = [];
  const forge = options.provider ?? "github";
  let labels = ["old"];
  let checkReads = 0;
  let identityLookups = 0;
  const runtime = {
    account: { generation: "forge-generation", login: "me" },
    hub: {
      getSnapshot: Effect.succeed({
        pullRequests: options.knownStates ?? [],
        recentlyResolved: [],
      }),
      getDetail: () =>
        options.gate?.untracked
          ? Effect.die("Pull request is not tracked by PR Hub")
          : Effect.succeed({
              stale: options.gate?.stale ?? false,
              detail: {
                url: detail.url,
                state: "open",
                isDraft: false,
                labels: (options.gate?.labels ?? []).map((name) => ({ name, color: null })),
                headRefName: options.gate?.headRefName ?? detail.headRefName,
                mergeable: "mergeable",
                checks:
                  options.gate?.checkStatus === "none"
                    ? []
                    : [
                        {
                          name: "CI result",
                          status: options.gate?.checkStatus ?? "success",
                          required: true,
                          description: null,
                          url: null,
                        },
                      ],
                truncatedSections: options.gate?.labelsTruncated ? ["labels"] : [],
                providerDetails: { headRefOid: detail.headRefOid },
              },
            }),
      getUnresolvedThreads: (input: { mode?: string }) =>
        options.gate?.untracked
          ? Effect.die("Pull request is not tracked by PR Hub")
          : Effect.succeed({
              threads: Array.from({ length: options.gate?.unresolved ?? 0 }, () => ({})),
              omittedCount: 0,
              truncated: false,
              // Only a forced read is fresh; the 30-second cache can miss new threads.
              stale: input.mode !== "force",
            }),
    },
    provider: {
      getDetail: () =>
        Effect.succeed({
          ...detail,
          headRefName: options.gate?.headRefName ?? detail.headRefName,
          raw: { labels: options.gate?.labels ?? labels, reviewers: [] },
        }),
      listReviewerCandidates: () => Effect.succeed(options.candidates),
      getComments: () => Effect.succeed(options.comments ?? []),
      getReviewThreads: () => Effect.succeed(options.reviewThreads ?? []),
      listPullRequests: () => Effect.succeed(options.pullRequests ?? []),
      openChangeRequest: () => Effect.succeed(detail),
      forgeCapabilities: { review: { reply: true, resolve: true } },
      getDiff: () => Effect.succeed(options.diff ?? ""),
      ...(options.content
        ? {
            readRepositoryContent: (input: {
              ref: SourceControlPullRequestRef;
              path: string;
              revision?: string;
            }) =>
              Effect.sync(() => {
                contentReads.push(input);
                return options.content!(input);
              }),
          }
        : {}),
    },
  } as unknown as PrHubAccountRuntime;
  const never = () => Effect.die("Unexpected call");
  const handler = makePullRequestMcpHandler({
    git: {
      sourceControlIdentity: () => {
        identityLookups += 1;
        return options.identityError
          ? Effect.fail(options.identityError)
          : Effect.succeed(
              (options.home === false
                ? undefined
                : {
                    kind: forge,
                    host: ref.host,
                    owner: "team",
                    repository: "repo",
                  }) as Effect.Success<
                ReturnType<
                  Parameters<typeof makePullRequestMcpHandler>[0]["git"]["sourceControlIdentity"]
                >
              >,
            );
      },
      branchPullRequest: never,
    },
    engine: {
      dispatch: (command) => {
        if (command.type !== "thread.meta.update") return never();
        if (
          options.failDispatchNumber !== undefined &&
          (command.pullRequest ?? command.pullRequestUnlink)?.number === options.failDispatchNumber
        )
          return Effect.fail(
            new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail: "Dispatch refused",
            }),
          );
        dispatched.push(command);
        return Effect.succeed({ sequence: dispatched.length });
      },
    },
    federation: {
      parseUrl: (url) => Effect.succeed(parseSourceControlPullRequestUrl(url)),
      resolve: ({ key }) =>
        Effect.gen(function* () {
          const target = parseSourceControlPullRequestKey(key ?? "");
          if (target) resolved.push(target);
          // Like the federation router: a host with no connected account is refused.
          if (target && target.host !== ref.host)
            return yield* new SourceControlProviderError({
              provider: "github",
              operation: "prHub.route",
              kind: "forbidden",
              detail: "No connected account for this host.",
            });
          return runtime;
        }),
    },
    extensions: {
      getChecks: () =>
        Effect.sync(() => {
          checkReads++;
          return options.checks?.() as Effect.Success<
            ReturnType<Parameters<typeof makePullRequestMcpHandler>[0]["extensions"]["getChecks"]>
          >;
        }),
      getCheckLog: () =>
        Effect.succeed(
          options.log as Effect.Success<
            ReturnType<Parameters<typeof makePullRequestMcpHandler>[0]["extensions"]["getCheckLog"]>
          >,
        ),
      getStack: () => Effect.succeed({ number: 1, fingerprint: "stack-version", layers: [] }),
      recoverOperation: never,
      getOperation: ({ operationId }) =>
        Effect.sync(() => {
          const found = prepared.find((operation) => operation.operationId === operationId);
          return found ? { ...found, status: "succeeded" as const } : null;
        }),
      prepareOperation: (operation) =>
        Effect.sync(() => {
          prepared.push(operation);
          return { ...operation, status: "prepared" };
        }),
      submitOperation: ({ operationId }) =>
        Effect.sync(() => {
          const operation = prepared.find((entry) => entry.operationId === operationId)!;
          if (operation.payload.kind === "labels") labels = [...operation.payload.labels].reverse();
          return { ...operation, status: "succeeded" };
        }),
    },
    ...(options.gate
      ? {
          readiness: {
            policyFor: () => Effect.succeed(options.gate!.policy),
            reviewFor: () => Effect.succeed({ status: "completed" as const }),
          },
        }
      : {}),
  });
  const call = (
    request: Parameters<typeof handler>[3],
    target: SourceControlPullRequestRef = { ...ref, provider: forge },
  ) => callWithLinks(request, [target]);
  const callWithLinks = (
    request: Parameters<typeof handler>[3],
    links: readonly SourceControlPullRequestRef[],
  ) => Effect.runPromise(handler(thread, undefined, links, request));
  const merge = (expectedHeadSha: string) =>
    call({
      name: "pull_request_merge",
      input: { expectedHeadSha, stack: true, method: "squash" },
    });
  return {
    call,
    callWithLinks,
    dispatched,
    merge,
    prepared,
    resolved,
    contentReads,
    checkReads: () => checkReads,
    identityLookups: () => identityLookups,
  };
}

const plainMergeRequest = {
  name: "pull_request_merge" as const,
  input: { expectedHeadSha: "current-head" },
};

describe("pull request MCP routing", () => {
  it("links a PR it opens with the command prefix that starts the ship policy", async () => {
    const { call, dispatched } = fixture();
    await call({ name: "pull_request_create", input: { title: "Change", body: "Body" } });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.commandId).toMatch(/^pr-created:/);
    expect(isThreadCreatedPullRequestLink(dispatched[0]!.commandId)).toBe(true);
  });

  it("bounds the batch size and each URL at the tool boundary", () => {
    const decode = (urls: string[]) => decodePullRequestMcpRequest("link_pull_requests", { urls });
    expect(decode(Array(100).fill(detail.url))).toBeDefined();
    expect(() => decode(Array(101).fill(detail.url))).toThrow();
    expect(() => decode(["x".repeat(2049)])).toThrow();
  });

  it("reports committed links and failed dispatches separately", async () => {
    const { callWithLinks, dispatched } = fixture({ failDispatchNumber: 14 });
    await expect(
      callWithLinks(
        {
          name: "link_pull_requests",
          input: {
            urls: [13, 14, 15].map((number) => `https://github.com/team/repo/pull/${number}`),
          },
        },
        [],
      ),
    ).resolves.toEqual({
      linkedCount: 2,
      linked: [{ host: "github.com", repository: "team/repo", numbers: [13, 15] }],
      alreadyLinked: [],
      failed: [{ host: "github.com", repository: "team/repo", numbers: [14] }],
    });
    expect(dispatched).toHaveLength(2);
  });

  it("reports committed unlinks, failed dispatches and links remaining", async () => {
    const links = [12, 13, 14].map((number) => ({ ...ref, number }));
    const { callWithLinks } = fixture({
      knownStates: links.map((link) => ({
        key: formatSourceControlPullRequestKey(link),
        state: "merged",
      })),
      failDispatchNumber: 13,
    });
    await expect(
      callWithLinks({ name: "unlink_pull_requests", input: { states: ["merged"] } }, links),
    ).resolves.toEqual({
      unlinkedCount: 2,
      unlinked: [
        { host: "github.com", repository: "team/repo", state: "merged", numbers: [12, 14] },
      ],
      remaining: 1,
      failed: [{ host: "github.com", repository: "team/repo", state: "merged", numbers: [13] }],
    });
  });

  it("links unique URLs across repositories and reports already linked and invalid URLs", async () => {
    const { call, dispatched } = fixture();
    await expect(
      call({
        name: "link_pull_requests",
        input: {
          urls: [
            detail.url,
            "https://github.com/TEAM/Other/pull/14",
            "https://github.com/team/other/pull/14/files",
            "https://github.com/team/other/issues/14",
          ],
        },
      }),
    ).resolves.toEqual({
      linked: [{ host: "github.com", repository: "TEAM/Other", numbers: [14] }],
      alreadyLinked: [{ host: "github.com", repository: "team/repo", numbers: [12] }],
      linkedCount: 2,
      invalidUrls: ["https://github.com/team/other/issues/14"],
    });
    expect(dispatched).toMatchObject([
      { threadId: thread.id, pullRequest: { repository: "TEAM/Other", number: 14 } },
    ]);
  });

  it("unlinks every matching link and leaves open and unknown states alone", async () => {
    const { callWithLinks, dispatched } = fixture({
      knownStates: [
        { key: "github.com/team/repo#12", state: "merged" },
        { key: "github:github.com/team/repo#13", state: "closed" },
        { key: "github:github.com/team/repo#14", state: "open" },
      ],
    });
    await expect(
      callWithLinks(
        { name: "unlink_pull_requests", input: { states: ["closed", "merged"] } },
        [12, 13, 14, 15].map((number) => ({ ...ref, number })),
      ),
    ).resolves.toEqual({
      unlinked: [
        { host: "github.com", repository: "team/repo", state: "merged", numbers: [12] },
        { host: "github.com", repository: "team/repo", state: "closed", numbers: [13] },
      ],
      unlinkedCount: 2,
      remaining: 2,
    });
    expect(dispatched).toMatchObject([
      { threadId: thread.id, pullRequestUnlink: { number: 12 } },
      { threadId: thread.id, pullRequestUnlink: { number: 13 } },
    ]);
  });

  it("hands the stack fingerprint and reviewed head to the existing atomic operation", async () => {
    const { merge, prepared } = fixture();
    await expect(merge("current-head")).resolves.toMatchObject({ number: 12 });
    expect(prepared).toHaveLength(1);
    expect(prepared[0]).toMatchObject({
      accountGeneration: "forge-generation",
      expectedHeadOid: "current-head",
      payload: { kind: "stack", action: "merge", method: "squash", fingerprint: "stack-version" },
    });
  });

  it("gates agent merges on the ship policy and never merges excluded PRs", async () => {
    const decode = Schema.decodeUnknownSync(ShipPolicy);
    const merging = decode({ mode: "pr-review-merge" });
    const plainMerge = {
      name: "pull_request_merge" as const,
      input: { expectedHeadSha: "current-head" },
    };

    const unready = fixture({ gate: { policy: merging, unresolved: 1 } });
    await expect(unready.call(plainMerge)).rejects.toThrow(/Not ready to merge: 1 review thread/u);
    expect(unready.prepared).toEqual([]);

    const pending = fixture({ gate: { policy: merging, checkStatus: "pending" } });
    await expect(pending.call(plainMerge)).rejects.toThrow(/Checks still running/u);
    await expect(
      pending.call({ ...plainMerge, input: { ...plainMerge.input, auto: true } }),
    ).resolves.toMatchObject({ number: 12 });

    const release = fixture({
      gate: { policy: decode({ mode: "pr" }), headRefName: "release/prepare-0.1.16" },
    });
    await expect(release.call(plainMerge)).rejects.toThrow(/Agents never merge this PR/u);
    expect(release.prepared).toEqual([]);

    // Outside a merging policy, a merge the user asked for still goes through.
    const asked = fixture({ gate: { policy: decode({ mode: "pr" }), unresolved: 3 } });
    await expect(asked.call(plainMerge)).resolves.toMatchObject({ number: 12 });

    const readyCheck = fixture({ gate: { policy: merging } });
    await expect(readyCheck.call({ name: "pull_request_ready", input: {} })).resolves.toMatchObject(
      { ready: true, blockers: [], headSha: "current-head" },
    );
  });

  it("refuses merges on data it cannot verify, stacks and auto-merge without checks", async () => {
    const merging = Schema.decodeUnknownSync(ShipPolicy)({ mode: "pr-review-merge" });
    const plainMerge = {
      name: "pull_request_merge" as const,
      input: { expectedHeadSha: "current-head" },
    };
    const stale = fixture({ gate: { policy: merging, stale: true } });
    await expect(stale.call(plainMerge)).rejects.toThrow(/could not verify the PR details/u);
    expect(stale.prepared).toEqual([]);

    const stack = fixture({ gate: { policy: merging } });
    await expect(stack.merge("current-head")).rejects.toThrow(/one PR at a time/u);
    expect(stack.prepared).toEqual([]);

    const noChecks = fixture({ gate: { policy: merging, checkStatus: "none" } });
    await expect(
      noChecks.call({ ...plainMerge, input: { ...plainMerge.input, auto: true } }),
    ).rejects.toThrow(/No checks have reported/u);

    const truncated = fixture({ gate: { policy: merging, labelsTruncated: true } });
    await expect(truncated.call(plainMerge)).rejects.toThrow(/could not read every label/u);
  });

  it("keeps the built-in exclusions when the policy cannot be read", async () => {
    const release = fixture({ gate: { policy: null, headRefName: "release/prepare-0.1.16" } });
    await expect(release.call(plainMergeRequest)).rejects.toThrow(/Agents never merge this PR/u);
    // The user's list cannot lift them either.
    const lifted = fixture({
      gate: {
        policy: Schema.decodeUnknownSync(ShipPolicy)({
          mode: "pr",
          excludeLabels: [],
          excludeBranchPrefixes: [],
        }),
        labels: ["no-automerge"],
      },
    });
    await expect(lifted.call(plainMergeRequest)).rejects.toThrow(/labelled no-automerge/u);
  });

  it("merges a PR PR Hub does not track when the user asks outside a merging policy", async () => {
    const asked = fixture({
      gate: { policy: Schema.decodeUnknownSync(ShipPolicy)({ mode: "pr" }), untracked: true },
    });
    await expect(asked.call(plainMergeRequest)).resolves.toMatchObject({ number: 12 });
    expect(asked.prepared).toHaveLength(1);
  });

  it("reports PRs outside the thread's repository as not mergeable by agents", async () => {
    const other = fixture({
      gate: { policy: Schema.decodeUnknownSync(ShipPolicy)({ mode: "pr-review-merge" }) },
    });
    await expect(
      other.call({ name: "pull_request_ready", input: {} }, { ...ref, repository: "team/other" }),
    ).resolves.toMatchObject({ ready: false, blockers: [{ kind: "policy-off" }] });
  });

  it("refuses a stale merge revision before preparing any write", async () => {
    const { merge, prepared } = fixture();
    await expect(merge("previous-head")).rejects.toThrow(/head changed/u);
    expect(prepared).toEqual([]);
  });

  it("rejects writes outside the thread repository and reads outside its forge", async () => {
    const { call, prepared } = fixture();
    await expect(
      call(
        { name: "pull_request_merge", input: { expectedHeadSha: "current-head" } },
        {
          ...ref,
          repository: "team/another",
        },
      ),
    ).rejects.toThrow(/outside/u);
    await expect(
      call(
        { name: "pull_request_read", input: {} },
        {
          ...ref,
          host: "another.example",
        },
      ),
    ).rejects.toThrow(/outside/u);
    expect(prepared).toEqual([]);
  });

  it("reads PRs without a home repository only on a connected forge host, never writes", async () => {
    const { call, prepared, resolved } = fixture({ home: false, diff: "diff --git" });
    await expect(
      call({ name: "pull_request_read", input: { sections: ["diff"] } }),
    ).resolves.toMatchObject({ diff: "diff --git" });
    expect(resolved.at(-1)).toMatchObject({ host: "github.com", repository: "team/repo" });
    await expect(
      call({ name: "pull_request_read", input: {} }, { ...ref, host: "another.example" }),
    ).rejects.toThrow(/No connected account/u);
    await expect(
      call({ name: "pull_request_merge", input: { expectedHeadSha: "current-head" } }),
    ).rejects.toThrow(/no recognized forge/u);
    expect(prepared).toEqual([]);
  });

  describe("repository_file_read", () => {
    const file =
      (text: string | null, binary = false) =>
      () => ({
        kind: "file" as const,
        path: "src/a.ts",
        size: text?.length ?? 2_000_000,
        text,
        binary,
      });

    it("reads a file at the named PR's head", async () => {
      const { call, contentReads } = fixture({ content: file("export {};") });
      await expect(
        call({ name: "repository_file_read", input: { number: 12, path: "/src/a.ts" } }),
      ).resolves.toEqual({
        repository: "team/repo",
        revision: "current-head",
        path: "src/a.ts",
        kind: "file",
        size: 10,
        text: "export {};",
        truncated: false,
      });
      expect(contentReads).toEqual([
        { ref: { ...ref, number: 12 }, path: "src/a.ts", revision: "current-head" },
      ]);
    });

    it("looks the home repository up once per call, and fails the call when the lookup fails", async () => {
      const once = fixture({
        content: () => ({ kind: "directory", path: "", entries: [] }),
      });
      await once.call({
        name: "repository_file_read",
        input: { repository: "team/other", ref: "main" },
      });
      expect(once.identityLookups()).toBe(1);

      const failing = fixture({
        identityError: new SourceControlProviderError({
          provider: "github",
          operation: "identity",
          kind: "generic",
          detail: "git remote failed",
        }) as never,
        content: () => ({ kind: "directory", path: "", entries: [] }),
      });
      // Read-only tools must not fall back to "no home repository", which skips the host check.
      await expect(failing.call({ name: "pull_request_read", input: {} })).rejects.toThrow();
      expect(failing.resolved).toEqual([]);
    });

    it("lists a directory at an explicit revision of another repository on the forge", async () => {
      const { call, contentReads } = fixture({
        content: () => ({
          kind: "directory",
          path: "",
          entries: [{ name: "src", type: "dir", size: 0 }],
        }),
      });
      await expect(
        call({ name: "repository_file_read", input: { repository: "team/other", ref: "main" } }),
      ).resolves.toEqual({
        repository: "team/other",
        revision: "main",
        path: "",
        kind: "directory",
        entries: [{ name: "src", type: "dir", size: 0 }],
        truncated: false,
      });
      expect(contentReads[0]).toMatchObject({
        ref: { repository: "team/other" },
        revision: "main",
      });
    });

    it("caps file text and withholds binary or missing content", async () => {
      const big = fixture({ content: file("x".repeat(REPOSITORY_FILE_BYTE_LIMIT + 10)) });
      const capped = (await big.call({
        name: "repository_file_read",
        input: { path: "big.txt" },
      })) as { text: string; truncated: boolean };
      expect(capped.truncated).toBe(true);
      expect(capped.text).toHaveLength(REPOSITORY_FILE_BYTE_LIMIT);
      await expect(
        fixture({ content: file(null, true) }).call({
          name: "repository_file_read",
          input: { path: "logo.png" },
        }),
      ).resolves.toMatchObject({ text: null, note: expect.stringMatching(/Binary/u) });
      await expect(
        fixture({ content: file(null) }).call({
          name: "repository_file_read",
          input: { path: "huge.json" },
        }),
      ).resolves.toMatchObject({ text: null, note: expect.stringMatching(/too large/u) });
    });

    it("refuses traversal paths, unsupported forges and other hosts", async () => {
      const { call, contentReads } = fixture({ content: file("x") });
      for (const path of ["../secret", "src/../../x", "a//b", "a\\b"])
        await expect(call({ name: "repository_file_read", input: { path } })).rejects.toThrow(
          /repository root/u,
        );
      expect(contentReads).toEqual([]);
      await expect(
        fixture().call({ name: "repository_file_read", input: { path: "README.md" } }),
      ).rejects.toThrow(/not supported for this forge/u);
      const homeless = fixture({ home: false, content: file("x") });
      await expect(
        homeless.call({
          name: "repository_file_read",
          input: { pr: formatSourceControlPullRequestKey({ ...ref, host: "another.example" }) },
        }),
      ).rejects.toThrow(/No connected account/u);
      await expect(
        homeless.call({
          name: "repository_file_read",
          input: { pr: formatSourceControlPullRequestKey(ref), path: "README.md" },
        }),
      ).resolves.toMatchObject({ repository: "team/repo", revision: "current-head" });
    });
  });

  it("replays a named CI rerun without looking up the failed check again", async () => {
    const { call, prepared, checkReads } = fixture({
      checks: () => ({
        headOid: "current-head",
        checks: [{ name: "Tests", status: "failure", workflowRunId: "42" }],
      }),
    });
    const request = { name: "ci_rerun", input: { check: "Tests", operationId: "rerun" } } as const;
    await call(request);
    await call(request);
    await expect(call({ ...request, input: { ...request.input, check: "Lint" } })).rejects.toThrow(
      /already belongs/u,
    );
    expect(checkReads()).toBe(1);
    expect(prepared).toHaveLength(1);
  });

  it("replays a label update even when the normalized forge list changes order", async () => {
    const { call, prepared } = fixture();
    await call({
      name: "pull_request_update",
      input: { addLabels: ["one", "two"], operationId: "labels" },
    });
    await call({
      name: "pull_request_update",
      input: { addLabels: ["two", "one"], operationId: "labels" },
    });
    expect(prepared).toHaveLength(1);
  });

  it.each([
    ["gitlab", [{ id: 42, username: "alice" }], "42"],
    ["bitbucket", { values: [{ uuid: "{abc}", nickname: "alice" }] }, "{abc}"],
  ] as const)("resolves %s reviewer names to forge IDs", async (provider, candidates, id) => {
    const { call, prepared } = fixture({ provider, candidates });
    await call({ name: "pull_request_update", input: { requestReviewers: ["alice"] } });
    expect(prepared[0]?.payload).toEqual({ kind: "reviewers", reviewers: [id] });
  });

  it("keeps the Unicode-safe log tail within the byte budget", async () => {
    const { call } = fixture({
      checks: () => ({
        headOid: "current-head",
        checks: [{ id: "job", name: "Tests", status: "failure" }],
      }),
      log: { excerpt: "header\n" + "日本語".repeat(500) + "\nERROR final line", startLine: 8 },
    });
    const result = (await call({ name: "ci_logs", input: {} })) as {
      logs: { excerpt: string; truncated: boolean }[];
    };
    expect(result.logs[0]?.excerpt.endsWith("ERROR final line")).toBe(true);
    expect(result.logs[0]?.excerpt).not.toMatch(/header|\uFFFD/u);
    expect(Buffer.byteLength(result.logs[0]!.excerpt)).toBeLessThanOrEqual(3000);
    expect(result.logs[0]?.truncated).toBe(true);
  });

  it("pages top-level comments and diffs independently", async () => {
    const diff = "日本語".repeat(1400);
    const { call } = fixture({
      diff,
      comments: Array.from({ length: 13 }, (_, id) => ({ id, body: "comment" })),
    });
    const first = (await call({
      name: "pull_request_read",
      input: { sections: ["conversation", "diff"] },
    })) as {
      diff: string;
      nextDiffCursor: string;
      conversation: { nextCommentCursor: string };
    };
    const second = (await call({
      name: "pull_request_read",
      input: { diffCursor: first.nextDiffCursor },
    })) as { diff: string };
    expect(first.diff + second.diff).toBe(diff);
    await expect(
      call({
        name: "pull_request_read",
        input: { commentCursor: first.conversation.nextCommentCursor },
      }),
    ).resolves.toMatchObject({
      conversation: { comments: [{ id: "12" }], nextCommentCursor: null },
    });
  });

  it("pages a repository list and rejects cursors for different filters", async () => {
    const { call } = fixture({
      pullRequests: [1, 2, 3].map((number) => ({
        ...detail,
        number,
        state: "open",
        body: "",
        raw: {},
      })),
    });
    const first = (await call({ name: "pull_request_list", input: { limit: 1 } })) as {
      nextCursor: string;
    };
    await expect(
      call({ name: "pull_request_list", input: { cursor: first.nextCursor, limit: 1 } }),
    ).resolves.toMatchObject({ pullRequests: [{ number: 2 }] });
    await expect(
      call({ name: "pull_request_list", input: { cursor: first.nextCursor, state: "closed" } }),
    ).rejects.toThrow(/list changed/u);
  });

  it.each([
    ["github", "987"],
    ["gitlab", "discussion"],
  ] as const)("uses the native %s reply target", async (provider, replyTo) => {
    const { call, prepared } = fixture({
      provider,
      reviewThreads: [
        { id: "discussion", comments: [{ id: "node", databaseId: 987, path: "file.ts" }] },
      ],
    });
    await call({
      name: "pull_request_respond",
      input: { reviewThreadId: "discussion", body: "Reply" },
    });
    expect(prepared[0]?.payload).toEqual({ kind: "comment", body: "Reply", replyTo });
  });

  it("pages replies in a selected discussion", async () => {
    const { call } = fixture({
      reviewThreads: [
        {
          id: "discussion",
          comments: Array.from({ length: 13 }, (_, index) => ({
            id: String(index),
            path: "file.ts",
            body: "Reply",
          })),
        },
      ],
    });
    const first = (await call({
      name: "pull_request_read",
      input: { reviewThreadId: "discussion" },
    })) as {
      conversation: { nextReplyCursor: string };
    };
    await expect(
      call({
        name: "pull_request_read",
        input: {
          reviewThreadId: "discussion",
          replyCursor: first.conversation.nextReplyCursor,
        },
      }),
    ).resolves.toMatchObject({ conversation: { replies: [{ id: "12" }], nextReplyCursor: null } });
  });
});
