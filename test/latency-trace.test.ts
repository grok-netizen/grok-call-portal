import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { latencySwitches } from "../src/voice/media-stream.js";
import { FAST_HANDBACK_REPLY_WAIT_MS, HANDBACK_REPLY_WAIT_MS } from "../src/voice/session.js";
import { consentedLead, harness, testEnv } from "./helpers.js";
import { openStream } from "./stream-capture.js";
import {
  NATURAL,
  QUIET_20MS,
  VOICE_20MS,
  assistantSays,
  callerTurn,
  chunk,
  eventsOf,
  field,
  goLive,
  inbound,
  say,
  sentOfType,
  sessionBox,
  start,
  takeoverAndBack,
  withClock,
} from "./latency-helpers.js";

test("LATENCY_TRACE_ENABLED off: a call writes no turn_trace or opener_trace, only today's latency events", () => {
  withClock((boxes) => {
    const box = sessionBox({ naturalTurns: NATURAL });
    boxes.push(box);
    goLive(box);
    callerTurn(box, "u1", "Is Friday still on?");
    mock.timers.tick(300);
    assistantSays(box, "r1", 3);
    assert.equal(eventsOf(box, "turn_latency").length, 1);
    assert.deepEqual(eventsOf(box, "turn_trace"), []);
    assert.deepEqual(eventsOf(box, "opener_trace"), []);
  });
});

test("turn_trace: an auto reply's created, first audio, and wire times from speech_stopped, with xAI's silence setting", () => {
  withClock((boxes) => {
    const box = sessionBox({ latencyTrace: true });
    boxes.push(box);
    goLive(box);
    // Without natural turns the server asks for the line after the opening. xAI's answer to that is not a caller turn.
    box.xai.xai({ type: "response.created", response: { id: "r0" } });
    box.xai.xai({ type: "response.done", response: { id: "r0" } });
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    mock.timers.tick(900);
    box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u1" });
    mock.timers.tick(300);
    box.xai.xai({ type: "response.created", response: { id: "r1" } });
    mock.timers.tick(420);
    say(box, "r1", 2);
    assert.deepEqual(eventsOf(box, "turn_latency"), ["audioMs=720 twilioMs=720"]);
    const [trace] = eventsOf(box, "turn_trace");
    assert.equal(field(trace, "reason"), "auto");
    assert.equal(field(trace, "createdMs"), "300");
    assert.equal(field(trace, "audioMs"), "720");
    assert.equal(field(trace, "wireMs"), "720");
    assert.equal(field(trace, "heldMs"), "0");
    // Natural turns off: xAI's VAD is left at its own defaults.
    assert.equal(field(trace, "silenceMs"), "off");
    assert.equal(field(trace, "stoppedAt"), new Date(1_000_900).toISOString());
    assert.equal(field(trace, "atMs"), "900");
    assert.equal(eventsOf(box, "turn_trace").length, 1, "one trace per turn");
  });
});

test("turn_trace: a reply held for an unfinished-sounding turn says unfinished_hold and how long it was held", () => {
  withClock((boxes) => {
    const box = sessionBox({ naturalTurns: { ...NATURAL, vad: { ...NATURAL.vad, silenceDurationMs: 450 } }, latencyTrace: true });
    boxes.push(box);
    goLive(box);
    callerTurn(box, "u1", "My number there is 713 555");
    mock.timers.tick(200);
    assistantSays(box, "r1", 2);
    assert.deepEqual(eventsOf(box, "turn_trace"), [], "held until the longer silence");
    mock.timers.tick(800);
    const [trace] = eventsOf(box, "turn_trace");
    assert.equal(field(trace, "reason"), "unfinished_hold");
    assert.equal(field(trace, "createdMs"), "200");
    assert.equal(field(trace, "heldMs"), "800");
    assert.equal(field(trace, "wireMs"), "1000");
    assert.equal(field(trace, "silenceMs"), "450");
  });
});

test("turn_trace: a reply held while speech over the assistant is judged says held_by_barge", () => {
  withClock((boxes) => {
    const box = sessionBox({ naturalTurns: NATURAL, latencyTrace: true });
    boxes.push(box);
    goLive(box);
    assistantSays(box, "r1", 30);
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    inbound(box, VOICE_20MS, 300);
    // Her turn ended before its transcript came, so the speech over the assistant is still being judged.
    box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u1" });
    box.xai.xai({ type: "response.created", response: { id: "r2" } });
    say(box, "r2", 1, chunk(0xf2));
    assert.deepEqual(eventsOf(box, "turn_trace"), [], "held while her speech is judged");
    inbound(box, QUIET_20MS, 200);
    box.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "Yeah." });
    const [trace] = eventsOf(box, "turn_trace");
    assert.equal(field(trace, "reason"), "held_by_barge");
    assert.equal(field(trace, "createdMs"), "0");
    assert.equal(field(trace, "heldMs"), "200");
    assert.equal(field(trace, "wireMs"), "200");
  });
});

test("turn_trace: after a handback, a reply the server had to ask for says forced_handback", () => {
  withClock((boxes) => {
    const box = sessionBox({ naturalTurns: NATURAL, latencyTrace: true });
    boxes.push(box);
    goLive(box);
    takeoverAndBack(box);
    // She talks inside the grace, so the server waits for xAI to answer her turn, and xAI does not.
    callerTurn(box, "u1", "Hello? Are you there?");
    inbound(box, QUIET_20MS, HANDBACK_REPLY_WAIT_MS);
    assert.equal(sentOfType(box, "response.create").filter((event) => !("response" in event)).length, 1);
    assistantSays(box, "r1", 2);
    const [trace] = eventsOf(box, "turn_trace");
    assert.equal(field(trace, "reason"), "forced_handback");
    assert.equal(field(trace, "createdMs"), String(HANDBACK_REPLY_WAIT_MS));
  });
});

test("FAST_HANDBACK_ENABLED: after a handback xAI gets 800 ms, not 1.5 s, to answer her turn before the server asks", () => {
  withClock((boxes) => {
    const asks: Record<string, number> = {};
    for (const fast of [false, true]) {
      const box = sessionBox({ naturalTurns: NATURAL, fastHandback: fast });
      boxes.push(box);
      goLive(box);
      takeoverAndBack(box);
      callerTurn(box, "u1", "Hello?");
      const from = box.xai.sent.length;
      let waited = 0;
      while (box.xai.sent.slice(from).every((event) => event.type !== "response.create") && waited < 3_000) {
        inbound(box, QUIET_20MS, 20);
        waited += 20;
      }
      asks[String(fast)] = waited;
    }
    assert.equal(FAST_HANDBACK_REPLY_WAIT_MS, 800);
    assert.equal(asks.false, HANDBACK_REPLY_WAIT_MS);
    assert.equal(asks.true, FAST_HANDBACK_REPLY_WAIT_MS);
  });
});

test("FAST_HANDBACK_ENABLED: a reply cut by a barge-in after a handback is asked for again after 800 ms", () => {
  withClock((boxes) => {
    const box = sessionBox({ naturalTurns: NATURAL, fastHandback: true });
    boxes.push(box);
    goLive(box);
    takeoverAndBack(box);
    callerTurn(box, "u1", "Hello?");
    assistantSays(box, "r1", 30);
    // Past the 800 ms shield she talks over the reply that brought the assistant back. Her turn ends before
    // its words come, and the words cut the reply.
    inbound(box, QUIET_20MS, 1_000);
    inbound(box, VOICE_20MS, 100);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u2" });
    inbound(box, VOICE_20MS, 300);
    box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u2" });
    const from = box.xai.sent.length;
    box.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "u2", transcript: "Wait, who is this?" });
    assert.equal(eventsOf(box, "barge_in").length, 1);
    box.xai.xai({ type: "response.done", response: { id: "r1" } });
    mock.timers.tick(FAST_HANDBACK_REPLY_WAIT_MS - 20);
    assert.deepEqual(box.xai.sent.slice(from).filter((event) => event.type === "response.create"), []);
    mock.timers.tick(20);
    assert.deepEqual(box.xai.sent.slice(from).filter((event) => event.type === "response.create"), [{ type: "response.create" }]);
  });
});

test("opener_trace: stream start to the first assistant audio on the wire, once per call, and where it came from", () => {
  withClock((boxes) => {
    const box = sessionBox({ latencyTrace: true });
    boxes.push(box);
    start(box);
    mock.timers.tick(250);
    box.xai.xai({ type: "session.updated" });
    mock.timers.tick(650);
    assistantSays(box, "resp_open", 3);
    box.xai.xai({ type: "response.done", response: { id: "resp_open" } });
    callerTurn(box, "u1", "Who is this?");
    assistantSays(box, "r1", 2);
    assert.deepEqual(eventsOf(box, "opener_trace"), ["openerMs=900 source=scripted"]);
  });
});

test("the media stream gives each call the latency switches from the env, and none of them unset", () => {
  assert.deepEqual(latencySwitches(testEnv()), { latencyTrace: false, fastHandback: false, fastBarge: false });
  assert.deepEqual(
    latencySwitches(testEnv({ LATENCY_TRACE_ENABLED: "true", FAST_HANDBACK_ENABLED: "true", FAST_BARGE_ENABLED: "true" })),
    { latencyTrace: true, fastHandback: true, fastBarge: true },
  );
});

test("LATENCY_TRACE_ENABLED reaches a placed call through the real media stream", async () => {
  for (const on of [false, true]) {
    const box = harness({ env: testEnv(on ? { LATENCY_TRACE_ENABLED: "true" } : {}) });
    try {
      const placed = await box.calls.placePersonal({
        to: consentedLead.phone,
        recipient: "the front desk",
        goal: "Ask the front desk the rate for one king room tonight.",
      });
      assert.equal(placed.httpStatus, 201);
      const stream = openStream(box, placed.body.id);
      stream.xai({ type: "response.created", response: { id: "r0" } });
      stream.xai({ type: "response.output_audio.delta", response_id: "r0", item_id: "i0", delta: chunk() });
      stream.close();
      const traced = box.store.listEvents(placed.body.id).filter((event) => event.type === "opener_trace");
      assert.equal(traced.length, on ? 1 : 0, `LATENCY_TRACE_ENABLED ${on ? "on" : "off"}`);
      if (on) assert.match(traced[0].detail ?? "", /^openerMs=\d+ source=scripted$/);
    } finally {
      box.store.close();
    }
  }
});
