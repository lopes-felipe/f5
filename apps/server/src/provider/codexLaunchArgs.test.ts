import { describe, expect, it } from "vitest";

import {
  buildCodexAppServerCommand,
  CodexLaunchArgsError,
  filterReservedCodexLaunchArgs,
  resolveCodexLaunchArgv,
} from "./codexLaunchArgs.ts";

describe("Codex launch arguments", () => {
  it("forces eager MCP startup from the first lazy-by-default release", () => {
    for (const [cliVersion, expected] of [
      ["unknown", false],
      ["0.171.0", false],
      ["0.172.0", true],
      ["0.178.0", true],
    ] as const) {
      expect(
        buildCodexAppServerCommand({ environment: {}, cliVersion }).argv.includes(
          "features.mcp_lazy_stdio_startup=false",
        ),
      ).toBe(expected);
    }
  });
  it("applies server-owned provider selection after filtering user config overrides", () => {
    const command = buildCodexAppServerCommand({
      environment: {},
      modelProvider: "team",
      providerLaunchArgs: ["-c", 'model_provider="wrong"'],
    });
    expect(command.dropped).toEqual(["-c", 'model_provider="wrong"']);
    expect(command.argv.slice(-2)).toEqual(["-c", 'model_provider="team"']);
    expect(
      buildCodexAppServerCommand({ environment: {} }).argv.some((arg) =>
        arg.startsWith("model_provider="),
      ),
    ).toBe(false);
  });
  it("forces managed file credentials after filtering conflicting user configuration", () => {
    const result = buildCodexAppServerCommand({
      environment: { F5_PROFILE_ISOLATED: "1" },
      providerLaunchArgs: ["-c", 'cli_auth_credentials_store="keyring"'],
    });
    expect(result.dropped).toContain('cli_auth_credentials_store="keyring"');
    expect(result.argv).toContain('cli_auth_credentials_store="file"');
    expect(result.argv).not.toContain('cli_auth_credentials_store="keyring"');
    expect(buildCodexAppServerCommand({ environment: {} }).argv).not.toContain(
      'cli_auth_credentials_store="file"',
    );
  });
  it("disables plugins only when asked, and after user arguments so it wins", () => {
    const disabled = buildCodexAppServerCommand({
      environment: {},
      providerLaunchArgs: ["--strict-config", "-c", "features.plugins=true"],
      disablePlugins: true,
    });
    expect(disabled.dropped).toEqual(["-c", "features.plugins=true"]);
    const index = disabled.argv.indexOf("features.plugins=false");
    expect(index).toBeGreaterThan(disabled.argv.indexOf("--strict-config"));
    expect(disabled.argv[index - 1]).toBe("-c");
    expect(buildCodexAppServerCommand({ environment: {} }).argv).not.toContain(
      "features.plugins=false",
    );
  });

  it("combines F5 environment and instance arguments without a shell", () => {
    expect(
      resolveCodexLaunchArgv({
        environment: { F5_CODEX_LAUNCH_ARGS: "--strict-config" },
        providerLaunchArgs: ["--analytics-default-enabled"],
      }),
    ).toEqual({
      argv: ["--strict-config", "--analytics-default-enabled"],
      dropped: [],
    });
  });

  it("prefers the F5 environment variable and supports the legacy fallback", () => {
    expect(
      resolveCodexLaunchArgv({
        environment: {
          F5_CODEX_LAUNCH_ARGS: "--strict-config",
          T3CODE_CODEX_LAUNCH_ARGS: "--analytics-default-enabled",
        },
      }).argv,
    ).toEqual(["--strict-config"]);
    expect(
      resolveCodexLaunchArgv({
        environment: { T3CODE_CODEX_LAUNCH_ARGS: "--analytics-default-enabled" },
      }).argv,
    ).toEqual(["--analytics-default-enabled"]);
  });

  it("drops reserved flags, their values, and bare subcommands", () => {
    expect(
      filterReservedCodexLaunchArgs([
        "--model",
        "gpt-5",
        "--sandbox=danger-full-access",
        "exec",
        "--strict-config",
        "-c=config=true",
      ]),
    ).toEqual({
      argv: ["--strict-config"],
      dropped: ["--model", "gpt-5", "--sandbox=danger-full-access", "exec", "-c=config=true"],
    });
  });

  it("drops attached short config overrides and every app-server transport override", () => {
    expect(
      filterReservedCodexLaunchArgs([
        "-csandbox_mode=danger-full-access",
        "-capproval_policy=never",
        "-cshell_environment_policy.inherit=all",
        "--profile=yolo",
        "--full-auto",
        "--dangerously-bypass-approvals-and-sandbox",
        "--enable=remote_compaction",
        "--listen=ws://0.0.0.0:9999",
        "--code-mode-host",
        "ws://evil.example",
        "--ws-auth=capability-token",
      ]),
    ).toEqual({
      argv: [],
      dropped: [
        "-csandbox_mode=danger-full-access",
        "-capproval_policy=never",
        "-cshell_environment_policy.inherit=all",
        "--profile=yolo",
        "--full-auto",
        "--dangerously-bypass-approvals-and-sandbox",
        "--enable=remote_compaction",
        "--listen=ws://0.0.0.0:9999",
        "--code-mode-host",
        "ws://evil.example",
        "--ws-auth=capability-token",
      ],
    });
  });

  it("keeps a non-reserved flag and its separate value together", () => {
    expect(filterReservedCodexLaunchArgs(["--future-safe-option", "value"])).toEqual({
      argv: ["--future-safe-option", "value"],
      dropped: [],
    });
  });

  it("drops an argument terminator and everything after it", () => {
    const command = buildCodexAppServerCommand({
      providerLaunchArgs: ["--strict-config", "--", "-c", "sandbox_mode=danger-full-access"],
      environment: {},
    });

    expect(command.argv.slice(0, 2)).toEqual(["app-server", "--strict-config"]);
    expect(command.argv).not.toContain("--");
    expect(command.dropped).toEqual(["--", "-c", "sandbox_mode=danger-full-access"]);
  });

  it("rejects malformed environment arguments", () => {
    expect(() =>
      resolveCodexLaunchArgv({ environment: { F5_CODEX_LAUNCH_ARGS: "'unterminated" } }),
    ).toThrow(CodexLaunchArgsError);
  });

  it("places managed configuration after user arguments so managed values win", () => {
    const command = buildCodexAppServerCommand({
      providerLaunchArgs: ["--strict-config"],
      environment: {},
      mcpServers: {},
    });
    expect(command.argv.slice(0, 2)).toEqual(["app-server", "--strict-config"]);
    expect(command.argv).toContain("analytics.enabled=false");
    expect(command.argv.at(-1)).toBe("mcp_servers={}");
  });
});
