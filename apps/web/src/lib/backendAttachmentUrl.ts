import { getServerHttpOrigin } from "./serverHttpOrigin";

export function backendAttachmentUrl(src: string): URL | null {
  try {
    const url = new URL(src, window.location.href);
    return url.pathname.startsWith("/attachments/") &&
      (url.origin === getServerHttpOrigin() || url.origin === window.location.origin) &&
      ["http:", "https:"].includes(url.protocol)
      ? url
      : null;
  } catch {
    return null;
  }
}
