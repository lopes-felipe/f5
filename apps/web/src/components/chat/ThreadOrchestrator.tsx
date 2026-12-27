import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { ChevronDownIcon, ChevronRightIcon, NetworkIcon } from "lucide-react";
import type {
  CoordinatorControl,
  CoordinatorRespond,
  CoordinatorRun,
  ThreadId,
} from "@t3tools/contracts";
import { useSettings } from "../../hooks/useSettings";
import { useServerCapability } from "../../protocolState";
import { ensureNativeApi } from "../../nativeApi";
import { useWsConnectionState } from "../../wsConnectionState";
import { canOpenThreadBeside, openThreadBeside } from "../../lib/splitThreads";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogPopup,
  DialogTitle,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogFooter,
} from "../ui/dialog";

export function useCoordinatorEnabled() {
  const supported = useServerCapability("thread-orchestrator");
  const enabled = useSettings((s) => s.experimentalThreadOrchestrator);
  return supported && enabled;
}
export function openCoordinator(id: ThreadId) {
  window.dispatchEvent(new CustomEvent("f5:start-orchestrator", { detail: id }));
}

function label(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1).replaceAll("_", " ");
}
export function ThreadOrchestrator(props: {
  threadId: ThreadId;
  model: string;
  checkout: string;
  ineligible?: string | undefined;
}) {
  const supported = useServerCapability("thread-orchestrator");
  return supported ? <ConnectedPanel key={props.threadId} {...props} /> : null;
}
function ConnectedPanel({
  threadId,
  model,
  checkout,
  ineligible,
}: {
  ineligible?: string | undefined;
  threadId: ThreadId;
  model: string;
  checkout: string;
}) {
  const api = ensureNativeApi().threadOrchestrator;
  const enabled = useCoordinatorEnabled();
  const client = useQueryClient();
  const connected = useWsConnectionState().synchronized;
  const key = ["coordinator", threadId] as const;
  const query = useQuery({
    queryKey: key,
    queryFn: async () => {
      const fresh = await api.get({ threadId });
      const previous = client.getQueryData<CoordinatorRun | null>(key);
      return previous && previous.runId === fresh?.runId && previous.revision > fresh.revision
        ? previous
        : fresh;
    },
    enabled: connected,
  });
  const r = query.data;
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState("");
  const [error, setError] = useState("");
  const [operationId, setOperationId] = useState("");
  const navigate = useNavigate();
  useEffect(() => {
    const start = (event: Event) => {
      if ((event as CustomEvent).detail !== threadId) return;
      setError("");
      setOperationId(crypto.randomUUID());
      setOpen(true);
    };
    window.addEventListener("f5:start-orchestrator", start);
    const off = api.onChanged((e) => {
      const r = client.getQueryData<CoordinatorRun | null>(["coordinator", threadId]);
      if (
        (e.threadId === threadId || e.runId === r?.runId) &&
        !(e.runId === r?.runId && e.revision <= r.revision)
      )
        void client.invalidateQueries({ queryKey: ["coordinator", threadId] });
    });
    return () => {
      off();
      window.removeEventListener("f5:start-orchestrator", start);
    };
  }, [api, client, threadId]);
  const execute = async (fn: () => Promise<CoordinatorRun>) => {
    setBusy(true);
    setError("");
    try {
      const result = await fn();
      client.setQueryData<CoordinatorRun>(key, (prev) =>
        prev?.runId === result.runId && prev.revision > result.revision ? prev : result,
      );
      setOpen(false);
      setAnswer("");
      if (open) setExpanded(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not update orchestration.");
      void query.refetch();
    } finally {
      setBusy(false);
    }
  };
  const link = (id: ThreadId, title: string) => (
    <button
      type="button"
      className="cursor-pointer text-left font-medium hover:underline"
      onClick={() => void navigate({ to: "/$threadId", params: { threadId: id } })}
    >
      {title}
    </button>
  );
  if (r && r.threadId !== threadId)
    return (
      <div className="border-b px-4 py-1.5 text-xs text-muted-foreground">
        {link(r.threadId, "Coordinated by " + r.parentTitle)}
      </div>
    );
  const live = r && !["stopped", "failed", "completed"].includes(r.status);
  const c = r?.status === "awaiting_user" ? r.checkpoint : null;
  const pending = r?.tasks.find((t) => t.id === c?.taskId)?.request;
  const plan =
    pending && "target" in pending ? r?.tasks.find((t) => t.id === pending.target) : undefined;
  const control = (
    action: (typeof CoordinatorControl.Type)["action"],
    label: string,
    taskId?: string,
  ) =>
    r && (
      <Button
        variant={action === "stop_all" ? "destructive-outline" : "outline"}
        size="xs"
        disabled={busy}
        onClick={() =>
          void execute(() => api.control({ runId: r.runId, revision: r.revision, action, taskId }))
        }
      >
        {label}
      </Button>
    );
  const respond = (
    action: (typeof CoordinatorRespond.Type)["action"],
    label: string,
    value = answer,
  ) =>
    r &&
    c && (
      <Button
        size="sm"
        variant={action === "approve" || action === "answer" ? "default" : "outline"}
        disabled={busy || !enabled || (action === "answer" && !value.trim())}
        onClick={() =>
          void execute(() =>
            api.respond({
              runId: r.runId,
              revision: r.revision,
              checkpointId: c.id,
              action,
              answer: value.trim() || undefined,
            }),
          )
        }
      >
        {label}
      </Button>
    );
  const remaining =
    r?.tasks.filter(
      (t) =>
        t.generation === r.generation && !["failed", "cancelled", "succeeded"].includes(t.status),
    ) ?? [];
  const status =
    r?.status === "awaiting_user" ||
    (r?.status === "waiting" && remaining.some((t) => t.status === "blocked"))
      ? "Needs you"
      : r?.status === "waiting"
        ? `Waiting for ${remaining.length} ${remaining.length === 1 ? "task" : "tasks"}`
        : r
          ? label(r.status)
          : "";
  return (
    <>
      <Dialog open={open && enabled} onOpenChange={setOpen}>
        <DialogPopup className="max-w-lg">
          <form
            className="flex min-h-0 flex-col"
            onSubmit={(e) => {
              e.preventDefault();
              if (ineligible || !connected) return;
              const data = new FormData(e.currentTarget);
              const cost = Number(data.get("cost"));
              void execute(() =>
                api.start({
                  threadId,
                  operationId,
                  goal: String(data.get("goal")).trim(),
                  limits: {
                    tasks: Number(data.get("tasks")),
                    turns: Number(data.get("turns")),
                    hours: Number(data.get("hours")),
                    ...(cost ? { maxCostUsd: cost } : {}),
                  },
                }),
              );
            }}
          >
            <DialogHeader>
              <DialogTitle>Start orchestrator</DialogTitle>
              <DialogDescription>
                Experimental · {model} coordinates read-only research and workflows. Approve each
                implementation, correction or browser session separately.
              </DialogDescription>
            </DialogHeader>
            <DialogPanel className="space-y-4 text-sm">
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {checkout} · Implementation uses a dedicated Git worktree.
              </p>
              <label className="block font-medium">
                Objective
                <textarea
                  required
                  name="goal"
                  maxLength={8000}
                  rows={4}
                  placeholder="What should this thread coordinate?"
                  className="mt-1 block w-full rounded-md border bg-background p-2 font-normal"
                />
              </label>
              <div className="grid grid-cols-2 gap-3">
                {(
                  [
                    ["tasks", "Delegated tasks", 12, 30],
                    ["turns", "Decision turns", 12, 30],
                    ["hours", "Active hours", 2, 8],
                    ["cost", "USD per workflow", undefined, undefined],
                  ] as const
                ).map(([name, label, value, max]) => (
                  <label key={name} className="text-xs">
                    {label}
                    <input
                      name={name}
                      type="number"
                      defaultValue={value}
                      max={max}
                      min={name === "cost" ? 0.01 : 1}
                      step={name === "cost" ? 0.01 : 1}
                      required={name !== "cost"}
                      placeholder="Optional"
                      className="mt-1 block w-full rounded-md border bg-background p-2 text-sm"
                    />
                  </label>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">
                Up to two research tasks at once. Workflow stages can run in parallel. Incomplete
                provider reporting means a total spending limit cannot be guaranteed.
              </p>
              {ineligible && <p role="alert">{ineligible}</p>}
              {error && <p role="alert">{error}</p>}
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button disabled={busy || !!ineligible || !connected} type="submit">
                Start orchestrator
              </Button>
            </DialogFooter>
          </form>
        </DialogPopup>
      </Dialog>
      {r && (
        <section
          aria-label="Thread orchestrator"
          className="max-h-[45vh] shrink-0 overflow-y-auto border-b bg-muted/25 px-4 py-2 text-xs [overflow-wrap:anywhere]"
        >
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left font-medium"
            >
              {expanded ? (
                <ChevronDownIcon className="size-3.5" />
              ) : (
                <ChevronRightIcon className="size-3.5" />
              )}
              <NetworkIcon className="size-3.5" />
              Orchestrator · {status}
            </button>
            {live && (
              <>
                {r.status === "paused"
                  ? enabled && control("resume", "Resume")
                  : control("pause", "Pause")}
                {control("stop", "Stop")}
              </>
            )}
          </div>
          {r.reason && <p className="mt-1 text-muted-foreground">{r.reason}</p>}
          {error && !open && (
            <p role="alert" className="mt-2 text-destructive">
              {error}
            </p>
          )}
          {c && (
            <div className="mt-2 space-y-2 rounded-lg border bg-background p-3">
              <p className="whitespace-pre-wrap text-sm">{c.question}</p>
              {plan?.threadId &&
                link(
                  plan.threadId,
                  pending?.kind === "implementation" ? "Open merged plan" : "Open implementation",
                )}
              {c.kind !== "recovery" && (
                <textarea
                  aria-label="Response"
                  value={answer}
                  onChange={(e) => setAnswer(e.target.value)}
                  className="block w-full rounded-md border p-2"
                  placeholder={c.kind === "product" ? "Your decision" : "Optional feedback"}
                />
              )}
              <div className="flex flex-wrap gap-2">
                {c.kind === "product" ? (
                  <>
                    {c.choices?.map((choice) => (
                      <span key={choice}>{respond("answer", choice, choice)}</span>
                    ))}
                    {respond("answer", "Send answer")}
                    {respond("dismiss", "Dismiss")}
                  </>
                ) : c.kind === "execution" ? (
                  <>
                    {respond("approve", "Approve")}
                    {respond("request_changes", "Request changes")}
                    {respond("reject", "Reject")}
                  </>
                ) : (
                  respond("confirm", "Confirm retry")
                )}
              </div>
            </div>
          )}
          {expanded && (
            <div className="mt-2 space-y-2">
              <p className="whitespace-pre-wrap text-sm">{r.goal}</p>
              <p className="text-muted-foreground">
                {r.tasks.length}/{r.limits.tasks} tasks · {r.turns}/{r.limits.turns} decisions ·{" "}
                {Math.floor(r.activeMs / 60000)}/{r.limits.hours * 60} min active ·{" "}
                {r.limits.maxCostUsd
                  ? `$${r.limits.maxCostUsd} cap per workflow`
                  : "No workflow cost cap"}
              </p>
              {r.decisions.map((d) => (
                <div className="border-t pt-2" key={d.generation}>
                  <p>
                    <strong>
                      {d.generation} · {d.action.kind.replace("_", " ")}
                    </strong>{" "}
                    {d.action.kind === "finish" ? d.action.summary : d.action.rationale}
                  </p>
                  {d.action.kind === "finish" && (
                    <p>
                      Evidence · {d.action.evidence}
                      <br />
                      Remaining risks · {d.action.risks}
                    </p>
                  )}
                  {d.response && <p className="text-muted-foreground">{d.response}</p>}
                  {r.tasks
                    .filter((t) => t.generation === d.generation)
                    .map((t) => (
                      <div className="mt-1 rounded-md border bg-background px-2 py-1.5" key={t.id}>
                        <div className="flex flex-wrap items-center gap-2">
                          {t.threadId ? link(t.threadId, t.request.title) : t.request.title}
                          <span className="text-muted-foreground">
                            {"model" in t.request
                              ? t.request.model.model
                              : t.request.kind === "planning"
                                ? [...t.request.authors, t.request.merge]
                                    .map((x) => x.model)
                                    .join(" / ")
                                : t.request.kind === "investigation"
                                  ? [...t.request.investigators, t.request.synthesis]
                                      .map((x) => x.model)
                                      .join(" / ")
                                  : t.request.kind === "code_review"
                                    ? [...t.request.reviewers, t.request.consolidation]
                                        .map((x) => x.model)
                                        .join(" / ")
                                    : label(t.request.kind)}{" "}
                            · {t.status === "blocked" ? "Needs you" : label(t.status)}
                            {" · Cost "}
                            {t.costUsd === undefined ? "Unknown" : `$${t.costUsd.toFixed(2)}`}
                          </span>
                          {t.threadId && canOpenThreadBeside(threadId, t.threadId) && (
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() => openThreadBeside(threadId, t.threadId!)}
                            >
                              Open beside
                            </Button>
                          )}
                          {live &&
                            !["succeeded", "failed", "cancelled"].includes(t.status) &&
                            control("cancel", "Cancel task", t.id)}
                        </div>
                        {t.evidence?.worktree && (
                          <p>
                            {t.evidence.branch} · {t.evidence.worktree}
                          </p>
                        )}
                        {t.preview && (
                          <p className="mt-1 whitespace-pre-wrap text-muted-foreground">
                            {t.preview}
                          </p>
                        )}
                      </div>
                    ))}
                </div>
              ))}
              {live && (
                <div className="flex flex-wrap gap-2">
                  {r.status === "paused" &&
                    enabled &&
                    (r.limits.turns < 30 || r.limits.tasks < 30 || r.limits.hours < 8) &&
                    control("extend", "Extend and resume")}
                  {control("stop_all", "Stop orchestration and active work")}
                </div>
              )}
            </div>
          )}
        </section>
      )}
    </>
  );
}
