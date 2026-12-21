import assert from "node:assert/strict";
import test from "node:test";
import { classifyPhoneTreeLine, isMailboxGreeting, shortHoldCue, shouldLeaveHold } from "../src/voice/phone-tree.js";
import { CallSim, VOICE } from "./call-sim.js";

// BOB_SMOOTH_ENABLED on a phone tree: two lines the classifier misread (a review of this branch). "This is an automated
// message" named a person, since the word after "this is" only had to miss a 16-word list, so a recording ended the hold
// and Bob talked to it. And a mailbox greeting that says "leave us a message" or "leave your name and number" was not a
// mailbox greeting, since only "leave (me) a message" and "after the tone" counted, so it was put to the model as a menu.

const RECORDED = [
  "This is an automated message. Please hold.",
  "This is not a valid entry. Please press 1.",
  "This is to inform you that your call is being recorded.",
  "This is an important message regarding your account.",
];
const PEOPLE = [
  "Hi, this is Kendall at the front desk.",
  "Hello, this is Jordan.",
  "This is Sarah speaking.",
  "Thank you for holding, this is Mike, how can I help you?",
  "Thanks for your patience, my name is Dana.",
];

test("today, 'This is an automated message' names a person; on, the word after 'this is' has to be a name", () => {
  for (const line of RECORDED) {
    assert.equal(shouldLeaveHold(line), true, `today: ${line}`);
    assert.equal(shouldLeaveHold(line, false, true), false, `on: ${line}`);
    assert.notEqual(classifyPhoneTreeLine(line, true), "person", `on: ${line}`);
    assert.notEqual(shortHoldCue(line, true), "name", `on: ${line}`);
  }
  for (const line of PEOPLE) {
    assert.equal(shouldLeaveHold(line, false, true), true, line);
    assert.equal(classifyPhoneTreeLine(line, true), "person", line);
  }
  // Everything else reads as today.
  for (const line of ["Please continue to hold.", "Press 1 for claims.", "How can I help you?", "Did you know you can report a claim in the GEICO app?"]) {
    assert.equal(shouldLeaveHold(line, false, true), shouldLeaveHold(line), line);
    assert.equal(classifyPhoneTreeLine(line, true), classifyPhoneTreeLine(line), line);
  }
});

const GREETINGS = [
  "Hi, you've reached Dr. Smith's office. We're unable to take your call. Please leave us a message and we'll get back to you.",
  "Leave your name and number and we'll call you back.",
  "You've reached Jordan. I can't take your call right now, so leave your name and number.",
  "Thanks for calling ABC Plumbing, we're not available right now, leave your name and number.",
];

test("today, a greeting that says 'leave us a message' or 'leave your name and number' is a menu; on, it is a voicemail", () => {
  for (const line of GREETINGS) {
    assert.equal(classifyPhoneTreeLine(line), "menu", `today: ${line}`);
    assert.equal(isMailboxGreeting(line, true), true, `on: ${line}`);
    assert.equal(classifyPhoneTreeLine(line, true), "voicemail", `on: ${line}`);
  }
  // A menu that offers a message by key, queue copy, and "or leave a message" are not a mailbox, as today.
  for (const line of [
    "To leave a voicemail for your agent, press 3.",
    "Or leave a message and we'll call you back.",
    "All of our agents are busy. You may leave us a message, or stay on the line.",
    "Press 3 to leave a voicemail",
    "You've reached the front desk, this is Kendall, how can I help you?",
  ]) {
    assert.equal(isMailboxGreeting(line, true), false, line);
    assert.equal(classifyPhoneTreeLine(line, true), classifyPhoneTreeLine(line), line);
  }
  // What was a mailbox greeting still is.
  for (const line of ["Hi, this is John, leave a message after the beep.", "Please leave a message after the tone."]) {
    assert.equal(classifyPhoneTreeLine(line, true), "voicemail", line);
  }
});

/** A phone tree whose hold music latched (12 s of unbroken audio), then a line on the hold. */
function onHold(smooth: boolean | undefined, line: string) {
  const sim = new CallSim({ session: smooth === undefined ? {} : { smooth }, replies: [{ text: "Hi, I'm calling about a table for two.", audioMs: 2_000 }] });
  sim.frames(0, 12_000, VOICE);
  sim.hear(13_000, line, "rec");
  sim.until(16_000);
  return sim;
}

test("on the call: a recorded 'This is an automated message' ends the hold today, and keeps it with the switch on", () => {
  const off = onHold(undefined, "This is an automated message. Please hold.");
  try {
    assert.equal(off.of("person_reached").length, 1, JSON.stringify(off.of("person_reached")));
  } finally {
    off.stop();
  }
  const on = onHold(true, "This is an automated message. Please hold.");
  try {
    assert.deepEqual(on.of("person_reached"), []);
    assert.ok(on.of("hold").length >= 1);
  } finally {
    on.stop();
  }
  // A person still ends it.
  const person = onHold(true, "Thank you for holding, this is Mike, how can I help you?");
  try {
    assert.equal(person.of("person_reached").length, 1);
  } finally {
    person.stop();
  }
});

test("on the call: a mailbox greeting in the first 30 s is answered as a menu today, and hangs up as a mailbox with the switch on", () => {
  const line = "Hi, you've reached Dr. Smith's office. We're unable to take your call. Please leave us a message and we'll get back to you.";
  const off = new CallSim({ replies: [] });
  try {
    off.frames(0, 3_000, VOICE);
    off.hear(3_500, line, "vm");
    off.until(8_000);
    assert.equal(off.of("phone_tree_menu").length, 1, JSON.stringify(off.of("phone_tree_menu")));
    assert.deepEqual(off.hangups, []);
  } finally {
    off.stop();
  }
  const on = new CallSim({ session: { smooth: true }, replies: [] });
  try {
    on.frames(0, 3_000, VOICE);
    on.hear(3_500, line, "vm");
    on.until(8_000);
    assert.deepEqual(on.of("phone_tree_menu"), []);
    assert.deepEqual(on.hangups.map((hangup) => hangup.reason), ["voicemail"]);
  } finally {
    on.stop();
  }
});
