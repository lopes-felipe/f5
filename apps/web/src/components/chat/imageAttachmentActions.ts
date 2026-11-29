import { sanitizeDownloadFilename } from "@t3tools/shared/downloadFilename";
import { findSnapshotContext, snapshotClipboardHtml } from "../../lib/snapshotClipboard";

export interface ImageAttachmentActionItem {
  src: string;
  name: string;
  mimeType: string;
  sourceBlob?: Blob | undefined;
  source?: "pasted-text" | "snapshot" | undefined;
  snapshotContext?: ReturnType<typeof findSnapshotContext> | undefined;
}

function imageActionError(message: string, cause?: unknown): Error {
  return cause === undefined ? new Error(message) : new Error(message, { cause });
}

function normalizeImageBlob(blob: Blob, fallbackMimeType: string): Blob {
  const blobMimeType = blob.type.trim().toLowerCase();
  const normalizedFallbackMimeType = fallbackMimeType.trim().toLowerCase();
  const canUseFallbackMimeType =
    blobMimeType.length === 0 || blobMimeType === "application/octet-stream";
  const mimeType = blobMimeType.startsWith("image/")
    ? blobMimeType
    : canUseFallbackMimeType && normalizedFallbackMimeType.startsWith("image/")
      ? normalizedFallbackMimeType
      : null;
  if (!mimeType) {
    throw imageActionError("The attachment did not contain a supported image.");
  }
  return blobMimeType === mimeType ? blob : blob.slice(0, blob.size, mimeType);
}

function readInlineImageBlob(src: string): Blob {
  // The desktop CSP permits displaying inline images but prevents fetching them.
  const url = src.split("#", 1)[0] ?? src;
  const comma = url.indexOf(",");
  try {
    if (comma < 0) throw new Error("Missing data URL payload.");
    const [mimeType = "", ...parameters] = url.slice("data:".length, comma).split(";");
    const payload = url.slice(comma + 1);
    if (parameters.at(-1)?.trim().toLowerCase() === "base64") {
      const decoded = atob(decodeURIComponent(payload));
      return new Blob([Uint8Array.from(decoded, (char) => char.charCodeAt(0))], {
        type: mimeType.trim(),
      });
    }

    // Percent escapes denote raw bytes, including bytes that are invalid UTF-8.
    const bytes = new TextEncoder().encode(payload);
    let written = 0;
    for (let index = 0; index < bytes.length; index++) {
      const byte = bytes[index]!;
      if (byte === 37 && index + 2 < bytes.length) {
        const hex = String.fromCharCode(bytes[index + 1]!, bytes[index + 2]!);
        if (/^[\da-f]{2}$/i.test(hex)) {
          bytes[written++] = Number.parseInt(hex, 16);
          index += 2;
          continue;
        }
      }
      bytes[written++] = byte;
    }
    return new Blob([bytes.subarray(0, written)], { type: mimeType.trim() });
  } catch (cause) {
    throw imageActionError("The inline image could not be decoded.", cause);
  }
}

export async function fetchImageAttachmentBlob(
  item: ImageAttachmentActionItem,
  options?: { signal?: AbortSignal; maxBytes?: number },
): Promise<Blob> {
  const localBlob =
    item.sourceBlob ?? (/^data:/i.test(item.src) ? readInlineImageBlob(item.src) : undefined);
  if (localBlob) {
    options?.signal?.throwIfAborted();
    if (options?.maxBytes !== undefined && localBlob.size > options.maxBytes) {
      throw imageActionError("The image attachment exceeds the source size limit.");
    }
    const blob = normalizeImageBlob(localBlob, item.mimeType);
    if (blob.size === 0) {
      throw imageActionError("The image attachment is empty.");
    }
    return blob;
  }

  let response: Response;
  try {
    response = await fetch(item.src, {
      credentials: "include",
      // An <img> load can populate Chromium's cache without CORS response
      // headers. Reusing that entry for fetch() then fails before the response
      // reaches this code, even though the image is already visible.
      cache: "no-store",
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    throw imageActionError("F5 could not load the image attachment.", error);
  }
  if (!response.ok) {
    throw imageActionError(
      response.status === 404
        ? "The image attachment is no longer available."
        : `F5 could not load the image attachment (HTTP ${response.status}).`,
    );
  }

  let source: Blob;
  if (options?.maxBytes !== undefined && response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > options.maxBytes)
          throw imageActionError("The image attachment exceeds the source size limit.");
        chunks.push(new Uint8Array(value));
      }
      source = new Blob(chunks, { type: response.headers.get("content-type") ?? item.mimeType });
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  } else {
    source = await response.blob();
  }
  if (options?.maxBytes !== undefined && source.size > options.maxBytes)
    throw imageActionError("The image attachment exceeds the source size limit.");
  const blob = normalizeImageBlob(source, item.mimeType);
  if (blob.size === 0) {
    throw imageActionError("The image attachment is empty.");
  }
  return blob;
}

export async function rasterizeImageBlobToPng(blob: Blob): Promise<Blob> {
  if (blob.type.trim().toLowerCase() === "image/png") {
    return blob;
  }
  if (typeof createImageBitmap !== "function") {
    throw imageActionError("This environment cannot prepare this image format for copying.");
  }

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch (error) {
    throw imageActionError("This image format could not be prepared for copying.", error);
  }

  try {
    if (bitmap.width <= 0 || bitmap.height <= 0) {
      throw imageActionError("The image has invalid dimensions and cannot be copied.");
    }
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d");
    if (!context) {
      throw imageActionError("F5 could not prepare the image for copying.");
    }
    context.drawImage(bitmap, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((pngBlob) => {
        if (pngBlob) {
          resolve(pngBlob);
          return;
        }
        reject(imageActionError("F5 could not encode the image for copying."));
      }, "image/png");
    });
  } finally {
    bitmap.close();
  }
}

export function canCopyImageToClipboard(): boolean {
  if (typeof window !== "undefined" && typeof window.desktopBridge?.copyImage === "function") {
    return true;
  }
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.write === "function" &&
    typeof ClipboardItem !== "undefined"
  );
}

export async function copyImageAttachment(item: ImageAttachmentActionItem): Promise<void> {
  const snapshotHtml =
    item.source === "snapshot" ? snapshotClipboardHtml(item.name, item.snapshotContext) : undefined;
  await copyPngToClipboard(
    () => fetchImageAttachmentBlob(item).then(rasterizeImageBlobToPng),
    snapshotHtml ? { html: snapshotHtml, text: item.name } : undefined,
  );
}

export async function copyPngToClipboard(
  prepare: () => Promise<Blob>,
  snapshot?: { html: Promise<string>; text: string },
): Promise<void> {
  const desktopCopyImage =
    typeof window !== "undefined" ? window.desktopBridge?.copyImage : undefined;
  void snapshot?.html.catch(() => undefined);
  if (!canCopyImageToClipboard()) {
    throw imageActionError("Image copying is not supported in this environment.");
  }

  const preparation = prepare();
  if (desktopCopyImage) {
    const [pngBlob, html] = await Promise.all([preparation, snapshot?.html]);
    const pngBytes = new Uint8Array(await pngBlob.arrayBuffer());
    if (snapshot && html !== undefined)
      await desktopCopyImage(pngBytes, { html, text: snapshot.text });
    else await desktopCopyImage(pngBytes);
    return;
  }

  // Pass the promise directly to ClipboardItem so browsers that require the
  // write call to remain inside the user gesture do not lose activation while
  // the authenticated attachment is fetched and, when needed, rasterized.
  const observedPreparation = preparation.then(
    (blob) => ({ ok: true as const, blob }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  const clipboardBlob = observedPreparation.then((result) => {
    if (!result.ok) {
      throw result.error;
    }
    return result.blob;
  });
  // Clipboard implementations may reject before consuming their promised
  // data. Observe that rejection immediately so a later fetch/decode failure
  // cannot become an unhandled rejection.
  void clipboardBlob.catch(() => undefined);
  try {
    const metadata = snapshot
      ? {
          "text/plain": new Blob([snapshot.text], { type: "text/plain" }),
          "text/html": snapshot.html.then((html) => new Blob([html], { type: "text/html" })),
        }
      : undefined;
    void metadata?.["text/html"].catch(() => undefined);
    await navigator.clipboard.write([
      new ClipboardItem({ "image/png": clipboardBlob, ...metadata }),
    ]);
  } catch (clipboardError) {
    const prepared = await observedPreparation;
    if (!prepared.ok) {
      throw prepared.error;
    }
    throw clipboardError;
  }
}

export function sanitizeImageDownloadFilename(name: string): string {
  return sanitizeDownloadFilename(name, "image");
}

export async function downloadImageAttachment(item: ImageAttachmentActionItem): Promise<void> {
  const blob = await fetchImageAttachmentBlob(item);
  const filename = sanitizeImageDownloadFilename(item.name);
  const desktopDownloadImage =
    typeof window !== "undefined" ? window.desktopBridge?.downloadImage : undefined;
  if (desktopDownloadImage) {
    await desktopDownloadImage(new Uint8Array(await blob.arrayBuffer()), filename);
    return;
  }

  if (typeof document === "undefined" || !document.body) {
    throw imageActionError("Image downloading is not supported in this environment.");
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.style.display = "none";
    document.body.append(anchor);
    try {
      anchor.click();
    } finally {
      anchor.remove();
    }
  } finally {
    // Revoking synchronously can cancel a download in some browsers.
    globalThis.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
  }
}
