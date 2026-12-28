import {
  DOCUMENT_WORKFLOW_BRIEF_MAX_CHARS,
  PLANNING_WORKFLOW_REQUIREMENT_MAX_CHARS,
  type ProjectId,
  type TurnId,
  type ThreadId,
  type MessageId,
  type InvestigationWorkflowId,
} from "@t3tools/contracts";
import { isImageOnlyBootstrapPrompt } from "@t3tools/shared/composerSendText";
import {
  normalizeReferenceMaterial,
  transferredContext,
  continuationReferenceIssue,
} from "@t3tools/shared/workflowContinuation";
import { recallablePrompt } from "../components/chat/composer/promptHistory";
import { deriveDisplayedUserMessageState } from "./terminalContext";
import { appendAttachedFilesToPrompt } from "./attachedFiles";

export const continuationDestinations = ["planning", "document"] as const;
export type ContinuationDestination = (typeof continuationDestinations)[number];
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
    | { readonly kind: "conversation"; readonly selection: "message" | "latest" }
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
  const request = normalizeReferenceMaterial(
    displayed.contextCount
      ? recallablePrompt(text)
      : attachments || resources
        ? displayed.visibleText
        : text,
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

export function continuationTitle(source: WorkflowContinuation, label: string) {
  const title =
    source.title
      .replace(/\p{Cc}/gu, " ")
      .replace(/\s+/g, " ")
      .trim() || (source.kind === "investigation" ? "Investigation" : "Conversation");
  return (label + " · " + title)
    .slice(0, 80)
    .replace(/[\uD800-\uDBFF]$/, "")
    .trimEnd();
}

export function continuationSections(source: WorkflowContinuation) {
  const format = (request: string | null) =>
    transferredContext({
      investigation: source.kind === "investigation",
      result: source.result,
      omitted: continuationOmissions(source, request !== null),
      request,
    });
  const resultOnly = format(null);
  return {
    resultOnly,
    withRequest: source.originalRequest ? format(source.originalRequest) : resultOnly,
  };
}

export function composeContinuation(
  sections: ReturnType<typeof continuationSections>,
  includeRequest: boolean,
  document: boolean,
  instructions: string,
  paths: readonly string[],
) {
  const limit = document
    ? DOCUMENT_WORKFLOW_BRIEF_MAX_CHARS
    : PLANNING_WORKFLOW_REQUIREMENT_MAX_CHARS;
  const defaultInstruction = document
    ? "Prepare the selected document using the supplied reference material."
    : "Prepare a feature implementation plan using the supplied reference material.";
  const prefix = instructions.trim() || defaultInstruction;
  const prompt = appendAttachedFilesToPrompt(
    prefix + "\n\n" + (includeRequest ? sections.withRequest : sections.resultOnly),
    paths,
  ).trim();
  const excess = prompt.length - limit;
  const saving = includeRequest ? sections.withRequest.length - sections.resultOnly.length : 0;
  const issue =
    excess > 0
      ? [
          excess + (excess === 1 ? " character" : " characters") + " over the input limit.",
          saving ? "Excluding the original request saves " + saving + " characters." : "",
          sections.resultOnly.length + 3 > limit
            ? "The complete result cannot fit this workflow. Change type or remove context."
            : "Shorten instructions or remove attachments.",
        ]
          .filter(Boolean)
          .join(" ")
      : continuationReferenceIssue(appendAttachedFilesToPrompt(prefix, paths).trim(), prompt);
  return { prompt, limit, issue };
}
