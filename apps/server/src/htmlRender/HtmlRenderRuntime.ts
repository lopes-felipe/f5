import { randomUUID } from "node:crypto";
import {
  CommandId,
  EventId,
  HTML_RENDER_MAX_REFERENCE_HEIGHT,
  HTML_RENDER_MIN_REFERENCE_HEIGHT,
  type HtmlRenderInput,
  type HtmlPreviewInput,
  type HtmlPreviewResult,
  type ThreadId,
} from "@t3tools/contracts";
import { HTML_RENDER_COLUMN_WIDTH, HTML_RENDER_MAX_FIT_HEIGHT } from "@t3tools/shared/htmlRender";
import { isScratchProject } from "@t3tools/shared/scratchProject";
import { threadWorkspaceCwd, type WorkspaceThread } from "@t3tools/shared/threadWorkspace";
import { Cause, Effect, FileSystem, Path } from "effect";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ingestActivityAttachment } from "../activityAttachments.ts";
import { ThreadToolError } from "../mcp/threadMcpTools.ts";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import { prepareHtmlRender, HtmlRenderPrepareError } from "./prepareHtmlRender.ts";
import { readHtmlSource, HtmlSourceError } from "./readHtmlSource.ts";
import type { makeHtmlPreviewBroker } from "./HtmlPreviewBroker.ts";

/**
 * Folders whose absolute image paths a page may inline. A scratch thread gets
 * only its own folder, never the shared scratch root its siblings live in.
 */
export const htmlRenderImageRoots = (
  thread: WorkspaceThread,
  project: { readonly kind?: string | undefined; readonly workspaceRoot: string },
  attachmentsDir: string,
): ReadonlyArray<string> => {
  if (isScratchProject(project)) {
    const workspace = threadWorkspaceCwd(thread, project);
    return [...(workspace ? [workspace] : []), attachmentsDir];
  }
  return [
    project.workspaceRoot,
    ...(thread.worktreePath ? [thread.worktreePath] : []),
    attachmentsDir,
  ];
};

const withDiagnostics = (
  result: HtmlPreviewResult,
  missing: { readonly paths: ReadonlyArray<string>; readonly omitted: number },
): HtmlPreviewResult =>
  result._tag !== "Ready"
    ? result
    : {
        ...result,
        ...(missing.paths.length ? { missingImages: [...missing.paths] } : {}),
        ...(missing.omitted ? { missingImagesOmitted: missing.omitted } : {}),
        ...(result.contentHeight > HTML_RENDER_MAX_FIT_HEIGHT
          ? {
              note: `Inline frames show at most ${HTML_RENDER_MAX_FIT_HEIGHT}px; the rest is only reachable full screen. Shorten the page.`,
            }
          : {}),
      };

export const makeHtmlRenderRuntime = (input: {
  readonly engine: Pick<OrchestrationEngineShape, "getReadModel" | "dispatch">;
  readonly attachmentsDir: string;
  readonly preview: ReturnType<typeof makeHtmlPreviewBroker>;
  readonly internalPaths?: readonly string[];
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Finding the newest version and appending its successor happen as one step, so two updates
    // to the same page can't both replace the same version.
    const publishLock = yield* Semaphore.make(1);
    const prepare = (threadId: ThreadId, source: HtmlPreviewInput) =>
      Effect.gen(function* () {
        const model = yield* input.engine.getReadModel();
        const thread = model.threads.find((thread) => thread.id === threadId && !thread.deletedAt);
        const project =
          thread &&
          model.projects.find((project) => project.id === thread.projectId && !project.deletedAt);
        if (!thread || !project)
          return yield* new ThreadToolError({ message: "This thread's project is unavailable." });
        return yield* Effect.tryPromise({
          try: async () =>
            prepareHtmlRender(
              await readHtmlSource(source, thread.runtimeMode, input.internalPaths ?? []),
              htmlRenderImageRoots(thread, project, input.attachmentsDir),
            ),
          catch: (error) =>
            new ThreadToolError({
              message:
                error instanceof HtmlSourceError || error instanceof HtmlRenderPrepareError
                  ? error.message
                  : "Could not prepare HTML. Keep images inside the project, worktree or attachments, with at most 512 KiB of HTML and 25 MiB after image inlining.",
            }),
        });
      });
    const publish = (threadId: ThreadId, value: HtmlRenderInput) =>
      Effect.gen(function* () {
        // Checked first, so a wrong id costs the agent no preparation.
        if (value.replaces !== undefined) {
          const shown = yield* sql<{ found: number }>`
            SELECT 1 AS found FROM projection_thread_activities
            WHERE thread_id=${threadId} AND kind='htmlRender'
            AND json_extract(payload_json,'$.htmlRender.attachmentId')=${value.replaces} LIMIT 1`;
          if (shown.length === 0)
            return yield* new ThreadToolError({
              message: `replaces must be the attachmentId of a page html_render showed in this thread; ${JSON.stringify(value.replaces.slice(0, 256))} is not one. Omit replaces to add a new page.`,
            });
        }
        const { html, missing } = yield* prepare(threadId, value);
        if (missing.paths.length)
          return yield* new ThreadToolError({
            message: `These local images could not be read: ${missing.paths.join(", ")}${missing.omitted ? `, and ${missing.omitted} more` : ""}. Use absolute paths to existing image files inside the project, worktree or attachments, or remove them.`,
          });
        return yield* publishLock.withPermits(1)(append(threadId, value, html));
      }).pipe(
        Effect.mapError((error) =>
          error instanceof ThreadToolError
            ? error
            : new ThreadToolError({
                message:
                  "The HTML render could not be saved. Check image paths and the generated attachment budget.",
              }),
        ),
      );
    /** Stores the prepared page and shows it, as the newest version of the page it replaces. */
    const append = (threadId: ThreadId, value: HtmlRenderInput, html: string) =>
      Effect.gen(function* () {
        let replaces = value.replaces;
        if (replaces !== undefined) {
          // An id from an earlier version means the newest one: one page has one current version.
          const seen = new Set([replaces]);
          for (;;) {
            const newer: ReadonlyArray<{ attachmentId: string }> = yield* sql<{
              attachmentId: string;
            }>`
              SELECT json_extract(payload_json,'$.htmlRender.attachmentId') AS "attachmentId"
              FROM projection_thread_activities
              WHERE thread_id=${threadId} AND kind='htmlRender'
              AND json_extract(payload_json,'$.htmlRender.replaces')=${replaces}
              ORDER BY rowid DESC LIMIT 1`;
            const next = newer[0]?.attachmentId;
            if (!next || seen.has(next) || seen.size > 1000) break;
            seen.add(next);
            replaces = next;
          }
        }
        const id = randomUUID();
        const createdAt = new Date().toISOString();
        const model = yield* input.engine.getReadModel();
        const thread = model.threads.find(
          (thread) => thread.id === threadId && !thread.deletedAt && !thread.archivedAt,
        );
        if (!thread)
          return yield* new ThreadToolError({ message: "This thread is no longer active." });
        const attachment = yield* ingestActivityAttachment({
          attachmentsDir: input.attachmentsDir,
          threadId,
          itemKey: `html:${id}`,
          activityId: id,
          file: {
            type: "file",
            name: "render.html",
            mimeType: "text/html",
            bytes: Buffer.from(html),
          },
        }).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        if (!attachment)
          return yield* new ThreadToolError({
            message: "The generated attachment budget is full.",
          });
        const reference = {
          attachmentId: attachment.attachmentId,
          title: value.title.trim() || "HTML",
          height: Math.max(
            HTML_RENDER_MIN_REFERENCE_HEIGHT,
            Math.min(HTML_RENDER_MAX_REFERENCE_HEIGHT, value.height),
          ),
          ...(replaces !== undefined ? { replaces } : {}),
        };
        yield* input.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.makeUnsafe(`html:${id}`),
          threadId,
          createdAt,
          activity: {
            id: EventId.makeUnsafe(id),
            tone: "tool",
            kind: "htmlRender",
            summary: reference.title,
            payload: { htmlRender: reference },
            turnId: thread.latestTurn?.turnId ?? null,
            createdAt,
          },
        });
        // What the superseded page told the agent no longer describes what the reader sees. The
        // page is already shown, so a failed cleanup must not report the publish as failed; the
        // state write path refuses superseded pages anyway.
        if (replaces !== undefined)
          yield* sql`DELETE FROM html_render_model_context WHERE thread_id=${threadId} AND attachment_id=${replaces}`.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("could not clear a replaced page's state", {
                threadId,
                cause: Cause.pretty(cause),
              }),
            ),
          );
        return {
          htmlRender: reference,
          message: `Shown to the reader above your reply${replaces !== undefined ? ", replacing the earlier version" : ""}. Don't mention or describe the page; reply with only what it doesn't already say. To update this page later, call html_render with replaces: "${reference.attachmentId}".`,
        };
      });
    const preview = (threadId: ThreadId, value: HtmlPreviewInput) =>
      prepare(threadId, value).pipe(
        Effect.flatMap(({ html, missing }) =>
          input.preview
            .render(threadId, {
              html,
              width: value.width ?? HTML_RENDER_COLUMN_WIDTH,
              appearance: value.appearance ?? "dark",
            })
            .pipe(Effect.map((result) => withDiagnostics(result, missing))),
        ),
      );
    return { publish, preview };
  });
