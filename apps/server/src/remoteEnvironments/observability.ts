import { Duration, Effect, Metric } from "effect";
import {
  increment,
  metricAttributes,
  remoteEnvironmentBytesUploaded,
  remoteEnvironmentConnectDuration,
  remoteEnvironmentGatewayStreams,
  remoteEnvironmentRefusalsTotal,
  remoteEnvironmentRetriesTotal,
  remoteEnvironmentTransitionsTotal,
} from "../observability/Metrics";
import type { RemoteEnvironmentEvent } from "./RemoteEnvironments";

/**
 * Turns service events into server log lines and metrics. Events carry ids, the SSH alias,
 * bounded classes and durations only, so nothing here can leak a token or host output.
 */
export function remoteEnvironmentEffect(event: RemoteEnvironmentEvent): Effect.Effect<void> {
  switch (event.kind) {
    case "transition": {
      const { kind: _kind, reason, ...fields } = event;
      const log = (
        event.status === "refused" || event.status === "error"
          ? Effect.logWarning("remote environment transition")
          : Effect.logInfo("remote environment transition")
      ).pipe(
        Effect.annotateLogs({
          remoteId: fields.id,
          host: fields.host,
          action: fields.action,
          attempt: fields.attempt,
          durationMs: fields.durationMs,
          status: fields.status,
          ...(fields.outcomeClass ? { outcomeClass: fields.outcomeClass } : {}),
          ...(reason ? { reason } : {}),
          ...(fields.bytesUploaded ? { bytesUploaded: fields.bytesUploaded } : {}),
        }),
      );
      const metrics: Effect.Effect<void>[] = [
        increment(remoteEnvironmentTransitionsTotal, {
          status: fields.status,
          outcome_class: fields.outcomeClass ?? "none",
        }),
      ];
      if (fields.status === "connected")
        metrics.push(
          Metric.update(
            Metric.withAttributes(
              remoteEnvironmentConnectDuration,
              metricAttributes({ action: fields.action }),
            ),
            Duration.millis(fields.durationMs),
          ),
        );
      if (fields.bytesUploaded)
        metrics.push(increment(remoteEnvironmentBytesUploaded, {}, fields.bytesUploaded));
      if (fields.status === "refused")
        metrics.push(
          increment(remoteEnvironmentRefusalsTotal, {
            outcome_class: fields.outcomeClass ?? "unknown",
          }),
        );
      return Effect.all([log, ...metrics], { discard: true });
    }
    case "retry":
      return Effect.all(
        [
          Effect.logInfo("remote environment retry").pipe(
            Effect.annotateLogs({ remoteId: event.id, attempt: event.attempt }),
          ),
          increment(remoteEnvironmentRetriesTotal, { attempt: event.attempt }),
        ],
        { discard: true },
      );
    case "gateway":
      // One aggregate series: remote ids are random and unbounded, so they stay in logs.
      return Metric.update(remoteEnvironmentGatewayStreams, event.streams);
    case "stage":
      return (
        event.outcome === "failed" ||
        event.outcome === "rolled-back" ||
        event.outcome === "fallback"
          ? Effect.logWarning("remote environment runtime update")
          : Effect.logInfo("remote environment runtime update")
      ).pipe(
        Effect.annotateLogs({
          remoteId: event.id,
          outcome: event.outcome,
          ...(event.version ? { version: event.version } : {}),
          ...(event.reason ? { reason: event.reason } : {}),
        }),
      );
    case "forward":
      return Effect.logInfo("remote environment port forward").pipe(
        Effect.annotateLogs({ remoteId: event.id, remotePort: event.remotePort, open: event.open }),
      );
    case "wake":
      return event.checked === 0
        ? Effect.void
        : Effect.logInfo("remote environment wake check").pipe(
            Effect.annotateLogs({ driftMs: event.driftMs, checked: event.checked }),
          );
  }
}
