import { useQuery } from "@tanstack/react-query";
import type { TrackedPullRequest } from "@t3tools/contracts";
import { ensureNativeApi } from "../../nativeApi";
import { getPrHubAccountGeneration } from "../../lib/prHubAccount";
import { PrLinkPreview } from "./PrLinkPreview";
import { ForgeOperationPanel } from "./ForgeOperationPanel";
export function usePrStack(pr: TrackedPullRequest) {
  const generation = getPrHubAccountGeneration();
  const enabled = pr.provider === "github" && !!pr.forgeCapabilities?.stacks;
  const query = useQuery({
    queryKey: ["prHub", "stack", generation, pr.key],
    enabled,
    queryFn: () => ensureNativeApi().prHub.getStack({ key: pr.key, accountGeneration: generation }),
    staleTime: 30000,
    retry: false,
  });
  return {
    stack: enabled ? query.data : null,
    disabledReason:
      !enabled || query.data !== undefined
        ? undefined
        : query.isError
          ? "Couldn’t check stack membership"
          : query.isPending
            ? "Checking stack membership…"
            : undefined,
  };
}

export function PrStackSection({ pr }: { pr: TrackedPullRequest }) {
  const { stack, disabledReason } = usePrStack(pr);
  const stackActions =
    pr.provider === "github" &&
    pr.forgeCapabilities?.stacks &&
    pr.forgeCapabilities.stackActions &&
    pr.state === "open" &&
    !pr.repositoryArchived;
  if (!stack && !(stackActions && disabledReason)) return null;
  return (
    <section className="space-y-2" aria-label="Pull request stack">
      {stack ? (
        <>
          <h3 className="text-sm font-semibold">Stack #{stack.number}</h3>
          <div className="flex flex-wrap gap-2">
            {stack.layers.map((layer) => (
              <span key={layer.number} className="rounded border border-border px-2 py-1 text-xs">
                <PrLinkPreview url={layer.url}>
                  #{layer.number} {layer.title}
                </PrLinkPreview>
              </span>
            ))}
          </div>
        </>
      ) : null}
      {stackActions ? (
        <div className="flex gap-2">
          <ForgeOperationPanel
            pr={pr}
            label="Merge stack"
            disabledReason={disabledReason}
            payload={
              stack
                ? {
                    kind: "stack",
                    action: "merge",
                    method: pr.allowedMergeMethods?.[0] ?? "merge",
                    fingerprint: stack.fingerprint,
                  }
                : null
            }
          />
          {stack && stack.layers.at(-1)?.number === pr.number ? (
            <ForgeOperationPanel
              pr={pr}
              label="Rebase stack"
              disabledReason={disabledReason}
              payload={{
                kind: "stack",
                action: "rebase",
                method: "rebase",
                fingerprint: stack.fingerprint,
              }}
            />
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
