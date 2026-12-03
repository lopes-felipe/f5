import { useSettings, useUpdateSettings } from "../../../hooks/useSettings";
import { pickSettings } from "../../../hooks/settingsSelection";
import { SettingsRow } from "../SettingsCard";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";

const selectFollowUpBehavior = pickSettings(["followUpBehavior"]);

const FOLLOW_UP_BEHAVIOR_LABELS = {
  queue: "Queue",
  steer: "Steer the active turn",
} as const;

/** What sending does while a turn runs; shown on the Chat page. */
export function FollowUpBehaviorRow() {
  const settings = useSettings(selectFollowUpBehavior);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      settingId="threads.follow-up"
      title="Follow-up behavior"
      description="What sending a message does while a turn is running."
      control={
        <Select
          value={settings.followUpBehavior}
          onValueChange={(value) => {
            if (value === "queue" || value === "steer") updateSettings({ followUpBehavior: value });
          }}
        >
          <SelectTrigger className="w-56" aria-label="Follow-up behavior">
            <SelectValue>{FOLLOW_UP_BEHAVIOR_LABELS[settings.followUpBehavior]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end">
            <SelectItem value="queue">{FOLLOW_UP_BEHAVIOR_LABELS.queue}</SelectItem>
            <SelectItem value="steer">{FOLLOW_UP_BEHAVIOR_LABELS.steer}</SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}
