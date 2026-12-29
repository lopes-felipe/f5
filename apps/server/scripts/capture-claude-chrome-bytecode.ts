/**
 * Explicit macOS probe for CLI builds without source chunks. Launches only
 * the signed bundled executable, with a synthetic profile and no prompt.
 * Confirms the registration and records the exposed tools. It does not certify
 * a changed tool inventory.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { verifyCodeSignature } from "@t3tools/shared/codeSignature";
import {
  PROVIDER_INTEGRATION_RECORDS,
  recordForVersion,
} from "@t3tools/shared/providerIntegrationCertification";
import { resolveBundledClaudeExecutable } from "../src/provider/claudeSdkExecutable";
import { chromeProbeBinding } from "../src/provider/claudeChromeBytecode";
import { claudeChromeDescriptor } from "../src/provider/chromeNativeHost";
import { createControllableAsyncIterable } from "../src/provider/Layers/ClaudeSdk.testUtils";

const binary = await realpath(resolveBundledClaudeExecutable());
const pkg = JSON.parse(await readFile(join(dirname(binary), "package.json"), "utf8"));
const record = recordForVersion(
  PROVIDER_INTEGRATION_RECORDS["claude-chrome"].filter(
    (entry) => entry.platform === process.platform && entry.arch === process.arch,
  ),
  pkg.version,
);
assert(record && record.profileIsolation === "isolated");
const identity = record.identity;
assert.equal(pkg.name, identity.platformPackage);
assert.equal(
  pkg.version,
  JSON.parse(await readFile(join(import.meta.dirname, "../package.json"), "utf8")).dependencies[
    "@anthropic-ai/claude-agent-sdk"
  ],
);
assert(
  (await verifyCodeSignature(binary, { teamId: identity.teamId })).ok,
  "Unexpected signing identity",
);
const descriptor = claudeChromeDescriptor(record);
const home = await realpath(await mkdtemp(join(tmpdir(), "f5-registration-")));
const profile = join(home, "profile");
const controller = new AbortController();
const timeout = setTimeout(() => controller.abort(), 30_000);
try {
  await mkdir(profile);
  // Exercise the local registration path. No browser, account or API call is needed.
  await writeFile(
    join(profile, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "synthetic-local-probe",
        expiresAt: Date.now() + 3600_000,
        scopes: ["user:profile", "user:inference"],
        subscriptionType: "pro",
      },
    }),
    { mode: 0o600 },
  );
  const input = createControllableAsyncIterable<SDKUserMessage>();
  const locations = descriptor.locations(profile, home);
  const runtime = query({
    prompt: input.iterable,
    options: {
      cwd: home,
      pathToClaudeCodeExecutable: binary,
      abortController: controller,
      persistSession: false,
      settingSources: [],
      extraArgs: { chrome: null },
      env: {
        HOME: home,
        PATH: process.env.PATH,
        CLAUDE_CONFIG_DIR: profile,
        CLAUDE_SECURESTORAGE_CONFIG_DIR: profile,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
      },
    },
  });
  let cliVersion: string;
  let toolNames: string[] = [];
  try {
    const init = await runtime.initializationResult();
    assert(init.claude_code_version && /^\d+\.\d+\.\d+$/.test(init.claude_code_version));
    cliVersion = init.claude_code_version;
    while (true) {
      controller.signal.throwIfAborted();
      const servers = (await runtime.mcpServerStatus()).filter(
        (s) => s.name === identity.mcpServerName,
      );
      if (servers.some((s) => s.status === "connected")) {
        assert.equal(servers.length, 1);
        const status = servers[0]!;
        assert(status.config && status.tools?.length);
        toolNames = status.tools
          .map((tool) => (typeof tool === "string" ? tool : tool.name))
          .sort();
        assert(
          await descriptor.verifyServer!(status, {
            executableRealpath: binary,
            realpath,
            toolNames,
          }),
          "Unexpected Claude in Chrome server or tools",
        );
        // The CLI can report a connected server before finishing the last registration.
        const written = await Promise.all(
          locations.map(
            (location) =>
              location.kind === "file" &&
              readFile(location.path, "utf8")
                .then((body) => Boolean(JSON.parse(body)))
                .catch(() => false),
          ),
        );
        if (written.every(Boolean)) break;
      }
      await sleep(100);
    }
  } finally {
    input.end();
    runtime.close();
  }
  const target = descriptor.expectedTarget(profile);
  assert(
    await descriptor.verifyWrapper!(await readFile(target, "utf8"), binary, realpath),
    "Unexpected native wrapper",
  );
  const expected = new Set<string>();
  for (const location of locations) {
    assert(location.kind === "file");
    expected.add(location.path);
    assert.deepEqual(JSON.parse(await readFile(location.path, "utf8")), {
      name: identity.hostName,
      description: identity.hostDescription,
      path: target,
      type: "stdio",
      allowed_origins: identity.allowedOrigins,
    });
  }
  const manifests = (await readdir(home, { recursive: true })).filter(
    (p) => basename(dirname(p)) === "NativeMessagingHosts",
  );
  assert.deepEqual(new Set(manifests.map((p) => join(home, p))), expected);
  const file = await open(binary, "r");
  try {
    const binding = await chromeProbeBinding(
      {
        size: (await file.stat()).size,
        read: async (offset, length) => {
          const data = Buffer.alloc(length);
          const { bytesRead } = await file.read(data, 0, length, offset);
          return data.subarray(0, bytesRead);
        },
      },
      { ...record, toolNames },
    );
    const output = join(import.meta.dirname, "fixtures", "claude-chrome");
    await mkdir(output, { recursive: true });
    const receipt = join(output, [process.platform, process.arch, pkg.version].join("-") + ".json");
    await writeFile(
      receipt,
      JSON.stringify({ sdkVersion: pkg.version, cliVersion, toolNames, ...binding }, null, 2) +
        "\n",
    );
    console.log(
      "Verified",
      expected.size,
      "registrations and the native wrapper and MCP server for",
      cliVersion,
    );
  } finally {
    await file.close();
  }
} finally {
  clearTimeout(timeout);
  await rm(home, { recursive: true, force: true, maxRetries: 5 });
}
