import type { DesktopUpdateState } from "@t3tools/contracts";

import { useNowMinute } from "../../../lib/nowTicker";
import { CliCommandSettings } from "../CliCommandSettings";
import { useDesktopUpdate } from "../../sidebar/useDesktopUpdate";
import {
  getDesktopUpdateStatusSummary,
  isAboutUpdateActionDisabled,
  resolveAboutUpdateAction,
} from "../../desktopUpdate.logic";
import {
  DesktopUpdateDownloadProgress,
  DesktopUpdateInstallProgress,
} from "../../DesktopUpdateProgress";
import { DesktopUpdateReleaseLink } from "../../DesktopUpdateReleaseLink";
import { Switch } from "../../ui/switch";
import { useNavigate } from "@tanstack/react-router";

import { APP_VERSION } from "../../../branding";
import { useCopyToClipboard } from "../../../hooks/useCopyToClipboard";
import { Button } from "../../ui/button";
import { toastManager } from "../../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { useSettings, useUpdateSettings } from "../../../hooks/useSettings";
import { pickSettings } from "../../../hooks/settingsSelection";

const selectAboutSettings = pickSettings(["onboardingLiteStatus"]);

export { ABOUT_SETTINGS_DESCRIPTORS } from "./AboutSettings.descriptors";

/** The update status line; "checked 5m ago" keeps counting with the minute clock. */
function DesktopUpdateStatusSummary(props: { readonly state: DesktopUpdateState }) {
  const now = useNowMinute();
  return <>{getDesktopUpdateStatusSummary(props.state, now)}</>;
}

export function AboutSettings() {
  const navigate = useNavigate();
  const updates = useDesktopUpdate();
  const state = updates.state;
  const canCheck = typeof window.desktopBridge?.checkForUpdates === "function";
  const canSetChannel = typeof window.desktopBridge?.setUpdateChannel === "function";
  const action = state ? resolveAboutUpdateAction(state) : "none";
  const settings = useSettings(selectAboutSettings);
  const { updateSettings } = useUpdateSettings();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: (error) =>
      toastManager.add({
        type: "error",
        title: "Could not copy version",
        description: error.message,
      }),
  });
  const showResetOnboardingButton =
    settings.onboardingLiteStatus !== "eligible" && settings.onboardingLiteStatus !== "reopened";

  return (
    <section
      className="rounded-xl border border-border bg-card p-5"
      data-settings-search-target="about.version"
    >
      <div className="mb-4">
        <h2 className="text-sm font-medium text-foreground">About</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          Application version and environment information.
        </p>
      </div>

      <div className="flex items-center justify-between border-b border-border py-2 last:border-b-0">
        <div>
          <p className="text-sm font-medium text-foreground">Version</p>
          <p className="text-xs text-muted-foreground">Current version of the application.</p>
        </div>
        <span className="relative">
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={`Copy version ${APP_VERSION}`}
                  className="rounded text-xs font-medium text-muted-foreground hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                  onClick={() => copyToClipboard(APP_VERSION)}
                >
                  <code>{APP_VERSION}</code>
                </button>
              }
            />
            {!isCopied && <TooltipPopup>Copy version</TooltipPopup>}
          </Tooltip>
          {isCopied && (
            <span
              role="status"
              className="pointer-events-none absolute bottom-full right-0 mb-1 whitespace-nowrap rounded-md border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-sm"
            >
              Copied!
            </span>
          )}
        </span>
      </div>

      {state && canCheck ? (
        <div className="border-b border-border py-3" data-settings-search-target="about.updates">
          <p className="text-sm font-medium">Updates</p>
          <p className="text-xs text-muted-foreground" role="status">
            <DesktopUpdateStatusSummary state={state} />
          </p>
          {state.status === "downloading" ? (
            <div className="mt-2 max-w-sm">
              <DesktopUpdateDownloadProgress state={state} />
            </div>
          ) : state.status === "preparing" ? (
            <div className="mt-2 max-w-sm">
              <DesktopUpdateInstallProgress state={state} />
            </div>
          ) : null}
          {state.availableVersion && state.releaseNotes ? (
            <div className="my-2">
              <p className="max-h-80 overflow-y-auto whitespace-pre-wrap text-xs">
                {state.releaseNotes}
              </p>
              <DesktopUpdateReleaseLink version={state.availableVersion} />
            </div>
          ) : null}
          <Button
            className="mt-2"
            size="xs"
            variant="outline"
            disabled={isAboutUpdateActionDisabled(state)}
            onClick={updates.handleAboutAction}
          >
            {state.status === "preparing"
              ? "Preparing update…"
              : state.status === "checking"
                ? "Checking…"
                : state.status === "downloading"
                  ? "Downloading…"
                  : action === "download"
                    ? "Download update"
                    : action === "install"
                      ? "Restart to update"
                      : "Check for updates"}
          </Button>
        </div>
      ) : null}
      {state && canSetChannel ? (
        <div
          className="flex items-center justify-between gap-4 py-3"
          data-settings-search-target="about.betaUpdates"
        >
          <div>
            <p className="text-sm font-medium">Beta updates</p>
            <p className="text-xs text-muted-foreground">
              Receive pre-release builds. Turning this off keeps your current version until a newer
              stable release ships.
            </p>
          </div>
          <Switch
            aria-label="Beta updates"
            checked={state.channel === "beta"}
            disabled={
              updates.channelPending ||
              state.status === "checking" ||
              state.status === "preparing" ||
              state.status === "downloading"
            }
            onCheckedChange={(checked) => {
              void updates.setChannel(checked ? "beta" : "stable");
            }}
          />
        </div>
      ) : null}

      <CliCommandSettings />

      {showResetOnboardingButton ? (
        <div className="mt-4 flex justify-end" data-settings-search-target="about.onboarding">
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              updateSettings({ onboardingLiteStatus: "reopened" });
              void navigate({ to: "/" });
            }}
          >
            Show onboarding again
          </Button>
        </div>
      ) : null}
    </section>
  );
}
