// Run with Bun. Exercise the bundled SDK and CLI against a loopback stub.
// Never print request bodies, environment variables, or user instructions.
import { strict as assert } from "node:assert";
import { once } from "node:events";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { getDefaultReasoningEffort } from "@t3tools/shared/model";
import {
  buildClaudeQueryEnv,
  CLAUDE_SETTING_SOURCES,
} from "../src/provider/claude/ClaudeRuntimeConfig.ts";
import { claudeMandatoryPolicyOptions } from "../src/provider/claudeMandatoryPolicy.ts";
import { resolveBundledClaudeExecutable } from "../src/provider/claudeSdkExecutable.ts";

const root = await mkdtemp(join(tmpdir(), "f5-claude-instructions-"));
const model = process.argv[2];
const markers = new Set<string>();
const requestModels = new Set<string>();
const server = createServer((request, response) => {
  let body = "";
  request.setEncoding("utf8");
  request.on("data", (chunk) => {
    body += chunk;
  });
  request.on("end", () => {
    if (request.url?.startsWith("/v1/messages")) {
      for (const match of body.matchAll(/F5_INSTRUCTION_(profile|project|default)/g))
        markers.add(match[1]!);
      const requestModel: unknown = JSON.parse(body).model;
      if (typeof requestModel === "string") requestModels.add(requestModel);
    }
    response.writeHead(400, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify({
        type: "error",
        error: { type: "invalid_request_error", message: "End of local profile probe" },
      }),
    );
  });
});
const abortController = new AbortController();
const timeout = setTimeout(() => abortController.abort(), 30_000);
try {
  for (const [folder, marker] of [
    [".claude", "default"],
    ["profile", "profile"],
    ["project", "project"],
  ] as const) {
    const dir = join(root, folder);
    await mkdir(dir);
    await writeFile(join(dir, "CLAUDE.md"), "F5_INSTRUCTION_" + marker);
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const runtime = query({
    prompt: "Confirm the instructions.",
    options: {
      ...(model ? { model, effort: getDefaultReasoningEffort("claudeAgent", model) } : {}),
      cwd: join(root, "project"),
      pathToClaudeCodeExecutable: resolveBundledClaudeExecutable(),
      env: buildClaudeQueryEnv(
        { subagentModel: "inherit" },
        {
          HOME: root,
          USERPROFILE: root,
          PATH: process.env.PATH,
          CLAUDE_CONFIG_DIR: join(root, "profile"),
          CLAUDE_SECURESTORAGE_CONFIG_DIR: join(root, "profile"),
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
          ANTHROPIC_API_KEY: "local-probe",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
      ),
      settingSources: [...CLAUDE_SETTING_SOURCES],
      settingsDelivery: "initialize",
      settings: { disableAllHooks: true },
      mcpServersDelivery: "initialize",
      strictMcpConfig: true,
      persistSession: false,
      maxTurns: 1,
      abortController,
      ...claudeMandatoryPolicyOptions({
        workflowExecutionProfile: "unattended-readonly",
        failClosed: true,
      }),
    },
  });
  let initialized = false;
  try {
    for await (const message of runtime) {
      if (message.type === "system" && message.subtype === "init") {
        initialized = true;
        console.log(
          "Claude Code",
          message.claude_code_version,
          "window fields",
          Object.keys(message).filter((key) => /window|compact/i.test(key)),
        );
      }
    }
  } catch (error) {
    if (!(error instanceof Error && error.message.includes("End of local profile probe")))
      throw error;
  } finally {
    runtime.close();
  }
  assert(initialized);
  assert.deepEqual(markers, new Set(["profile", "project"]));
  if (model) {
    assert(requestModels.has(model), "Bundled Claude did not send the selected model explicitly.");
    console.log("Loopback request selected", model);
  }
  console.log("Loaded profile and project instructions only.");
} finally {
  clearTimeout(timeout);
  server.closeAllConnections();
  server.close();
  await rm(root, { recursive: true, force: true });
}
