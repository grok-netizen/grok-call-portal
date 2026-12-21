import assert from "node:assert/strict";
import test from "node:test";
import { agentForLiveStream } from "../src/voice/media-stream.js";
import {
  VI_LOCK_MAX_FIRES,
  ViLanguageLock,
  asksForEnglish,
  answerAgainInVietnamese,
  mostlyEnglish,
  OUTPUT_LANGUAGE_BLOCK,
} from "../src/voice/vi-lock.js";
import { consentedLead, harness, testEnv } from "./helpers.js";
import {
  NATURAL,
  QUIET_20MS,
  VOICE_20MS,
  chunk,
  clears,
  eventsOf,
  goLive,
  inbound,
  media,
  sentOfType,
  sessionBox,
  start,
  withClock,
  type Box,
} from "./latency-helpers.js";
import { openStream, sessionInstructions } from "./stream-capture.js";

const NAMES = ["Bob", "Alex", "The owner", "John"];
const VI_GUARDS = {
  correctPrices: false,
  blockCardNumbers: true,
  vietnamese: true,
  humanCorrection: "Dạ hông, em là trợ lý AI gọi giùm cho Alex, chứ hông phải người thật.",
};

test("an English reply is mostly English; Vietnamese, names, insurance words, and numbers do not make one", () => {
  assert.equal(mostlyEnglish("Sure, I can pass that along to him.", NAMES), true);
  assert.equal(mostlyEnglish("Dạ, em hiểu. Sure, I can pass that along to him and get back to you.", NAMES), true);
  assert.equal(mostlyEnglish("Dạ, em là Bob, trợ lý AI gọi giùm cho anh Alex nha.", NAMES), false);
  assert.equal(mostlyEnglish("Dạ, cái policy với premium của anh renew vào tháng sau, deductible vẫn vậy nha.", NAMES), false);
  assert.equal(mostlyEnglish("Dạ, anh gọi Acme Corp ở số 555-0100 nha.", NAMES), false);
  // Too few words to tell.
  assert.equal(mostlyEnglish("Okay, Bob here.", NAMES), false);
  assert.equal(mostlyEnglish("Hello?", NAMES), false);
});

test("the lock: two English turns in a row or an ask for English unlock it, and it corrects each reply once, a few times a call", () => {
  const lock = new ViLanguageLock(NAMES);
  assert.equal(lock.shouldCorrect("r1", "Sure, I can pass that along."), true);
  assert.equal(lock.shouldCorrect("r1", "Sure, I can pass that along to him."), false, "once per reply");
  lock.noteCallerLine("Who is this?");
  lock.noteCallerLine("Dạ, em tên gì?");
  assert.equal(lock.shouldCorrect("r2", "I'm Bob, an AI assistant calling for Alex."), true, "a Vietnamese turn resets the count");
  lock.noteCallerLine("Who is this?");
  lock.noteCallerLine("Can you speak English please?");
  assert.equal(lock.shouldCorrect("r3", "Of course, I can speak English with you."), false);

  const asked = new ViLanguageLock(NAMES);
  asked.noteCallerLine("Em nói tiếng Anh được không?");
  assert.equal(asked.shouldCorrect("r1", "Sure, I can speak English with you."), false);

  const capped = new ViLanguageLock(NAMES);
  for (let i = 0; i < VI_LOCK_MAX_FIRES; i += 1) assert.equal(capped.shouldCorrect(`r${i}`, "Sure, I can pass that along."), true);
  assert.equal(capped.shouldCorrect("last", "Sure, I can pass that along."), false);
  assert.equal(capped.fired(), VI_LOCK_MAX_FIRES);
});

test("the redo asks for the same thing again in Vietnamese, with no word about the switch", () => {
  const body = answerAgainInVietnamese() as { type: string; response: { instructions: string } };
  assert.equal(body.type, "response.create");
  assert.match(body.response.instructions, /Answer again in Vietnamese/);
  assert.match(body.response.instructions, /Do not mention/);
});

function viBox(boxes: Box[], extra: Parameters<typeof sessionBox>[0] = {}): Box {
  const box = sessionBox({
    instructionMode: "personal",
    onBehalfOf: "Alex",
    languageHint: "vi",
    guards: { ...VI_GUARDS, languageLock: true },
    ...extra,
  });
  boxes.push(box);
  return box;
}

/** A reply streamed word by word, a 100 ms audio chunk with each word. */
function replyWords(box: Box, responseId: string, text: string, payload = chunk()): void {
  box.xai.xai({ type: "response.created", response: { id: responseId } });
  const words = text.split(" ");
  words.forEach((word, index) => {
    box.xai.xai({ type: "response.output_audio.delta", response_id: responseId, item_id: `item_${responseId}`, content_index: 0, delta: payload });
    box.xai.xai({
      type: "response.output_audio_transcript.delta",
      response_id: responseId,
      item_id: `item_${responseId}`,
      delta: index === 0 ? word : ` ${word}`,
    });
  });
}

function redos(box: Box): Record<string, unknown>[] {
  return sentOfType(box, "response.create").filter((event) =>
    /Answer again in Vietnamese/.test(((event.response as { instructions?: string } | undefined)?.instructions) ?? ""),
  );
}

test("VI_LANGUAGE_LOCK_ENABLED: an English reply on a Vietnamese call is stopped, truncated, and asked for again in Vietnamese", () => {
  withClock((boxes) => {
    const box = viBox(boxes, { naturalTurns: NATURAL });
    goLive(box);
    replyWords(box, "r1", "Sure, I can pass that along to him.");
    assert.equal(clears(box), 1, "stopped once four words show it is English");
    assert.equal(sentOfType(box, "response.cancel").length, 1);
    assert.equal(sentOfType(box, "conversation.item.truncate").length, 1);
    assert.equal(redos(box).length, 0, "asked again only once the cut reply has ended");
    box.xai.xai({ type: "response.done", response: { id: "r1", status: "cancelled" } });
    assert.equal(redos(box).length, 1);
    assert.deepEqual(eventsOf(box, "vi_lock"), ["fired=1 english=4 vietnamese=0"]);
    // Nothing more of the English reply plays.
    const sent = media(box).length;
    box.xai.xai({ type: "response.output_audio.delta", response_id: "r1", item_id: "item_r1", content_index: 0, delta: chunk() });
    assert.equal(media(box).length, sent);
  });
});

test("VI_LANGUAGE_LOCK_ENABLED: without natural turns the reply is still stopped and asked for again", () => {
  withClock((boxes) => {
    const box = viBox(boxes);
    goLive(box);
    box.xai.xai({ type: "response.created", response: { id: "r0" } });
    box.xai.xai({ type: "response.done", response: { id: "r0" } });
    replyWords(box, "r1", "Of course, I will let him know.");
    assert.equal(clears(box), 1);
    assert.equal(sentOfType(box, "response.cancel").length, 1);
    box.xai.xai({ type: "response.done", response: { id: "r1" } });
    assert.equal(redos(box).length, 1);
  });
});

test("VI_LANGUAGE_LOCK_ENABLED: a Vietnamese reply with English insurance words and names plays untouched", () => {
  withClock((boxes) => {
    const box = viBox(boxes, { naturalTurns: NATURAL });
    goLive(box);
    replyWords(box, "r1", "Dạ, em là Bob, trợ lý AI gọi giùm cho anh Alex. Policy auto của anh renew tháng sau nha.");
    box.xai.xai({ type: "response.done", response: { id: "r1" } });
    assert.equal(clears(box), 0);
    assert.equal(sentOfType(box, "response.cancel").length, 0);
    assert.equal(redos(box).length, 0);
    assert.deepEqual(eventsOf(box, "vi_lock"), []);
  });
});

test("VI_LANGUAGE_LOCK_ENABLED: once the caller speaks English twice, English replies play", () => {
  withClock((boxes) => {
    const box = viBox(boxes, { naturalTurns: NATURAL });
    goLive(box);
    for (const [item, text] of [["u1", "Hi, who is this?"], ["u2", "Can you speak English please?"]]) {
      inbound(box, VOICE_20MS, 100);
      box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: item });
      inbound(box, VOICE_20MS, 400);
      box.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: item, transcript: text });
      inbound(box, QUIET_20MS, 200);
      box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: item });
    }
    replyWords(box, "r1", "Of course, I can speak English with you.");
    box.xai.xai({ type: "response.done", response: { id: "r1" } });
    assert.equal(redos(box).length, 0);
    assert.deepEqual(eventsOf(box, "vi_lock"), []);
  });
});

test("VI_LANGUAGE_LOCK_ENABLED: the scripted opening and forced corrections are never stopped", () => {
  withClock((boxes) => {
    const box = viBox(boxes, { naturalTurns: NATURAL });
    goLive(box);
    // The human-claim correction is forced. Even said in English, it is ours, not the model's.
    box.xai.xai({ type: "response.created", response: { id: "r1" } });
    box.xai.xai({ type: "response.output_audio_transcript.done", response_id: "r1", item_id: "item_r1", transcript: "Dạ, em là người thật." });
    box.xai.xai({ type: "response.done", response: { id: "r1" } });
    replyWords(box, "r2", "I need to correct that, I am an AI assistant calling for Alex.");
    assert.equal(clears(box), 0);
    assert.equal(redos(box).length, 0);
  });
});

test("VI_LANGUAGE_LOCK_ENABLED off, or on an English call, nothing is stopped", () => {
  withClock((boxes) => {
    const off = sessionBox({ naturalTurns: NATURAL, instructionMode: "personal", languageHint: "vi", guards: VI_GUARDS });
    const english = sessionBox({ naturalTurns: NATURAL, instructionMode: "personal", guards: { languageLock: true } });
    boxes.push(off, english);
    for (const box of [off, english]) {
      goLive(box);
      replyWords(box, "r1", "Sure, I can pass that along to him.");
      box.xai.xai({ type: "response.done", response: { id: "r1" } });
      assert.equal(clears(box), 0);
      assert.equal(redos(box).length, 0);
    }
  });
});

const VI_ENV = { VIETNAMESE_MODE_ENABLED: "true", VI_LANGUAGE_LOCK_ENABLED: "true" };

async function placedVietnamese(env: NodeJS.ProcessEnv, language = "Vietnamese") {
  const box = harness({ env: testEnv(env) });
  const placed = await box.calls.placePersonal({
    to: consentedLead.phone,
    recipient: "anh Alex",
    goal: "Hỏi anh Alex có rảnh thứ Bảy không.",
    language,
  });
  assert.equal(placed.httpStatus, 201);
  return { box, id: placed.body.id };
}

test("VI_LANGUAGE_LOCK_ENABLED: a Vietnamese call's prompt ends with the output language; off or in English it is unchanged", async () => {
  for (const [label, env, language, expected] of [
    ["on", VI_ENV, "Vietnamese", true],
    ["off", { VIETNAMESE_MODE_ENABLED: "true" }, "Vietnamese", false],
    ["on, English call", VI_ENV, "English", false],
    ["on, Vietnamese mode off", { VI_LANGUAGE_LOCK_ENABLED: "true" }, "Vietnamese", false],
  ] as const) {
    const { box, id } = await placedVietnamese(env, language);
    try {
      const call = box.store.getCall(id)!;
      const instructions = agentForLiveStream({ call, agent: box.agent, env: box.env }).instructions;
      assert.equal(instructions.endsWith(`\n\n${OUTPUT_LANGUAGE_BLOCK}`), expected, label);
      assert.equal(instructions.includes(OUTPUT_LANGUAGE_BLOCK), expected, label);
    } finally {
      box.store.close();
    }
  }
});

test("VI_LANGUAGE_LOCK_ENABLED reaches a Vietnamese call through the real media stream, and only that call", async () => {
  for (const [label, env, language, expected] of [
    ["on", VI_ENV, "Vietnamese", 1],
    ["off", { VIETNAMESE_MODE_ENABLED: "true" }, "Vietnamese", 0],
    ["on, English call", VI_ENV, "English", 0],
  ] as const) {
    const { box, id } = await placedVietnamese(env, language);
    try {
      const stream = openStream(box, id);
      assert.equal(sessionInstructions(stream.sent)?.includes(OUTPUT_LANGUAGE_BLOCK), expected === 1, label);
      // The forced opening plays and ends.
      stream.xai({ type: "response.created", response: { id: "r0" } });
      stream.xai({ type: "response.done", response: { id: "r0" } });
      stream.xai({ type: "response.created", response: { id: "r1" } });
      stream.xai({
        type: "response.output_audio_transcript.done",
        response_id: "r1",
        item_id: "item_r1",
        transcript: "Sure, I can pass that along to him and get back to you.",
      });
      stream.close();
      const fired = box.store.listEvents(id).filter((event) => event.type === "vi_lock");
      assert.equal(fired.length, expected, label);
    } finally {
      box.store.close();
    }
  }
});

test("review: saying you do not speak English never unlocks English, and asking for it after a no still does", () => {
  for (const line of ["Em không biết nói tiếng Anh.", "Tôi không nói được tiếng Anh", "No English, please.", "I don't speak English", "I can't speak English."]) {
    assert.equal(asksForEnglish(line), false, line);
    const lock = new ViLanguageLock(NAMES);
    lock.noteCallerLine(line);
    assert.equal(lock.shouldCorrect("r1", "Sure, I can help you with that today."), true, line);
  }
  for (const line of ["Không, nói tiếng Anh đi.", "No, English please.", "Can you speak English?", "Em nói tiếng Anh được không?"]) {
    assert.equal(asksForEnglish(line), true, line);
  }
});

test("review: the lock never clears the opening that is still playing; it cuts the English reply once the opening has played", () => {
  withClock((boxes) => {
    for (const natural of [false, true]) {
      const box = viBox(boxes, natural ? { naturalTurns: NATURAL } : {});
      start(box);
      box.xai.xai({ type: "session.updated" });
      // A 4 s opening, generated much faster than it plays.
      box.xai.xai({ type: "response.created", response: { id: "r0" } });
      for (let i = 0; i < 40; i += 1) {
        box.xai.xai({ type: "response.output_audio.delta", response_id: "r0", item_id: "item_r0", content_index: 0, delta: chunk(0xa0) });
      }
      box.xai.xai({ type: "response.done", response: { id: "r0" } });
      inbound(box, QUIET_20MS, 200);
      replyWords(box, "r1", "So I am calling because Alex wanted to know", chunk(0xb1));
      assert.equal(eventsOf(box, "vi_lock").length, 1, "fired");
      assert.equal(sentOfType(box, "response.cancel").length, 1, "the English reply stops being made at once");
      assert.equal(clears(box), 0, "but the opening keeps playing");
      inbound(box, QUIET_20MS, 3_800);
      assert.equal(clears(box), 1, "the English reply is cut once the opening has played");
      assert.deepEqual(
        sentOfType(box, "conversation.item.truncate").map((event) => event.item_id),
        natural ? ["item_r1"] : [],
        "only the English reply is told unheard, never the opening",
      );
      box.xai.xai({ type: "response.done", response: { id: "r1" } });
      assert.equal(redos(box).length, 1);
    }
  });
});

test("review: a reply already cut by a barge-in is not judged, and no redo goes out over the caller", () => {
  withClock((boxes) => {
    const box = viBox(boxes, { naturalTurns: NATURAL });
    goLive(box);
    box.xai.xai({ type: "response.created", response: { id: "r1" } });
    for (let i = 0; i < 30; i += 1) {
      box.xai.xai({ type: "response.output_audio.delta", response_id: "r1", item_id: "item_r1", content_index: 0, delta: chunk(0xf1) });
    }
    box.xai.xai({ type: "response.output_audio_transcript.delta", response_id: "r1", item_id: "item_r1", delta: "Dạ" });
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    inbound(box, VOICE_20MS, 100);
    box.xai.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "u1", transcript: "Khoan đã, anh" });
    assert.equal(eventsOf(box, "barge_in").length, 1);
    box.xai.xai({ type: "response.output_audio_transcript.delta", response_id: "r1", item_id: "item_r1", delta: " so I wanted to ask" });
    assert.deepEqual(eventsOf(box, "vi_lock"), []);
    assert.equal(redos(box).length, 0);
  });
});

test("review: on a phone tree the lock leaves the model's answer to a menu alone", () => {
  withClock((boxes) => {
    const box = viBox(boxes, { phoneTree: true, naturalTurns: NATURAL, phoneTreeGoal: "Reach claims" });
    start(box);
    box.xai.xai({ type: "session.updated" });
    box.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "ivr-1", transcript: "Please say the reason for your call." });
    (box.session as unknown as { phoneTreeMaySpeak: boolean }).phoneTreeMaySpeak = true;
    replyWords(box, "r1", "I need to file a claim for my client");
    box.xai.xai({ type: "response.done", response: { id: "r1" } });
    assert.deepEqual(eventsOf(box, "vi_lock"), []);
    assert.equal(redos(box).length, 0);
  });
});

test("review: a phone menu's English lines never unlock English for the person who picks up", () => {
  withClock((boxes) => {
    const box = viBox(boxes, { phoneTree: true, naturalTurns: NATURAL, phoneTreeGoal: "Ask Sarah about the claim." });
    start(box);
    box.xai.xai({ type: "session.updated" });
    box.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "ivr-1", transcript: "Please listen closely as our options have changed." });
    box.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "ivr-2", transcript: "All of our agents are busy helping other customers right now." });
    box.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "rep-1", transcript: "Hi, this is Sarah, how can I help you?" });
    assert.equal((box.session as unknown as { phoneTreePhase: string }).phoneTreePhase, "live", "a person picked up");
    box.xai.xai({ type: "session.updated" });
    box.xai.xai({ type: "response.created", response: { id: "greet" } });
    box.xai.xai({ type: "response.done", response: { id: "greet" } });
    replyWords(box, "r1", "Sure, I am calling about the claim for my client");
    assert.equal(eventsOf(box, "vi_lock").length, 1, "still locked: the menu was not the caller");
  });
});

test("review: with fast barge, a lock that fires while paused truncates what was heard and never resends the English reply", () => {
  withClock((boxes) => {
    const box = viBox(boxes, { naturalTurns: NATURAL, fastBarge: true });
    goLive(box);
    box.xai.xai({ type: "response.created", response: { id: "r1" } });
    for (let i = 0; i < 30; i += 1) {
      box.xai.xai({ type: "response.output_audio.delta", response_id: "r1", item_id: "item_r1", content_index: 0, delta: chunk(0xf1) });
    }
    box.xai.xai({ type: "response.output_audio_transcript.delta", response_id: "r1", item_id: "item_r1", delta: "Dạ, anh" });
    inbound(box, VOICE_20MS, 200);
    box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    assert.equal(clears(box), 1, "paused");
    box.xai.xai({ type: "response.output_audio_transcript.delta", response_id: "r1", item_id: "item_r1", delta: " so I wanted to check on the renewal date with you" });
    assert.equal(eventsOf(box, "vi_lock").length, 1);
    assert.deepEqual(
      sentOfType(box, "conversation.item.truncate").map((event) => `${event.item_id}@${event.audio_end_ms}`),
      ["item_r1@200"],
    );
    const before = media(box).length;
    box.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "Mm-hm." });
    inbound(box, QUIET_20MS, 300);
    box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u1" });
    assert.equal(media(box).slice(before).filter((payload) => Buffer.from(payload, "base64")[0] === 0xf1).length, 0);
    assert.deepEqual(eventsOf(box, "barge_resumed"), []);
  });
});
