import { type ModelSelection } from "@t3tools/contracts";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { selectServerProviders, serverConfigQueryOptions } from "../../lib/serverReactQuery";
import { GenerationModelPicker } from "./GenerationModelPicker";
import { SettingsCard } from "./SettingsCard";

/**
 * The one model background tasks share: thread titles, commit messages, PR text and review
 * guides. Tasks with their own model (thread summaries, a separate review guide model) are
 * under Show advanced.
 */
export function HelperModelSettings() {
  const selection = useSettings((settings) => settings.textGenerationModelSelection);
  const { updateSettings } = useUpdateSettings();
  const providers = useQuery({ ...serverConfigQueryOptions(), select: selectServerProviders }).data;
  const [failed, setFailed] = useState(false);
  const save = async (next: ModelSelection) => {
    setFailed(false);
    try {
      await updateSettings({ textGenerationModelSelection: next }, { reportErrors: false });
    } catch {
      setFailed(true);
    }
  };
  return (
    <SettingsCard
      settingId="agents.helper-model"
      title="Helper model"
      description="Writes thread titles, commit messages, PR text and review guides. Thread summaries and a separate review guide model are under Show advanced."
    >
      <GenerationModelPicker
        value={selection}
        providers={providers ?? []}
        onChange={(value) => void save(value)}
      />
      {failed ? (
        <p role="alert" className="mt-2 text-xs text-destructive">
          Could not save the helper model. Try again.
        </p>
      ) : null}
    </SettingsCard>
  );
}
