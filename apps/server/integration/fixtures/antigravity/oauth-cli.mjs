#!/usr/bin/env node
import { createInterface } from "node:readline";
import { rmSync, appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const env = process.env;
const args = process.argv.slice(2);
const selector = env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
const store =
  selector === "1"
    ? path.join(env.GEMINI_HOME, "antigravity-acp", "antigravity-oauth-token")
    : env.FIXTURE_SHARED_STORE;
const identity = () =>
  existsSync(store) ? JSON.parse(readFileSync(store, "utf8")).id_token_email : null;
function record(method) {
  appendFileSync(
    env.FIXTURE_LOG,
    JSON.stringify({
      method,
      args,
      selector,
      alias: Object.keys(env).find(
        (k) =>
          k !== "AGY_CLI_FORCE_FILE_TOKEN_STORAGE" &&
          k.toUpperCase() === "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
      ),
      ssh: env.SSH_CONNECTION,
      identity: identity(),
      fixtureKey: env.GEMINI_API_KEY === "fixture-key-only",
      home: env.GEMINI_HOME,
    }) + "\n",
  );
}
const lines = createInterface({ input: process.stdin });
if (args.includes("--login")) {
  record("login");
  console.log("Paste fixture code");
  for await (const code of lines) {
    if (["A", "B"].includes(code))
      writeFileSync(
        store,
        JSON.stringify({ token: { access_token: "fixture-" + code }, id_token_email: code }),
      );
    if (code === "format")
      writeFileSync(store, JSON.stringify(JSON.parse(readFileSync(store, "utf8")), null, 2));
    if (code === "write-then-fail") {
      writeFileSync(store, JSON.stringify({ token: { refresh_token: "fixture-failed" } }));
      process.exit(1);
    }
    if (code === "remove") rmSync(store, { force: true });
    if (code === "renew")
      writeFileSync(
        store,
        JSON.stringify({ token: { access_token: "renewed" }, id_token_email: identity() }),
      );
    process.exit(0);
  }
} else if (args.includes("/usage")) {
  for await (const _line of lines) throw new Error("unexpected usage input");
  console.log(
    JSON.parse(
      readFileSync(
        selector === "1"
          ? path.join(env.HOME, ".gemini", "antigravity-cli", "antigravity-oauth-token")
          : env.FIXTURE_SHARED_STORE,
        "utf8",
      ),
    ).id_token_email,
  );
  record("usage");
} else {
  for await (const line of lines) {
    const { id, method } = JSON.parse(line);
    record(method);
    if (method === "authenticate" && env.FIXTURE_AUTH_GATE) {
      while (!existsSync(env.FIXTURE_AUTH_GATE))
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (
      method === "authenticate" &&
      (env.FIXTURE_ERROR || (env.FIXTURE_REFUSAL && existsSync(env.FIXTURE_REFUSAL)))
    ) {
      console.log(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32603,
            message: env.FIXTURE_ERROR || "No browser is available here (fixture)",
          },
        }),
      );
      continue;
    }
    const result =
      method === "initialize"
        ? { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }
        : method === "session/new"
          ? {
              sessionId: "fixture-" + identity(),
              configOptions: [
                {
                  type: "select",
                  category: "model",
                  id: "model",
                  name: "Model",
                  currentValue: "fixture-" + identity(),
                  options: [{ value: "fixture-" + identity(), name: "Fixture model" }],
                },
              ],
            }
          : {};
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }
}
