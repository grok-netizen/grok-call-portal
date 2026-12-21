import assert from "node:assert/strict";
import test, { mock } from "node:test";
import {
  BARGE_MIN_MS_DEFAULT,
  naturalTurnsConfig,
  XAI_VAD_PREFIX_MS_DEFAULT,
  XAI_VAD_THRESHOLD_DEFAULT,
  type NaturalTurns,
} from "../src/config.js";
import { latencySummary } from "../src/calls/latency.js";
import { agentForPersonalCall, type PersonalCallView } from "../src/calls/personal.js";
import type { Logger } from "../src/logger.js";
import { encodeMulaw, speechSamples } from "../src/voice/beep.js";
import { exactMenuChoice, isInvalidEntryLine, menuOptions, settledMenuChoice } from "../src/voice/phone-tree.js";
import {
  BARGE_DECIDE_MAX_MS,
  BARGE_TRANSCRIPT_WAIT_MS,
  decideBarge,
  fitGreetingToClock,
  isBackchannel,
  localClock,
  soundsUnfinished,
} from "../src/voice/natural.js";
import { PlaybackTracker } from "../src/voice/playback.js";
import { buildInstructions, continueAfterDisclosure, sessionUpdate, toolDefinitions } from "../src/voice/protocol.js";
import {
  MENU_SETTLE_MS,
  NO_REPLY_CHECK_IN_MS,
  OPENING_YIELD_MS,
  UNFINISHED_TURN_HOLD_MS,
  VoiceSession,
  type JsonSocket,
} from "../src/voice/session.js";
import { consentedLead, harness, testAgent, testEnv } from "./helpers.js";

const agent = testAgent();
const lead = { name: "Jane Doe", notes: null };
const NATURAL: NaturalTurns = {
  vad: { threshold: 0.85, prefixPaddingMs: 333, silenceDurationMs: null },
  bargeMinMs: 600,
};

class FakeSocket implements JsonSocket {
  sent: Record<string, unknown>[] = [];
  raw: string[] = [];
  private listeners: Record<string, ((...args: unknown[]) => void)[]> = {};

  send(data: string): void {
    this.raw.push(data);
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
  hangups: string[];
  events: { type: string; detail: string }[];
  logs: { message: string; extra?: Record<string, unknown> }[];
}

function sessionBox(extra: Partial<ConstructorParameters<typeof VoiceSession>[0]> = {}): Box {
  const xai = new FakeSocket();
  const twilio: Record<string, unknown>[] = [];
  const hangups: string[] = [];
  const events: { type: string; detail: string }[] = [];
  const logs: { message: string; extra?: Record<string, unknown> }[] = [];
  const log: Logger = {
    debug() {},
    info(message, extra) {
      logs.push({ message, extra });
    },
    warn(message, extra) {
      logs.push({ message, extra });
    },
    error() {},
  };
  const session = new VoiceSession({
    callId: "call-natural",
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
    onHangup: (reason) => hangups.push(reason),
    onEvent: (type, detail) => events.push({ type, detail }),
    ...extra,
  });
  session.twilioSend = (payload) => twilio.push(JSON.parse(payload) as Record<string, unknown>);
  return { session, xai, twilio, hangups, events, logs };
}

function start(box: Box): void {
  box.session.onTwilioMessage(JSON.stringify({ event: "start", streamSid: "MZ1", start: { streamSid: "MZ1" } }));
  box.session.start();
  box.xai.emit("open");
}

function lastIndexWhere<T>(items: T[], match: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i -= 1) if (match(items[i])) return i;
  return -1;
}

function sessionUpdates(box: Box): Record<string, unknown>[] {
  return box.xai.sent.filter((event) => event.type === "session.update");
}

/** The session.update the server sent before natural turns existed, in the same key order. */
function legacySessionUpdate(): string {
  return JSON.stringify({
    type: "session.update",
    session: {
      voice: agent.voice,
      instructions: `${agent.instructions}\n\n# Lead data\nLead name: Jane Doe\nForm notes: none`,
      reasoning: { effort: agent.reasoningEffort },
      turn_detection: { type: "server_vad" },
      resumption: { enabled: true },
      tools: toolDefinitions(),
      audio: {
        input: {
          format: { type: "audio/pcmu" },
          transcription: { model: "grok-transcribe", language_hint: "en", keyterms: agent.keyterms },
        },
        output: { format: { type: "audio/pcmu" } },
      },
    },
  });
}

test("only the exact string true turns natural turns on", () => {
  assert.equal(testEnv().NATURAL_TURNS_ENABLED, false);
  assert.equal(naturalTurnsConfig(testEnv()), null);
  for (const value of ["TRUE", "1", "yes", "on", " true", ""]) {
    assert.equal(testEnv({ NATURAL_TURNS_ENABLED: value }).NATURAL_TURNS_ENABLED, false, value);
  }
  assert.equal(testEnv({ NATURAL_TURNS_ENABLED: "true" }).NATURAL_TURNS_ENABLED, true);
});

test("natural turns default to the xAI documented VAD values and leave silence to the server", () => {
  assert.equal(XAI_VAD_THRESHOLD_DEFAULT, 0.85);
  assert.equal(XAI_VAD_PREFIX_MS_DEFAULT, 333);
  assert.deepEqual(naturalTurnsConfig(testEnv({ NATURAL_TURNS_ENABLED: "true" })), {
    vad: { threshold: 0.85, prefixPaddingMs: 333, silenceDurationMs: null },
    bargeMinMs: BARGE_MIN_MS_DEFAULT,
  });
  assert.deepEqual(
    naturalTurnsConfig(
      testEnv({
        NATURAL_TURNS_ENABLED: "true",
        VAD_THRESHOLD: "0.6",
        VAD_SILENCE_MS: "700",
        VAD_PREFIX_MS: " 200 ",
        BARGE_MIN_MS: "450",
      }),
    ),
    { vad: { threshold: 0.6, prefixPaddingMs: 200, silenceDurationMs: 700 }, bargeMinMs: 450 },
  );
  const blank = naturalTurnsConfig(
    testEnv({ NATURAL_TURNS_ENABLED: "true", VAD_THRESHOLD: "", VAD_SILENCE_MS: " ", VAD_PREFIX_MS: "", BARGE_MIN_MS: "" }),
  );
  assert.deepEqual(blank?.vad, { threshold: 0.85, prefixPaddingMs: 333, silenceDurationMs: null });
});

test("env parsing rejects bad numbers for the VAD and barge-in settings", () => {
  const bad: Record<string, string[]> = {
    VAD_THRESHOLD: ["abc", "0.95", "0.05", "-0.5", "1e-1", "NaN", "0.5.1"],
    VAD_SILENCE_MS: ["12.5", "-1", "10001", "abc", "0x10", "500ms", "Infinity"],
    VAD_PREFIX_MS: ["0x10", "-5", "10001", "3.3"],
    BARGE_MIN_MS: ["fast", "-1", "3001", "250.5"],
  };
  for (const [name, values] of Object.entries(bad)) {
    for (const value of values) {
      assert.throws(() => testEnv({ [name]: value }), new RegExp(name), `${name}=${value}`);
    }
  }
  assert.equal(testEnv({ VAD_SILENCE_MS: "0" }).VAD_SILENCE_MS, 0);
  assert.equal(testEnv({ VAD_THRESHOLD: ".5" }).VAD_THRESHOLD, 0.5);
  assert.equal(testEnv({ BARGE_MIN_MS: "0" }).BARGE_MIN_MS, 0);
});

test("switch off sends the identical session.update payload, on open and on handback", () => {
  assert.equal(JSON.stringify(sessionUpdate(agent, lead)), legacySessionUpdate());
  assert.equal(JSON.stringify(sessionUpdate(agent, lead, { natural: null })), legacySessionUpdate());

  for (const naturalTurns of [undefined, naturalTurnsConfig(testEnv())]) {
    const box = sessionBox({ naturalTurns });
    try {
      start(box);
      assert.equal(box.xai.raw.find((raw) => raw.includes('"session.update"')), legacySessionUpdate());
      box.session.beginOwnerTakeover();
      box.session.handBackToAssistant();
      assert.equal(
        box.xai.raw[lastIndexWhere(box.xai.sent, (event) => event.type === "session.update")],
        JSON.stringify({ type: "session.update", session: { turn_detection: { type: "server_vad" } } }),
      );
      assert.equal(box.events.some((event) => event.type === "natural_turns"), false);
    } finally {
      box.session.stop("test");
    }
  }
});

test("switch on sends the tuned server VAD and logs the effective values once per call", () => {
  const tuned = sessionUpdate(agent, lead, { natural: { vad: NATURAL.vad } }).session as Record<string, unknown>;
  assert.deepEqual(tuned.turn_detection, { type: "server_vad", threshold: 0.85, prefix_padding_ms: 333 });
  const silence = sessionUpdate(agent, lead, {
    natural: { vad: { threshold: 0.6, prefixPaddingMs: 200, silenceDurationMs: 700 } },
  }).session as Record<string, unknown>;
  assert.deepEqual(silence.turn_detection, {
    type: "server_vad",
    threshold: 0.6,
    prefix_padding_ms: 200,
    silence_duration_ms: 700,
  });
  const manual = sessionUpdate(agent, lead, { natural: { vad: NATURAL.vad }, manualTurns: true }).session as Record<
    string,
    unknown
  >;
  assert.equal(manual.turn_detection, null);

  const box = sessionBox({ naturalTurns: NATURAL });
  try {
    start(box);
    const opened = sessionUpdates(box)[0].session as Record<string, unknown>;
    assert.deepEqual(opened.turn_detection, { type: "server_vad", threshold: 0.85, prefix_padding_ms: 333 });
    box.session.beginOwnerTakeover();
    box.session.handBackToAssistant();
    const handback = sessionUpdates(box).at(-1)?.session as Record<string, unknown>;
    assert.deepEqual(handback.turn_detection, { type: "server_vad", threshold: 0.85, prefix_padding_ms: 333 });
    box.xai.emit("open");
    assert.equal(box.events.filter((event) => event.type === "natural_turns").length, 1);
    assert.equal(
      box.events.find((event) => event.type === "natural_turns")?.detail,
      "threshold=0.85 silenceMs=server prefixMs=333 bargeMinMs=600",
    );
    const logged = box.logs.filter((entry) => entry.message === "natural turns");
    assert.equal(logged.length, 1);
    assert.deepEqual(logged[0].extra, {
      callId: "call-natural",
      threshold: 0.85,
      silenceMs: "server",
      prefixMs: 333,
      bargeMinMs: 600,
    });
  } finally {
    box.session.stop("test");
  }
});

/** 10:52 PM in Houston on the night of call aa307e55. */
const NIGHT_OF_CALL = Date.parse("2026-10-29T03:52:00.000Z");

test("the callee's local clock gives the part of day, and an unknown zone gives none", () => {
  assert.deepEqual(localClock("America/Chicago", new Date(NIGHT_OF_CALL)), { time: "10:52 PM", partOfDay: "evening" });
  assert.equal(localClock("America/Chicago", new Date("2026-10-29T14:00:00.000Z"))?.partOfDay, "morning");
  assert.equal(localClock("America/Chicago", new Date("2026-10-29T19:30:00.000Z"))?.partOfDay, "afternoon");
  assert.equal(localClock("America/Chicago", new Date("2026-10-29T07:00:00.000Z"))?.partOfDay, "night");
  assert.equal(localClock("America/Los_Angeles", new Date(NIGHT_OF_CALL))?.time, "8:52 PM");
  assert.equal(localClock("Mars/Base", new Date(NIGHT_OF_CALL)), null);
  assert.equal(localClock(null, new Date(NIGHT_OF_CALL)), null);
});

test("a scripted greeting gets the callee's part of day, or a plain Hi", () => {
  const evening = { time: "10:52 PM", partOfDay: "evening" as const };
  assert.equal(
    fitGreetingToClock("Good morning, this is the owner's AI assistant, calling on his behalf.", evening),
    "Good evening, this is the owner's AI assistant, calling on his behalf.",
  );
  assert.equal(fitGreetingToClock("Hi, good afternoon! This is Alex.", evening), "Hi, good evening! This is Alex.");
  assert.equal(fitGreetingToClock("Good morning, this is Alex.", null), "Hi, this is Alex.");
  assert.equal(fitGreetingToClock("Good evening, this is Alex.", { time: "2:00 AM", partOfDay: "night" }), "Hi, this is Alex.");
  assert.equal(fitGreetingToClock("Hi, this is Alex, the owner's assistant.", evening), "Hi, this is Alex, the owner's assistant.");
});

test("natural turns append the same conversation guidance for every voice and call type, and off leaves prompts alone", () => {
  const clock = localClock("America/Chicago", new Date(NIGHT_OF_CALL));
  const plain = buildInstructions(agent, lead);
  assert.equal(buildInstructions(agent, lead, "lead", null), plain);
  const guided = buildInstructions(agent, lead, "lead", { clock });
  assert.ok(guided.startsWith(plain));
  const block = guided.slice(plain.length);
  for (const pattern of [
    /# Natural conversation/,
    /one or two short sentences/,
    /"got it" or "mm-hm"/,
    /keeps talking, stop and listen/,
    /do not restart your sentence from the top/i,
    /not a question\. Do not answer it/,
    /Do not greet again/,
    /about 10:52 PM, which is evening for them/,
    /say "Hi" or "Good evening"\. Never say good morning or good afternoon\./,
    /ends on a number, "and", or "um"/,
    /"\$159 tonight, got it\."/,
  ]) {
    assert.match(block, pattern);
  }
  assert.match(buildInstructions(agent, lead, "lead", { clock: null }), /Do not use a time-of-day greeting/);

  const call: PersonalCallView = {
    leadName: "Holiday Inn",
    notes: null,
    recipient: "the front desk",
    onBehalfOf: "The owner",
    goal: "Ask the front desk the rate for one king room tonight.",
    authority: null,
    voice: "eve",
    language: null,
    greeting: null,
    callMode: "phone_tree",
  };
  for (const voice of ["eve", "customvoice1", "customvoice2"]) {
    const personal = agentForPersonalCall({ ...call, voice }, agent, testEnv());
    const off = sessionUpdate(personal, lead, { instructionMode: "personal" }).session as { instructions: string };
    const on = sessionUpdate(personal, lead, {
      instructionMode: "personal",
      natural: { vad: NATURAL.vad, clock },
    }).session as { instructions: string };
    assert.equal(off.instructions, personal.instructions, voice);
    assert.equal(on.instructions, `${personal.instructions}${block}`, voice);
  }
});

test("with natural turns the scripted opening uses the callee's part of day", () => {
  const morning = { ...agent, disclosure: "Good morning, this is the owner's AI assistant, calling on his behalf." };
  const forced = (box: Box) =>
    box.xai.sent
      .filter((event) => (event.item as { type?: string } | undefined)?.type === "force_message")
      .map((event) => JSON.stringify(event));
  const on = sessionBox({ agent: morning, naturalTurns: NATURAL, timezone: "America/Chicago", now: () => NIGHT_OF_CALL });
  const off = sessionBox({ agent: morning, timezone: "America/Chicago", now: () => NIGHT_OF_CALL });
  try {
    for (const box of [on, off]) {
      start(box);
      box.xai.xai({ type: "session.updated" });
    }
    assert.match(forced(on)[0], /Good evening, this is the owner's AI assistant/);
    assert.match(JSON.stringify(sessionUpdates(on)[0]), /about 10:52 PM, which is evening for them/);
    assert.match(forced(off)[0], /Good morning, this is the owner's AI assistant/);
    assert.doesNotMatch(JSON.stringify(sessionUpdates(off)[0]), /Natural conversation/);
  } finally {
    on.session.stop("test");
    off.session.stop("test");
  }
});

/** 100 ms of μ-law silence-level audio, as xAI would send it. */
const CHUNK_100MS = Buffer.alloc(800, 0xff).toString("base64");

function media(box: Box): Record<string, unknown>[] {
  return box.twilio.filter((message) => message.event === "media");
}

test("latency events are recorded per turn and per barge-in, with the switch off", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = sessionBox();
  try {
    start(box);
    box.xai.xai({ type: "session.updated" });
    box.xai.xai({ type: "response.created", response: { id: "resp_open" } });
    box.xai.xai({ type: "response.output_audio.delta", response_id: "resp_open", item_id: "item_open", delta: CHUNK_100MS });
    box.xai.xai({ type: "response.done", response: { id: "resp_open" } });
    assert.equal(box.events.some((event) => event.type === "turn_latency"), false);

    box.xai.xai({ type: "input_audio_buffer.speech_started" });
    mock.timers.tick(900);
    box.xai.xai({ type: "input_audio_buffer.speech_stopped" });
    mock.timers.tick(300);
    box.xai.xai({ type: "response.created", response: { id: "resp_1" } });
    mock.timers.tick(420);
    box.xai.xai({ type: "response.output_audio.delta", response_id: "resp_1", item_id: "item_1", delta: CHUNK_100MS });
    box.xai.xai({ type: "response.output_audio.delta", response_id: "resp_1", item_id: "item_1", delta: CHUNK_100MS });
    const turns = box.events.filter((event) => event.type === "turn_latency");
    assert.deepEqual(turns, [{ type: "turn_latency", detail: "audioMs=720 twilioMs=720" }]);

    box.xai.xai({ type: "input_audio_buffer.speech_started" });
    assert.ok(box.twilio.some((message) => message.event === "clear"));
    assert.deepEqual(
      box.events.filter((event) => event.type === "barge_latency"),
      [{ type: "barge_latency", detail: "clearMs=0" }],
    );
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("latency summary gives p50 and p90 for get_call", async () => {
  const events = [
    ...[100, 900, 300, 500, 200, 700, 400, 800, 600, 1000].map((ms) => ({
      type: "turn_latency",
      detail: `audioMs=${ms} twilioMs=${ms + 5}`,
    })),
    { type: "barge_latency", detail: "clearMs=640" },
    { type: "barge_latency", detail: "clearMs=610" },
    { type: "hangup", detail: "caller_left" },
  ];
  assert.deepEqual(latencySummary(events), {
    turns: 10,
    audioMs: { p50: 500, p90: 900 },
    twilioMs: { p50: 505, p90: 905 },
    bargeIns: 2,
    bargeClearMs: { p50: 610, p90: 640 },
  });
  assert.deepEqual(latencySummary([]), { turns: 0, audioMs: null, twilioMs: null, bargeIns: 0, bargeClearMs: null });

  const { calls, store } = harness();
  try {
    const placed = await calls.placePersonal({
      to: consentedLead.phone,
      recipient: "the front desk",
      goal: "Ask the front desk the rate for one king room tonight.",
    });
    assert.equal(placed.httpStatus, 201);
    store.addEvent(placed.body.id, "turn_latency", "audioMs=700 twilioMs=710");
    store.addEvent(placed.body.id, "turn_latency", "audioMs=900 twilioMs=905");
    const detail = calls.detailBody(store.getCall(placed.body.id)!) as { latency: unknown };
    assert.deepEqual(detail.latency, {
      turns: 2,
      audioMs: { p50: 700, p90: 900 },
      twilioMs: { p50: 710, p90: 905 },
      bargeIns: 0,
      bargeClearMs: null,
    });
  } finally {
    store.close();
  }
});

test("a short acknowledgement is a backchannel, and anything with more to it is not", () => {
  for (const text of ["yeah", "Mm-hm.", "mhm", "uh huh", "Uh-huh.", "okay", "OK, got it.", "right", "I see.", "Yep, sure.", "hmm"]) {
    assert.equal(isBackchannel(text), true, text);
  }
  for (const text of ["", "wait", "No.", "yeah but what about tomorrow", "huh?", "okay so what's the rate", "stop", "[noise]"]) {
    assert.equal(isBackchannel(text), false, text);
  }
});

test("the barge-in decision waits out the window, keeps talking over a backchannel, and stops for real speech", () => {
  const base = { minMs: 600, text: "", stopped: false, voiceGapMs: 0, echoRisk: true };
  assert.equal(decideBarge({ ...base, elapsedMs: 100 }), "wait");
  assert.equal(decideBarge({ ...base, elapsedMs: 100, text: "wait, that's not" }), "barge");
  assert.equal(decideBarge({ ...base, elapsedMs: 300, text: "mm-hm", stopped: true }), "keep");
  assert.equal(decideBarge({ ...base, elapsedMs: 300, stopped: true }), "wait");
  assert.equal(decideBarge({ ...base, elapsedMs: 600 + BARGE_TRANSCRIPT_WAIT_MS, stopped: true }), "keep");
  assert.equal(decideBarge({ ...base, elapsedMs: 600, voiceGapMs: 40 }), "barge");
  assert.equal(decideBarge({ ...base, elapsedMs: 700, voiceGapMs: 500, text: "yeah" }), "wait");
  assert.equal(decideBarge({ ...base, elapsedMs: 600 + BARGE_DECIDE_MAX_MS, voiceGapMs: 900, text: "yeah" }), "keep");
  assert.equal(decideBarge({ ...base, elapsedMs: 600 + BARGE_DECIDE_MAX_MS, voiceGapMs: 900 }), "barge");
  // Nothing passed the echo guard since speech_started: our own audio, even if it was transcribed.
  assert.equal(decideBarge({ ...base, elapsedMs: 100, voiceGapMs: null, text: "is this a good time" }), "wait");
  assert.equal(decideBarge({ ...base, elapsedMs: 600, voiceGapMs: null, text: "is this a good time" }), "keep");
  assert.equal(decideBarge({ ...base, elapsedMs: 600, voiceGapMs: null, echoRisk: false }), "wait");
});

test("played audio for a truncate comes from Twilio marks, else from the send clock", () => {
  let now = 10_000;
  const tracker = new PlaybackTracker(() => now, 200);
  assert.equal(tracker.noteSent("item_1", 0, 100), null);
  assert.equal(tracker.noteSent("item_1", 0, 100), "pb-1");
  assert.equal(tracker.noteSent("item_1", 0, 200), "pb-2");
  assert.equal(tracker.aheadMs(), 400);
  now += 250;
  assert.deepEqual(tracker.unheard(), [{ itemId: "item_1", contentIndex: 0, playedMs: 250, sentMs: 400 }]);
  // Twilio reports the first 200 ms played 30 ms late, so the clock estimate is corrected down.
  now -= 40;
  assert.equal(tracker.noteMark("pb-1"), true);
  now += 40;
  assert.deepEqual(tracker.unheard(), [{ itemId: "item_1", contentIndex: 0, playedMs: 240, sentMs: 400 }]);
  assert.equal(tracker.noteMark("pb-9"), false);
  now += 1_000;
  assert.deepEqual(tracker.unheard(), []);
  assert.equal(tracker.aheadMs(), 0);

  tracker.noteSent("item_2", 0, 300);
  tracker.noteSent("item_3", 0, 300);
  now += 100;
  assert.deepEqual(tracker.unheard(), [
    { itemId: "item_2", contentIndex: 0, playedMs: 100, sentMs: 300 },
    { itemId: "item_3", contentIndex: 0, playedMs: 0, sentMs: 300 },
  ]);
  tracker.clear();
  assert.deepEqual(tracker.unheard(), []);
  assert.equal(tracker.aheadMs(), 0);
  assert.equal(tracker.noteSent(null, 0, 500), null);
  assert.equal(tracker.aheadMs(), 500);
});

const VOICE_20MS = Buffer.from(encodeMulaw(speechSamples(20))).toString("base64");
const QUIET_20MS = Buffer.alloc(160, 0xff).toString("base64");

/** Twilio inbound audio in 20 ms frames, with the clock moving in step. */
function inbound(box: Box, payload: string, ms: number): void {
  for (let at = 0; at < ms; at += 20) {
    box.session.onTwilioMessage(JSON.stringify({ event: "media", media: { payload, track: "inbound" } }));
    mock.timers.tick(20);
  }
}

function goLive(box: Box): void {
  start(box);
  box.xai.xai({ type: "session.updated" });
  box.xai.xai({ type: "response.created", response: { id: "resp_open" } });
  box.xai.xai({ type: "response.done", response: { id: "resp_open" } });
}

function assistantSays(box: Box, responseId: string, itemId: string, chunks: number): void {
  box.xai.xai({ type: "response.created", response: { id: responseId } });
  for (let i = 0; i < chunks; i += 1) {
    box.xai.xai({ type: "response.output_audio.delta", response_id: responseId, item_id: itemId, content_index: 0, delta: CHUNK_100MS });
  }
}

function sentOfType(box: Box, type: string): Record<string, unknown>[] {
  return box.xai.sent.filter((event) => event.type === type);
}

function cleared(box: Box): number {
  return box.twilio.filter((message) => message.event === "clear").length;
}

test("a backchannel inside the barge-in window does not stop the assistant", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = sessionBox({ naturalTurns: NATURAL });
  try {
    goLive(box);
    assistantSays(box, "resp_1", "item_1", 30);
    const clearsBefore = cleared(box);
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "user_2" });
    inbound(box, VOICE_20MS, 100);
    box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "user_2", transcript: "Mm-hm." });
    inbound(box, QUIET_20MS, 400);
    box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "user_2" });
    inbound(box, QUIET_20MS, 1_500);
    assert.equal(cleared(box), clearsBefore);
    assert.equal(sentOfType(box, "response.cancel").length, 0);
    assert.equal(sentOfType(box, "conversation.item.truncate").length, 0);
    assert.equal(box.events.some((event) => event.type === "barge_in"), false);
    assert.deepEqual(box.events.filter((event) => event.type === "backchannel").map((event) => event.detail), ["Mm-hm."]);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("caller speech that runs past the window clears Twilio, cancels the response, and truncates", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = sessionBox({ naturalTurns: NATURAL });
  try {
    goLive(box);
    assistantSays(box, "resp_1", "item_1", 30);
    const clearsBefore = cleared(box);
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "user_2" });
    inbound(box, VOICE_20MS, 580);
    assert.equal(cleared(box), clearsBefore, "still inside the window");
    inbound(box, VOICE_20MS, 40);
    assert.equal(cleared(box), clearsBefore + 1);
    assert.equal(sentOfType(box, "response.cancel").length, 1);
    assert.deepEqual(sentOfType(box, "conversation.item.truncate"), [
      { type: "conversation.item.truncate", item_id: "item_1", content_index: 0, audio_end_ms: 800 },
    ]);
    assert.deepEqual(box.events.filter((event) => event.type === "barge_latency"), [
      { type: "barge_latency", detail: "clearMs=600" },
    ]);
    assert.match(box.events.find((event) => event.type === "barge_in")?.detail ?? "", /reason=long_speech/);
    // Late audio from the cancelled response stays off the line.
    const mediaBefore = media(box).length;
    box.xai.xai({ type: "response.output_audio.delta", response_id: "resp_1", item_id: "item_1", delta: CHUNK_100MS });
    assert.equal(media(box).length, mediaBefore);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("words beyond an acknowledgement stop the assistant before the window ends", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = sessionBox({ naturalTurns: NATURAL });
  try {
    goLive(box);
    assistantSays(box, "resp_1", "item_1", 30);
    box.xai.xai({ type: "response.done", response: { id: "resp_1" } });
    const clearsBefore = cleared(box);
    inbound(box, VOICE_20MS, 100);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "user_2" });
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "user_2", transcript: "Wait, that's not" });
    assert.equal(cleared(box), clearsBefore + 1);
    // The response had finished generating, so there is nothing to cancel, only audio to drop.
    assert.equal(sentOfType(box, "response.cancel").length, 0);
    assert.equal(sentOfType(box, "conversation.item.truncate").length, 1);
    assert.match(box.events.find((event) => event.type === "barge_in")?.detail ?? "", /reason=words/);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("echo during playback never clears, even when xAI transcribes it", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const natural = sessionBox({ naturalTurns: NATURAL });
  const legacy = sessionBox();
  try {
    for (const box of [natural, legacy]) {
      goLive(box);
      assistantSays(box, "resp_1", "item_1", 30);
    }
    const before = { natural: cleared(natural), legacy: cleared(legacy) };
    for (const box of [natural, legacy]) {
      box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "user_2" });
      box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "user_2", transcript: "is this a good time" });
    }
    inbound(natural, QUIET_20MS, 2_000);
    natural.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "user_2" });
    inbound(natural, QUIET_20MS, 2_000);
    assert.equal(cleared(natural), before.natural);
    assert.equal(sentOfType(natural, "response.cancel").length, 0);
    assert.equal(sentOfType(natural, "conversation.item.truncate").length, 0);
    assert.equal(natural.events.some((event) => event.type === "barge_in"), false);
    // Without natural turns, the same speech_started still clears at once, as today.
    assert.equal(cleared(legacy), before.legacy + 1);
  } finally {
    natural.session.stop("test");
    legacy.session.stop("test");
    mock.timers.reset();
  }
});

test("the truncate audio_end_ms equals what the callee heard, and progress marks are only sent when on", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = sessionBox({ naturalTurns: NATURAL });
  const legacy = sessionBox();
  try {
    goLive(legacy);
    assistantSays(legacy, "resp_1", "item_1", 6);
    assert.equal(legacy.twilio.some((message) => message.event === "mark"), false);

    goLive(box);
    assistantSays(box, "resp_1", "item_1", 6);
    const marks = box.twilio.filter((message) => message.event === "mark").map((message) => (message.mark as { name: string }).name);
    assert.deepEqual(marks, ["pb-1", "pb-2", "pb-3"]);
    inbound(box, VOICE_20MS, 200);
    box.session.onTwilioMessage(JSON.stringify({ event: "mark", streamSid: "MZ1", mark: { name: "pb-1" } }));
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "user_2" });
    inbound(box, VOICE_20MS, 60);
    box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "user_2", transcript: "Sorry, one more thing" });
    // pb-1 marked 200 ms played when Twilio echoed it 200 ms in; 60 ms more have played since.
    assert.deepEqual(sentOfType(box, "conversation.item.truncate"), [
      { type: "conversation.item.truncate", item_id: "item_1", content_index: 0, audio_end_ms: 260 },
    ]);
  } finally {
    box.session.stop("test");
    legacy.session.stop("test");
    mock.timers.reset();
  }
});

test("if xAI refuses a truncate, it stays off for the call and the error is not put on the transcript", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const systemLines: string[] = [];
  const box = sessionBox({ naturalTurns: NATURAL, onSystemLine: (text) => systemLines.push(text) });
  try {
    goLive(box);
    assistantSays(box, "resp_1", "item_1", 30);
    inbound(box, VOICE_20MS, 100);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "user_2" });
    box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "user_2", transcript: "Hang on a second" });
    assert.equal(sentOfType(box, "conversation.item.truncate").length, 1);
    box.xai.xai({ type: "error", error: { message: "Unknown event type: conversation.item.truncate" } });
    assert.deepEqual(systemLines, []);
    assert.equal(box.events.filter((event) => event.type === "truncate_unsupported").length, 1);

    box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "user_2" });
    assistantSays(box, "resp_2", "item_2", 30);
    inbound(box, VOICE_20MS, 100);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "user_3" });
    box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "user_3", transcript: "No, the other one" });
    assert.equal(box.events.filter((event) => event.type === "barge_in").length, 2);
    assert.equal(sentOfType(box, "conversation.item.truncate").length, 1);

    // Other xAI errors still reach the transcript.
    mock.timers.tick(5_000);
    box.xai.xai({ type: "error", error: { message: "Rate limit reached" } });
    assert.deepEqual(systemLines, ["Rate limit reached"]);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("a reply xAI starts while the caller's speech is being judged waits for the verdict and is never cancelled", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const setup = () => {
    const box = sessionBox({ naturalTurns: NATURAL });
    goLive(box);
    assistantSays(box, "resp_1", "item_1", 30);
    box.xai.xai({ type: "response.done", response: { id: "resp_1" } });
    inbound(box, VOICE_20MS, 100);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "user_2" });
    inbound(box, VOICE_20MS, 100);
    box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "user_2" });
    // xAI answers before its transcript of the caller arrives.
    box.xai.xai({ type: "response.created", response: { id: "resp_2" } });
    box.xai.xai({ type: "response.output_audio.delta", response_id: "resp_2", item_id: "item_2", delta: "AAAA" });
    return box;
  };
  const replyIndex = (box: Box) =>
    box.twilio.findIndex((message) => message.event === "media" && (message.media as { payload: string }).payload === "AAAA");
  const question = setup();
  const backchannel = setup();
  const unknown = setup();
  try {
    for (const box of [question, backchannel, unknown]) {
      assert.equal(replyIndex(box), -1, "held until the caller's speech is judged");
    }

    const clearsBefore = cleared(question);
    question.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "user_2", transcript: "Which one?" });
    assert.equal(cleared(question), clearsBefore + 1);
    const clearAt = lastIndexWhere(question.twilio, (message) => message.event === "clear");
    assert.ok(replyIndex(question) > clearAt, "the answer plays right after the old audio is cut");
    assert.equal(sentOfType(question, "response.cancel").length, 0);

    const keepClears = cleared(backchannel);
    backchannel.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "user_2", transcript: "Mm-hm." });
    assert.equal(cleared(backchannel), keepClears);
    assert.ok(replyIndex(backchannel) >= 0);
    assert.equal(sentOfType(backchannel, "response.cancel").length, 0);

    const unknownClears = cleared(unknown);
    mock.timers.tick(NATURAL.bargeMinMs + BARGE_TRANSCRIPT_WAIT_MS);
    assert.equal(cleared(unknown), unknownClears);
    assert.ok(replyIndex(unknown) >= 0);
    assert.equal(sentOfType(unknown, "response.cancel").length, 0);
  } finally {
    for (const box of [question, backchannel, unknown]) box.session.stop("test");
    mock.timers.reset();
  }
});

function responseCreates(box: Box): Record<string, unknown>[] {
  return sentOfType(box, "response.create");
}

function openingDone(box: Box): void {
  start(box);
  box.xai.xai({ type: "session.updated" });
  box.xai.xai({ type: "response.created", response: { id: "resp_open" } });
  box.xai.xai({ type: "response.done", response: { id: "resp_open" } });
}

test("with natural turns the scripted opening is the only opening, and the model waits for the reply", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NIGHT_OF_CALL });
  const personal = { instructionMode: "personal" as const, onBehalfOf: "The owner" };
  const off = sessionBox(personal);
  const silent = sessionBox({ ...personal, naturalTurns: NATURAL });
  const answered = sessionBox({ ...personal, naturalTurns: NATURAL });
  try {
    for (const box of [off, silent, answered]) openingDone(box);
    // Today: the model speaks again right after the greeting.
    assert.deepEqual(responseCreates(off), [continueAfterDisclosure("personal")]);
    assert.deepEqual(responseCreates(silent), []);
    assert.deepEqual(responseCreates(answered), []);

    inbound(answered, VOICE_20MS, 200);
    answered.xai.xai({ type: "input_audio_buffer.speech_started" });
    mock.timers.tick(OPENING_YIELD_MS - 200 - 1);
    assert.deepEqual(responseCreates(silent), []);
    mock.timers.tick(1);
    const yielded = responseCreates(silent);
    assert.equal(yielded.length, 1);
    const instructions = (yielded[0].response as { instructions: string }).instructions;
    assert.match(instructions, /Do not greet again/);
    assert.match(instructions, /why you are calling, taken from the goal/);
    assert.doesNotMatch(instructions, /good (?:morning|afternoon|evening)\b(?! or)/i);
    assert.equal(silent.events.filter((event) => event.type === "opening_yield").length, 1);

    // The callee answered the greeting, so xAI replies to them and nothing extra is sent.
    mock.timers.tick(NO_REPLY_CHECK_IN_MS);
    assert.deepEqual(responseCreates(answered), []);
  } finally {
    for (const box of [off, silent, answered]) box.session.stop("test");
    mock.timers.reset();
  }
});

test("the yield after the opening is one short line from the purpose for every call type", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NIGHT_OF_CALL });
  const lead = sessionBox({ naturalTurns: NATURAL });
  const client = sessionBox({ naturalTurns: NATURAL, instructionMode: "client_service" });
  try {
    openingDone(lead);
    openingDone(client);
    mock.timers.tick(OPENING_YIELD_MS);
    const ask = (box: Box) => (responseCreates(box)[0]?.response as { instructions: string } | undefined)?.instructions ?? "";
    assert.match(ask(lead), /good time to talk/);
    assert.match(ask(client), /who you are speaking with/);
    for (const box of [lead, client]) {
      assert.match(ask(box), /Do not greet again/);
      assert.equal(responseCreates(box).length, 1);
    }
  } finally {
    lead.session.stop("test");
    client.session.stop("test");
    mock.timers.reset();
  }
});

test("on a phone tree, a model turn that calls person_reached is cut so the scripted greeting is the only opening", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NIGHT_OF_CALL });
  const opening = "Hi, this is Alex, the owner's assistant, calling on his behalf.";
  const make = (naturalTurns: NaturalTurns | null) =>
    sessionBox({ agent: { ...agent, disclosure: opening }, phoneTree: true, instructionMode: "personal", naturalTurns });
  const natural = make(NATURAL);
  const legacy = make(null);
  try {
    for (const box of [natural, legacy]) {
      start(box);
      box.xai.xai({ type: "session.updated" });
      box.xai.xai({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "ivr_1",
        transcript: "Yeah, front desk.",
      });
      box.xai.xai({ type: "response.created", response: { id: "resp_menu" } });
      box.xai.xai({ type: "response.function_call_arguments.done", name: "person_reached", call_id: "fn_1", arguments: "{}" });
      box.xai.xai({ type: "response.output_audio.delta", response_id: "resp_menu", item_id: "item_menu", delta: "BBBB" });
    }
    const spoke = (box: Box) =>
      box.twilio.some((message) => message.event === "media" && (message.media as { payload: string }).payload === "BBBB");
    assert.equal(spoke(legacy), true, "today the model's own opener reaches the callee");
    assert.equal(spoke(natural), false);
    assert.equal(sentOfType(natural, "response.cancel").length, 1);
    natural.xai.xai({ type: "response.done", response: { id: "resp_menu" } });
    natural.xai.xai({ type: "session.updated" });
    const forced = natural.xai.sent.filter((event) => JSON.stringify(event).includes(opening));
    assert.equal(forced.length, 1);
    natural.xai.xai({ type: "response.created", response: { id: "resp_greeting" } });
    natural.xai.xai({ type: "response.done", response: { id: "resp_greeting" } });
    assert.equal(responseCreates(natural).filter((event) => JSON.stringify(event).includes("opening greeting")).length, 0);
  } finally {
    natural.session.stop("test");
    legacy.session.stop("test");
    mock.timers.reset();
  }
});

test("a turn that trails off, ends on a number, or ends on um sounds unfinished", () => {
  for (const text of [
    "One hundred...",
    "one hundred",
    "It's one fifty-nine.",
    "It's 159.",
    "Um, let me check, it's, um",
    "The rate is",
    "Tuesday at 3",
    "For a king it would be —",
  ]) {
    assert.equal(soundsUnfinished(text), true, text);
  }
  for (const text of [
    "It's $159 a night.",
    "one fifty-nine dollars",
    "Yes, that works.",
    "Mm-hm.",
    "What time is it?",
    "I think so.",
    "See you then.",
    "",
    "[noise]",
  ]) {
    assert.equal(soundsUnfinished(text), false, text);
  }
});

interface Clerk extends Box {
  tools: string[];
  lines: string[];
}

function clerkBox(naturalTurns: NaturalTurns | null): Clerk {
  const tools: string[] = [];
  const lines: string[] = [];
  const box = sessionBox({
    naturalTurns,
    instructionMode: "personal",
    onBehalfOf: "The owner",
    onTool: (tool) => tools.push(tool.name),
    onAssistantLine: (_itemId, text) => lines.push(text),
  });
  return { ...box, tools, lines };
}

/** The clerk answers, pauses mid-number, and xAI ends the turn there. */
function clerkPausesMidNumber(box: Box, partial: string): void {
  openingDone(box);
  inbound(box, VOICE_20MS, 200);
  box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "user_rate" });
  inbound(box, VOICE_20MS, 400);
  box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "user_rate", transcript: partial });
  box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "user_rate" });
}

/** The premature wrap-up from call aa307e55. */
function modelSaysGoodbye(box: Box): void {
  box.xai.xai({ type: "response.created", response: { id: "resp_bye" } });
  box.xai.xai({ type: "response.output_audio.delta", response_id: "resp_bye", item_id: "item_bye", content_index: 0, delta: "CCCC" });
  box.xai.xai({
    type: "response.output_audio_transcript.done",
    response_id: "resp_bye",
    item_id: "item_bye",
    transcript: "Got it, one hundred tonight. Thanks so much, goodbye!",
  });
  box.xai.xai({ type: "response.function_call_arguments.done", response_id: "resp_bye", name: "end_call", call_id: "fn_end", arguments: "{}" });
  box.xai.xai({ type: "response.done", response: { id: "resp_bye" } });
}

function heard(box: Box, payload: string): boolean {
  return box.twilio.some((message) => message.event === "media" && (message.media as { payload: string }).payload === payload);
}

test("a goodbye on a half-said number is held, and dropped unheard when the caller keeps talking", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NIGHT_OF_CALL });
  const natural = clerkBox(NATURAL);
  const legacy = clerkBox(null);
  try {
    // The boxes share one clock, so the legacy call goes first and the hold is timed on its own.
    for (const box of [legacy, natural]) {
      clerkPausesMidNumber(box, "One hundred...");
      modelSaysGoodbye(box);
    }
    // Today the goodbye goes out at once and the call ends.
    assert.equal(heard(legacy, "CCCC"), true);
    assert.deepEqual(legacy.tools, ["end_call"]);

    assert.equal(heard(natural, "CCCC"), false);
    assert.deepEqual(natural.tools, []);
    assert.equal(natural.lines.some((line) => /goodbye/i.test(line)), false);

    mock.timers.tick(UNFINISHED_TURN_HOLD_MS - 300);
    inbound(natural, VOICE_20MS, 100);
    natural.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "user_rate_2" });
    assert.deepEqual(sentOfType(natural, "conversation.item.truncate"), [
      { type: "conversation.item.truncate", item_id: "item_bye", content_index: 0, audio_end_ms: 0 },
    ]);
    // The goodbye had finished generating, so there is nothing to cancel.
    assert.equal(sentOfType(natural, "response.cancel").length, 0);
    assert.match(natural.events.find((event) => event.type === "held_reply")?.detail ?? "", /reason=unfinished .*outcome=dropped/);
    mock.timers.tick(5_000);
    assert.equal(heard(natural, "CCCC"), false);
    assert.deepEqual(natural.tools, []);
    assert.deepEqual(natural.hangups, []);
    assert.equal(natural.session.takeoverBlock(), null);

    // The rest of the answer arrives, and the read-back plays once the clerk is clearly done.
    natural.xai.xai({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "user_rate_2",
      transcript: "fifty-nine dollars for tonight.",
    });
    natural.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "user_rate_2" });
    natural.xai.xai({ type: "response.created", response: { id: "resp_readback" } });
    natural.xai.xai({ type: "response.output_audio.delta", response_id: "resp_readback", item_id: "item_rb", delta: "DDDD" });
    assert.equal(heard(natural, "DDDD"), true);
  } finally {
    natural.session.stop("test");
    legacy.session.stop("test");
    mock.timers.reset();
  }
});

test("a held reply plays after the longer silence when the caller is done, and a finished transcript releases it early", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NIGHT_OF_CALL });
  const waits = clerkBox(NATURAL);
  const early = clerkBox(NATURAL);
  try {
    clerkPausesMidNumber(early, "It's one hundred");
    modelSaysGoodbye(early);
    assert.equal(heard(early, "CCCC"), false);
    early.xai.xai({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "user_rate",
      transcript: "It's one hundred and fifty-nine dollars.",
    });
    assert.equal(heard(early, "CCCC"), true);
    assert.deepEqual(early.tools, ["end_call"]);

    clerkPausesMidNumber(waits, "It's one fifty-nine.");
    modelSaysGoodbye(waits);
    assert.equal(heard(waits, "CCCC"), false);
    mock.timers.tick(UNFINISHED_TURN_HOLD_MS - 1);
    assert.equal(heard(waits, "CCCC"), false);
    mock.timers.tick(1);
    assert.equal(heard(waits, "CCCC"), true);
    assert.deepEqual(waits.tools, ["end_call"]);
    assert.ok(waits.lines.some((line) => /goodbye/i.test(line)));
    assert.match(waits.events.find((event) => event.type === "held_reply")?.detail ?? "", /reason=unfinished heldMs=\d+ outcome=played/);
    const latency = waits.events.find((event) => event.type === "turn_latency")?.detail ?? "";
    assert.match(latency, /^audioMs=0 twilioMs=1000$/);
  } finally {
    waits.session.stop("test");
    early.session.stop("test");
    mock.timers.reset();
  }
});

test("an opt-out is never held back", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NIGHT_OF_CALL });
  const optOuts: string[] = [];
  const box = sessionBox({ naturalTurns: NATURAL, instructionMode: "personal", onOptOut: (reason) => optOuts.push(reason) });
  try {
    clerkPausesMidNumber(box, "We are not interested in, um");
    box.xai.xai({ type: "response.created", response: { id: "resp_opt" } });
    box.xai.xai({
      type: "response.function_call_arguments.done",
      response_id: "resp_opt",
      name: "opt_out",
      call_id: "fn_opt",
      arguments: JSON.stringify({ reason: "Not interested." }),
    });
    assert.deepEqual(optOuts, ["Not interested."]);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

const HOTEL_GOAL = "Ask the Holiday Inn front desk the rate for one king room tonight.";

test("IVR menu options are read from the transcript, with the label before or after the key", () => {
  assert.deepEqual(
    menuOptions("Thank you for calling Holiday Inn Express. For reservations, press 1. For the front desk, press 2."),
    [
      { key: "1", label: "reservations" },
      { key: "2", label: "the front desk" },
    ],
  );
  assert.deepEqual(menuOptions("Press 1 for the front desk, 2 for reservations, or 0 for the operator."), [
    { key: "1", label: "the front desk" },
    { key: "2", label: "reservations" },
    { key: "0", label: "the operator" },
  ]);
  assert.deepEqual(menuOptions("For the front desk press one."), [{ key: "1", label: "the front desk" }]);
  assert.deepEqual(menuOptions("To speak with the front desk, please press 0."), [
    { key: "0", label: "speak with the front desk" },
  ]);
  assert.deepEqual(menuOptions("Press star to repeat this menu."), [{ key: "*", label: "repeat this menu" }]);
  assert.deepEqual(menuOptions("If you know your party's extension, you may dial it at any time."), []);
  assert.deepEqual(menuOptions("Please hold."), []);
});

const REX_GOAL = "Ask the front desk about tonight's rate and availability.";

test("a chunk presses at once only when it names where the call is going", () => {
  const hotel = { goal: HOTEL_GOAL, recipient: "Holiday Inn" };
  assert.deepEqual(exactMenuChoice("For reservations, press 1. For the front desk, press 2.", hotel), {
    key: "2",
    label: "the front desk",
  });
  // Call aa307e55's menu.
  assert.equal(exactMenuChoice("Press 1 for front desk.", hotel)?.key, "1");
  // The recipient names the destination too.
  assert.equal(exactMenuChoice("To speak with a pharmacist, press 4.", { goal: "Refill my prescription.", recipient: "pharmacist" })?.key, "4");
  assert.equal(exactMenuChoice("To speak to a representative, press 0.", { goal: "Speak to a representative about my claim." })?.key, "0");
  assert.equal(
    exactMenuChoice("For the Holiday Inn Express front desk, press 1.", hotel)?.key,
    "1",
    "a label that names the whole destination still counts",
  );
  // Sharing only the brand name is not the destination.
  assert.equal(exactMenuChoice("For Holiday Inn rewards members, press 3.", hotel), null);
  // REX's repro: availability is a topic, not a destination, and no synonym presses a key.
  assert.equal(exactMenuChoice("For reservations, press 1.", { goal: REX_GOAL }), null);
  assert.equal(exactMenuChoice("For reception, press 1.", hotel), null);
  // The topic of the goal is not where it is going.
  assert.equal(exactMenuChoice("For billing, press 2.", { goal: "Ask the front desk about billing for my stay." }), null);
  // A language menu answers itself. A language inside a mixed menu does not.
  assert.equal(exactMenuChoice("For English, press 1. Para español, oprima dos.", hotel)?.key, "1");
  assert.equal(exactMenuChoice("Para español, oprima dos. For English, press 1.", { ...hotel, language: "es" }), null);
  assert.equal(exactMenuChoice("For Spanish, press 2.", hotel), null);
  assert.equal(exactMenuChoice("For English, press 1. For reservations, press 2.", { goal: "Book a room." }), null);
  assert.equal(exactMenuChoice("Press star to repeat this menu.", hotel), null);
  assert.equal(exactMenuChoice("Please hold for the next available agent.", hotel), null);
});

test("after the menu settles, only an option fully named by the goal is pressed", () => {
  const rate = { goal: "Ask about tonight's rate for a king room." };
  const chunks = ["For reservations, press 1.", "For housekeeping, press 2.", "For room rates, press 3."];
  assert.deepEqual(settledMenuChoice(chunks, rate), { key: "3", label: "room rates" });
  assert.equal(settledMenuChoice(chunks.slice(0, 2), rate), null);
  // REX's repro on its own: nothing fits, so the model decides.
  assert.equal(settledMenuChoice(["For reservations, press 1."], { goal: REX_GOAL }), null);
  // Two equally named options: no guess.
  assert.equal(settledMenuChoice(["For rates, press 1.", "For availability, press 2."], { goal: REX_GOAL }), null);
  // A partly named option is not enough.
  assert.equal(settledMenuChoice(["For reservations and rates, press 1."], { goal: REX_GOAL }), null);
  assert.equal(settledMenuChoice(["For billing, press 1.", "For claims, press 2."], { goal: HOTEL_GOAL }), null);
  assert.equal(settledMenuChoice(["Para español, oprima dos.", "For English, press 1."], { goal: "Book a room." })?.key, "1");
});

test("a no-valid-response line is a retry, not a menu", () => {
  for (const text of [
    "I'm sorry, I did not receive a valid response.",
    "That is not a valid option.",
    "Invalid entry. Please try again.",
    "Sorry, I didn't get that.",
  ]) {
    assert.equal(isInvalidEntryLine(text), true, text);
  }
  for (const text of ["Press 1 for front desk.", "Please hold.", "Front desk, this is Maria."]) {
    assert.equal(isInvalidEntryLine(text), false, text);
  }
});

function treeBox(naturalTurns: NaturalTurns | null, goal = HOTEL_GOAL): Box {
  return sessionBox({
    naturalTurns,
    phoneTree: true,
    phoneTreeGoal: goal,
    instructionMode: "personal",
    lead: { name: "Holiday Inn", notes: null },
  });
}

function ivr(box: Box, text: string): void {
  box.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: `ivr-${box.xai.sent.length}`, transcript: text });
}

function menuPrompts(box: Box): string[] {
  return responseCreates(box)
    .map((event) => (event.response as { instructions: string }).instructions)
    .filter((instructions) => instructions.includes("phone menu"));
}

test("a menu key that matches the goal is pressed as soon as the prompt is transcribed", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NIGHT_OF_CALL });
  const natural = treeBox(NATURAL);
  const legacy = treeBox(null);
  try {
    for (const box of [natural, legacy]) {
      start(box);
      box.xai.xai({ type: "session.updated" });
      ivr(box, "Thank you for calling Holiday Inn Express.");
      ivr(box, "Press 1 for front desk.");
    }
    // No clock movement: the key goes out in the same tick as the transcript.
    assert.ok(media(natural).length > 0);
    assert.deepEqual(
      natural.events.filter((event) => event.type === "dtmf" || event.type === "phone_tree_menu_auto"),
      [
        { type: "dtmf", detail: "1" },
        { type: "phone_tree_menu_auto", detail: "key=1 label=front desk" },
      ],
    );
    assert.deepEqual(menuPrompts(natural), []);
    const note = natural.xai.sent.find(
      (event) => event.type === "conversation.item.create" && JSON.stringify(event).includes("was pressed for you"),
    );
    assert.ok(note);
    // Today the model is asked, and nothing is pressed until it answers.
    assert.equal(media(legacy).length, 0);
    assert.equal(menuPrompts(legacy).length, 1);

    // The press did not register and the menu plays again: it is pressed again, not skipped.
    mock.timers.tick(5_000);
    ivr(natural, "I'm sorry, I did not receive a valid response.");
    ivr(natural, "Press 1 for front desk.");
    assert.equal(natural.events.filter((event) => event.type === "dtmf").length, 2);
    assert.deepEqual(menuPrompts(natural), []);
  } finally {
    natural.session.stop("test");
    legacy.session.stop("test");
    mock.timers.reset();
  }
});

test("a menu with no goal match is put to the model once it finishes, and a repeat is answered at once", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NIGHT_OF_CALL });
  const goal = "Ask whether the hotel has a shuttle to the airport.";
  const natural = treeBox(NATURAL, goal);
  const legacy = treeBox(null, goal);
  try {
    for (const box of [natural, legacy]) {
      start(box);
      box.xai.xai({ type: "session.updated" });
      ivr(box, "For reservations, press 1.");
      ivr(box, "For the front desk, press 2.");
    }
    // Today the first line is put to the model and the second is skipped.
    assert.equal(menuPrompts(legacy).length, 1);
    assert.match(menuPrompts(legacy)[0], /For reservations, press 1/);

    assert.deepEqual(menuPrompts(natural), []);
    mock.timers.tick(MENU_SETTLE_MS);
    const first = menuPrompts(natural);
    assert.equal(first.length, 1);
    assert.match(first[0], /For reservations, press 1\. For the front desk, press 2\./);
    assert.doesNotMatch(first[0], /already played/);
    // The model answers without pressing anything.
    natural.xai.xai({ type: "response.created", response: { id: "resp_menu" } });
    natural.xai.xai({ type: "response.done", response: { id: "resp_menu" } });

    // The menu repeats: answered at once, never skipped.
    mock.timers.tick(5_000);
    ivr(natural, "I'm sorry, I did not receive a valid response.");
    assert.equal(menuPrompts(natural).length, 1);
    ivr(natural, "For reservations, press 1.");
    const second = menuPrompts(natural);
    assert.equal(second.length, 2);
    assert.match(second[1], /already played once/);
    assert.equal(natural.events.some((event) => event.type === "phone_tree_menu_skipped"), false);
    assert.equal(natural.events.some((event) => event.type === "dtmf"), false, "no key is guessed");
    assert.equal(media(natural).length, 0);

    for (const box of [legacy]) {
      mock.timers.tick(5_000);
      ivr(box, "For reservations, press 1.");
      assert.equal(box.events.some((event) => event.type === "phone_tree_menu_skipped"), true);
    }
  } finally {
    natural.session.stop("test");
    legacy.session.stop("test");
    mock.timers.reset();
  }
});

test("a reply the server asked for itself, such as the wrap-up, is never held or dropped", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NIGHT_OF_CALL });
  // 70 seconds: the one-minute wrap-up fires 10 seconds in.
  const box = sessionBox({ naturalTurns: NATURAL, instructionMode: "personal", maxCallSeconds: 70 });
  try {
    openingDone(box);
    mock.timers.tick(9_400);
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "user_rate" });
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "user_rate", transcript: "It's one hundred" });
    box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "user_rate" });
    mock.timers.tick(200);
    assert.equal(responseCreates(box).filter((event) => JSON.stringify(event).includes("About one minute is left")).length, 1);
    box.xai.xai({ type: "response.created", response: { id: "resp_wrap" } });
    box.xai.xai({ type: "response.output_audio.delta", response_id: "resp_wrap", item_id: "item_wrap", delta: "EEEE" });
    assert.equal(heard(box, "EEEE"), true);
    assert.equal(box.events.some((event) => event.type === "held_reply"), false);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

function dtmfKeys(box: Box): string[] {
  return box.events.filter((event) => event.type === "dtmf").map((event) => event.detail);
}

test("a menu split across three chunks presses the right option when it comes last, never an early one", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NIGHT_OF_CALL });
  const box = treeBox(NATURAL, REX_GOAL);
  try {
    start(box);
    box.xai.xai({ type: "session.updated" });
    ivr(box, "Thank you for calling the Holiday Inn Express.");
    ivr(box, "For reservations, press 1.");
    mock.timers.tick(400);
    ivr(box, "For housekeeping, press 2.");
    mock.timers.tick(400);
    assert.deepEqual(dtmfKeys(box), [], "nothing pressed before the front desk is offered");
    ivr(box, "For the front desk, press 3.");
    assert.deepEqual(dtmfKeys(box), ["3"]);
    mock.timers.tick(MENU_SETTLE_MS * 3);
    assert.deepEqual(dtmfKeys(box), ["3"]);
    assert.deepEqual(menuPrompts(box), []);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("a menu whose best option is only clear across all its chunks is pressed once the IVR goes quiet", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NIGHT_OF_CALL });
  const box = treeBox(NATURAL, "Ask about tonight's rate for a king room.");
  try {
    start(box);
    box.xai.xai({ type: "session.updated" });
    ivr(box, "For reservations, press 1.");
    mock.timers.tick(400);
    ivr(box, "For housekeeping, press 2.");
    mock.timers.tick(400);
    ivr(box, "For room rates, press 3.");
    mock.timers.tick(MENU_SETTLE_MS - 1);
    assert.deepEqual(dtmfKeys(box), [], "waits for the whole menu");
    mock.timers.tick(1);
    assert.deepEqual(dtmfKeys(box), ["3"]);
    assert.deepEqual(menuPrompts(box), []);
    assert.equal(box.events.find((event) => event.type === "phone_tree_menu_auto")?.detail, "key=3 label=room rates");
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("REX's repro: a lone reservations option with an availability goal presses nothing", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NIGHT_OF_CALL });
  const box = treeBox(NATURAL, REX_GOAL);
  try {
    start(box);
    box.xai.xai({ type: "session.updated" });
    ivr(box, "For reservations, press 1.");
    mock.timers.tick(MENU_SETTLE_MS * 3);
    assert.deepEqual(dtmfKeys(box), []);
    assert.equal(menuPrompts(box).length, 1, "the model decides");
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("with IVR audio on the line, a settled menu is judged 1.2 s after the IVR stops talking", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NIGHT_OF_CALL });
  const box = treeBox(NATURAL, "Ask about tonight's rate for a king room.");
  try {
    start(box);
    box.xai.xai({ type: "session.updated" });
    const chunks = ["For reservations, press 1.", "For housekeeping, press 2.", "For room rates, press 3."];
    for (const chunk of chunks) {
      inbound(box, VOICE_20MS, 1_200);
      // 500 ms of quiet commits the chunk, and its transcript lands 100 ms later.
      inbound(box, QUIET_20MS, 600);
      ivr(box, chunk);
      assert.deepEqual(dtmfKeys(box), []);
    }
    // The IVR's last loud frame came 620 ms ago: 600 ms of quiet after that frame's own 20 ms step.
    // The menu is judged 1200 ms after that frame.
    inbound(box, QUIET_20MS, MENU_SETTLE_MS - 620 - 20);
    assert.deepEqual(dtmfKeys(box), []);
    inbound(box, QUIET_20MS, 40);
    assert.deepEqual(dtmfKeys(box), ["3"]);
    assert.deepEqual(menuPrompts(box), []);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("a settled menu picks the best option across every chunk heard, not the first that fits", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NIGHT_OF_CALL });
  const box = treeBox(NATURAL, "Ask about tonight's rate for a king room.");
  try {
    start(box);
    box.xai.xai({ type: "session.updated" });
    ivr(box, "For rates, press 1.");
    mock.timers.tick(400);
    ivr(box, "For king room rates, press 2.");
    mock.timers.tick(400);
    ivr(box, "For housekeeping, press 3.");
    assert.deepEqual(dtmfKeys(box), []);
    mock.timers.tick(MENU_SETTLE_MS);
    assert.deepEqual(dtmfKeys(box), ["2"]);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

// ---- Review fixes: opt-out, forced lines, holds, tools, opening, menus, matcher, errors, reconnect ----

function pitch(box: Box, responseId: string, chunks: number, from = 0, payload = CHUNK_100MS): void {
  for (let i = from; i < from + chunks; i += 1) {
    box.xai.xai({ type: "response.output_audio.delta", response_id: responseId, item_id: `item_${responseId}`, content_index: 0, delta: payload });
  }
}

function indexOfSent(box: Box, match: (event: Record<string, unknown>) => boolean): number {
  return box.xai.sent.findIndex(match);
}

test("a short opt-out spoken over the assistant stops her at once, before the goodbye", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const optOuts: string[] = [];
  const box = sessionBox({ naturalTurns: NATURAL, onOptOut: (reason) => optOuts.push(reason) });
  try {
    openingDone(box);
    box.xai.xai({ type: "response.created", response: { id: "resp_pitch" } });
    pitch(box, "resp_pitch", 30);
    const before = cleared(box);
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u2" });
    inbound(box, VOICE_20MS, 300);
    box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "u2", transcript: "Stop calling me." });
    assert.equal(cleared(box), before + 1);
    assert.deepEqual(optOuts, ["Caller asked to stop."]);
    const cancelAt = indexOfSent(box, (event) => event.type === "response.cancel");
    const goodbyeAt = indexOfSent(box, (event) => JSON.stringify(event).includes(agent.goodbyeOptOut));
    assert.ok(cancelAt >= 0 && goodbyeAt > cancelAt, "the pitch is cancelled before the goodbye is sent");
    const mediaBefore = media(box).length;
    pitch(box, "resp_pitch", 10, 30);
    assert.equal(media(box).length, mediaBefore, "the rest of the pitch never plays");
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

function talkOver(box: Box): void {
  inbound(box, VOICE_20MS, 100);
  box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u_over" });
  inbound(box, VOICE_20MS, 800);
  box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "u_over", transcript: "Okay so anyway what I was saying" });
}

test("a forced human-claim correction is never cut by a barge-in", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = sessionBox({ naturalTurns: NATURAL, instructionMode: "personal", onBehalfOf: "The owner" });
  try {
    openingDone(box);
    box.xai.xai({ type: "response.created", response: { id: "resp_claim" } });
    box.xai.xai({ type: "response.output_audio_transcript.done", response_id: "resp_claim", item_id: "item_claim", transcript: "Yes, I'm a real person." });
    box.xai.xai({ type: "response.done", response: { id: "resp_claim" } });
    box.xai.xai({ type: "response.created", response: { id: "resp_fix" } });
    pitch(box, "resp_fix", 10, 0, "FIX1");
    const before = cleared(box);
    talkOver(box);
    pitch(box, "resp_fix", 10, 10, "FIX2");
    assert.equal(cleared(box), before);
    assert.equal(sentOfType(box, "response.cancel").length, 0);
    assert.ok(heard(box, "FIX2"), "the rest of the correction still plays");
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("a transfer announcement is never cut, so Twilio cannot return the transfer mark early", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  let transfers = 0;
  const box = sessionBox({
    naturalTurns: NATURAL,
    onTransfer: () => ({ ok: true, message: "", announcement: "I'm connecting you with a licensed agent now." }) as never,
    executeTransfer: async () => {
      transfers += 1;
      return { ok: true, message: "" };
    },
  });
  try {
    openingDone(box);
    box.xai.xai({ type: "response.created", response: { id: "resp_t" } });
    box.xai.xai({ type: "response.function_call_arguments.done", response_id: "resp_t", name: "transfer_to_human", call_id: "fn_t", arguments: "{}" });
    box.xai.xai({ type: "response.done", response: { id: "resp_t" } });
    box.xai.xai({ type: "response.created", response: { id: "resp_ann" } });
    pitch(box, "resp_ann", 40);
    box.xai.xai({ type: "response.done", response: { id: "resp_ann" } });
    const before = cleared(box);
    talkOver(box);
    await Promise.resolve();
    assert.equal(cleared(box), before);
    assert.equal(transfers, 0);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("the one-minute wrap-up is never cut by a barge-in", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  // 62 seconds: the wrap-up fires 2 seconds in.
  const box = sessionBox({ naturalTurns: NATURAL, instructionMode: "personal", maxCallSeconds: 62 });
  try {
    openingDone(box);
    mock.timers.tick(2_000);
    assert.equal(responseCreates(box).filter((event) => JSON.stringify(event).includes("About one minute")).length, 1);
    box.xai.xai({ type: "response.created", response: { id: "resp_wrap" } });
    pitch(box, "resp_wrap", 30);
    const before = cleared(box);
    talkOver(box);
    assert.equal(cleared(box), before);
    assert.equal(sentOfType(box, "response.cancel").length, 0);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("a response that starts while a reply is held first plays the held reply, and nothing is half-dropped", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  // 62 seconds: the wrap-up fires 2 seconds in, inside the hold.
  const box = sessionBox({ naturalTurns: NATURAL, instructionMode: "personal", maxCallSeconds: 62 });
  try {
    openingDone(box);
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "user_rate" });
    inbound(box, VOICE_20MS, 1_000);
    box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "user_rate", transcript: "It's one hundred" });
    box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "user_rate" });
    box.xai.xai({ type: "response.created", response: { id: "resp_a" } });
    box.xai.xai({ type: "response.output_audio.delta", response_id: "resp_a", item_id: "item_a", delta: "AAAA" });
    box.xai.xai({ type: "response.done", response: { id: "resp_a" } });
    assert.equal(heard(box, "AAAA"), false);
    mock.timers.tick(820);
    box.xai.xai({ type: "response.created", response: { id: "resp_wrap" } });
    box.xai.xai({ type: "response.output_audio.delta", response_id: "resp_wrap", item_id: "item_wrap", delta: "WRP1" });
    const order = media(box).map((message) => (message.media as { payload: string }).payload);
    assert.ok(order.indexOf("AAAA") >= 0 && order.indexOf("WRP1") > order.indexOf("AAAA"));
    inbound(box, VOICE_20MS, 100);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "user_rate_2" });
    box.xai.xai({ type: "response.output_audio.delta", response_id: "resp_wrap", item_id: "item_wrap", delta: "WRP2" });
    assert.ok(heard(box, "WRP2"), "the wrap-up plays whole");
    assert.deepEqual(sentOfType(box, "conversation.item.truncate"), []);
    assert.match(box.events.find((event) => event.type === "held_reply")?.detail ?? "", /outcome=played/);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("tool calls in a dropped reply are reported as not done, and an opt-out in flight is never discarded", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const tools: string[] = [];
  const box = sessionBox({ naturalTurns: NATURAL, onTool: (tool) => tools.push(tool.name) });
  try {
    openingDone(box);
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    inbound(box, VOICE_20MS, 1_000);
    box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "u1", transcript: "Sure, call me back Tuesday at 3" });
    box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u1" });
    box.xai.xai({ type: "response.created", response: { id: "resp_h" } });
    box.xai.xai({
      type: "response.function_call_arguments.done",
      response_id: "resp_h",
      name: "record_callback",
      call_id: "fn_cb",
      arguments: JSON.stringify({ product_interest: "auto", callback_time: "Tuesday at 3" }),
    });
    box.xai.xai({ type: "response.done", response: { id: "resp_h" } });
    mock.timers.tick(300);
    inbound(box, VOICE_20MS, 100);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u2" });
    assert.deepEqual(tools, []);
    const outputs = box.xai.sent.filter((event) => (event.item as { type?: string } | undefined)?.type === "function_call_output");
    assert.equal(outputs.length, 1);
    assert.equal((outputs[0].item as { call_id: string }).call_id, "fn_cb");
    assert.match((outputs[0].item as { output: string }).output, /"ok":false/);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }

  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const optOuts: string[] = [];
  const late = sessionBox({ naturalTurns: NATURAL, instructionMode: "personal", onOptOut: (reason) => optOuts.push(reason) });
  try {
    openingDone(late);
    inbound(late, VOICE_20MS, 200);
    late.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    inbound(late, VOICE_20MS, 1_000);
    late.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "u1", transcript: "Look, I'm not interested and I want you to, um" });
    late.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u1" });
    late.xai.xai({ type: "response.created", response: { id: "resp_h" } });
    late.xai.xai({ type: "response.output_audio.delta", response_id: "resp_h", item_id: "item_h", delta: "HHHH" });
    inbound(late, VOICE_20MS, 100);
    late.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u2" });
    assert.equal(sentOfType(late, "response.cancel").length, 1);
    // Generated before the cancel reached xAI.
    late.xai.xai({
      type: "response.function_call_arguments.done",
      response_id: "resp_h",
      name: "opt_out",
      call_id: "fn_opt",
      arguments: JSON.stringify({ reason: "Asked to be removed" }),
    });
    late.xai.xai({ type: "response.done", response: { id: "resp_h", status: "cancelled" } });
    assert.deepEqual(optOuts, ["Asked to be removed"]);
    assert.ok(late.xai.sent.some((event) => JSON.stringify(event).includes("I will not call this number again") || JSON.stringify(event).includes(agent.goodbyeOptOut)));
    assert.equal(heard(late, "HHHH"), false);
  } finally {
    late.session.stop("test");
    mock.timers.reset();
  }
});

test("the opening yield never fires after the callee has answered", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = sessionBox({ naturalTurns: NATURAL, instructionMode: "personal", onBehalfOf: "The owner" });
  try {
    start(box);
    box.xai.xai({ type: "session.updated" });
    box.xai.xai({ type: "response.created", response: { id: "resp_open" } });
    pitch(box, "resp_open", 20);
    // "Hello? Who is this?" over the end of the opening.
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    box.xai.xai({ type: "response.done", response: { id: "resp_open" } });
    inbound(box, VOICE_20MS, 800);
    box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u1" });
    box.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "Hello? Who is this?" });
    inbound(box, QUIET_20MS, 300);
    box.xai.xai({ type: "response.created", response: { id: "resp_1" } });
    pitch(box, "resp_1", 10);
    box.xai.xai({ type: "response.done", response: { id: "resp_1" } });
    inbound(box, QUIET_20MS, 1_000);
    const turnMark = box.twilio
      .filter((message) => message.event === "mark")
      .map((message) => (message.mark as { name: string }).name)
      .filter((name) => name.startsWith("turn-"))
      .at(-1);
    if (turnMark) box.session.onTwilioMessage(JSON.stringify({ event: "mark", streamSid: "MZ1", mark: { name: turnMark } }));
    inbound(box, QUIET_20MS, 2_500);
    assert.deepEqual(box.events.filter((event) => event.type === "opening_yield"), []);
    assert.equal(responseCreates(box).filter((event) => JSON.stringify(event).includes("have not answered yet")).length, 0);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("a menu that replays while the model is still answering is asked about once, when that answer ends", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NIGHT_OF_CALL });
  const box = treeBox(NATURAL, "Ask whether the hotel has a shuttle to the airport.");
  try {
    start(box);
    box.xai.xai({ type: "session.updated" });
    const menu = ["For reservations, press 1.", "For billing, press 2.", "For all other questions, press 3."];
    menu.forEach((line) => {
      ivr(box, line);
      mock.timers.tick(400);
    });
    mock.timers.tick(2_000);
    assert.equal(menuPrompts(box).length, 1);
    box.xai.xai({ type: "response.created", response: { id: "resp_menu1" } });
    // The replay starts while the model is still answering.
    for (const line of menu.slice(0, 2)) {
      ivr(box, line);
      mock.timers.tick(400);
    }
    assert.equal(menuPrompts(box).length, 1, "no prompt while the model is answering");
    box.xai.xai({ type: "response.done", response: { id: "resp_menu1" } });
    assert.equal(menuPrompts(box).length, 2, "the replay goes to the model once its answer ends");
    assert.match(menuPrompts(box)[1], /already played once/);
    box.xai.xai({ type: "response.created", response: { id: "resp_menu2" } });
    box.xai.xai({ type: "response.done", response: { id: "resp_menu2" } });
    ivr(box, menu[2]);
    mock.timers.tick(2_000);
    assert.equal(menuPrompts(box).length, 2, "the rest of the same replay asks nothing more");
    mock.timers.tick(6_000);
    menu.forEach((line) => {
      ivr(box, line);
      mock.timers.tick(400);
    });
    assert.equal(menuPrompts(box).length, 3, "a further replay is asked about once");
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("an unpunctuated menu with two keys gives each key its own label", () => {
  assert.deepEqual(menuOptions("For the front desk press 1 for reservations press 2"), [
    { key: "1", label: "the front desk" },
    { key: "2", label: "reservations" },
  ]);
  assert.deepEqual(menuOptions("press 1 for the front desk press 2 for reservations"), [
    { key: "1", label: "the front desk" },
    { key: "2", label: "reservations" },
  ]);
  assert.equal(
    settledMenuChoice(["For the front desk press 1 for reservations press 2"], {
      goal: "Make reservations for 2 nights at the Holiday Inn.",
      recipient: "Holiday Inn",
    })?.key,
    "2",
  );
});

test("only an error about the truncate turns truncation off", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const systemLines: string[] = [];
  const box = sessionBox({ naturalTurns: NATURAL, onSystemLine: (text) => systemLines.push(text) });
  try {
    goLive(box);
    assistantSays(box, "resp_1", "item_1", 30);
    inbound(box, VOICE_20MS, 100);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u2" });
    box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "u2", transcript: "Hang on a second" });
    assert.equal(sentOfType(box, "conversation.item.truncate").length, 1);
    box.xai.xai({ type: "error", error: { message: "Function call output item could not be added" } });
    assert.deepEqual(systemLines, ["Function call output item could not be added"]);
    assert.equal(box.events.some((event) => event.type === "truncate_unsupported"), false);
    box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u2" });
    assistantSays(box, "resp_2", "item_2", 30);
    inbound(box, VOICE_20MS, 100);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u3" });
    box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "u3", transcript: "No, the other one" });
    assert.equal(sentOfType(box, "conversation.item.truncate").length, 2, "truncation stays on");
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("the caller's line is stored before the reply it releases", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NIGHT_OF_CALL });
  const order: string[] = [];
  const box = sessionBox({
    naturalTurns: NATURAL,
    instructionMode: "personal",
    onUserLine: (_itemId, text) => order.push(`caller: ${text}`),
    onAssistantLine: (_itemId, text) => order.push(`assistant: ${text}`),
  });
  try {
    openingDone(box);
    order.length = 0;
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    inbound(box, VOICE_20MS, 400);
    box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u1" });
    box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "u1", transcript: "It's one hundred" });
    box.xai.xai({ type: "response.created", response: { id: "resp_r" } });
    box.xai.xai({ type: "response.output_audio_transcript.done", response_id: "resp_r", item_id: "item_r", transcript: "Got it." });
    box.xai.xai({ type: "response.done", response: { id: "resp_r" } });
    box.xai.xai({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "u1",
      transcript: "It's one hundred and fifty-nine dollars.",
    });
    assert.deepEqual(order.slice(-2), ["caller: It's one hundred and fifty-nine dollars.", "assistant: Got it."]);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

class ReconnectingSockets {
  sockets: FakeSocket[] = [];
  open = (): FakeSocket => {
    const socket = new FakeSocket();
    this.sockets.push(socket);
    return socket;
  };
  get current(): FakeSocket {
    return this.sockets[this.sockets.length - 1];
  }
}

test("a reconnect drops a held reply and starts the new socket clean", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NIGHT_OF_CALL });
  const sockets = new ReconnectingSockets();
  const box = sessionBox({ naturalTurns: NATURAL, instructionMode: "personal", openXai: sockets.open });
  try {
    box.session.onTwilioMessage(JSON.stringify({ event: "start", streamSid: "MZ1", start: { streamSid: "MZ1" } }));
    box.session.start();
    sockets.current.emit("open");
    sockets.current.xai({ type: "conversation.created", conversation: { id: "conv_1" } });
    sockets.current.xai({ type: "session.updated" });
    sockets.current.xai({ type: "response.created", response: { id: "resp_open" } });
    sockets.current.xai({ type: "response.done", response: { id: "resp_open" } });
    inbound(box, VOICE_20MS, 200);
    sockets.current.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    inbound(box, VOICE_20MS, 400);
    sockets.current.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "u1", transcript: "It's one hundred" });
    sockets.current.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u1" });
    sockets.current.xai({ type: "response.created", response: { id: "resp_held" } });
    sockets.current.emit("close", 1006, "");
    assert.equal(sockets.sockets.length, 2);
    sockets.current.emit("open");
    sockets.current.xai({ type: "session.updated" });
    mock.timers.tick(UNFINISHED_TURN_HOLD_MS + 100);
    sockets.current.xai({ type: "response.created", response: { id: "resp_new" } });
    sockets.current.xai({ type: "response.output_audio.delta", response_id: "resp_new", item_id: "item_new", delta: "NNNN" });
    assert.ok(heard(box, "NNNN"), "the new socket's reply is not caught in the old hold");
    assert.equal(box.events.some((event) => event.type === "held_reply"), false, "the old hold is never replayed");
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});
