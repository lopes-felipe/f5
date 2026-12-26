import {
  HTML_RENDER_GALLERY_MAX_CHARS,
  HTML_RENDER_GALLERY_MAX_IMAGES,
} from "@t3tools/shared/htmlRender";
import { buildExpandedImagePreview, type ExpandedImagePreview } from "./ExpandedImagePreview";

const PAGE_IMAGE_PATTERN = /^(?:https:\/\/|data:image\/(?:png|jpeg|webp|gif|avif|svg\+xml)[;,])/i;

/**
 * The page's images as one gallery, opened at the clicked one. Unsafe sources are dropped, and
 * remote ones too unless the reader allows remote content. The page already trims the list
 * around the click; the same limits are spent outward from the clicked image here, so it always
 * opens. A longer list than a page sends is refused.
 */
export function readPageGallery(
  value: unknown,
  attachmentId: string,
  allowRemoteContent = false,
): ExpandedImagePreview | null {
  if (!value || typeof value !== "object") return null;
  const { images, index } = value as { images?: unknown; index?: unknown };
  if (
    !Array.isArray(images) ||
    images.length > HTML_RENDER_GALLERY_MAX_IMAGES ||
    typeof index !== "number" ||
    !Number.isInteger(index) ||
    index < 0 ||
    index >= images.length
  )
    return null;
  const read = (position: number) => {
    const image = images[position] as { src?: unknown; name?: unknown } | null;
    const src = image?.src;
    if (typeof src !== "string" || !PAGE_IMAGE_PATTERN.test(src)) return null;
    if (!allowRemoteContent && /^https:/i.test(src)) return null;
    const name = image?.name;
    return {
      id: `${attachmentId}:${position}`,
      name: (typeof name === "string" && name ? name : "Rendered image").slice(0, 255),
      mimeType: /^data:([^;,]+)/i.exec(src)?.[1] ?? "image/png",
      previewUrl: src,
      sourceUrl: src,
    };
  };
  const clicked = read(index);
  if (!clicked || clicked.previewUrl.length > HTML_RENDER_GALLERY_MAX_CHARS) return null;
  let budget = HTML_RENDER_GALLERY_MAX_CHARS - clicked.previewUrl.length;
  const picked = new Map([[index, clicked]]);
  for (let step = 1; index - step >= 0 || index + step < images.length; step++) {
    for (const position of [index - step, index + step]) {
      if (position < 0 || position >= images.length) continue;
      const item = read(position);
      if (!item || item.previewUrl.length > budget) continue;
      budget -= item.previewUrl.length;
      picked.set(position, item);
    }
  }
  const items = [...picked.entries()].toSorted(([a], [b]) => a - b).map(([, item]) => item);
  return buildExpandedImagePreview(items, clicked.id);
}
