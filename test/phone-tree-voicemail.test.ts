import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { fallbackPersonalSummary, personalToolDefinitions, voicemailSteps } from "../src/calls/personal.js";
import { encodeMulaw, speechSamples, toneSamples } from "../src/voice/beep.js";
import { resetMailboxes, signalMailbox } from "../src/voice/mailbox.js";
import {
  asksForLiveKey,
  asksForLivePerson,
  asksToLeaveMessage,
  isPostRecordMenu,
  liveKeyOffer,
  soundsLikeVoicemail,
  voicemailOwner,
  voicemailRecordCue,
} from "../src/voice/phone-tree.js";
import { casualFirstTurn, casualVoicemailTurn } from "../src/voice/greeted-by-name.js";
import { VoiceSession, type CasualCall, type JsonSocket } from "../src/voice/session.js";
import { harness, testAgent } from "./helpers.js";
import { openStream } from "./stream-capture.js";

/** Call a7962c05: an adjuster's out-of-office voicemail, as the growing partials xAI sent. */
const VANESSA = [
  "Hi, you've reached Vanessa in the Progressive claims department.",
  "I am currently out of office. Please listen to this entire message.",
  "If you need immediate assistance, please dial zero and the next available agent will assist you. If you would like to leave a voicemail, please leave one message with your name",
  "your name, number, and claim number, and I will return your call in the order it was received. Thank you.",
  "Record your message at the tone. When you are finished, hang up or press pound for more options.",
];
const POST_RECORD = "To send this message, press pound or hang up. To play it, three. If you would like to try an extension, you may do so now.";

/** The transcript as it grew: each partial holds everything said so far. */
function partials(lines: string[]): string[] {
  return lines.map((_, index) => lines.slice(0, index + 1).join(" "));
}

test("a key offered for a live person is found once its sentence is finished", () => {
  const grown = partials(VANESSA);
  assert.equal(liveKeyOffer(grown[0], false), null);
  assert.equal(liveKeyOffer(grown[1], false), null);
  assert.deepEqual(liveKeyOffer(grown[2], false), {
    key: "0",
    label: "the next available agent",
    sentence: "If you need immediate assistance, please dial zero and the next available agent will assist you.",
  });
  // Still being spoken: the sentence has not ended, so nothing is pressed yet.
  assert.equal(liveKeyOffer("If you need immediate assistance, please dial zero and the next", false), null);
  // A final transcript's last sentence counts without a period.
  assert.equal(liveKeyOffer("For immediate assistance press 0", true)?.key, "0");
  for (const [line, key, label] of [
    ["Press 0 for the operator.", "0", "the operator"],
    ["For immediate assistance, press 5.", "5", "immediate assistance"],
    ["To reach the next available agent, press 9.", "9", "the next available agent"],
    ["Press 1 for claims, press 2 for billing, or press 0 for an operator.", "0", "the operator"],
    ["To speak with a live representative, dial zero now.", "0", "a live representative"],
  ] as const) {
    assert.deepEqual(liveKeyOffer(line, false), { key, label, sentence: line }, line);
  }
  for (const line of [
    "To return to the main menu, dial zero.",
    "Press 1 for claims.",
    "When you are finished, hang up or press pound for more options.",
    "To leave a message, press 3.",
    "Please hold for the next available agent.",
  ]) {
    assert.equal(liveKeyOffer(line, true), null, line);
  }
});

test("the goal or notes must ask for a person, or for that key, and a no is a no", () => {
  for (const goal of [
    "If you reach voicemail and it offers an operator, press 0.",
    "Ask about the claim. If the voicemail says to dial zero for an agent, dial zero.",
    "Try to reach a live person about the owner's claim.",
    "Get a representative on the line and ask for the claim status.",
    "Speak to someone in claims about the payment.",
  ]) {
    assert.equal(asksForLiveKey(goal, "", "0"), true, goal);
  }
  assert.equal(asksForLiveKey("Ask about the claim.", "If you get voicemail, press 0 for the operator.", "0"), true);
  for (const goal of [
    "Ask Vanessa for the status of the owner's claim.",
    "Leave a message asking Vanessa to call the owner back.",
    "If you reach voicemail, do not press 0. Leave a message instead.",
    "Don't try to reach a live person; just leave a voicemail.",
    "Press 1 for claims if a menu answers.",
  ]) {
    assert.equal(asksForLiveKey(goal, "", "0"), false, goal);
  }
});

test("a voicemail's record cue, its owner, and the menu after recording", () => {
  const grown = partials(VANESSA);
  assert.equal(voicemailRecordCue(grown[3], false), null);
  assert.equal(voicemailRecordCue(grown[4], false), "record your message");
  assert.equal(voicemailRecordCue("Please leave a message after the beep.", false), "after the beep");
  assert.equal(voicemailRecordCue("At the tone, please record your message", true), "at the tone");
  // An option to leave a message is not the recording starting.
  assert.equal(voicemailRecordCue("To leave a message after the tone, press 3.", true), null);
  assert.equal(voicemailRecordCue("Record your message at the", false), null);
  // Queue copy that offers to take a message is not the recording starting: the call stays on hold.
  assert.equal(voicemailRecordCue("Please stay on the line, or leave a message after the tone.", true), null);
  assert.equal(voicemailRecordCue("All of our agents are busy. You may leave a message after the tone.", true), null);
  assert.equal(voicemailRecordCue("Please wait for the tone, then record your message.", true), "record your message");

  assert.equal(voicemailOwner(grown[0]), "Vanessa");
  assert.equal(voicemailOwner("You have reached the voicemail of Daniel Ortiz."), "Daniel");
  assert.equal(voicemailOwner("Thank you for calling Progressive."), null);
  assert.equal(voicemailOwner("You've reached the Progressive claims department."), null);

  assert.equal(soundsLikeVoicemail(grown[0]), false);
  assert.equal(soundsLikeVoicemail(grown[1]), true);
  assert.equal(soundsLikeVoicemail("To leave a message, press 3. For claims, press 1."), false);
  assert.equal(soundsLikeVoicemail("Thank you for calling GEICO. Please listen carefully, as our menu options have changed."), false);
  assert.equal(soundsLikeVoicemail("All of our agents are busy. Please stay on the line or leave a voicemail."), false);
  assert.equal(soundsLikeVoicemail("Hi, this is John, leave a message after the beep."), false);
  assert.equal(soundsLikeVoicemail("Sorry, I'm not available to take your call."), true);

  assert.equal(isPostRecordMenu(POST_RECORD), true);
  assert.equal(isPostRecordMenu("If you are satisfied with your message, press 1."), true);
  assert.equal(isPostRecordMenu("To speak with an agent, press 0."), false);
  assert.equal(isPostRecordMenu(grown[4]), false);
  // An ordinary menu's own message, played again or in another language.
  assert.equal(isPostRecordMenu("To hear this message again, press 9."), false);
  assert.equal(isPostRecordMenu("To hear this message in Spanish, press 2."), false);
  // A queue's option to leave a message is not the recording starting.
  assert.equal(voicemailRecordCue("Or, you can leave a message after the tone by pressing 1.", true), null);
});

test("leaving a message is asked for in so many words, and a no is a no", () => {
  for (const goal of [
    "If you reach voicemail, leave a message asking Vanessa to call the owner back.",
    "Leave her a voicemail with the owner's number.",
    "Ask about the claim, or leave a brief message if no one answers.",
  ]) {
    assert.equal(asksToLeaveMessage(goal, ""), true, goal);
  }
  for (const goal of [
    "Ask Vanessa for the status of the owner's claim.",
    "If you reach voicemail, do not leave a message.",
    "Don't leave a voicemail. Hang up and the owner will call back.",
    "If voicemail offers an operator, press 0.",
  ]) {
    assert.equal(asksToLeaveMessage(goal, ""), false, goal);
  }
});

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
}

const NATURAL = { vad: { threshold: 0.85, prefixPaddingMs: 333, silenceDurationMs: null }, bargeMinMs: 600 };
const OPENING = "Hi, this is Bob, the owner's assistant, calling on his behalf.";
const PRESS_ZERO_GOAL =
  "Ask Vanessa at Progressive claims for the status of the owner's claim. If you reach her voicemail and it offers an operator or the next available agent, press 0 to reach a person.";
const MESSAGE_GOAL =
  "Ask Vanessa at Progressive claims for the status of the owner's claim. If you reach her voicemail, leave a message asking her to call the owner back about the claim.";
const PLAIN_GOAL = "Ask Vanessa at Progressive claims for the status of the owner's claim.";

function treeBox(goal: string, extra: Partial<ConstructorParameters<typeof VoiceSession>[0]> = {}) {
  const xai = new FakeSocket();
  const events: { type: string; detail: string }[] = [];
  const hangups: string[] = [];
  const lines: string[] = [];
  const twilio: string[] = [];
  const session = new VoiceSession({
    callId: "call-vm",
    lead: { name: "Vanessa at Progressive claims", notes: null },
    agent: { ...testAgent(), disclosure: OPENING },
    xaiBaseUrl: "wss://api.x.ai/v1/realtime",
    openXai: () => xai,
    maxCallSeconds: 3600,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    onUserLine: () => {},
    onAssistantLine: (_itemId, text) => lines.push(text),
    onSystemLine: () => {},
    onOptOut: () => {},
    onTool: () => {},
    onHangup: (reason) => hangups.push(reason),
    onEvent: (type, detail) => events.push({ type, detail }),
    phoneTree: true,
    phoneTreeGoal: goal,
    phoneTreeNotes: "",
    instructionMode: "personal",
    onBehalfOf: "The owner",
    ...extra,
  });
  session.twilioSend = (payload) => twilio.push(payload);
  session.onTwilioMessage(JSON.stringify({ event: "start", streamSid: "MZ1", start: { streamSid: "MZ1" } }));
  session.start();
  xai.emit("open");
  xai.emit("message", JSON.stringify({ type: "session.updated" }));
  return { session, xai, events, hangups, lines, twilio };
}

type Tree = ReturnType<typeof treeBox>;

/** The far end's words so far, as a partial transcript of one growing item. */
function heard(box: Tree, text: string, itemId = "vm-1"): void {
  box.xai.emit("message", JSON.stringify({ type: "conversation.item.input_audio_transcription.updated", item_id: itemId, transcript: text }));
}

function finalLine(box: Tree, text: string, itemId: string): void {
  box.xai.emit("message", JSON.stringify({ type: "conversation.item.input_audio_transcription.completed", item_id: itemId, transcript: text }));
}

function inbound(box: Tree, samples: Int16Array): void {
  const bytes = encodeMulaw(samples);
  for (let at = 0; at < bytes.length; at += 160) {
    const payload = Buffer.from(bytes.subarray(at, at + 160)).toString("base64");
    box.session.onTwilioMessage(JSON.stringify({ event: "media", media: { payload, track: "inbound" } }));
  }
}

/** The rest of the greeting, the voicemail's tone, then the quiet of the recording. */
function toneAndQuiet(box: Tree): void {
  inbound(box, speechSamples(1_000));
  inbound(box, new Int16Array(8 * 300));
  inbound(box, toneSamples(1000, 500));
  inbound(box, new Int16Array(8 * 1_000));
}

function details(box: Tree, type: string): string[] {
  return box.events.filter((event) => event.type === type).map((event) => event.detail);
}

function forced(box: Tree): string[] {
  return box.xai.sent.flatMap((event) => {
    const item = event.item as { type?: string; content?: { text?: string }[] } | undefined;
    return event.type === "conversation.item.create" && item?.type === "force_message" ? [item.content?.[0]?.text ?? ""] : [];
  });
}

function asked(box: Tree): string[] {
  return box.xai.sent.flatMap((event) => {
    const response = event.response as { instructions?: string } | undefined;
    return event.type === "response.create" ? [response?.instructions ?? ""] : [];
  });
}

function dtmfFrames(box: Tree, from: number): number {
  return box.twilio.slice(from).filter((payload) => JSON.parse(payload).event === "media").length;
}

test("(a) a voicemail that offers zero for a person gets 0 as soon as that sentence ends, and no message", () => {
  const grown = partials(VANESSA);
  for (const natural of [false, true]) {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const box = treeBox(PRESS_ZERO_GOAL, natural ? { naturalTurns: NATURAL } : {});
    try {
      heard(box, grown[0]);
      mock.timers.tick(5_000);
      heard(box, grown[1]);
      mock.timers.tick(5_000);
      heard(box, `${grown[1]} If you need immediate assistance, please dial zero and the next`);
      assert.deepEqual(details(box, "dtmf"), [], `natural=${natural}: the sentence is still being spoken`);
      const before = box.twilio.length;
      heard(box, grown[2]);
      assert.deepEqual(details(box, "dtmf"), ["0"], `natural=${natural}`);
      assert.ok(dtmfFrames(box, before) > 0, `natural=${natural}: the tones go out on the call`);
      assert.deepEqual(details(box, "live_person_key"), ["key=0 label=the next available agent"], `natural=${natural}`);
      assert.deepEqual(details(box, "phone_tree_voicemail"), ["name=Vanessa"], `natural=${natural}`);
      // The rest of the greeting, as it grows, presses nothing again and asks for nothing.
      mock.timers.tick(8_000);
      heard(box, grown[3]);
      assert.deepEqual(details(box, "dtmf"), ["0"], `natural=${natural}`);
      assert.deepEqual(forced(box), [], `natural=${natural}: nothing is said to the mailbox`);
      assert.deepEqual(asked(box), [], `natural=${natural}: the model is not asked to say anything`);
      // The transfer goes through, and the call waits for a person on hold.
      finalLine(box, "Please hold while I transfer your call.", "xfer-1");
      finalLine(box, "Thank you for holding, this is Mike in claims, how can I help you?", "rep-1");
      assert.equal(box.events.some((event) => event.type === "person_reached"), true, `natural=${natural}`);
      assert.deepEqual(box.hangups, [], `natural=${natural}`);
    } finally {
      box.session.stop("test");
      mock.timers.reset();
    }
  }
});

test("(a) when 0 did not take and the greeting goes on to the tone, the call hangs up without a message", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = treeBox(PRESS_ZERO_GOAL);
  try {
    for (const text of partials(VANESSA)) {
      heard(box, text);
      mock.timers.tick(6_000);
    }
    assert.deepEqual(details(box, "dtmf"), ["0"]);
    assert.deepEqual(box.hangups, [], "not before the tone");
    toneAndQuiet(box);
    assert.deepEqual(box.hangups, ["voicemail"]);
    assert.deepEqual(forced(box), []);
    assert.deepEqual(asked(box), []);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("(b) a goal that says to leave a message leaves it after the tone, then hangs up", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = treeBox(MESSAGE_GOAL);
  try {
    for (const text of partials(VANESSA)) {
      heard(box, text);
      mock.timers.tick(6_000);
    }
    assert.deepEqual(details(box, "dtmf"), [], "a message, not a person, so no key");
    assert.deepEqual(forced(box), [], "nothing is said before the tone");
    toneAndQuiet(box);
    assert.deepEqual(forced(box), [OPENING]);
    assert.equal(box.lines.includes(OPENING), true);
    assert.deepEqual(details(box, "voicemail_tone"), ["reason=after_beep_silence"]);
    box.xai.emit("message", JSON.stringify({ type: "response.created", response: { id: "r-open" } }));
    box.xai.emit("message", JSON.stringify({ type: "response.output_audio.delta", response_id: "r-open", item_id: "i-open", delta: "T1BFTg==" }));
    box.xai.emit("message", JSON.stringify({ type: "response.done", response: { id: "r-open" } }));
    assert.equal(asked(box).length, 1, "then the model is asked for the message itself");
    assert.match(asked(box)[0], /leave the message the goal asks for/i);
    box.xai.emit("message", JSON.stringify({ type: "response.created", response: { id: "r-msg" } }));
    box.xai.emit("message", JSON.stringify({ type: "response.output_audio.delta", response_id: "r-msg", item_id: "i-msg", delta: "TVNH" }));
    box.xai.emit("message", JSON.stringify({ type: "response.output_audio_transcript.done", response_id: "r-msg", item_id: "i-msg", transcript: "Please call the owner back about the claim." }));
    box.xai.emit("message", JSON.stringify({ type: "response.done", response: { id: "r-msg" } }));
    assert.deepEqual(box.hangups, [], "the message plays out first");
    box.session.onTwilioMessage(JSON.stringify({ event: "mark", mark: { name: "drain" } }));
    assert.deepEqual(box.hangups, ["voicemail_left"]);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("(c) with no instruction about voicemail, no key is pressed and the call hangs up at the record cue, as on any mailbox", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = treeBox(PLAIN_GOAL);
  try {
    const grown = partials(VANESSA);
    for (const text of grown.slice(0, 4)) {
      heard(box, text);
      mock.timers.tick(6_000);
    }
    assert.deepEqual(details(box, "dtmf"), []);
    assert.deepEqual(box.hangups, []);
    heard(box, grown[4]);
    assert.deepEqual(box.hangups, ["voicemail"]);
    assert.deepEqual(details(box, "voicemail"), ["no message to leave"]);
    assert.deepEqual(forced(box), []);
    assert.deepEqual(asked(box), []);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("(d) the menu after recording never gets silence: the call hangs up as soon as it plays", () => {
  for (const goal of [PLAIN_GOAL, PRESS_ZERO_GOAL]) {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const box = treeBox(goal);
    try {
      for (const text of partials(VANESSA)) {
        heard(box, text);
        mock.timers.tick(2_000);
      }
      // No tone was heard, and the voicemail went on to its menu.
      heard(box, POST_RECORD, "vm-2");
      assert.deepEqual(box.hangups, ["voicemail"], goal);
    } finally {
      box.session.stop("test");
      mock.timers.reset();
    }
  }

  // Leaving a message: the menu after it ends the call too, without waiting on the playback.
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = treeBox(MESSAGE_GOAL);
  try {
    for (const text of partials(VANESSA)) {
      heard(box, text);
      mock.timers.tick(6_000);
    }
    toneAndQuiet(box);
    box.xai.emit("message", JSON.stringify({ type: "response.created", response: { id: "r-open" } }));
    box.xai.emit("message", JSON.stringify({ type: "response.done", response: { id: "r-open" } }));
    box.xai.emit("message", JSON.stringify({ type: "response.created", response: { id: "r-msg" } }));
    box.xai.emit("message", JSON.stringify({ type: "response.done", response: { id: "r-msg" } }));
    heard(box, POST_RECORD, "vm-2");
    assert.deepEqual(box.hangups, ["voicemail_left"]);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("an offer at the very end of a greeting, with no period and no final transcript, is pressed once it holds still", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = treeBox(PRESS_ZERO_GOAL);
  try {
    heard(box, "Hi, you've reached Vanessa. For immediate assistance, press zero");
    assert.deepEqual(details(box, "dtmf"), []);
    mock.timers.tick(1_499);
    assert.deepEqual(details(box, "dtmf"), []);
    mock.timers.tick(1);
    assert.deepEqual(details(box, "dtmf"), ["0"]);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

/** A placed phone-tree call to Vanessa's line, answered and streaming through the real media stream. */
async function placedTree(goal: string) {
  const box = harness();
  const placed = await box.calls.placePersonal({
    to: "+17135558101",
    recipient: "Vanessa at Progressive claims",
    goal,
    call_mode: "phone_tree",
  });
  assert.equal(placed.httpStatus, 201);
  const id = placed.body.id;
  box.calls.voiceTwiml({ callId: id, callSid: box.store.getCall(id)?.twilioCallSid ?? "", answeredBy: "" });
  const stream = openStream(box, id);
  const say = (text: string, itemId = "vm-1") =>
    stream.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: itemId, transcript: text });
  const audio = (samples: Int16Array) => {
    const bytes = encodeMulaw(samples);
    for (let at = 0; at < bytes.length; at += 160) {
      stream.twilio({ event: "media", media: { payload: Buffer.from(bytes.subarray(at, at + 160)).toString("base64"), track: "inbound" } });
    }
  };
  const summary = () => {
    const row = box.store.getCall(id);
    return { row, result: JSON.parse(row?.outcomeSummary ?? "{}") as { result?: string; summary?: string } };
  };
  return { box, id, stream, say, audio, summary };
}

function tone(call: Awaited<ReturnType<typeof placedTree>>): void {
  call.audio(speechSamples(1_000));
  call.audio(new Int16Array(8 * 300));
  call.audio(toneSamples(1000, 500));
  call.audio(new Int16Array(8 * 1_000));
}

test("the summary says plainly what happened at the voicemail", async () => {
  // 0 pressed, then the far end hung up before anyone answered.
  const pressed = await placedTree(PRESS_ZERO_GOAL);
  try {
    for (const text of partials(VANESSA).slice(0, 3)) pressed.say(text);
    pressed.stream.close();
    const { row, result } = pressed.summary();
    assert.equal(result.summary, "Reached Vanessa's voicemail; pressed 0 for the next available agent. No one answered after that. The other person hung up.");
    assert.equal(result.result, "not_achieved");
    assert.equal(row?.hangupReason, "caller");
  } finally {
    pressed.box.store.close();
  }

  // The goal asked for a message: it was left after the tone.
  const left = await placedTree(MESSAGE_GOAL);
  try {
    for (const text of partials(VANESSA)) left.say(text);
    tone(left);
    assert.deepEqual(forcedLinesOf(left.stream.sent), [left.box.store.getCall(left.id)?.greeting ?? ""]);
    left.stream.xai({ type: "response.created", response: { id: "r-open" } });
    left.stream.xai({ type: "response.done", response: { id: "r-open" } });
    left.stream.xai({ type: "response.created", response: { id: "r-msg" } });
    left.stream.xai({ type: "response.output_audio.delta", response_id: "r-msg", item_id: "i-msg", delta: "TVNH" });
    left.stream.xai({ type: "response.done", response: { id: "r-msg" } });
    left.stream.twilio({ event: "mark", mark: { name: "drain" } });
    const { row, result } = left.summary();
    assert.equal(result.summary, "Reached Vanessa's voicemail and left the message.");
    assert.equal(row?.outcome, "voicemail");
    assert.equal(row?.hangupReason, "assistant");
  } finally {
    left.stream.close();
    left.box.store.close();
  }

  // No instruction: it hung up at the record cue.
  const plain = await placedTree(PLAIN_GOAL);
  try {
    for (const text of partials(VANESSA)) plain.say(text);
    const { row, result } = plain.summary();
    assert.equal(result.summary, "Reached Vanessa's voicemail and hung up without leaving a message.");
    assert.equal(row?.outcome, "voicemail");
  } finally {
    plain.stream.close();
    plain.box.store.close();
  }

  // 0 did not take, and the greeting went on to the tone.
  const missed = await placedTree(PRESS_ZERO_GOAL);
  try {
    for (const text of partials(VANESSA)) missed.say(text);
    tone(missed);
    const { result } = missed.summary();
    assert.equal(
      result.summary,
      "Reached Vanessa's voicemail; pressed 0 for the next available agent, but the greeting went on to the tone, so the assistant hung up without leaving a message.",
    );
  } finally {
    missed.stream.close();
    missed.box.store.close();
  }
});

function forcedLinesOf(sent: Record<string, unknown>[]): string[] {
  return sent.flatMap((event) => {
    const item = event.item as { type?: string; content?: { text?: string }[] } | undefined;
    return event.type === "conversation.item.create" && item?.type === "force_message" ? [item.content?.[0]?.text ?? ""] : [];
  });
}

const TREE_INSTRUCTIONS = "Phone-tree instructions for this call.";
const VOICEMAIL_SCRIPT = "Hi, this is Bob, the owner's assistant. Please call the owner back about the claim.";

/** A person-mode personal call that leaves a voicemail: its stream listens from the answer, before AMD. */
function listenBox(goal: string) {
  const box = treeBox(goal, {
    callId: "call-listen",
    phoneTree: false,
    mode: "listen",
    mailbox: {
      liveAgent: { ...testAgent(), disclosure: OPENING },
      voicemailAgent: { ...testAgent(), disclosure: VOICEMAIL_SCRIPT },
      phoneTree: { agent: { ...testAgent(), disclosure: OPENING, instructions: TREE_INSTRUCTIONS }, tools: personalToolDefinitions(false, "phone_tree") },
    },
  });
  return box;
}

function lastSessionUpdate(box: Tree): { instructions?: string; tools?: { name?: string }[]; turn_detection?: unknown } | undefined {
  const updates = box.xai.sent.filter((event) => event.type === "session.update");
  return updates.at(-1)?.session as { instructions?: string; tools?: { name?: string }[]; turn_detection?: unknown } | undefined;
}

test("in person mode, a voicemail that offers zero for a person gets 0 when the goal asks, and the call goes on as a phone tree", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = listenBox(PRESS_ZERO_GOAL);
  try {
    const grown = partials(VANESSA);
    heard(box, grown[0]);
    heard(box, grown[1]);
    assert.deepEqual(details(box, "dtmf"), []);
    heard(box, grown[2]);
    assert.deepEqual(details(box, "dtmf"), ["0"]);
    assert.deepEqual(details(box, "live_person_key"), ["key=0 label=the next available agent"]);
    const update = lastSessionUpdate(box);
    assert.equal(update?.instructions, TREE_INSTRUCTIONS, "the phone-tree instructions");
    assert.equal(update?.tools?.some((tool) => tool.name === "send_digits"), true, "and its tools");
    assert.equal(update?.turn_detection, null, "manual turns, as on hold");
    // AMD's machine result comes later. No voicemail is left.
    signalMailbox("call-listen", "voicemail");
    toneAndQuiet(box);
    assert.deepEqual(forced(box), []);
    finalLine(box, "Thank you for holding, this is Mike in claims, how can I help you?", "rep-1");
    assert.equal(box.events.some((event) => event.type === "person_reached"), true);
  } finally {
    box.session.stop("test");
    resetMailboxes();
    mock.timers.reset();
  }
});

test("in person mode with no ask for a person, the voicemail is left after the tone as today", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = listenBox(PLAIN_GOAL);
  try {
    for (const text of partials(VANESSA)) heard(box, text);
    assert.deepEqual(details(box, "dtmf"), []);
    signalMailbox("call-listen", "voicemail");
    toneAndQuiet(box);
    box.xai.emit("message", JSON.stringify({ type: "session.updated" }));
    assert.deepEqual(forced(box), [VOICEMAIL_SCRIPT]);
  } finally {
    box.session.stop("test");
    resetMailboxes();
    mock.timers.reset();
  }
});

test("a person-mode call that pressed 0 at voicemail stays live through AMD's machine result, and says so in its summary", async () => {
  const box = harness();
  try {
    const placed = await box.calls.placePersonal({
      to: "+17135558102",
      recipient: "Vanessa at Progressive claims",
      goal: PRESS_ZERO_GOAL,
      voicemail_behavior: "leave_message",
      voicemail_message: VOICEMAIL_SCRIPT,
    });
    assert.equal(placed.httpStatus, 201);
    const id = placed.body.id;
    const sid = box.store.getCall(id)?.twilioCallSid ?? "";
    assert.match(box.calls.voiceTwiml({ callId: id, callSid: sid }), /resume/);
    const stream = openStream(box, id, "listen");
    for (const text of partials(VANESSA).slice(0, 3)) {
      stream.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: "vm-1", transcript: text });
    }
    const events = box.store.listEvents(id).map((event) => `${event.type} ${event.detail ?? ""}`);
    assert.equal(events.includes("dtmf 0"), true);
    assert.equal(events.includes("live_person_key key=0 label=the next available agent"), true);
    box.calls.amdStatus({ callSid: sid, answeredBy: "machine_end_beep" });
    assert.equal(box.store.getCall(id)?.status, "in_progress", "AMD's machine result does not end the call");
    stream.close();
    const row = box.store.getCall(id);
    const result = JSON.parse(row?.outcomeSummary ?? "{}") as { summary?: string };
    assert.equal(result.summary, "Reached Vanessa's voicemail; pressed 0 for the next available agent. No one answered after that. The other person hung up.");
  } finally {
    box.store.close();
  }
});

test("after 0 reaches a queue, a record cue with no tone and no quiet does not hang up on the queue", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = treeBox(PRESS_ZERO_GOAL);
  try {
    for (const text of partials(VANESSA).slice(0, 3)) {
      heard(box, text);
      mock.timers.tick(5_000);
    }
    assert.deepEqual(details(box, "dtmf"), ["0"]);
    finalLine(box, "Please hold while I transfer your call.", "xfer-1");
    // A queue that offers to take a message, then plays music: no tone, and never quiet.
    finalLine(box, "If you would rather not wait, record your message at the tone.", "queue-1");
    for (let at = 0; at < 13; at += 1) {
      inbound(box, speechSamples(1_000));
      mock.timers.tick(1_000);
    }
    assert.deepEqual(box.hangups, []);
    assert.deepEqual(details(box, "voicemail_tone"), ["reason=max_wait"]);
    finalLine(box, "Thanks for waiting, this is Dana in claims. How can I help?", "rep-1");
    assert.equal(box.events.some((event) => event.type === "person_reached"), true);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("a partial that rewrites the offer sentence does not press the key twice", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = treeBox(PRESS_ZERO_GOAL);
  try {
    heard(box, "Hi, you've reached Vanessa. If you need immediate assistance, please dial zero and the next available agent will assist you. If");
    mock.timers.tick(3_000);
    heard(box, "Hi, you've reached Vanessa. If you need immediate assistance, please dial zero, and the next available agent will assist you! If you would");
    mock.timers.tick(3_000);
    heard(box, "Hi, you've reached Vanessa. If you need immediate assistance please dial 0 and the next available agent will assist you. If you would like");
    assert.deepEqual(details(box, "dtmf"), ["0"]);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("after 0 a person answered, so the summary goes on with what they said; a key on a plain menu is no voicemail", () => {
  const answered = fallbackPersonalSummary({
    goal: PRESS_ZERO_GOAL,
    hangupReason: "caller",
    lines: [{ speaker: "lead", text: "This is Mike in claims. The claim was paid on Monday." }],
    voicemail: voicemailSteps([
      { type: "phone_tree_voicemail", detail: "name=Vanessa" },
      { type: "live_person_key", detail: "key=0 label=the next available agent" },
      { type: "person_reached", detail: "Thank you for holding, this is Mike in claims" },
    ]),
  });
  assert.equal(
    answered.summary,
    'Reached Vanessa\'s voicemail; pressed 0 for the next available agent. They said: "This is Mike in claims. The claim was paid on Monday." The other person hung up.',
  );
  assert.equal(answered.result, "partially");

  const menu = fallbackPersonalSummary({
    goal: "Reach a live person about the owner's claim.",
    hangupReason: null,
    lines: [{ speaker: "lead", text: "Press 1 for claims, or press 0 for an operator." }],
    voicemail: voicemailSteps([{ type: "live_person_key", detail: "key=0 label=the operator" }]),
  });
  assert.equal(menu.summary, "Pressed 0 for the operator. No one answered after that. The call ended.");
  assert.equal(menu.result, "not_achieved");
  assert.equal(voicemailSteps([{ type: "dtmf", detail: "1" }, { type: "hold", detail: "please hold" }]), null);

  // "Not available to take your call", then she picked up after all.
  const pickedUp = fallbackPersonalSummary({
    goal: PLAIN_GOAL,
    hangupReason: "caller",
    lines: [{ speaker: "lead", text: "Sorry, this is Vanessa, I'm here now." }],
    voicemail: voicemailSteps([
      { type: "phone_tree_voicemail", detail: "name=Vanessa" },
      { type: "person_reached", detail: "Sorry, this is Vanessa" },
    ]),
  });
  assert.equal(pickedUp.summary, 'Reached Vanessa\'s voicemail. They said: "Sorry, this is Vanessa, I\'m here now." The other person hung up.');
});

const CLAIMANT_GOAL = "Ask GEICO claims for the status of Alex's claim. Alex is the claimant, calling about his own claim.";
const BUSINESS_MENU = "Which best describes your business? Say law firm, body shop, or medical provider.";

function reply(box: Tree, id: string, transcript: string, audio = "QUFBQQ=="): void {
  box.xai.emit("message", JSON.stringify({ type: "response.created", response: { id } }));
  box.xai.emit("message", JSON.stringify({ type: "response.output_audio.delta", response_id: id, item_id: `item-${id}`, delta: audio }));
  box.xai.emit("message", JSON.stringify({ type: "response.output_audio_transcript.done", response_id: id, item_id: `item-${id}`, transcript }));
}

function done(box: Tree, id: string): void {
  box.xai.emit("message", JSON.stringify({ type: "response.done", response: { id } }));
}

test("an answer the menu turned down is never given again after the re-ask (GEICO b2853b64)", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = treeBox(CLAIMANT_GOAL, { naturalTurns: NATURAL, lead: { name: "GEICO claims", notes: null } });
  try {
    finalLine(box, BUSINESS_MENU, "m-1");
    mock.timers.tick(1_200);
    assert.equal(asked(box).length, 1);
    reply(box, "r-1", "Claimant.");
    done(box, "r-1");
    mock.timers.tick(2_000);
    finalLine(box, "I'm sorry, I didn't understand.", "m-2");
    assert.deepEqual(details(box, "phone_tree_answer_rejected"), ["speech=Claimant"]);
    finalLine(box, BUSINESS_MENU, "m-3");
    assert.equal(asked(box).length, 2, "the re-ask goes to the model at once");
    assert.match(asked(box)[1], /The menu did not accept "Claimant"\. Do not say or press that again\. If no option the menu offers is true for the goal, say "representative" or press 0\./);
    // The model says it again anyway: what is still queued is cleared, and Bob says "Representative." instead.
    const sent = box.twilio.length;
    reply(box, "r-2", "Claimant.", "Q0xBSU1BTlQ=");
    const after = box.twilio.slice(sent);
    const media = after.findIndex((payload) => payload.includes("Q0xBSU1BTlQ="));
    assert.ok(media >= 0 && after.findIndex((payload) => JSON.parse(payload).event === "clear") > media);
    assert.deepEqual(details(box, "phone_tree_answer_blocked"), ["speech=Claimant"]);
    assert.deepEqual(forced(box), ["Representative."]);
    done(box, "r-2");
    const before = box.twilio.length;
    reply(box, "r-rep", "Representative.", "UkVQ");
    done(box, "r-rep");
    assert.equal(box.twilio.slice(before).some((payload) => payload.includes("UkVQ")), true, "the fallback is spoken to the menu");
    assert.deepEqual(details(box, "phone_tree_answer_blocked"), ["speech=Claimant"]);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("a key the menu turned down is refused if the model presses it again, with natural turns off", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = treeBox(CLAIMANT_GOAL, { lead: { name: "GEICO claims", notes: null } });
  try {
    const menu = "For law firms, press 1. For body shops, press 2. For medical providers, press 3.";
    finalLine(box, menu, "m-1");
    assert.equal(asked(box).length, 1);
    box.xai.emit("message", JSON.stringify({ type: "response.created", response: { id: "r-1" } }));
    box.xai.emit(
      "message",
      JSON.stringify({ type: "response.function_call_arguments.done", response_id: "r-1", name: "send_digits", call_id: "fn-1", arguments: JSON.stringify({ digits: "4" }) }),
    );
    done(box, "r-1");
    mock.timers.tick(2_000);
    finalLine(box, "That is not a valid entry.", "m-2");
    assert.deepEqual(details(box, "phone_tree_answer_rejected"), ["key=4"]);
    assert.equal(asked(box).length, 1, "the notice alone is not a menu");
    finalLine(box, menu, "m-3");
    assert.equal(asked(box).length, 2, "the menu asking again goes to the model");
    assert.match(asked(box)[1], /The menu did not accept key 4\./);
    box.xai.emit("message", JSON.stringify({ type: "response.created", response: { id: "r-2" } }));
    box.xai.emit(
      "message",
      JSON.stringify({ type: "response.function_call_arguments.done", response_id: "r-2", name: "send_digits", call_id: "fn-2", arguments: JSON.stringify({ digits: "4" }) }),
    );
    assert.deepEqual(details(box, "dtmf"), ["4"], "4 is not pressed again");
    assert.deepEqual(details(box, "phone_tree_answer_blocked"), ["key=4"]);
    const output = box.xai.sent.filter((event) => (event.item as { type?: string } | undefined)?.type === "function_call_output").at(-1);
    assert.match(String((output?.item as { output?: string } | undefined)?.output), /did not accept that key/);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

test("a Silence. answer later in a phone tree is still cleared once the earlier answer has played out", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = treeBox(PLAIN_GOAL);
  try {
    finalLine(box, "Please say the name of the person you are calling.", "m-1");
    reply(box, "r-1", "Vanessa.", Buffer.alloc(4_000, 0x7f).toString("base64"));
    done(box, "r-1");
    mock.timers.tick(5_000);
    finalLine(box, "Thank you. Your call is being connected now, one moment while we find her.", "m-2");
    mock.timers.tick(9_000);
    finalLine(box, "Welcome to the claims line.", "m-3");
    const sent = box.twilio.length;
    reply(box, "r-2", "Silence.", "U0lMRU5DRQ==");
    done(box, "r-2");
    const after = box.twilio.slice(sent);
    const media = after.findIndex((payload) => payload.includes("U0lMRU5DRQ=="));
    assert.ok(media >= 0 && after.findIndex((payload) => JSON.parse(payload).event === "clear") > media);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }
});

// Review follow-ups: none of the voicemail handling may fire on an ordinary menu, a queue, or a person.

const PERSON_GOAL = "Speak to a representative about the owner's claim status.";
const OWN_GREETING = "Hi, you've reached Vanessa in claims. I am out of the office. Record your message at the tone.";

function tones(box: Tree, samples: Int16Array[]): void {
  for (const part of samples) inbound(box, part);
}

test("'To hear this message again' or 'in Spanish' on an ordinary menu or hold never hangs up", () => {
  for (const natural of [false, true]) {
    for (const goal of [PLAIN_GOAL, PERSON_GOAL]) {
      mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
      const box = treeBox(goal, natural ? { naturalTurns: NATURAL } : {});
      try {
        finalLine(box, "Thank you for calling Progressive. To hear this message in Spanish, press 2.", "m-1");
        mock.timers.tick(5_000);
        finalLine(box, "Please hold while we transfer your call.", "h-1");
        mock.timers.tick(20 * 60_000);
        finalLine(box, "Thank you for holding. To hear this message again, press 9.", "h-2");
        assert.deepEqual(box.hangups, [], `natural=${natural} goal=${goal}`);
        assert.deepEqual(details(box, "phone_tree_voicemail"), [], `natural=${natural} goal=${goal}`);
      } finally {
        box.session.stop("test");
        mock.timers.reset();
      }
    }
  }
});

test("waiting for the tone, a person who answers is still heard, and the call never hangs up on them", () => {
  // After 0, a queue that offers a message, its music, then the rep (P18).
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const queue = treeBox(PRESS_ZERO_GOAL);
  try {
    heard(queue, "Hi, you've reached Vanessa. I am out of the office. If you need immediate assistance, please dial zero and the next available agent will assist you. If");
    assert.deepEqual(details(queue, "dtmf"), ["0"]);
    mock.timers.tick(5_000);
    finalLine(queue, "Please hold while I transfer your call.", "xfer-1");
    finalLine(queue, "If you would rather not wait, record your message at the tone.", "queue-1");
    for (let at = 0; at < 5; at += 1) {
      inbound(queue, speechSamples(1_000));
      mock.timers.tick(1_000);
    }
    finalLine(queue, "Thanks for waiting, this is Dana in claims. How can I help?", "rep-1");
    inbound(queue, new Int16Array(8 * 3_000));
    assert.equal(queue.events.some((event) => event.type === "person_reached"), true);
    assert.deepEqual(queue.hangups, []);
  } finally {
    queue.session.stop("test");
    mock.timers.reset();
  }

  // Vanessa picks up herself right after her own cue (P10).
  for (const goal of [MESSAGE_GOAL, PRESS_ZERO_GOAL]) {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const box = treeBox(goal);
    try {
      heard(box, OWN_GREETING);
      inbound(box, speechSamples(800));
      finalLine(box, "Hello? Sorry, this is Vanessa, I'm here. Who's calling?", "p-1");
      inbound(box, new Int16Array(8 * 3_000));
      mock.timers.tick(13_000);
      assert.equal(box.events.some((event) => event.type === "person_reached"), true, goal);
      assert.deepEqual(box.hangups, [], goal);
      assert.equal(forced(box).includes("Representative."), false, goal);
      assert.deepEqual(details(box, "voicemail_tone"), [], goal);
    } finally {
      box.session.stop("test");
      mock.timers.reset();
    }
  }

  // A goal that asks for a person and a message: a queue's cue, then music, no tone (P19).
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const both = treeBox(`${PRESS_ZERO_GOAL} If no one answers, leave a message asking her to call the owner back.`);
  try {
    heard(both, "Hi, you've reached Vanessa. I am out of the office. If you need immediate assistance, please dial zero and the next available agent will assist you. If");
    mock.timers.tick(5_000);
    finalLine(both, "Please hold while I transfer your call.", "xfer-1");
    finalLine(both, "If you would rather not wait, record your message at the tone.", "queue-1");
    for (let at = 0; at < 13; at += 1) {
      inbound(both, speechSamples(1_000));
      mock.timers.tick(1_000);
    }
    assert.deepEqual(forced(both), [], "no message into a queue");
    assert.deepEqual(both.hangups, []);
  } finally {
    both.session.stop("test");
    mock.timers.reset();
  }
});

test("a queue's callback or voicemail key is not a key for a live person", () => {
  for (const line of [
    "Please hold for the next available agent, or press 1 to request a callback.",
    "If you'd like the next available agent to call you back, press 1.",
    "For immediate assistance, please visit our website or press 1 to request a callback.",
    "To leave a voicemail for the next available agent, press 2.",
  ]) {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const box = treeBox(PERSON_GOAL);
    try {
      finalLine(box, "Please hold while we transfer your call.", "h-1");
      mock.timers.tick(60_000);
      finalLine(box, line, "h-2");
      assert.deepEqual(details(box, "dtmf"), [], line);
      assert.deepEqual(details(box, "live_person_key"), [], line);
    } finally {
      box.session.stop("test");
      mock.timers.reset();
    }
  }
});

test("a menu that asks for speech after a tone, or a queue's voicemail offer by pressing a key, is not a voicemail", () => {
  for (const [goal, line] of [
    [PLAIN_GOAL, "At the tone, please say the name of the department you want."],
    [PLAIN_GOAL, "Please state your name after the tone, and I will connect you."],
    [PERSON_GOAL, "Please state your name after the tone, and I will connect you."],
  ] as const) {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const box = treeBox(goal);
    try {
      finalLine(box, line, "m-1");
      tones(box, [speechSamples(500), new Int16Array(8 * 300), toneSamples(1000, 500), new Int16Array(8 * 1_000)]);
      assert.deepEqual(box.hangups, [], `${goal} ${line}`);
    } finally {
      box.session.stop("test");
      mock.timers.reset();
    }
  }

  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const held = treeBox(PLAIN_GOAL);
  try {
    finalLine(held, "Please hold while we transfer your call.", "h-1");
    mock.timers.tick(5 * 60_000);
    finalLine(held, "You may also leave a voicemail by pressing 1.", "h-2");
    finalLine(held, "Or, you can leave a message after the tone by pressing 1.", "h-3");
    finalLine(held, "All of our agents are busy, but you can leave us a voicemail and we will return your call.", "h-4");
    assert.deepEqual(held.hangups, []);
    assert.deepEqual(details(held, "phone_tree_voicemail"), []);
  } finally {
    held.session.stop("test");
    mock.timers.reset();
  }
});

test("a key pressed from a partial is not pressed again by its final, and a menu's named option still wins", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = treeBox(PRESS_ZERO_GOAL, { naturalTurns: NATURAL });
  try {
    const line = "Hi, you've reached Vanessa. I'm out of the office. Press 0 for the operator.";
    heard(box, line, "vm-1");
    assert.deepEqual(details(box, "dtmf"), ["0"]);
    mock.timers.tick(900);
    finalLine(box, line, "vm-1");
    mock.timers.tick(5_000);
    assert.deepEqual(details(box, "dtmf"), ["0"]);
    assert.deepEqual(asked(box), [], "the final is not put to the model as a new menu");
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }

  // A person who answers in the same transcript, after the offer, is still heard.
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const same = treeBox(PRESS_ZERO_GOAL);
  try {
    const line = "Hi, you've reached Vanessa. I'm out of the office. Press 0 for the operator.";
    heard(same, line, "vm-1");
    assert.deepEqual(details(same, "dtmf"), ["0"]);
    mock.timers.tick(4_000);
    finalLine(same, `${line} Claims, this is Mike, how can I help you?`, "vm-1");
    assert.equal(same.events.some((event) => event.type === "person_reached"), true);
    assert.deepEqual(details(same, "dtmf"), ["0"]);
  } finally {
    same.session.stop("test");
    mock.timers.reset();
  }

  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const menu = treeBox("Talk to someone in claims about the owner's claim.", { naturalTurns: NATURAL, lead: { name: "Progressive claims", notes: null } });
  try {
    heard(menu, "For claims, press 1. For billing, press 2. To speak with someone, press 0.", "m-1");
    mock.timers.tick(500);
    finalLine(menu, "For claims, press 1. For billing, press 2. To speak with someone, press 0.", "m-1");
    mock.timers.tick(5_000);
    assert.deepEqual(details(menu, "dtmf"), ["1"]);
  } finally {
    menu.session.stop("test");
    mock.timers.reset();
  }
});

test("an 'I'm sorry' notice is read with what follows it, and never hides a person", () => {
  // Natural turns off: the notice and the menu asking again in one transcript (P4).
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const merged = treeBox(CLAIMANT_GOAL, { lead: { name: "GEICO claims", notes: null } });
  try {
    finalLine(merged, BUSINESS_MENU, "m-1");
    reply(merged, "r-1", "Claimant.");
    done(merged, "r-1");
    mock.timers.tick(9_000);
    finalLine(merged, `I'm sorry, I didn't understand. ${BUSINESS_MENU}`, "m-2");
    assert.equal(asked(merged).length, 2);
    assert.match(asked(merged)[1], /The menu did not accept "Claimant"/);
  } finally {
    merged.session.stop("test");
    mock.timers.reset();
  }

  // On hold, a rep who says she did not catch something is a person (P16).
  for (const line of [
    "Hello? Sorry, I didn't hear anything. Are you there?",
    "Claims, this is Mike. Sorry, I didn't catch that, how can I help you?",
  ]) {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const box = treeBox(PLAIN_GOAL);
    try {
      finalLine(box, "Please hold while we transfer your call.", "h-1");
      mock.timers.tick(30_000);
      finalLine(box, line, "rep-1");
      assert.equal(box.events.some((event) => event.type === "person_reached"), true, line);
    } finally {
      box.session.stop("test");
      mock.timers.reset();
    }
  }
});

test("The owner taking over while Bob waits for the tone cancels the wait, and no takeover starts while he leaves the message", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = treeBox(MESSAGE_GOAL);
  try {
    heard(box, OWN_GREETING);
    box.session.beginOwnerTakeover();
    mock.timers.tick(12_500);
    box.xai.emit("message", JSON.stringify({ type: "response.created", response: { id: "r-x" } }));
    done(box, "r-x");
    mock.timers.tick(91_000);
    assert.deepEqual(forced(box), []);
    assert.equal(box.lines.includes(OPENING), false);
    assert.deepEqual(box.hangups, []);
    assert.deepEqual(details(box, "voicemail_tone"), [], "the wait ended when the owner took over");
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }

  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const leaving = treeBox(MESSAGE_GOAL);
  try {
    heard(leaving, OWN_GREETING);
    toneAndQuiet(leaving);
    assert.deepEqual(forced(leaving), [OPENING]);
    assert.equal(leaving.session.takeoverBlock(), "voicemail");
  } finally {
    leaving.session.stop("test");
    mock.timers.reset();
  }
});

test("a person-mode call whose 0 did not take leaves its own voicemail script at the tone", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = listenBox(PRESS_ZERO_GOAL);
  try {
    for (const text of partials(VANESSA)) {
      heard(box, text);
      mock.timers.tick(3_000);
    }
    assert.deepEqual(details(box, "dtmf"), ["0"]);
    signalMailbox("call-listen", "voicemail");
    toneAndQuiet(box);
    assert.deepEqual(forced(box), [VOICEMAIL_SCRIPT]);
    assert.deepEqual(box.hangups, []);
  } finally {
    box.session.stop("test");
    resetMailboxes();
    mock.timers.reset();
  }
});

test("goal wording: a turned-down ask, someone in a message, and a message with words in between", () => {
  assert.equal(asksForLivePerson("If you can't reach anyone, leave a voicemail.", ""), false);
  assert.equal(asksForLivePerson("Leave a message asking Vanessa to get someone to call the owner back.", ""), false);
  assert.equal(asksForLivePerson("Get a representative on the line.", ""), true);
  assert.equal(asksToLeaveMessage("Leave a detailed message about the claim.", ""), true);
  assert.equal(asksToLeaveMessage("Leave Vanessa a message to call the owner back.", ""), true);
  assert.equal(asksToLeaveMessage("If you can't reach anyone, leave a voicemail.", ""), true);
  assert.equal(voicemailOwner("You've reached Dr. Patel's office."), "Patel");
});

test("a turned-down answer is the one given to that menu, a no-input notice never refuses a key, and the re-ask's wording may differ", () => {
  // An accepted answer, then a no-input notice on the next menu (P5).
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const next = treeBox("Ask Progressive about the status of the owner's claim.");
  try {
    finalLine(next, "Please say claims, billing, or roadside assistance.", "m-1");
    reply(next, "r-1", "Claims.");
    done(next, "r-1");
    mock.timers.tick(9_000);
    finalLine(next, "Are you calling about an existing claim? Please say yes or no.", "m-2");
    mock.timers.tick(6_000);
    finalLine(next, "I'm sorry, I didn't hear anything.", "m-3");
    assert.deepEqual(details(next, "phone_tree_answer_rejected"), []);
  } finally {
    next.session.stop("test");
    mock.timers.reset();
  }

  // A number keyed, then "I didn't get that": keying it again is allowed (P7).
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const keyed = treeBox("Ask about the owner's policy.", { phoneTreeNotes: "Policy number 4417730098." });
  try {
    const prompt = "Please enter your policy number followed by the pound key.";
    finalLine(keyed, prompt, "m-1");
    keyedReply(keyed, "r-1", "4417730098#");
    done(keyed, "r-1");
    mock.timers.tick(9_000);
    finalLine(keyed, "I'm sorry, I didn't get that.", "m-2");
    finalLine(keyed, prompt, "m-3");
    keyedReply(keyed, "r-2", "4417730098#");
    done(keyed, "r-2");
    assert.deepEqual(details(keyed, "dtmf"), ["len=10 …98", "len=10 …98"]);
    assert.deepEqual(details(keyed, "phone_tree_answer_blocked"), []);
  } finally {
    keyed.session.stop("test");
    mock.timers.reset();
  }

  // The re-ask says "or a medical provider" this time (P15).
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const worded = treeBox(CLAIMANT_GOAL, { lead: { name: "GEICO claims", notes: null } });
  try {
    finalLine(worded, BUSINESS_MENU, "m-1");
    reply(worded, "r-1", "Claimant.");
    done(worded, "r-1");
    mock.timers.tick(9_000);
    finalLine(worded, "I'm sorry, I didn't understand.", "m-2");
    finalLine(worded, "Which best describes your business? Say law firm, body shop, or a medical provider.", "m-3");
    assert.match(asked(worded).at(-1) ?? "", /The menu did not accept "Claimant"/);
    reply(worded, "r-2", "Claimant.");
    assert.deepEqual(details(worded, "phone_tree_answer_blocked"), ["speech=Claimant"]);
  } finally {
    worded.session.stop("test");
    mock.timers.reset();
  }
});

test("the re-ask's note never tells Bob to give what was turned down, and does not echo a long number", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const rep = treeBox(CLAIMANT_GOAL, { lead: { name: "GEICO claims", notes: null } });
  try {
    finalLine(rep, BUSINESS_MENU, "m-1");
    reply(rep, "r-1", "Representative.");
    done(rep, "r-1");
    mock.timers.tick(9_000);
    finalLine(rep, "I'm sorry, I didn't understand.", "m-2");
    finalLine(rep, BUSINESS_MENU, "m-3");
    const note = asked(rep).at(-1) ?? "";
    assert.match(note, /The menu did not accept "Representative"\. Do not say or press that again\. If no option the menu offers is true for the goal, press 0\./);
  } finally {
    rep.session.stop("test");
    mock.timers.reset();
  }

  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const number = treeBox("Ask about the owner's policy.", { phoneTreeNotes: "Policy number 4417730098." });
  try {
    const prompt = "Please enter your policy number followed by the pound key.";
    finalLine(number, prompt, "m-1");
    keyedReply(number, "r-1", "4417730098#");
    done(number, "r-1");
    mock.timers.tick(9_000);
    finalLine(number, "That is not a valid policy number.", "m-2");
    finalLine(number, prompt, "m-3");
    const note = asked(number).at(-1) ?? "";
    assert.match(note, /The menu did not accept the number you entered\./);
    assert.equal(note.includes("4417730098"), false);
  } finally {
    number.session.stop("test");
    mock.timers.reset();
  }
});

test("a voicemail with no cue words still never gets silence past its tone, and a ringback after 0 is not that tone", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const plain = treeBox(PLAIN_GOAL);
  try {
    heard(plain, "Hi, you've reached Daniel's voicemail. Leave your name and number and I'll call you back.");
    tones(plain, [speechSamples(1_000), new Int16Array(8 * 300), toneSamples(1000, 500), new Int16Array(8 * 1_000)]);
    assert.deepEqual(plain.hangups, ["voicemail"]);
  } finally {
    plain.session.stop("test");
    mock.timers.reset();
  }

  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const ring = treeBox(PRESS_ZERO_GOAL);
  try {
    heard(ring, OWN_GREETING.replace("Record your message at the tone.", "For immediate assistance, press 0."));
    assert.deepEqual(details(ring, "dtmf"), ["0"]);
    // The transfer rings: two seconds of tone, four of quiet.
    tones(ring, [toneSamples(440, 2_000), new Int16Array(8 * 4_000), toneSamples(440, 2_000), new Int16Array(8 * 4_000)]);
    assert.deepEqual(ring.hangups, []);
  } finally {
    ring.session.stop("test");
    mock.timers.reset();
  }
});

function keyedReply(box: Tree, id: string, keys: string): void {
  box.xai.emit("message", JSON.stringify({ type: "response.created", response: { id } }));
  box.xai.emit(
    "message",
    JSON.stringify({ type: "response.function_call_arguments.done", response_id: id, name: "send_digits", call_id: `fn-${id}`, arguments: JSON.stringify({ digits: keys }) }),
  );
}

/** A short chime, then the quiet after it: a voicemail's beep, or a queue's. */
function chime(box: Tree): void {
  tones(box, [new Int16Array(8 * 300), toneSamples(1000, 500), new Int16Array(8 * 1_500)]);
}

test("only a voicemail's beep ends the wait for its tone, and the wait ends with a key for a person, a queue, or a cue already heard", () => {
  // A tone longer than a voicemail's beep, such as a ringback, is not its beep.
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const daniel = treeBox(PLAIN_GOAL);
  try {
    heard(daniel, "Hi, you've reached Daniel's voicemail. Leave your name and number and I'll call you back.");
    tones(daniel, [speechSamples(1_000), new Int16Array(8 * 300), toneSamples(440, 2_000), new Int16Array(8 * 1_000)]);
    assert.deepEqual(daniel.hangups, []);
    chime(daniel);
    assert.deepEqual(daniel.hangups, ["voicemail"]);
  } finally {
    daniel.session.stop("test");
    mock.timers.reset();
  }

  // After 0, a queue's chime is not the voicemail's beep, whether the voicemail was heard before the key or after it.
  for (const lines of [
    ["Hi, you've reached Vanessa in claims. I am out of the office. For immediate assistance, press 0."],
    ["Press 0 for the operator.", "Press 0 for the operator. I'm out of the office this week."],
  ]) {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const box = treeBox(PRESS_ZERO_GOAL);
    try {
      for (const line of lines) heard(box, line);
      assert.deepEqual(details(box, "dtmf"), ["0"], lines[0]);
      chime(box);
      assert.deepEqual(box.hangups, [], lines[0]);
    } finally {
      box.session.stop("test");
      mock.timers.reset();
    }
  }

  // After 0, a queue's record cue: its quiet is no tone, and the same cue again does not start another wait.
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const queue = treeBox(PRESS_ZERO_GOAL);
  try {
    heard(queue, "Hi, you've reached Vanessa. I am out of the office. For immediate assistance, press 0.");
    finalLine(queue, "Please hold while I transfer your call.", "xfer-1");
    const offer = "If you would rather not wait, record your message at the tone.";
    finalLine(queue, offer, "queue-1");
    inbound(queue, new Int16Array(8 * 3_000));
    assert.deepEqual(queue.hangups, []);
    assert.deepEqual(details(queue, "voicemail_tone"), ["reason=silence_no_beep"]);
    finalLine(queue, offer, "queue-2");
    assert.deepEqual(details(queue, "voicemail_record_cue"), ["record your message"]);
    finalLine(queue, "Thanks for waiting, this is Dana in claims. How can I help?", "rep-1");
    assert.equal(queue.events.some((event) => event.type === "person_reached"), true);
    assert.deepEqual(queue.hangups, []);
  } finally {
    queue.session.stop("test");
    mock.timers.reset();
  }

  // A record cue, then queue copy: a queue, so its chime is no voicemail's tone and no message goes into it.
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const busy = treeBox(MESSAGE_GOAL);
  try {
    finalLine(busy, "Please record your message at the tone.", "m-1");
    finalLine(busy, "All of our agents are busy. Please stay on the line.", "m-2");
    chime(busy);
    assert.deepEqual(forced(busy), []);
    assert.deepEqual(busy.hangups, []);
  } finally {
    busy.session.stop("test");
    mock.timers.reset();
  }
});

test("waiting for the tone, the voicemail's own menu is not answered, and an ordinary menu's 'to save it' never hangs up", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = treeBox(MESSAGE_GOAL);
  try {
    finalLine(box, `${OWN_GREETING} When you are finished, press pound for more options.`, "vm-1");
    assert.deepEqual(asked(box), [], "no menu prompt for the voicemail's own words");
    assert.deepEqual(details(box, "dtmf"), []);
    toneAndQuiet(box);
    assert.deepEqual(forced(box), [OPENING]);
  } finally {
    box.session.stop("test");
    mock.timers.reset();
  }

  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const address = treeBox("Ask Progressive to confirm the owner's new mailing address.");
  try {
    finalLine(address, "We have your new mailing address. To save it, press 1. To change it, press 2.", "m-1");
    assert.deepEqual(address.hangups, []);
    assert.equal(asked(address).length, 1, "the menu goes to the model");
  } finally {
    address.session.stop("test");
    mock.timers.reset();
  }
});

test("a turned-down answer: only that menu's, never pressed again by the session, read in new words, and a person may ask for any key", () => {
  // An answer to an earlier menu is not what a later menu's notice turns down.
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const earlier = treeBox("Ask Progressive about the status of the owner's claim.");
  try {
    finalLine(earlier, "Please say claims, billing, or roadside assistance.", "m-1");
    reply(earlier, "r-1", "Claims.");
    done(earlier, "r-1");
    mock.timers.tick(9_000);
    finalLine(earlier, "Please enter your claim number followed by the pound key.", "m-2");
    mock.timers.tick(6_000);
    finalLine(earlier, "That is not a valid entry.", "m-3");
    assert.deepEqual(details(earlier, "phone_tree_answer_rejected"), []);
  } finally {
    earlier.session.stop("test");
    mock.timers.reset();
  }

  // Natural turns: a key the session pressed by itself and the menu turned down is not pressed again when the menu rewords itself.
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const auto = treeBox("Ask the front desk the rate for one king room tonight.", { naturalTurns: NATURAL, lead: { name: "Holiday Inn", notes: null } });
  try {
    finalLine(auto, "For the front desk, press 2.", "m-1");
    assert.deepEqual(details(auto, "dtmf"), ["2"]);
    mock.timers.tick(2_000);
    finalLine(auto, "That is not a valid entry.", "m-2");
    finalLine(auto, "To reach the front desk, press 2.", "m-3");
    assert.deepEqual(details(auto, "dtmf"), ["2"], "2 is not pressed again");
    assert.equal(asked(auto).length, 1, "the menu goes to the model");
    assert.match(asked(auto)[0], /The menu did not accept key 2\./);
  } finally {
    auto.session.stop("test");
    mock.timers.reset();
  }

  // Natural turns: the menu asking again in new words after a notice goes to the model at once.
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const worded = treeBox(CLAIMANT_GOAL, { naturalTurns: NATURAL, lead: { name: "GEICO claims", notes: null } });
  try {
    finalLine(worded, BUSINESS_MENU, "m-1");
    mock.timers.tick(1_200);
    reply(worded, "r-1", "Claimant.");
    done(worded, "r-1");
    mock.timers.tick(2_000);
    finalLine(worded, "I'm sorry, I didn't understand.", "m-2");
    finalLine(worded, "Which best describes your business? Say law firm, body shop, or a medical provider.", "m-3");
    assert.equal(asked(worded).length, 2);
    assert.match(asked(worded)[1], /The menu did not accept "Claimant"/);
  } finally {
    worded.session.stop("test");
    mock.timers.reset();
  }

  // Once a person is on the line, a key the menu turned down is pressed when asked for.
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const person = treeBox(CLAIMANT_GOAL, { lead: { name: "GEICO claims", notes: null } });
  try {
    const menu = "For law firms, press 1. For body shops, press 2. For medical providers, press 3.";
    finalLine(person, menu, "m-1");
    keyedReply(person, "r-1", "4");
    done(person, "r-1");
    mock.timers.tick(2_000);
    finalLine(person, "That is not a valid entry.", "m-2");
    finalLine(person, menu, "m-3");
    assert.deepEqual(details(person, "phone_tree_answer_rejected"), ["key=4"]);
    finalLine(person, "Thanks for calling GEICO, this is Pam, how can I help you?", "rep-1");
    assert.equal(person.events.some((event) => event.type === "person_reached"), true);
    keyedReply(person, "r-2", "4");
    assert.deepEqual(details(person, "dtmf"), ["4", "4"]);
    assert.deepEqual(details(person, "phone_tree_answer_blocked"), []);
  } finally {
    person.session.stop("test");
    mock.timers.reset();
  }
});

test("a person-mode call that went on as a phone tree keeps its own rules for reading numbers out", () => {
  const notes = "Member ID 123456789.";
  const said = "The member ID is 123456789.";
  const blocked = "Sorry, I can't read that number out.";
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const switched = treeBox(PRESS_ZERO_GOAL, {
    callId: "call-listen",
    phoneTree: false,
    mode: "listen",
    phoneTreeNotes: notes,
    guards: { blockCardNumbers: true },
    mailbox: {
      liveAgent: { ...testAgent(), disclosure: OPENING },
      voicemailAgent: { ...testAgent(), disclosure: VOICEMAIL_SCRIPT },
      phoneTree: { agent: { ...testAgent(), disclosure: OPENING, instructions: TREE_INSTRUCTIONS }, tools: personalToolDefinitions(false, "phone_tree") },
    },
  });
  try {
    for (const text of partials(VANESSA).slice(0, 3)) heard(switched, text);
    assert.deepEqual(details(switched, "dtmf"), ["0"]);
    finalLine(switched, "Thank you for holding, this is Mike in claims, how can I help you?", "rep-1");
    reply(switched, "r-1", said);
    assert.equal(forced(switched).includes(blocked), true);
  } finally {
    switched.session.stop("test");
    resetMailboxes();
    mock.timers.reset();
  }

  // A call placed as a phone tree reads out a number its notes list.
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const tree = treeBox(PRESS_ZERO_GOAL, { phoneTreeNotes: notes, guards: { blockCardNumbers: true } });
  try {
    for (const text of partials(VANESSA).slice(0, 3)) heard(tree, text);
    finalLine(tree, "Thank you for holding, this is Mike in claims, how can I help you?", "rep-1");
    reply(tree, "r-1", said);
    assert.equal(forced(tree).includes(blocked), false);
  } finally {
    tree.session.stop("test");
    mock.timers.reset();
  }
});

// Review follow-ups: none of this may act on an ordinary menu, or outlast the voicemail it was for.

const VANESSA_OFFER = "Hi, you've reached Vanessa in claims. I am out of the office. For immediate assistance, press 0.";

test("an ordinary menu's operator option waits for the rest of the menu, and never adds a key to one already answered", () => {
  const goal = "Talk to someone in claims about the owner's claim.";
  const parts = [
    "Thank you for calling Progressive. If you know your party's extension, you may dial it at any time, or press 0 for the operator.",
    "For claims, press 1.",
    "For billing, press 2.",
  ];
  for (const natural of [false, true]) {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const box = treeBox(goal, { lead: { name: "Progressive claims", notes: null }, ...(natural ? { naturalTurns: NATURAL } : {}) });
    try {
      let said = "";
      for (const part of parts) {
        said = said ? `${said} ${part}` : part;
        heard(box, said, "m-1");
        mock.timers.tick(1_000);
      }
      finalLine(box, said, "m-1");
      mock.timers.tick(3_000);
      assert.equal(details(box, "dtmf").includes("0"), false, `natural=${natural}`);
      assert.deepEqual(details(box, "live_person_key"), [], `natural=${natural}`);
    } finally {
      box.session.stop("test");
      mock.timers.reset();
    }
  }

  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const tail = treeBox("Speak to someone in claims about the payment.", { naturalTurns: NATURAL, lead: { name: "Progressive claims", notes: null } });
  try {
    finalLine(tail, "Thank you for calling Progressive. For claims, press 1.", "m-1");
    mock.timers.tick(1_000);
    heard(tail, "To speak with someone, press 0.", "m-2");
    mock.timers.tick(2_000);
    assert.deepEqual(details(tail, "dtmf"), ["1"]);
  } finally {
    tail.session.stop("test");
    mock.timers.reset();
  }
});

test("after a voicemail's key for a person the call keeps navigating: an IVR's question is a menu, and the greeting playing again is answered", () => {
  const goal = "Speak to a representative about the owner's claim status.";
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const question = treeBox(goal);
  try {
    heard(question, VANESSA_OFFER);
    assert.deepEqual(details(question, "dtmf"), ["0"]);
    mock.timers.tick(9_000);
    // Her greeting's own words, with nothing to press or say, are not put to the model.
    finalLine(question, "If you would like to leave a voicemail, please leave one message with your name, number, and claim number.", "vm-2");
    assert.equal(asked(question).length, 0);
    finalLine(question, "Before I connect you, are you calling about an existing claim? Please say yes or no.", "m-2");
    assert.equal(question.events.some((event) => event.type === "person_reached"), false);
    assert.equal(asked(question).length, 1, "the question goes to the model as a menu");
  } finally {
    question.session.stop("test");
    mock.timers.reset();
  }

  for (const natural of [false, true]) {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const replay = treeBox(goal, natural ? { naturalTurns: NATURAL } : {});
    try {
      heard(replay, VANESSA_OFFER, "vm-1");
      assert.deepEqual(details(replay, "dtmf"), ["0"]);
      mock.timers.tick(20_000);
      finalLine(replay, "We're sorry, no representatives are available right now.", "m-2");
      mock.timers.tick(10_000);
      const before = asked(replay).length;
      finalLine(replay, VANESSA_OFFER, "vm-2");
      mock.timers.tick(5_000);
      assert.ok(asked(replay).length > before, `natural=${natural}: the greeting playing again goes to the model`);
      assert.deepEqual(details(replay, "dtmf"), ["0"], `natural=${natural}: and 0 is not pressed again by itself`);
    } finally {
      replay.session.stop("test");
      mock.timers.reset();
    }
  }
});

test("waiting for the tone, one bare hello is a person, and a menu asking for keys after its tone is no record cue", () => {
  for (const goal of [PERSON_GOAL, MESSAGE_GOAL]) {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const box = treeBox(goal);
    try {
      heard(box, OWN_GREETING);
      inbound(box, speechSamples(600));
      finalLine(box, "Hello?", "p-1");
      inbound(box, new Int16Array(8 * 3_000));
      mock.timers.tick(3_000);
      assert.equal(box.events.some((event) => event.type === "person_reached"), true, goal);
      assert.deepEqual(box.hangups, [], goal);
      assert.deepEqual(forced(box), [], goal);
    } finally {
      box.session.stop("test");
      mock.timers.reset();
    }
  }

  for (const goal of [PLAIN_GOAL, PERSON_GOAL]) {
    for (const line of [
      "Thank you for calling Progressive. At the tone, please enter your 10 digit policy number.",
      "Thank you for calling Progressive. Please enter your PIN after the beep.",
      "Thank you for calling Smith and Associates. If you know your party's extension, you may dial it after the tone.",
      "Thank you for calling Progressive. After the tone, press 1 if you are calling about an existing claim.",
    ]) {
      mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
      const box = treeBox(goal, { lead: { name: "Progressive", notes: null } });
      try {
        mock.timers.tick(4_000);
        heard(box, line, "m-1");
        finalLine(box, line, "m-1");
        inbound(box, new Int16Array(8 * 3_000));
        mock.timers.tick(5_000);
        assert.deepEqual(box.hangups, [], `${goal} ${line}`);
      } finally {
        box.session.stop("test");
        mock.timers.reset();
      }
    }
  }
});

test("a voicemail the call has navigated past as a menu waits for no beep, and a voicemail reached after a key for a person is listened to again", () => {
  const closedLine = "Thank you for calling Smith Insurance. Our office is closed and we are unavailable to take your call. For claims, press 1. For billing, press 2.";
  for (const natural of [false, true]) {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const closed = treeBox("Ask about the status of the owner's claim.", { lead: { name: "Smith Insurance", notes: null }, ...(natural ? { naturalTurns: NATURAL } : {}) });
    try {
      finalLine(closed, closedLine, "m-1");
      mock.timers.tick(2_000);
      // With natural turns the session presses 1 for claims itself. Without, the model does.
      if (details(closed, "dtmf").length === 0) {
        keyedReply(closed, "r-1", "1");
        done(closed, "r-1");
      }
      assert.deepEqual(details(closed, "dtmf"), ["1"], `natural=${natural}`);
      mock.timers.tick(3_000);
      // The IVR's "got it" chime, then a pause while it looks something up.
      tones(closed, [new Int16Array(8 * 300), toneSamples(800, 300), new Int16Array(8 * 1_200)]);
      assert.deepEqual(closed.hangups, [], `natural=${natural}`);
      finalLine(closed, "We have your new mailing address. To save it, press 1. To change it, press 2.", "m-2");
      assert.deepEqual(closed.hangups, [], `natural=${natural}: its menu is not a voicemail's menu after recording`);
    } finally {
      closed.session.stop("test");
      mock.timers.reset();
    }
  }

  // A key while the same transcript is still growing: its voicemail words do not start the wait again.
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const growing = treeBox("Ask about the status of the owner's claim.", { lead: { name: "Smith Insurance", notes: null } });
  try {
    heard(growing, closedLine, "m-1");
    keyedReply(growing, "r-1", "1");
    done(growing, "r-1");
    heard(growing, `${closedLine} For anything else, press 3.`, "m-1");
    mock.timers.tick(3_000);
    tones(growing, [new Int16Array(8 * 300), toneSamples(800, 300), new Int16Array(8 * 1_200)]);
    assert.deepEqual(growing.hangups, []);
  } finally {
    growing.session.stop("test");
    mock.timers.reset();
  }

  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const goal = "Reach a live person in Progressive claims about the owner's claim. If you get voicemail instead, leave a message asking them to call the owner back.";
  const transferred = treeBox(goal);
  try {
    heard(transferred, VANESSA_OFFER, "vm-1");
    assert.deepEqual(details(transferred, "dtmf"), ["0"]);
    mock.timers.tick(3_000);
    finalLine(transferred, "Please hold while I transfer your call.", "h-1");
    mock.timers.tick(20_000);
    const mike = "Hi, you've reached Mike's voicemail. Leave your name and number and I'll call you back.";
    heard(transferred, mike, "vm-2");
    finalLine(transferred, mike, "vm-2");
    tones(transferred, [speechSamples(1_000), new Int16Array(8 * 300), toneSamples(1000, 500), new Int16Array(8 * 4_000)]);
    assert.deepEqual(forced(transferred), [OPENING]);
  } finally {
    transferred.session.stop("test");
    mock.timers.reset();
  }
});

test("a turned-down key stays with its menu, an option worded like a notice is an option, and a bare re-ask turns down an answer the menu never offered", () => {
  // A key the main menu turned down does not follow the call through hold to the claims menu.
  for (const natural of [false, true]) {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const box = treeBox("Ask Progressive about the status of the owner's existing claim.", { lead: { name: "Progressive", notes: null }, ...(natural ? { naturalTurns: NATURAL } : {}) });
    try {
      finalLine(box, "For claims, press 1. For billing, press 2.", "m-1");
      mock.timers.tick(1_500);
      if (details(box, "dtmf").length === 0) {
        keyedReply(box, "r-1", "1");
        done(box, "r-1");
      }
      mock.timers.tick(2_000);
      finalLine(box, "I'm sorry, that is not a valid entry.", "m-2");
      finalLine(box, "Please hold while we transfer your call.", "h-1");
      mock.timers.tick(20_000);
      const prompts = asked(box).length;
      finalLine(box, "Welcome to the claims department. If you are calling about an existing claim, press 1. To report a new claim, press 2.", "m-3");
      mock.timers.tick(5_000);
      assert.equal(/did not accept key 1/.test(asked(box).slice(prompts).join(" ")), false, `natural=${natural}`);
      if (details(box, "dtmf").length < 2) {
        keyedReply(box, "r-2", "1");
        done(box, "r-2");
      }
      assert.equal(details(box, "dtmf").length, 2, `natural=${natural}: 1 goes out on the claims menu`);
    } finally {
      box.session.stop("test");
      mock.timers.reset();
    }
  }

  // Long after a notice, with no hold between, another menu is not told about it.
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const later = treeBox("Ask Progressive about the status of the owner's existing claim.", { lead: { name: "Progressive", notes: null }, naturalTurns: NATURAL });
  try {
    finalLine(later, "For claims, press 1. For billing, press 2.", "m-1");
    mock.timers.tick(2_000);
    finalLine(later, "I'm sorry, that is not a valid entry.", "m-2");
    mock.timers.tick(40_000);
    finalLine(later, "If you are calling about an existing claim, press 1. To report a new claim, press 2.", "m-3");
    mock.timers.tick(5_000);
    assert.deepEqual(details(later, "dtmf"), ["1", "1"]);
  } finally {
    later.session.stop("test");
    mock.timers.reset();
  }

  // "If you did not receive your new card, press 2" is an option, not "I didn't understand", and so is
  // "If we did not receive your payment, press 3". Nor is a line that only mentions not receiving something.
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const card = treeBox("Ask the bank why the owner never got his new debit card.", { lead: { name: "Chase", notes: null } });
  try {
    finalLine(card, "Please say checking, savings, or credit card.", "m-1");
    reply(card, "r-1", "Checking.");
    done(card, "r-1");
    mock.timers.tick(9_000);
    finalLine(card, "If you did not get a text message from us, we can send you one now.", "m-2");
    assert.deepEqual(details(card, "phone_tree_answer_rejected"), []);
    mock.timers.tick(9_000);
    finalLine(card, "For a lost or stolen card, press 1. If you did not receive your new card, press 2. If we did not receive your payment, press 3.", "m-3");
    assert.match(asked(card).at(-1) ?? "", /did not receive your new card, press 2\. If we did not receive your payment, press 3/);
    assert.deepEqual(details(card, "phone_tree_answer_rejected"), []);
  } finally {
    card.session.stop("test");
    mock.timers.reset();
  }

  // The menu asks again with no notice after "Claimant.", which it never offered.
  for (const natural of [false, true]) {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const box = treeBox(CLAIMANT_GOAL, { lead: { name: "GEICO claims", notes: null }, ...(natural ? { naturalTurns: NATURAL } : {}) });
    try {
      finalLine(box, BUSINESS_MENU, "m-1");
      mock.timers.tick(1_500);
      reply(box, "r-1", "Claimant.");
      done(box, "r-1");
      mock.timers.tick(4_000);
      const before = asked(box).length;
      finalLine(box, BUSINESS_MENU, "m-2");
      mock.timers.tick(3_000);
      assert.match(asked(box).slice(before).join(" "), /The menu did not accept "Claimant"/, `natural=${natural}`);
      reply(box, "r-2", "Claimant.");
      assert.deepEqual(details(box, "phone_tree_answer_blocked"), ["speech=Claimant"], `natural=${natural}`);
    } finally {
      box.session.stop("test");
      mock.timers.reset();
    }
  }

  // A menu asking for a date gets the same answer again: it offers nothing to turn down.
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const date = treeBox("Ask about the owner's policy. His date of birth is January 5, 1980.", { lead: { name: "GEICO", notes: null } });
  try {
    finalLine(date, "Please say your date of birth.", "m-1");
    reply(date, "r-1", "January 5, 1980.");
    done(date, "r-1");
    mock.timers.tick(4_000);
    finalLine(date, "Please say your date of birth.", "m-2");
    assert.deepEqual(details(date, "phone_tree_answer_rejected"), []);
  } finally {
    date.session.stop("test");
    mock.timers.reset();
  }
});

// PERSONAL_CASUAL_ENABLED on a person-mode call: no scripted opening, and with no voicemail_message Bob leaves his own.
// A mailbox greeting is still never a person, even one that says hey by name, and Bob takes no first turn into it.
const CASUAL: CasualCall = {
  onBehalfOf: "The owner",
  persona: "Bob",
  opener: "Hey, what's up!",
  selfId: false,
  greeting: false,
  screenerLine: null,
  voicemailScript: false,
};

function casualListenBox(goal: string, casual: CasualCall = CASUAL) {
  return treeBox(goal, {
    callId: "call-listen",
    phoneTree: false,
    mode: "listen",
    mailbox: {
      liveAgent: { ...testAgent(), disclosure: "Hey, what's up!" },
      voicemailAgent: { ...testAgent(), disclosure: casual.voicemailScript ? VOICEMAIL_SCRIPT : "" },
      phoneTree: { agent: { ...testAgent(), disclosure: OPENING, instructions: TREE_INSTRUCTIONS }, tools: personalToolDefinitions(false, "phone_tree") },
    },
    casual,
  });
}

function instructionsOf(event: Record<string, unknown>): string {
  return (event.response as { instructions?: string } | undefined)?.instructions ?? "";
}

test("casual: a mailbox greeting is never a person, even one that says hey by name, and its tone gets Bob's own voicemail", () => {
  for (const greeting of ["Hey Bob, it's Vanessa, leave me a message after the beep.", "Hey Dan! You've reached Vanessa. Leave a message."]) {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const box = casualListenBox(PLAIN_GOAL);
    try {
      heard(box, greeting);
      signalMailbox("call-listen", "voicemail");
      toneAndQuiet(box);
      box.xai.emit("message", JSON.stringify({ type: "session.updated" }));
      assert.deepEqual(forced(box), [], greeting);
      assert.deepEqual(asked(box), [instructionsOf(casualVoicemailTurn(CASUAL))], greeting);
      assert.deepEqual(details(box, "casual_first_turn"), [], greeting);
      assert.equal(box.events.some((event) => event.type === "person_reached"), false, greeting);
    } finally {
      box.session.stop("test");
      resetMailboxes();
      mock.timers.reset();
    }
  }
});

test("casual: with a voicemail_message the tone still gets that script, word for word", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = casualListenBox(PLAIN_GOAL, { ...CASUAL, voicemailScript: true });
  try {
    for (const text of partials(VANESSA)) heard(box, text);
    signalMailbox("call-listen", "voicemail");
    toneAndQuiet(box);
    box.xai.emit("message", JSON.stringify({ type: "session.updated" }));
    assert.deepEqual(forced(box), [VOICEMAIL_SCRIPT]);
    assert.deepEqual(asked(box), []);
  } finally {
    box.session.stop("test");
    resetMailboxes();
    mock.timers.reset();
  }
});

test("casual: a person who says hello on the mailbox gets Bob's own first turn, answering it, not the opener", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = casualListenBox(PLAIN_GOAL);
  try {
    finalLine(box, "Hello, this is Vanessa?", "hello-1");
    signalMailbox("call-listen", "human");
    box.xai.emit("message", JSON.stringify({ type: "session.updated" }));
    assert.deepEqual(forced(box), []);
    assert.deepEqual(asked(box), [instructionsOf(casualFirstTurn("Hello, this is Vanessa?", CASUAL))]);
  } finally {
    box.session.stop("test");
    resetMailboxes();
    mock.timers.reset();
  }
});

test("casual: a person-mode call whose 0 did not take leaves Bob's own voicemail at the tone when it has no script", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = casualListenBox(PRESS_ZERO_GOAL);
  try {
    for (const text of partials(VANESSA)) {
      heard(box, text);
      mock.timers.tick(3_000);
    }
    assert.deepEqual(details(box, "dtmf"), ["0"]);
    signalMailbox("call-listen", "voicemail");
    toneAndQuiet(box);
    assert.deepEqual(forced(box), []);
    assert.deepEqual(asked(box), [instructionsOf(casualVoicemailTurn(CASUAL))]);
    assert.deepEqual(box.hangups, []);
  } finally {
    box.session.stop("test");
    resetMailboxes();
    mock.timers.reset();
  }
});
