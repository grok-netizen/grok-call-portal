import assert from "node:assert/strict";
import test, { mock } from "node:test";
import type { NaturalTurns } from "../src/config.js";
import type { Logger } from "../src/logger.js";
import { encodeMulaw, mulawEncodeSample, speechSamples } from "../src/voice/beep.js";
import { OWNER_HANDOFF_NATURAL_TEXT, OWNER_HANDOFF_TEXT } from "../src/voice/protocol.js";
import { VoiceSession, type JsonSocket } from "../src/voice/session.js";
import { testAgent } from "./helpers.js";

const agent = testAgent();
const lead = { name: "Jordan", notes: null };
const NATURAL: NaturalTurns = {
  vad: { threshold: 0.85, prefixPaddingMs: 333, silenceDurationMs: null },
  bargeMinMs: 600,
};
/** About 600 ms of quiet after a handback before the assistant is asked to check back in. */
const GRACE_MS = 600;
/** The first ~800 ms of the reply that brings the assistant back are not cut. */
const SHIELD_MS = 800;

class FakeSocket implements JsonSocket {
  sent: Record<string, unknown>[] = [];
  private listeners: Record<string, ((...args: unknown[]) => void)[]> = {};

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {}

  on(event: "message" | "close" | "error" | "open", listener: (...args: unknown[]) => void): void {
    (this.listeners[event] ??= []).push(listener);
  }

  emit(event: "message" | "close" | "error" | "open", ...args: unknown[]): void {
    for (const listener of this.listeners[event] ?? []) listener(...args);
  }

  xai(body: Record<string, unknown>): void {
    this.emit("message", JSON.stringify(body));
  }
}

interface Box {
  session: VoiceSession;
  xai: FakeSocket;
  twilio: Record<string, unknown>[];
  events: { type: string; detail: string }[];
  logs: { message: string; extra?: Record<string, unknown> }[];
}

function sessionBox(extra: Partial<ConstructorParameters<typeof VoiceSession>[0]> = {}): Box {
  const xai = new FakeSocket();
  const twilio: Record<string, unknown>[] = [];
  const events: { type: string; detail: string }[] = [];
  const logs: { message: string; extra?: Record<string, unknown> }[] = [];
  const log: Logger = {
    debug() {},
    info(message, extra) {
      logs.push({ message, extra });
    },
    warn() {},
    error() {},
  };
  const session = new VoiceSession({
    callId: "call-handback",
    lead,
    agent,
    xaiBaseUrl: "wss://api.x.ai/v1/realtime",
    openXai: () => xai,
    maxCallSeconds: 600,
    log,
    onUserLine: () => {},
    onAssistantLine: () => {},
    onSystemLine: () => {},
    onOptOut: () => {},
    onTool: () => {},
    onHangup: () => {},
    onEvent: (type, detail) => events.push({ type, detail }),
    ...extra,
  });
  session.twilioSend = (payload) => twilio.push(JSON.parse(payload) as Record<string, unknown>);
  return { session, xai, twilio, events, logs };
}

function goLive(box: Box): void {
  box.session.onTwilioMessage(JSON.stringify({ event: "start", streamSid: "MZ1", start: { streamSid: "MZ1" } }));
  box.session.start();
  box.xai.emit("open");
  box.xai.xai({ type: "session.updated" });
  box.xai.xai({ type: "response.created", response: { id: "resp_open" } });
  box.xai.xai({ type: "response.done", response: { id: "resp_open" } });
}

const VOICE_20MS = Buffer.from(encodeMulaw(speechSamples(20))).toString("base64");
const QUIET_20MS = Buffer.alloc(160, 0xff).toString("base64");
/** The owner's mic, loud: every sample at 16000, about -6.2 dBFS once decoded. */
const OWNER_20MS = Buffer.alloc(160, mulawEncodeSample(16000)).toString("base64");

/** 100 ms of assistant audio. Each reply gets its own byte so the test can tell what played. */
function chunk(byte: number): string {
  return Buffer.alloc(800, byte).toString("base64");
}
const PITCH = chunk(0xf0);
const R1 = chunk(0xf1);
const R2 = chunk(0xf2);
const R3 = chunk(0xf3);

/** Twilio inbound audio in 20 ms frames, with the clock moving in step. */
function inbound(box: Box, payload: string, ms: number): void {
  for (let at = 0; at < ms; at += 20) {
    box.session.onTwilioMessage(JSON.stringify({ event: "media", media: { payload, track: "inbound" } }));
    mock.timers.tick(20);
  }
}

/** The owner holds the call: mic frames every 20 ms while the callee talks over the owner. */
function ownerOnCall(boxes: Box[], ms: number): void {
  for (let at = 0; at < ms; at += 20) {
    for (const box of boxes) {
      box.session.injectOwnerMulaw(OWNER_20MS);
      box.session.onTwilioMessage(JSON.stringify({ event: "media", media: { payload: VOICE_20MS, track: "inbound" } }));
    }
    mock.timers.tick(20);
  }
}

/** One caller turn as xAI reports it, ending in speech_stopped. */
function callerTurn(box: Box, itemId: string, transcript: string): void {
  inbound(box, VOICE_20MS, 100);
  box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: itemId });
  inbound(box, VOICE_20MS, 400);
  box.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: itemId, transcript });
  inbound(box, QUIET_20MS, 200);
  box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: itemId });
}

function say(box: Box, responseId: string, payload: string, chunks: number): void {
  for (let i = 0; i < chunks; i += 1) {
    box.xai.xai({
      type: "response.output_audio.delta",
      response_id: responseId,
      item_id: `item_${responseId}`,
      content_index: 0,
      delta: payload,
    });
  }
}

function heard(box: Box, payload: string): boolean {
  return box.twilio.some((message) => message.event === "media" && (message.media as { payload: string }).payload === payload);
}

function sentSince(box: Box, mark: number, type: string): Record<string, unknown>[] {
  return box.xai.sent.slice(mark).filter((event) => event.type === type);
}

/** The server's own asks: a bare response.create, unlike the check-in and the wrap-up. */
function asksSince(box: Box, mark: number): Record<string, unknown>[] {
  return sentSince(box, mark, "response.create").filter((event) => !("response" in event));
}

/** Handback, her "Hello?", and xAI starting its answer, with no audio yet. */
function backAndAnswering(box: Box): void {
  goLive(box);
  box.session.beginOwnerTakeover();
  ownerOnCall([box], 1_000);
  box.session.handBackToAssistant();
  callerTurn(box, "u1", "Hello?");
  box.xai.xai({ type: "response.created", response: { id: "resp_r1" } });
}

test("a quiet handback asks the assistant to check back in after the grace, and with natural turns off it still waits", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const natural = sessionBox({ naturalTurns: NATURAL });
  const legacy = sessionBox();
  try {
    for (const box of [natural, legacy]) {
      goLive(box);
      box.session.beginOwnerTakeover();
    }
    ownerOnCall([natural, legacy], 2_000);
    const from = { natural: natural.xai.sent.length, legacy: legacy.xai.sent.length };
    natural.session.handBackToAssistant();
    legacy.session.handBackToAssistant();

    mock.timers.tick(GRACE_MS - 1);
    assert.deepEqual(sentSince(natural, from.natural, "response.create"), []);
    mock.timers.tick(1);
    assert.deepEqual(sentSince(natural, from.natural, "response.create"), [{ type: "response.create" }]);
    const noteAt = (box: Box, text: string, mark: number) =>
      box.xai.sent.findIndex((event, index) => index >= mark && JSON.stringify(event).includes(text));
    const askAt = natural.xai.sent.findIndex((event, index) => index >= from.natural && event.type === "response.create");
    assert.ok(noteAt(natural, OWNER_HANDOFF_NATURAL_TEXT, from.natural) >= 0, "the note that says to check back in");
    assert.ok(askAt > noteAt(natural, OWNER_HANDOFF_NATURAL_TEXT, from.natural), "the reply is asked for after the handoff note");
    // Off, the note is main's, word for word.
    assert.ok(noteAt(legacy, OWNER_HANDOFF_TEXT, from.legacy) >= 0);
    assert.equal(noteAt(legacy, OWNER_HANDOFF_NATURAL_TEXT, from.legacy), -1);
    assert.deepEqual(natural.events.filter((event) => event.type === "handback_reply").map((event) => event.detail), ["afterMs=600"]);

    // The reply that comes back plays, so the callee hears the assistant again.
    natural.xai.xai({ type: "response.created", response: { id: "resp_back" } });
    say(natural, "resp_back", R1, 3);
    assert.ok(heard(natural, R1));

    // Off: nothing is asked for. The assistant waits for the caller, as before.
    mock.timers.tick(5_000);
    assert.deepEqual(sentSince(legacy, from.legacy, "response.create"), []);
  } finally {
    natural.session.stop("test");
    legacy.session.stop("test");
    mock.timers.reset();
  }
});

test("a caller who talks right after the handback gets xAI's reply at once, even when the turn sounds unfinished", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = sessionBox({ naturalTurns: NATURAL });
  try {
    goLive(box);
    box.session.beginOwnerTakeover();
    ownerOnCall([box], 1_000);
    box.session.handBackToAssistant();
    const from = box.xai.sent.length;
    callerTurn(box, "u_back", "Hello? Are you still...");
    box.xai.xai({ type: "response.created", response: { id: "resp_r1" } });
    say(box, "resp_r1", R1, 1);
    assert.ok(heard(box, R1), "the reply to the first turn after a handback is not held");
    assert.equal(box.events.some((event) => event.type === "held_reply"), false);
    box.xai.xai({ type: "response.done", response: { id: "resp_r1" } });
    mock.timers.tick(3_000);
    assert.deepEqual(sentSince(box, from, "response.create"), [], "her turn brought the reply, so none is asked for");
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("loud caller audio in the grace window waits for the line to be quiet for the grace before asking", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = sessionBox({ naturalTurns: NATURAL });
  try {
    goLive(box);
    box.session.beginOwnerTakeover();
    ownerOnCall([box], 1_000);
    box.session.handBackToAssistant();
    const from = box.xai.sent.length;
    // She starts talking before xAI reports any speech. The last loud frame lands 380 ms in.
    inbound(box, VOICE_20MS, 400);
    inbound(box, QUIET_20MS, 560);
    assert.deepEqual(sentSince(box, from, "response.create"), [], "not while she may still be talking");
    inbound(box, QUIET_20MS, 40);
    assert.deepEqual(sentSince(box, from, "response.create"), [{ type: "response.create" }]);
    assert.deepEqual(box.events.filter((event) => event.type === "handback_reply").map((event) => event.detail), ["afterMs=980"]);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("nothing is asked for while xAI hears the caller, and a turn xAI never answers still brings the assistant back", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = sessionBox({ naturalTurns: NATURAL });
  try {
    goLive(box);
    box.session.beginOwnerTakeover();
    ownerOnCall([box], 1_000);
    box.session.handBackToAssistant();
    const from = box.xai.sent.length;
    // A soft voice: xAI's VAD hears her, but no frame is loud enough to count on its own.
    inbound(box, QUIET_20MS, 100);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u_soft" });
    inbound(box, QUIET_20MS, 900);
    assert.deepEqual(sentSince(box, from, "response.create"), [], "not in the middle of her turn");
    box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u_soft" });
    // xAI's own reply normally starts now. It never does.
    inbound(box, QUIET_20MS, 1_000);
    assert.deepEqual(sentSince(box, from, "response.create"), [], "xAI gets the first chance to answer");
    inbound(box, QUIET_20MS, 1_000);
    assert.deepEqual(sentSince(box, from, "response.create"), [{ type: "response.create" }]);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("call c533391a: after the handback a caller who says Hello? twice hears the assistant, and the first reply is not cut at heardMs=0", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const boxes: Box[] = [];
  try {
    // The first Hello? as a finished turn, and as one that sounds unfinished, which used to be held.
    for (const first of ["Hello?", "Hello..."]) {
      const box = sessionBox({ naturalTurns: NATURAL, instructionMode: "personal", onBehalfOf: "The owner" });
      boxes.push(box);
      goLive(box);
      // Bob was mid-sentence when the owner took over.
      box.xai.xai({ type: "response.created", response: { id: "resp_pitch" } });
      say(box, "resp_pitch", PITCH, 10);
      box.session.beginOwnerTakeover();
      box.xai.xai({ type: "response.done", response: { id: "resp_pitch", status: "cancelled" } });
      ownerOnCall([box], 2_000);
      box.session.handBackToAssistant();
      const from = { xai: box.xai.sent.length, twilio: box.twilio.length };
      const cancelled = () => sentSince(box, from.xai, "response.cancel").length > 0;

      callerTurn(box, "u1", first);
      // xAI starts its answer. No audio yet, so she has heard none of it.
      box.xai.xai({ type: "response.created", response: { id: "resp_r1" } });
      // "Hello?" again, over the start of that answer.
      inbound(box, VOICE_20MS, 100);
      box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u2" });
      inbound(box, VOICE_20MS, 200);
      box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "u2", transcript: "Hello?" });
      // A response.cancel (from a barge-in, or from dropping a held answer) stops that answer at xAI,
      // and the answer xAI starts for the second Hello? with it. Both then end with no audio.
      if (!cancelled()) say(box, "resp_r1", R1, 10);
      box.xai.xai({ type: "response.done", response: { id: "resp_r1", status: cancelled() ? "cancelled" : "completed" } });
      inbound(box, QUIET_20MS, 200);
      box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u2" });
      box.xai.xai({ type: "response.created", response: { id: "resp_r2" } });
      if (!cancelled()) say(box, "resp_r2", R2, 10);
      box.xai.xai({ type: "response.done", response: { id: "resp_r2", status: cancelled() ? "cancelled" : "completed" } });

      assert.ok(heard(box, R1) || heard(box, R2), `${first}: at least one reply reaches the callee`);
      // The second Hello? did not cut or drop the first answer while she had heard none of it.
      assert.equal(box.events.some((event) => event.type === "barge_in" || event.type === "held_reply"), false, first);
      assert.equal(cancelled(), false, first);
      assert.equal(box.twilio.slice(from.twilio).some((message) => message.event === "clear"), false, first);
      assert.ok(heard(box, R1), `${first}: the first answer plays`);
    }
  } finally {
    for (const box of boxes) box.session.stop("test");
    mock.timers.reset();
  }
});

test("once the caller has heard 800 ms of that reply, real words still cut it, and her turn then gets a reply", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = sessionBox({ naturalTurns: NATURAL, instructionMode: "personal", onBehalfOf: "The owner" });
  try {
    goLive(box);
    box.session.beginOwnerTakeover();
    ownerOnCall([box], 1_000);
    box.session.handBackToAssistant();
    callerTurn(box, "u1", "Hello?");
    box.xai.xai({ type: "response.created", response: { id: "resp_r1" } });
    // xAI sends 3 s of audio faster than real time and is still generating.
    say(box, "resp_r1", R1, 30);
    inbound(box, QUIET_20MS, SHIELD_MS + 100);
    const from = box.xai.sent.length;
    inbound(box, VOICE_20MS, 100);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u2" });
    inbound(box, VOICE_20MS, 300);
    box.xai.xai({
      type: "conversation.item.input_audio_transcription.updated",
      item_id: "u2",
      transcript: "No, I meant the other order",
    });
    assert.equal(sentSince(box, from, "response.cancel").length, 1, "once she has heard it, real words still cut it");
    assert.match(box.events.find((event) => event.type === "barge_in")?.detail ?? "", /reason=words/);

    // The cut answer ends. The answer xAI starts for her turn is caught by that cancel and never speaks.
    box.xai.xai({ type: "response.done", response: { id: "resp_r1", status: "cancelled" } });
    inbound(box, QUIET_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u2" });
    box.xai.xai({ type: "response.created", response: { id: "resp_r2" } });
    box.xai.xai({ type: "response.done", response: { id: "resp_r2", status: "cancelled" } });
    assert.deepEqual(sentSince(box, from, "response.create"), []);

    inbound(box, QUIET_20MS, 2_000);
    assert.deepEqual(sentSince(box, from, "response.create"), [{ type: "response.create" }], "no second silent gap");
    box.xai.xai({ type: "response.created", response: { id: "resp_r3" } });
    say(box, "resp_r3", R3, 3);
    assert.ok(heard(box, R3));
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("speech that starts inside the shield and keeps going stops the reply once the shield ends, judged on her voice", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const boxes: Box[] = [];
  const made = () => {
    const box = sessionBox({ naturalTurns: NATURAL });
    boxes.push(box);
    return box;
  };
  try {
    // She starts 300 ms into the answer and keeps talking.
    const early = made();
    backAndAnswering(early);
    say(early, "resp_r1", R1, 30);
    const earlyFrom = early.xai.sent.length;
    // xAI's speech_started trails her first words.
    inbound(early, QUIET_20MS, 200);
    inbound(early, VOICE_20MS, 100);
    early.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u2" });
    inbound(early, VOICE_20MS, 400);
    early.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "u2", transcript: "No no, wait" });
    // The shield ends 800 ms in, and her voice from there gets the usual 600 ms window: nothing is cut before 1.4 s.
    inbound(early, VOICE_20MS, 680);
    assert.equal(sentSince(early, earlyFrom, "response.cancel").length, 0);
    inbound(early, VOICE_20MS, 40);
    assert.equal(sentSince(early, earlyFrom, "response.cancel").length, 1);
    assert.match(early.events.find((event) => event.type === "barge_in")?.detail ?? "", /reason=long_speech/);

    // She starts before any of the answer has played.
    const before = made();
    backAndAnswering(before);
    const beforeFrom = before.xai.sent.length;
    inbound(before, VOICE_20MS, 100);
    before.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u2" });
    inbound(before, VOICE_20MS, 200);
    say(before, "resp_r1", R1, 30);
    inbound(before, VOICE_20MS, 1_360);
    assert.equal(sentSince(before, beforeFrom, "response.cancel").length, 0);
    inbound(before, VOICE_20MS, 100);
    assert.equal(sentSince(before, beforeFrom, "response.cancel").length, 1);

    // A short Hello? under the shield, whose transcript and turn end land just after it, cuts nothing.
    const brief = made();
    backAndAnswering(brief);
    say(brief, "resp_r1", R1, 30);
    const briefFrom = brief.xai.sent.length;
    inbound(brief, QUIET_20MS, 200);
    inbound(brief, VOICE_20MS, 100);
    brief.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u2" });
    inbound(brief, VOICE_20MS, 400);
    inbound(brief, QUIET_20MS, 160);
    brief.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "u2", transcript: "Hello?" });
    inbound(brief, QUIET_20MS, 40);
    brief.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u2" });
    inbound(brief, QUIET_20MS, 2_000);
    assert.equal(sentSince(brief, briefFrom, "response.cancel").length, 0);
    assert.equal(brief.events.some((event) => event.type === "barge_in"), false);

    // Speech that ends under the shield leaves nothing to judge after it, so the next answer plays at once.
    const ended = made();
    backAndAnswering(ended);
    say(ended, "resp_r1", R1, 30);
    inbound(ended, QUIET_20MS, 200);
    inbound(ended, VOICE_20MS, 100);
    ended.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u2" });
    inbound(ended, VOICE_20MS, 100);
    inbound(ended, QUIET_20MS, 100);
    ended.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u2" });
    inbound(ended, QUIET_20MS, 400);
    ended.xai.xai({ type: "response.done", response: { id: "resp_r1" } });
    ended.xai.xai({ type: "response.created", response: { id: "resp_r2" } });
    say(ended, "resp_r2", R2, 1);
    assert.ok(heard(ended, R2), "nothing holds the next answer");
    assert.equal(ended.events.some((event) => event.type === "held_reply"), false);
  } finally {
    for (const box of boxes) box.session.stop("test");
    mock.timers.reset();
  }
});

test("a cut decided on a transcript that lands after her turn ended still gets her a reply", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = sessionBox({ naturalTurns: NATURAL });
  try {
    backAndAnswering(box);
    say(box, "resp_r1", R1, 30);
    inbound(box, QUIET_20MS, SHIELD_MS + 100);
    const from = box.xai.sent.length;
    inbound(box, VOICE_20MS, 100);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u2" });
    inbound(box, VOICE_20MS, 300);
    box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u2" });
    inbound(box, QUIET_20MS, 100);
    box.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "u2", transcript: "Who is this?" });
    assert.equal(sentSince(box, from, "response.cancel").length, 1);
    box.xai.xai({ type: "response.done", response: { id: "resp_r1", status: "cancelled" } });
    // xAI starts no reply of its own for her turn.
    inbound(box, QUIET_20MS, 2_000);
    assert.deepEqual(asksSince(box, from), [{ type: "response.create" }]);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("the reply after a handback is not timed from a caller turn that ended before the takeover", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = sessionBox({ naturalTurns: NATURAL });
  try {
    goLive(box);
    callerTurn(box, "u0", "Can I talk to the owner?");
    // The owner takes over before any answer plays, and stays on for 30 s.
    box.session.beginOwnerTakeover();
    ownerOnCall([box], 30_000);
    box.session.handBackToAssistant();
    mock.timers.tick(GRACE_MS);
    box.xai.xai({ type: "response.created", response: { id: "resp_back" } });
    say(box, "resp_back", R1, 3);
    assert.ok(heard(box, R1));
    assert.deepEqual(box.events.filter((event) => event.type === "turn_latency"), []);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("a stray response.done with no id does not end the reply that brings the assistant back", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = sessionBox({ naturalTurns: NATURAL });
  try {
    goLive(box);
    box.session.beginOwnerTakeover();
    ownerOnCall([box], 1_000);
    const from = box.xai.sent.length;
    box.session.handBackToAssistant();
    mock.timers.tick(GRACE_MS);
    box.xai.xai({ type: "response.created", response: { id: "resp_back" } });
    box.xai.xai({ type: "response.done" });
    mock.timers.tick(2_000);
    assert.equal(asksSince(box, from).length, 1, "no second ask while that reply is still coming");
    say(box, "resp_back", R1, 3);
    assert.ok(heard(box, R1));
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("an ask long after the handback still waits for loud caller audio to go quiet", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = sessionBox({ naturalTurns: NATURAL });
  try {
    goLive(box);
    box.session.beginOwnerTakeover();
    ownerOnCall([box], 1_000);
    const from = box.xai.sent.length;
    box.session.handBackToAssistant();
    mock.timers.tick(GRACE_MS);
    // The first ask's reply takes 4 s and says nothing, so the server asks again 600 ms after it ends.
    box.xai.xai({ type: "response.created", response: { id: "resp_silent" } });
    mock.timers.tick(4_000);
    box.xai.xai({ type: "response.done", response: { id: "resp_silent" } });
    // She starts talking before xAI reports it. Her last loud frame lands 380 ms in.
    inbound(box, VOICE_20MS, 400);
    inbound(box, QUIET_20MS, 560);
    assert.equal(asksSince(box, from).length, 1, "not while she may still be talking");
    inbound(box, QUIET_20MS, 40);
    assert.equal(asksSince(box, from).length, 2);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("a wrap-up due at handback is what brings the assistant back, with no second ask on top of it", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  // The one-minute wrap-up comes due 10 s in, while the owner holds the call.
  const box = sessionBox({ naturalTurns: NATURAL, maxCallSeconds: 70 });
  try {
    goLive(box);
    box.session.beginOwnerTakeover();
    ownerOnCall([box], 11_000);
    const from = box.xai.sent.length;
    box.session.handBackToAssistant();
    // xAI is slow to start the wrap-up.
    mock.timers.tick(2_000);
    const asked = sentSince(box, from, "response.create");
    assert.equal(asked.length, 1);
    assert.match(JSON.stringify(asked[0]), /About one minute is left/);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("a reply that says nothing gets one more ask, and then the asks stop", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = sessionBox({ naturalTurns: NATURAL });
  try {
    goLive(box);
    box.session.beginOwnerTakeover();
    ownerOnCall([box], 1_000);
    const from = box.xai.sent.length;
    box.session.handBackToAssistant();
    const asks = () => sentSince(box, from, "response.create").filter((event) => !("response" in event));
    let answered = 0;
    for (let round = 0; round < 5; round += 1) {
      mock.timers.tick(700);
      // Each ask is answered with a response that has no audio, such as a tool call alone.
      while (answered < asks().length) {
        answered += 1;
        box.xai.xai({ type: "response.created", response: { id: `resp_silent_${answered}` } });
        box.xai.xai({ type: "response.done", response: { id: `resp_silent_${answered}` } });
      }
    }
    mock.timers.tick(4_000);
    assert.equal(asks().length, 2);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("a handback that ends in the opt-out goodbye, keeps manual turns, or starts a transfer asks for nothing more", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const optOut = sessionBox({ naturalTurns: NATURAL });
  const screening = sessionBox({ naturalTurns: NATURAL, mailbox: { liveAgent: agent, voicemailAgent: agent } });
  const transfer = sessionBox({
    naturalTurns: NATURAL,
    onTransfer: () => ({ ok: true, message: "", announcement: "Connecting you now." }),
    executeTransfer: () => new Promise(() => {}),
    onTakeoverBlocked: () => transfer.session.handBackToAssistant(),
  });
  try {
    goLive(optOut);
    optOut.session.beginOwnerTakeover();
    optOut.xai.xai({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "u_stop",
      transcript: "Stop calling, please.",
    });
    const optOutFrom = optOut.xai.sent.length;
    optOut.session.handBackToAssistant();

    screening.session.onTwilioMessage(JSON.stringify({ event: "start", streamSid: "MZ1", start: { streamSid: "MZ1" } }));
    screening.session.start();
    screening.xai.emit("open");
    // The transcribe-only session is configured and live, but its turns stay manual.
    screening.xai.xai({ type: "session.updated" });
    screening.session.beginOwnerTakeover();
    const screeningFrom = screening.xai.sent.length;
    screening.session.handBackToAssistant();

    goLive(transfer);
    transfer.xai.xai({ type: "response.created", response: { id: "resp_offer" } });
    transfer.xai.xai({
      type: "response.function_call_arguments.done",
      response_id: "resp_offer",
      name: "transfer_to_human",
      call_id: "fn_transfer",
      arguments: "{}",
    });
    transfer.xai.xai({ type: "response.done", response: { id: "resp_offer" } });
    transfer.session.beginOwnerTakeover();
    const transferFrom = transfer.xai.sent.length;
    // The announcement ends, the transfer arms, and the takeover ends with it.
    transfer.xai.xai({ type: "response.created", response: { id: "resp_announce" } });
    transfer.xai.xai({ type: "response.done", response: { id: "resp_announce" } });

    mock.timers.tick(3_000);
    assert.deepEqual(sentSince(optOut, optOutFrom, "response.create"), []);
    assert.ok(optOut.xai.sent.slice(optOutFrom).some((event) => JSON.stringify(event).includes(agent.goodbyeOptOut)));
    assert.deepEqual(sentSince(screening, screeningFrom, "response.create"), []);
    assert.deepEqual(sentSince(transfer, transferFrom, "response.create"), []);
    for (const box of [optOut, screening, transfer]) {
      assert.equal(box.events.some((event) => event.type === "handback_reply"), false);
    }
  } finally {
    for (const box of [optOut, screening, transfer]) box.session.stop("test");
    mock.timers.reset();
  }
});

test("a takeover that the transfer ends when it starts dialing asks for nothing", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = sessionBox({
    naturalTurns: NATURAL,
    onTransfer: () => ({ ok: true, message: "", announcement: "Connecting you now." }),
    executeTransfer: () => new Promise(() => {}),
    onTakeoverBlocked: () => box.session.handBackToAssistant(),
  });
  try {
    goLive(box);
    box.xai.xai({ type: "response.created", response: { id: "resp_offer" } });
    box.xai.xai({
      type: "response.function_call_arguments.done",
      response_id: "resp_offer",
      name: "transfer_to_human",
      call_id: "fn_transfer",
      arguments: "{}",
    });
    box.xai.xai({ type: "response.done", response: { id: "resp_offer" } });
    box.xai.xai({ type: "response.created", response: { id: "resp_announce" } });
    box.xai.xai({ type: "response.done", response: { id: "resp_announce" } });
    // The transfer is armed and waits for Twilio to finish the announcement. The owner takes over in that gap.
    box.session.beginOwnerTakeover();
    const from = box.xai.sent.length;
    box.session.onTwilioMessage(JSON.stringify({ event: "mark", streamSid: "MZ1", mark: { name: "transfer" } }));
    assert.equal(box.session.takeoverBlock(), "transfer");
    mock.timers.tick(3_000);
    assert.deepEqual(sentSince(box, from, "response.create"), []);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("takeover_audio counts the owner's frames at handback: received, sent to Twilio, and dropped by reason, with the peak", () => {
  const box = sessionBox();
  try {
    goLive(box);
    // Before the takeover it is not the owner's turn, so the frame is dropped.
    box.session.injectOwnerMulaw(QUIET_20MS);
    box.session.beginOwnerTakeover();
    const mediaFrom = box.twilio.filter((message) => message.event === "media").length;
    for (let i = 0; i < 3; i += 1) box.session.injectOwnerMulaw(OWNER_20MS);
    // A 40 ms payload is two frames.
    box.session.injectOwnerMulaw(Buffer.alloc(320, mulawEncodeSample(-4000)).toString("base64"));
    assert.equal(box.twilio.filter((message) => message.event === "media").length - mediaFrom, 4);
    box.session.handBackToAssistant();
    assert.deepEqual(box.events.filter((event) => event.type === "takeover_audio").map((event) => event.detail), [
      "received=6 injected=5 dropped=1 notOwner=1 transferring=0 closed=0 peakDbfs=-6.2",
    ]);
    const logged = box.logs.find((entry) => entry.message === "takeover audio");
    assert.deepEqual(logged?.extra, {
      callId: "call-handback",
      received: 6,
      injected: 5,
      dropped: 1,
      notOwner: 1,
      transferring: 0,
      closed: 0,
      peakDbfs: -6.2,
    });

    // A second takeover is counted on its own, and a silent mic reads as -inf.
    box.session.beginOwnerTakeover();
    box.session.injectOwnerMulaw(QUIET_20MS);
    box.session.handBackToAssistant();
    assert.equal(
      box.events.filter((event) => event.type === "takeover_audio").map((event) => event.detail).at(-1),
      "received=1 injected=1 dropped=0 notOwner=0 transferring=0 closed=0 peakDbfs=-inf",
    );

    // A mic that never sent a frame is reported too, at handback and when the call ends during a takeover.
    box.session.beginOwnerTakeover();
    box.session.handBackToAssistant();
    box.session.beginOwnerTakeover();
    box.session.noteRemoteClose();
    // The stream closing again, with nothing new, adds nothing.
    box.session.noteRemoteClose();
    assert.deepEqual(box.events.filter((event) => event.type === "takeover_audio").map((event) => event.detail).slice(2), [
      "received=0 injected=0 dropped=0 notOwner=0 transferring=0 closed=0 peakDbfs=-inf",
      "received=0 injected=0 dropped=0 notOwner=0 transferring=0 closed=0 peakDbfs=-inf",
    ]);
  } finally {
    box.session.stop("test");
  }
});

test("owner frames dropped during a transfer or after the call ended are counted, and reported when the stream closes", async () => {
  const transfer = sessionBox({
    onTransfer: () => ({ ok: true, message: "", announcement: "Connecting you now." }),
    executeTransfer: () => new Promise(() => {}),
  });
  const ended = sessionBox();
  try {
    goLive(transfer);
    transfer.xai.xai({
      type: "response.function_call_arguments.done",
      name: "transfer_to_human",
      call_id: "fn_transfer",
      arguments: "{}",
    });
    transfer.xai.xai({ type: "response.done" });
    transfer.session.beginOwnerTakeover();
    transfer.session.injectOwnerMulaw(OWNER_20MS);
    // Twilio has played the announcement, so the transfer starts.
    transfer.xai.xai({ type: "response.done" });
    transfer.session.onTwilioMessage(JSON.stringify({ event: "mark", streamSid: "MZ1", mark: { name: "transfer" } }));
    await Promise.resolve();
    assert.equal(transfer.session.takeoverBlock(), "transfer");
    const mediaFrom = transfer.twilio.length;
    transfer.session.injectOwnerMulaw(OWNER_20MS);
    transfer.session.injectOwnerMulaw(OWNER_20MS);
    assert.equal(transfer.twilio.length, mediaFrom, "nothing reaches Twilio once the transfer started");
    transfer.session.handBackToAssistant();
    assert.deepEqual(transfer.events.filter((event) => event.type === "takeover_audio").map((event) => event.detail), [
      "received=3 injected=1 dropped=2 notOwner=0 transferring=2 closed=0 peakDbfs=-6.2",
    ]);

    goLive(ended);
    ended.session.beginOwnerTakeover();
    ended.session.injectOwnerMulaw(OWNER_20MS);
    ended.session.onTwilioMessage(JSON.stringify({ event: "stop" }));
    ended.session.injectOwnerMulaw(OWNER_20MS);
    assert.deepEqual(ended.events.filter((event) => event.type === "takeover_audio"), []);
    ended.session.noteRemoteClose();
    assert.deepEqual(ended.events.filter((event) => event.type === "takeover_audio").map((event) => event.detail), [
      "received=2 injected=1 dropped=1 notOwner=0 transferring=0 closed=1 peakDbfs=-6.2",
    ]);
  } finally {
    transfer.session.stop("test");
    ended.session.stop("test");
  }
});
