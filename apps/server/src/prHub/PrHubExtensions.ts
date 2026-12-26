import { cleanupLocalPrBranch } from "./localBranchCleanup.ts";
import {
  GITHUB_AUTO_MERGE_QUERY,
  gitHubAutoMergeAvailable,
  gitHubAutoMergeHasWriteAccess,
} from "./githubAutoMerge.ts";
import { createHash } from "node:crypto";
import { Effect, Layer, Schema, Semaphore, ServiceMap } from "effect";
import { SqlClient } from "effect/unstable/sql";
import {
  ForgeOperation,
  PrHubPeek,
  ThreadId,
  type ForgeOperationInput,
  type ForgePrepareOperationInput,
  type PrHubCheckLog,
  type PrHubCheckLogInput,
  type PrHubCheckLogUnavailable,
  type PrHubChecksInput,
  type PrHubChecksResult,
  type PrHubPeekInput,
  type PrHubSnapshot,
  type SourceControlPullRequestRef,
  type PrHubStackInput,
  type PrHubCompletionsInput,
  type PrHubThreadLink,
  type PrHubViewedFilesInput,
  type PrHubSetViewedFileInput,
} from "@t3tools/contracts";
import {
  parseSourceControlPullRequestKey,
  formatSourceControlPullRequestKey,
  sourceControlPullRequestKeysEqual,
} from "@t3tools/shared/sourceControl";
import { resolvePrReviewPosition, type PrReviewPosition } from "@t3tools/shared/prReview";
import { prHubPeekFromTracked } from "@t3tools/shared/prHub";
import { ServerConfig } from "../config.ts";
import { GITHUB_CLI_LOGS_UNSUPPORTED } from "../git/githubApi.ts";
import { SourceControlProviderError } from "../sourceControl/SourceControlProvider.ts";
import { PrHubFederation, type PrHubAccountRuntime } from "./Layers/PrHubFederation.ts";
import {
  forgeComparison,
  forgeComments,
  forgeReviewThreads,
  forgeUserMatches,
} from "./forgeModel.ts";
import { readGitHubStack } from "./githubStacks.ts";
import { mapGitHubCliError } from "../sourceControl/GitHubSourceControlProvider.ts";
import { readThreadPullRequestLinks } from "./threadLinks.ts";
import { peekFactsFromRaw, peekIsoDate } from "./prHubPeekFacts.ts";
import { excerptCheckLog } from "./checkLog.ts";
import { GITHUB_CHECKS_QUERY, readGitHubChecks } from "./githubChecks.ts";

const branchDeletionUrl = (ref: SourceControlPullRequestRef) =>
  `https://${ref.host}/${ref.repository}/${ref.provider === "gitlab" ? "-/merge_requests" : "pull"}/${ref.number}`;

/** Checks change while a pull request is open, so a read is reused only briefly. */
const CHECKS_CACHE_MS = 15_000;
const LOG_JOB_CACHE_MS = 10 * 60_000;

const failure = (detail: string, kind: SourceControlProviderError["kind"] = "generic") =>
  new SourceControlProviderError({
    provider: "github",
    operation: "prHub.extensions",
    kind,
    detail,
  });
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
      : item,
  );
const marker = (id: string, key: string, account: string) =>
  `<!-- f5-forge-operation:${createHash("sha256")
    .update(JSON.stringify([account, key, id]))
    .digest("hex")} -->`;
export class PrHubExtensions extends ServiceMap.Service<
  PrHubExtensions,
  Effect.Success<typeof makePrHubExtensions>
>()("t3/prHub/PrHubExtensions") {}
export const makePrHubExtensions = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const sql = yield* SqlClient.SqlClient;
  const federation = yield* PrHubFederation;
  const config = yield* ServerConfig;
  const gates = new Map<string, Semaphore.Semaphore>();
  const peekCache = new Map<string, { expires: number; value: PrHubPeek }>();
  const checksCache = new Map<string, { expires: number; value: PrHubChecksResult }>();
  const logCache = new Map<string, PrHubCheckLog>();
  /** Finished jobs already seen among a pull request's checks, by when to forget them. */
  const logJobs = new Map<string, number>();
  const permit = yield* Semaphore.make(2);
  // A log download can hold its slot for half a minute; link previews must not wait on it.
  const checksPermit = yield* Semaphore.make(2);
  const summaryRefreshes = new Map<string, { refreshAgain: boolean }>();
  const db = <A, E>(value: Effect.Effect<A, E>) =>
    value.pipe(Effect.mapError(() => failure("PR Hub storage is unavailable.")));
  const refFor = (key: string) => {
    const ref = parseSourceControlPullRequestKey(key);
    return ref ? Effect.succeed(ref) : Effect.fail(failure("Invalid pull request reference."));
  };
  const resolve = (input: { key: string; accountGeneration?: string | undefined }) =>
    Effect.gen(function* () {
      const runtime = yield* federation.resolve(input);
      const ref = yield* refFor(input.key);
      if (ref.provider !== runtime.account.provider || ref.host !== runtime.account.host)
        return yield* failure("The account does not own this provider host.", "forbidden");
      const snapshot = yield* runtime.hub.getSnapshot;
      if (
        input.accountGeneration !== undefined &&
        snapshot.account?.generation !== input.accountGeneration
      )
        return yield* failure(
          "The account changed. Refresh PR Hub before continuing.",
          "forbidden",
        );
      return { runtime, ref, snapshot };
    });
  const peek = (input: PrHubPeekInput) =>
    Effect.gen(function* () {
      const ref = yield* federation.parseUrl(input.url);
      if (!ref) return null;
      const runtime = yield* federation.resolve(input);
      if (runtime.account.provider !== ref.provider || runtime.account.host !== ref.host)
        return yield* new SourceControlProviderError({
          provider: ref.provider,
          operation: "prHub.peek",
          kind: "forbidden",
          detail: "Link preview account mismatch.",
          code: "PrHubAccountMismatch",
        });
      const snapshot = yield* runtime.hub.getSnapshot.pipe(
        Effect.catchCause(() => Effect.succeed(null)),
      );
      const key = formatSourceControlPullRequestKey(ref);
      const tracked =
        snapshot?.pullRequests.find((pr) => sourceControlPullRequestKeysEqual(pr.key, key)) ??
        snapshot?.recentlyResolved.find((pr) => sourceControlPullRequestKeysEqual(pr.key, key));
      if (tracked)
        return yield* Schema.decodeUnknownEffect(PrHubPeek)(prHubPeekFromTracked(tracked)).pipe(
          Effect.mapError(() => failure("Invalid link preview.", "invalid_response")),
        );

      return yield* permit.withPermits(1)(
        Effect.gen(function* () {
          const identity = JSON.stringify([runtime.account.id, runtime.account.generation, key]);
          const cached = peekCache.get(identity);
          if (cached && cached.expires > Date.now()) return cached.value;
          const detail = yield* runtime.provider.getDetail(ref);
          const facts = yield* Schema.decodeUnknownEffect(PrHubPeek)({
            provider: ref.provider,
            host: ref.host,
            repository: ref.repository,
            number: ref.number,
            title: detail.title.slice(0, 1000),
            url: detail.url,
            state: detail.state ?? "open",
            ...peekFactsFromRaw(detail.raw),
            updatedAt: peekIsoDate(detail.updatedAt),
          }).pipe(Effect.mapError(() => failure("Invalid link preview.", "invalid_response")));
          peekCache.delete(identity);
          peekCache.set(identity, { expires: Date.now() + 60000, value: facts });
          while (peekCache.size > 128) peekCache.delete(peekCache.keys().next().value!);
          return facts;
        }),
      );
    });
  const getStack = (input: PrHubStackInput) =>
    Effect.gen(function* () {
      const { runtime, ref } = yield* resolve(input);
      return runtime.github ? yield* readGitHubStack(runtime.github, config.cwd, ref) : null;
    });
  const getViewedFiles = (input: PrHubViewedFilesInput) =>
    Effect.gen(function* () {
      const { runtime } = yield* resolve(input);
      if (runtime.github) {
        const context = yield* runtime.github
          .getCredentialContext({ cwd: config.cwd, host: runtime.account.host })
          .pipe(Effect.mapError(mapGitHubCliError));
        const [owner, name] = (yield* refFor(input.key)).repository.split("/");
        const number = (yield* refFor(input.key)).number;
        const viewed: string[] = [];
        let cursor: string | null = null;
        for (let page = 0; page < 10; page++) {
          const response = yield* runtime.github
            .request({
              cwd: config.cwd,
              context,
              method: "POST",
              endpoint: "graphql",
              body: {
                query:
                  "query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){headRefOid baseRefOid files(first:100,after:$cursor){nodes{path viewerViewedState} pageInfo{hasNextPage endCursor}}}}}",
                variables: { owner, name, number, cursor },
              },
            })
            .pipe(Effect.mapError(mapGitHubCliError));
          const body = response.body as {
            errors?: unknown[];
            data?: {
              repository?: {
                pullRequest?: {
                  headRefOid: string;
                  baseRefOid: string;
                  files?: {
                    nodes?: { path: string; viewerViewedState: string }[];
                    pageInfo?: { hasNextPage: boolean; endCursor?: string };
                  };
                };
              };
            };
          };
          if (response.status >= 400 || body?.errors?.length)
            return yield* failure("GitHub viewed-file read failed.", "invalid_response");
          const pr = body?.data?.repository?.pullRequest;
          if (!pr || pr.headRefOid !== input.headOid || pr.baseRefOid !== input.baseOid) return [];
          for (const file of pr.files?.nodes ?? [])
            if (file.viewerViewedState === "VIEWED") viewed.push(file.path);
          if (!pr.files?.pageInfo?.hasNextPage) return viewed;
          const next = pr.files.pageInfo.endCursor;
          if (!next || next === cursor)
            return yield* failure("Invalid viewed-file cursor.", "invalid_response");
          cursor = next;
        }
        return yield* failure(
          "The viewed-file connection exceeds the bounded read limit.",
          "unsupported",
        );
      }
      return (yield* db(
        sql<{
          path: string;
        }>`SELECT path FROM pr_hub_viewed_files WHERE account_id=${runtime.account.id} AND pr_key=${input.key} AND head_oid=${input.headOid} AND base_oid=${input.baseOid}`,
      )).map((row) => row.path);
    });
  const setViewedFile = (input: PrHubSetViewedFileInput) =>
    Effect.gen(function* () {
      const { runtime, ref } = yield* resolve(input);
      const detail = yield* runtime.provider.getDetail(ref);
      const comparison = forgeComparison(ref, detail);
      if (
        detail.headRefOid !== input.headOid ||
        !comparison ||
        comparison.baseOid !== input.baseOid
      )
        return yield* failure(
          "The file revision changed. Refresh before marking it viewed.",
          "forbidden",
        );
      if (runtime.github) {
        const context = yield* runtime.github
          .getCredentialContext({ cwd: config.cwd, host: ref.host })
          .pipe(Effect.mapError(mapGitHubCliError));
        const id = detail.raw.node_id;
        const response = yield* runtime.github
          .request({
            cwd: config.cwd,
            context,
            method: "POST",
            endpoint: "graphql",
            body: {
              query: `mutation($id:ID!,$path:String!){${input.viewed ? "markFileAsViewed" : "unmarkFileAsViewed"}(input:{pullRequestId:$id,path:$path}){pullRequest{id}}}`,
              variables: { id, path: input.path },
            },
          })
          .pipe(Effect.mapError(mapGitHubCliError));
        const result = response.body as { errors?: unknown[]; data?: Record<string, unknown> };
        if (
          response.status >= 400 ||
          result?.errors?.length ||
          !result?.data?.[input.viewed ? "markFileAsViewed" : "unmarkFileAsViewed"]
        )
          return yield* failure(
            "GitHub did not confirm the viewed-file update.",
            "invalid_response",
          );
      } else if (input.viewed)
        yield* db(
          sql`INSERT INTO pr_hub_viewed_files(account_id,pr_key,path,head_oid,base_oid) VALUES(${runtime.account.id},${input.key},${input.path},${input.headOid},${input.baseOid}) ON CONFLICT DO NOTHING`,
        );
      else
        yield* db(
          sql`DELETE FROM pr_hub_viewed_files WHERE account_id=${runtime.account.id} AND pr_key=${input.key} AND path=${input.path} AND head_oid=${input.headOid} AND base_oid=${input.baseOid}`,
        );
      return yield* getViewedFiles(input);
    });
  const getThreadLinks = (threadId: ThreadId, limit: 50 | "all" = 50) =>
    readThreadPullRequestLinks(threadId, limit).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError((error) =>
        failure(
          error._tag === "SchemaError"
            ? "Invalid stored pull request links."
            : "PR Hub storage is unavailable.",
        ),
      ),
    );
  const getThreadsForPr = (key: string) =>
    Effect.gen(function* () {
      const ref = yield* refFor(key);
      const rows = yield* db(
        sql<{
          threadId: string;
          title: string;
        }>`SELECT DISTINCT t.thread_id AS "threadId", t.title FROM projection_thread_pull_requests p JOIN projection_threads t ON t.thread_id=p.thread_id WHERE p.provider=${ref.provider} AND p.host=${ref.host} AND p.repository=${ref.repository} COLLATE NOCASE AND p.number=${ref.number} AND t.deleted_at IS NULL ORDER BY t.created_at DESC LIMIT 50`,
      );
      return rows.map((row) => ({ ...row, threadId: ThreadId.makeUnsafe(row.threadId) }));
    });
  const PR_THREAD_LINKS_PER_ROW = 25;
  /** Linked threads for a page of pull requests in one read; keys without links are absent. */
  const getThreadsForPrs = (keys: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const refs = keys.flatMap((key) => {
        const ref = parseSourceControlPullRequestKey(key);
        return ref ? [{ key, ...ref }] : [];
      });
      if (refs.length === 0) return {};
      const rows = yield* db(
        sql<{
          key: string;
          threadId: string;
          title: string;
        }>`SELECT DISTINCT json_extract(k.value, '$.key') AS key, t.thread_id AS "threadId", t.title
          FROM json_each(${JSON.stringify(refs)}) k
          JOIN projection_thread_pull_requests p
            ON p.provider = json_extract(k.value, '$.provider') AND p.host = json_extract(k.value, '$.host')
            AND p.repository = json_extract(k.value, '$.repository') COLLATE NOCASE AND p.number = json_extract(k.value, '$.number')
          JOIN projection_threads t ON t.thread_id = p.thread_id
          WHERE t.deleted_at IS NULL
          ORDER BY t.created_at DESC`,
      );
      const links: Record<string, PrHubThreadLink[]> = {};
      for (const row of rows) {
        const list = (links[row.key] ??= []);
        // A row shows a couple of chips, but it also looks through these for a thread that is
        // still running before it offers to start another agent. A short list would hide a
        // running thread behind newer finished ones, so the cap only bounds the payload.
        if (list.length < PR_THREAD_LINKS_PER_ROW)
          list.push({ threadId: ThreadId.makeUnsafe(row.threadId), title: row.title });
      }
      return links;
    });
  const validate = (runtime: PrHubAccountRuntime, input: ForgePrepareOperationInput) => {
    const p = input.payload,
      caps = runtime.provider.forgeCapabilities;
    let supported = false;
    switch (p.kind) {
      case "stack":
        supported = caps.stacks && caps.stackActions;
        break;
      case "action":
        supported =
          (!p.deleteBranch ||
            ((p.action === "merge" || p.action === "close") &&
              runtime.account.provider !== "gitlab" &&
              caps.actions.includes("delete-branch") &&
              !!runtime.provider.deletePullRequestBranch)) &&
          (p.action !== "delete-branch" || !!runtime.provider.deletePullRequestBranch) &&
          (p.action !== "rerun-failed-checks" || caps.checks.rerun) &&
          (p.workflowRunId === undefined ||
            (p.action === "rerun-failed-checks" && !!runtime.provider.workflowRuns)) &&
          caps.actions.includes(p.action) &&
          (!p.method ||
            (p.action === "update-branch" ? caps.updateMethods : caps.mergeMethods).includes(
              p.method,
            ));
        break;
      case "comment":
        supported =
          caps.comment &&
          (!p.path || caps.review.inlineComment) &&
          (!p.replyTo || caps.review.reply);
        break;
      case "review":
        supported =
          caps.review.verdicts.includes(p.verdict) &&
          (!p.comments?.length ||
            (runtime.account.provider === "github" && caps.review.inlineComment));
        break;
      case "edit":
        supported = caps.edit.changeRequest;
        break;
      case "edit-comment":
        supported = caps.edit.comment;
        break;
      case "reviewers":
        supported = caps.reviewers.request;
        break;
      case "labels":
        supported = caps.labels;
        break;
      case "reaction":
        supported = caps.reactions;
        break;
      case "thread-state":
        supported = caps.review.resolve;
        break;
    }
    return supported
      ? Effect.void
      : Effect.fail(failure("This forge does not advertise this operation.", "unsupported"));
  };
  // Read permissions again before preparation and dispatch: a saved preview grants no authority.
  const validateItem = (
    runtime: PrHubAccountRuntime,
    ref: import("@t3tools/contracts").SourceControlPullRequestRef,
    payload: ForgePrepareOperationInput["payload"],
  ) =>
    Effect.gen(function* () {
      if (
        ref.provider === "github" &&
        payload.kind === "action" &&
        payload.action === "enable-auto-merge"
      ) {
        const [owner, name] = ref.repository.split("/");
        const availability = yield* runtime.provider.query({
          cwd: config.cwd,
          host: ref.host,
          document: GITHUB_AUTO_MERGE_QUERY,
          variables: { owner, name, number: ref.number },
        });
        if (!gitHubAutoMergeHasWriteAccess(availability))
          return yield* failure(
            "Auto-merge requires write access to this repository.",
            "forbidden",
          );
        if (!gitHubAutoMergeAvailable(availability))
          return yield* failure(
            "Auto-merge is unavailable for the current repository or pull request state. Refresh before retrying.",
          );
      }
      if (payload.kind === "edit-comment") {
        const comments = forgeComments(yield* runtime.provider.getComments(ref));
        const comment = comments.find((comment) => String(comment.id) === payload.commentId);
        if (
          !comment ||
          comment.system === true ||
          comment.isDeleted === true ||
          comment.kind === "review" ||
          (typeof comment.canEdit === "boolean"
            ? !comment.canEdit
            : !forgeUserMatches(comment.author ?? comment.user, runtime.account))
        )
          return yield* failure(
            "You cannot edit this comment. Refresh its permissions.",
            "forbidden",
          );
      } else if (payload.kind === "thread-state") {
        const threads = forgeReviewThreads(
          yield* runtime.provider.getReviewThreads(ref),
          runtime.provider,
        );
        const thread = threads.find((thread) => thread.id === payload.threadId);
        if (
          !thread ||
          thread.canResolve === false ||
          !(payload.resolved ? thread.viewerCanResolve : thread.viewerCanUnresolve)
        )
          return yield* failure(
            "You cannot change this thread's resolution. Refresh its permissions.",
            "forbidden",
          );
      }
    });
  const load = (accountId: string, id: string) =>
    Effect.gen(function* () {
      const rows = yield* db(
        sql<{
          payloadJson: string;
          status: ForgeOperation["status"];
          progressJson: string | null;
          resultJson: string | null;
        }>`SELECT payload_json AS "payloadJson",status,progress_json AS "progressJson",result_json AS "resultJson" FROM forge_operations WHERE account_id=${accountId} AND operation_id=${id}`,
      );
      if (!rows[0]) return null;
      const operation = yield* Schema.decodeUnknownEffect(ForgeOperation)({
        ...JSON.parse(rows[0].payloadJson),
        status: rows[0].status,
        ...(rows[0].resultJson ? JSON.parse(rows[0].resultJson) : {}),
      }).pipe(Effect.mapError(() => failure("Invalid saved operation.")));
      return {
        operation,
        progress: rows[0].progressJson
          ? (JSON.parse(rows[0].progressJson) as {
              commentDone?: boolean;
              verdictStarted?: boolean;
              uuid?: string;
              completed?: number;
              actionDone?: boolean;
              branchDeletionStarted?: boolean;
              /** Workflow runs a re-run asked to restart, with the attempt each was on. */
              reruns?: Array<{ id: number; attempt: number }>;
            })
          : {},
      };
    });
  const prepareOperation = (input: ForgePrepareOperationInput) =>
    Effect.gen(function* () {
      const { runtime, ref } = yield* resolve(input);
      yield* validate(runtime, input);
      yield* validateItem(runtime, ref, input.payload);
      const deletingBranch =
        input.payload.kind === "action" && input.payload.action === "delete-branch";
      const detail = yield* runtime.provider.getDetail(
        ref,
        deletingBranch ? { branchPermission: true } : undefined,
      );
      if (
        input.payload.kind === "action" &&
        input.payload.action === "delete-branch" &&
        detail.state !== "closed" &&
        detail.state !== "merged"
      )
        return yield* failure(
          "Close or merge the PR before preparing branch deletion.",
          "forbidden",
        );
      if (deletingBranch && ref.provider === "gitlab" && detail.viewerCanDeleteBranch !== true)
        return yield* failure(
          "GitLab does not allow you to delete this source branch.",
          "forbidden",
        );
      if (!input.expectedHeadOid || detail.headRefOid !== input.expectedHeadOid)
        return yield* failure(
          "The pull request changed. Refresh before preparing the operation.",
          "forbidden",
        );
      if (input.payload.kind === "comment" && input.payload.path) {
        const p = input.payload;
        if (
          !p.baseOid ||
          forgeComparison(ref, detail)?.baseOid !== p.baseOid ||
          !p.line ||
          p.line < 1 ||
          !p.side
        )
          return yield* failure(
            "The inline comment comparison changed or is incomplete.",
            "forbidden",
          );
      }
      const prior = yield* load(runtime.account.id, input.operationId);
      if (prior) {
        if (
          canonical({ ...prior.operation, status: undefined, error: undefined }) !==
          canonical({ ...input, status: undefined, error: undefined })
        )
          return yield* failure(
            "The operation ID is already bound to another payload.",
            "forbidden",
          );
        return prior.operation;
      }
      const key = formatSourceControlPullRequestKey(ref);
      const pending = yield* db(
        sql`SELECT operation_id FROM forge_operations WHERE account_id=${runtime.account.id} AND pr_key=${key} AND status IN ('running','outcome_unknown')`,
      );
      if (pending.length)
        return yield* failure(
          "Resolve the existing operation before preparing another for this pull request.",
          "forbidden",
        );
      yield* db(
        sql`INSERT INTO forge_operations(account_id,operation_id,pr_key,payload_json,status) VALUES(${runtime.account.id},${input.operationId},${key},${JSON.stringify(input)},'prepared') ON CONFLICT DO NOTHING`,
      );
      return (yield* load(runtime.account.id, input.operationId))!.operation;
    });
  const update = (
    account: string,
    id: string,
    status: ForgeOperation["status"],
    error?: string,
    warning?: string,
  ) =>
    db(
      sql`UPDATE forge_operations SET status=${status},result_json=${error || warning ? JSON.stringify({ ...(error ? { error } : {}), ...(warning ? { warning } : {}) }) : null} WHERE account_id=${account} AND operation_id=${id}`,
    );
  const progress = (account: string, id: string, value: unknown) =>
    db(
      sql`UPDATE forge_operations SET progress_json=${JSON.stringify(value)} WHERE account_id=${account} AND operation_id=${id}`,
    );
  const gateFor = (account: string) =>
    Effect.gen(function* () {
      let gate = gates.get(account);
      if (!gate) {
        gate = yield* Semaphore.make(1);
        gates.set(account, gate);
      }
      return gate;
    });
  const submitOperation = (input: ForgeOperationInput) =>
    Effect.gen(function* () {
      const { runtime, ref } = yield* resolve(input);
      const gate = yield* gateFor(runtime.account.id);
      return yield* gate.withPermits(1)(
        Effect.uninterruptible(
          Effect.gen(function* () {
            const saved = yield* load(runtime.account.id, input.operationId);
            if (
              !saved ||
              saved.operation.key !== input.key ||
              saved.operation.accountGeneration !== input.accountGeneration
            )
              return yield* failure("Saved operation identity mismatch.", "forbidden");
            if (saved.operation.status !== "prepared") return saved.operation;
            yield* validate(runtime, saved.operation);
            yield* validateItem(runtime, ref, saved.operation.payload);
            const detail = yield* runtime.provider.getDetail(ref);
            if (detail.headRefOid !== saved.operation.expectedHeadOid)
              return yield* failure(
                "The pull request changed. Prepare a new operation.",
                "forbidden",
              );
            const p = saved.operation.payload,
              id = input.operationId,
              account = runtime.account.id;
            const claimed = yield* db(
              sql`UPDATE forge_operations SET status='running' WHERE account_id=${account} AND operation_id=${id} AND status IN ('prepared','outcome_unknown') RETURNING operation_id`,
            );
            if (!claimed.length) return (yield* load(account, id))!.operation;
            const tag = marker(id, input.key, account);
            const commentBody = (body: string) => `${body}\n\n${tag}`;
            let dispatched = 0;
            let branchWarning: string | undefined;
            let rerunWarning: string | undefined;
            const dispatch = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              Effect.suspend(() => {
                dispatched++;
                return effect;
              });
            const run = Effect.gen(function* () {
              switch (p.kind) {
                case "comment": {
                  let position: PrReviewPosition | undefined;
                  let oldPath: string | undefined;
                  if (p.path) {
                    if (
                      !p.baseOid ||
                      forgeComparison(ref, detail)?.baseOid !== p.baseOid ||
                      !p.line ||
                      !p.side
                    )
                      return yield* failure("The inline comment comparison changed.", "forbidden");
                    const files = yield* runtime.provider.getFiles(ref);
                    const file = files.find((file) => file.path === p.path);
                    const resolved = file?.patch
                      ? resolvePrReviewPosition(
                          {
                            path: p.path,
                            line: p.line,
                            side: p.side === "old" ? "LEFT" : "RIGHT",
                          },
                          file.patch,
                        )
                      : null;
                    if (!resolved)
                      return yield* failure(
                        "The inline comment line is outside the complete diff.",
                        "forbidden",
                      );
                    const latest = yield* runtime.provider.getDetail(ref);
                    if (
                      latest.headRefOid !== saved.operation.expectedHeadOid ||
                      forgeComparison(ref, latest)?.baseOid !== p.baseOid
                    )
                      return yield* failure(
                        "The inline comment comparison changed while loading files.",
                        "forbidden",
                      );
                    position = resolved;
                    oldPath = file?.previousPath ?? p.path;
                  }
                  return yield* dispatch(
                    runtime.provider.writeComment({
                      ref,
                      body: commentBody(p.body),
                      ...(p.path
                        ? {
                            path: p.path,
                            ...(position ? { position } : {}),
                            ...(oldPath ? { oldPath } : {}),
                            ...(p.line === undefined ? {} : { line: p.line }),
                            ...(p.side === undefined ? {} : { side: p.side }),
                            headSha: saved.operation.expectedHeadOid,
                            baseSha: String(
                              detail.raw.diff_refs && typeof detail.raw.diff_refs === "object"
                                ? ((detail.raw.diff_refs as { base_sha?: string }).base_sha ?? "")
                                : "",
                            ),
                            startSha: String(
                              detail.raw.diff_refs && typeof detail.raw.diff_refs === "object"
                                ? ((detail.raw.diff_refs as { start_sha?: string }).start_sha ?? "")
                                : "",
                            ),
                          }
                        : {}),
                      ...(p.replyTo ? { replyTo: p.replyTo } : {}),
                    }),
                  );
                }
                case "review": {
                  if (p.comments?.length) {
                    if (!p.baseOid || forgeComparison(ref, detail)?.baseOid !== p.baseOid)
                      return yield* failure("The inline review comparison changed.", "forbidden");
                    const files = yield* runtime.provider.getFiles(ref);
                    for (const comment of p.comments) {
                      const patch = files.find((file) => file.path === comment.path)?.patch;
                      if (
                        !patch ||
                        !resolvePrReviewPosition(
                          {
                            path: comment.path,
                            line: comment.line,
                            side: comment.side === "old" ? "LEFT" : "RIGHT",
                          },
                          patch,
                        )
                      )
                        return yield* failure(
                          "An inline review line is outside the complete diff.",
                          "forbidden",
                        );
                    }
                    const latest = yield* runtime.provider.getDetail(ref);
                    if (
                      latest.headRefOid !== saved.operation.expectedHeadOid ||
                      forgeComparison(ref, latest)?.baseOid !== p.baseOid
                    )
                      return yield* failure(
                        "The inline review comparison changed while loading files.",
                        "forbidden",
                      );
                  }
                  const separated = ref.provider === "gitlab" || ref.provider === "bitbucket";
                  if (
                    separated &&
                    p.verdict !== "comment" &&
                    p.body.trim() &&
                    !saved.progress.commentDone
                  ) {
                    yield* dispatch(
                      runtime.provider.writeComment({ ref, body: commentBody(p.body) }),
                    );
                    saved.progress.commentDone = true;
                    yield* progress(account, id, saved.progress);
                  }
                  saved.progress.verdictStarted = true;
                  yield* progress(account, id, saved.progress);
                  return yield* dispatch(
                    runtime.provider.submitReview({
                      ref,
                      body: separated && p.verdict !== "comment" ? "" : commentBody(p.body),
                      verdict: p.verdict,
                      headSha: saved.operation.expectedHeadOid,
                      ...(p.comments?.length ? { comments: p.comments } : {}),
                    }),
                  );
                }
                case "action": {
                  if (p.action === "delete-branch") {
                    if (!runtime.provider.deletePullRequestBranch)
                      return yield* failure("This forge cannot delete branches.", "unsupported");
                    const deleted = yield* dispatch(
                      runtime.provider.deletePullRequestBranch({
                        cwd: config.cwd,
                        url: branchDeletionUrl(ref),
                        expectedHeadOid: saved.operation.expectedHeadOid,
                      }),
                    );
                    if (ref.provider !== "gitlab")
                      branchWarning = yield* cleanupLocalPrBranch(deleted);
                    return null;
                  }
                  const workflowRuns = runtime.provider.workflowRuns;
                  if (p.action === "rerun-failed-checks" && workflowRuns) {
                    const failedRuns = yield* workflowRuns.listFailed({
                      ref,
                      expectedHeadOid: saved.operation.expectedHeadOid,
                    });
                    const failed =
                      p.workflowRunId === undefined
                        ? failedRuns
                        : failedRuns.filter((run) => run.id === p.workflowRunId);
                    const reruns: Array<{ id: number; attempt: number }> = [];
                    const refused: string[] = [];
                    for (const target of failed) {
                      // Saved before the request, so recovery checks exactly the runs that
                      // may have been restarted, and none that was never asked for.
                      reruns.push({ id: target.id, attempt: target.attempt });
                      yield* progress(account, id, { reruns });
                      dispatched++;
                      const sent = yield* Effect.result(
                        workflowRuns.rerunFailedJobs({ ref, runId: target.id }),
                      );
                      // Sent, and neither accepted nor refused: recovery finds out.
                      if (sent._tag === "Failure" && sent.failure.requestDispatched !== false)
                        return yield* Effect.fail(sent.failure);
                      const reason = sent._tag === "Success" ? sent.success : sent.failure.detail;
                      if (reason === null) continue;
                      // This run was not restarted; the remaining runs still get their turn.
                      refused.push(reason);
                      reruns.pop();
                      dispatched--;
                      yield* progress(account, id, { reruns });
                    }
                    if (reruns.length === 0)
                      return yield* new SourceControlProviderError({
                        provider: ref.provider,
                        operation: "rerun-failed-checks",
                        kind: "invalid_response",
                        detail: refused[0] ?? "No failed run could be re-run.",
                        requestDispatched: false,
                      });
                    if (refused.length > 0)
                      rerunWarning = `${reruns.length} of ${failed.length} failed runs were restarted. ${refused[0]}`;
                    return null;
                  }
                  yield* dispatch(
                    runtime.provider.performAction({
                      ref,
                      action: p.action,
                      ...(p.method ? { method: p.method } : {}),
                      expectedHeadOid: saved.operation.expectedHeadOid,
                    }),
                  );
                  if (p.deleteBranch) {
                    saved.progress.actionDone = true;
                    yield* progress(account, id, saved.progress);
                    saved.progress.branchDeletionStarted = true;
                    yield* progress(account, id, saved.progress);
                    const deleted = yield* dispatch(
                      runtime.provider.deletePullRequestBranch!({
                        cwd: config.cwd,
                        url: branchDeletionUrl(ref),
                        expectedHeadOid: saved.operation.expectedHeadOid,
                      }),
                    );
                    branchWarning = yield* cleanupLocalPrBranch(deleted);
                  }
                  return null;
                }
                case "edit":
                  return yield* dispatch(
                    runtime.provider.editChangeRequest({
                      ref,
                      ...(p.title === undefined ? {} : { title: p.title }),
                      ...(p.body === undefined ? {} : { body: p.body }),
                    }),
                  );
                case "edit-comment":
                  return yield* dispatch(
                    runtime.provider.editComment({
                      ref,
                      commentId: p.commentId,
                      body: p.body,
                    }),
                  );
                case "reviewers":
                  return yield* dispatch(
                    runtime.provider.setReviewers({ ref, reviewers: p.reviewers }),
                  );
                case "labels":
                  return yield* dispatch(runtime.provider.setLabels({ ref, labels: p.labels }));
                case "reaction":
                  return yield* dispatch(
                    runtime.provider.react({
                      ref,
                      content: p.content,
                      ...(p.commentId ? { commentId: p.commentId } : {}),
                      ...(p.remove === undefined ? {} : { remove: p.remove }),
                      ...(p.reactionId ? { reactionId: p.reactionId } : {}),
                    }),
                  );
                case "thread-state":
                  return yield* dispatch(
                    runtime.provider.resolveThread({
                      ref,
                      threadId: p.threadId,
                      resolved: p.resolved,
                    }),
                  );
                case "stack": {
                  if (!runtime.github)
                    return yield* failure("This forge does not have stacks.", "unsupported");
                  const stack = yield* readGitHubStack(runtime.github, config.cwd, ref);
                  if (!stack || stack.fingerprint !== p.fingerprint)
                    return yield* failure(
                      "The stack changed. Refresh before trying again.",
                      "forbidden",
                    );
                  const targetIndex = stack.layers.findIndex(
                    (layer) => layer.number === ref.number,
                  );
                  if (targetIndex < 0)
                    return yield* failure(
                      "The pull request is no longer in this stack.",
                      "forbidden",
                    );
                  const affected = (
                    p.action === "merge" ? stack.layers.slice(0, targetIndex + 1) : stack.layers
                  ).filter((layer) => layer.state !== "merged");
                  if (
                    !affected.length ||
                    affected.some((layer) => layer.state !== "open" || layer.isDraft)
                  )
                    return yield* failure(
                      "Only open, ready stack layers can be changed.",
                      "forbidden",
                    );
                  for (const layer of affected) {
                    const current = yield* runtime.provider.getDetail({
                      ...ref,
                      number: layer.number,
                    });
                    if (
                      current.headRefOid !== layer.headOid ||
                      current.state !== "open" ||
                      current.raw.draft === true
                    )
                      return yield* failure(
                        "A stack layer changed. Refresh before continuing.",
                        "forbidden",
                      );
                  }
                  if (p.action === "merge") {
                    const context = yield* runtime.github
                      .getCredentialContext({ cwd: config.cwd, host: ref.host })
                      .pipe(Effect.mapError(mapGitHubCliError));
                    dispatched++;
                    const response = yield* runtime.github
                      .request({
                        cwd: config.cwd,
                        context,
                        method: "PUT",
                        endpoint: `repos/${ref.repository}/pulls/${ref.number}/merge-async`,
                        body: {
                          merge_method: p.method,
                          merge_action: "default",
                          sha: saved.operation.expectedHeadOid,
                        },
                      })
                      .pipe(Effect.mapError(mapGitHubCliError));
                    const result = response.body as {
                      status?: string;
                      details?: { uuid?: string };
                    };
                    if (response.status >= 400)
                      return yield* failure("GitHub refused the stack merge.");
                    if (result?.status === "pending") {
                      yield* progress(account, id, { uuid: result.details?.uuid });
                      return yield* failure("The stack merge is still running on GitHub.");
                    }
                    if (result?.status !== "merged" && result?.status !== "enqueued")
                      return yield* failure("The stack merge outcome is uncertain.");
                    return null;
                  }
                  // Rebase is remote-only. Each completed layer remains recorded on failure.
                  if (stack.layers.at(-1)?.number !== ref.number)
                    return yield* failure(
                      "Rebase must start at the top of the stack.",
                      "unsupported",
                    );
                  const processed: { number: number; headOid: string }[] = [];
                  for (const [index, layer] of affected.entries()) {
                    for (const prior of processed) {
                      const observed = yield* runtime.provider.getDetail({
                        ...ref,
                        number: prior.number,
                      });
                      if (observed.headRefOid !== prior.headOid)
                        return yield* failure(
                          `A previously rebased layer changed after ${index} layers. Refresh before continuing.`,
                        );
                    }
                    const current = yield* runtime.provider.getDetail({
                      ...ref,
                      number: layer.number,
                    });
                    if (current.headRefOid !== layer.headOid)
                      return yield* failure(
                        `The stack changed after ${index} layers. Refresh before continuing.`,
                      );
                    yield* dispatch(
                      runtime.provider.performAction({
                        ref: { ...ref, number: layer.number },
                        action: "update-branch",
                        method: "rebase",
                        expectedHeadOid: layer.headOid,
                      }),
                    );
                    const after = yield* runtime.provider.getDetail({
                      ...ref,
                      number: layer.number,
                    });
                    if (!after.headRefOid)
                      return yield* failure("GitHub did not return the rebased revision.");
                    processed.push({ number: layer.number, headOid: after.headRefOid });
                    yield* progress(account, id, { completed: index + 1 });
                  }
                  return null;
                }
              }
            });
            const outcome = yield* Effect.result(
              run.pipe(Effect.interruptible, Effect.timeout("30 seconds")),
            );
            if (outcome._tag === "Success")
              yield* update(account, id, "succeeded", undefined, branchWarning ?? rerunWarning);
            else {
              const error = outcome.failure;
              const definitelyUnsent =
                dispatched === 0 ||
                ((dispatched === 1 || saved.progress.actionDone) &&
                  Schema.is(SourceControlProviderError)(error) &&
                  error.requestDispatched === false);
              yield* update(
                account,
                id,
                definitelyUnsent ? "failed" : "outcome_unknown",
                definitelyUnsent
                  ? Schema.is(SourceControlProviderError)(error)
                    ? `${saved.progress.actionDone ? "The PR action completed, but its branch was kept. " : ""}${error.detail}`
                    : "The operation was not dispatched."
                  : "The outcome could not be confirmed. Check this saved operation before preparing another.",
              );
            }
            // A re-run, a push or a merge changes the checks; the next read asks the forge.
            checksCache.delete(
              JSON.stringify([runtime.account.id, runtime.account.generation, input.key]),
            );
            return (yield* load(account, id))!.operation;
          }),
        ),
      );
    });
  const getOperation = (input: ForgeOperationInput) =>
    resolve(input).pipe(
      Effect.flatMap(({ runtime }) =>
        Effect.gen(function* () {
          const saved = yield* load(runtime.account.id, input.operationId);
          if (saved) return saved;
          const blocked = yield* db(
            sql<{
              operation_id: string;
            }>`SELECT operation_id FROM forge_operations WHERE account_id=${runtime.account.id} AND pr_key=${input.key} AND status IN ('running','outcome_unknown') LIMIT 1`,
          );
          return blocked[0] ? yield* load(runtime.account.id, blocked[0].operation_id) : null;
        }),
      ),
      Effect.flatMap((row) =>
        row && row.operation.key !== input.key
          ? Effect.fail(failure("Saved operation identity mismatch.", "forbidden"))
          : Effect.succeed(row?.operation ?? null),
      ),
    );
  const cancelOperation = (input: ForgeOperationInput) =>
    Effect.gen(function* () {
      const { runtime } = yield* resolve(input);
      const saved = yield* getOperation(input);
      if (!saved) return yield* failure("Saved operation not found.", "not_found");
      yield* db(
        sql`UPDATE forge_operations SET status='canceled' WHERE account_id=${runtime.account.id} AND operation_id=${input.operationId} AND status IN ('prepared','outcome_unknown')`,
      );
      return (yield* getOperation(input))!;
    });
  const recoverOperation = (input: ForgeOperationInput) =>
    resolve(input).pipe(
      Effect.flatMap(({ runtime }) => gateFor(runtime.account.id)),
      Effect.flatMap((gate) =>
        gate.withPermits(1)(
          Effect.gen(function* () {
            const { runtime, ref } = yield* resolve(input);
            const saved = yield* load(runtime.account.id, input.operationId);
            if (!saved || saved.operation.key !== input.key)
              return yield* failure("Saved operation not found.", "not_found");
            if (!["running", "outcome_unknown"].includes(saved.operation.status))
              return saved.operation;
            const p = saved.operation.payload;
            const tag = marker(input.operationId, input.key, runtime.account.id);
            if (p.kind === "comment" || p.kind === "review") {
              const comments = yield* runtime.provider.getComments(ref);
              const matchingComment = (value: unknown): boolean => {
                if (!value || typeof value !== "object") return false;
                const c = value as Record<string, unknown>;
                const a = (c.user ?? c.author ?? c.createdBy) as
                  | Record<string, unknown>
                  | undefined;
                const authorId = a?.id ?? a?.uuid ?? a?.account_id;
                const login = a?.login ?? a?.username ?? a?.nickname;
                const ownAuthor =
                  authorId !== undefined
                    ? String(authorId) === runtime.account.viewerId
                    : typeof login === "string" && login === runtime.account.login;
                const content = c.content as Record<string, unknown> | undefined;
                const body = c.body ?? c.note ?? c.text ?? content?.raw;
                if (ownAuthor && typeof body === "string" && body.includes(tag)) return true;
                return [c.notes, c.comments].some(
                  (items) => Array.isArray(items) && items.some(matchingComment),
                );
              };
              const found = comments.some(matchingComment);
              if (
                found &&
                p.kind === "review" &&
                (ref.provider === "gitlab" || ref.provider === "bitbucket") &&
                p.verdict !== "comment"
              ) {
                if (!saved.progress.verdictStarted) {
                  yield* progress(runtime.account.id, input.operationId, { commentDone: true });
                  yield* update(runtime.account.id, input.operationId, "prepared");
                }
                // A dispatched verdict requires direct host evidence; never infer it from its comment.
              } else if (found) yield* update(runtime.account.id, input.operationId, "succeeded");
            } else if (p.kind === "action" && (p.action === "delete-branch" || p.deleteBranch)) {
              const detail = yield* runtime.provider.getDetail(ref);
              const primaryDone =
                p.action === "delete-branch" ||
                (p.action === "merge" ? detail.state === "merged" : detail.state === "closed");
              if (primaryDone && p.deleteBranch && !saved.progress.branchDeletionStarted) {
                yield* update(
                  runtime.account.id,
                  input.operationId,
                  "failed",
                  "The PR action completed, but branch deletion was not sent. Request branch cleanup separately.",
                );
              } else if (primaryDone && runtime.provider.deletePullRequestBranch) {
                const inspected = yield* runtime.provider.deletePullRequestBranch({
                  cwd: config.cwd,
                  url: branchDeletionUrl(ref),
                  expectedHeadOid: saved.operation.expectedHeadOid,
                  inspectOnly: true,
                });
                if (inspected.absent)
                  yield* update(
                    runtime.account.id,
                    input.operationId,
                    "succeeded",
                    undefined,
                    ref.provider === "gitlab" && p.action === "delete-branch"
                      ? "Remote branch absence was verified."
                      : "Remote branch absence was verified. Local cleanup is not replayed during recovery; inspect any remaining local branch.",
                  );
              }
            } else if (p.kind === "stack" && saved.progress.uuid && runtime.github) {
              const context = yield* runtime.github
                .getCredentialContext({ cwd: config.cwd, host: ref.host })
                .pipe(Effect.mapError(mapGitHubCliError));
              const response = yield* runtime.github
                .request({
                  cwd: config.cwd,
                  context,
                  method: "GET",
                  endpoint: `repos/${ref.repository}/pulls/${ref.number}/merge-async/${encodeURIComponent(saved.progress.uuid)}`,
                })
                .pipe(Effect.mapError(mapGitHubCliError));
              if (
                ["merged", "enqueued"].includes(
                  (response.body as { status?: string })?.status ?? "",
                )
              )
                yield* update(runtime.account.id, input.operationId, "succeeded");
            } else if (p.kind === "action" && p.action === "rerun-failed-checks") {
              // Only the runs this operation asked to restart are looked at. One counts as
              // restarted once its attempt went up or it is running again, whatever it did
              // since: a re-run that failed again was still sent.
              const reruns = saved.progress.reruns ?? [];
              const workflowRuns = runtime.provider.workflowRuns;
              if (!workflowRuns) {
                // A forge that re-runs in one request leaves nothing to check here.
              } else if (reruns.length === 0) {
                // The runs are saved before each request, so none was sent.
                yield* update(
                  runtime.account.id,
                  input.operationId,
                  "failed",
                  "The re-run was not sent.",
                );
              } else {
                let restarted = 0;
                for (const run of reruns) {
                  const now = yield* workflowRuns.get({ ref, runId: run.id });
                  if (now.attempt > run.attempt || !now.completed) restarted++;
                }
                if (restarted > 0)
                  yield* update(
                    runtime.account.id,
                    input.operationId,
                    "succeeded",
                    undefined,
                    restarted < reruns.length
                      ? `${restarted} of ${reruns.length} failed runs were restarted. Re-run the others if they still fail.`
                      : undefined,
                  );
              }
            } else {
              const detail = yield* runtime.provider.getDetail(ref);
              const observed =
                p.kind === "edit"
                  ? (p.title === undefined || detail.title === p.title) &&
                    (p.body === undefined || detail.body === p.body)
                  : p.kind === "action"
                    ? (p.action === "merge" && detail.state === "merged") ||
                      (p.action === "close" && detail.state === "closed") ||
                      (p.action === "reopen" && detail.state === "open")
                    : false;
              if (observed) yield* update(runtime.account.id, input.operationId, "succeeded");
            }
            const result = (yield* load(runtime.account.id, input.operationId))!.operation;
            if (result.status === "running")
              yield* update(
                runtime.account.id,
                input.operationId,
                "outcome_unknown",
                "The server stopped before confirmation. Verify the result on the forge; this operation will not be resent automatically.",
              );
            return (yield* load(runtime.account.id, input.operationId))!.operation;
          }),
        ),
      ),
    );
  const completions = (input: PrHubCompletionsInput) =>
    permit.withPermits(1)(
      resolve(input).pipe(
        Effect.flatMap(
          ({ runtime, ref }) => runtime.provider.completions?.(ref, input) ?? Effect.succeed([]),
        ),
      ),
    );
  const listReviewerCandidates = (input: PrHubStackInput) =>
    resolve(input).pipe(
      Effect.flatMap(({ runtime, ref }) =>
        Effect.gen(function* () {
          const detail = yield* runtime.provider.getDetail(ref);
          const candidatesSupported = runtime.provider.forgeCapabilities.reviewers.listCandidates;
          const candidates = candidatesSupported
            ? yield* runtime.provider.listReviewerCandidates(ref, detail)
            : [];
          return {
            candidates,
            candidatesSupported,
            currentReviewers:
              detail.raw.reviewers ??
              detail.raw.requested_reviewers ??
              detail.raw.participants ??
              [],
          };
        }),
      ),
    );
  const readChecks = (
    runtime: PrHubAccountRuntime,
    ref: SourceControlPullRequestRef,
    input: PrHubChecksInput,
    /** The head the hub tracks for the pull request, when it tracks it. */
    trackedHead: string | null,
  ) =>
    Effect.gen(function* () {
      const identity = JSON.stringify([runtime.account.id, runtime.account.generation, input.key]);
      const cached = checksCache.get(identity);
      // A push changes the head the hub tracks; checks cached for the commit before it are
      // not served as the new commit's.
      const sameHead =
        trackedHead === null || !cached?.value.headOid || cached.value.headOid === trackedHead;
      if (input.mode !== "force" && cached && cached.expires > Date.now() && sameHead)
        return cached.value;
      let value: PrHubChecksResult;
      if (runtime.github) {
        const github = runtime.github;
        const context = yield* github
          .getCredentialContext({ cwd: config.cwd, host: ref.host })
          .pipe(Effect.mapError(mapGitHubCliError));
        const [owner, name] = ref.repository.split("/");
        const read = yield* readGitHubChecks((cursor) =>
          github
            .request({
              cwd: config.cwd,
              context,
              method: "POST",
              endpoint: "graphql",
              body: {
                query: GITHUB_CHECKS_QUERY,
                variables: { owner, name, number: ref.number, cursor },
              },
            })
            .pipe(
              Effect.mapError(mapGitHubCliError),
              Effect.flatMap((response) =>
                response.status >= 400
                  ? Effect.fail(failure("GitHub checks read failed.", "invalid_response"))
                  : Effect.succeed(response.body),
              ),
            ),
        );
        value = { ...read, refreshedAt: new Date().toISOString() };
      } else {
        const result = yield* runtime.hub.getDetail({
          key: input.key,
          ...(input.accountGeneration ? { accountGeneration: input.accountGeneration } : {}),
          ...(input.mode ? { mode: input.mode } : {}),
        });
        const details = result.detail.providerDetails;
        value = {
          headOid: details.headRefOid ?? null,
          // These forges report neither a job nor a workflow, so a check is its name.
          checks: result.detail.checks.map((check, index) => ({
            ...check,
            id: `check:${index}:${check.name}`.slice(0, 64),
            workflow: null,
            workflowRunId: null,
            startedAt: null,
            completedAt: null,
            logAvailable: false,
          })),
          truncated: result.detail.truncatedSections?.includes("checks") ?? false,
          refreshedAt: result.refreshedAt,
        };
      }
      checksCache.delete(identity);
      checksCache.set(identity, { expires: Date.now() + CHECKS_CACHE_MS, value });
      while (checksCache.size > 64) checksCache.delete(checksCache.keys().next().value!);
      // A finished job stays finished, so its log can be read long after this list expires.
      for (const check of value.checks) {
        if (!check.logAvailable) continue;
        const job = logJobIdentity(runtime, input.key, check.id);
        logJobs.delete(job);
        logJobs.set(job, Date.now() + LOG_JOB_CACHE_MS);
      }
      while (logJobs.size > 512) logJobs.delete(logJobs.keys().next().value!);
      return value;
    });
  const logJobIdentity = (runtime: PrHubAccountRuntime, key: string, checkId: string) =>
    JSON.stringify([runtime.account.id, runtime.account.generation, key, checkId]);
  const trackedHeadOf = (snapshot: PrHubSnapshot, key: string): string | null =>
    [...snapshot.pullRequests, ...snapshot.recentlyResolved].find((pr) =>
      sourceControlPullRequestKeysEqual(pr.key, key),
    )?.headRefOid ?? null;
  const getChecks = (input: PrHubChecksInput) =>
    Effect.gen(function* () {
      const { runtime, ref, snapshot } = yield* resolve(input);
      const checks = yield* checksPermit.withPermits(1)(
        readChecks(runtime, ref, input, trackedHeadOf(snapshot, input.key)),
      );
      const tracked = [...snapshot.pullRequests, ...snapshot.recentlyResolved].find((pr) =>
        sourceControlPullRequestKeysEqual(pr.key, input.key),
      );
      // Other forges refresh the shared summary in the detail read used by readChecks.
      if (input.mode === "force" && runtime.github && tracked) {
        const identity = logJobIdentity(runtime, tracked.key, "summary");
        yield* Effect.suspend(() => {
          const existing = summaryRefreshes.get(identity);
          if (existing) {
            existing.refreshAgain = true;
            return Effect.void;
          }
          const job = { refreshAgain: true };
          summaryRefreshes.set(identity, job);
          const refresh = runtime.hub.refreshTrackedSummary(input).pipe(
            Effect.catch((error) =>
              Effect.logWarning("PR Hub could not refresh the summary after reading checks", {
                detail: error.detail,
              }),
            ),
          );
          return Effect.gen(function* () {
            while (job.refreshAgain) {
              job.refreshAgain = false;
              yield* refresh;
            }
          }).pipe(
            Effect.ensuring(Effect.sync(() => summaryRefreshes.delete(identity))),
            Effect.interruptible,
            Effect.forkIn(scope),
            Effect.asVoid,
          );
        }).pipe(Effect.uninterruptible);
      }
      return checks;
    });
  const getCheckLog = (input: PrHubCheckLogInput) =>
    checksPermit.withPermits(1)(
      Effect.gen(function* () {
        const { runtime, ref, snapshot } = yield* resolve(input);
        const unavailable = (reason: PrHubCheckLogUnavailable): PrHubCheckLog => ({
          checkId: input.checkId,
          excerpt: null,
          unavailable: reason,
          startLine: 0,
          totalLines: 0,
          errorLine: null,
          truncated: false,
        });
        // The checks are read again only for a job this pull request is not known to have.
        const job = logJobIdentity(runtime, input.key, input.checkId);
        if ((logJobs.get(job) ?? 0) <= Date.now()) {
          const checks = yield* readChecks(runtime, ref, input, trackedHeadOf(snapshot, input.key));
          const check = checks.checks.find((value) => value.id === input.checkId);
          if (!check)
            return yield* failure(
              "This check is not part of the pull request's current revision. Refresh the checks.",
              "not_found",
            );
          if (!check.logAvailable)
            return unavailable(check.status === "pending" ? "pending" : "unsupported");
        }
        if (!runtime.github) return unavailable("unsupported");
        // A finished job's log never changes, so one read serves every later request.
        const identity = JSON.stringify([runtime.account.id, ref.repository, input.checkId]);
        const cached = logCache.get(identity);
        if (cached) return cached;
        const context = yield* runtime.github
          .getCredentialContext({ cwd: config.cwd, host: ref.host })
          .pipe(Effect.mapError(mapGitHubCliError));
        const response = yield* runtime.github
          .request({
            cwd: config.cwd,
            context,
            method: "GET",
            endpoint: `repos/${ref.repository}/actions/jobs/${input.checkId}/logs`,
            terminalText: true,
            timeoutMs: 30_000,
          })
          .pipe(Effect.result);
        // A log over the response limit, a timeout and a network error all end here.
        if (response._tag === "Failure")
          return unavailable(
            response.failure.detail === GITHUB_CLI_LOGS_UNSUPPORTED ? "client_outdated" : "failed",
          );
        const { status, body } = response.success;
        if (status === 404 || status === 410) return unavailable("expired");
        if (status === 403)
          return unavailable(response.success.rateLimit.remaining === 0 ? "failed" : "forbidden");
        if (status >= 400 || typeof body !== "string" || body.trim() === "")
          return unavailable("failed");
        const log: PrHubCheckLog = { checkId: input.checkId, ...excerptCheckLog(body) };
        logCache.set(identity, log);
        while (logCache.size > 32) logCache.delete(logCache.keys().next().value!);
        return log;
      }),
    );
  return {
    getChecks,
    getCheckLog,
    peek,
    getStack,
    getViewedFiles,
    setViewedFile,
    getThreadLinks,
    getThreadsForPr,
    getThreadsForPrs,
    prepareOperation,
    submitOperation,
    getOperation,
    recoverOperation,
    cancelOperation,
    listReviewerCandidates,
    completions,
  };
});
export const PrHubExtensionsLive = Layer.effect(PrHubExtensions, makePrHubExtensions);
