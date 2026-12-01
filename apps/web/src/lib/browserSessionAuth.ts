import { raceWithAbort } from "@t3tools/shared/abortSignal";

const WORKER_PATH = "/f5-browser-auth.js";
let workerRegistration: Promise<ServiceWorker> | undefined;

function getAuthWorker(): Promise<ServiceWorker> {
  const serviceWorker = navigator.serviceWorker;
  if (!serviceWorker)
    return Promise.reject(new Error("This browser cannot store a session for this F5 origin."));
  const controller = () =>
    serviceWorker.controller?.scriptURL === new URL(WORKER_PATH, location.href).href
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
    void serviceWorker.register(WORKER_PATH).then(changed, (error) => {
      serviceWorker.removeEventListener("controllerchange", changed);
      reject(error);
    });
  }).finally(() => {
    workerRegistration = undefined;
  }));
}

export async function originBrowserSession(
  backend: string,
  signal: AbortSignal,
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
        worker.postMessage(
          { action: session ? "put" : "get", backend: backend || location.origin, session },
          [channel.port2],
        );
      }),
      signal,
    );
  } finally {
    channel.port1.close();
  }
}
