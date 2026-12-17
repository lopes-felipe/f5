import { execFile } from "node:child_process";
import { getPriority } from "node:os";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts";
import { Effect, Stream } from "effect";
import {
  AgentProcessPolicy,
  agentInvocation,
  readAgentProcessPolicy,
} from "./AgentProcessPolicy.ts";
import { spawnAcpAgent } from "./acp/AcpSessionRuntime.ts";

const execute = promisify(execFile);

// The OS clamps inherited priorities differently at the lower boundary
// (20 on macOS, 19 on Linux). Compare both harnesses with a direct invocation.
async function nativeLowerPriority() {
  const { stdout } = await execute("/usr/bin/nice", [
    "-n",
    "10",
    process.execPath,
    "-e",
    'console.log(require("node:os").getPriority())',
  ]);
  return Number(stdout);
}

it.skipIf(process.platform === "win32")(
  "passes the lower priority through to a child of the agent",
  async () => {
    const args = [
      "-c",
      '"$1" -e "$2" & wait',
      "agent",
      process.execPath,
      'console.log(require("node:os").getPriority())',
    ];
    const inherited = getPriority();
    const normal = agentInvocation(
      { file: "/bin/sh", args },
      { priority: "normal", nicePath: "/usr/bin/nice" },
    );
    const lower = agentInvocation(
      { file: "/bin/sh", args },
      { priority: "below-normal", nicePath: "/usr/bin/nice" },
    );
    expect(normal.file).toBe("/bin/sh");
    expect(lower.args.slice(0, 3)).toEqual(["-n", "10", "/bin/sh"]);
    expect(Number((await execute(normal.file, [...normal.args])).stdout)).toBe(inherited);
    expect(Number((await execute(lower.file, [...lower.args])).stdout)).toBe(
      await nativeLowerPriority(),
    );
  },
);

it.skipIf(process.platform === "win32")(
  "uses the current captured policy when ACP launches outside its adapter context",
  async () => {
    let priority: "normal" | "below-normal" = "normal";
    const current = await Effect.runPromise(
      readAgentProcessPolicy.pipe(
        Effect.provideService(AgentProcessPolicy, {
          current: () => ({ priority, nicePath: "/usr/bin/nice" }),
        }),
      ),
    );
    const launch = () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const child = yield* spawnAcpAgent(
            {
              command: process.execPath,
              args: ["-e", 'console.log(require("node:os").getPriority())'],
            },
            { kind: "agent", threadId: ThreadId.makeUnsafe("test-agent"), label: "ACP" },
            current,
          );
          const output = yield* Stream.runCollect(child.stdout);
          yield* child.exitCode;
          return Number(Buffer.concat(output).toString());
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      );
    expect(await launch()).toBe(getPriority());
    priority = "below-normal";
    expect(await launch()).toBe(await nativeLowerPriority());
  },
);
