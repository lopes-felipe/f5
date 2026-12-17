import { HelperModelSettings } from "../HelperModelSettings";
import { ResourceLimitsSettings } from "./PerformanceSettings";
import { ProvidersSettings } from "./ProvidersSettings";
import { ThreadsSettings } from "./ThreadsSettings";

/**
 * The Agents page: provider instances and updates, the helper model, new-thread defaults, keep awake,
 * runtime, titles and summaries, Claude sub-agents, text generators and resource limits.
 */
export function AgentsSettings() {
  return (
    <>
      <ProvidersSettings />
      <HelperModelSettings />
      <ThreadsSettings />
      <ResourceLimitsSettings />
    </>
  );
}
