import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { encodeMulaw, speechSamples } from "../src/voice/beep.js";
import { FAST_BARGE_REWIND_MS, FAST_BARGE_VOICE_MS } from "../src/voice/fast-barge.js";
import { PlaybackTracker } from "../src/voice/playback.js";
import {
  NATURAL,
  QUIET_20MS,
  VOICE_20MS,
  assistantSays,
  callerTurn,
  chunk,
  clears,
  eventsOf,
  goLive,
  inbound,
  media,
  say,
  sentOfType,
  sessionBox,
  takeoverAndBack,
  withClock,
  type Box,
} from "./latency-helpers.js";

/** 100 ms of loud assistant speech, so the echo guard has a level to judge the line against. */
const LOUD_100MS = Buffer.from(encodeMulaw(speechSamples(100))).toString("base64");
/** The caller line carrying that speech back, quieter than half of it: echo, not a person. */
const ECHO_20MS = Buffer.from(encodeMulaw(Array.from(speechSamples(20), (sample) => Math.round(sample * 0.4)))).toString("base64");

function fastBox(boxes: Box[], extra: Parameters<typeof sessionBox>[0] = {}): Box {
  const box = sessionBox({ naturalTurns: NATURAL, fastBarge: true, ...extra });
  boxes.push(box);
  return box;
}

test("FAST_BARGE_ENABLED: real speech over the assistant clears Twilio within 300 ms of speech_started", () => {
  withClock((boxes) => {
    const box = fastBox(boxes);
    goLive(box);
    assistantSays(box, "r1", 30);
    const before = clears(box);
    // xAI's speech_started trails her first words.
    inbound(box, VOICE_20MS, 100);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    let clearedAfter = -1;
    for (let ms = 0; ms <= 300 && clearedAfter < 0; ms += 20) {
      if (clears(box) > before) clearedAfter = ms;
      else inbound(box, VOICE_20MS, 20);
    }
    assert.ok(clearedAfter >= 0 && clearedAfter <= 300, `cleared ${clearedAfter} ms after speech_started`);
    // 160 ms of her voice: the 100 ms before speech_started and three frames after it.
    assert.equal(FAST_BARGE_VOICE_MS, 160);
    assert.equal(clearedAfter, 60);
    assert.deepEqual(eventsOf(box, "barge_latency"), [], "written when the barge-in is decided");
    // The response is not cancelled yet: a backchannel still keeps it.
    assert.equal(sentOfType(box, "response.cancel").length, 0);
    assert.equal(sentOfType(box, "conversation.item.truncate").length, 0);
  });
});

test("FAST_BARGE_ENABLED: speech that keeps going is cut at the usual verdict, truncated at what was heard when it paused", () => {
  withClock((boxes) => {
    const box = fastBox(boxes);
    goLive(box);
    assistantSays(box, "r1", 30);
    inbound(box, VOICE_20MS, 100);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    inbound(box, VOICE_20MS, 100);
    assert.equal(clears(box), 1, "paused");
    assert.equal(sentOfType(box, "response.cancel").length, 0);
    inbound(box, VOICE_20MS, 500);
    // 600 ms of speech: the barge-in verdict, as without the switch, with no second clear.
    assert.equal(sentOfType(box, "response.cancel").length, 1);
    assert.equal(clears(box), 1);
    const [truncate] = sentOfType(box, "conversation.item.truncate");
    // The pause came with her eighth 20 ms frame, 140 ms into the reply, which is all the callee heard.
    assert.deepEqual(truncate, { type: "conversation.item.truncate", item_id: "item_r1", content_index: 0, audio_end_ms: 140 });
    // speech_started to the clear: 40 ms, not the 600 ms window.
    assert.deepEqual(eventsOf(box, "barge_latency"), ["clearMs=40"]);
    assert.match(eventsOf(box, "barge_in")[0] ?? "", /reason=long_speech heardMs=140/);
    assert.deepEqual(eventsOf(box, "barge_resumed"), []);
    // Nothing more of the cut reply reaches the caller.
    const sent = media(box).length;
    say(box, "r1", 2);
    assert.equal(media(box).length, sent);
  });
});

test("FAST_BARGE_ENABLED: a backchannel never cancels, and the assistant picks up from where it paused", () => {
  withClock((boxes) => {
    const box = fastBox(boxes);
    goLive(box);
    assistantSays(box, "r1", 30, chunk(0xf1));
    const sentBefore = media(box).length;
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    // 200 ms of voice before speech_started is already enough: the pause is at once.
    assert.equal(clears(box), 1);
    inbound(box, VOICE_20MS, 100);
    box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "u1", transcript: "Mm-hm." });
    inbound(box, QUIET_20MS, 400);
    box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u1" });
    assert.equal(sentOfType(box, "response.cancel").length, 0);
    assert.equal(sentOfType(box, "conversation.item.truncate").length, 0);
    assert.deepEqual(eventsOf(box, "barge_in"), []);
    assert.deepEqual(eventsOf(box, "backchannel"), ["Mm-hm."]);
    assert.deepEqual(eventsOf(box, "barge_resumed"), ["pausedMs=500"]);
    // The pause came 200 ms into the reply. The rest of its 3 s goes out again from 40 ms before that.
    const resent = Buffer.concat(media(box).slice(sentBefore).map((payload) => Buffer.from(payload, "base64")));
    assert.equal(resent.length, (3_000 - (200 - FAST_BARGE_REWIND_MS)) * 8);
    assert.ok(resent.every((byte) => byte === 0xf1));
  });
});

test("FAST_BARGE_ENABLED: audio that arrives while paused waits, then plays after the rest of the reply", () => {
  withClock((boxes) => {
    const box = fastBox(boxes);
    goLive(box);
    assistantSays(box, "r1", 10, chunk(0xf1));
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    const sentBefore = media(box).length;
    say(box, "r1", 2, chunk(0xf2));
    assert.equal(media(box).length, sentBefore, "held while paused");
    box.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "Okay." });
    inbound(box, QUIET_20MS, 300);
    box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u1" });
    const after = media(box).slice(sentBefore);
    assert.ok(after.length > 2);
    assert.equal(after.at(-1), chunk(0xf2));
    assert.equal(after.at(-2), chunk(0xf2));
    assert.ok(after.slice(0, -2).every((payload) => Buffer.from(payload, "base64").every((byte) => byte === 0xf1)));
  });
});

test("FAST_BARGE_ENABLED: echo of the assistant never pauses it, even when xAI transcribes it", () => {
  withClock((boxes) => {
    const box = fastBox(boxes);
    goLive(box);
    assistantSays(box, "r1", 30, LOUD_100MS);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "u1", transcript: "is this a good time" });
    inbound(box, ECHO_20MS, 1_000);
    box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u1" });
    inbound(box, ECHO_20MS, 1_500);
    assert.equal(clears(box), 0);
    assert.equal(sentOfType(box, "response.cancel").length, 0);
    assert.deepEqual(eventsOf(box, "barge_in"), []);
  });
});

test("FAST_BARGE_ENABLED: words beyond an acknowledgement still stop the assistant at once, with no resume", () => {
  withClock((boxes) => {
    const box = fastBox(boxes);
    goLive(box);
    assistantSays(box, "r1", 30);
    box.xai.xai({ type: "response.done", response: { id: "r1" } });
    inbound(box, VOICE_20MS, 100);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    inbound(box, VOICE_20MS, 40);
    // Her words come before the pause: they stop the assistant on their own, as without the switch.
    box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "u1", transcript: "Wait, that's not" });
    assert.equal(clears(box), 1);
    assert.equal(sentOfType(box, "conversation.item.truncate").length, 1);
    assert.match(eventsOf(box, "barge_in")[0] ?? "", /reason=words/);
    inbound(box, VOICE_20MS, 500);
    assert.equal(clears(box), 1, "no pause for the same speech after the cut");
    assert.deepEqual(eventsOf(box, "barge_resumed"), []);
  });
});

test("FAST_BARGE_ENABLED: words after the pause cut the reply with no second clear", () => {
  withClock((boxes) => {
    const box = fastBox(boxes);
    goLive(box);
    assistantSays(box, "r1", 30);
    inbound(box, VOICE_20MS, 100);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    inbound(box, VOICE_20MS, 100);
    assert.equal(clears(box), 1, "paused");
    box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "u1", transcript: "Hold on, which day" });
    assert.equal(clears(box), 1);
    assert.equal(sentOfType(box, "response.cancel").length, 1);
    assert.deepEqual(sentOfType(box, "conversation.item.truncate"), [
      { type: "conversation.item.truncate", item_id: "item_r1", content_index: 0, audio_end_ms: 140 },
    ]);
    assert.match(eventsOf(box, "barge_in")[0] ?? "", /reason=words heardMs=140/);
    assert.deepEqual(eventsOf(box, "barge_resumed"), []);
  });
});

test("FAST_BARGE_ENABLED: an opt-out said over a paused reply stops it for good before the goodbye", () => {
  withClock((boxes) => {
    const box = fastBox(boxes);
    goLive(box);
    assistantSays(box, "r1", 30);
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    assert.equal(clears(box), 1);
    const sentBefore = media(box).length;
    box.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "Stop calling me." });
    assert.deepEqual(eventsOf(box, "barge_resumed"), []);
    assert.equal(media(box).length, sentBefore, "none of the paused reply plays");
    assert.equal(sentOfType(box, "conversation.item.truncate").length, 1);
  });
});

test("FAST_BARGE_ENABLED: an opt_out tool call in the paused reply drops the rest of it, and the goodbye still plays", () => {
  withClock((boxes) => {
    const box = fastBox(boxes);
    goLive(box);
    assistantSays(box, "r1", 30, chunk(0xf1));
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    assert.equal(clears(box), 1);
    const sentBefore = media(box).length;
    box.xai.xai({ type: "response.function_call_arguments.done", response_id: "r1", name: "opt_out", call_id: "f1", arguments: "{}" });
    box.xai.xai({ type: "response.done", response: { id: "r1" } });
    // The goodbye the server forced.
    assistantSays(box, "r2", 3, chunk(0xf2));
    inbound(box, QUIET_20MS, 800);
    const after = media(box).slice(sentBefore);
    assert.deepEqual(after, [chunk(0xf2), chunk(0xf2), chunk(0xf2)], "the goodbye, and none of the paused reply");
    assert.deepEqual(eventsOf(box, "barge_resumed"), []);
    assert.equal(sentOfType(box, "conversation.item.truncate").length, 1);
  });
});

test("FAST_BARGE_ENABLED: the owner taking over during a pause drops the paused reply, and nothing plays under the owner", () => {
  withClock((boxes) => {
    const box = fastBox(boxes);
    goLive(box);
    assistantSays(box, "r1", 30);
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    assert.equal(clears(box), 1);
    const sentBefore = media(box).length;
    box.session.beginOwnerTakeover();
    say(box, "r1", 2);
    mock.timers.tick(2_000);
    assert.equal(media(box).length, sentBefore);
    assert.deepEqual(eventsOf(box, "barge_resumed"), []);
  });
});

test("FAST_BARGE_ENABLED: after a resume, a real barge-in truncates the reply at its true position", () => {
  withClock((boxes) => {
    const box = fastBox(boxes);
    goLive(box);
    assistantSays(box, "r1", 30);
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    box.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "Yeah." });
    inbound(box, QUIET_20MS, 300);
    box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u1" });
    assert.equal(eventsOf(box, "barge_resumed").length, 1);
    // The reply went on from 160 ms (200 ms less the rewind). 1 s later she cuts in for real.
    inbound(box, QUIET_20MS, 1_000);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u2" });
    inbound(box, VOICE_20MS, 60);
    box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "u2", transcript: "No, Saturday" });
    const [truncate] = sentOfType(box, "conversation.item.truncate");
    assert.equal(truncate.item_id, "item_r1");
    assert.equal(truncate.audio_end_ms, 160 + 1_000 + 60);
  });
});

test("FAST_BARGE_ENABLED does nothing without natural turns, and off, speech over the assistant waits out the window", () => {
  withClock((boxes) => {
    const plain = sessionBox({ fastBarge: true });
    const off = sessionBox({ naturalTurns: NATURAL });
    boxes.push(plain, off);
    for (const box of [plain, off]) {
      goLive(box);
      assistantSays(box, "r1", 30);
      box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    }
    // Without natural turns the first speech_started clears at once, as today.
    assert.equal(clears(plain), 1);
    inbound(off, VOICE_20MS, 580);
    assert.equal(clears(off), 0, "inside the barge-in window");
    assert.deepEqual(eventsOf(plain, "barge_resumed"), []);
  });
});

test("a resumed item keeps its place in the playback tracker, so marks and truncates count from its start", () => {
  let now = 10_000;
  const tracker = new PlaybackTracker(() => now);
  tracker.resumeItem("item_a", 0, 1_200);
  assert.equal(tracker.noteSent("item_a", 0, 100), null);
  assert.equal(tracker.noteSent("item_a", 0, 100), "pb-1");
  now += 150;
  assert.deepEqual(tracker.unheard(), [{ itemId: "item_a", contentIndex: 0, playedMs: 1_350, sentMs: 1_400 }]);
  tracker.noteMark("pb-1");
  assert.deepEqual(tracker.unheard(), []);
});

test("FAST_BARGE_ENABLED: a reply xAI starts while the speech is judged is held and never cancelled, and plays after the resumed one", () => {
  withClock((boxes) => {
    const box = fastBox(boxes);
    goLive(box);
    assistantSays(box, "r1", 10, chunk(0xf1));
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    assert.equal(clears(box), 1);
    const sentBefore = media(box).length;
    assistantSays(box, "r2", 2, chunk(0xf2));
    assert.equal(media(box).length, sentBefore);
    box.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "Yeah." });
    inbound(box, QUIET_20MS, 300);
    box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u1" });
    assert.equal(sentOfType(box, "response.cancel").length, 0);
    const after = media(box).slice(sentBefore);
    assert.deepEqual(after.slice(-2), [chunk(0xf2), chunk(0xf2)]);
    assert.ok(after.slice(0, -2).every((payload) => Buffer.from(payload, "base64").every((byte) => byte === 0xf1)));
    assert.match(eventsOf(box, "held_reply")[0] ?? "", /reason=barge .*outcome=played/);
  });
});

test("FAST_BARGE_ENABLED: the reply that brings the assistant back after a handback is not paused inside its shield", () => {
  withClock((boxes) => {
    const box = fastBox(boxes);
    goLive(box);
    takeoverAndBack(box);
    callerTurn(box, "u1", "Hello?");
    assistantSays(box, "r1", 30);
    // The owner's takeover cleared the line once. Nothing clears it again inside the shield.
    const before = clears(box);
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u2" });
    inbound(box, VOICE_20MS, 400);
    assert.equal(clears(box), before, "inside the 800 ms shield");
    assert.deepEqual(eventsOf(box, "barge_in"), []);
  });
});

test("FAST_BARGE_ENABLED: a forced correction is never paused", () => {
  withClock((boxes) => {
    const box = fastBox(boxes);
    goLive(box);
    box.xai.xai({ type: "response.created", response: { id: "r1" } });
    box.xai.xai({ type: "response.output_audio_transcript.done", response_id: "r1", item_id: "item_r1", transcript: "I am a real person." });
    box.xai.xai({ type: "response.done", response: { id: "r1" } });
    assistantSays(box, "r2", 30);
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    inbound(box, VOICE_20MS, 800);
    assert.equal(clears(box), 0);
    assert.equal(sentOfType(box, "response.cancel").length, 0);
  });
});

/** What went to Twilio from `from` on, as media (by its first byte), marks, and clears, with repeats counted. Progress marks are left out. */
function wire(box: Box, from = 0): string[] {
  const out: string[] = [];
  for (const message of box.twilio.slice(from)) {
    if (message.event === "mark" && (message.mark as { name: string }).name.startsWith("pb-")) continue;
    const item =
      message.event === "mark"
        ? `mark:${(message.mark as { name: string }).name}`
        : message.event === "media"
          ? `media:${Buffer.from((message.media as { payload: string }).payload, "base64")[0].toString(16)}`
          : String(message.event);
    const last = out.at(-1);
    const count = last?.match(/^(.*) x(\d+)$/);
    if (count && count[1] === item) out[out.length - 1] = `${item} x${Number(count[2]) + 1}`;
    else if (last === item) out[out.length - 1] = `${item} x2`;
    else out.push(item);
  }
  return out;
}

test("review: an end_call in a paused reply sends the rest of the farewell before the drain mark, so the call does not end over it", () => {
  withClock((boxes) => {
    const box = fastBox(boxes);
    goLive(box);
    assistantSays(box, "r1", 30, chunk(0xf1));
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    assert.equal(clears(box), 1, "paused");
    const from = box.twilio.length;
    box.xai.xai({ type: "response.function_call_arguments.done", response_id: "r1", name: "end_call", call_id: "f1", arguments: "{}" });
    box.xai.xai({ type: "response.done", response: { id: "r1" } });
    const sent = wire(box, from);
    const drainAt = sent.findIndex((item) => item === "mark:drain");
    assert.ok(drainAt > 0, JSON.stringify(sent));
    assert.ok(sent.slice(0, drainAt).some((item) => item.startsWith("media:f1")), "the farewell's rest goes out first");
    assert.deepEqual(box.hangups, []);
  });
});

test("review: an opt_out tool in a paused reply lets the forced goodbye play before the drain mark", () => {
  withClock((boxes) => {
    const box = fastBox(boxes);
    goLive(box);
    assistantSays(box, "r1", 30, chunk(0xf1));
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    const from = box.twilio.length;
    box.xai.xai({ type: "response.function_call_arguments.done", response_id: "r1", name: "opt_out", call_id: "f1", arguments: "{}" });
    box.xai.xai({ type: "response.done", response: { id: "r1" } });
    // The forced goodbye streams and ends inside the pause.
    assistantSays(box, "r2", 3, chunk(0xf2));
    box.xai.xai({ type: "response.done", response: { id: "r2" } });
    const sent = wire(box, from);
    const drainAt = sent.findIndex((item) => item === "mark:drain");
    assert.ok(drainAt > 0, JSON.stringify(sent));
    assert.deepEqual(sent.slice(0, drainAt).filter((item) => item.startsWith("media:")), ["media:f2 x3"], "the goodbye, and none of the paused reply");
  });
});

test("review: a transfer in a paused reply plays the announcement before the transfer mark", () => {
  withClock((boxes) => {
    const box = fastBox(boxes, {
      onTransfer: () => ({ ok: true, message: "", announcement: "Connecting you now." }),
      executeTransfer: async () => ({ ok: true, message: "ok" }),
    });
    goLive(box);
    assistantSays(box, "r1", 30, chunk(0xf1));
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    const from = box.twilio.length;
    box.xai.xai({ type: "response.function_call_arguments.done", response_id: "r1", name: "transfer_to_human", call_id: "f1", arguments: "{}" });
    box.xai.xai({ type: "response.done", response: { id: "r1" } });
    assistantSays(box, "r2", 3, chunk(0xf2));
    box.xai.xai({ type: "response.done", response: { id: "r2" } });
    const sent = wire(box, from);
    const markAt = sent.findIndex((item) => item === "mark:transfer");
    assert.ok(markAt > 0, JSON.stringify(sent));
    assert.ok(sent.slice(0, markAt).includes("media:f2 x3"), JSON.stringify(sent));
  });
});

test("review: a barge-in drops a server-asked reply that finished during the pause and truncates it unheard, as a clear would", () => {
  withClock((boxes) => {
    const results: Record<string, { r2Sent: number; truncates: string[] }> = {};
    for (const fast of [false, true]) {
      const box = sessionBox({ naturalTurns: NATURAL, fastBarge: fast });
      boxes.push(box);
      goLive(box);
      assistantSays(box, "r1", 30, chunk(0xf1));
      // r1 ends with mark_interested, so the server asks xAI for a follow-up at once.
      box.xai.xai({ type: "response.function_call_arguments.done", response_id: "r1", name: "mark_interested", call_id: "f1", arguments: "{}" });
      box.xai.xai({ type: "response.done", response: { id: "r1" } });
      inbound(box, VOICE_20MS, 200);
      box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
      assistantSays(box, "r2", 15, chunk(0xf2));
      box.xai.xai({ type: "response.done", response: { id: "r2" } });
      inbound(box, VOICE_20MS, 60);
      box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "u1", transcript: "No wait, I'm not interested" });
      const lastClear = box.twilio.map((message) => message.event).lastIndexOf("clear");
      results[String(fast)] = {
        r2Sent: wire(box, lastClear + 1).filter((item) => item.startsWith("media:f2")).length,
        truncates: sentOfType(box, "conversation.item.truncate").map((event) => `${event.item_id}`),
      };
    }
    assert.deepEqual(results.true.r2Sent, 0);
    assert.deepEqual(results.true.truncates.sort(), results.false.truncates.sort(), "the same items told unheard");
  });
});

test("review: two short blips of voice 140 ms apart are not 160 ms of voice, and never pause the assistant", () => {
  withClock((boxes) => {
    const box = fastBox(boxes);
    goLive(box);
    assistantSays(box, "r1", 30);
    inbound(box, VOICE_20MS, 20);
    inbound(box, QUIET_20MS, 120);
    inbound(box, VOICE_20MS, 20);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    inbound(box, QUIET_20MS, 200);
    assert.equal(clears(box), 0);
  });
});
