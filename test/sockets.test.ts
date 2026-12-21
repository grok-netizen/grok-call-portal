import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { WebSocketServer } from "ws";
import WebSocket from "ws";
import { createApp } from "../src/http/app.js";
import { attachSockets } from "../src/http/upgrade.js";
import { attachPortalSocket, createPortalRuntime } from "../src/portal/routes.js";
import { harness, quietLog, testEnv } from "./helpers.js";

const SECRET = "portal-session-secret-value-32chars";
const ORIGIN = "https://calls.example.com";
const HOST = "calls.example.com";

function upgradeStatus(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url, { headers });
    socket.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
    socket.on("open", () => {
      socket.close();
      resolve(101);
    });
    socket.on("error", () => undefined);
  });
}

async function twilioReceivesLateMessage(portalOn: boolean): Promise<void> {
  const env = portalOn
    ? testEnv({
        LIVE_PORTAL_ENABLED: "true",
        PORTAL_SESSION_SECRET: SECRET,
        PORTAL_ORIGIN: ORIGIN,
      })
    : testEnv();
  const box = harness({ env });
  const runtime = portalOn ? createPortalRuntime({ env, store: box.store, log: quietLog() }) : null;
  const app = createApp({ env, store: box.store, calls: box.calls, portal: runtime });
  const server = http.createServer(app);
  const twilioWss = new WebSocketServer({ noServer: true });
  twilioWss.on("connection", (socket) => {
    setTimeout(() => {
      if (socket.readyState === socket.OPEN) socket.send("still-here");
    }, 300);
  });
  attachSockets(server, { twilioWss, portal: runtime ? attachPortalSocket(runtime) : null });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const base = `ws://127.0.0.1:${address.port}`;
  try {
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(`${base}/twilio/stream`);
      let saw = false;
      const timer = setTimeout(() => {
        if (socket.readyState !== WebSocket.OPEN) reject(new Error(`socket closed before 600ms (${socket.readyState})`));
        else if (!saw) reject(new Error("server message was not delivered"));
        else {
          socket.close();
          resolve();
        }
      }, 600);
      socket.on("message", (data) => {
        if (data.toString() === "still-here") saw = true;
      });
      socket.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    if (!portalOn || !runtime) return;
    const cookie = runtime.sessions.issue(true).cookie.split(";")[0] ?? "";
    assert.equal(
      await upgradeStatus(`${base}/portal/stream`, { host: HOST, origin: ORIGIN, cookie }),
      101,
    );
    assert.equal(await upgradeStatus(`${base}/portal/stream`, { host: HOST, origin: "https://evil.example", cookie }), 403);
    assert.equal(await upgradeStatus(`${base}/portal/stream`, { host: HOST, cookie }), 403);
    assert.equal(
      await upgradeStatus(`${base}/portal/stream`, { host: HOST, origin: "https://chat.example.com", cookie }),
      403,
    );
    assert.equal(await upgradeStatus(`${base}/portal/stream`, { host: HOST, origin: ORIGIN }), 401);
    assert.equal(await upgradeStatus(`${base}/portal/stream`, { host: "evil.example", origin: ORIGIN, cookie }), 404);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    box.store.close();
  }
}

test("a Twilio stream stays up when the portal socket is mounted", async () => {
  await twilioReceivesLateMessage(true);
});

test("a Twilio stream stays up when the portal is off", async () => {
  await twilioReceivesLateMessage(false);
});
