import {
  createProcessTableReader,
  processFailureDetail,
  type ProcessProbeRunner,
  type ProcessTable,
} from "@t3tools/shared/processResources";
import { Effect, Layer, ServiceMap } from "effect";
import { runProcess } from "../processRunner.ts";

// CIM is disabled in the server pending the Windows background-overhead gate.
export const supportsResourceProcessTable = process.platform !== "win32";

/** Resolves non-zero exits and timeouts so the reader can report the exit code and stderr. */
const probeRunner: ProcessProbeRunner = (command, args, options) =>
  runProcess(command, args, { ...options, allowNonZeroExit: true });

export function makeProcessTableSampler(
  probe = createProcessTableReader(probeRunner),
  now = Date.now,
) {
  const controller = new AbortController();
  let cached: ProcessTable | undefined;
  let inFlight: Promise<ProcessTable> | undefined;
  const failed = (error?: unknown): ProcessTable => ({
    rows: [],
    at: now(),
    complete: false,
    probeElapsedMs: 0,
    failure: controller.signal.aborted
      ? { kind: "aborted", detail: "the sampler was closed" }
      : {
          kind: "spawn",
          detail:
            processFailureDetail(error instanceof Error ? error.message : String(error ?? "")) ||
            "the probe failed",
        },
  });
  const peek = (maxAgeMs: number) => {
    const age = cached ? now() - cached.at : Infinity;
    return !controller.signal.aborted && age >= 0 && age < maxAgeMs ? cached : undefined;
  };
  let lastFailure: ProcessTable | undefined;
  const read = ({ maxAgeMs }: { maxAgeMs: number }) => {
    if (controller.signal.aborted) return Promise.resolve(failed());
    const recent = peek(maxAgeMs);
    if (recent) return Promise.resolve(recent);
    if (!inFlight && lastFailure && now() - lastFailure.at < 15_000)
      return Promise.resolve(lastFailure);
    inFlight ??= probe(controller.signal)
      .catch(failed)
      .then((table) => {
        cached = table.complete ? table : undefined;
        lastFailure = table.complete ? undefined : table;
        return table;
      })
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  };
  return { read, peek, close: () => controller.abort() };
}

export class ProcessTableSampler extends ServiceMap.Service<
  ProcessTableSampler,
  ReturnType<typeof makeProcessTableSampler>
>()("t3/resources/processTableSampler") {}

export const ProcessTableSamplerLive = Layer.effect(
  ProcessTableSampler,
  Effect.acquireRelease(
    Effect.sync(() => makeProcessTableSampler()),
    (sampler) => Effect.sync(sampler.close),
  ),
);
