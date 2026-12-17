import {
  SCREEN_READER_ANNOUNCEMENT_OPTIONS,
  TIMELINE_FOLLOW_MOTION_OPTIONS,
  type AppSettings,
} from "../../../appSettings";
import { SettingsRow } from "../SettingsCard";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { useSettings, useUpdateSettings } from "../../../hooks/useSettings";
import { pickSettings } from "../../../hooks/settingsSelection";

const SCREEN_READER_ANNOUNCEMENT_LABELS = {
  status: "Status only",
  messages: "Status and messages",
  everything: "Everything",
} as const;
const selectScrollMotion = pickSettings(["timelineFollowMotion"]);
const selectScreenReaderAnnouncements = pickSettings(["screenReaderAnnouncements"]);

const TIMELINE_FOLLOW_MOTION_LABELS = {
  smooth: "Smooth",
  instant: "Instant",
} as const;

/** Scroll motion for new messages; shown in Appearance's Accessibility section. */
export function ScrollMotionRow() {
  const settings = useSettings(selectScrollMotion);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      settingId="conversation.follow-motion"
      title="Scroll to new messages"
      description="Glide smoothly to new content, or jump instantly. Reduce Motion always jumps."
      control={
        <Select
          value={settings.timelineFollowMotion}
          onValueChange={(value) => {
            if (value === "smooth" || value === "instant")
              updateSettings({ timelineFollowMotion: value });
          }}
        >
          <SelectTrigger className="w-36" aria-label="Scroll to new messages">
            <SelectValue>
              {TIMELINE_FOLLOW_MOTION_LABELS[settings.timelineFollowMotion]}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end">
            {TIMELINE_FOLLOW_MOTION_OPTIONS.map((option) => (
              <SelectItem key={option} value={option}>
                {TIMELINE_FOLLOW_MOTION_LABELS[option]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

/** How much the screen reader announces; shown in Appearance's Accessibility section. */
export function ScreenReaderAnnouncementsRow() {
  const settings = useSettings(selectScreenReaderAnnouncements);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      settingId="conversation.screen-reader-announcements"
      title="Screen reader announcements"
      description="Status only reads turn transitions. Status and messages also reads finished messages during a turn. Everything adds the agent's current step. This setting applies to this device."
      control={
        <Select
          value={settings.screenReaderAnnouncements}
          onValueChange={(value) => {
            if (SCREEN_READER_ANNOUNCEMENT_OPTIONS.some((option) => option === value))
              updateSettings({
                screenReaderAnnouncements: value as AppSettings["screenReaderAnnouncements"],
              });
          }}
        >
          <SelectTrigger className="w-48" aria-label="Screen reader announcements">
            <SelectValue>
              {SCREEN_READER_ANNOUNCEMENT_LABELS[settings.screenReaderAnnouncements]}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {SCREEN_READER_ANNOUNCEMENT_OPTIONS.map((value) => (
              <SelectItem key={value} value={value}>
                {SCREEN_READER_ANNOUNCEMENT_LABELS[value]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
