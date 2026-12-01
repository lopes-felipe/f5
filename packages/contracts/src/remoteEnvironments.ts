import { Schema } from "effect";
import { EnvironmentId, ProjectId, ThreadId } from "./baseSchemas";

export const RemoteEnvironmentId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u));
export const RemoteEnvironmentRoute = Schema.StructWithRest(
  Schema.Struct({
    kind: Schema.String,
    host: Schema.optionalKey(Schema.String),
    allowUnverifiedHostKey: Schema.optionalKey(Schema.Boolean),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
export const RemoteEnvironmentSettings = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  routes: Schema.Array(RemoteEnvironmentRoute).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  keepRunning: Schema.optionalKey(Schema.Boolean),
  stayConnected: Schema.optionalKey(Schema.Boolean),
  installSource: Schema.optionalKey(Schema.Literals(["auto", "upload"])),
  /**
   * `idle` (the default) stages newer runtimes in the background and applies them, or a
   * required update, only while the remote has no active turns. `off` updates on request only.
   */
  autoUpdate: Schema.optionalKey(Schema.Literals(["idle", "off"])),
});
export const RemoteEnvironmentRecord = Schema.Struct({
  ...RemoteEnvironmentSettings.fields,
  id: RemoteEnvironmentId,
  pinnedEnvironmentId: Schema.optionalKey(EnvironmentId),
});
export type RemoteEnvironmentRecord = typeof RemoteEnvironmentRecord.Type;
export const RemoteEnvironmentRecords = Schema.Array(RemoteEnvironmentRecord);
export const RemoteEnvironmentTarget = Schema.Struct({ id: RemoteEnvironmentId });
export const RemoteEnvironmentUninstall = Schema.Struct({
  id: RemoteEnvironmentId,
  confirmation: RemoteEnvironmentSettings.fields.name,
});
export const RemoteEnvironmentUpdate = Schema.Struct({
  id: RemoteEnvironmentId,
  settings: RemoteEnvironmentSettings,
  forgetIdentity: Schema.optionalKey(Schema.Boolean),
});
/** Why the last connection attempt ended; never contains host output or secrets. */
export const RemoteEnvironmentOutcomeClass = Schema.Literals([
  "host-key",
  "auth",
  "platform",
  "glibc",
  "disk",
  "openssh",
  "forward",
  "transport",
  "version",
  "identity",
  "runtime",
  "not-installed",
]);
export type RemoteEnvironmentOutcomeClass = typeof RemoteEnvironmentOutcomeClass.Type;

export const RemoteEnvironmentView = Schema.Struct({
  ...RemoteEnvironmentRecord.fields,
  status: Schema.Literals([
    "disconnected",
    "connecting",
    "installing",
    "connected",
    "update-required",
    "client-outdated",
    "refused",
    "error",
  ]),
  reason: Schema.optionalKey(Schema.String),
  outcomeClass: Schema.optionalKey(RemoteEnvironmentOutcomeClass),
  /** False once the host reported no installed runtime; absent while unknown. */
  installed: Schema.optionalKey(Schema.Boolean),
  lastConnectedAt: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  /** A newer runtime the remote holds ready; it applies on a connect without active turns. */
  updateStaged: Schema.optionalKey(Schema.String),
  platform: Schema.optionalKey(Schema.String),
  activeTurns: Schema.optionalKey(Schema.Number),
  bytesReceived: Schema.optionalKey(Schema.Number),
  bytesTotal: Schema.optionalKey(Schema.Number),
  providers: Schema.optionalKey(Schema.Array(Schema.String)),
  index: Schema.optionalKey(
    Schema.Struct({
      updatedAt: Schema.String,
      projects: Schema.Array(
        Schema.Struct({
          id: ProjectId,
          name: Schema.String,
          cwd: Schema.String,
          createdAt: Schema.String,
        }),
      ),
      threads: Schema.Array(
        Schema.Struct({
          id: ThreadId,
          projectId: ProjectId,
          title: Schema.String,
          updatedAt: Schema.String,
          active: Schema.Boolean,
        }),
      ),
    }),
  ),
});
export type RemoteEnvironmentView = typeof RemoteEnvironmentView.Type;
