import { raceWithAbort } from "@t3tools/shared/abortSignal";

const WORKER_PATH = "/f5-browser-auth.js";
const WORKER_URL = WORKER_PATH + "?v=2";
let workerRegistration: Promise<ServiceWorker> | undefined;

function getAuthWorker(): Promise<ServiceWorker> {
  const serviceWorker = navigator.serviceWorker;
  if (!serviceWorker)
    return Promise.reject(new Error("This browser cannot store a session for this F5 origin."));
  const controller = () =>
    serviceWorker.controller?.scriptURL === new URL(WORKER_URL, window.location.href).href
      ? serviceWorker.controller
      : null;
  const existing = controller();
  if (existing) return Promise.resolve(existing);
  return (workerRegistration ??= new Promise<ServiceWorker>((resolve, reject) => {
    const changed = () => {
      const active = controller();
      if (!active) return;
      serviceWorker.removeEventListener("controllerchange", changed);
      resolve(active);
    };
    serviceWorker.addEventListener("controllerchange", changed);
    void serviceWorker.register(WORKER_URL).then(changed, (error) => {
      serviceWorker.removeEventListener("controllerchange", changed);
      reject(error);
    });
  }).finally(() => {
    workerRegistration = undefined;
  }));
}

export function originBrowserSession(
  backend: string,
  signal: AbortSignal,
  session?: string,
): Promise<string | undefined> {
  return sendSessionMessage(backend, signal, session ? "put" : "get", session);
}

export async function clearOriginBrowserSession(backend: string, signal: AbortSignal) {
  const serviceWorker = navigator.serviceWorker;
  if (!serviceWorker) return;
  const active =
    serviceWorker.controller ??
    (
      await raceWithAbort(
        serviceWorker.getRegistration().catch(() => undefined),
        signal,
      )
    )?.active;
  if (active && new URL(active.scriptURL).pathname === WORKER_PATH)
    await sendSessionMessage(backend, signal, "clear");
}

async function sendSessionMessage(
  backend: string,
  signal: AbortSignal,
  action: "get" | "put" | "clear",
  session?: string,
): Promise<string | undefined> {
  const worker = await raceWithAbort(getAuthWorker(), signal);
  const channel = new MessageChannel();
  try {
    return await raceWithAbort(
      new Promise<string | undefined>((resolve, reject) => {
        channel.port1.onmessage = ({ data }) => {
          if (data?.error) reject(new Error("F5 could not access the browser's session storage."));
          else resolve(typeof data?.session === "string" ? data.session : undefined);
        };
        worker.postMessage({ action, backend: backend || window.location.origin, session }, [
          channel.port2,
        ]);
      }),
      signal,
    );
  } finally {
    channel.port1.close();
  }
}
