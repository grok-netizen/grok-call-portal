import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { WebSocketServer } from "ws";
import WebSocket from "ws";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { createApp } from "../src/http/app.js";
import { attachSockets } from "../src/http/upgrade.js";
import { csrfMatch, sameOrigin } from "../src/portal/auth.js";
import { attachPortalSocket, createPortalRuntime, type PortalCrypto } from "../src/portal/routes.js";
import { TakeoverBoard, type CallControl } from "../src/portal/takeover.js";
import { encodeMulaw, mulawEncodeSample, toneSamples } from "../src/voice/beep.js";
import { attachTwilioStream } from "../src/voice/media-stream.js";
import { OWNER_HANDOFF_TEXT } from "../src/voice/protocol.js";
import { VoiceSession, type JsonSocket } from "../src/voice/session.js";
import { harness, httpFetch, quietLog, testAgent, testEnv } from "./helpers.js";
import { SCREENING_PROMPT } from "./stream-capture.js";

const SETUP = "portal-setup-token-value-123456";
const SECRET = "portal-session-secret-value-32chars";
const agent = testAgent();
const lead = { name: "Jane Doe", notes: "" };

class FakeSocket implements JsonSocket {
  sent: Record<string, unknown>[] = [];
  private listeners: Record<string, ((...args: any[]) => void)[]> = {};

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {}

  on(event: "message" | "close" | "error" | "open", listener: (...args: any[]) => void): void {
    (this.listeners[event] ??= []).push(listener);
  }

  emit(event: "message" | "close" | "error" | "open", ...args: unknown[]): void {
    for (const listener of this.listeners[event] ?? []) listener(...args);
  }
}

function liveSession(): { session: VoiceSession; xai: FakeSocket; twilio: string[]; next: FakeSocket[] } {
  const xai = new FakeSocket();
  const next: FakeSocket[] = [];
  const twilio: string[] = [];
  const session = new VoiceSession({
    callId: "call-1",
    lead,
    agent,
    xaiBaseUrl: "wss://api.x.ai/v1/realtime",
    openXai: () => {
      const socket = next.length === 0 ? xai : new FakeSocket();
      next.push(socket);
      return socket;
    },
    maxCallSeconds: 30,
    log: quietLog(),
    onUserLine: () => {},
    onAssistantLine: () => {},
    onSystemLine: () => {},
    onOptOut: () => {},
    onTool: () => {},
    onHangup: () => {},
  });
  session.twilioSend = (payload) => twilio.push(payload);
  session.onTwilioMessage(JSON.stringify({ event: "start", start: { streamSid: "MZ1" }, streamSid: "MZ1" }));
  session.start();
  xai.emit("open");
  xai.emit("message", JSON.stringify({ type: "session.updated" }));
  xai.emit("message", JSON.stringify({ type: "response.done" }));
  xai.emit("message", JSON.stringify({ type: "response.created" }));
  return { session, xai, twilio, next };
}

test("takeover cancels the assistant, keeps the callee audio, and hands back once", () => {
  const { session, xai, twilio, next } = liveSession();
  const beforeXai = xai.sent.length;
  const beforeTwilio = twilio.length;
  session.beginOwnerTakeover();
  const started = xai.sent.slice(beforeXai);
  assert.equal(started.filter((event) => event.type === "response.cancel").length, 1);
  assert.equal(
    started.some((event) => {
      const body = event.session as { turn_detection?: unknown } | undefined;
      return event.type === "session.update" && body?.turn_detection === null;
    }),
    true,
  );
  assert.equal(twilio.slice(beforeTwilio).some((frame) => frame.includes("clear")), true);

  xai.emit("message", JSON.stringify({ type: "response.output_audio.delta", delta: "AQIDBA==" }));
  xai.emit("message", JSON.stringify({ type: "input_audio_buffer.speech_started" }));
  assert.equal(twilio.slice(beforeTwilio).some((frame) => frame.includes("AQIDBA==")), false);
  assert.equal(twilio.slice(beforeTwilio).filter((frame) => frame.includes("clear")).length, 1);

  const appended = xai.sent.length;
  session.onTwilioMessage(JSON.stringify({ event: "media", media: { track: "inbound", payload: "cGF5bG9hZA==" } }));
  assert.equal(
    xai.sent.slice(appended).some((event) => event.type === "input_audio_buffer.append"),
    true,
  );

  session.injectOwnerMulaw("AQID");
  assert.equal(twilio.some((frame) => frame.includes("AQID") && frame.includes("media")), true);

  assert.equal(started.some((event) => event.type === "input_audio_buffer.clear"), true);
  const marked = xai.sent.length;
  session.handBackToAssistant();
  const handed = xai.sent.slice(marked);
  assert.equal(handed.length, 3);
  assert.equal(handed[0]?.type, "input_audio_buffer.clear");
  assert.equal(handed[1]?.type, "session.update");
  assert.deepEqual((handed[1]?.session as { turn_detection?: unknown }).turn_detection, { type: "server_vad" });
  assert.equal(handed[2]?.type, "conversation.item.create");
  assert.equal(JSON.stringify(handed[2]).includes(OWNER_HANDOFF_TEXT), true);
  assert.equal(handed.some((event) => event.type === "response.cancel"), false);
  assert.equal(handed.some((event) => event.type === "response.create"), false);

  session.beginOwnerTakeover();
  xai.emit("close");
  const resumed = next[next.length - 1];
  assert.ok(resumed);
  resumed.emit("open");
  const update = resumed.sent.find((event) => event.type === "session.update");
  assert.equal((update?.session as { turn_detection?: unknown }).turn_detection, null);
  session.stop("test");
});

test("a response created during takeover is cancelled and not played", () => {
  const { session, xai, twilio } = liveSession();
  xai.emit("message", JSON.stringify({ type: "response.done" }));
  session.beginOwnerTakeover();
  const before = xai.sent.length;
  const beforeTwilio = twilio.length;
  xai.emit("message", JSON.stringify({ type: "response.created" }));
  assert.equal(xai.sent.slice(before).filter((event) => event.type === "response.cancel").length, 1);
  xai.emit("message", JSON.stringify({ type: "response.output_audio.delta", delta: "AQIDBA==" }));
  assert.equal(twilio.slice(beforeTwilio).some((frame) => frame.includes("AQIDBA==")), false);
  session.stop("test");
});

test("handback while a response is active cancels once and holds audio until the next response", () => {
  const { session, xai, twilio } = liveSession();
  xai.emit("message", JSON.stringify({ type: "response.done" }));
  session.beginOwnerTakeover();
  (session as unknown as { responseActive: boolean }).responseActive = true;
  const before = xai.sent.length;
  const beforeTwilio = twilio.length;
  session.handBackToAssistant();
  assert.equal(xai.sent.slice(before).filter((event) => event.type === "response.cancel").length, 1);
  xai.emit("message", JSON.stringify({ type: "response.output_audio.delta", delta: "STALEAUDIO" }));
  assert.equal(twilio.slice(beforeTwilio).some((frame) => frame.includes("STALEAUDIO")), false);
  xai.emit("message", JSON.stringify({ type: "response.created" }));
  xai.emit("message", JSON.stringify({ type: "response.output_audio.delta", delta: "FRESHAUDIO" }));
  assert.equal(twilio.some((frame) => frame.includes("FRESHAUDIO")), true);
  session.stop("test");
});

test("cancel is skipped when no response is active", () => {
  const { session, xai } = liveSession();
  xai.emit("message", JSON.stringify({ type: "response.done" }));
  const before = xai.sent.length;
  session.beginOwnerTakeover();
  assert.equal(xai.sent.slice(before).some((event) => event.type === "response.cancel"), false);
  session.handBackToAssistant();
  xai.emit("message", JSON.stringify({ type: "response.created" }));
  const again = xai.sent.length;
  session.beginOwnerTakeover();
  assert.equal(xai.sent.slice(again).filter((event) => event.type === "response.cancel").length, 1);
  session.stop("test");
});

test("a phone clear of Alex's audio tells the portal, but a barge-in while the owner holds the call does not", () => {
  let told = 0;
  const { session, xai, twilio } = bootSession({
    onAssistantClear: () => {
      told += 1;
    },
  });
  const clears = () => twilio.filter((frame) => frame.includes('"event":"clear"')).length;
  session.start();
  xai.emit("open");
  xai.emit("message", JSON.stringify({ type: "session.updated" }));
  xai.emit("message", JSON.stringify({ type: "response.done" }));
  xai.emit("message", JSON.stringify({ type: "response.created" }));
  xai.emit("message", JSON.stringify({ type: "input_audio_buffer.speech_started" }));
  assert.equal(clears(), 1);
  assert.equal(told, 1, "the barge-in clear reaches the portal");
  session.beginOwnerTakeover();
  assert.equal(clears(), 2);
  assert.equal(told, 2, "the takeover clear reaches the portal");
  xai.emit("message", JSON.stringify({ type: "response.created" }));
  xai.emit("message", JSON.stringify({ type: "input_audio_buffer.speech_started" }));
  assert.equal(clears(), 2, "the phone keeps the owner's audio");
  assert.equal(told, 2, "the portal is not told to drop anything");
  session.stop("test");

  const broken = bootSession({
    onAssistantClear: () => {
      throw new Error("listener failed");
    },
  });
  broken.session.start();
  broken.xai.emit("open");
  broken.xai.emit("message", JSON.stringify({ type: "session.updated" }));
  broken.xai.emit("message", JSON.stringify({ type: "response.done" }));
  broken.xai.emit("message", JSON.stringify({ type: "response.created" }));
  assert.doesNotThrow(() => broken.xai.emit("message", JSON.stringify({ type: "input_audio_buffer.speech_started" })));
  assert.equal(broken.twilio.filter((frame) => frame.includes('"event":"clear"')).length, 1);
  broken.session.stop("test");
});

test("one holder, a 3 second grace, and no takeover during whisper or transfer", () => {
  const audio: string[] = [];
  const events: string[] = [];
  const queued: { fn: () => void; ms: number; cancelled: boolean; cancel: () => void }[] = [];
  let transfer = false;
  const control: CallControl = {
    beginTakeover() {
      events.push("begin");
    },
    injectOwnerMulaw(payload) {
      audio.push(payload);
    },
    handBack() {
      events.push("hand");
    },
    takeoverBlock: () => null,
  };
  const board = new TakeoverBoard(
    {
      onStart: (callId, listenerId) => events.push(`start ${callId} ${listenerId}`),
      onHandback: (callId, listenerId, reason) => events.push(`back ${callId} ${listenerId} ${reason}`),
      onOwnerAudio: (callId, payload) => events.push(`out ${callId} ${payload}`),
      transferActive: () => transfer,
      notify: () => {},
    },
    (fn, ms) => {
      const timer = {
        fn,
        ms,
        cancelled: false,
        cancel() {
          this.cancelled = true;
        },
      };
      queued.push(timer);
      return timer;
    },
  );
  board.register("call-1", control);
  assert.equal(board.takeover({ callId: "call-1", listenerId: "aaaa1111", sessionId: "s1" }).ok, true);
  assert.equal(board.takeover({ callId: "call-1", listenerId: "bbbb2222", sessionId: "s2" }).ok, false);
  assert.equal(
    (board.takeover({ callId: "call-1", listenerId: "cccc3333", sessionId: "s1" }) as { error?: string }).error,
    "You already have this call in another window.",
  );
  board.ownerAudio("bbbb2222", "nope");
  board.ownerAudio("aaaa1111", "bWlj");
  assert.deepEqual(audio, ["bWlj"]);
  board.listenerGone("aaaa1111");
  assert.equal(queued.length, 1);
  assert.equal(queued[0]?.ms, 5000);
  const resumed = board.takeover({ callId: "call-1", listenerId: "dddd4444", sessionId: "s1" });
  assert.deepEqual(resumed, { ok: true, resumed: true });
  assert.equal(queued[0]?.cancelled, true);
  assert.equal(events.filter((event) => event === "begin").length, 1);
  board.listenerGone("dddd4444");
  const grace = queued.find((timer) => !timer.cancelled);
  assert.ok(grace);
  grace.fn();
  assert.equal(events.includes("hand"), true);
  assert.equal(events.some((event) => event.includes("reason") === false && event.startsWith("back ") && event.endsWith("reconnect")), true);

  const again = board.takeover({ callId: "call-1", listenerId: "eeee5555", sessionId: "s1" });
  assert.equal(again.ok, true);
  transfer = true;
  const blocked = board.takeover({ callId: "call-2", listenerId: "eeee5555", sessionId: "s1" });
  assert.equal(blocked.ok, false);
  board.handback({ callId: "call-1", listenerId: "eeee5555", sessionId: "s1" });
  transfer = false;
  const whisper: CallControl = { ...control, takeoverBlock: () => "whisper" };
  board.register("call-w", whisper);
  const refused = board.takeover({ callId: "call-w", listenerId: "ffff6666", sessionId: "s9" });
  assert.equal(refused.ok, false);
  assert.match((refused as { error: string }).error, /whisper/);
  assert.equal(events.filter((event) => event === "begin").length, 2);
});

const ORIGIN = "https://calls.example.com";

function portalEnv() {
  return testEnv({
    LIVE_PORTAL_ENABLED: "true",
    PORTAL_SETUP_TOKEN: SETUP,
    PORTAL_SESSION_SECRET: SECRET,
    PORTAL_ORIGIN: ORIGIN,
    PORTAL_REGISTRATION_OPEN: "true",
  });
}

function clientData(challenge: string, type: string): string {
  return Buffer.from(JSON.stringify({ type, challenge, origin: ORIGIN })).toString("base64url");
}

function registrationBody(challenge: string): RegistrationResponseJSON {
  return {
    id: "cred-1",
    rawId: "cred-1",
    type: "public-key",
    response: { clientDataJSON: clientData(challenge, "webauthn.create"), attestationObject: "AA" },
    clientExtensionResults: {},
  } as RegistrationResponseJSON;
}

function loginBody(challenge: string): AuthenticationResponseJSON {
  return {
    id: "cred-1",
    rawId: "cred-1",
    type: "public-key",
    response: {
      clientDataJSON: clientData(challenge, "webauthn.get"),
      authenticatorData: "AA",
      signature: "AA",
    },
    clientExtensionResults: {},
  } as AuthenticationResponseJSON;
}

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
      return {
        challenge: `login-${n}`,
        timeout: 60000,
        rpId: "calls.example.com",
        userVerification: "required",
        allowCredentials: [{ id: "cred-1" }],
      };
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

async function serve() {
  const env = portalEnv();
  const box = harness({ env });
  const runtime = createPortalRuntime({
    env,
    store: box.store,
    log: quietLog(),
    crypto: mockCrypto(),
    hangup: (callId, reason) => box.calls.hangupCall(callId, reason),
  });
  const app = createApp({ env, store: box.store, calls: box.calls, portal: runtime });
  const server = http.createServer(app);
  const twilioWss = new WebSocketServer({ noServer: true });
  attachSockets(server, { twilioWss, portal: attachPortalSocket(runtime) });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;
  return {
    base,
    request: (
      path: string,
      init: { method?: string; headers?: Record<string, string>; body?: string } = {},
    ) =>
      httpFetch(`${base}${path}`, {
        method: init.method,
        body: init.body,
        headers: { host: "calls.example.com", ...(init.headers ?? {}) },
      }),
    runtime,
    env,
    agent: box.agent,
    telephony: box.telephony,
    calls: box.calls,
    store: box.store,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function cookieFrom(response: { headers: { getSetCookie(): string[] } }): string {
  return response.headers.getSetCookie()[0]?.split(";")[0] ?? "";
}

async function signIn(live: { request: (path: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ headers: { getSetCookie(): string[] }; json(): Promise<unknown> }> }): Promise<{ cookie: string; csrf: string }> {
  const options = await live.request("/portal/register/options", {
    method: "POST",
    headers: { origin: ORIGIN, "x-portal-setup-token": SETUP },
  });
  const created = (await options.json()) as { challenge: string };
  await live.request("/portal/register/verify", {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", "x-portal-setup-token": SETUP },
    body: JSON.stringify(registrationBody(created.challenge)),
  });
  const loginOptions = await live.request("/portal/login/options", { method: "POST" });
  const login = (await loginOptions.json()) as { challenge: string };
  const signed = await live.request("/portal/login/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(loginBody(login.challenge)),
  });
  const cookie = cookieFrom(signed);
  const session = await live.request("/portal/session", { headers: { cookie } });
  const body = (await session.json()) as { csrf: string };
  return { cookie, csrf: body.csrf };
}

function openPortal(base: string, cookie: string, origin = ORIGIN): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${base.replace(/^http/, "ws")}/portal/stream`, {
      headers: { cookie, host: "calls.example.com", origin },
    });
    socket.on("error", reject);
    socket.on("message", (data, isBinary) => {
      if (isBinary) return;
      const message = JSON.parse(data.toString()) as { type?: string };
      if (message.type === "calls") resolve(socket);
    });
  });
}

test("control actions require the passkey session, the page origin, and the csrf token", async () => {
  assert.equal(sameOrigin("https://calls.example.com", "https://calls.example.com/portal"), true);
  assert.equal(sameOrigin("https://evil.example", "https://calls.example.com"), false);
  assert.equal(csrfMatch("abc", "abcd"), false);
  assert.equal(csrfMatch("same-token", "same-token"), true);

  const live = await serve();
  const actions: string[] = [];
  const control: CallControl = {
    beginTakeover() {
      actions.push("begin");
    },
    injectOwnerMulaw(payload) {
      actions.push(`mic:${payload}`);
    },
    handBack() {
      actions.push("hand");
    },
    takeoverBlock: () => null,
  };
  try {
    const auth = await signIn(live);
    const placed = await live.calls.placePersonal({
      to: "+17135551212",
      recipient: "The owner",
      goal: "This is a listen test.",
    });
    assert.equal(placed.httpStatus, 201);
    if (!("id" in placed.body)) throw new Error("expected a call");
    const callId = placed.body.id;
    live.runtime.board.register(callId, control);

    const bareStatus = await new Promise<number>((resolve) => {
      const bare = new WebSocket(`${live.base.replace(/^http/, "ws")}/portal/stream`, {
        headers: { cookie: auth.cookie, host: "calls.example.com" },
      });
      bare.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      bare.on("open", () => resolve(101));
      bare.on("error", () => undefined);
    });
    assert.equal(bareStatus, 403);
    assert.equal(actions.includes("begin"), false);

    const wrongStatus = await new Promise<number>((resolve) => {
      const wrong = new WebSocket(`${live.base.replace(/^http/, "ws")}/portal/stream`, {
        headers: { cookie: auth.cookie, host: "calls.example.com", origin: "https://evil.example" },
      });
      wrong.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      wrong.on("open", () => resolve(101));
      wrong.on("error", () => undefined);
    });
    assert.equal(wrongStatus, 403);

    const bad = await openPortal(live.base, auth.cookie, ORIGIN);
    const forged = await ask(bad, JSON.stringify({ type: "hangup", callId, csrf: "not-the-token" }));
    assert.equal(forged.type, "error");
    bad.close();

    const socket = await openPortal(live.base, auth.cookie, ORIGIN);
    socket.send(Buffer.from([1, 2, 3]));
    const listening = await ask(socket, JSON.stringify({ type: "listen", callId }), "listening");
    assert.equal(listening.type, "listening");
    const taken = await ask(socket, JSON.stringify({ type: "takeover", callId, csrf: auth.csrf }), "takeover");
    assert.equal(taken.type, "takeover");
    socket.send(Buffer.from([9, 8, 7]));
    const frame = Buffer.alloc(160, 7);
    socket.send(frame);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(actions[0], "begin");
    assert.equal(actions.includes(`mic:${frame.toString("base64")}`), true);
    assert.equal(actions.includes("mic:AQID"), false);
    assert.equal(actions.includes(`mic:${Buffer.from([9, 8, 7]).toString("base64")}`), false);

    const other = await openPortal(live.base, auth.cookie, ORIGIN);
    await ask(other, JSON.stringify({ type: "listen", callId }), "listening");
    const occupied = await ask(other, JSON.stringify({ type: "takeover", callId, csrf: auth.csrf }));
    assert.match(String(occupied.message), /another window/);
    other.close();

    socket.close();
    const resumed = await openPortal(live.base, auth.cookie, ORIGIN);
    await ask(resumed, JSON.stringify({ type: "listen", callId }), "listening");
    const again = await ask(resumed, JSON.stringify({ type: "takeover", callId, csrf: auth.csrf }), "takeover");
    assert.equal(again.type, "takeover");
    assert.equal(actions.filter((item) => item === "begin").length, 1);
    const back = await ask(resumed, JSON.stringify({ type: "handback", callId, csrf: auth.csrf }), "handback");
    assert.equal(back.type, "handback");
    assert.equal(actions.includes("hand"), true);

    live.store.updateCall(callId, { transferStatus: "dialing" });
    const duringTransfer = await ask(resumed, JSON.stringify({ type: "takeover", callId, csrf: auth.csrf }), "error");
    assert.match(String(duringTransfer.message), /transfer/);
    live.store.updateCall(callId, { transferStatus: null });

    const hung = await ask(resumed, JSON.stringify({ type: "hangup", callId, csrf: auth.csrf }), "hungup");
    assert.equal(hung.type, "hungup");
    const events = live.store.listEvents(callId).map((event) => event.type);
    assert.equal(events.includes("takeover_start"), true);
    assert.equal(events.includes("handback"), true);
    assert.equal(events.includes("portal_hangup"), true);
    const lines = live.store.listTranscript(callId).filter((line) => line.speaker === "owner").map((line) => line.text);
    assert.equal(lines[0], "The owner took over.");
    assert.equal(lines[1], "The owner handed the call back.");
    assert.match(lines[2] ?? "", /^The owner spoke directly from .+ to .+ CT\.$/);
    assert.equal(lines[3], "The owner hung up.");
    const finished = live.store.getCall(callId);
    assert.equal(finished?.status, "completed");
    resumed.close();
  } finally {
    await live.close();
    live.store.close();
  }
});

test("a hang-up from the portal is recorded as the owner's, and an API hang-up keeps its old reason", async () => {
  const live = await serve();
  try {
    const auth = await signIn(live);
    const placed = await live.calls.placePersonal({ to: "+17135551212", recipient: "GEICO claims", goal: "Ask about the owner's claim." });
    if (!("id" in placed.body)) throw new Error("expected a call");
    const callId = placed.body.id;
    live.store.updateCall(callId, { status: "in_progress", answeredAt: new Date().toISOString() });
    live.store.addTranscript({ callId, speaker: "lead", text: "Please hold for the next agent.", itemId: "u1", createdAt: new Date().toISOString() });
    const socket = await openPortal(live.base, auth.cookie);
    const hung = await ask(socket, JSON.stringify({ type: "hangup", callId, csrf: auth.csrf }), "hungup");
    assert.equal(hung.type, "hungup");
    socket.close();
    const row = live.store.getCall(callId);
    assert.equal(row?.status, "completed");
    assert.equal(row?.hangupReason, "portal");
    const summary = JSON.parse(row?.outcomeSummary ?? "{}") as { summary?: string };
    assert.equal(summary.summary, 'They said: "Please hold for the next agent." The owner ended the call from the portal.');
    assert.equal(row?.outcomeDetail, summary.summary);
    assert.equal(live.store.listEvents(callId).some((event) => event.type === "hangup" && event.detail === "portal_hangup"), true);
    // Twilio's completed status after the hang-up keeps who hung up.
    live.calls.statusUpdate({ callSid: row?.twilioCallSid ?? "", callStatus: "completed" });
    assert.equal(live.store.getCall(callId)?.hangupReason, "portal");

    const other = await live.calls.placePersonal({ to: "+17135551213", recipient: "GEICO claims", goal: "Ask about the owner's claim." });
    if (!("id" in other.body)) throw new Error("expected a call");
    live.store.updateCall(other.body.id, { status: "in_progress", answeredAt: new Date().toISOString() });
    const api = live.calls.hangupCall(other.body.id);
    assert.equal(api.httpStatus, 200);
    const apiRow = live.store.getCall(other.body.id);
    assert.equal(apiRow?.hangupReason, "assistant");
    assert.match(apiRow?.outcomeSummary ?? "", /The assistant ended the call after speaking\./);
  } finally {
    await live.close();
    live.store.close();
  }
});

type Live = Awaited<ReturnType<typeof serve>>;

const VOICEMAIL_MESSAGE = "Hi Kevin, this is Bob, the owner's assistant. Please call the owner back about Friday.";
const VOICEMAIL_AUDIO = Buffer.alloc(160, 0x55).toString("base64");

/** A placed call's real media stream on fake Twilio and xAI sockets, wired to the portal as in production. */
function twilioStream(live: Live, callId: string, resume?: string) {
  const call = live.store.getCall(callId);
  if (!call?.streamToken) throw new Error(`call ${callId} has no stream token`);
  const xai = new FakeSocket();
  const sent: Record<string, unknown>[] = [];
  const twilio = Object.assign(new EventEmitter(), {
    readyState: 1,
    OPEN: 1,
    send: (data: string) => sent.push(JSON.parse(data) as Record<string, unknown>),
    close() {},
  });
  attachTwilioStream(twilio as unknown as WebSocket, {
    store: live.store,
    service: live.calls,
    agent: live.agent,
    env: live.env,
    log: quietLog(),
    openXai: () => xai,
    portal: live.runtime.hub,
    takeover: live.runtime.board,
  });
  const customParameters: Record<string, string> = { callId, token: call.streamToken };
  if (resume) customParameters.resume = resume;
  twilio.emit("message", JSON.stringify({ event: "start", start: { streamSid: "MZ1", customParameters } }));
  xai.emit("open");
  xai.emit("message", JSON.stringify({ type: "session.updated" }));
  return {
    /** What went to Twilio on the stream: media, marks, and clears. */
    sent,
    xai: (event: Record<string, unknown>) => xai.emit("message", JSON.stringify(event)),
    twilio: (message: Record<string, unknown>) => twilio.emit("message", JSON.stringify(message)),
    /** Twilio stops and closes the stream, as it does once the call is gone. */
    end: () => {
      twilio.emit("message", JSON.stringify({ event: "stop" }));
      twilio.emit("close", 1000, Buffer.from("done"));
    },
  };
}

function calleeAudio(samples: Int16Array): Record<string, unknown> {
  return { event: "media", media: { track: "inbound", payload: Buffer.from(encodeMulaw(samples)).toString("base64") } };
}

function hangupEvents(live: Live, callId: string): string[] {
  return live.store
    .listEvents(callId)
    .filter((event) => event.type === "hangup")
    .map((event) => event.detail ?? "");
}

function portalHangups(live: Live, callId: string): number {
  return live.store.listEvents(callId).filter((event) => event.type === "portal_hangup").length;
}

async function placedPersonal(live: Live, extra: Record<string, unknown> = {}): Promise<{ callId: string; sid: string }> {
  const placed = await live.calls.placePersonal({
    to: "+17135551212",
    recipient: "Kevin",
    goal: "Ask Kevin to call the owner back about Friday.",
    ...extra,
  });
  if (!("id" in placed.body)) throw new Error("expected a call");
  return { callId: placed.body.id, sid: live.store.getCall(placed.body.id)?.twilioCallSid ?? "" };
}

/** Call c230a6b1: AMD heard a machine, and after the greeting's quiet the voicemail is going out. */
async function voicemailDrop(live: Live) {
  const { callId, sid } = await placedPersonal(live, {
    voicemail_behavior: "leave_message",
    voicemail_message: VOICEMAIL_MESSAGE,
  });
  live.calls.voiceTwiml({ callId, callSid: sid });
  const stream = twilioStream(live, callId, "listen");
  live.calls.amdStatus({ callSid: sid, answeredBy: "machine_end_other" });
  stream.twilio(calleeAudio(new Int16Array(8 * 3_000)));
  stream.xai({ type: "session.updated" });
  stream.xai({ type: "response.created", response: { id: "r-vm" } });
  stream.xai({ type: "response.output_audio.delta", response_id: "r-vm", item_id: "i-vm", delta: VOICEMAIL_AUDIO });
  assert.equal(live.store.getCall(callId)?.status, "voicemail");
  assert.equal(live.store.listTranscript(callId).some((line) => line.speaker === "assistant" && line.itemId === "voicemail"), true);
  assert.equal(stream.sent.some((message) => message.event === "media"), true, "the voicemail is going out");
  return { callId, sid, stream };
}

test("call c230a6b1: a portal hang-up during the voicemail drop ends the call at once", async () => {
  const live = await serve();
  try {
    const auth = await signIn(live);
    const { callId, sid, stream } = await voicemailDrop(live);
    const socket = await openPortal(live.base, auth.cookie);
    const hung = await ask(socket, JSON.stringify({ type: "hangup", callId, csrf: auth.csrf }));
    assert.equal(hung.type, "hungup");
    assert.deepEqual(live.telephony.hangups, [sid]);
    // Twilio drops the voicemail audio it still holds, and nothing more goes out.
    assert.equal(stream.sent.at(-1)?.event, "clear");
    // The owner pressed Hang up twice. The second press finds the call over.
    const again = await ask(socket, JSON.stringify({ type: "hangup", callId, csrf: auth.csrf }));
    socket.close();
    assert.deepEqual(again, { type: "error", message: "That call already ended." });
    const sentAtHangup = stream.sent.length;
    stream.xai({ type: "response.output_audio.delta", response_id: "r-vm", item_id: "i-vm", delta: VOICEMAIL_AUDIO });
    stream.xai({ type: "response.done", response: { id: "r-vm" } });
    stream.twilio({ event: "mark", mark: { name: "drain" } });
    stream.end();
    assert.equal(stream.sent.length, sentAtHangup);
    live.calls.statusUpdate({ callSid: sid, callStatus: "completed", callDuration: "12" });

    const row = live.store.getCall(callId);
    assert.equal(row?.status, "voicemail");
    assert.equal(row?.outcome, "voicemail");
    assert.equal(row?.hangupReason, "portal");
    assert.deepEqual(hangupEvents(live, callId), ["portal_hangup"]);
    assert.equal(portalHangups(live, callId), 1);
    const summary = JSON.parse(row?.outcomeSummary ?? "{}") as { result?: string; summary?: string };
    assert.equal(summary.summary, "Reached voicemail. The owner hung up before the voicemail finished.");
    assert.equal(summary.result, "not_achieved");
    assert.deepEqual(live.telephony.hangups, [sid]);
  } finally {
    await live.close();
    live.store.close();
  }
});

test("an API hang-up during the voicemail drop ends it at once and keeps the API's reason", async () => {
  const live = await serve();
  try {
    const { callId, sid, stream } = await voicemailDrop(live);
    const result = live.calls.hangupCall(callId);
    assert.equal(result.httpStatus, 200);
    assert.deepEqual(live.telephony.hangups, [sid]);
    stream.xai({ type: "response.done", response: { id: "r-vm" } });
    stream.twilio({ event: "mark", mark: { name: "drain" } });
    stream.end();
    const row = live.store.getCall(callId);
    assert.equal(row?.status, "voicemail");
    assert.equal(row?.outcome, "voicemail");
    assert.equal(row?.hangupReason, "assistant");
    assert.deepEqual(hangupEvents(live, callId), ["hangup_requested"]);
    const summary = JSON.parse(row?.outcomeSummary ?? "{}") as { summary?: string };
    assert.equal(summary.summary, "Reached voicemail. The assistant hung up before the voicemail finished.");
  } finally {
    await live.close();
    live.store.close();
  }
});

test("a late Twilio status during the voicemail drop does not take the hang-up's reason", async () => {
  const live = await serve();
  try {
    const { callId, sid, stream } = await voicemailDrop(live);
    // An answered status that lands after AMD's verdict writes a hangupReason while the voicemail still plays.
    live.calls.statusUpdate({ callSid: sid, callStatus: "in-progress" });
    assert.equal(live.calls.hangupCall(callId, "portal_hangup").httpStatus, 200);
    stream.end();
    const row = live.store.getCall(callId);
    assert.equal(row?.hangupReason, "portal");
    assert.deepEqual(hangupEvents(live, callId), ["portal_hangup"]);
    const summary = JSON.parse(row?.outcomeSummary ?? "{}") as { summary?: string };
    assert.equal(summary.summary, "Reached voicemail. The owner hung up before the voicemail finished.");
  } finally {
    await live.close();
    live.store.close();
  }
});

test("a portal hang-up while a call screener decides ends the call, and no one picked up", async () => {
  const live = await serve();
  try {
    const auth = await signIn(live);
    const { callId, sid } = await placedPersonal(live, {
      voicemail_behavior: "leave_message",
      voicemail_message: VOICEMAIL_MESSAGE,
    });
    live.calls.voiceTwiml({ callId, callSid: sid });
    const stream = twilioStream(live, callId, "listen");
    // AMD takes the screener's recording for a machine, then its prompt keeps the call live.
    live.calls.amdStatus({ callSid: sid, answeredBy: "machine_end_other" });
    stream.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "screen-1", transcript: SCREENING_PROMPT });
    assert.equal(live.store.getCall(callId)?.status, "in_progress");
    assert.equal(live.store.listEvents(callId).some((event) => event.type === "screener_reply_sent"), true);

    const socket = await openPortal(live.base, auth.cookie);
    const hung = await ask(socket, JSON.stringify({ type: "hangup", callId, csrf: auth.csrf }));
    socket.close();
    assert.equal(hung.type, "hungup");
    assert.deepEqual(live.telephony.hangups, [sid]);
    assert.equal(stream.sent.at(-1)?.event, "clear");
    stream.end();
    live.calls.statusUpdate({ callSid: sid, callStatus: "completed", callDuration: "20" });

    const row = live.store.getCall(callId);
    assert.equal(row?.hangupReason, "portal");
    assert.deepEqual(hangupEvents(live, callId), ["portal_hangup"]);
    assert.equal(row?.outcome, "screened_no_answer");
    assert.match(row?.outcomeSummary ?? "", /A call screener answered/);
    assert.doesNotMatch(row?.outcomeSummary ?? "", /left the requested message/);
  } finally {
    await live.close();
    live.store.close();
  }
});

test("a portal hang-up while the voicemail goes out after a call screener never says a message was left", async () => {
  const live = await serve();
  try {
    const auth = await signIn(live);
    const { callId, sid } = await placedPersonal(live, {
      voicemail_behavior: "leave_message",
      voicemail_message: VOICEMAIL_MESSAGE,
    });
    live.calls.voiceTwiml({ callId, callSid: sid });
    const stream = twilioStream(live, callId, "listen");
    stream.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "screen-1", transcript: SCREENING_PROMPT });
    stream.xai({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "greeting-1",
      transcript: "You've reached the voicemail of Kevin. Please record your message at the tone.",
    });
    stream.twilio(calleeAudio(toneSamples(440, 200)));
    stream.twilio(calleeAudio(new Int16Array(8 * 800)));
    stream.xai({ type: "session.updated" });
    stream.xai({ type: "response.created", response: { id: "r-vm" } });
    stream.xai({ type: "response.output_audio.delta", response_id: "r-vm", item_id: "i-vm", delta: VOICEMAIL_AUDIO });
    assert.equal(live.store.getCall(callId)?.screenerResult, "screened_voicemail");
    assert.equal(live.store.listTranscript(callId).some((line) => line.speaker === "assistant" && line.itemId === "voicemail"), true);

    const socket = await openPortal(live.base, auth.cookie);
    const hung = await ask(socket, JSON.stringify({ type: "hangup", callId, csrf: auth.csrf }));
    socket.close();
    assert.equal(hung.type, "hungup");
    assert.deepEqual(live.telephony.hangups, [sid]);
    stream.end();
    live.calls.statusUpdate({ callSid: sid, callStatus: "completed", callDuration: "30" });

    const row = live.store.getCall(callId);
    assert.equal(row?.status, "screened");
    assert.equal(row?.outcome, "screened_voicemail");
    assert.equal(row?.hangupReason, "portal");
    assert.deepEqual(hangupEvents(live, callId), ["portal_hangup"]);
    const summary = JSON.parse(row?.outcomeSummary ?? "{}") as { summary?: string };
    assert.equal(summary.summary, "A call screener answered, then the call went to voicemail. The owner hung up before the voicemail finished.");
  } finally {
    await live.close();
    live.store.close();
  }
});

test("a portal hang-up while a phone tree has the call on hold ends it at once", async () => {
  const live = await serve();
  try {
    const auth = await signIn(live);
    const { callId, sid } = await placedPersonal(live, { recipient: "GEICO claims", goal: "Ask about the owner's claim.", call_mode: "phone_tree" });
    live.calls.voiceTwiml({ callId, callSid: sid, answeredBy: "" });
    const stream = twilioStream(live, callId);
    stream.xai({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "ivr-1",
      transcript: "Please continue to hold. Your call is important to us.",
    });
    assert.equal(live.store.listEvents(callId).some((event) => event.type === "hold"), true);

    const socket = await openPortal(live.base, auth.cookie);
    const hung = await ask(socket, JSON.stringify({ type: "hangup", callId, csrf: auth.csrf }));
    assert.equal(hung.type, "hungup");
    assert.deepEqual(live.telephony.hangups, [sid]);
    stream.end();
    // Its status now reads completed. A second press still says the call ended, and changes nothing.
    const again = await ask(socket, JSON.stringify({ type: "hangup", callId, csrf: auth.csrf }));
    socket.close();
    assert.deepEqual(again, { type: "error", message: "That call already ended." });

    const row = live.store.getCall(callId);
    assert.equal(row?.status, "completed");
    assert.equal(row?.hangupReason, "portal");
    assert.deepEqual(hangupEvents(live, callId), ["portal_hangup"]);
    assert.equal(portalHangups(live, callId), 1);
    assert.deepEqual(live.telephony.hangups, [sid]);
  } finally {
    await live.close();
    live.store.close();
  }
});

test("a portal hang-up while the owner holds the call ends it at once", async () => {
  const live = await serve();
  try {
    const auth = await signIn(live);
    const { callId, sid } = await placedPersonal(live);
    live.calls.voiceTwiml({ callId, callSid: sid, answeredBy: "human" });
    const stream = twilioStream(live, callId);
    const socket = await openPortal(live.base, auth.cookie);
    await ask(socket, JSON.stringify({ type: "listen", callId }), "listening");
    await ask(socket, JSON.stringify({ type: "takeover", callId, csrf: auth.csrf }), "takeover");
    const hung = await ask(socket, JSON.stringify({ type: "hangup", callId, csrf: auth.csrf }), "hungup");
    socket.close();
    assert.equal(hung.type, "hungup");
    assert.deepEqual(live.telephony.hangups, [sid]);
    stream.end();

    const row = live.store.getCall(callId);
    assert.equal(row?.status, "completed");
    assert.equal(row?.hangupReason, "portal");
    assert.deepEqual(hangupEvents(live, callId), ["portal_hangup"]);
    const events = live.store.listEvents(callId).map((event) => event.type);
    assert.equal(events.includes("takeover_start"), true);
    assert.equal(events.includes("takeover_end"), true);
  } finally {
    await live.close();
    live.store.close();
  }
});

test("a portal hang-up while a transfer dials ends the call, though no stream is up", async () => {
  const live = await serve();
  try {
    const auth = await signIn(live);
    const { callId, sid } = await placedPersonal(live);
    live.calls.voiceTwiml({ callId, callSid: sid, answeredBy: "human" });
    const stream = twilioStream(live, callId);
    // The transfer's dial replaces the stream. The lead is still on the line.
    live.store.updateCall(callId, { transferStatus: "dialing" });
    stream.end();
    assert.equal(live.store.getCall(callId)?.endedAt, null);

    const socket = await openPortal(live.base, auth.cookie);
    const hung = await ask(socket, JSON.stringify({ type: "hangup", callId, csrf: auth.csrf }));
    socket.close();
    assert.equal(hung.type, "hungup");
    assert.deepEqual(live.telephony.hangups, [sid]);
    const row = live.store.getCall(callId);
    assert.equal(row?.hangupReason, "portal");
    assert.deepEqual(hangupEvents(live, callId), ["portal_hangup"]);
  } finally {
    await live.close();
    live.store.close();
  }
});

test("a hang-up after the voicemail drop ended changes nothing, and the portal says the call already ended", async () => {
  const live = await serve();
  try {
    const auth = await signIn(live);
    const { callId, sid, stream } = await voicemailDrop(live);
    stream.xai({ type: "response.done", response: { id: "r-vm" } });
    stream.twilio({ event: "mark", mark: { name: "drain" } });
    assert.deepEqual(hangupEvents(live, callId), ["playback_drained"]);
    assert.deepEqual(live.telephony.hangups, [sid]);
    const ended = live.store.getCall(callId);

    const socket = await openPortal(live.base, auth.cookie);
    const reply = await ask(socket, JSON.stringify({ type: "hangup", callId, csrf: auth.csrf }));
    socket.close();
    assert.deepEqual(reply, { type: "error", message: "That call already ended." });
    const api = live.calls.hangupCall(callId);
    assert.equal(api.httpStatus, 409);
    assert.equal((api.body as { code?: string }).code, "CALL_ENDED");

    assert.deepEqual(live.telephony.hangups, [sid]);
    assert.deepEqual(hangupEvents(live, callId), ["playback_drained"]);
    assert.equal(portalHangups(live, callId), 0);
    assert.equal(live.store.listTranscript(callId).some((line) => line.speaker === "owner"), false);
    assert.deepEqual(live.store.getCall(callId), ended);
    stream.end();
  } finally {
    await live.close();
    live.store.close();
  }
});

test("a hang-up after Twilio said the voicemail drop's call completed changes nothing", async () => {
  const live = await serve();
  try {
    const { callId, sid, stream } = await voicemailDrop(live);
    // The machine hung up mid-message. Twilio's status comes before its stream closes.
    live.calls.statusUpdate({ callSid: sid, callStatus: "completed", callDuration: "9" });
    const ended = live.store.getCall(callId);
    assert.ok(ended?.endedAt, "Twilio's completed status ends the call");

    const result = live.calls.hangupCall(callId, "portal_hangup");
    assert.equal(result.httpStatus, 409);
    assert.equal((result.body as { code?: string }).code, "CALL_ENDED");
    assert.deepEqual(live.telephony.hangups, []);
    assert.deepEqual(hangupEvents(live, callId), []);
    assert.deepEqual(live.store.getCall(callId), ended);
    stream.end();
  } finally {
    await live.close();
    live.store.close();
  }
});

test("playback stats a page sends are added up and written on the call when the listen stops", async () => {
  const live = await serve();
  try {
    const auth = await signIn(live);
    const placed = await live.calls.placePersonal({ to: "+17135551212", recipient: "The owner", goal: "This is a listen test." });
    if (!("id" in placed.body)) throw new Error("expected a call");
    const callId = placed.body.id;
    const socket = await openPortal(live.base, auth.cookie);
    await ask(socket, JSON.stringify({ type: "listen", callId }), "listening");
    socket.send(JSON.stringify({ type: "listen_stats", callId, trimmedMs: 80, clears: 1 }));
    socket.send(JSON.stringify({ type: "listen_stats", callId, trimmedMs: "lots", clears: 1 }));
    socket.send(JSON.stringify({ type: "listen_stats", callId: "another-call", trimmedMs: 500, clears: 5 }));
    socket.send(JSON.stringify({ type: "listen_stats", callId, trimmedMs: 20, clears: 0 }));
    socket.send(JSON.stringify({ type: "unlisten" }));
    let events: string[] = [];
    for (let attempt = 0; attempt < 40; attempt += 1) {
      events = live.store
        .listEvents(callId)
        .filter((event) => event.type.startsWith("portal_"))
        .map((event) => `${event.type} ${(event.detail ?? "").replace(/^listener=[0-9a-f]+ ?/, "")}`.trim());
      if (events.includes("portal_listen_stop")) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    socket.close();
    assert.deepEqual(events, ["portal_listen_start", "portal_listen_stats trimmedMs=100 clears=1", "portal_listen_stop"]);
  } finally {
    await live.close();
    live.store.close();
  }
});

function nextJson(socket: WebSocket, type?: string): Promise<{ type?: string; message?: string }> {
  return new Promise((resolve, reject) => {
    const onMessage = (data: WebSocket.RawData, isBinary: boolean) => {
      if (isBinary) return;
      const message = JSON.parse(data.toString()) as { type?: string; message?: string };
      if (message.type === "calls") return;
      if (type && message.type !== type) return;
      socket.off("message", onMessage);
      resolve(message);
    };
    socket.on("message", onMessage);
    socket.on("error", reject);
  });
}

function ask(socket: WebSocket, payload: string, type?: string): Promise<{ type?: string; message?: string }> {
  const pending = nextJson(socket, type);
  socket.send(payload);
  return pending;
}

function bootSession(extra: Partial<ConstructorParameters<typeof VoiceSession>[0]> = {}) {
  const xai = new FakeSocket();
  const twilio: string[] = [];
  const session = new VoiceSession({
    callId: "call-1",
    lead,
    agent,
    xaiBaseUrl: "wss://api.x.ai/v1/realtime",
    openXai: () => xai,
    maxCallSeconds: 120,
    log: quietLog(),
    onUserLine: () => {},
    onAssistantLine: () => {},
    onSystemLine: () => {},
    onOptOut: () => {},
    onTool: () => {},
    onHangup: () => {},
    ...extra,
  });
  session.twilioSend = (payload) => twilio.push(payload);
  session.onTwilioMessage(JSON.stringify({ event: "start", start: { streamSid: "MZ1" }, streamSid: "MZ1" }));
  return { session, xai, twilio };
}

test("takeover is refused for voicemail and screening, and hand-back keeps manual turns", () => {
  const voicemail = bootSession({ mode: "voicemail" });
  assert.equal(voicemail.session.takeoverBlock(), "voicemail");
  const board = new TakeoverBoard({
    onStart: () => {},
    onHandback: () => {},
    onOwnerAudio: () => {},
    transferActive: () => false,
    notify: () => {},
  });
  board.register("vm", {
    beginTakeover() {},
    injectOwnerMulaw() {},
    handBack() {},
    takeoverBlock: () => voicemail.session.takeoverBlock(),
  });
  assert.match(String((board.takeover({ callId: "vm", listenerId: "a", sessionId: "s" }) as { error?: string }).error), /voicemail/);

  const screening = bootSession({
    mailbox: { liveAgent: agent, voicemailAgent: agent },
  });
  screening.session.start();
  assert.equal(screening.session.takeoverBlock(), "screening");
  board.register("screen", {
    beginTakeover() {},
    injectOwnerMulaw() {},
    handBack() {},
    takeoverBlock: () => screening.session.takeoverBlock(),
  });
  assert.match(
    String((board.takeover({ callId: "screen", listenerId: "b", sessionId: "s2" }) as { error?: string }).error),
    /screener/,
  );
  screening.session.beginOwnerTakeover();
  screening.session.handBackToAssistant();
  const updates = screening.xai.sent.filter((event) => event.type === "session.update");
  const last = updates[updates.length - 1];
  assert.equal((last?.session as { turn_detection?: unknown }).turn_detection, null);
  screening.session.stop("test");
  voicemail.session.stop("test");
});

test("wrap-up waits until hand-back, tools are ignored, and caller speech is committed", async () => {
  const events: string[] = [];
  const { session, xai } = bootSession({ maxCallSeconds: 61, onEvent: (type) => events.push(type) });
  try {
    session.start();
    xai.emit("open");
    xai.emit("message", JSON.stringify({ type: "session.updated" }));
    session.beginOwnerTakeover();
    const beforeWrap = xai.sent.length;
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal(xai.sent.slice(beforeWrap).some((event) => event.type === "response.create"), false);
    session.handBackToAssistant();
    assert.equal(
      xai.sent.slice(beforeWrap).some((event) => JSON.stringify(event).includes("About one minute is left")),
      true,
    );

    session.beginOwnerTakeover();
    const beforeTool = xai.sent.length;
    xai.emit(
      "message",
      JSON.stringify({
        type: "response.function_call_arguments.done",
        name: "end_call",
        call_id: "tool-1",
        arguments: "{}",
      }),
    );
    assert.equal(events.includes("tool_ignored_takeover"), true);
    const ignored = xai.sent.slice(beforeTool);
    assert.equal(ignored.length, 1);
    assert.equal(JSON.stringify(ignored[0]).includes("owner_on_call"), true);

    const loud = Buffer.alloc(160, mulawEncodeSample(20000)).toString("base64");
    const quiet = Buffer.alloc(160, mulawEncodeSample(0)).toString("base64");
    const beforeAudio = xai.sent.length;
    for (let i = 0; i < 75; i += 1) {
      session.onTwilioMessage(JSON.stringify({ event: "media", media: { track: "inbound", payload: loud } }));
    }
    for (let i = 0; i < 20; i += 1) {
      session.onTwilioMessage(JSON.stringify({ event: "media", media: { track: "inbound", payload: quiet } }));
    }
    const added = xai.sent.slice(beforeAudio);
    assert.equal(added.filter((event) => event.type === "input_audio_buffer.commit").length, 1);
    assert.equal(added.some((event) => event.type === "response.create"), false);
  } finally {
    session.stop("test");
  }
});

test("a transfer that arms during takeover ends the hold and stops owner audio", () => {
  const notes: string[] = [];
  const board = new TakeoverBoard({
    onStart: () => {},
    onHandback: (_callId, _listenerId, reason) => notes.push(reason),
    onOwnerAudio: () => {},
    transferActive: () => false,
    notify: () => {},
  });
  const { session, xai, twilio } = bootSession({
    onTransfer: () => ({ ok: true, announcement: "Connecting you now.", message: "ok" }),
    executeTransfer: async () => ({ ok: true, message: "ok" }),
    onTakeoverBlocked: () => board.forceEnd("call-1", "transfer"),
  });
  const control: CallControl = {
    beginTakeover: () => session.beginOwnerTakeover(),
    injectOwnerMulaw: (payload) => session.injectOwnerMulaw(payload),
    handBack: () => session.handBackToAssistant(),
    takeoverBlock: () => session.takeoverBlock(),
  };
  board.register("call-1", control);
  session.start();
  xai.emit("open");
  xai.emit("message", JSON.stringify({ type: "session.updated" }));
  xai.emit("message", JSON.stringify({ type: "response.done" }));
  xai.emit(
    "message",
    JSON.stringify({
      type: "response.function_call_arguments.done",
      name: "transfer_to_human",
      call_id: "tool-9",
      arguments: "{}",
    }),
  );
  assert.equal(board.takeover({ callId: "call-1", listenerId: "ear", sessionId: "owner" }).ok, true);
  xai.emit("message", JSON.stringify({ type: "response.done" }));
  xai.emit("message", JSON.stringify({ type: "response.done" }));
  assert.equal(notes.includes("transfer"), true);
  const before = twilio.length;
  session.injectOwnerMulaw(Buffer.alloc(160, 9).toString("base64"));
  assert.equal(twilio.length, before);
  session.stop("test");
});

test("an opt-out during takeover records DNC and says goodbye only after hand-back", () => {
  const notices: string[] = [];
  const opted: string[] = [];
  const hung: string[] = [];
  const { session, xai, twilio } = bootSession({
    onOptOut: (reason) => opted.push(reason),
    onPortalNotice: (text) => notices.push(text),
    onHangup: (reason) => hung.push(reason),
  });
  session.start();
  xai.emit("open");
  xai.emit("message", JSON.stringify({ type: "session.updated" }));
  xai.emit("message", JSON.stringify({ type: "response.done" }));
  session.beginOwnerTakeover();
  const before = xai.sent.length;
  xai.emit(
    "message",
    JSON.stringify({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item-1",
      transcript: "Stop calling, please.",
    }),
  );
  assert.deepEqual(opted, ["Caller asked to stop."]);
  assert.deepEqual(notices, ["The caller may have asked not to be called again. It was recorded for DNC."]);
  assert.deepEqual(hung, []);
  const during = xai.sent.slice(before);
  assert.equal(during.some((event) => JSON.stringify(event).includes("will not call again")), false);
  const view = session as unknown as {
    hangupTimer: { _idleTimeout?: number } | null;
    state: { phase: string; hangupAfterPlayback: boolean; optOut: boolean };
  };
  assert.equal(view.hangupTimer, null);
  assert.equal(view.state.optOut, true);
  assert.notEqual(view.state.phase, "goodbye");
  assert.equal(view.state.hangupAfterPlayback, false);
  const beforeTwilio = twilio.length;
  session.injectOwnerMulaw(Buffer.alloc(160, 9).toString("base64"));
  assert.ok(twilio.length > beforeTwilio);

  const marked = xai.sent.length;
  session.handBackToAssistant();
  const handed = xai.sent.slice(marked);
  assert.equal(handed.some((event) => event.type === "response.cancel"), false);
  assert.ok(handed.some((event) => event.type === "session.update"));
  assert.equal(handed.some((event) => JSON.stringify(event).includes(OWNER_HANDOFF_TEXT)), false);
  assert.equal(handed.some((event) => JSON.stringify(event).includes("will not call again")), true);
  assert.equal(view.state.phase, "goodbye");
  assert.equal(view.state.hangupAfterPlayback, true);
  assert.equal((view.hangupTimer as { _idleTimeout?: number } | null)?._idleTimeout, 90_000);
  assert.deepEqual(hung, []);
  session.stop("test");
  assert.deepEqual(hung, []);
});

test("an opt_out tool call during takeover records DNC and says goodbye only after hand-back", () => {
  const notices: string[] = [];
  const opted: string[] = [];
  const { session, xai } = bootSession({
    onOptOut: (reason) => opted.push(reason),
    onPortalNotice: (text) => notices.push(text),
  });
  session.start();
  xai.emit("open");
  xai.emit("message", JSON.stringify({ type: "session.updated" }));
  xai.emit("message", JSON.stringify({ type: "response.done" }));
  session.beginOwnerTakeover();
  const before = xai.sent.length;
  xai.emit(
    "message",
    JSON.stringify({
      type: "response.function_call_arguments.done",
      name: "opt_out",
      call_id: "tool-opt",
      arguments: JSON.stringify({ reason: "They asked to stop." }),
    }),
  );
  assert.deepEqual(opted, ["They asked to stop."]);
  assert.deepEqual(notices, ["The caller may have asked not to be called again. It was recorded for DNC."]);
  const during = xai.sent.slice(before);
  assert.equal(during.some((event) => JSON.stringify(event).includes("will not call again")), false);
  assert.equal(
    during.some((event) => {
      const item = event.item as { call_id?: string; output?: string } | undefined;
      return item?.call_id === "tool-opt" && item.output === JSON.stringify({ ok: true, removed: true });
    }),
    true,
  );
  const view = session as unknown as {
    hangupTimer: { _idleTimeout?: number } | null;
    state: { phase: string; hangupAfterPlayback: boolean; goodbyeSent: boolean; optOut: boolean };
  };
  assert.equal(view.hangupTimer, null);
  assert.equal(view.state.optOut, true);
  assert.notEqual(view.state.phase, "goodbye");
  session.handBackToAssistant();
  assert.equal(xai.sent.slice(before).some((event) => JSON.stringify(event).includes("will not call again")), true);
  assert.equal(view.state.phase, "goodbye");
  assert.equal((view.hangupTimer as { _idleTimeout?: number } | null)?._idleTimeout, 90_000);
  session.stop("test");
});

test("an end_call during takeover does not hang up after the next assistant playback", () => {
  const hung: string[] = [];
  const { session, xai } = bootSession({ onHangup: (reason) => hung.push(reason) });
  session.start();
  xai.emit("open");
  xai.emit("message", JSON.stringify({ type: "session.updated" }));
  xai.emit("message", JSON.stringify({ type: "response.done" }));
  session.beginOwnerTakeover();
  const view = session as unknown as {
    hangupTimer: { _idleTimeout?: number } | null;
    state: { phase: string; hangupAfterPlayback: boolean; goodbyeSent: boolean; optOut: boolean };
  };
  const before = {
    phase: view.state.phase,
    hangupAfterPlayback: view.state.hangupAfterPlayback,
    goodbyeSent: view.state.goodbyeSent,
  };
  xai.emit(
    "message",
    JSON.stringify({
      type: "response.function_call_arguments.done",
      name: "end_call",
      call_id: "tool-end",
      arguments: "{}",
    }),
  );
  assert.equal(view.state.phase, before.phase);
  assert.equal(view.state.hangupAfterPlayback, before.hangupAfterPlayback);
  assert.equal(view.state.goodbyeSent, before.goodbyeSent);
  assert.equal(view.state.optOut, false);
  assert.equal(view.hangupTimer, null);
  session.handBackToAssistant();
  xai.emit("message", JSON.stringify({ type: "response.created" }));
  xai.emit("message", JSON.stringify({ type: "response.output_audio.delta", delta: "AQIDBA==" }));
  xai.emit("message", JSON.stringify({ type: "response.done" }));
  assert.deepEqual(hung, []);
  assert.equal(view.hangupTimer, null);
  session.stop("test");
});

test("a phrase opt-out after hand-back is still detected when takeover recorded no DNC", () => {
  const opted: string[] = [];
  const { session, xai } = bootSession({ onOptOut: (reason) => opted.push(reason) });
  session.start();
  xai.emit("open");
  xai.emit("message", JSON.stringify({ type: "session.updated" }));
  xai.emit("message", JSON.stringify({ type: "response.done" }));
  session.beginOwnerTakeover();
  xai.emit(
    "message",
    JSON.stringify({
      type: "response.function_call_arguments.done",
      name: "end_call",
      call_id: "tool-end",
      arguments: "{}",
    }),
  );
  session.handBackToAssistant();
  xai.emit(
    "message",
    JSON.stringify({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item-2",
      transcript: "Stop calling, please.",
    }),
  );
  assert.deepEqual(opted, ["Caller asked to stop."]);
  const view = session as unknown as { state: { optOut: boolean; phase: string } };
  assert.equal(view.state.optOut, true);
  assert.equal(view.state.phase, "goodbye");
  session.stop("test");
});

test("choppy caller speech during takeover commits once, and steady noise does not", () => {
  const { session, xai } = bootSession();
  session.start();
  xai.emit("open");
  xai.emit("message", JSON.stringify({ type: "session.updated" }));
  session.beginOwnerTakeover();
  const loud = Buffer.alloc(160, mulawEncodeSample(20000)).toString("base64");
  const quiet = Buffer.alloc(160, mulawEncodeSample(0)).toString("base64");
  const send = (payload: string, frames: number) => {
    for (let i = 0; i < frames; i += 1) {
      session.onTwilioMessage(JSON.stringify({ event: "media", media: { track: "inbound", payload } }));
    }
  };
  const before = xai.sent.length;
  for (let i = 0; i < 6; i += 1) {
    send(loud, 12);
    send(quiet, 3);
  }
  send(loud, 10);
  send(quiet, 25);
  assert.equal(xai.sent.slice(before).filter((event) => event.type === "input_audio_buffer.commit").length, 1);

  session.handBackToAssistant();
  session.beginOwnerTakeover();
  const noiseAt = xai.sent.length;
  send(loud, 200);
  assert.equal(xai.sent.slice(noiseAt).filter((event) => event.type === "input_audio_buffer.commit").length, 0);
  session.stop("test");
});

test("closing the stream tells the holder the takeover ended", () => {
  const notes: string[] = [];
  const board = new TakeoverBoard({
    onStart: () => {},
    onHandback: (_callId, _listenerId, reason) => notes.push(`hook:${reason}`),
    onOwnerAudio: () => {},
    transferActive: () => false,
    notify: (_callId, message) => notes.push(`note:${(message as { reason?: string }).reason}`),
  });
  const control: CallControl = {
    beginTakeover() {},
    injectOwnerMulaw() {},
    handBack() {},
    takeoverBlock: () => null,
  };
  board.register("call-1", control);
  assert.equal(board.takeover({ callId: "call-1", listenerId: "ear", sessionId: "owner" }).ok, true);
  board.unregister("call-1", control);
  assert.equal(notes.includes("hook:ended"), true);
  assert.equal(notes.includes("note:ended"), true);
});

test("logout closes that session's portal sockets", async () => {
  const live = await serve();
  try {
    const { cookie } = await signIn(live);
    const socket = await openPortal(live.base, cookie);
    const closed = new Promise<number>((resolve) => {
      socket.on("close", (code) => resolve(code));
    });
    const denied = await live.request("/portal/logout", { method: "POST", headers: { cookie } });
    assert.equal(denied.status, 403);
    assert.equal(socket.readyState, WebSocket.OPEN);
    const response = await live.request("/portal/logout", {
      method: "POST",
      headers: { cookie, origin: ORIGIN },
    });
    assert.equal(response.status, 200);
    assert.equal(await closed, 4401);
  } finally {
    await live.close();
    live.store.close();
  }
});
