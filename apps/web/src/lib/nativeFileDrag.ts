import type { DragEvent } from "react";
import { toastManager } from "../components/ui/toast";
import { environmentAllowsLocalPath, visibleEnvironmentId } from "../environmentCapabilities";
import { localPathBridge } from "../localPathBridge";

export function nativeFileDrag(path: string | undefined, resolve?: () => Promise<string>) {
  if (
    typeof window === "undefined" ||
    !path?.startsWith("/") ||
    !environmentAllowsLocalPath(path) ||
    !window.desktopBridge?.startFileDrag ||
    !/Mac/i.test(navigator.platform)
  ) {
    return {};
  }
  return {
    draggable: true,
    onDragStart(event: DragEvent<HTMLElement>) {
      const start = window.desktopBridge?.startFileDrag;
      if (!start) return;
      event.preventDefault();
      event.stopPropagation();
      let released = false;
      const didRelease = () => {
        released = true;
      };
      window.addEventListener("pointerup", didRelease, true);
      window.addEventListener("mouseup", didRelease, true);
      void (async () => {
        const started = await localPathBridge(
          { environmentId: visibleEnvironmentId(), path },
          (candidate) =>
            start(
              resolve
                ? async () => {
                    const actual = await resolve();
                    return localPathBridge(
                      { environmentId: visibleEnvironmentId(), path: actual },
                      (value) => value,
                    );
                  }
                : candidate,
            ),
        );
        if (!started) throw new Error("The file is unavailable for drag on this Mac.");
      })()
        .catch((error: unknown) => {
          if (!released)
            toastManager.add({
              type: "error",
              title: "Unable to drag file",
              description: error instanceof Error ? error.message : undefined,
            });
        })
        .finally(() => {
          window.removeEventListener("pointerup", didRelease, true);
          window.removeEventListener("mouseup", didRelease, true);
        });
    },
  };
}
