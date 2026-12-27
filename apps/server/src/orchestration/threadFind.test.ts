import { ThreadId } from "@t3tools/contracts";
import { IMAGE_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerSendText";
import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { makeThreadFind } from "./threadFind.ts";

const layer = it.layer(SqlitePersistenceMemory);
const threadId = ThreadId.makeUnsafe("find-thread");

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO projection_projects (
      project_id, title, workspace_root, default_model, scripts_json,
      created_at, updated_at, deleted_at
    ) VALUES (
      'find-project', 'Find Project', '/tmp/find-project', 'gpt-5.1-codex', '[]',
      '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL
    )
  `;
  yield* sql`
    INSERT INTO projection_threads (
      thread_id, project_id, title, model, runtime_mode, interaction_mode,
      branch, worktree_path, created_at, last_interaction_at, updated_at, deleted_at
    ) VALUES (
      ${threadId}, 'find-project', 'Find', 'gpt-5.1-codex', 'approval-required', 'default',
      NULL, NULL, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z',
      '2026-01-02T00:00:00.000Z', NULL
    )
  `;
  const messages = [
    ["image-only", "user", IMAGE_ONLY_BOOTSTRAP_PROMPT],
    ["reply", "assistant", "The attached image shows a login form."],
  ] as const;
  for (const [index, [messageId, role, text]] of messages.entries()) {
    const at = `2026-01-02T00:00:0${index + 1}.000Z`;
    yield* sql`
      INSERT INTO projection_thread_messages (
        message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
      ) VALUES (${messageId}, ${threadId}, 'turn-1', ${role}, ${text}, 0, ${at}, ${at})
    `;
  }
});

layer("threadFind", (it) => {
  it.effect("searches the visible body and preserves ordinary workflow declaration examples", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const id = ThreadId.makeUnsafe("implementation");
      yield* sql`INSERT INTO projection_projects (project_id,title,workspace_root,default_model,scripts_json,created_at,updated_at)
        VALUES ('workflow','Test','/tmp/workflow','test','[]','2026-01-01','2026-01-01')`;
      yield* sql`INSERT INTO projection_threads (thread_id,project_id,title,model,runtime_mode,interaction_mode,created_at,last_interaction_at,updated_at)
        VALUES (${id},'workflow','Test','test','approval-required','default','2026-01-01','2026-01-01','2026-01-01')`;
      const summary = JSON.stringify({
        implementation: { threadId: id, stageDeclarationMessageIds: ["only", "body"] },
      });
      yield* sql`INSERT INTO projection_planning_workflows (workflow_id,project_id,workflow_json,summary_json,updated_at)
        VALUES ('workflow','workflow',${summary},${summary},'2026-01-01')`;
      const declaration = '<workflow_stage>\n{"waiting":["render-123"]}\n</workflow_stage>';
      for (const message of ["only", "body", "example"]) {
        const text = message === "body" ? "Visible progress\n" + declaration : declaration;
        yield* sql`INSERT INTO projection_thread_messages (message_id,thread_id,turn_id,role,text,is_streaming,created_at,updated_at)
          VALUES (${message},${id},'turn','assistant',${text},0,'2026-01-01','2026-01-01')`;
      }
      const find = yield* makeThreadFind;
      const result = yield* find({ threadId: id, query: "render-123" });
      assert.strictEqual(result.totalMatches, 1);
      assert.strictEqual(result.match?.entryId, "example");
      const visible = yield* find({ threadId: id, query: "progress" });
      assert.strictEqual(visible.match?.snippet, "Visible progress");
    }),
  );
  it.effect("does not match the hidden prompt of an image-only message", () =>
    Effect.gen(function* () {
      yield* seed;
      const find = yield* makeThreadFind;
      const result = yield* find({ threadId, query: "attached image" });
      assert.strictEqual(result.totalMatches, 1);
      assert.strictEqual(result.match?.entryId, "reply");
      assert.strictEqual((yield* find({ threadId, query: "additional text" })).totalMatches, 0);
    }),
  );
});
