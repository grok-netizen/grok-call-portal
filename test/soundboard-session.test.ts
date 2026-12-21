import assert from "node:assert/strict";
import test, { mock } from "node:test";
import type { NaturalTurns } from "../src/config.js";
import { SoundboardBoard } from "../src/soundboard/board.js";
import type { ClipLibrary, SoundboardClip, SoundboardClipId } from "../src/soundboard/clips.js";
import { encodeMulaw, mulawDecodeSample, speechSamples } from "../src/voice/beep.js";
import { resetMailboxes, signalMailbox } from "../src/voice/mailbox.js";
import { VoiceSession, type JsonSocket } from "../src/voice/session.js";
import { GOLDEN_CALLS, GOLDEN_OPTIONS, runGolden } from "./golden-session.js";
import { quietLog, testAgent } from "./helpers.js";

const agent = testAgent();
const lead = { name: "Jane Doe", notes: null };
const CALL = "call-sb";
const NATURAL: NaturalTurns = {
  vad: { threshold: 0.85, prefixPaddingMs: 333, silenceDurationMs: null },
  bargeMinMs: 600,
};

function scaled(samples: Int16Array, gain: number): Int16Array {
  return Int16Array.from(samples, (value) => Math.max(-32768, Math.min(32767, Math.round(value * gain))));
}

function clip(id: SoundboardClipId, label: string, ms: number, gain = 1): SoundboardClip {
  // Speech-like, so its echo looks like a voice and only its level can give it away.
  return { id, label, emoji: "🔔", durationMs: ms, samples: scaled(speechSamples(ms, 240), gain) };
}

/** A steady level with the 15 ms raised-cosine ends the real clips have, so any step in it would be a click of ours. */
function flat(id: SoundboardClipId, label: string, ms: number, value = 6000): SoundboardClip {
  const samples = new Int16Array((ms * 8000) / 1000);
  for (let i = 0; i < samples.length; i += 1) {
    const edge = Math.min(i, samples.length - 1 - i);
    const weight = edge < 120 ? 0.5 - 0.5 * Math.cos((Math.PI * edge) / 120) : 1;
    samples[i] = Math.round(value * weight);
  }
  return { id, label, emoji: "😱", durationMs: ms, samples };
}

function library(clips: SoundboardClip[]): ClipLibrary {
  return {
    clips,
    get: (id) => clips.find((item) => item.id === id) ?? null,
    preview: () => null,
  };
}

const LIBRARY = library([flat("fah", "FAH", 1_000), flat("bruh", "Bruh", 600, -5000), clip("taco-bell-bong", "Taco Bell bong", 2_000)]);

const CHUNK_100MS = Buffer.from(encodeMulaw(scaled(speechSamples(100, 150), 0.8))).toString("base64");
const LOUD_VOICE_20MS = Buffer.from(encodeMulaw(scaled(speechSamples(20, 200), 3))).toString("base64");
const QUIET_20MS = Buffer.alloc(160, 0xff).toString("base64");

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
  taps: string[];
  portalClears: number;
  events: { type: string; detail: string }[];
  states: Record<string, unknown>[];
  hangups: string[];
  board: SoundboardBoard;
  echoed: Set<string>;
}

type Options = ConstructorParameters<typeof VoiceSession>[0];

function soundBox(extra: Partial<Options> = {}, callId = CALL): Box {
  const states: Record<string, unknown>[] = [];
  const board = new SoundboardBoard({
    library: LIBRARY,
    log: quietLog(),
    notify: (_callId, message) => states.push(message as unknown as Record<string, unknown>),
    clock: () => Date.now(),
    now: () => Date.now(),
  });
  const box: Box = {
    session: null as unknown as VoiceSession,
    xai: new FakeSocket(),
    twilio: [],
    taps: [],
    portalClears: 0,
    events: [],
    states,
    hangups: [],
    board,
    echoed: new Set(),
  };
  box.session = new VoiceSession({
    callId,
    lead,
    agent,
    xaiBaseUrl: "wss://api.x.ai/v1/realtime",
    openXai: () => box.xai,
    maxCallSeconds: 600,
    log: quietLog(),
    onUserLine: () => {},
    onAssistantLine: () => {},
    onSystemLine: () => {},
    onOptOut: () => {},
    onTool: () => {},
    onHangup: (reason) => box.hangups.push(reason),
    onEvent: (type, detail) => box.events.push({ type, detail }),
    onAssistantFrame: (payload) => box.taps.push(payload),
    onAssistantClear: () => {
      box.portalClears += 1;
    },
    onTransfer: () => ({ ok: true, message: "", announcement: "Connecting you now." }),
    executeTransfer: async () => ({ ok: false, message: "no" }),
    soundboard: board.attach(callId),
    ...extra,
  });
  box.session.twilioSend = (payload) => box.twilio.push(JSON.parse(payload) as Record<string, unknown>);
  return box;
}

function start(box: Box): void {
  box.session.onTwilioMessage(JSON.stringify({ event: "start", streamSid: "MZ1", start: { streamSid: "MZ1" } }));
  box.session.start();
  box.xai.emit("open");
}

function chunks(box: Box, responseId: string, count: number, itemId = `item_${responseId}`): void {
  for (let i = 0; i < count; i += 1) {
    box.xai.xai({ type: "response.output_audio.delta", response_id: responseId, item_id: itemId, delta: CHUNK_100MS });
  }
}

/** Twilio plays everything sent so far and echoes every mark. */
function echoMarks(box: Box): void {
  for (const message of box.twilio) {
    if (message.event !== "mark") continue;
    const name = (message.mark as { name: string }).name;
    if (box.echoed.has(name)) continue;
    box.echoed.add(name);
    box.session.onTwilioMessage(JSON.stringify({ event: "mark", streamSid: "MZ1", mark: { name } }));
  }
}

/** Answered, the opening played and heard: the soundboard is open. */
function goLive(box: Box, natural = false): void {
  start(box);
  box.xai.xai({ type: "session.updated" });
  box.xai.xai({ type: "response.created", response: { id: "r0" } });
  chunks(box, "r0", 10);
  box.xai.xai({ type: "response.done", response: { id: "r0" } });
  if (!natural) {
    box.xai.xai({ type: "response.created", response: { id: "r1" } });
    box.xai.xai({ type: "response.done", response: { id: "r1" } });
  }
  assert.equal(box.session.soundboardBlock(), "disclosure", "the opening is still playing");
  advance(1_100);
  echoMarks(box);
  assert.equal(box.session.soundboardBlock(), null);
}

function inbound(box: Box, payload: string | ((index: number) => string), ms: number): void {
  for (let at = 0, index = 0; at < ms; at += 20, index += 1) {
    const frame = typeof payload === "string" ? payload : payload(index);
    box.session.onTwilioMessage(JSON.stringify({ event: "media", media: { payload: frame, track: "inbound" } }));
    advance(20);
  }
}

function media(messages: Record<string, unknown>[]): Buffer[] {
  return messages
    .filter((message) => message.event === "media")
    .map((message) => Buffer.from((message.media as { payload: string }).payload, "base64"));
}

function clears(box: Box): number {
  return box.twilio.filter((message) => message.event === "clear").length;
}

function played(box: Box): Record<string, unknown>[] {
  return box.events.filter((event) => event.type === "soundboard_play").map((event) => JSON.parse(event.detail) as Record<string, unknown>);
}

function rms(bytes: Uint8Array): number {
  let sum = 0;
  for (const byte of bytes) {
    const sample = mulawDecodeSample(byte);
    sum += sample * sample;
  }
  return Math.sqrt(sum / Math.max(1, bytes.length));
}

function notes(box: Box): string[] {
  return box.xai.sent
    .filter((event) => event.type === "conversation.item.create" && JSON.stringify(event).includes("sound effect"))
    .map((event) => ((event.item as { content: { text: string }[] }).content[0]?.text ?? ""));
}

function play(box: Box, clipId: string, owner = "portal-1") {
  return box.board.play({ callId: CALL, owner, clipId });
}

/** Mocked timers run every interval in one big tick at its end time, so time moves 20 ms at a time. */
function advance(ms: number): void {
  for (let left = ms; left > 0; left -= 20) mock.timers.tick(Math.min(20, left));
}

function withTimers(fn: () => void | Promise<void>) {
  return async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
    try {
      await fn();
    } finally {
      mock.timers.reset();
      resetMailboxes();
    }
  };
}

// test/natural-turns-off.test.ts pins the switch-off record to main's hashes. Here the switch is on
// with no clip played, and the call must send exactly what the switch-off call sends, byte for byte.
for (const [name, steps] of Object.entries(GOLDEN_CALLS)) {
  test(`switch on with no clip sends exactly what switch off sends: ${name}`, () => {
    const off = runGolden(VoiceSession, steps, GOLDEN_OPTIONS[name]);
    const board = new SoundboardBoard({
      library: LIBRARY,
      log: quietLog(),
      notify: () => {},
      clock: () => Date.now(),
      every: () => ({ cancel() {} }),
    });
    const on = runGolden(VoiceSession, steps, { ...GOLDEN_OPTIONS[name], soundboard: board.attach("golden") });
    assert.equal(on, off);
  });
}

test("with natural turns on, switch on with no clip still sends exactly what switch off sends", () => {
  const natural = { naturalTurns: NATURAL };
  for (const name of ["lead call with barge-in, tools, corrections, and goodbye", "takeover with the owner and the callee talking, then a plain handback"]) {
    const off = runGolden(VoiceSession, GOLDEN_CALLS[name], natural);
    const board = new SoundboardBoard({ library: LIBRARY, log: quietLog(), notify: () => {}, clock: () => Date.now(), every: () => ({ cancel() {} }) });
    const on = runGolden(VoiceSession, GOLDEN_CALLS[name], { ...natural, soundboard: board.attach("golden") });
    assert.equal(on, off, name);
  }
});

test(
  "a clip goes out in 20 ms frames about 100 ms ahead, then the call's audio goes straight to Twilio again",
  withTimers(() => {
    const box = soundBox();
    try {
      goLive(box);
      const before = box.twilio.length;
      assert.deepEqual(play(box, "bruh"), { type: "soundboard_ack", callId: CALL, clipId: "bruh", durationMs: 600 });
      const first = box.twilio.slice(before);
      assert.equal(first.length, 5, "100 ms of lead at once");
      assert.ok(media(first).every((frame) => frame.length === 160));
      advance(1_000);
      const frames = media(box.twilio.slice(before));
      assert.equal(frames.length, 30, "600 ms in 20 ms frames");
      // Back to passthrough: the next assistant chunk goes out as it came.
      box.xai.xai({ type: "response.created", response: { id: "r2" } });
      chunks(box, "r2", 1);
      const last = box.twilio.at(-1) as { event: string; media: { payload: string } };
      assert.equal(last.event, "media");
      assert.equal(last.media.payload, CHUNK_100MS);
      assert.deepEqual(played(box), [
        { clipId: "bruh", durationMs: 600, playedMs: 600, ducked: false, endedBy: "done", whileAi: false, whileTakeover: false },
      ]);
      // One context note for xAI, and the soundboard never asks for a response.
      assert.deepEqual(notes(box), ["[The caller's side heard a sound effect: \"Bruh\". Don't mention it unless they react to it.]"]);
      const note = box.xai.sent.find((event) => JSON.stringify(event).includes("sound effect"));
      assert.deepEqual(note, {
        type: "conversation.item.create",
        item: { type: "message", role: "system", content: [{ type: "input_text", text: notes(box)[0] }] },
      });
      const created = box.xai.sent.filter((event) => event.type === "response.create").length;
      assert.equal(created, 1, "only the disclosure follow-up");
      // The page heard about it: playing, then not.
      assert.ok(box.states.some((state) => state.playing === "bruh"));
      assert.deepEqual(box.states.at(-1), { type: "soundboard_state", callId: CALL, allowed: true, reason: null, playing: null });
    } finally {
      box.session.stop("test");
    }
  }),
);

test(
  "the soundboard_play event names the clip and how it went, and nothing about the call",
  withTimers(() => {
    const box = soundBox({ lead: { name: "Jane Doe", notes: "Lives at 12 Elm St, 713-555-0100" } });
    try {
      goLive(box);
      box.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "My number is 713 555 0100" });
      play(box, "fah");
      advance(200);
      box.board.stop(CALL);
      advance(400);
      const events = box.events.filter((event) => event.type === "soundboard_play");
      assert.equal(events.length, 1);
      const detail = JSON.parse(events[0].detail) as Record<string, unknown>;
      assert.deepEqual(Object.keys(detail).sort(), ["clipId", "ducked", "durationMs", "endedBy", "playedMs", "whileAi", "whileTakeover"]);
      assert.equal(detail.endedBy, "stop");
      assert.ok((detail.playedMs as number) > 0 && (detail.playedMs as number) < 1_000);
      for (const secret of ["Jane", "Doe", "713", "555", "0100", "Elm", "number", "MZ1", CALL]) {
        assert.equal(events[0].detail.includes(secret), false, secret);
      }
    } finally {
      box.session.stop("test");
    }
  }),
);

test(
  "a clip's own echo never counts as the callee: no barge-in, no accepted echo, no duck, nothing cancelled",
  withTimers(() => {
    const box = soundBox({ naturalTurns: NATURAL });
    try {
      goLive(box, true);
      const clearsBefore = clears(box);
      const sentBefore = box.xai.sent.length;
      const before = box.twilio.length;
      play(box, "taco-bell-bong");
      // The callee's phone sends the clip back 12 dB down, one frame late, while xAI's VAD fires on it.
      let echoed = 0;
      const echo = () => {
        const out = media(box.twilio.slice(before));
        const frame = out[Math.max(0, Math.min(out.length - 1, echoed++))] ?? Buffer.alloc(160, 0xff);
        return Buffer.from(encodeMulaw(Int16Array.from(frame, (byte) => Math.round(mulawDecodeSample(byte) * 0.25)))).toString("base64");
      };
      inbound(box, echo, 300);
      box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u_echo" });
      box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "u_echo", transcript: "bong" });
      inbound(box, echo, 900);
      box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u_echo" });
      advance(1_500);
      assert.equal(clears(box), clearsBefore, "nothing was cleared");
      assert.equal(box.events.some((event) => event.type === "barge_in"), false);
      assert.equal(box.xai.sent.slice(sentBefore).some((event) => event.type === "response.cancel"), false);
      assert.deepEqual(played(box).map((item) => [item.endedBy, item.ducked]), [["done", false]]);
    } finally {
      box.session.stop("test");
    }
  }),
);

test(
  "the callee talking over the assistant during a clip still stops the assistant, and the clip ducks and keeps going",
  withTimers(() => {
    const box = soundBox({ naturalTurns: NATURAL });
    try {
      goLive(box, true);
      play(box, "taco-bell-bong");
      box.xai.xai({ type: "response.created", response: { id: "r2" } });
      chunks(box, "r2", 30);
      advance(200);
      const clearsBefore = clears(box);
      inbound(box, LOUD_VOICE_20MS, 100);
      box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u2" });
      inbound(box, LOUD_VOICE_20MS, 700);
      assert.equal(clears(box), clearsBefore + 1, "the assistant was cleared");
      assert.match(box.events.find((event) => event.type === "barge_in")?.detail ?? "", /reason=long_speech/);
      assert.equal(box.xai.sent.filter((event) => event.type === "response.cancel").length, 1);
      // The clip is still going after the clear: frames keep coming, and they carry sound.
      const afterClear = box.twilio.length;
      advance(200);
      const frames = media(box.twilio.slice(afterClear));
      assert.ok(frames.length >= 9);
      assert.ok(frames.every((frame) => frame.length === 160 && rms(frame) > 200));
      advance(2_000);
      assert.deepEqual(played(box).map((item) => [item.endedBy, item.ducked, item.whileAi]), [["done", true, false]]);
    } finally {
      box.session.stop("test");
    }
  }),
);

test(
  "a phone clear drops the assistant's queued audio but not the clip, and the marks it held go out right after the clear",
  withTimers(() => {
    const box = soundBox();
    try {
      goLive(box);
      play(box, "taco-bell-bong");
      box.xai.xai({ type: "response.created", response: { id: "r2" } });
      chunks(box, "r2", 20);
      advance(100);
      const portalBefore = box.portalClears;
      const at = box.twilio.length;
      // Without natural turns, speech_started over the assistant clears at once, as today.
      box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u2" });
      const burst = box.twilio.slice(at);
      assert.equal(burst[0]?.event, "clear");
      assert.equal(box.portalClears, portalBefore + 1);
      advance(300);
      // Only the clip is left in the mix: it is quieter than clip plus assistant was.
      const frames = media(box.twilio.slice(at));
      assert.ok(frames.length > 10);
      assert.equal(played(box).length, 0, "the clip did not end");
      advance(2_000);
      assert.deepEqual(played(box).map((item) => item.endedBy), ["done"]);
      assert.equal(played(box)[0].playedMs, 2_000);
    } finally {
      box.session.stop("test");
    }
  }),
);

test(
  "Stop, a new clip, a transfer, an opt-out, end_call, and the call ending each stop the clip, with a fade",
  withTimers(() => {
    const cases: [string, (box: Box) => void, string][] = [
      ["stop", (box) => box.board.stop(CALL), "stop"],
      [
        "new clip",
        (box) => {
          assert.equal(play(box, "bruh", "portal-2").type, "soundboard_ack");
        },
        "replaced",
      ],
      [
        "transfer",
        (box) => {
          box.xai.xai({ type: "response.created", response: { id: "rt" } });
          box.xai.xai({ type: "response.function_call_arguments.done", response_id: "rt", name: "transfer_to_human", call_id: "t1", arguments: "{}" });
        },
        "blocked",
      ],
      [
        "opt-out",
        (box) => {
          box.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "u9", transcript: "Please stop calling me." });
        },
        "blocked",
      ],
      [
        "end_call",
        (box) => {
          box.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "u8", transcript: "Okay thanks, bye." });
          box.xai.xai({ type: "response.created", response: { id: "re" } });
          box.xai.xai({ type: "response.function_call_arguments.done", response_id: "re", name: "end_call", call_id: "e1", arguments: "{}" });
        },
        "blocked",
      ],
      ["call ends", (box) => box.session.noteRemoteClose(), "call_end"],
    ];
    for (const [name, end, endedBy] of cases) {
      const box = soundBox();
      try {
        goLive(box);
        play(box, "fah");
        advance(300);
        const at = box.twilio.length;
        end(box);
        advance(600);
        const ended = played(box)[0];
        assert.equal(ended?.clipId, "fah", name);
        assert.equal(ended?.endedBy, endedBy, name);
        assert.ok((ended?.playedMs as number) < 1_000, `${name}: cut short`);
        if (endedBy === "call_end") continue;
        // The last frames with the clip fade out: no sample jumps to silence. A cut from the clip's
        // steady 6000 would be a 6000 step; the 15 ms raised cosine is under 100 a sample, plus mu-law's step.
        const samples = media(box.twilio.slice(at))
          .filter((frame) => frame.length === 160)
          .flatMap((frame) => [...frame].map((byte) => mulawDecodeSample(byte)));
        assert.ok(samples.length >= 160, `${name}: mixed frames went out`);
        let jump = 0;
        for (let i = 1; i < samples.length; i += 1) jump = Math.max(jump, Math.abs(samples[i] - samples[i - 1]));
        assert.ok(jump < 1_500, `${name}: largest step ${jump}`);
      } finally {
        box.session.stop("test");
      }
    }
  }),
);

test(
  "the server refuses a clip in every blocked state, and says which",
  withTimers(() => {
    const check = (name: string, box: Box, reason: string) => {
      assert.equal(box.session.soundboardBlock(), reason, name);
      assert.deepEqual(play(box, "fah"), { type: "soundboard_denied", callId: CALL, reason }, name);
      assert.equal(box.twilio.filter((message) => message.event === "media" && (message.media as { payload: string }).payload.length < 300).length, 0, `${name}: nothing played`);
      box.session.stop("test");
      resetMailboxes();
    };

    check("before the call is answered", soundBox(), "not_answered");

    const amd = soundBox({ mode: "listen", mailbox: { liveAgent: agent, voicemailAgent: agent } });
    start(amd);
    check("while AMD decides", amd, "amd_pending");

    const machine = soundBox({ mode: "listen", mailbox: { liveAgent: agent, voicemailAgent: agent } });
    start(machine);
    signalMailbox(CALL, "voicemail");
    check("when AMD says a machine answered", machine, "machine");

    const voicemail = soundBox({ mode: "voicemail" });
    start(voicemail);
    voicemail.xai.xai({ type: "session.updated" });
    check("in voicemail mode", voicemail, "machine");

    const opening = soundBox();
    start(opening);
    opening.xai.xai({ type: "session.updated" });
    opening.xai.xai({ type: "response.created", response: { id: "r0" } });
    chunks(opening, "r0", 10);
    opening.xai.xai({ type: "response.done", response: { id: "r0" } });
    opening.xai.xai({ type: "response.created", response: { id: "r1" } });
    check("while the disclosure is still playing", opening, "disclosure");

    const tree = soundBox({ phoneTree: true, instructionMode: "personal", phoneTreeGoal: "Ask the front desk for the rate." });
    start(tree);
    tree.xai.xai({ type: "session.updated" });
    check("in a phone menu", tree, "phone_tree");

    const screening = soundBox({
      mode: "listen",
      mailbox: { liveAgent: agent, voicemailAgent: agent },
      screener: { onBehalfOf: "The owner", recipient: "Jane", goal: "Say hello.", message: null, voicemailBehavior: "leave_message" },
    });
    start(screening);
    screening.xai.xai({ type: "session.updated" });
    screening.xai.xai({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "s1",
      transcript: "Hi, if you record your name and reason for calling, I'll see if this person is available.",
    });
    check("during call screening", screening, "screening");

    const transfer = soundBox();
    goLive(transfer);
    transfer.xai.xai({ type: "response.created", response: { id: "rt" } });
    transfer.xai.xai({ type: "response.function_call_arguments.done", response_id: "rt", name: "transfer_to_human", call_id: "t1", arguments: "{}" });
    check("during a transfer", transfer, "transfer");

    const armed = soundBox();
    goLive(armed);
    armed.xai.xai({ type: "response.created", response: { id: "rt" } });
    armed.xai.xai({ type: "response.function_call_arguments.done", response_id: "rt", name: "transfer_to_human", call_id: "t1", arguments: "{}" });
    armed.xai.xai({ type: "response.done", response: { id: "rt" } });
    armed.xai.xai({ type: "response.created", response: { id: "ra" } });
    chunks(armed, "ra", 3);
    armed.xai.xai({ type: "response.done", response: { id: "ra" } });
    assert.ok(armed.twilio.some((message) => message.event === "mark" && (message.mark as { name: string }).name === "transfer"));
    check("while the transfer mark waits for the announcement to play", armed, "transfer");

    const whisper = soundBox({ mode: "whisper" });
    start(whisper);
    whisper.xai.xai({ type: "session.updated" });
    check("on a whisper session", whisper, "whisper");

    const optOut = soundBox();
    goLive(optOut);
    optOut.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "Take me off your list." });
    check("after an opt-out", optOut, "ending");

    const endCall = soundBox();
    goLive(endCall);
    endCall.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "No thanks." });
    endCall.xai.xai({ type: "response.created", response: { id: "re" } });
    endCall.xai.xai({ type: "response.function_call_arguments.done", response_id: "re", name: "end_call", call_id: "e1", arguments: "{}" });
    check("after end_call", endCall, "ending");

    const late = soundBox({ maxCallSeconds: 40 });
    goLive(late);
    advance(29_000);
    check("10 seconds from the time limit", late, "ending");
  }),
);

test(
  "a transfer that fails opens the soundboard again",
  withTimers(async () => {
    const box = soundBox();
    try {
      goLive(box);
      box.xai.xai({ type: "response.created", response: { id: "rt" } });
      box.xai.xai({ type: "response.function_call_arguments.done", response_id: "rt", name: "transfer_to_human", call_id: "t1", arguments: "{}" });
      box.xai.xai({ type: "response.done", response: { id: "rt" } });
      box.xai.xai({ type: "response.created", response: { id: "ra" } });
      chunks(box, "ra", 3);
      box.xai.xai({ type: "response.done", response: { id: "ra" } });
      assert.equal(box.session.soundboardBlock(), "transfer");
      box.session.onTwilioMessage(JSON.stringify({ event: "mark", streamSid: "MZ1", mark: { name: "transfer" } }));
      await Promise.resolve();
      await Promise.resolve();
      advance(1_000);
      echoMarks(box);
      assert.equal(box.session.soundboardBlock(), null);
    } finally {
      box.session.stop("test");
    }
  }),
);

test(
  "the opening must finish playing: a mark after it settles that, and a reconnect or a later correction does not lock the soundboard again",
  withTimers(() => {
    const box = soundBox({ naturalTurns: NATURAL });
    try {
      start(box);
      assert.equal(box.session.soundboardBlock(), "disclosure", "configuring");
      box.xai.xai({ type: "session.updated" });
      assert.equal(box.session.soundboardBlock(), "disclosure", "disclosing");
      box.xai.xai({ type: "response.created", response: { id: "r0" } });
      chunks(box, "r0", 20);
      box.xai.xai({ type: "response.done", response: { id: "r0" } });
      // The send clock says it ended at +2 s, but a mark after it is still out, so its echo is awaited.
      advance(2_500);
      assert.equal(box.session.soundboardBlock(), "disclosure");
      echoMarks(box);
      assert.equal(box.session.soundboardBlock(), null);
      // A correction later is a protected line too, but the opening has been heard.
      box.xai.xai({ type: "response.output_audio_transcript.done", response_id: "r0", item_id: "i0", transcript: "I am a real person." });
      box.xai.xai({ type: "response.created", response: { id: "rc" } });
      chunks(box, "rc", 5);
      assert.equal(box.session.soundboardBlock(), null);
    } finally {
      box.session.stop("test");
    }
  }),
);

test(
  "a disclosure cut short keeps the sounds locked: the callee talking over its end, or the owner taking over during it",
  withTimers(() => {
    // Natural turns off: the reply after the disclosure is already being made when the callee says hello.
    const barge = soundBox();
    try {
      start(barge);
      barge.xai.xai({ type: "session.updated" });
      barge.xai.xai({ type: "response.created", response: { id: "r0" } });
      chunks(barge, "r0", 40);
      barge.xai.xai({ type: "response.done", response: { id: "r0" } });
      barge.xai.xai({ type: "response.created", response: { id: "r1" } });
      advance(1_000);
      assert.equal(barge.session.soundboardBlock(), "disclosure");
      barge.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
      assert.equal(clears(barge), 1, "the barge-in cleared the rest of the disclosure, as it does today");
      assert.equal(barge.session.soundboardBlock(), "disclosure_cut");
      assert.deepEqual(play(barge, "fah"), { type: "soundboard_denied", callId: CALL, reason: "disclosure_cut" });
      barge.xai.xai({ type: "response.done", response: { id: "r1" } });
      advance(5_000);
      echoMarks(barge);
      assert.equal(barge.session.soundboardBlock(), "disclosure_cut", "still locked once the call settles");
    } finally {
      barge.session.stop("test");
    }

    const takeover = soundBox({ naturalTurns: NATURAL });
    try {
      start(takeover);
      takeover.xai.xai({ type: "session.updated" });
      takeover.xai.xai({ type: "response.created", response: { id: "r0" } });
      chunks(takeover, "r0", 40);
      takeover.xai.xai({ type: "response.done", response: { id: "r0" } });
      advance(1_000);
      takeover.session.beginOwnerTakeover();
      assert.equal(takeover.session.soundboardBlock(), "disclosure_cut");
      takeover.session.handBackToAssistant();
      advance(5_000);
      echoMarks(takeover);
      assert.equal(takeover.session.soundboardBlock(), "disclosure_cut");
    } finally {
      takeover.session.stop("test");
    }
  }),
);

test(
  "on a phone-tree call the owner answered first, the disclosure said at the handback is the opening: cut short, it locks the sounds",
  withTimers(() => {
    const run = (cut: boolean) => {
      const box = soundBox({ phoneTree: true, instructionMode: "personal", phoneTreeGoal: "Ask the front desk for the rate." });
      try {
        start(box);
        box.xai.xai({ type: "session.updated" });
        assert.equal(box.session.soundboardBlock(), "phone_tree");
        box.session.beginOwnerTakeover();
        assert.equal(box.session.soundboardBlock(), "disclosure", "nothing has disclosed the AI yet");
        box.session.handBackToAssistant();
        box.xai.xai({ type: "response.created", response: { id: "rd" } });
        chunks(box, "rd", 30);
        box.xai.xai({ type: "response.done", response: { id: "rd" } });
        advance(500);
        if (cut) box.session.beginOwnerTakeover();
        else {
          advance(3_000);
          echoMarks(box);
        }
        return box.session.soundboardBlock();
      } finally {
        box.session.stop("test");
      }
    };
    assert.equal(run(true), "disclosure_cut");
    assert.equal(run(false), null);
  }),
);

test(
  "taking over right after the disclosure has played locks nothing, though the mark after it has not come back",
  withTimers(() => {
    const box = soundBox();
    try {
      start(box);
      box.xai.xai({ type: "session.updated" });
      box.xai.xai({ type: "response.created", response: { id: "r0" } });
      chunks(box, "r0", 10);
      box.xai.xai({ type: "response.done", response: { id: "r0" } });
      box.xai.xai({ type: "response.created", response: { id: "r1" } });
      chunks(box, "r1", 10);
      box.xai.xai({ type: "response.done", response: { id: "r1" } });
      // The disclosure ended 150 ms ago by the send clock. The mark after the reply is still out.
      advance(1_160);
      assert.equal(box.session.soundboardBlock(), "disclosure", "not known to have played yet");
      box.session.beginOwnerTakeover();
      assert.ok(clears(box) >= 1);
      assert.equal(box.session.soundboardBlock(), null);
      assert.equal(play(box, "bruh").type, "soundboard_ack");
    } finally {
      box.session.stop("test");
    }
  }),
);

test(
  "a transfer fallback is the same call coming back, so its sounds open once its first line has played",
  withTimers(() => {
    const box = soundBox({ mode: "transfer_fallback" });
    try {
      start(box);
      box.xai.xai({ type: "session.updated" });
      box.xai.xai({ type: "response.created", response: { id: "rf" } });
      chunks(box, "rf", 5);
      box.xai.xai({ type: "response.done", response: { id: "rf" } });
      box.xai.xai({ type: "response.created", response: { id: "rg" } });
      box.xai.xai({ type: "response.done", response: { id: "rg" } });
      advance(600);
      echoMarks(box);
      assert.equal(box.session.soundboardBlock(), null);
    } finally {
      box.session.stop("test");
    }
  }),
);

test(
  "the cooldown, the per-call cap, and two plays in the same instant",
  withTimers(() => {
    // The silence check-in and goodbye stay out of the way of a minute of plays.
    const box = soundBox({ noReplyCheckInMs: 30_000, noReplyGoodbyeMs: 60_000 });
    try {
      goLive(box);
      assert.equal(play(box, "bruh").type, "soundboard_ack");
      // The same session again in the same instant: the first claim is already there.
      const again = play(box, "bruh");
      assert.equal(again.type, "soundboard_denied");
      assert.equal((again as { reason: string }).reason, "cooldown");
      assert.equal((again as { retryAfterMs: number }).retryAfterMs, 3_000);
      advance(1_000);
      assert.equal((play(box, "bruh") as { retryAfterMs: number }).retryAfterMs, 2_000);
      // Another portal session has its own cooldown, and its clip replaces the one playing.
      assert.equal(play(box, "fah", "portal-2").type, "soundboard_ack");
      for (let n = 3; n <= 19; n += 1) {
        advance(3_000);
        assert.equal(play(box, "bruh").type, "soundboard_ack", `play ${n}`);
        echoMarks(box);
      }
      advance(3_000);
      // Two sessions in the same instant for the last play: exactly one gets it.
      const race = [play(box, "fah", "portal-1"), play(box, "fah", "portal-4")];
      assert.deepEqual(race.map((reply) => reply.type), ["soundboard_ack", "soundboard_denied"]);
      assert.equal((race[1] as { reason: string }).reason, "cap");
      advance(3_000);
      assert.deepEqual(play(box, "bruh"), { type: "soundboard_denied", callId: CALL, reason: "cap" });
      assert.deepEqual(play(box, "fah", "portal-3"), { type: "soundboard_denied", callId: CALL, reason: "cap" });
      advance(3_000);
      assert.equal(box.states.at(-1)?.reason, "cap");
      assert.equal(box.states.at(-1)?.allowed, false);
      // A refused play spends nothing: the 20 that played are the 20 events.
      assert.equal(played(box).length, 20);
    } finally {
      box.session.stop("test");
    }
  }),
);

test(
  "the AI note: held while a cancel settles, sent once it does, and dropped when the call is ending",
  withTimers(() => {
    const box = soundBox({ naturalTurns: NATURAL });
    try {
      goLive(box, true);
      box.xai.xai({ type: "response.created", response: { id: "r2" } });
      chunks(box, "r2", 5);
      box.session.beginOwnerTakeover();
      assert.equal(box.xai.sent.at(-3)?.type, "response.cancel");
      play(box, "bruh");
      advance(200);
      assert.deepEqual(notes(box), [], "a cancel is settling");
      box.xai.xai({ type: "response.done", response: { id: "r2", status: "cancelled" } });
      advance(40);
      assert.equal(notes(box).length, 1);
      box.session.handBackToAssistant();
      advance(3_000);

      const ending = soundBox({ naturalTurns: NATURAL }, CALL);
      goLive(ending, true);
      ending.xai.xai({ type: "response.created", response: { id: "r2" } });
      chunks(ending, "r2", 5);
      ending.session.beginOwnerTakeover();
      ending.board.play({ callId: CALL, owner: "portal-9", clipId: "fah" });
      ending.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "Remove me from your list." });
      ending.xai.xai({ type: "response.done", response: { id: "r2", status: "cancelled" } });
      advance(2_000);
      assert.deepEqual(notes(ending), [], "never sent once the call is ending");
      ending.session.stop("test");
    } finally {
      box.session.stop("test");
    }
  }),
);

test(
  "portal listen gets the mixed frame, once, while a clip plays, and never the owner's own mic in it",
  withTimers(() => {
    const box = soundBox();
    try {
      goLive(box);
      const tapsBefore = box.taps.length;
      play(box, "taco-bell-bong");
      box.xai.xai({ type: "response.created", response: { id: "r2" } });
      chunks(box, "r2", 5);
      advance(400);
      const taps = box.taps.slice(tapsBefore).map((payload) => Buffer.from(payload, "base64"));
      assert.ok(taps.length >= 20);
      assert.ok(taps.every((frame) => frame.length === 160), "no raw 100 ms chunk was tapped as well");
      const wire = media(box.twilio).slice(-taps.length);
      assert.equal(taps.length, wire.length, "one tap per frame on the phone");
      // Takeover: the phone gets the owner and the clip; the tap gets only the clip, since the owner's mic reaches listeners on its own.
      advance(1_000);
      box.session.beginOwnerTakeover();
      play(box, "fah", "portal-2");
      const mic = Buffer.from(encodeMulaw(scaled(speechSamples(20, 130), 2))).toString("base64");
      const at = box.taps.length;
      const wireAt = box.twilio.length;
      for (let i = 0; i < 20; i += 1) {
        box.session.injectOwnerMulaw(mic);
        advance(20);
      }
      const tapped = box.taps.slice(at).map((payload) => Buffer.from(payload, "base64"));
      const sent = media(box.twilio.slice(wireAt)).filter((frame) => frame.length === 160);
      assert.ok(tapped.length >= 15 && sent.length >= 15);
      const tapLevel = tapped.reduce((sum, frame) => sum + rms(frame), 0) / tapped.length;
      const wireLevel = sent.reduce((sum, frame) => sum + rms(frame), 0) / sent.length;
      assert.ok(wireLevel > tapLevel * 1.5, `phone ${wireLevel.toFixed(0)} vs tap ${tapLevel.toFixed(0)}`);
    } finally {
      box.session.stop("test");
    }
  }),
);

test(
  "a takeover mid-clip mixes the owner's mic with the clip, and handing back keeps the clip going with no gap",
  withTimers(() => {
    const box = soundBox();
    try {
      goLive(box);
      play(box, "taco-bell-bong");
      advance(300);
      box.session.beginOwnerTakeover();
      const mic = Buffer.from(encodeMulaw(scaled(speechSamples(20, 130), 1.5))).toString("base64");
      for (let i = 0; i < 25; i += 1) {
        box.session.injectOwnerMulaw(mic);
        advance(20);
      }
      assert.equal(played(box).length, 0);
      const at = box.twilio.length;
      box.session.handBackToAssistant();
      for (let i = 0; i < 10; i += 1) advance(20);
      const after = media(box.twilio.slice(at)).filter((frame) => frame.length === 160);
      assert.ok(after.length >= 9, `frames kept coming after the handback: ${after.length}`);
      advance(2_000);
      assert.deepEqual(played(box).map((item) => [item.endedBy, item.whileTakeover]), [["done", false]]);
      const takeover = box.events.find((event) => event.type === "takeover_audio")?.detail ?? "";
      assert.match(takeover, /received=25 injected=25 dropped=0/);
    } finally {
      box.session.stop("test");
    }
  }),
);

test(
  "a clip started while the owner holds the call says so in its event",
  withTimers(() => {
    const box = soundBox();
    try {
      goLive(box);
      box.session.beginOwnerTakeover();
      play(box, "bruh");
      const mic = Buffer.from(encodeMulaw(scaled(speechSamples(20, 130), 1.5))).toString("base64");
      for (let i = 0; i < 40; i += 1) {
        box.session.injectOwnerMulaw(mic);
        advance(20);
      }
      assert.deepEqual(played(box).map((item) => [item.endedBy, item.whileTakeover]), [["done", true]]);
    } finally {
      box.session.stop("test");
    }
  }),
);

test(
  "a clip while the assistant's reply is already queued at Twilio re-times that reply under the clip",
  withTimers(() => {
    const box = soundBox({ naturalTurns: NATURAL });
    try {
      goLive(box, true);
      box.xai.xai({ type: "response.created", response: { id: "r2" } });
      chunks(box, "r2", 30, "item_r2");
      box.xai.xai({ type: "response.done", response: { id: "r2" } });
      advance(500);
      const at = box.twilio.length;
      const portalBefore = box.portalClears;
      play(box, "bruh");
      const burst = box.twilio.slice(at);
      assert.equal(burst[0]?.event, "clear", "Twilio gives back what it had not played");
      assert.equal(box.portalClears, portalBefore + 1);
      // The rest of the reply plays under the clip, paced, with its progress marks re-sent after their audio.
      advance(4_000);
      const frames = media(box.twilio.slice(at));
      assert.ok(frames.every((frame) => frame.length === 160));
      const replayedMs = frames.length * 20;
      assert.ok(replayedMs >= 2_400 && replayedMs <= 2_700, `replayed ${replayedMs} ms`);
      const resent = box.twilio
        .slice(at)
        .filter((message) => message.event === "mark")
        .map((message) => (message.mark as { name: string }).name);
      assert.ok(resent.filter((name) => name.startsWith("pb-")).length >= 10);
      assert.deepEqual(played(box).map((item) => [item.endedBy, item.whileAi]), [["done", true]]);
    } finally {
      box.session.stop("test");
    }
  }),
);

test(
  "key presses on a phone-tree call stop a clip at once, so the tones go out unmixed",
  withTimers(() => {
    const box = soundBox({ phoneTree: true, instructionMode: "personal", phoneTreeGoal: "Ask for the rate." });
    try {
      start(box);
      box.xai.xai({ type: "session.updated" });
      box.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "p1", transcript: "Front desk, this is Maria, how can I help you?" });
      box.xai.xai({ type: "session.updated" });
      box.xai.xai({ type: "response.created", response: { id: "r0" } });
      chunks(box, "r0", 10);
      box.xai.xai({ type: "response.done", response: { id: "r0" } });
      box.xai.xai({ type: "response.created", response: { id: "r1" } });
      box.xai.xai({ type: "response.done", response: { id: "r1" } });
      advance(1_500);
      echoMarks(box);
      assert.equal(box.session.soundboardBlock(), null);
      play(box, "taco-bell-bong");
      advance(200);
      const at = box.twilio.length;
      box.xai.xai({ type: "response.created", response: { id: "rd" } });
      box.xai.xai({ type: "response.function_call_arguments.done", response_id: "rd", name: "send_digits", call_id: "d1", arguments: JSON.stringify({ digits: "1" }) });
      assert.deepEqual(played(box).map((item) => item.endedBy), ["blocked"]);
      const after = box.twilio.slice(at);
      assert.equal(after[0]?.event, "clear");
      advance(200);
      assert.equal(media(box.twilio.slice(at)).length, media(after).length, "no mixed frame after the tones");
    } finally {
      box.session.stop("test");
    }
  }),
);
