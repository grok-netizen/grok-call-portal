import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { WebSocket } from "ws";
import { MAX_LISTENERS_PER_CALL, PortalHub, readListenStats, type PortalSender } from "../src/portal/bridge.js";
import { createPortalRuntime } from "../src/portal/routes.js";
import { attachTwilioStream } from "../src/voice/media-stream.js";
import { VoiceSession, type JsonSocket } from "../src/voice/session.js";
import { harness, quietLog, testAgent, testEnv } from "./helpers.js";

function sender(audio: Buffer[], json: unknown[] = []): PortalSender {
  return {
    sendAudio(frame) {
      audio.push(Buffer.from(frame));
    },
    sendJson(message) {
      json.push(message);
    },
  };
}

test("two listeners hear both sides, a third drop stops only that listener, and a fifth is refused", () => {
  const events: string[] = [];
  const hub = new PortalHub({
    onListen: (callId, listenerId) => events.push(`start ${callId} ${listenerId}`),
    onStop: (callId, listenerId) => events.push(`stop ${callId} ${listenerId}`),
  });
  const first: Buffer[] = [];
  const second: Buffer[] = [];
  hub.addListener("a", sender(first));
  hub.addListener("b", sender(second));
  hub.pushAudio("call-1", 0, Buffer.from([1, 2, 3]).toString("base64"));
  assert.equal(first.length, 0);
  assert.equal(hub.listen("a", "call-1").ok, true);
  assert.equal(hub.listen("b", "call-1").ok, true);
  hub.pushAudio("call-1", 0, Buffer.from([1, 2, 3]).toString("base64"));
  hub.pushAudio("call-1", 1, Buffer.from([4]).toString("base64"));
  assert.equal(first.length, 2);
  assert.equal(second.length, 2);
  assert.equal(first[0]?.[0], 0);
  assert.equal(first[1]?.[0], 1);
  assert.equal(first[0]?.length, 4);
  hub.removeListener("b");
  hub.pushAudio("call-1", 0, Buffer.from([9]).toString("base64"));
  assert.equal(second.length, 2);
  assert.equal(first.length, 3);
  for (let i = 0; i < MAX_LISTENERS_PER_CALL - 1; i += 1) {
    hub.addListener(`extra-${i}`, sender([]));
    assert.equal(hub.listen(`extra-${i}`, "call-1").ok, true);
  }
  hub.addListener("full", sender([]));
  const refused = hub.listen("full", "call-1");
  assert.equal(refused.ok, false);
  assert.match(events.join("\n"), /start call-1 a/);
  assert.match(events.join("\n"), /stop call-1 b/);
});

test("audio and messages can go to only one listener on the call, or to all but one", () => {
  const hub = new PortalHub({ onListen: () => {}, onStop: () => {} });
  const holder: Buffer[] = [];
  const other: Buffer[] = [];
  const elsewhere: Buffer[] = [];
  const holderJson: unknown[] = [];
  const otherJson: unknown[] = [];
  hub.addListener("holder", sender(holder, holderJson));
  hub.addListener("other", sender(other, otherJson));
  hub.addListener("elsewhere", sender(elsewhere));
  assert.equal(hub.listen("holder", "call-1").ok, true);
  assert.equal(hub.listen("other", "call-1").ok, true);
  assert.equal(hub.listen("elsewhere", "call-2").ok, true);
  hub.pushAudio("call-1", 2, Buffer.from([5]).toString("base64"), { only: "holder" });
  hub.pushAudio("call-1", 1, Buffer.from([6]).toString("base64"), { except: "holder" });
  hub.pushAudio("call-1", 0, Buffer.from([7]).toString("base64"));
  // A listener on another call is never picked, even by name.
  hub.pushAudio("call-1", 2, Buffer.from([8]).toString("base64"), { only: "elsewhere" });
  hub.pushJson("call-1", { type: "clip_clear", callId: "call-1" }, { only: "holder" });
  assert.deepEqual(
    holder.map((frame) => [...frame]),
    [
      [2, 5],
      [0, 7],
    ],
  );
  assert.deepEqual(
    other.map((frame) => [...frame]),
    [
      [1, 6],
      [0, 7],
    ],
  );
  assert.deepEqual(elsewhere, []);
  assert.deepEqual(holderJson, [{ type: "clip_clear", callId: "call-1" }]);
  assert.deepEqual(otherJson, []);
});

test("frames skipped for a backed-up listener are counted and reported when that listen stops", () => {
  const events: string[] = [];
  const hub = new PortalHub({
    onListen: () => {},
    onStop: (callId, listenerId) => events.push(`stop ${callId} ${listenerId}`),
    onAudioDropped: (callId, listenerId, frames) => events.push(`dropped ${callId} ${listenerId} ${frames}`),
  });
  const slowAudio: Buffer[] = [];
  const fastAudio: Buffer[] = [];
  let backlog = 300 * 1024;
  hub.addListener("slow", {
    ...sender(slowAudio),
    get bufferedAmount() {
      return backlog;
    },
  });
  hub.addListener("fast", sender(fastAudio));
  assert.equal(hub.listen("slow", "call-1").ok, true);
  assert.equal(hub.listen("fast", "call-1").ok, true);
  for (let i = 0; i < 3; i += 1) hub.pushAudio("call-1", 0, Buffer.from([i]).toString("base64"));
  backlog = 0;
  hub.pushAudio("call-1", 1, Buffer.from([7]).toString("base64"));
  assert.equal(slowAudio.length, 1);
  assert.equal(fastAudio.length, 4);
  hub.unlisten("slow");
  hub.unlisten("fast");
  assert.deepEqual(events, ["dropped call-1 slow 3", "stop call-1 slow", "stop call-1 fast"]);

  events.length = 0;
  assert.equal(hub.listen("slow", "call-1").ok, true);
  hub.pushAudio("call-1", 0, Buffer.from([1]).toString("base64"));
  hub.unlisten("slow");
  assert.deepEqual(events, ["stop call-1 slow"], "the next listen starts from zero");

  events.length = 0;
  hub.attach("call-2");
  assert.equal(hub.listen("slow", "call-2").ok, true);
  backlog = 300 * 1024;
  hub.pushAudio("call-2", 0, Buffer.from([1]).toString("base64"));
  hub.detach("call-2");
  assert.deepEqual(events, ["dropped call-2 slow 1", "stop call-2 slow"], "a call that ends reports too");

  events.length = 0;
  assert.equal(hub.listen("slow", "call-1").ok, true);
  hub.pushAudio("call-1", 0, Buffer.from([1]).toString("base64"));
  hub.removeListener("slow");
  assert.deepEqual(events, ["dropped call-1 slow 1", "stop call-1 slow"], "a closed socket reports too");
});

test("playback stats from the page add up per listen and are reported when it stops", () => {
  const events: string[] = [];
  const hub = new PortalHub({
    onListen: () => {},
    onStop: (callId, listenerId) => events.push(`stop ${callId} ${listenerId}`),
    onListenStats: (callId, listenerId, stats) => events.push(`stats ${callId} ${listenerId} ${stats.trimmedMs} ${stats.clears}`),
  });
  hub.addListener("a", sender([]));
  hub.noteListenStats("a", "call-1", { trimmedMs: 5, clears: 1 });
  assert.equal(hub.listen("a", "call-1").ok, true);
  hub.noteListenStats("a", "call-2", { trimmedMs: 900, clears: 9 });
  hub.noteListenStats("a", "call-1", { trimmedMs: 40, clears: 0 });
  hub.noteListenStats("a", "call-1", { trimmedMs: 0, clears: 2 });
  hub.unlisten("a");
  assert.deepEqual(events, ["stats call-1 a 40 2", "stop call-1 a"]);

  events.length = 0;
  assert.equal(hub.listen("a", "call-1").ok, true);
  hub.unlisten("a");
  assert.deepEqual(events, ["stop call-1 a"], "no report from the page, no stats line");

  assert.deepEqual(readListenStats({ trimmedMs: 20.4, clears: 1 }), { trimmedMs: 20, clears: 1 });
  assert.equal(readListenStats({ trimmedMs: -1, clears: 0 }), null);
  assert.equal(readListenStats({ trimmedMs: Number.NaN, clears: 0 }), null);
  assert.equal(readListenStats({ trimmedMs: "5", clears: 0 }), null);
  assert.equal(readListenStats({ trimmedMs: 5 }), null);
});

test("the portal runtime writes dropped frames and page stats onto the call", async () => {
  const box = harness();
  try {
    const placed = await box.calls.placePersonal({
      to: "+17135551212",
      recipient: "the host stand",
      goal: "Book a table for two on Friday at 7pm.",
    });
    if (!("id" in placed.body)) throw new Error("expected a call");
    const callId = placed.body.id;
    const env = testEnv({
      LIVE_PORTAL_ENABLED: "true",
      PORTAL_SESSION_SECRET: "portal-session-secret-value-32chars",
      PORTAL_ORIGIN: "https://calls.example.com",
    });
    const runtime = createPortalRuntime({ env, store: box.store, log: quietLog() });
    runtime.hub.addListener("ear", { ...sender([]), bufferedAmount: 300 * 1024 });
    assert.equal(runtime.hub.listen("ear", callId).ok, true);
    runtime.hub.pushAudio(callId, 1, Buffer.from([1]).toString("base64"));
    runtime.hub.pushAudio(callId, 1, Buffer.from([2]).toString("base64"));
    runtime.hub.noteListenStats("ear", callId, { trimmedMs: 120, clears: 1 });
    runtime.hub.unlisten("ear");
    const events = box.store
      .listEvents(callId)
      .filter((event) => event.type.startsWith("portal_"))
      .map((event) => `${event.type} ${event.detail}`);
    assert.deepEqual(events, [
      "portal_listen_start listener=ear",
      "portal_audio_dropped listener=ear frames=2",
      "portal_listen_stats listener=ear trimmedMs=120 clears=1",
      "portal_listen_stop listener=ear",
    ]);
  } finally {
    box.store.close();
  }
});

test("a whisper-style second attach does not end the listen when it detaches", () => {
  const stopped: string[] = [];
  const hub = new PortalHub({
    onListen: () => {},
    onStop: (callId) => stopped.push(callId),
  });
  hub.attach("call-1");
  hub.attach("call-1");
  hub.addListener("a", sender([]));
  assert.equal(hub.listen("a", "call-1").ok, true);
  hub.detach("call-1");
  assert.deepEqual(hub.liveIds(), ["call-1"]);
  assert.deepEqual(stopped, []);
  hub.detach("call-1");
  assert.deepEqual(hub.liveIds(), []);
  assert.deepEqual(stopped, ["call-1"]);
});

test("the voice session copies both audio directions and ignores a broken tap", () => {
  const caller: string[] = [];
  const assistant: string[] = [];
  let onMessage: ((data: unknown) => void) | undefined;
  let onOpen: (() => void) | undefined;
  const xai: JsonSocket = {
    send() {},
    close() {},
    on(event, listener) {
      if (event === "message") onMessage = listener as (data: unknown) => void;
      if (event === "open") onOpen = listener as () => void;
    },
  };
  const session = new VoiceSession({
    callId: "tap",
    lead: { name: "Kevin", notes: null },
    agent: testAgent(),
    xaiBaseUrl: "wss://api.x.ai/v1/realtime",
    openXai: () => xai,
    maxCallSeconds: 60,
    log: quietLog(),
    onUserLine: () => {},
    onAssistantLine: () => {},
    onSystemLine: () => {},
    onOptOut: () => {},
    onTool: () => {},
    onHangup: () => {},
    onCallerFrame: (payload) => caller.push(payload),
    onAssistantFrame: (payload) => assistant.push(payload),
  });
  try {
    session.onTwilioMessage(JSON.stringify({ event: "start", start: { streamSid: "MZ" }, streamSid: "MZ" }));
    session.onTwilioMessage(JSON.stringify({ event: "media", media: { track: "inbound", payload: "AAAA" } }));
    session.onTwilioMessage(JSON.stringify({ event: "media", media: { track: "outbound", payload: "BBBB" } }));
    assert.deepEqual(caller, ["AAAA"]);
    session.start();
    onOpen?.();
    onMessage?.(JSON.stringify({ type: "response.audio.delta", delta: "AQID" }));
    assert.deepEqual(assistant, ["AQID"]);
  } finally {
    session.stop("test");
  }

  const broken = new VoiceSession({
    callId: "tap-broken",
    lead: { name: "Kevin", notes: null },
    agent: testAgent(),
    xaiBaseUrl: "wss://api.x.ai/v1/realtime",
    openXai: () => xai,
    maxCallSeconds: 60,
    log: quietLog(),
    onUserLine: () => {},
    onAssistantLine: () => {},
    onSystemLine: () => {},
    onOptOut: () => {},
    onTool: () => {},
    onHangup: () => {},
    onCallerFrame: () => {
      throw new Error("listener failed");
    },
  });
  try {
    assert.doesNotThrow(() =>
      broken.onTwilioMessage(JSON.stringify({ event: "media", media: { payload: "AAAA" } })),
    );
  } finally {
    broken.stop("test");
  }
});

test("a barge-in on the phone sends assistant_clear only to the listeners on that call", async () => {
  const box = harness();
  try {
    const placed = await box.calls.placePersonal({
      to: "+17135551212",
      recipient: "the host stand",
      goal: "Book a table for two on Friday at 7pm.",
    });
    if (!("id" in placed.body)) throw new Error("expected a call");
    const call = box.store.getCall(placed.body.id);
    assert.ok(call?.streamToken);
    const hub = new PortalHub({ onListen: () => {}, onStop: () => {} });
    const onCall: { type?: string }[] = [];
    const elsewhere: { type?: string }[] = [];
    const idle: { type?: string }[] = [];
    hub.addListener("on-call", sender([], onCall));
    hub.addListener("elsewhere", sender([], elsewhere));
    hub.addListener("idle", sender([], idle));
    assert.equal(hub.listen("on-call", call.id).ok, true);
    assert.equal(hub.listen("elsewhere", "another-call").ok, true);
    let xaiMessage: ((data: unknown) => void) | undefined;
    let xaiOpen: (() => void) | undefined;
    const xai: JsonSocket = {
      send() {},
      close() {},
      on(event, listener) {
        if (event === "message") xaiMessage = listener as (data: unknown) => void;
        if (event === "open") xaiOpen = listener as () => void;
      },
    };
    const sent: string[] = [];
    const twilio = Object.assign(new EventEmitter(), {
      readyState: 1,
      OPEN: 1,
      send: (data: string) => sent.push(data),
      close() {},
    });
    attachTwilioStream(twilio as unknown as WebSocket, {
      store: box.store,
      service: box.calls,
      agent: box.agent,
      env: box.env,
      log: quietLog(),
      openXai: () => xai,
      portal: hub,
    });
    twilio.emit(
      "message",
      JSON.stringify({ event: "start", start: { streamSid: "MZ1", customParameters: { callId: call.id, token: call.streamToken } } }),
    );
    xaiOpen?.();
    for (const type of ["session.updated", "response.done", "response.created", "input_audio_buffer.speech_started"]) {
      xaiMessage?.(JSON.stringify({ type }));
    }
    assert.equal(sent.filter((frame) => frame.includes('"event":"clear"')).length, 1);
    assert.deepEqual(
      onCall.filter((message) => message.type === "assistant_clear"),
      [{ type: "assistant_clear", callId: call.id }],
    );
    assert.equal(elsewhere.some((message) => message.type === "assistant_clear"), false);
    assert.equal(idle.some((message) => message.type === "assistant_clear"), false);
    twilio.emit("close", 1000, Buffer.from("done"));
  } finally {
    box.store.close();
  }
});
