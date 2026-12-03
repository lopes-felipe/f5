import { getServerHttpOrigin } from "./serverHttpOrigin";

export function backendAttachmentUrl(src: string): URL | null {
  try {
    const url = new URL(src, window.location.href);
    return /^\/(?:env\/[a-f0-9]{32}\/)?attachments\//u.test(url.pathname) &&
      (url.origin === getServerHttpOrigin() || url.origin === window.location.origin) &&
      ["http:", "https:"].includes(url.protocol)
      ? url
      : null;
  } catch {
    return null;
  }
}
