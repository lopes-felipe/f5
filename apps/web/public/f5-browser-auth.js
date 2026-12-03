// A service worker supplies the origin's credential to media and API requests.
// Browser cookies would also be sent to a different localhost port.
const worker = globalThis;
let database;
const sessions = new Map();

async function useSessions(mode, action) {
  const db = await (database ??= new Promise((resolve, reject) => {
    const request = worker.indexedDB.open("f5-browser-auth", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("sessions");
    request.onsuccess = () => {
      const handle = request.result;
      const close = () => {
        handle.close();
        database = undefined;
      };
      handle.onclose = close;
      handle.onversionchange = close;
      resolve(handle);
    };
    request.onerror = () => reject(request.error);
  }).catch((error) => {
    database = undefined;
    throw error;
  }));
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("sessions", mode);
    const request = action(transaction.objectStore("sessions"));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error);
  });
}

async function getSession(backend) {
  if (sessions.has(backend)) return sessions.get(backend);
  const session = await useSessions("readonly", (store) => store.get(backend));
  if (!sessions.has(backend)) sessions.set(backend, session);
  return sessions.get(backend);
}

worker.addEventListener("install", (event) => event.waitUntil(worker.skipWaiting()));
worker.addEventListener("activate", (event) => event.waitUntil(worker.clients.claim()));

worker.addEventListener("message", (event) => {
  const port = event.ports[0];
  if (!port || !event.source?.url || new URL(event.source.url).origin !== worker.location.origin)
    return;
  const { action, backend, session } = event.data ?? {};
  if (
    typeof backend !== "string" ||
    !/^https?:\/\//u.test(backend) ||
    new URL(backend).origin !== backend
  )
    return;
  if (action === "get") {
    event.waitUntil(
      getSession(backend).then(
        (value) => port.postMessage({ session: value }),
        () => port.postMessage({ error: true }),
      ),
    );
  } else if (
    action === "clear" ||
    (action === "put" && /^f5-session\.[A-Za-z0-9_-]{43}$/u.test(session))
  ) {
    event.waitUntil(
      useSessions("readwrite", (store) =>
        action === "clear" ? store.delete(backend) : store.put(session, backend),
      ).then(
        () => {
          const value = action === "clear" ? undefined : session;
          sessions.set(backend, value);
          port.postMessage({ session: value });
        },
        () => port.postMessage({ error: true }),
      ),
    );
  }
});

worker.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (
    request.mode === "navigate" ||
    /^\/api\/(?:workspace-assets|theme-background)\//u.test(url.pathname) ||
    !/^\/(?:auth\/(?:status|logout)$|api\/|attachments\/|env\/)/u.test(url.pathname) ||
    request.headers.has("Authorization")
  )
    return;
  event.respondWith(
    (async () => {
      const session = await getSession(url.origin).catch(() => undefined);
      if (!session) return fetch(request, { cache: "no-store" });
      const headers = new Headers(request.headers);
      headers.set("Authorization", "Bearer " + session);
      return fetch(request, {
        headers,
        credentials: "omit",
        cache: "no-store",
        ...(request.mode === "no-cors" ? { mode: "cors" } : {}),
      });
    })(),
  );
});
