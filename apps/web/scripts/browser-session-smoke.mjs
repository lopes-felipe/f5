import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chromium } from "playwright";

const signIn = new URL(process.argv[2]);
const siblingRequests = [];
const sibling = createServer((request, response) => {
  siblingRequests.push({ url: request.url, headers: request.headers });
  response.setHeader("Access-Control-Allow-Origin", signIn.origin);
  response.setHeader("Access-Control-Allow-Headers", "Authorization");
  response.end("another service");
});
await new Promise((resolve) => sibling.listen(0, "127.0.0.1", resolve));
const siblingOrigin = "http://127.0.0.1:" + sibling.address().port;
const browser = await chromium.launch();
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(signIn.href);
  assert.equal(await page.title(), "F5 browser session smoke test");
  const admission = await page.evaluate(async () => {
    const launchCode = new URLSearchParams(location.hash.slice(1)).get("launch");
    history.replaceState(null, "", "/");
    const login = await fetch("/auth/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ launchCode }),
    });
    if (!login.ok) throw new Error("Sign-in failed: " + (await login.text()));
    const { session } = await login.json();
    await navigator.serviceWorker.register("/f5-browser-auth.js");
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) =>
        navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }),
      );
    }
    const channel = new MessageChannel();
    const stored = new Promise((resolve) => {
      channel.port1.onmessage = ({ data }) => resolve(data.session === session);
    });
    navigator.serviceWorker.controller.postMessage(
      { action: "put", backend: location.origin, session },
      [channel.port2],
    );
    if (!(await stored)) throw new Error("Browser session storage failed.");
    const status = (await fetch("/api/bootstrap")).status;
    const image = await new Promise((resolve) => {
      const element = new Image();
      element.onload = () => resolve(element.naturalWidth);
      element.onerror = () => resolve(0);
      element.src = "/attachments/browser-fixture.png";
    });
    const protocol = await new Promise((resolve, reject) => {
      const ws = new WebSocket(location.origin.replace(/^http/u, "ws"), ["f5-browser-v1", session]);
      ws.onerror = reject;
      ws.onopen = () => {
        resolve(ws.protocol);
        ws.close();
      };
    });
    return { status, image, protocol };
  });
  assert.deepEqual(admission, { status: 200, image: 1, protocol: "f5-browser-v1" });
  await page.reload();
  assert.equal(await page.evaluate(async () => (await fetch("/api/bootstrap")).status), 200);
  assert.equal((await context.cookies(signIn.origin)).length, 0);
  assert.equal(
    await page.evaluate(
      (origin) => fetch(origin + "/api/bootstrap").then((response) => response.text()),
      siblingOrigin,
    ),
    "another service",
  );
  assert.ok(siblingRequests.some(({ url }) => url === "/api/bootstrap"));
  await page.goto(siblingOrigin);
  assert.ok(siblingRequests.some(({ url }) => url === "/"));
  for (const { headers } of siblingRequests) {
    assert.equal(headers.cookie, undefined);
    assert.equal(headers.authorization, undefined);
  }
} finally {
  await browser.close();
  sibling.close();
}
