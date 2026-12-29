import {
  CODE_REVIEW_PROMPT_MAX_CHARS,
  DOCUMENT_WORKFLOW_BRIEF_MAX_CHARS,
  INVESTIGATION_PROBLEM_MAX_CHARS,
  PLANNING_WORKFLOW_REQUIREMENT_MAX_CHARS,
  type ProjectId,
  type TurnId,
  type ThreadId,
  type MessageId,
  type InvestigationWorkflowId,
} from "@t3tools/contracts";
import { isImageOnlyBootstrapPrompt } from "@t3tools/shared/composerSendText";
import { formatThreadReference, isThreadReferenceId } from "@t3tools/shared/threadReferences";
import {
  continuationInstructions,
  continuedWorkflowPrompt,
  sourceThreadLabel,
  workflowRequestText,
  normalizeReferenceMaterial,
  transferredContext,
  continuationReferenceIssue,
} from "@t3tools/shared/workflowContinuation";
import { recallablePrompt } from "../components/chat/composer/promptHistory";
import { promptLinkScheme } from "../components/promptLinks/copyPromptLink";
import { deriveDisplayedUserMessageState } from "./terminalContext";
import { appendAttachedFilesToPrompt } from "./attachedFiles";

export const continuationDestinations = [
  "planning",
  "investigation",
  "codeReview",
  "document",
] as const;
export type WorkflowDestination = (typeof continuationDestinations)[number];
const inputLimits = {
  planning: PLANNING_WORKFLOW_REQUIREMENT_MAX_CHARS,
  investigation: INVESTIGATION_PROBLEM_MAX_CHARS,
  codeReview: CODE_REVIEW_PROMPT_MAX_CHARS,
  document: DOCUMENT_WORKFLOW_BRIEF_MAX_CHARS,
};
export type ContinuationDestination = "thread" | WorkflowDestination;
type Source = Readonly<{
  projectId: ProjectId;
  environmentId: string;
  profileId: string | null;
  workspaceRoot: string;
  threadId: ThreadId;
  turnId: TurnId;
  messageId: MessageId;
  title: string;
  completedAt: string;
  originalRequest: string | null;
  result: string;
}> &
  (
    | { readonly kind: "investigation"; readonly workflowId: InvestigationWorkflowId }
    | { readonly kind: "conversation" | "workflow"; readonly selection: "message" | "latest" }
  );
export type WorkflowContinuation = Source & {
  readonly omitted: readonly string[];
  readonly requestOmitted: readonly string[];
  readonly neutralized: boolean;
};

export function captureContinuation(
  source: Source,
  exclusions: readonly string[] = [],
  requestHasAttachments = false,
): WorkflowContinuation {
  const result = normalizeReferenceMaterial(source.result);
  if (!result.text) throw new Error("This response has no completed text to transfer.");
  const text = source.originalRequest ?? "";
  const displayed = deriveDisplayedUserMessageState(text);
  const attachments =
    requestHasAttachments ||
    displayed.attachedFilePaths.length > 0 ||
    isImageOnlyBootstrapPrompt(text);
  const resources = text.includes("<mcp_resources>", displayed.visibleText.length);
  // Chat hides malformed trailing examples too. Preserve them as inert text
  // when no generated payload was recognized.
  const requestText = displayed.contextCount
    ? recallablePrompt(text)
    : attachments || resources
      ? displayed.visibleText
      : text;
  const request = normalizeReferenceMaterial(
    source.kind === "conversation" ? requestText : workflowRequestText(requestText),
  );
  const requestOmitted: string[] = [];
  if (attachments) requestOmitted.push("attachments");
  if (displayed.contextCount) requestOmitted.push("terminal captures");
  if (resources) requestOmitted.push("resources");
  if (request.quotes) requestOmitted.push("quotes");
  return {
    ...source,
    result: result.text,
    originalRequest: request.text || null,
    omitted: result.quotes ? [...exclusions, "quotes"] : exclusions,
    requestOmitted,
    neutralized: result.neutralized || request.neutralized,
  };
}

export function continuationOmissions(source: WorkflowContinuation, includeRequest: boolean) {
  return includeRequest && source.originalRequest
    ? [...new Set([...source.omitted, ...source.requestOmitted])]
    : source.omitted;
}

export const continuationSourceLabels = {
  investigation: "Investigation",
  workflow: "Workflow thread",
  conversation: "Conversation",
};

export function continuationTitle(source: WorkflowContinuation, label: string) {
  const title =
    source.title
      .replace(/\p{Cc}/gu, " ")
      .replace(/\s+/g, " ")
      .trim() || continuationSourceLabels[source.kind];
  return (label + " · " + title)
    .slice(0, 80)
    .replace(/[\uD800-\uDBFF]$/, "")
    .trimEnd();
}

export function defaultIncludeRequest(source: WorkflowContinuation) {
  return source.kind === "investigation" || source.selection === "latest";
}

export function sourceThreadReference(threadId: ThreadId) {
  // Only the captured identity can grant access. Keep the source title out of the prompt.
  return isThreadReferenceId(threadId)
    ? formatThreadReference({
        threadId,
        title: sourceThreadLabel,
        scheme: promptLinkScheme,
      })
    : null;
}

export function continuationSections(source: WorkflowContinuation) {
  const format = (request: string | null) =>
    transferredContext({
      kind: source.kind,
      result: source.result,
      omitted: continuationOmissions(source, request !== null),
      request,
    });
  const resultOnly = format(null);
  return {
    sourceReference: sourceThreadReference(source.threadId),
    resultOnly,
    withRequest: source.originalRequest ? format(source.originalRequest) : resultOnly,
  };
}

export function composeContinuation(
  sections: ReturnType<typeof continuationSections>,
  includeRequest: boolean,
  destination: WorkflowDestination,
  instructions: string,
  paths: readonly string[],
  allowSourceAccess: boolean,
) {
  const limit = inputLimits[destination];
  // The workflow's author prompt already specifies the task.
  const prefix = [instructions.trim(), allowSourceAccess && sections.sourceReference]
    .filter(Boolean)
    .join("\n\n");
  const context = includeRequest ? sections.withRequest : sections.resultOnly;
  const scoped = destination === "investigation" || destination === "codeReview";
  const body = scoped
    ? continuedWorkflowPrompt(prefix, context)
    : [prefix, context].filter(Boolean).join("\n\n");
  const prompt = appendAttachedFilesToPrompt(body, paths);
  const excess = prompt.length - limit;
  const saving = includeRequest ? sections.withRequest.length - sections.resultOnly.length : 0;
  let issue =
    excess > 0
      ? [
          excess + (excess === 1 ? " character" : " characters") + " over the input limit.",
          saving ? "Excluding the original request saves " + saving + " characters." : "",
          sections.resultOnly.length > limit
            ? "The response alone exceeds the limit. Choose a shorter response."
            : "Shorten instructions, remove attachments or turn off source access.",
        ]
          .filter(Boolean)
          .join(" ")
      : continuationReferenceIssue(appendAttachedFilesToPrompt(prefix, paths).trim(), prompt);
  // A future continuation must recover the same instructions from this run.
  if (
    !issue &&
    ((scoped && continuationInstructions(body) !== prefix) ||
      workflowRequestText(body) !== instructions.trim())
  ) {
    issue =
      "Remove duplicate transferred context or reserved headings, or rename the final “Source thread” link.";
  }
  return { prompt, limit, issue };
}
