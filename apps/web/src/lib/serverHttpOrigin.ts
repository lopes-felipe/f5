export function getServerHttpOrigin(): string {
  const bridgeUrl = window.desktopBridge?.getWsUrl();
  const envUrl = import.meta.env.VITE_WS_URL as string | undefined;
  const wsUrl =
    bridgeUrl && bridgeUrl.length > 0
      ? bridgeUrl
      : envUrl && envUrl.length > 0
        ? envUrl
        : `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}`;
  const httpUrl = wsUrl.replace(/^wss:/iu, "https:").replace(/^ws:/iu, "http:");
  try {
    return new URL(httpUrl).origin;
  } catch {
    return httpUrl;
  }
}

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
