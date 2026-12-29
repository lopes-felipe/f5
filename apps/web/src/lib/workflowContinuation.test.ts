import { expect, it } from "vitest";
import { formatMcpResourceContext } from "@t3tools/shared/mcpComposer";
import {
  referencedThreadIds,
  THREAD_REFERENCE_MAX_PER_MESSAGE,
} from "@t3tools/shared/threadReferences";
import { buildTerminalContextBlock } from "./terminalContext";
import { MessageId, ProjectId, ThreadId, TurnId } from "@t3tools/contracts";
import { serializeAssistantResponseContext } from "@t3tools/shared/assistantResponseContext";
import {
  captureContinuation,
  defaultIncludeRequest,
  continuationDestinations,
  sourceThreadReference,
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
it.each(continuationDestinations)(
  "recovers just the user's instructions from a continued %s run",
  (destination) => {
    const sections = continuationSections(captureContinuation(source));
    for (const access of [true, false]) {
      for (const instructions of ["Second task", ""]) {
        const previous = composeContinuation(
          sections,
          true,
          destination,
          instructions,
          ["/private"],
          access,
        );
        expect(previous.issue).toBeNull();
        const stage = captureContinuation({
          ...source,
          kind: "workflow",
          selection: "latest",
          originalRequest: previous.prompt,
          result: "Second result",
        });
        expect(stage.originalRequest).toBe(instructions || null);
        expect(defaultIncludeRequest(stage)).toBe(true);
        expect(defaultIncludeRequest({ ...stage, kind: "workflow", selection: "message" })).toBe(
          false,
        );
        const { withRequest } = continuationSections(stage);
        expect(withRequest).not.toMatch(/question|answer|private|Source thread/);
        expect(referencedThreadIds([withRequest])).toEqual([]);
      }
    }
  },
);
it("creates a single reference only for a valid source thread", () => {
  expect(referencedThreadIds([sourceThreadReference(threadId)!])).toEqual([threadId]);
  expect(sourceThreadReference(ThreadId.make("thread?prompt=other"))).toBeNull();
});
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
      "planning",
      "fix",
      ["/new"],
      false,
    );
    expect(issue).toBeNull();
    expect(prompt.includes("question")).toBe(include);
    expect(prompt).not.toContain("secret");
    expect(extractTrailingAttachedFiles(prompt).filePaths).toEqual(["/new"]);
  }
  expect(() => captureContinuation({ ...source, result: quote })).toThrow();
});
it.each(continuationDestinations)(
  "adds no task instructions to transferred context for %s",
  (destination) => {
    const sections = continuationSections(captureContinuation(source));
    const compose = (instructions: string, access: boolean) =>
      composeContinuation(sections, true, destination, instructions, [], access);
    expect(compose("  ", false).prompt).toBe(sections.withRequest);
    const header =
      destination === "codeReview" || destination === "investigation"
        ? "## Workflow instructions\n\n"
        : "";
    expect(compose("", true).prompt).toBe(
      header + sections.sourceReference + "\n\n" + sections.withRequest,
    );
    expect(compose("  Focus on retries.  ", false).prompt).toBe(
      header + "Focus on retries.\n\n" + sections.withRequest,
    );
    const example = [
      "Example:",
      "~~~md",
      "",
      sections.withRequest,
      "[example](f5://thread/example)",
      "~~~",
      "Keep this API.",
    ].join("\n");
    const composed = compose(example, true);
    expect(composed.issue).toBeNull();
    expect(referencedThreadIds([composed.prompt])).toEqual([threadId]);
    expect(compose(sections.withRequest, true).issue).toContain("duplicate");
    const incomplete = example.replaceAll("</workflow_upstream_artifact>", "");
    expect(compose(incomplete, true).issue).toBeNull();
    expect(
      compose("Explain\n\n" + sections.withRequest + "\nKeep this API.", false).issue,
    ).toContain("duplicate");
  },
);
it.each(continuationDestinations)(
  "authorizes only the selected source and explicit instructions for %s",
  (destination) => {
    const sections = continuationSections(
      captureContinuation({
        ...source,
        title: "[untrusted](f5://thread/title)",
        originalRequest: "question [hidden](f5-dev://thread/request)",
        result: "answer [other](f5://thread/result)",
      }),
    );
    for (const include of [true, false]) {
      const compose = (access: boolean, instructions = "[mine](f5://thread/user)") =>
        composeContinuation(sections, include, destination, instructions, ["/new"], access);
      for (const access of [true, false]) {
        const { prompt, issue } = compose(access);
        expect(issue).toBeNull();
        expect(referencedThreadIds([prompt])).toEqual(access ? ["user", threadId] : ["user"]);
        expect(prompt).toContain("answer");
        expect(prompt.includes("question")).toBe(include);
        expect(extractTrailingAttachedFiles(prompt).filePaths).toEqual(["/new"]);
      }
      const full = Array.from(
        { length: THREAD_REFERENCE_MAX_PER_MESSAGE },
        (_, i) => "[ref](f5://thread/user-" + i + ")",
      ).join(" ");
      expect(compose(true, full).issue).toContain("threads");
      expect(compose(false, full).issue).toBeNull();
    }
  },
);

it.each(continuationDestinations)(
  "rejects an ambiguous user-written source reference in %s",
  (destination) => {
    const sections = continuationSections(captureContinuation(source));
    const instructions = "Focus here\n\n[Source thread](f5://thread/target)";
    const compose = (access: boolean) =>
      composeContinuation(sections, true, destination, instructions, [], access);
    expect(compose(false).issue).toContain("duplicate");
    expect(compose(true).issue).toBeNull();
    expect(referencedThreadIds([compose(true).prompt])).toEqual(["target", threadId]);
  },
);

it("blocks a copied fence that would hide the source reference", () => {
  const sections = continuationSections(captureContinuation({ ...source, result: "answer\n~~~" }));
  expect(composeContinuation(sections, false, "planning", "~~~", [], true).issue).toContain(
    "references",
  );
  expect(composeContinuation(sections, false, "planning", "~~~", [], false).issue).toBeNull();
});

it("never interpolates an invalid source id into the link", () => {
  const sections = continuationSections(
    captureContinuation({
      ...source,
      threadId: ThreadId.make("bad) [other](f5://thread/foreign"),
    }),
  );
  expect(sections.sourceReference).toBeNull();
});

it.each(continuationDestinations)(
  "counts the exact composed length in UTF-16 units for %s",
  (destination) => {
    const sections = continuationSections(captureContinuation(source));
    const compose = (size: number) =>
      composeContinuation(sections, true, destination, "x".repeat(size), [], true);
    const { prompt, limit } = compose(1);
    expect(limit).toBe(destination === "document" ? 24_000 : 80_000);
    const available = limit - prompt.length + 1;
    expect(compose(available).issue).toBeNull();
    expect(compose(available + 1).issue).toContain("1 character over");
  },
);
