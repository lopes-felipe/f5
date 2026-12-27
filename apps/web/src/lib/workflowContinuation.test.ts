import { expect, it } from "vitest";
import { formatMcpResourceContext } from "@t3tools/shared/mcpComposer";
import { buildTerminalContextBlock } from "./terminalContext";
import { MessageId, ProjectId, ThreadId, TurnId } from "@t3tools/contracts";
import { serializeAssistantResponseContext } from "@t3tools/shared/assistantResponseContext";
import {
  captureContinuation,
  continuationTitle,
  continuationSections,
  composeContinuation,
} from "./workflowContinuation";
import { appendAttachedFilesToPrompt, extractTrailingAttachedFiles } from "./attachedFiles";

const threadId = ThreadId.make("thread"),
  messageId = MessageId.make("answer");
const source = {
  kind: "conversation",
  selection: "message",
  threadId,
  messageId,
  projectId: ProjectId.make("p"),
  turnId: TurnId.make("turn"),
  completedAt: "now",
  workspaceRoot: "/work",
  profileId: null,
  environmentId: "local",
  title: "a\n" + "😀".repeat(80),
  originalRequest: "question",
  result: "answer",
} as const;
it("removes auxiliary material from an initiating request", () => {
  const terminal = buildTerminalContextBlock([
    {
      terminalLabel: "Shell",
      terminalId: "term",
      lineStart: 1,
      lineEnd: 1,
      text: "private terminal",
    },
  ]);
  const resources = formatMcpResourceContext([
    { serverName: "server", uri: "file:///a", text: "private resource", truncated: false },
  ]);
  const copy = captureContinuation({
    ...source,
    originalRequest: appendAttachedFilesToPrompt(
      ["Explain @shell:1", resources, terminal].join("\n\n"),
      ["/private"],
    ),
  });
  expect(copy.originalRequest?.trim()).toBe("Explain");
  expect(copy.omitted).toEqual(["attachments", "terminal captures", "resources"]);
});
it("only includes requested material, preserving destination attachments", () => {
  const quote = serializeAssistantResponseContext({
    version: 1,
    kind: "response",
    threadId,
    messageId,
    text: "secret",
  });
  const captured = captureContinuation({
    ...source,
    originalRequest: appendAttachedFilesToPrompt(quote + "\nquestion", ["/secret"]),
  });
  expect(captured.omitted).toEqual(["attachments", "quotes"]);
  expect(continuationTitle(captured, "Feature")).not.toMatch(/[\uD800-\uDBFF]$/);
  for (const include of [true, false]) {
    const { prompt, issue } = composeContinuation(
      continuationSections(captured),
      include,
      false,
      "fix",
      ["/new"],
    );
    expect(issue).toBeNull();
    expect(prompt.includes("question")).toBe(include);
    expect(prompt).not.toContain("secret");
    expect(extractTrailingAttachedFiles(prompt).filePaths).toEqual(["/new"]);
  }
  expect(() => captureContinuation({ ...source, result: quote })).toThrow();
});
it.each([true, false])(
  "counts exact composed bytes in UTF-16 units for document=%s",
  (document) => {
    const sections = continuationSections(captureContinuation(source));
    const compose = (size: number) =>
      composeContinuation(sections, true, document, "x".repeat(size), []);
    const { prompt, limit } = compose(1);
    const available = limit - prompt.length + 1;
    expect(compose(available).issue).toBeNull();
    expect(compose(available + 1).issue).toContain("1 character over");
  },
);
