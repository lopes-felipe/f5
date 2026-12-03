import { useEffect, useId, useRef, useState } from "react";

import {
  CHAT_CONTENT_WIDTH_HINTS,
  CHAT_CONTENT_WIDTH_LABELS,
  CHAT_CONTENT_WIDTH_OPTIONS,
  CHAT_FONT_SIZE_MAX,
  CHAT_FONT_SIZE_MIN,
  CURATED_MONO_FONT_FAMILIES,
  CURATED_UI_FONT_FAMILIES,
  DEFAULT_MONO_FONT_STACK,
  DEFAULT_UI_FONT_STACK,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  UI_FONT_SIZE_MAX,
  UI_FONT_SIZE_MIN,
  fontFamilyStack,
  parseFontFamilyPreference,
} from "../../../appearanceSettings";
import { buildAppSettingsPatch } from "../../../appSettings";
import { cn } from "../../../lib/utils";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { AppIconPicker } from "../AppIconPicker";
import { SettingsCard, SettingsRow, useSettingAdornments } from "../SettingsCard";
import { ThemeSettings } from "../ThemeSettings";
import { useSettings, useUpdateSettings } from "../../../hooks/useSettings";
import { DEFAULT_UNIFIED_WEB_SETTINGS, pickSettings } from "../../../hooks/settingsSelection";
import { useTheme } from "../../../hooks/useTheme";
import { ScreenReaderAnnouncementsRow, ScrollMotionRow } from "../rows/AccessibilityRows";

export { APPEARANCE_SETTINGS_DESCRIPTORS } from "./AppearanceSettings.descriptors";

/** The Accessibility card's settings, which its Restore defaults resets. */
const ACCESSIBILITY_KEYS = [
  "diffColorPalette",
  "timelineFollowMotion",
  "screenReaderAnnouncements",
] as const;

const selectAppearanceSettings = pickSettings([
  "autoDockPanels",
  "chatContentWidth",
  "chatFontFamily",
  "chatFontSize",
  ...ACCESSIBILITY_KEYS,
  "monoFontFamily",
  "terminalFontSize",
  "uiFontFamily",
  "uiFontSize",
  "wideScreenGutters",
]);

const THEME_OPTIONS = [
  {
    value: "system",
    label: "System",
    description: "Match your OS appearance setting.",
  },
  {
    value: "light",
    label: "Light",
    description: "Always use the light theme.",
  },
  {
    value: "dark",
    label: "Dark",
    description: "Always use the dark theme.",
  },
] as const;

interface FontFamilyFieldProps {
  readonly settingId: string;
  readonly label: string;
  readonly description: string;
  readonly ariaLabel: string;
  readonly value: string;
  readonly curatedFamilies: readonly string[];
  readonly fallbackStack: string;
  readonly onChange: (value: string) => void;
}

function FontFamilyField({
  settingId,
  label,
  description,
  ariaLabel,
  value,
  curatedFamilies,
  fallbackStack,
  onChange,
}: FontFamilyFieldProps) {
  const adornments = useSettingAdornments(settingId);
  const datalistId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (document.activeElement !== inputRef.current) {
      setDraft(value);
      setError(null);
    }
  }, [value]);

  const commit = () => {
    const parsed = parseFontFamilyPreference(draft);
    if (!parsed.valid) {
      setError(parsed.message);
      return;
    }
    setDraft(parsed.value);
    setError(null);
    onChange(parsed.value);
  };
  const previewValue = parseFontFamilyPreference(draft);
  const previewFamily = fontFamilyStack(
    previewValue.valid ? previewValue.value : value,
    fallbackStack,
  );

  return (
    <div
      className="group/setting-row rounded-lg border border-border bg-background px-3 py-3"
      data-settings-search-target={settingId}
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">
            {label}
            {adornments.dot}
          </p>
          <p className="text-xs text-muted-foreground">{description}</p>
          <p
            className="mt-2 truncate text-base text-foreground"
            style={{ fontFamily: previewFamily }}
          >
            The quick brown fox jumps over the lazy dog.
          </p>
        </div>
        <div className="flex w-full shrink-0 items-start gap-1 sm:w-64">
          {adornments.reset}
          <div className="min-w-0 flex-1">
            <Input
              ref={inputRef}
              nativeInput
              aria-label={ariaLabel}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${datalistId}-error` : undefined}
              list={datalistId}
              placeholder="System default"
              value={draft}
              onChange={(event) => {
                setDraft(event.target.value);
                setError(null);
              }}
              onBlur={commit}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  inputRef.current?.blur();
                } else if (event.key === "Escape") {
                  setDraft(value);
                  setError(null);
                  inputRef.current?.blur();
                }
              }}
            />
            <datalist id={datalistId}>
              {curatedFamilies.map((family) => (
                <option key={family} value={family} />
              ))}
            </datalist>
            {error ? (
              <p id={`${datalistId}-error`} className="mt-1 text-xs text-destructive-foreground">
                {error}
              </p>
            ) : (
              <p className="mt-1 text-xs text-muted-foreground">
                Choose a suggestion or enter up to four fallback families.
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

interface FontSizeFieldProps {
  readonly settingId: string;
  readonly label: string;
  readonly description: string;
  readonly ariaLabel: string;
  readonly value: number;
  readonly minimum: number;
  readonly maximum: number;
  readonly onChange: (value: number) => void;
}

function FontSizeField({
  settingId,
  label,
  description,
  ariaLabel,
  value,
  minimum,
  maximum,
  onChange,
}: FontSizeFieldProps) {
  const adornments = useSettingAdornments(settingId);
  const [draftValue, setDraftValue] = useState(value);
  useEffect(() => setDraftValue(value), [value]);
  const commitDraftValue = () => {
    if (draftValue !== value) onChange(draftValue);
  };

  return (
    <div
      className="group/setting-row flex flex-col gap-3 rounded-lg border border-border bg-background px-3 py-3 sm:flex-row sm:items-center sm:justify-between"
      data-settings-search-target={settingId}
    >
      <div>
        <p className="text-sm font-medium text-foreground">
          {label}
          {adornments.dot}
        </p>
        <p className="text-xs text-muted-foreground">{description}</p>
      </div>
      <div className="flex w-full shrink-0 items-center gap-3 sm:w-64">
        {adornments.reset}
        <input
          type="range"
          className="min-w-0 flex-1 accent-primary"
          aria-label={ariaLabel}
          min={minimum}
          max={maximum}
          step={1}
          value={draftValue}
          onChange={(event) => setDraftValue(Number(event.target.value))}
          onPointerUp={commitDraftValue}
          onKeyUp={commitDraftValue}
          onBlur={commitDraftValue}
        />
        <output className="w-10 text-right font-mono text-xs tabular-nums">{draftValue}px</output>
      </div>
    </div>
  );
}

const FONT_SETTING_KEYS = [
  "uiFontFamily",
  "uiFontSize",
  "chatFontFamily",
  "chatFontSize",
  "monoFontFamily",
  "terminalFontSize",
] as const;

export function AppearanceSettings() {
  const { theme, setTheme, resolvedTheme } = useTheme();
  const settings = useSettings(selectAppearanceSettings);
  const { updateSettings } = useUpdateSettings();
  const defaults = DEFAULT_UNIFIED_WEB_SETTINGS;
  const fontsDifferFromDefaults = FONT_SETTING_KEYS.some((key) => settings[key] !== defaults[key]);

  return (
    <>
      <section className="rounded-xl border border-border bg-card p-5">
        <div className="mb-4">
          <h2 className="text-sm font-medium text-foreground">Theme</h2>
          <p className="mt-1 text-xs text-muted-foreground">Choose how F5 looks across the app.</p>
        </div>

        <div className="space-y-4">
          <div className="space-y-2" role="radiogroup" aria-label="Theme preference">
            {THEME_OPTIONS.map((option) => {
              const selected = theme === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={`flex w-full items-start justify-between rounded-lg border px-3 py-2 text-left transition-colors ${
                    selected
                      ? "border-primary/60 bg-primary/8 text-foreground"
                      : "border-border bg-background text-muted-foreground hover:bg-accent"
                  }`}
                  onClick={() => setTheme(option.value)}
                >
                  <span className="flex flex-col">
                    <span className="text-sm font-medium">{option.label}</span>
                    <span className="text-ui">{option.description}</span>
                  </span>
                  {selected ? (
                    <span className="inline-flex h-5 items-center rounded-full bg-primary/12 px-2 text-2xs font-medium text-primary">
                      Selected
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
          <p className="text-xs text-muted-foreground">
            Active theme: <span className="font-medium text-foreground">{resolvedTheme}</span>
          </p>
          <div className="border-t border-border pt-4">
            <div className="mb-3">
              <p className="text-sm font-medium text-foreground">Color palette</p>
              <p className="text-xs text-muted-foreground">
                Choose a built-in palette or create a local theme. Appearance mode stays
                independent.
              </p>
            </div>
            <ThemeSettings variant={resolvedTheme} />
          </div>
        </div>
      </section>

      <AppIconPicker />

      <section className="rounded-xl border border-border bg-card p-5">
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-medium text-foreground">Fonts</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              Font changes apply live to app chrome, chat, code, diffs, previews, and terminals.
            </p>
          </div>
          {fontsDifferFromDefaults ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => updateSettings(buildAppSettingsPatch(FONT_SETTING_KEYS, defaults))}
            >
              Restore defaults
            </Button>
          ) : null}
        </div>

        <div className="space-y-3">
          <FontFamilyField
            label="Interface font"
            description="Used by navigation, controls, settings, and preview chrome."
            settingId="appearance.ui-font"
            ariaLabel="Interface font family"
            value={settings.uiFontFamily}
            curatedFamilies={CURATED_UI_FONT_FAMILIES}
            fallbackStack={DEFAULT_UI_FONT_STACK}
            onChange={(uiFontFamily) => updateSettings({ uiFontFamily })}
          />
          <FontSizeField
            label="Interface font size"
            description="Scales interface text and rem-based controls."
            settingId="appearance.ui-size"
            ariaLabel="Interface font size"
            value={settings.uiFontSize}
            minimum={UI_FONT_SIZE_MIN}
            maximum={UI_FONT_SIZE_MAX}
            onChange={(uiFontSize) => updateSettings({ uiFontSize })}
          />
          <FontFamilyField
            label="Chat font"
            description="Used by messages and the composer."
            settingId="appearance.chat-font"
            ariaLabel="Chat font family"
            value={settings.chatFontFamily}
            curatedFamilies={CURATED_UI_FONT_FAMILIES}
            fallbackStack="var(--font-sans)"
            onChange={(chatFontFamily) => updateSettings({ chatFontFamily })}
          />
          <FontSizeField
            label="Chat font size"
            description="Sets assistant-message and composer text size."
            settingId="appearance.chat-size"
            ariaLabel="Chat font size"
            value={settings.chatFontSize}
            minimum={CHAT_FONT_SIZE_MIN}
            maximum={CHAT_FONT_SIZE_MAX}
            onChange={(chatFontSize) => updateSettings({ chatFontSize })}
          />
          <FontFamilyField
            label="Code font"
            description="Used by code, diffs, file previews, and terminals."
            settingId="appearance.mono-font"
            ariaLabel="Code font family"
            value={settings.monoFontFamily}
            curatedFamilies={CURATED_MONO_FONT_FAMILIES}
            fallbackStack={DEFAULT_MONO_FONT_STACK}
            onChange={(monoFontFamily) => updateSettings({ monoFontFamily })}
          />
          <FontSizeField
            label="Terminal font size"
            description="Refits active terminals without restarting their sessions."
            settingId="appearance.terminal-size"
            ariaLabel="Terminal font size"
            value={settings.terminalFontSize}
            minimum={TERMINAL_FONT_SIZE_MIN}
            maximum={TERMINAL_FONT_SIZE_MAX}
            onChange={(terminalFontSize) => updateSettings({ terminalFontSize })}
          />
        </div>
      </section>

      <SettingsCard
        title="Conversation width"
        description="Maximum width of the conversation. Auto grows with the window. Text always stays at a readable line length while code, diffs, tables and tool output use the extra width."
        settingId="appearance.chat-width"
      >
        <div
          className="grid grid-cols-2 gap-2 sm:grid-cols-5"
          role="radiogroup"
          aria-label="Conversation width"
        >
          {CHAT_CONTENT_WIDTH_OPTIONS.map((option) => {
            const selected = settings.chatContentWidth === option;
            return (
              <button
                key={option}
                type="button"
                role="radio"
                aria-checked={selected}
                className={cn(
                  "flex flex-col items-start rounded-lg border px-3 py-2 text-left transition-colors duration-(--duration-fast) focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                  selected
                    ? "border-primary/60 bg-primary/10 text-foreground"
                    : "border-border bg-background text-muted-foreground hover:bg-accent",
                )}
                onClick={() => updateSettings({ chatContentWidth: option })}
              >
                <span className="text-sm font-medium">{CHAT_CONTENT_WIDTH_LABELS[option]}</span>
                <span className="text-xs tabular-nums">{CHAT_CONTENT_WIDTH_HINTS[option]}</span>
              </button>
            );
          })}
        </div>
      </SettingsCard>

      <SettingsCard
        title="Wide windows"
        description="How F5 uses the space beside the conversation on large displays."
      >
        <SettingsRow
          settingId="appearance.wide-gutters"
          title="Use the side space"
          description="When there is room, show a turn outline on the left and move the browser, computer and task status cards to the right, off the transcript."
          control={
            <Switch
              aria-label="Use the side space"
              checked={settings.wideScreenGutters}
              onCheckedChange={(checked) => {
                void updateSettings({ wideScreenGutters: checked });
              }}
            />
          }
        />
        <SettingsRow
          settingId="appearance.auto-dock"
          title="Dock a panel automatically"
          description="On windows at least 2400px wide, open Plan (or the latest changes) beside the conversation when no panel is open. Closing or changing a panel in a thread turns this off for that thread until F5 restarts."
          control={
            <Switch
              aria-label="Dock a panel automatically"
              checked={settings.autoDockPanels}
              onCheckedChange={(checked) => {
                void updateSettings({ autoDockPanels: checked });
              }}
            />
          }
        />
      </SettingsCard>

      <SettingsCard
        title="Accessibility"
        description="Color, motion and screen reader options."
        actions={
          ACCESSIBILITY_KEYS.some((key) => settings[key] !== defaults[key]) ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => updateSettings(buildAppSettingsPatch(ACCESSIBILITY_KEYS, defaults))}
            >
              Restore defaults
            </Button>
          ) : null
        }
      >
        <SettingsRow
          settingId="appearance.diff-colors"
          title="Diff colors"
          description="Blue and orange stays distinguishable for red-green color blindness."
          control={
            <Select
              value={settings.diffColorPalette}
              onValueChange={(value) => {
                if (value === "red-green" || value === "blue-orange")
                  updateSettings({ diffColorPalette: value });
              }}
            >
              <SelectTrigger className="w-40" aria-label="Diff colors">
                <SelectValue>
                  {settings.diffColorPalette === "blue-orange"
                    ? "Blue and orange"
                    : "Red and green"}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end">
                <SelectItem value="red-green">Red and green</SelectItem>
                <SelectItem value="blue-orange">Blue and orange</SelectItem>
              </SelectPopup>
            </Select>
          }
        />
        <ScrollMotionRow />
        <ScreenReaderAnnouncementsRow />
      </SettingsCard>
    </>
  );
}
