import "../../index.css";
import { expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThreadId } from "@t3tools/contracts";
import { ThreadOrchestrator, openCoordinator } from "./ThreadOrchestrator";

const api = vi.hoisted(() => ({
  get: vi.fn(),
  start: vi.fn(),
  control: vi.fn(),
  respond: vi.fn(),
  onChanged: vi.fn(() => () => {}),
}));
vi.mock("../../nativeApi", () => ({ ensureNativeApi: () => ({ threadOrchestrator: api }) }));
vi.mock("../../protocolState", () => ({ useServerCapability: () => true }));
vi.mock("../../hooks/useSettings", () => ({ useSettings: () => true }));
vi.mock("../../wsConnectionState", () => ({
  useWsConnectionState: () => ({ synchronized: true }),
}));
vi.mock("../../lib/splitThreads", () => ({
  canOpenThreadBeside: () => true,
  openThreadBeside: vi.fn(),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));

it("shows the eligibility issue before submitting a start request", async () => {
  const threadId = ThreadId.makeUnsafe("unavailable");
  api.get.mockResolvedValue(null);
  const screen = await render(
    <QueryClientProvider client={new QueryClient()}>
      <ThreadOrchestrator
        threadId={threadId}
        model="Unavailable"
        checkout="/demo"
        ineligible="Finish the current turn first."
      />
    </QueryClientProvider>,
  );
  try {
    openCoordinator(threadId);
    await expect.element(page.getByText("Finish the current turn first.")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Start orchestrator" })).toBeDisabled();
  } finally {
    await screen.unmount();
  }
});

it.each(["execution", "recovery", "paused", "child"])(
  "presents %s controls outside a new run",
  async (kind) => {
    const threadId = ThreadId.makeUnsafe("parent");
    const run = {
      threadId,
      runId: "run",
      parentTitle: "Roadmap",
      revision: 3,
      generation: 1,
      goal: "Improve navigation",
      activeMs: 2000,
      turns: 30,
      limits: { tasks: 30, turns: 30, hours: 8 },
      status: kind === "paused" ? "paused" : "awaiting_user",
      checkpoint: { kind, id: "approval", taskId: "impl", question: "Verify the checkout." },
      decisions: [],
      tasks: [
        { id: "plan", threadId: "merge", request: { kind: "planning" } },
        {
          id: "impl",
          generation: 1,
          status: "reserved",
          request: { kind: "implementation", target: "plan" },
        },
      ],
    };
    api.get.mockResolvedValue(run);
    const screen = await render(
      <QueryClientProvider client={new QueryClient()}>
        <ThreadOrchestrator
          threadId={kind === "child" ? ThreadId.makeUnsafe("child") : threadId}
          model="Codex"
          checkout="/demo"
        />
      </QueryClientProvider>,
    );
    try {
      if (kind === "child") {
        await expect.element(page.getByText("Coordinated by Roadmap")).toBeVisible();
        await expect.element(page.getByRole("button", { name: "Approve" })).not.toBeInTheDocument();
      } else if (kind === "paused") {
        await page.getByText("Orchestrator · Paused").click();
        await expect
          .element(page.getByRole("button", { name: "Resume", exact: true }))
          .toBeVisible();
        await expect.element(page.getByText("Extend and resume")).not.toBeInTheDocument();
      } else {
        await expect.element(page.getByText("Verify the checkout.")).toBeVisible();
        await expect.element(page.getByText("Open merged plan")).toBeVisible();
        await expect
          .element(
            page.getByRole("button", { name: kind === "execution" ? "Approve" : "Confirm retry" }),
          )
          .toBeVisible();
      }
    } finally {
      await screen.unmount();
    }
  },
);
it.each([900, 375])("starts and resolves a persistent decision at %i px", async (width) => {
  await page.viewport(width, 680);
  const threadId = ThreadId.makeUnsafe("parent");
  const goal = "Coordinate the next frontend improvement.";
  const run = {
    threadId,
    runId: "run",
    revision: 4,
    goal,
    status: "awaiting_user",
    generation: 2,
    turns: 2,
    limits: { tasks: 12, turns: 12, hours: 2 },
    activeMs: 96000,
    checkpoint: {
      kind: "product",
      id: "question",
      question: "Which navigation should the team prototype?",
      choices: ["Compact tabs", "Sidebar"],
    },
    decisions: [
      {
        generation: 1,
        action: { kind: "delegate", rationale: "Compare the roadmap with the current interface." },
      },
      {
        generation: 2,
        action: { kind: "ask_user", rationale: "The roadmap leaves navigation open." },
      },
    ],
    tasks: ["Check the roadmap", "Audit navigation"].map((title, i) => ({
      id: String(i),
      generation: 1,
      threadId: "child" + i,
      status: "succeeded",
      request: { title, model: { model: i ? "Claude" : "Codex" } },
      preview: i
        ? "The sidebar obscures content on small screens."
        : "The next release prioritizes mobile navigation.",
    })),
  };
  api.get.mockResolvedValue(null);
  api.start.mockResolvedValue(run);
  api.respond.mockResolvedValue({ ...run, revision: 5, status: "deciding", checkpoint: undefined });
  const screen = await render(
    <QueryClientProvider client={new QueryClient()}>
      <ThreadOrchestrator threadId={threadId} model="Codex" checkout="/demo/frontend" />
    </QueryClientProvider>,
  );
  try {
    openCoordinator(threadId);
    await page.getByRole("textbox", { name: "Objective" }).fill(goal);
    await expect.poll(() => getComputedStyle(page.getByRole("dialog").element()).opacity).toBe("1");
    await page.screenshot({
      path: "../../../.playwright/screenshots/start-coordinator-" + width + ".png",
    });
    await page.getByRole("button", { name: "Start orchestrator" }).click();
    await expect.element(page.getByText(run.checkpoint.question)).toBeVisible();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    await page.screenshot({
      path: "../../../.playwright/screenshots/coordinator-" + width + ".png",
    });
    await page.getByRole("button", { name: "Compact tabs" }).click();
    expect(api.respond).toHaveBeenCalledWith({
      runId: "run",
      revision: 4,
      checkpointId: "question",
      action: "answer",
      answer: "Compact tabs",
    });
    await expect.element(page.getByText("Orchestrator · Deciding")).toBeVisible();
  } finally {
    await screen.unmount();
  }
});
