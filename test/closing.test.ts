import assert from "node:assert/strict";
import test from "node:test";
import { CLOSING_EXCHANGES_MAX, ClosingWatch, closingNote, realAsk } from "../src/voice/closing.js";

// Bob fixes, part 3, bug 2 (call 3d9c5c59, ATTITUDE_JOKE_PIVOT_ENABLED on): Bob finished the goal ("Weekdays 9 to 5
// Central works. Thanks so much, have a great afternoon!"), never called end_call, and traded "Bye now" / "Same to you"
// / "Done" with the LQ for 334 s. The closing watch decides, from the lines alone, when a call is closing: Bob said bye
// with the goal done, or both said bye. From then on, a goodbye or a joke never reopens it; only a real new ask may,
// once; and past two goodbye exchanges the next line ends it.

const GOAL = "Find out what the lead line needs from Alex, and a good time for Alex to call them back.";
const watch = () => new ClosingWatch({ principal: "Alex", goal: GOAL, names: ["Bob", "Dana"] });
/** A watch after the call's opening: they have said two lines, as on any call that gets to its goodbye. */
const opened = () => {
  const w = watch();
  w.calleeLine("Hi, this is Dana with the lead line.");
  w.calleeLine("We just need a good time for the callback.");
  return w;
};

test("realAsk: a real new question or request, not a goodbye, a joke, or banter", () => {
  for (const line of [
    "Wait, one more thing, what's Alex's email?",
    "Actually, can you have Alex call before noon?",
    "Hold on, what's the best number for the callback?",
    "Before you go, is the callback this week?",
    "Can you tell him to bring the forms?",
  ]) {
    assert.equal(realAsk(line, { principal: "Alex", goal: GOAL }), true, line);
  }
  for (const line of ["Bye now.", "Same to you.", "Done.", "You too!", "Okay, thanks, bye!", "Ha!", "How about these nuts?", "Thanks so much.", "Mm-hm.", ""]) {
    assert.equal(realAsk(line, { principal: "Alex", goal: GOAL }), false, line);
  }
});

test("closing starts on a mutual goodbye, in either order, and on Bob's bye once the goal is done", () => {
  // 3d9c5c59: Bob's bye, then theirs.
  const a = opened();
  assert.equal(a.bobLine("Weekdays 9 to 5 Central works. Thanks so much, have a great afternoon!"), null);
  assert.equal(a.calleeLine("Bye now."), "start");
  assert.equal(a.closing, true);
  assert.equal(a.reason, "mutual_bye");
  // Theirs first, then Bob's.
  const b = opened();
  assert.equal(b.calleeLine("Okay, I gotta run. Bye!"), null);
  assert.equal(b.bobLine("Bye, take care!"), "start");
  // The goal done (record_personal_result), with Bob's bye: before or after it.
  const c = watch();
  assert.equal(c.bobLine("Got it. Thanks, have a good one!"), null);
  assert.equal(c.goalDone(), "start");
  assert.equal(c.reason, "goal_done_bye");
  const d = watch();
  assert.equal(d.goalDone(), null);
  assert.equal(d.bobLine("Perfect, thanks so much. Bye!"), "start");
});

test("no closing mid-goal: a bye of theirs that Bob answers with the goal, a thank-you, or Bob's question", () => {
  const w = watch();
  assert.equal(w.calleeLine("Bye!"), null);
  assert.equal(w.bobLine("Wait, before you go, when's a good time for Alex to call you back?"), null);
  assert.equal(w.calleeLine("Weekdays 9 to 5."), null);
  assert.equal(w.bobLine("Got it."), null);
  assert.equal(w.calleeLine("Thanks so much."), null, "a bare thank-you is no goodbye");
  assert.equal(w.closing, false);
});

test(`after closing starts, banter and jokes never reopen it, and the line past ${CLOSING_EXCHANGES_MAX} goodbye exchanges is the cap`, () => {
  const w = opened();
  w.bobLine("Thanks so much, have a great afternoon!");
  assert.equal(w.calleeLine("Bye now."), "start");
  // 3d9c5c59's loop: each line is a goodbye or banter.
  assert.equal(w.bobLine("Same to you!"), null);
  assert.equal(w.calleeLine("Done."), null);
  assert.equal(w.bobLine("Bye now!"), null);
  assert.equal(w.calleeLine("How about these nuts?"), null, "a joke in closing reopens nothing");
  assert.equal(w.exchanges, 2);
  assert.equal(w.bobStarts(), "cap", "any further turn of Bob's");
  const x = opened();
  x.bobLine("Thanks so much, have a great afternoon!");
  x.calleeLine("Bye now.");
  x.bobLine("Same to you!");
  x.calleeLine("Done.");
  x.bobLine("Bye now!");
  x.calleeLine("Same to you.");
  assert.equal(x.calleeLine("Bye bye."), "cap", "the next goodbye of theirs");
  assert.equal(x.closing, true);
});

test("a real new ask reopens a closing call once; the next closing holds", () => {
  const w = opened();
  w.bobLine("Thanks, have a good one!");
  w.calleeLine("You too, bye!");
  assert.equal(w.closing, true);
  assert.equal(w.calleeLine("Wait, one more thing, what's Alex's email?"), "reopen");
  assert.equal(w.closing, false);
  assert.equal(w.bobLine("I don't have that on me. Alex can follow up with you."), null);
  assert.equal(w.calleeLine("Okay, bye!"), null, "Bob's last line was no bye");
  assert.equal(w.bobLine("Bye!"), "start");
  assert.equal(w.calleeLine("Actually, can you have Alex call before noon?"), null, "the one reopen is used");
  assert.equal(w.closing, true);
});

test("Bob starting a reply before the cap is fine; a reset forgets the call's closing", () => {
  const w = opened();
  w.bobLine("Thanks, bye!");
  w.calleeLine("Bye now.");
  assert.equal(w.bobStarts(), null);
  w.reset();
  assert.equal(w.closing, false);
  assert.equal(w.calleeLine("Bye now."), null);
});

test("closingNote: a system note, not a reply: the call is over, one short bye at most, then end_call", () => {
  const note = closingNote() as { type: string; item: { role: string; content: { text: string }[] } };
  assert.equal(note.type, "conversation.item.create");
  assert.equal(note.item.role, "system");
  const text = note.item.content[0].text;
  assert.ok(text.startsWith("The call is over"), text);
  assert.ok(text.includes("one short bye"), text);
  assert.ok(text.includes("end_call"), text);
  assert.ok(text.includes("does not reopen"), text);
});

// Review of this branch (before it was opened): ordinary lines must not start closing, a sincere "are you a bot?" always
// reopens the call, and banter that sounds like a request does not.

test("review: a farewell word inside an ordinary line never starts closing", () => {
  // "and you?" and "Friday night" (call shape from the review), and a front desk's "Thank you for calling ...?".
  const a = watch();
  a.calleeLine("Hello?");
  assert.equal(a.calleeLine("Hi Bob! I'm good, and you?"), null);
  assert.equal(a.bobLine("Doing great! Alex wanted to know if he can come over Friday night."), null);
  assert.equal(a.closing, false);
  const b = watch();
  b.calleeLine("Hello?");
  assert.equal(b.calleeLine("Thank you for calling Doctor Smith's office, how can I help you?"), null);
  assert.equal(b.bobLine("Alex needs to move his cleaning to later this week."), null);
  assert.equal(b.closing, false);
  // A bye at the very start of a call, before they have said two lines, is not the call closing either.
  const c = watch();
  assert.equal(c.calleeLine("Good night!"), null);
  assert.equal(c.bobLine("Night!"), null);
  assert.equal(c.closing, false);
});

test("review: a line's last sentence is what says bye", () => {
  const w = watch();
  w.calleeLine("Hi, this is Dana.");
  w.calleeLine("We just need a good time.");
  assert.equal(w.calleeLine("Okay, I gotta run. Bye!"), null);
  assert.equal(w.bobLine("Weekdays 9 to 5 works. Bye, Dana!"), "start", "Bob's bye that names them");
});

test("review: a sincere identity ask always reopens a closing call, even once the one reopen is used", () => {
  const w = watch();
  w.calleeLine("Hi, this is Dana.");
  w.calleeLine("We just need a good time.");
  w.bobLine("Thanks, have a good one!");
  assert.equal(w.calleeLine("You too, bye!"), "start");
  assert.equal(w.calleeLine("Wait, one more thing, what's Alex's email?"), "reopen");
  w.bobLine("I don't have that on me. Bye!");
  assert.equal(w.calleeLine("Bye now."), "start");
  assert.equal(w.calleeLine("Hold on, are you a real person?"), "reopen", "the identity rules answer it");
  w.bobLine("No, I'm an AI assistant calling for Alex. Take care, bye!");
  assert.equal(w.calleeLine("Bye."), "start");
  assert.equal(w.calleeLine("You're not a real person, are you?"), "reopen");
});

test("review: banter that sounds like a request does not reopen; a real request, and a principal of two words, do", () => {
  const context = { principal: "Alex", goal: GOAL };
  for (const line of ["Can you believe this weather?", "Actually, you too!", "Please, you too.", "Wait till you hear this one."]) {
    assert.equal(realAsk(line, context), false, line);
  }
  for (const line of ["One more thing: tell Alex the party moved to Sunday.", "Could you have Alex text me?", "You're not a real person, are you?"]) {
    assert.equal(realAsk(line, context), true, line);
  }
  assert.equal(realAsk("What's Alex's email?", { principal: "Alex", goal: "Ask about the lease." }), true);
});
