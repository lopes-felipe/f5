import type { MobileImageLimits } from "@t3tools/contracts/mobile/v1";
import type { ReplyDraft } from "../../core/send";

export type DraftImage = NonNullable<ReplyDraft["images"]>[number];
type Limits = typeof MobileImageLimits.Type;

/**
 * How many bytes the next photo may use: "full" when the draft has as many photos as the provider
 * takes, "no-space" when their total size is used up.
 */
export function photoBudget(images: readonly DraftImage[], limits: Limits) {
  if (images.length >= limits.maxCount) return "full" as const;
  const remaining = limits.maxImagesBytes - images.reduce((sum, image) => sum + image.sizeBytes, 0);
  if (remaining <= 0) return "no-space" as const;
  return Math.min(remaining, limits.maxImageBytes);
}

/** The start request's attachments for a draft's photos. */
export function draftAttachments(images: readonly DraftImage[] | undefined) {
  return (images ?? []).map(({ uploadId }) => ({ type: "upload" as const, uploadId }));
}

/**
 * Whether a rejected start keeps its photos. The uploads stay valid for the same thread id unless
 * the host refused the photos themselves or the id is taken.
 */
export function keepsPhotosAfterRejection(reason: string | undefined) {
  return reason === "stale-defaults" || reason === "desktop-composer";
}

/** Whether the draft's photos fit the provider's limits, which can shrink with new defaults. */
export function photosFit(images: readonly DraftImage[], limits: Limits) {
  const total = images.reduce((sum, image) => sum + image.sizeBytes, 0);
  return (
    images.length <= limits.maxCount &&
    total <= limits.maxImagesBytes &&
    images.every((image) => image.sizeBytes <= limits.maxImageBytes)
  );
}

/**
 * Waits up to `ms` for `ready`, while `alive` holds. A system picker or permission prompt briefly
 * suspends the connection, so uploads wait for it to come back.
 */
export async function waitUntil(ready: () => boolean, alive: () => boolean, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (alive() && !ready() && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 200));
  return alive() && ready();
}
