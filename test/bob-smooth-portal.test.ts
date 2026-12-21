import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { createApp } from "../src/http/app.js";
import { attachSockets } from "../src/http/upgrade.js";
import { HEARTBEAT_MS, watchHeartbeat } from "../src/portal/heartbeat.js";
import { attachPortalSocket, createPortalRuntime, type PortalCrypto } from "../src/portal/routes.js";
import { harness, httpFetch, quietLog, testEnv } from "./helpers.js";

// BOB_SMOOTH_ENABLED and the portal socket (a review of this branch): the portal's socket had no heartbeat. A takeover is
// released only when the socket closes or errors, so when the owner's phone dropped off the network without a close (common on
// mobile) the hold stood for as long as the dead connection lived: Bob stayed muted, and the owner could not take the call over
// or hand it back from another tab ("You already have this call in another window."). On, the server pings each portal
// socket every HEARTBEAT_MS and ends one that does not answer by the next ping; the close that follows releases the hold
// as a page's own close does, through the same grace.

test("a socket that answers pings stays; one that stops answering is ended at the next ping; stop() ends the watch", () => {
  const ticks: (() => void)[] = [];
  let cancelled = 0;
  const every = (fn: () => void, ms: number) => {
    assert.equal(ms, 10);
    ticks.push(fn);
    return { cancel: () => (cancelled += 1) };
  };
  const listeners: Record<string, (() => void)[]> = {};
  const socket = {
    pings: 0,
    terminated: 0,
    ping() {
      this.pings += 1;
    },
    terminate() {
      this.terminated += 1;
    },
    on(event: "pong", listener: () => void) {
      (listeners[event] ??= []).push(listener);
    },
  };
  const pong = () => listeners.pong?.forEach((listener) => listener());
  const watch = watchHeartbeat(socket, every, 10);
  const tick = () => ticks[0]();
  tick();
  assert.deepEqual([socket.pings, socket.terminated], [1, 0]);
  pong();
  tick();
  assert.deepEqual([socket.pings, socket.terminated], [2, 0]);
  pong();
  tick();
  assert.deepEqual([socket.pings, socket.terminated], [3, 0]);
  // No pong since the last ping: the next ping ends the socket, and the watch with it.
  tick();
  assert.deepEqual([socket.pings, socket.terminated, cancelled], [3, 1, 1]);
  watch.cancel();
  assert.equal(cancelled, 2);
  assert.equal(HEARTBEAT_MS, 10_000);
});

const ORIGIN = "https://calls.example.com";
const SETUP = "portal-setup-token-value-123456";
const SECRET = "portal-session-secret-value-32chars";

function mockCrypto(): PortalCrypto {
  let n = 0;
  return {
    async generateRegistrationOptions() {
      n += 1;
      return {
        challenge: `reg-${n}`,
        rp: { name: "Grok Call Portal", id: "calls.example.com" },
        user: { id: "aa", name: "owner", displayName: "The owner" },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        timeout: 60000,
        attestation: "none",
        excludeCredentials: [],
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
      };
    },
    async verifyRegistrationResponse() {
      return {
        verified: true,
        registrationInfo: {
          fmt: "none",
          aaguid: "00000000-0000-0000-0000-000000000000",
          credential: { id: "cred-1", publicKey: Uint8Array.from([1, 2, 3, 4]), counter: 0 },
          credentialType: "public-key",
          attestationObject: new Uint8Array(),
          userVerified: true,
          credentialDeviceType: "multiDevice",
          credentialBackedUp: false,
          origin: ORIGIN,
        },
      };
    },
    async generateAuthenticationOptions() {
      n += 1;
      return { challenge: `login-${n}`, timeout: 60000, rpId: "calls.example.com", userVerification: "required", allowCredentials: [{ id: "cred-1" }] };
    },
    async verifyAuthenticationResponse() {
      return {
        verified: true,
        authenticationInfo: {
          credentialID: "cred-1",
          newCounter: 1,
          userVerified: true,
          credentialDeviceType: "multiDevice",
          credentialBackedUp: false,
          origin: ORIGIN,
          rpID: "calls.example.com",
        },
      };
    },
  } as unknown as PortalCrypto;
}

const clientData = (challenge: string, type: string) => Buffer.from(JSON.stringify({ type, challenge, origin: ORIGIN })).toString("base64url");

/** A portal server with the switch as given, and a signed-in socket to it, pinged every `heartbeatMs`. */
async function portalSocket(smooth: NodeJS.ProcessEnv, heartbeatMs: number) {
  const env = testEnv({
    LIVE_PORTAL_ENABLED: "true",
    PORTAL_SETUP_TOKEN: SETUP,
    PORTAL_SESSION_SECRET: SECRET,
    PORTAL_ORIGIN: ORIGIN,
    PORTAL_REGISTRATION_OPEN: "true",
    ...smooth,
  });
  const box = harness({ env });
  const runtime = createPortalRuntime({ env, store: box.store, log: quietLog(), crypto: mockCrypto(), hangup: (id, reason) => box.calls.hangupCall(id, reason) });
  const app = createApp({ env, store: box.store, calls: box.calls, portal: runtime });
  const server = http.createServer(app);
  attachSockets(server, { twilioWss: new WebSocketServer({ noServer: true }), portal: attachPortalSocket(runtime, { heartbeatMs }) });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
    httpFetch(`${base}${path}`, { method: init.method, body: init.body, headers: { host: "calls.example.com", ...(init.headers ?? {}) } });
  const options = await request("/portal/register/options", { method: "POST", headers: { origin: ORIGIN, "x-portal-setup-token": SETUP } });
  const created = (await options.json()) as { challenge: string };
  await request("/portal/register/verify", {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", "x-portal-setup-token": SETUP },
    body: JSON.stringify({
      id: "cred-1",
      rawId: "cred-1",
      type: "public-key",
      response: { clientDataJSON: clientData(created.challenge, "webauthn.create"), attestationObject: "AA" },
      clientExtensionResults: {},
    }),
  });
  const loginOptions = await request("/portal/login/options", { method: "POST" });
  const login = (await loginOptions.json()) as { challenge: string };
  const signed = await request("/portal/login/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: "cred-1",
      rawId: "cred-1",
      type: "public-key",
      response: { clientDataJSON: clientData(login.challenge, "webauthn.get"), authenticatorData: "AA", signature: "AA" },
      clientExtensionResults: {},
    }),
  });
  const cookie = signed.headers.getSetCookie()[0]?.split(";")[0] ?? "";
  const socket = await new Promise<WebSocket>((resolve, reject) => {
    const open = new WebSocket(`${base.replace(/^http/, "ws")}/portal/stream`, { headers: { cookie, host: "calls.example.com", origin: ORIGIN } });
    open.on("error", reject);
    open.on("message", (data, isBinary) => {
      if (!isBinary && (JSON.parse(data.toString()) as { type?: string }).type === "calls") resolve(open);
    });
  });
  return {
    socket,
    close: async () => {
      socket.terminate();
      await new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      });
      box.store.close();
    },
  };
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("default config: the portal socket is pinged by default (dead-socket heartbeat always on)", async () => {
  const { socket, close } = await portalSocket({}, 25);
  try {
    let pings = 0;
    socket.on("ping", () => {
      pings += 1;
      socket.pong();
    });
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.ok(pings >= 1, `expected at least one ping, got ${pings}`);
    assert.equal(socket.readyState, WebSocket.OPEN);
  } finally {
    await close();
  }
});

test("switch on: the portal socket is pinged, and one that stops answering is closed by the server", async () => {
  const portal = await portalSocket({ BOB_SMOOTH_ENABLED: "true" }, 30);
  try {
    const pinged = new Promise<void>((resolve) => portal.socket.once("ping", () => resolve()));
    await Promise.race([pinged, wait(1_000).then(() => Promise.reject(new Error("no ping within 1 s")))]);
    assert.equal(portal.socket.readyState, WebSocket.OPEN);
    // The page's device drops off the network: its socket answers no more pings.
    (portal.socket as unknown as { pong: () => void }).pong = () => {};
    const closed = new Promise<number>((resolve) => portal.socket.once("close", (code) => resolve(code)));
    const code = await Promise.race([closed, wait(1_000).then(() => Promise.reject(new Error("not closed within 1 s")))]);
    assert.equal(code, 1006);
  } finally {
    await portal.close();
  }
});
