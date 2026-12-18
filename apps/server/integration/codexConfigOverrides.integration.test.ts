import { createInterface } from "node:readline";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { resolveBundledCodexExecutable } from "../src/provider/codexExecutable.ts";
import { buildCodexAppServerCommand } from "../src/provider/codexLaunchArgs.ts";
import { CODEX_PROTOCOL_BASELINE_VERSION } from "@t3tools/shared/codexProtocolManifest";

it("accepts F5's managed Codex overrides in an empty home", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-overrides-"));
  try {
    const env = {
      HOME: home,
      USERPROFILE: home,
      TEMP: home,
      TMP: home,
      SystemRoot: process.env.SystemRoot,
      CODEX_HOME: home,
      PATH: process.env.PATH,
      F5_PROFILE_ISOLATED: "1",
    };
    const { argv } = buildCodexAppServerCommand({
      cliVersion: CODEX_PROTOCOL_BASELINE_VERSION,
      environment: env,
      modelProvider: "openai",
      disablePlugins: true,
      mcpServers: { fixture: { type: "stdio", command: "f5-absent" } },
      mcpOAuthCallbackPort: 40777,
      mcpOAuthCallbackUrl: "http://localhost:40777/callback",
      extraConfigArgs: [
        "-c",
        'model_reasoning_effort="low"',
        "-c",
        "sqlite_home=" + JSON.stringify(home),
        "-c",
        'project_root_markers=[".git"]',
      ],
    });
    const run = (args: readonly string[], input = "") =>
      spawnSync(resolveBundledCodexExecutable(), args, {
        cwd: home,
        env,
        input,
        encoding: "utf8",
        timeout: 15000,
      });
    const list = run(["mcp", "list", "--json", ...argv.slice(1)]);
    expect(list.status, list.stderr).toBe(0);
    expect(JSON.parse(list.stdout)).toContainEqual(expect.objectContaining({ name: "fixture" }));
    const status = run(["login", "status", ...argv.slice(1)]);
    expect(status.stderr).toMatch(/not logged in/i);
    // The absent output schema stops exec before any request to a model.
    const generation = run(
      [
        ...argv.slice(1),
        "exec",
        "--ephemeral",
        "--skip-git-repo-check",
        "-s",
        "read-only",
        "--model",
        "gpt-6.1-sol",
        "--config",
        'model_reasoning_effort="low"',
        "--output-schema",
        join(home, "missing-schema.json"),
        "--output-last-message",
        join(home, "output"),
        "-",
      ],
      "probe",
    );
    expect(generation.stderr).toContain("Failed to read output schema file");
    const init = [
      {
        id: 1,
        method: "initialize",
        params: {
          clientInfo: { name: "f5", version: "1" },
          capabilities: { experimentalApi: true },
        },
      },
      { method: "initialized" },
      { id: 2, method: "config/read", params: { includeLayers: true } },
    ];
    const child = spawn(resolveBundledCodexExecutable(), argv, { cwd: home, env, timeout: 15000 });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (data: string) => {
      stderr = (stderr + data).slice(-2048);
    });
    const lines = createInterface({ input: child.stdout });
    const send = (row: unknown) =>
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...(row as object) }) + "\n");
    const exit = new Promise<void>((resolve) => child.once("close", () => resolve()));
    let config: unknown;
    try {
      send(init[0]);
      for await (const line of lines) {
        const row = JSON.parse(line);
        if (row.id === 1 || row.id === 2) expect(row.error, "Codex RPC " + row.id).toBeUndefined();
        if (row.id === 1) {
          send(init[1]);
          send(init[2]);
        }
        if (row.id === 2) {
          config = row.result?.config;
          // Device policy has higher priority than command-line overrides. Check
          // the accepted session layer without printing any managed headers.
          const layers: Array<{
            name: { type: string };
            config: { otel?: { exporter?: unknown } };
          }> = row.result.layers;
          const flags = layers.find((layer) => layer.name.type === "sessionFlags");
          expect(flags?.config.otel?.exporter).toBe("none");
          if (row.result.config.otel.exporter !== "none") {
            expect(
              layers.some(
                (layer) =>
                  [
                    "legacyManagedConfigTomlFromMdm",
                    "legacyManagedConfigTomlFromFile",
                    "mdm",
                    "enterpriseManaged",
                  ].includes(layer.name.type) && layer.config.otel?.exporter !== undefined,
              ),
            ).toBe(true);
          }
          break;
        }
      }
    } finally {
      lines.close();
      child.kill();
      await exit;
    }
    expect(config, stderr).toBeDefined();
    expect(config).toMatchObject({
      analytics: { enabled: false },
      otel: { metrics_exporter: "none", trace_exporter: "none" },
      sqlite_home: home,
      project_root_markers: [".git"],
      mcp_oauth_callback_url: "http://localhost:40777/callback",
      model_provider: "openai",
      model_reasoning_effort: "low",
      features: { plugins: false, mcp_lazy_stdio_startup: false },
      mcp_oauth_callback_port: 40777,
      cli_auth_credentials_store: "file",
    });
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
}, 75000);
