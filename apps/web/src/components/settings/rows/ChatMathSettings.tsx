import { Switch } from "../../ui/switch";
import { SettingsCard, SettingsRow } from "../SettingsCard";
import { useSettings, useUpdateSettings } from "../../../hooks/useSettings";
import { pickSettings } from "../../../hooks/settingsSelection";

const selectMathSettings = pickSettings(["mathRenderingEnabled"]);

/** Equation rendering; shown on the Chat page. */
export function ChatMathSettings() {
  const settings = useSettings(selectMathSettings);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsCard title="Chat math" description="Optional equation rendering.">
      <SettingsRow
        settingId="appearance.math"
        title="Render LaTeX math in chat"
        description="Render inline and display equations. Use the TeX button beside a formula to copy its source."
        control={
          <Switch
            aria-label="Render LaTeX math in chat"
            checked={settings.mathRenderingEnabled}
            onCheckedChange={(checked) => {
              void updateSettings({ mathRenderingEnabled: checked });
            }}
          />
        }
      />
    </SettingsCard>
  );
}
