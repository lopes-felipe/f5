import { Schema } from "effect";
import { UploadId, UploadedAttachmentRef } from "../attachmentUpload";

export const MOBILE_API_VERSION = 1;
export const MOBILE_ROOT = "/mobile/v1";
export const MOBILE_CLOSE = { revoked: 4401, disabled: 4403, upgradeRequired: 4426 } as const;
// Leave room for JSON escaping and the envelope under the mobile socket's 64 KiB request cap.
export const MOBILE_REPLY_MAX_CHARS = 10_000;
/** Pages larger than this, fetched from `/attachments/<id>`, open on the desktop instead. */
export const MOBILE_HTML_RENDER_MAX_BYTES = 8 * 1024 * 1024;

const Id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));
const Sequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const OptionalId = Schema.NullOr(Id);
const MobileWorkflowKind = Schema.Literals(["planning", "review", "investigation"]);
export const MobileUploadId = UploadId;
export const MobileImageUpload = Schema.Struct({
  uploadId: MobileUploadId,
  sizeBytes: Sequence,
  draftThreadId: Id,
  kind: Schema.Literal("image"),
});
export const MobileApiWindow = Schema.Struct({ min: Sequence, current: Sequence });
export const MobileStatus = Schema.Struct({
  serverId: Id,
  serverVersion: Id,
  mobileApi: MobileApiWindow,
});
export const MobilePairRequest = Schema.Struct({
  code: Schema.String.check(Schema.isPattern(/^[A-Z2-7]{10}$/)),
  deviceName: Id,
  platform: Schema.Literals(["ios", "android"]),
  appVersion: Id,
  bundleId: Id,
});
export const MobilePairResponse = Schema.Struct({
  ...MobileStatus.fields,
  deviceId: Id,
  deviceToken: Schema.String,
  profileName: Schema.String,
});
export const MobileBootstrap = Schema.Struct({
  ...MobileStatus.fields,
  profileName: Schema.String,
  backendIncarnation: Id,
  ready: Schema.Boolean,
  newConversations: Schema.optionalKey(Schema.Boolean),
  workflows: Schema.optionalKey(Schema.Boolean),
  devicePreferences: Schema.optionalKey(Schema.Boolean),
  /** Tail activity carries turn ids and states, and `turns` lists diff stats per turn. */
  timeline: Schema.optionalKey(Schema.Boolean),
  /** `getThreadControls` and `setThreadControls` change model, mode and access from the phone. */
  threadControls: Schema.optionalKey(Schema.Boolean),
  /** `listThreads` pages archived conversations and `unarchive` restores one. */
  archive: Schema.optionalKey(Schema.Boolean),
  /** `getAppearance` resolves the host's active theme; the revision changes with it. */
  appearance: Schema.optionalKey(Schema.Boolean),
  appearanceRevision: Schema.optionalKey(Id),
  /** `reportClientError` writes phone crash reports to the host log. */
  clientReports: Schema.optionalKey(Schema.Boolean),
  /** Live Activity tokens register and the host pushes Live Activity updates. */
  liveActivities: Schema.optionalKey(Schema.Boolean),
  /** Shared items can start conversations with photos (`startConversation.attachments`). */
  startAttachments: Schema.optionalKey(Schema.Boolean),
  health: Schema.Literals(["ok", "degraded"]),
  attachmentLimits: Schema.Struct({
    maxCount: Schema.Int,
    maxImageBytes: Schema.Int,
    maxImagesBytes: Schema.Int,
  }),
});
export const MobileThreadShell = Schema.Struct({
  id: Id,
  projectId: OptionalId,
  title: Schema.String,
  branch: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  latestActivityAt: Schema.String,
  archivedAt: Schema.NullOr(Schema.String),
  snoozedUntil: Schema.NullOr(Schema.String),
  settledAt: Schema.NullOr(Schema.String),
  interactionMode: Schema.String,
  runtimeMode: Schema.String,
  sessionStatus: Schema.NullOr(Schema.String),
  activeTurnId: OptionalId,
  steerTurnId: Schema.optionalKey(OptionalId),
  latestTurn: Schema.NullOr(
    Schema.Struct({
      turnId: Id,
      state: Schema.String,
      completedAt: Schema.NullOr(Schema.String),
    }),
  ),
  workflowRole: Schema.NullOr(Schema.String),
  isSideChat: Schema.Boolean,
  attention: Schema.Struct({
    pendingApprovalRequestIds: Schema.Array(Id),
    pendingInputRequestIds: Schema.Array(Id),
    planReady: Schema.Boolean,
    latestFailedTurnId: OptionalId,
    latestCompletedTurnId: OptionalId,
  }),
});
export const MobileShell = Schema.Struct({
  snapshotSequence: Sequence,
  backendIncarnation: Id,
  projects: Schema.Array(
    Schema.Struct({
      id: Id,
      name: Schema.String,
      canStartConversation: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  threads: Schema.Array(MobileThreadShell),
});
export const MobileMessage = Schema.Struct({
  messageId: Id,
  role: Schema.String,
  text: Schema.String,
  truncated: Schema.optionalKey(Schema.Boolean),
  imageCount: Schema.optionalKey(Sequence),
  streaming: Schema.Boolean,
  createdAt: Schema.String,
});
export const MobileApproval = Schema.Struct({
  requestId: Id,
  kind: Schema.String,
  title: Schema.String,
  detail: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  decisionReason: Schema.optionalKey(Schema.String),
  defaultToNo: Schema.optionalKey(Schema.Boolean),
  decisions: Schema.Array(Schema.Literals(["accept", "decline", "cancel"])),
});
export const MobileQuestion = Schema.Struct({
  id: Id,
  header: Schema.String,
  question: Schema.String,
  options: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      description: Schema.String,
      value: Schema.optionalKey(Schema.String),
    }),
  ),
  optional: Schema.optionalKey(Schema.Boolean),
  multiSelect: Schema.optionalKey(Schema.Boolean),
  allowCustomAnswer: Schema.optionalKey(Schema.Boolean),
  initialAnswer: Schema.optionalKey(Schema.String),
});
export const MobilePendingInput = Schema.Struct({
  requestId: Id,
  hostOnly: Schema.Boolean,
  responseMode: Schema.Literals(["native", "message"]),
  questions: Schema.Array(MobileQuestion),
});
export const MobileTurnSummary = Schema.Struct({
  turnId: Id,
  state: Schema.String,
  startedAt: Schema.NullOr(Schema.String),
  completedAt: Schema.NullOr(Schema.String),
  diffStats: Schema.optionalKey(
    Schema.Struct({ files: Sequence, additions: Sequence, deletions: Sequence }),
  ),
  /**
   * The turn's checkpoint, for `getCheckpointReview` with `scope: "turn"`. Absent while the turn has none.
   * `canReviewTurn` is false when the previous checkpoint is missing.
   */
  review: Schema.optionalKey(Schema.Struct({ turnCount: Sequence, canReviewTurn: Schema.Boolean })),
});
export const MobileImageLimits = Schema.Struct({
  maxCount: Sequence,
  maxImageBytes: Sequence,
  maxImagesBytes: Sequence,
});
export const MobileThreadTail = Schema.Struct({
  snapshotSequence: Sequence,
  reviewCheckpoint: Schema.optionalKey(
    Schema.Struct({ turnCount: Sequence, canReviewTurn: Schema.Boolean }),
  ),
  replyRevision: Schema.optionalKey(Id),
  replyModel: Schema.optionalKey(Schema.String),
  replyImageLimits: Schema.optionalKey(MobileImageLimits),
  implementationRevision: Schema.optionalKey(Id),
  hasOlderMessages: Schema.optionalKey(Schema.Boolean),
  messages: Schema.Array(MobileMessage),
  approvals: Schema.Array(MobileApproval),
  pendingInputs: Schema.Array(MobilePendingInput),
  plan: Schema.NullOr(Schema.String),
  activity: Schema.Array(
    Schema.Struct({
      id: Id,
      createdAt: Schema.String,
      kind: Schema.String,
      summary: Schema.String,
      executionId: Schema.optionalKey(Id),
      /** With the `timeline` flag: the turn the activity belongs to, its state and tool name. */
      turnId: Schema.optionalKey(Id),
      status: Schema.optionalKey(Schema.Literals(["running", "completed", "failed"])),
      toolName: Schema.optionalKey(Schema.String),
      /** On `htmlRender` entries: the page an agent showed, at its newest version. */
      htmlRender: Schema.optionalKey(
        Schema.Struct({ attachmentId: Id, title: Schema.String, height: Schema.Int }),
      ),
    }),
  ),
  /** With the `timeline` flag: recent turns, oldest first, with their checkpoint diff stats. */
  turns: Schema.optionalKey(Schema.Array(MobileTurnSummary)),
});
export const MobileMessagePatch = Schema.Struct({
  ...MobileMessage.fields,
  sequence: Sequence,
  mode: Schema.Literals(["append", "replace"]),
  completed: Schema.Boolean,
});
export const MobileBatch = Schema.Struct({
  afterSequence: Sequence,
  throughSequence: Sequence,
  threadIds: Schema.Array(Id),
  projectsChanged: Schema.Boolean,
  selectedThreadId: OptionalId,
  messages: Schema.Array(MobileMessagePatch),
  tailInvalidated: Schema.Boolean,
  transcriptReset: Schema.Boolean,
});
export const MobileNotificationPrefs = Schema.Struct({
  approval: Schema.Boolean,
  input: Schema.Boolean,
  failed: Schema.Boolean,
  "plan-ready": Schema.Boolean,
  completed: Schema.Boolean,
  queue: Schema.optionalKey(Schema.Boolean),
  previews: Schema.Boolean,
  requestDetails: Schema.optionalKey(Schema.Boolean),
});
export type MobileNotificationPrefs = typeof MobileNotificationPrefs.Type;
export const MobileErrorCode = Schema.Literals([
  "busy",
  "starting",
  "stale-action",
  "invalid-request",
  "workspace-unavailable",
  "forbidden",
  "host-only",
  "rejected",
]);
export type MobileErrorCode = typeof MobileErrorCode.Type;

const Thread = { threadId: Id };
const Decision = { ...Thread, requestId: Id };
const SubmissionKey = { ...Thread, submissionId: Id, messageId: Id };
export const MobileSubmitReply = Schema.Struct({
  ...SubmissionKey,
  createdAt: Id,
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MOBILE_REPLY_MAX_CHARS)),
  intent: Schema.String,
  replyRevision: Id,
  observedTurnId: Schema.optionalKey(Id),
  attachments: Schema.optionalKey(
    Schema.Array(UploadedAttachmentRef).check(Schema.isMaxLength(20)),
  ),
  implementationRevision: Schema.optionalKey(Id),
});
export const MobileReplyReceipt = Schema.Struct({
  disposition: Schema.Literals(["unknown", "started", "queued", "paused", "steered", "rejected"]),
  reason: Schema.optionalKey(Schema.String),
  holdReasons: Schema.optionalKey(Schema.Array(Schema.String)),
});
export const MobileNewConversationDefaults = Schema.Struct({
  revision: Id,
  model: Schema.String,
  runtimeMode: Schema.String,
  interactionMode: Schema.String,
  /** With the `startAttachments` flag: photo limits for the provider the defaults resolve to. */
  imageLimits: Schema.optionalKey(MobileImageLimits),
});
export const MobileStartConversation = Schema.Struct({
  ...SubmissionKey,
  projectId: Id,
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MOBILE_REPLY_MAX_CHARS)),
  createdAt: Id,
  defaultsRevision: Id,
  overrides: Schema.optionalKey(
    Schema.Struct({ interactionMode: Schema.Literals(["default", "plan"]) }),
  ),
  /** With the `startAttachments` flag: photos uploaded for the new thread id. */
  attachments: Schema.optionalKey(
    Schema.Array(UploadedAttachmentRef).check(Schema.isMaxLength(20)),
  ),
});
const PushToken = Schema.String.check(Schema.isPattern(/^[0-9a-fA-F]{32,256}$/));
const PushEnvironment = Schema.Literals(["sandbox", "production"]);
export const MOBILE_CLIENT_REPORT_MAX_CHARS = 16 * 1024;
const ThreadListCursor = Schema.Struct({ latestActivityAt: Id, threadId: Id });
const PageSize = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }));
const QueueItem = { itemId: Id, updatedAt: Id };
const MobileQueue = Schema.Struct({
  revision: Sequence,
  paused: Schema.Boolean,
  reason: Schema.NullOr(Schema.String),
  canResume: Schema.Boolean,
  canPromote: Schema.Boolean,
  items: Schema.Array(
    Schema.Struct({
      ...QueueItem,
      text: Schema.String,
      status: Schema.String,
      editable: Schema.Boolean,
      locked: Schema.Boolean,
      scheduledAt: Schema.NullOr(Schema.String),
    }),
  ),
});
export const mobileMethods = {
  subscribe: Schema.Struct({
    selectedThreadId: OptionalId,
    resume: Schema.optionalKey(Schema.Struct({ afterSequence: Sequence, backendIncarnation: Id })),
  }),
  probe: Schema.Struct({}),
  getThreadShells: Schema.Struct({ threadIds: Schema.Array(Id).check(Schema.isMaxLength(256)) }),
  getThreadTail: Schema.Struct({ ...Thread, messageLimit: PageSize }),
  getCheckpointReview: Schema.Struct({
    ...Thread,
    turnCount: Sequence,
    scope: Schema.Literals(["conversation", "turn"]),
  }),
  getThreadHistory: Schema.Struct({
    ...Thread,
    cursor: Schema.Struct({ createdAt: Id, messageId: Id }),
    limit: PageSize,
  }),
  getCommandExecution: Schema.Struct({ ...Thread, id: Id }),
  submitReply: MobileSubmitReply,
  releaseReplyImage: Schema.Struct({ ...Thread, uploadId: MobileUploadId }),
  getNewConversationDefaults: Schema.Struct({ projectId: Id }),
  getWorkflows: Schema.Struct({}),
  retryWorkflow: Schema.Struct({ workflowId: Id, kind: MobileWorkflowKind, updatedAt: Id }),
  startConversation: MobileStartConversation,
  submissionStatus: Schema.Struct(SubmissionKey),
  respondToApproval: Schema.Struct({
    ...Decision,
    decision: Schema.Literals(["accept", "decline", "cancel"]),
  }),
  respondToQuestion: Schema.Struct({
    ...Decision,
    answers: Schema.Record(
      Schema.String,
      Schema.Union([Schema.String, Schema.Array(Schema.String)]),
    ),
  }),
  dismissQuestion: Schema.Struct(Decision),
  interrupt: Schema.Struct({ ...Thread, turnId: Id }),
  settle: Schema.Struct(Thread),
  unsettle: Schema.Struct(Thread),
  snooze: Schema.Struct({ ...Thread, until: Id }),
  unsnooze: Schema.Struct(Thread),
  archive: Schema.Struct(Thread),
  getQueue: Schema.Struct(Thread),
  updateQueue: Schema.Struct({
    ...Thread,
    revision: Sequence,
    change: Schema.Union([
      Schema.Struct({ action: Schema.Literal("pause"), paused: Schema.Boolean }),
      Schema.Struct({
        action: Schema.Literal("edit"),
        ...QueueItem,
        text: Schema.String.check(Schema.isMaxLength(8000)),
      }),
      Schema.Struct({ action: Schema.Literal("cancel"), ...QueueItem }),
      Schema.Struct({ action: Schema.Literal("promote"), ...QueueItem }),
      Schema.Struct({
        action: Schema.Literal("reorder"),
        itemIds: Schema.Array(Id).check(Schema.isMaxLength(21)),
      }),
    ]),
  }),
  registerPush: Schema.Struct({
    pushToken: PushToken,
    environment: PushEnvironment,
    bundleId: Id,
  }),
  getThreadControls: Schema.Struct(Thread),
  setThreadControls: Schema.Struct({
    ...Thread,
    revision: Id,
    model: Schema.optionalKey(Id),
    interactionMode: Schema.optionalKey(Schema.Literals(["default", "plan"])),
    runtimeMode: Schema.optionalKey(Id),
  }),
  listThreads: Schema.Struct({
    filter: Schema.Literal("archived"),
    cursor: Schema.optionalKey(ThreadListCursor),
    limit: PageSize,
  }),
  unarchive: Schema.Struct(Thread),
  reportClientError: Schema.Struct({
    report: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(MOBILE_CLIENT_REPORT_MAX_CHARS),
    ),
  }),
  getAppearance: Schema.Struct({}),
  registerLiveActivity: Schema.Struct({
    /** Stored for remote starts (iOS 17.2+); the host doesn't start activities remotely yet. */
    pushToStartToken: Schema.NullOr(PushToken),
    environment: PushEnvironment,
    bundleId: Id,
  }),
  registerLiveActivityToken: Schema.Struct({ ...Thread, activityId: Id, token: PushToken }),
  endLiveActivity: Schema.Struct({ ...Thread, activityId: Id }),
  setPresence: Schema.Struct({ foreground: Schema.Boolean, viewingThreadId: OptionalId }),
  setNotificationPrefs: MobileNotificationPrefs,
  getDevicePreferences: Schema.Struct({}),
  renameDevice: Schema.Struct({ name: Id }),
  unregisterPush: Schema.Struct({}),
} as const;
export const MobileRequestEnvelope = Schema.Struct({ id: Id, method: Id, body: Schema.Unknown });
export const MobileSubscribeResult = Schema.Struct({
  head: Sequence,
  snapshotRequired: Schema.Boolean,
  batches: Schema.Array(MobileBatch),
});
export const MobileHistory = Schema.Struct({
  snapshotSequence: Sequence,
  messages: Schema.Array(MobileMessage),
  cursor: Schema.NullOr(Schema.Struct({ createdAt: Id, messageId: Id })),
});
export const MobileCommandExecution = Schema.NullOr(
  Schema.Struct({
    id: Id,
    title: Schema.String,
    status: Schema.String,
    output: Schema.String,
    truncated: Schema.Boolean,
  }),
);

const SequenceReceipt = Schema.Struct({ sequence: Sequence });
const ControlOption = Schema.Struct({ id: Id, label: Schema.String });
export const MobileThreadControls = Schema.Struct({
  revision: Id,
  current: Schema.Struct({
    model: Schema.String,
    interactionMode: Schema.Literals(["default", "plan"]),
    runtimeMode: Schema.String,
  }),
  models: Schema.Array(ControlOption),
  /** Least to most access; choosing a later entry raises the thread's access. */
  runtimeModes: Schema.Array(ControlOption),
  /**
   * False while a turn runs or when the provider offers one model. The change applies from the
   * next turn (as a deferred switch), so it doesn't depend on the live session switching models.
   */
  canChangeModel: Schema.Boolean,
});
const HexColor = Schema.String.check(Schema.isPattern(/^#[0-9a-f]{6}([0-9a-f]{2})?$/));
export const MobileAppearance = Schema.Struct({
  revision: Id,
  themeId: Id,
  light: Schema.Record(Schema.String, HexColor),
  dark: Schema.Record(Schema.String, HexColor),
});
const MobileWorkflowList = Schema.Struct({
  workflows: Schema.Array(
    Schema.Struct({
      id: Id,
      title: Schema.String,
      projectId: Id,
      kind: MobileWorkflowKind,
      updatedAt: Id,
      canRetry: Schema.Boolean,
      stages: Schema.Array(
        Schema.Struct({
          label: Schema.String,
          status: Schema.String,
          threadId: Schema.NullOr(Id),
          needsAnswer: Schema.Boolean,
        }),
      ),
    }),
  ),
});
export const mobileResults = {
  subscribe: MobileSubscribeResult,
  probe: MobileBootstrap,
  getThreadShells: MobileShell,
  getThreadTail: MobileThreadTail,
  getCheckpointReview: Schema.Struct({ patch: Schema.String, truncated: Schema.Boolean }),
  getThreadHistory: MobileHistory,
  getCommandExecution: MobileCommandExecution,
  submitReply: MobileReplyReceipt,
  releaseReplyImage: Schema.Struct({ released: Schema.Literal(true) }),
  getNewConversationDefaults: MobileNewConversationDefaults,
  getWorkflows: MobileWorkflowList,
  retryWorkflow: Schema.Struct({ status: Schema.Literals(["started", "host-confirmation"]) }),
  startConversation: MobileReplyReceipt,
  submissionStatus: MobileReplyReceipt,
  respondToApproval: SequenceReceipt,
  respondToQuestion: SequenceReceipt,
  dismissQuestion: SequenceReceipt,
  interrupt: SequenceReceipt,
  settle: SequenceReceipt,
  unsettle: SequenceReceipt,
  snooze: SequenceReceipt,
  unsnooze: SequenceReceipt,
  archive: SequenceReceipt,
  getQueue: MobileQueue,
  updateQueue: MobileQueue,
  registerPush: Schema.Struct({ registered: Schema.Literal(true) }),
  getThreadControls: MobileThreadControls,
  setThreadControls: Schema.Struct({ revision: Id }),
  listThreads: Schema.Struct({
    threads: Schema.Array(MobileThreadShell),
    cursor: Schema.NullOr(ThreadListCursor),
  }),
  unarchive: SequenceReceipt,
  reportClientError: Schema.Struct({ recorded: Schema.Literal(true) }),
  getAppearance: MobileAppearance,
  registerLiveActivity: Schema.Struct({ registered: Schema.Literal(true) }),
  registerLiveActivityToken: Schema.Struct({ registered: Schema.Literal(true) }),
  endLiveActivity: Schema.Struct({ updated: Schema.Literal(true) }),
  setPresence: Schema.Struct({ updated: Schema.Literal(true) }),
  setNotificationPrefs: Schema.Struct({ updated: Schema.Literal(true) }),
  getDevicePreferences: Schema.Struct({ name: Id, notifications: MobileNotificationPrefs }),
  renameDevice: Schema.Struct({ name: Id }),
  unregisterPush: Schema.Struct({ updated: Schema.Literal(true) }),
} satisfies Record<keyof typeof mobileMethods, Schema.Top>;

// Main listener only.
export const MobileAccessStatus = Schema.Struct({
  state: Schema.Literals(["off", "listening", "waiting-for-tailscale", "error"]),
  apnsKeyStored: Schema.optionalKey(Schema.Boolean),
  address: Schema.optionalKey(Schema.String),
  port: Schema.optionalKey(Schema.Int),
  magicDnsName: Schema.optionalKey(Schema.String),
  detection: Schema.optionalKey(Schema.Literals(["cli", "heuristic"])),
  requiresConfirmation: Schema.optionalKey(Schema.Boolean),
  message: Schema.optionalKey(Schema.String),
});
export type MobileAccessStatus = typeof MobileAccessStatus.Type;
export const MobileDeviceId = Schema.Struct({ deviceId: Id });
export const MobileDeviceName = Schema.Struct({ deviceId: Id, name: Id });
export const MobileAccessEnabled = Schema.Struct({ enabled: Schema.Boolean });
export const MobileInterfaceConfirmation = Schema.Struct({ address: Id });
export const MobileApnsUpdate = Schema.Struct({
  teamId: Id,
  keyId: Id,
  baseBundleId: Id,
  privateKey: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(4096)))),
});
export interface MobilePairingCode {
  readonly code: string;
  readonly url: string;
  readonly expiresAt: number;
}
export interface MobileDeviceSummary {
  readonly deviceId: string;
  readonly name: string;
  readonly platform: string;
  readonly appVersion: string;
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly pushRegistered: boolean;
}
