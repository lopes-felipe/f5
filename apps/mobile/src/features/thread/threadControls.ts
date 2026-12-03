import { MobileThreadControls } from "@t3tools/contracts/mobile/v1";
import { Schema } from "effect";
import { ActionSheetIOS } from "react-native";
import { mobileSync } from "../../core/sync";
import { haptic } from "../../design/haptics";
import { showToast } from "../../design/toast";
import { confirmWithDevice } from "../security/AppLock";
import { describeRpcError } from "../shared/hostAction";

export type ThreadControls = typeof MobileThreadControls.Type;
export type ControlField = "model" | "interactionMode" | "runtimeMode";
const decodeControls = Schema.decodeUnknownSync(MobileThreadControls);

const RUNTIME_MODE_LABELS: Record<string, string> = {
  "approval-required": "Ask first",
  "auto-accept-edits": "Accept edits",
  auto: "Auto",
  "full-access": "Full access",
};

/** The access mode as the host's thread controls name it. */
export function runtimeModeLabel(mode: string) {
  return RUNTIME_MODE_LABELS[mode] ?? mode;
}

/** True when choosing `next` gives the thread more access than it has now. */
export function raisesAccess(controls: ThreadControls, next: string) {
  const ids = controls.runtimeModes.map((mode) => mode.id);
  const from = ids.indexOf(controls.current.runtimeMode);
  const to = ids.indexOf(next);
  return to !== -1 && (from === -1 || to > from);
}

function options(controls: ThreadControls, field: ControlField) {
  switch (field) {
    case "model":
      return controls.models;
    case "interactionMode":
      return [
        { id: "default", label: "Build" },
        { id: "plan", label: "Plan" },
      ];
    case "runtimeMode":
      return controls.runtimeModes;
  }
}

const titles: Record<ControlField, string> = {
  model: "Model",
  interactionMode: "Mode",
  runtimeMode: "Access",
};

function pick(title: string, choices: readonly { id: string; label: string }[], current: string) {
  return new Promise<string | null>((resolve) => {
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title,
        options: [
          ...choices.map((choice) => (choice.id === current ? `${choice.label} ✓` : choice.label)),
          "Cancel",
        ],
        cancelButtonIndex: choices.length,
      },
      (index) => resolve(choices[index]?.id ?? null),
    );
  });
}

/**
 * Change one of a conversation's controls from the phone. Reads the host's current choices first,
 * so the sheet never offers a stale list, and asks for Face ID before raising access.
 */
export async function editThreadControl(threadId: string, field: ControlField) {
  let controls: ThreadControls;
  try {
    controls = decodeControls(await mobileSync.rpc("getThreadControls", { threadId }));
  } catch (error) {
    showToast(describeRpcError(error, {}, "Couldn't load this conversation's settings."), {
      tone: "warning",
    });
    return;
  }
  if (field === "model" && !controls.canChangeModel) {
    showToast("The model can't change while a turn runs or for this provider.", {
      tone: "warning",
    });
    return;
  }
  haptic.selection();
  const next = await pick(titles[field], options(controls, field), controls.current[field]);
  if (!next || next === controls.current[field]) return;
  if (
    field === "runtimeMode" &&
    raisesAccess(controls, next) &&
    !(await confirmWithDevice("Give this conversation more access"))
  )
    return;
  try {
    await mobileSync.rpc(
      "setThreadControls",
      { threadId, revision: controls.revision, [field]: next },
      true,
    );
    haptic.success();
  } catch (error) {
    haptic.error();
    showToast(
      describeRpcError(
        error,
        { "stale-action": "The settings changed on another device. Try again." },
        "The change could not be confirmed.",
      ),
      { tone: "warning" },
    );
  }
}
