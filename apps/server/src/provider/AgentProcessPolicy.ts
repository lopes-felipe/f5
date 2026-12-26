import { constants, setPriority } from "node:os";
import { resolve } from "node:path";
import type { ServerSettings } from "@t3tools/contracts";
import { Effect, Layer, ServiceMap, Stream } from "effect";
import type { ChildProcessSpawner } from "effect/unstable/process";
import { ServerSettingsService } from "../serverSettings.ts";
import { resolveExecutable } from "../spawn/resolveCommand.ts";
import { registerProcessOwner, type ProcessOwner } from "../resources/processOwners.ts";

export type AgentPriority = ServerSettings["agentProcessPriority"];
export interface AgentLaunchPolicy {
  readonly priority: AgentPriority;
  readonly nicePath: string | null;
}
const normal: AgentLaunchPolicy = { priority: "normal", nicePath: null };
export class AgentProcessPolicy extends ServiceMap.Service<
  AgentProcessPolicy,
  {
    current: () => AgentLaunchPolicy;
  }
>()("t3/provider/AgentProcessPolicy") {}

export const AgentProcessPolicyLive = Layer.effect(
  AgentProcessPolicy,
  Effect.gen(function* () {
    const settings = yield* ServerSettingsService;
    const changes = yield* settings.subscribeChanges;
    const nicePath =
      process.platform === "win32"
        ? null
        : yield* Effect.promise(() =>
            resolveExecutable("nice", process.env).then(
              (file) => (file === null ? null : resolve(file)),
              () => null,
            ),
          );
    let priority = yield* settings.getSettings.pipe(
      Effect.map((value) => value.agentProcessPriority),
      Effect.orElseSucceed((): AgentPriority => "below-normal"),
    );
    let warned = false;
    const warn = () =>
      Effect.suspend(() => {
        if (warned || nicePath || process.platform === "win32" || priority !== "below-normal")
          return Effect.void;
        warned = true;
        return Effect.logWarning("Agent priority could not be lowered because nice is unavailable");
      });
    yield* warn();
    yield* Stream.runForEach(changes, (next) =>
      Effect.sync(() => {
        priority = next.agentProcessPriority;
      }).pipe(Effect.andThen(warn())),
    ).pipe(Effect.forkScoped);
    return { current: () => ({ priority, nicePath }) };
  }),
);

export const readAgentProcessPolicy = Effect.serviceOption(AgentProcessPolicy).pipe(
  Effect.map((service) => (service._tag === "Some" ? service.value.current : () => normal)),
);

export function agentInvocation(
  invocation: { readonly file: string; readonly args: readonly string[] },
  policy: AgentLaunchPolicy,
) {
  return policy.priority === "below-normal" && policy.nicePath
    ? { file: policy.nicePath, args: ["-n", "10", invocation.file, ...invocation.args] }
    : invocation;
}

export function admitAgentProcess(
  pid: number,
  owner: ProcessOwner,
  policy: AgentLaunchPolicy,
  spawnedAt: number,
) {
  if (process.platform === "win32" && policy.priority === "below-normal") {
    try {
      setPriority(pid, constants.priority.PRIORITY_BELOW_NORMAL);
    } catch {
      // The process can exit before the priority call or be inaccessible to F5.
    }
  }
  return registerProcessOwner(pid, owner, spawnedAt);
}

export const trackAgentProcess = (
  handle: ChildProcessSpawner.ChildProcessHandle,
  owner: ProcessOwner,
  policy: AgentLaunchPolicy,
  spawnedAt: number,
) =>
  Effect.gen(function* () {
    const unregister = yield* Effect.acquireRelease(
      Effect.sync(() => admitAgentProcess(Number(handle.pid), owner, policy, spawnedAt)),
      (release) => Effect.sync(release),
    );
    yield* handle.exitCode.pipe(
      Effect.ignore,
      Effect.ensuring(Effect.sync(unregister)),
      Effect.forkScoped,
    );
  }).pipe(Effect.uninterruptible);
