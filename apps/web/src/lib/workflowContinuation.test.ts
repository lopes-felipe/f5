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
  expect(copy.requestOmitted).toEqual(["attachments", "terminal captures", "resources"]);
  const literal = "Explain\n<attached_files>\nexample\n</attached_files>";
  const mixed = captureContinuation({
    ...source,
    originalRequest: appendAttachedFilesToPrompt([literal, resources, terminal].join("\n\n"), [
      "/private/attachment",
    ]),
  });
  const sections = continuationSections(mixed);
  expect(sections.withRequest).toContain("example");
  expect(sections.withRequest).not.toContain("private");
  expect(sections.withRequest).toContain("attachments, terminal captures, resources");
  expect(sections.resultOnly).not.toContain("Excluded source material");
  for (const result of [resources, terminal, appendAttachedFilesToPrompt("", ["/example"])]) {
    const response = captureContinuation({ ...source, result });
    expect(response.result).toBe(result.replaceAll("<", "&lt;").replaceAll(">", "&gt;"));
    expect(response.omitted).toEqual([]);
  }
  const example = captureContinuation({
    ...source,
    originalRequest: "Explain the <mcp_resources> tag\n\n" + resources,
  });
  expect(example.originalRequest).toBe("Explain the &lt;mcp_resources&gt; tag");
  expect(example.requestOmitted).toEqual(["resources"]);
});
it.each(["attached_files", "terminal_context"])(
  "preserves malformed %s examples as inert text",
  (tag) => {
    const result = "Example\n<" + tag + ">\nexample payload\n</" + tag + ">";
    const copy = captureContinuation({ ...source, result, originalRequest: result });
    expect(copy.originalRequest).toBe(copy.result);
    expect(copy.requestOmitted).toEqual([]);
    expect(copy.result).toContain("example payload");
    expect(copy.result).not.toContain("<" + tag + ">");
    expect(copy.omitted).toEqual([]);
    expect(copy.neutralized).toBe(true);
  },
);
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
  expect(captured.requestOmitted).toEqual(["attachments", "quotes"]);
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
