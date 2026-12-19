import Migration0147 from "./Migrations/147_StorageMachineCleanupAudit.ts";
import Migration0168 from "./Migrations/168_ProviderExtensionStatuses.ts";
import Migration0169 from "./Migrations/169_ThreadContextBoundaries.ts";
import Migration0170 from "./Migrations/170_ProjectPinArchive.ts";
import Migration0171 from "./Migrations/171_SessionAutoCompactThreshold.ts";
import Migration0172 from "./Migrations/172_ThreadSideChat.ts";
import Migration0173 from "./Migrations/173_SessionAuthFailure.ts";
import Migration0174 from "./Migrations/174_WorktreeGroups.ts";
import Migration0175 from "./Migrations/175_UsageSpeedAndExternalIdentity.ts";
import Migration0176 from "./Migrations/176_McpHubGovernance.ts";
import Migration0177 from "./Migrations/177_McpRepositoryTrust.ts";
import Migration0178 from "./Migrations/178_MobileDevices.ts";
import Migration0179 from "./Migrations/179_PendingApprovalActivityLookup.ts";
import Migration0180 from "./Migrations/180_ThreadPullRequestLookupCollation.ts";
import Migration0181 from "./Migrations/181_PullRequestWatchPermanentFailures.ts";
import Migration0182 from "./Migrations/182_McpAppToolCallReceipts.ts";
import Migration0183 from "./Migrations/183_AppContextDeliveries.ts";
import Migration0184 from "./Migrations/184_HtmlRenderModelContext.ts";
import Migration0161 from "./Migrations/161_UsageNativeIdentity.ts";
import Migration0154 from "./Migrations/154_DesktopActivityPendingIndex.ts";
import Migration0155 from "./Migrations/155_BackgroundWorkNativeParentSession.ts";
import Migration0156 from "./Migrations/156_UpstreamReclassifyRuns.ts";
import Migration0157 from "./Migrations/157_ProjectionThreadActivitiesWorktreeSetupIndex.ts";
import Migration0158 from "./Migrations/158_ProviderTurnDeliveryPendingIndex.ts";
import Migration0159 from "./Migrations/159_EventCompactionKeepLast.ts";
import Migration0160 from "./Migrations/160_DropUnreadEventIndexes.ts";
import Migration0162 from "./Migrations/162_UsageFactsThreadIndex.ts";
import Migration0163 from "./Migrations/163_DropUnreadReceiptIndexes.ts";
import Migration0164 from "./Migrations/164_UpstreamPortReviewRecovery.ts";
import Migration0165 from "./Migrations/165_UsageResetCreditGrant.ts";
import Migration0166 from "./Migrations/166_ThreadPullRequestLookupIndex.ts";
import Migration0167 from "./Migrations/167_PrHubSeenBaseline.ts";
import Migration0152 from "./Migrations/152_UpstreamTopicOutcomes.ts";
import Migration0137 from "./Migrations/137_UpstreamPorts.ts";
import Migration0136 from "./Migrations/136_ScratchProjects.ts";
import Migration0135 from "./Migrations/135_RestartBackgroundWork.ts";
import Migration0134 from "./Migrations/134_BackgroundWorkEffort.ts";
import Migration0133 from "./Migrations/133_NativeHistoryRetiredTurns.ts";
import Migration0132 from "./Migrations/132_McpApps.ts";
import Migration0131 from "./Migrations/131_ThreadSettlement.ts";
import Migration0130 from "./Migrations/130_ThreadPullRequestWatches.ts";
import Migration0129 from "./Migrations/129_PrHubReviewGuides.ts";
import Migration0128 from "./Migrations/128_ProviderTurnDeliveryBoundaryIndex.ts";
import Migration0138 from "./Migrations/138_ScheduledTasks.ts";
import Migration0139 from "./Migrations/139_ScheduledTaskQuarantine.ts";
import Migration0140 from "./Migrations/140_UpstreamTopicHistoryIndex.ts";
import Migration0141 from "./Migrations/141_QueueHumanSend.ts";
import Migration0142 from "./Migrations/142_ScheduledRunSharedThreads.ts";
import Migration0143 from "./Migrations/143_UpstreamPortQueue.ts";
import Migration0144 from "./Migrations/144_UpstreamOutcomeRetries.ts";
import Migration0145 from "./Migrations/145_UpstreamPortReviews.ts";
import Migration0146 from "./Migrations/146_ProjectionThreadMessagesReasoningTokens.ts";
import Migration0148 from "./Migrations/148_ProjectionThreadActivitiesRankIndex.ts";
import Migration0149 from "./Migrations/149_ThreadReferenceGrants.ts";
import Migration0150 from "./Migrations/150_ExcludeImageOnlyPromptFromSearch.ts";
import Migration0151 from "./Migrations/151_ProviderHandoffState.ts";
import Migration0153 from "./Migrations/153_ProjectionThreadCommandExecutionsDescription.ts";
import Migration0127 from "./Migrations/127_ClearPlanningWorkflowLaneBranches.ts";
import Migration0126 from "./Migrations/126_ProviderTerminalRecoveryIndexes.ts";
import Migration0124 from "./Migrations/124_ProviderTerminalRetry.ts";
import Migration0125 from "./Migrations/125_ProviderTerminalRetryIndexes.ts";
import Migration0123 from "./Migrations/123_WorkspaceMoveRecoveryIndex.ts";
import Migration0122 from "./Migrations/122_StorageActivity.ts";
import Migration0121 from "./Migrations/121_AttachmentDeletionGuards.ts";
import Migration0120 from "./Migrations/120_ProjectMcpDisabledCommonServers.ts";
import Migration0119 from "./Migrations/119_WorkspaceTransitions.ts";
import Migration0118 from "./Migrations/118_WorktreePreparations.ts";
import Migration0117 from "./Migrations/117_WorkflowSummaries.ts";
import Migration0116 from "./Migrations/116_UsageAccountHistory.ts";
import Migration0115 from "./Migrations/115_DeliveryHistoryEvidence.ts";
import Migration0114 from "./Migrations/114_BotTasks.ts";
import Migration0113 from "./Migrations/113_AgentBridge.ts";
import Migration0112 from "./Migrations/112_ProviderNativeCommandIds.ts";
import Migration0111 from "./Migrations/111_ThreadBackgroundWorkIdentity.ts";
import Migration0110 from "./Migrations/110_NativeOperations.ts";
import Migration0107 from "./Migrations/107_DatabaseCompaction.ts";
import Migration0106 from "./Migrations/106_StorageAutomationAuditCodexStaging.ts";
import Migration0104 from "./Migrations/104_ProviderSubmissionProvenance.ts";
import Migration0109 from "./Migrations/109_AttachmentOwnerActivity.ts";
import Migration0105 from "./Migrations/105_ProjectionThreadTaskTracking.ts";
import Migration0108 from "./Migrations/108_ProjectionThreadSessionCapabilities.ts";
import Migration0093 from "./Migrations/093_AttachmentUploads.ts";
import Migration0092 from "./Migrations/092_ThreadPullRequestSearch.ts";
import Migration0091 from "./Migrations/091_PrHubRepositoryProvenance.ts";
import Migration0090 from "./Migrations/090_PrHubIndependentOperations.ts";
import Migration0089 from "./Migrations/089_PrHubConnectionFacts.ts";
import Migration0088 from "./Migrations/088_PrHubAttentionAcknowledgment.ts";
import Migration0087 from "./Migrations/087_PrHubReplyDrafts.ts";
import Migration0086 from "./Migrations/086_PrHubAbandonedReviews.ts";
import Migration0085 from "./Migrations/085_PrHubActiveReplies.ts";
import Migration0084 from "./Migrations/084_PrHubOperations.ts";
import Migration0083 from "./Migrations/083_PrHubReviewDrafts.ts";
import Migration0082 from "./Migrations/082_PrHubCoverage.ts";
import Migration0081 from "./Migrations/081_PrHubSyncTasks.ts";
import Migration0080 from "./Migrations/080_PrHubNotificationLeases.ts";
import Migration0079 from "./Migrations/079_PrHubPublicationRevision.ts";
import Migration0078 from "./Migrations/078_PrHubViewerIsolation.ts";
import Migration0077 from "./Migrations/077_PrHubAttentionVersion.ts";
/**
 * MigrationsLive - Migration runner with inline loader
 *
 * Uses Migrator.make with fromRecord to define migrations inline.
 * All migrations are statically imported - no dynamic file system loading.
 *
 * Migrations run automatically when the MigrationLayer is provided,
 * ensuring the database schema is always up-to-date before the application starts.
 */

import * as Migrator from "effect/unstable/sql/Migrator";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Layer from "effect/Layer";

import {
  BASELINE_DDL_STATEMENTS,
  BASELINE_MIGRATION_ID,
  BASELINE_SEED_STATEMENTS,
  EFFECT_SQL_MIGRATIONS_TABLE_SQL,
} from "./BaselineSchema.ts";

// Import all migrations statically
import Migration0001 from "./Migrations/001_OrchestrationEvents.ts";
import Migration0002 from "./Migrations/002_OrchestrationCommandReceipts.ts";
import Migration0003 from "./Migrations/003_CheckpointDiffBlobs.ts";
import Migration0004 from "./Migrations/004_ProviderSessionRuntime.ts";
import Migration0005 from "./Migrations/005_Projections.ts";
import Migration0006 from "./Migrations/006_ProjectionThreadSessionRuntimeModeColumns.ts";
import Migration0007 from "./Migrations/007_ProjectionThreadMessageAttachments.ts";
import Migration0008 from "./Migrations/008_ProjectionThreadActivitySequence.ts";
import Migration0009 from "./Migrations/009_ProviderSessionRuntimeMode.ts";
import Migration0010 from "./Migrations/010_ProjectionThreadsRuntimeMode.ts";
import Migration0011 from "./Migrations/011_OrchestrationThreadCreatedRuntimeMode.ts";
import Migration0012 from "./Migrations/012_ProjectionThreadsInteractionMode.ts";
import Migration0013 from "./Migrations/013_ProjectionThreadProposedPlans.ts";
import Migration0014 from "./Migrations/014_ProjectionThreadProposedPlanImplementation.ts";
import Migration0015 from "./Migrations/015_ProjectionTurnsSourceProposedPlan.ts";
import Migration0016 from "./Migrations/016_ProjectionThreadsLastInteractionAt.ts";
import Migration0017 from "./Migrations/017_ProjectionThreadsArchivedAt.ts";
import Migration0018 from "./Migrations/018_ProjectionThreadCommandExecutions.ts";
import Migration0019 from "./Migrations/019_ProjectionThreadMessagesReasoningText.ts";
import Migration0020 from "./Migrations/020_ProjectionPlanningWorkflows.ts";
import Migration0021 from "./Migrations/021_ProjectionCodeReviewWorkflows.ts";
import Migration0022 from "./Migrations/022_ProjectionThreadsTasks.ts";
import Migration0023 from "./Migrations/023_ProjectionThreadsCompaction.ts";
import Migration0024 from "./Migrations/024_ProjectionProjectMemories.ts";
import Migration0025 from "./Migrations/025_ProjectionThreadsTaskMetadata.ts";
import Migration0026 from "./Migrations/026_ProjectionProjectSkills.ts";
import Migration0027 from "./Migrations/027_ProjectionThreadSessionState.ts";
import Migration0028 from "./Migrations/028_ProjectionThreadsEstimatedContextTokens.ts";
import Migration0029 from "./Migrations/029_ProjectionThreadSessionsTokenUsage.ts";
import Migration0030 from "./Migrations/030_ProjectionModelContextWindowTokens.ts";
import Migration0031 from "./Migrations/031_ProjectMcpConfigs.ts";
import Migration0032 from "./Migrations/032_ProviderSessionRuntimeProjectMcp.ts";
import Migration0033 from "./Migrations/033_ProjectMcpConfigScopes.ts";
import Migration0034 from "./Migrations/034_ProjectionThreadCommandExecutionsCwd.ts";
import Migration0035 from "./Migrations/035_ProjectionThreadFileChanges.ts";
import Migration0036 from "./Migrations/036_ProjectionThreadMessagesCreatedMessageId.ts";
import Migration0037 from "./Migrations/037_CleanupInvalidProjectionPendingApprovals.ts";
import Migration0038 from "./Migrations/038_ProviderSessionRuntimeInstanceId.ts";
import Migration0039 from "./Migrations/039_ProjectionThreadSessionInstanceId.ts";
import Migration0040 from "./Migrations/040_ProjectionThreadsModelSelection.ts";
import Migration0041 from "./Migrations/041_ProjectionProjectsDefaultModelSelection.ts";
import Migration0042 from "./Migrations/042_ProjectionThreadMessagesSkillCall.ts";
import Migration0043 from "./Migrations/043_ProjectMcpConfigsSchemaRepair.ts";
import Migration0044 from "./Migrations/044_ProjectionThreadCommandExecutionsSchemaRepair.ts";
import Migration0045 from "./Migrations/045_ProjectionThreadsModelSchemaRepair.ts";
import Migration0046 from "./Migrations/046_ProjectionProjectsSchemaRepair.ts";
import Migration0047 from "./Migrations/047_ProjectionReadModelStartupTablesRepair.ts";
import Migration0048 from "./Migrations/048_ProjectionCoreSchemaRepair.ts";
import Migration0049 from "./Migrations/049_ProjectionInvestigationWorkflows.ts";
import Migration0050 from "./Migrations/050_CopyDebugWorkflowsToInvestigationWorkflows.ts";
import Migration0051 from "./Migrations/051_PrHub.ts";
import Migration0052 from "./Migrations/052_PrHubIgnoredAt.ts";
import Migration0053 from "./Migrations/053_PrHubAdvisories.ts";
import Migration0054 from "./Migrations/054_NextTurnQueue.ts";
import Migration0055 from "./Migrations/055_GlobalSearchFts.ts";
import Migration0056 from "./Migrations/056_NextTurnQueueDispatchStartedAt.ts";
import Migration0057 from "./Migrations/057_NextTurnQueueRebuild.ts";
import Migration0058 from "./Migrations/058_TurnDeliveryDurability.ts";
import Migration0059 from "./Migrations/059_QueueReviewHardening.ts";
import Migration0060 from "./Migrations/060_NextTurnQueueSchemaRepair.ts";
import Migration0061 from "./Migrations/061_TurnDurabilitySchemaRepair.ts";
import Migration0062 from "./Migrations/062_LegacyTurnQuiescenceBackfill.ts";
import Migration0063 from "./Migrations/063_ProviderSessionLaunchFingerprint.ts";
import Migration0064 from "./Migrations/064_ThreadPinsAndSnoozes.ts";
import Migration0065 from "./Migrations/065_ThreadTitleRegeneration.ts";
import Migration0066 from "./Migrations/066_ThreadBackgroundWork.ts";
import Migration0067 from "./Migrations/067_ProjectEnvironmentAndIconOverrides.ts";
import Migration0068 from "./Migrations/068_UsageFacts.ts";
import Migration0069 from "./Migrations/069_PrProviderDiscriminant.ts";
import Migration0070 from "./Migrations/070_StructuredSessionErrorIdentity.ts";
import Migration0071 from "./Migrations/071_UsageEventTimeIndex.ts";
import Migration0072 from "./Migrations/072_PrProviderQualifiedKeys.ts";
import Migration0073 from "./Migrations/073_UsageFactRecordedAt.ts";
import Migration0074 from "./Migrations/074_ProviderTerminalEvents.ts";
import Migration0075 from "./Migrations/075_SessionErrorRetryability.ts";
import Migration0076 from "./Migrations/076_AuxiliaryTurnProjectionRepair.ts";
import { Effect } from "effect";

/**
 * Migration loader with all migrations defined inline.
 *
 * Key format: "{id}_{name}" where:
 * - id: numeric migration ID (determines execution order)
 * - name: descriptive name for the migration
 *
 * Uses Migrator.fromRecord which parses the key format and
 * returns migrations sorted by ID.
 */
import Migration0094 from "./Migrations/094_ProjectionPendingUserInputs.ts";

import Migration0095 from "./Migrations/095_AttachmentOwnerKinds.ts";

import Migration0096 from "./Migrations/096_RewindOperations.ts";

import Migration0097 from "./Migrations/097_RestartTurnMarkers.ts";

import Migration0098 from "./Migrations/098_StorageAutomationAudit.ts";

import Migration0099 from "./Migrations/099_RewindDraftThreadIndex.ts";
import Migration0185 from "./Migrations/185_QueueCheckpointOverlap.ts";
import Migration0186 from "./Migrations/186_NextTurnQueueHolds.ts";
import Migration0187 from "./Migrations/187_CheckpointCaptureAttempts.ts";
import Migration0188 from "./Migrations/188_QueueSendConditions.ts";
import Migration0189 from "./Migrations/189_QueueSessionFailureAcknowledgement.ts";
import Migration0190 from "./Migrations/190_WorkflowBenchmark.ts";
import Migration0191 from "./Migrations/191_WorkflowBenchmarkSubagents.ts";
import Migration0192 from "./Migrations/192_RepairDuplicateWorkflowCosts.ts";

import Migration0100 from "./Migrations/100_ProjectionThreadTitleState.ts";

import Migration0103 from "./Migrations/103_UsageLimitResume.ts";
import Migration0102 from "./Migrations/102_ForgeAccounts.ts";
import Migration0101 from "./Migrations/101_UsageResetCreditRequests.ts";

export const MIGRATIONS = {
  "169_ThreadContextBoundaries": Migration0169,
  "170_ProjectPinArchive": Migration0170,
  "171_SessionAutoCompactThreshold": Migration0171,
  "172_ThreadSideChat": Migration0172,
  "173_SessionAuthFailure": Migration0173,
  "174_WorktreeGroups": Migration0174,
  "175_UsageSpeedAndExternalIdentity": Migration0175,
  "176_McpHubGovernance": Migration0176,
  "177_McpRepositoryTrust": Migration0177,
  "178_MobileDevices": Migration0178,
  "179_PendingApprovalActivityLookup": Migration0179,
  "180_ThreadPullRequestLookupCollation": Migration0180,
  "181_PullRequestWatchPermanentFailures": Migration0181,
  "182_McpAppToolCallReceipts": Migration0182,
  "183_AppContextDeliveries": Migration0183,
  "184_HtmlRenderModelContext": Migration0184,
  "185_QueueCheckpointOverlap": Migration0185,
  "186_NextTurnQueueHolds": Migration0186,
  "187_CheckpointCaptureAttempts": Migration0187,
  "188_QueueSendConditions": Migration0188,
  "189_QueueSessionFailureAcknowledgement": Migration0189,
  "190_WorkflowBenchmark": Migration0190,
  "191_WorkflowBenchmarkSubagents": Migration0191,
  "192_RepairDuplicateWorkflowCosts": Migration0192,
  "168_ProviderExtensionStatuses": Migration0168,
  "161_UsageNativeIdentity": Migration0161,
  "154_DesktopActivityPendingIndex": Migration0154,
  "155_BackgroundWorkNativeParentSession": Migration0155,
  "156_UpstreamReclassifyRuns": Migration0156,
  "157_ProjectionThreadActivitiesWorktreeSetupIndex": Migration0157,
  "158_ProviderTurnDeliveryPendingIndex": Migration0158,
  "159_EventCompactionKeepLast": Migration0159,
  "160_DropUnreadEventIndexes": Migration0160,
  "162_UsageFactsThreadIndex": Migration0162,
  "163_DropUnreadReceiptIndexes": Migration0163,
  "164_UpstreamPortReviewRecovery": Migration0164,
  "165_UsageResetCreditGrant": Migration0165,
  "166_ThreadPullRequestLookupIndex": Migration0166,
  "167_PrHubSeenBaseline": Migration0167,
  "152_UpstreamTopicOutcomes": Migration0152,
  "147_StorageMachineCleanupAudit": Migration0147,
  // 124 to 128 shipped on main first; the October migrations follow them.
  "137_UpstreamPorts": Migration0137,
  "136_ScratchProjects": Migration0136,
  "135_RestartBackgroundWork": Migration0135,
  "131_ThreadSettlement": Migration0131,
  "132_McpApps": Migration0132,
  "133_NativeHistoryRetiredTurns": Migration0133,
  "134_BackgroundWorkEffort": Migration0134,
  "130_ThreadPullRequestWatches": Migration0130,
  "129_PrHubReviewGuides": Migration0129,
  "124_ProviderTerminalRetry": Migration0124,
  "125_ProviderTerminalRetryIndexes": Migration0125,
  "126_ProviderTerminalRecoveryIndexes": Migration0126,
  "127_ClearPlanningWorkflowLaneBranches": Migration0127,
  "128_ProviderTurnDeliveryBoundaryIndex": Migration0128,
  "138_ScheduledTasks": Migration0138,
  "139_ScheduledTaskQuarantine": Migration0139,
  "140_UpstreamTopicHistoryIndex": Migration0140,
  "141_QueueHumanSend": Migration0141,
  "142_ScheduledRunSharedThreads": Migration0142,
  "143_UpstreamPortQueue": Migration0143,
  "144_UpstreamOutcomeRetries": Migration0144,
  "145_UpstreamPortReviews": Migration0145,
  "146_ProjectionThreadMessagesReasoningTokens": Migration0146,
  "148_ProjectionThreadActivitiesRankIndex": Migration0148,
  "149_ThreadReferenceGrants": Migration0149,
  "150_ExcludeImageOnlyPromptFromSearch": Migration0150,
  "151_ProviderHandoffState": Migration0151,
  "153_ProjectionThreadCommandExecutionsDescription": Migration0153,
  "122_StorageActivity": Migration0122,
  "123_WorkspaceMoveRecoveryIndex": Migration0123,
  "121_AttachmentDeletionGuards": Migration0121,
  "119_WorkspaceTransitions": Migration0119,
  "120_ProjectMcpDisabledCommonServers": Migration0120,
  "118_WorktreePreparations": Migration0118,
  "116_UsageAccountHistory": Migration0116,
  "117_WorkflowSummaries": Migration0117,
  "115_DeliveryHistoryEvidence": Migration0115,
  "114_BotTasks": Migration0114,
  "113_AgentBridge": Migration0113,
  "112_ProviderNativeCommandIds": Migration0112,
  "111_ThreadBackgroundWorkIdentity": Migration0111,
  "110_NativeOperations": Migration0110,
  "109_AttachmentOwnerActivity": Migration0109,
  "102_ForgeAccounts": Migration0102,
  "108_ProjectionThreadSessionCapabilities": Migration0108,
  "105_ProjectionThreadTaskTracking": Migration0105,
  "104_ProviderSubmissionProvenance": Migration0104,
  // 105 is taken by ProjectionThreadTaskTracking in PR #84, which must land first.
  "106_StorageAutomationAuditCodexStaging": Migration0106,
  "107_DatabaseCompaction": Migration0107,
  "103_UsageLimitResume": Migration0103,
  "101_UsageResetCreditRequests": Migration0101,
  "100_ProjectionThreadTitleState": Migration0100,
  "99_RewindDraftThreadIndex": Migration0099,
  "98_StorageAutomationAudit": Migration0098,
  "97_RestartTurnMarkers": Migration0097,
  "96_RewindOperations": Migration0096,
  "95_AttachmentOwnerKinds": Migration0095,
  "94_ProjectionPendingUserInputs": Migration0094,
  "93_AttachmentUploads": Migration0093,
  "1_OrchestrationEvents": Migration0001,
  "2_OrchestrationCommandReceipts": Migration0002,
  "3_CheckpointDiffBlobs": Migration0003,
  "4_ProviderSessionRuntime": Migration0004,
  "5_Projections": Migration0005,
  "6_ProjectionThreadSessionRuntimeModeColumns": Migration0006,
  "7_ProjectionThreadMessageAttachments": Migration0007,
  "8_ProjectionThreadActivitySequence": Migration0008,
  "9_ProviderSessionRuntimeMode": Migration0009,
  "10_ProjectionThreadsRuntimeMode": Migration0010,
  "11_OrchestrationThreadCreatedRuntimeMode": Migration0011,
  "12_ProjectionThreadsInteractionMode": Migration0012,
  "13_ProjectionThreadProposedPlans": Migration0013,
  "14_ProjectionThreadProposedPlanImplementation": Migration0014,
  "15_ProjectionTurnsSourceProposedPlan": Migration0015,
  "16_ProjectionThreadsLastInteractionAt": Migration0016,
  "17_ProjectionThreadsArchivedAt": Migration0017,
  "18_ProjectionThreadCommandExecutions": Migration0018,
  "19_ProjectionThreadMessagesReasoningText": Migration0019,
  "20_ProjectionPlanningWorkflows": Migration0020,
  "21_ProjectionCodeReviewWorkflows": Migration0021,
  "22_ProjectionThreadsTasks": Migration0022,
  "23_ProjectionThreadsCompaction": Migration0023,
  "24_ProjectionProjectMemories": Migration0024,
  "25_ProjectionThreadsTaskMetadata": Migration0025,
  "26_ProjectionProjectSkills": Migration0026,
  "27_ProjectionThreadSessionState": Migration0027,
  "28_ProjectionThreadsEstimatedContextTokens": Migration0028,
  "29_ProjectionThreadSessionsTokenUsage": Migration0029,
  "30_ProjectionModelContextWindowTokens": Migration0030,
  "31_ProjectMcpConfigs": Migration0031,
  "32_ProviderSessionRuntimeProjectMcp": Migration0032,
  "33_ProjectMcpConfigScopes": Migration0033,
  "34_ProjectionThreadCommandExecutionsCwd": Migration0034,
  "35_ProjectionThreadFileChanges": Migration0035,
  "36_ProjectionThreadMessagesCreatedMessageId": Migration0036,
  "37_CleanupInvalidProjectionPendingApprovals": Migration0037,
  "38_ProviderSessionRuntimeInstanceId": Migration0038,
  "39_ProjectionThreadSessionInstanceId": Migration0039,
  "40_ProjectionThreadsModelSelection": Migration0040,
  "41_ProjectionProjectsDefaultModelSelection": Migration0041,
  "42_ProjectionThreadMessagesSkillCall": Migration0042,
  "43_ProjectMcpConfigsSchemaRepair": Migration0043,
  "44_ProjectionThreadCommandExecutionsSchemaRepair": Migration0044,
  "45_ProjectionThreadsModelSchemaRepair": Migration0045,
  "46_ProjectionProjectsSchemaRepair": Migration0046,
  "47_ProjectionReadModelStartupTablesRepair": Migration0047,
  "48_ProjectionCoreSchemaRepair": Migration0048,
  "49_ProjectionInvestigationWorkflows": Migration0049,
  "50_CopyDebugWorkflowsToInvestigationWorkflows": Migration0050,
  "51_PrHub": Migration0051,
  "52_PrHubIgnoredAt": Migration0052,
  "53_PrHubAdvisories": Migration0053,
  "54_NextTurnQueue": Migration0054,
  "55_GlobalSearchFts": Migration0055,
  "56_NextTurnQueueDispatchStartedAt": Migration0056,
  "57_NextTurnQueueRebuild": Migration0057,
  "58_TurnDeliveryDurability": Migration0058,
  "59_QueueReviewHardening": Migration0059,
  "60_NextTurnQueueSchemaRepair": Migration0060,
  "61_TurnDurabilitySchemaRepair": Migration0061,
  "62_LegacyTurnQuiescenceBackfill": Migration0062,
  "63_ProviderSessionLaunchFingerprint": Migration0063,
  "64_ThreadPinsAndSnoozes": Migration0064,
  "65_ThreadTitleRegeneration": Migration0065,
  "66_ThreadBackgroundWork": Migration0066,
  "67_ProjectEnvironmentAndIconOverrides": Migration0067,
  "68_UsageFacts": Migration0068,
  "69_PrProviderDiscriminant": Migration0069,
  "70_StructuredSessionErrorIdentity": Migration0070,
  "71_UsageEventTimeIndex": Migration0071,
  "72_PrProviderQualifiedKeys": Migration0072,
  "73_UsageFactRecordedAt": Migration0073,
  "74_ProviderTerminalEvents": Migration0074,
  "75_SessionErrorRetryability": Migration0075,
  "76_AuxiliaryTurnProjectionRepair": Migration0076,
  "77_PrHubAttentionVersion": Migration0077,
  "78_PrHubViewerIsolation": Migration0078,
  "79_PrHubPublicationRevision": Migration0079,
  "80_PrHubNotificationLeases": Migration0080,
  "81_PrHubSyncTasks": Migration0081,
  "82_PrHubCoverage": Migration0082,
  "83_PrHubReviewDrafts": Migration0083,
  "84_PrHubOperations": Migration0084,
  "85_PrHubActiveReplies": Migration0085,
  "86_PrHubAbandonedReviews": Migration0086,
  "87_PrHubReplyDrafts": Migration0087,
  "88_PrHubAttentionAcknowledgment": Migration0088,
  "89_PrHubConnectionFacts": Migration0089,
  "90_PrHubIndependentOperations": Migration0090,
  "91_PrHubRepositoryProvenance": Migration0091,
  "92_ThreadPullRequestSearch": Migration0092,
} as const;

export const LATEST_MIGRATION_ID = Math.max(
  ...Object.keys(MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const latestMigrationKey = Object.keys(MIGRATIONS).find((key) =>
  key.startsWith(`${LATEST_MIGRATION_ID}_`),
);
if (!latestMigrationKey) {
  throw new Error(`Could not resolve migration ${LATEST_MIGRATION_ID}.`);
}

export const LATEST_MIGRATION = {
  migrationId: LATEST_MIGRATION_ID,
  name: latestMigrationKey.slice(latestMigrationKey.indexOf("_") + 1),
} as const;

const loader = Migrator.fromRecord(MIGRATIONS);

/**
 * Migrator run function - no schema dumping needed
 * Uses the base Migrator.make without platform dependencies
 */
const run = Migrator.make({});

const BASELINE_MIGRATION_ENTRIES: ReadonlyArray<{
  readonly migrationId: number;
  readonly name: string;
}> = Object.keys(MIGRATIONS)
  .map((key) => {
    const separator = key.indexOf("_");
    return {
      migrationId: Number.parseInt(key.slice(0, separator), 10),
      name: key.slice(separator + 1),
    };
  })
  .filter((entry) => entry.migrationId <= BASELINE_MIGRATION_ID)
  .toSorted((left, right) => left.migrationId - right.migrationId);

if (LATEST_MIGRATION_ID < BASELINE_MIGRATION_ID) {
  throw new Error(
    `LATEST_MIGRATION_ID (${LATEST_MIGRATION_ID}) is behind BASELINE_MIGRATION_ID (${BASELINE_MIGRATION_ID}); regenerate BaselineSchema.ts.`,
  );
}

/**
 * Bootstraps a completely empty SQLite database directly to `BASELINE_MIGRATION_ID`
 * in a single `BEGIN IMMEDIATE` transaction, recording all baseline migration IDs
 * in `effect_sql_migrations`. The emptiness probe runs inside the transaction so
 * concurrent openers cannot race into duplicate `CREATE TABLE` statements.
 *
 * @internal Exported for migration bootstrap tests.
 */
export const applyBaselineSchemaIfFresh = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const existingTables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
        LIMIT 1
      `;
      if (existingTables.length > 0) {
        return false;
      }
      for (const statement of BASELINE_DDL_STATEMENTS) {
        yield* sql.unsafe(statement);
      }
      for (const statement of BASELINE_SEED_STATEMENTS) {
        yield* sql.unsafe(statement);
      }
      yield* sql.unsafe(EFFECT_SQL_MIGRATIONS_TABLE_SQL);
      for (const entry of BASELINE_MIGRATION_ENTRIES) {
        yield* sql`
          INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${entry.migrationId}, ${entry.name})
        `;
      }
      return true;
    }),
  );
});

/**
 * Run all migrations incrementally from scratch without the fresh-DB baseline
 * fast path.
 *
 * @internal Test and baseline-regeneration helper only; production code must use `runMigrations`.
 */
export const runIncrementalMigrations = Effect.gen(function* () {
  yield* run({ loader });
});

/** Reconstruct the reference schema for an imported backup's migration version. */
export function runMigrationsThrough(version: number) {
  const entries = Object.entries(MIGRATIONS).filter(([key]) => Number.parseInt(key, 10) <= version);
  return run({ loader: Migrator.fromRecord(Object.fromEntries(entries)) });
}

// Preview builds used these IDs before main assigned them. Apply the missing
// main migrations in order before running newer migrations that may need them.
const repairBenchmarkPreviewMigrations = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [tracking] = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (!tracking) return;
  const collisions = [
    [168, "WorkflowBenchmark", "ProviderExtensionStatuses", Migration0168],
    [169, "WorkflowBenchmarkSubagents", "ThreadContextBoundaries", Migration0169],
    [170, "RepairDuplicateWorkflowCosts", "ProjectPinArchive", Migration0170],
    [175, "WorkflowBenchmark", "UsageSpeedAndExternalIdentity", Migration0175],
    [176, "WorkflowBenchmarkSubagents", "McpHubGovernance", Migration0176],
    [177, "RepairDuplicateWorkflowCosts", "McpRepositoryTrust", Migration0177],
  ] as const;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const recorded = yield* sql<{ migration_id: number; name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations
        WHERE migration_id IN (168, 169, 170, 175, 176, 177)
      `;
      const byId = new Map(recorded.map(({ migration_id, name }) => [migration_id, name]));
      for (const [id, previewName, mainName, migration] of collisions) {
        if (byId.get(id) !== previewName) continue;
        yield* migration;
        yield* sql`
          UPDATE effect_sql_migrations SET name = ${mainName} WHERE migration_id = ${id}
        `;
      }
    }),
  );
});

/**
 * Run all pending migrations.
 *
 * On a brand-new database, bootstraps directly from `BaselineSchema` (migrations
 * 1..BASELINE_MIGRATION_ID) in a single transaction and then runs any newer
 * incremental migrations. Existing databases skip the baseline and run any
 * migrations with ID greater than the latest recorded migration.
 */
export const runMigrations = Effect.gen(function* () {
  yield* Effect.log("Running migrations...");
  const appliedBaseline = yield* applyBaselineSchemaIfFresh;
  if (appliedBaseline) {
    yield* Effect.log(`Applied squashed baseline schema (1..${BASELINE_MIGRATION_ID})`);
  } else {
    yield* repairBenchmarkPreviewMigrations;
  }
  yield* run({ loader });
  yield* Effect.log("Migrations ran successfully");
});

/**
 * Layer that runs migrations when the layer is built.
 *
 * Use this to ensure migrations run before your application starts.
 * Migrations are run automatically - no separate script is needed.
 *
 * @example
 * ```typescript
 * import { MigrationsLive } from "@acme/db/Migrations"
 * import * as SqliteClient from "@acme/db/SqliteClient"
 *
 * // Migrations run automatically when SqliteClient is provided
 * const AppLayer = MigrationsLive.pipe(
 *   Layer.provideMerge(SqliteClient.layer({ filename: "database.sqlite" }))
 * )
 * ```
 */
export const MigrationsLive = Layer.effectDiscard(runMigrations);
