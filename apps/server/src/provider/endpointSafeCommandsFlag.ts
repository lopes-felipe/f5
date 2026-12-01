import { Effect, Option, Scope, Stream } from "effect";

import { ServerSettingsService } from "../serverSettings.ts";

/** The "Endpoint-safe commands" setting as a value a hot path can read for free. */
export interface EndpointSafeCommandsFlag {
  readonly isEnabled: () => boolean;
}

/**
 * Reads the setting once and keeps it current from the settings change subscription, which stops with
 * `scope`. Provider hooks run on every tool call, and the settings service's own read waits on its
 * write lock and reads provider secrets, so they must not call it per request.
 *
 * Off when the settings service is absent (some tests) or a read fails.
 */
export const makeEndpointSafeCommandsFlag = (
  scope: Scope.Scope,
): Effect.Effect<EndpointSafeCommandsFlag> =>
  Effect.gen(function* () {
    let enabled = false;
    const serverSettings = yield* Effect.serviceOption(ServerSettingsService);
    if (Option.isNone(serverSettings)) {
      yield* Effect.logWarning("Endpoint-safe commands is off: no settings service is available");
    } else {
      const service = serverSettings.value;
      // Subscribe before the seed read so a write in between cannot be missed.
      const changes = yield* service.subscribeChanges.pipe(Scope.provide(scope));
      enabled = yield* service.getSettings.pipe(
        Effect.map((settings) => settings.endpointSafeCommands),
        Effect.tapError((error) =>
          Effect.logWarning(
            "could not read the Endpoint-safe commands setting; treating it as off until it changes",
            { detail: error.detail },
          ),
        ),
        Effect.orElseSucceed(() => false),
      );
      yield* Stream.runForEach(changes, (settings) =>
        Effect.sync(() => {
          enabled = settings.endpointSafeCommands;
        }),
      ).pipe(Effect.forkIn(scope));
    }
    return { isEnabled: () => enabled };
  });
