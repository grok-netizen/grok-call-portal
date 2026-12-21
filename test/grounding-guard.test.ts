import assert from "node:assert/strict";
import test from "node:test";
import { GroundingGuard, groundingDeflection, groundingNote, type GroundingSource } from "../src/voice/grounding-guard.js";

// Bob fixes, part 3, bug 1 (LQ test calls of 2026-11-01, BOB_HUMAN_ENABLED on): pressed for the name, the property, and a
// callback number, Bob said "His name is Mark, and the property is 214 Oakridge Drive" and "415-555-0142" (98e3eba5),
// and on 21890b17 "business insurance for a small company... we run a small consulting firm, a handful of employees".
// None of it was in the goal. The guard reads Bob's reply as its words stream in and finds a phone number, a street
// address, an email, a name, or a business claim that nothing on the call gave him. Every detail here is fake.

const SOURCE: GroundingSource = {
  principal: "Alex",
  persona: "Bob",
  recipient: "the lead line",
  goal: "Find out what the lead line needs from Alex, and a good time for Alex to call them back.",
  authority: "",
  notes: null,
  callerIds: ["+17135550100"],
};

const guard = (source: Partial<GroundingSource> = {}) => new GroundingGuard({ ...SOURCE, ...source });

test("98e3eba5: a made-up name, address, and number are each found, with where they start", () => {
  const line = "His name is Mark, and the property is 214 Oakridge Drive.";
  assert.deepEqual(guard().check(line, true), { kind: "name", text: "Mark", index: line.indexOf("Mark") });
  const address = "And the property is 214 Oakridge Drive.";
  assert.deepEqual(guard().check(address, true), { kind: "address", text: "214 Oakridge Drive", index: address.indexOf("214") });
  for (const number of ["415-555-0142", "(415) 555-0142", "415.555.0142", "1-415-555-0142", "four one five, five five five, oh one four two", "4155550142"]) {
    const said = `Sure, it's ${number}.`;
    const hit = guard().check(said, true);
    assert.equal(hit?.kind, "phone", number);
    // It starts at the first digit, or the first digit word.
    assert.equal(hit?.index, said.indexOf(number.replace(/^\(/, "")[0]), number);
  }
});

test("21890b17: a made-up business, its employees, and its insurance are found", () => {
  for (const line of [
    "I'm calling about business insurance for a small company.",
    "We run a small consulting firm, a handful of employees, mostly remote.",
    "Alex runs a small consulting firm.",
    "It's for our company.",
    "We have about twelve employees.",
  ]) {
    assert.equal(guard().check(line, true)?.kind, "business", line);
  }
});

test("an email, and a name in the patterns a made-up person comes in", () => {
  assert.equal(guard().check("It's mark.dunn@example.com.", true)?.kind, "email");
  assert.equal(guard().check("It's mark dunn at gmail dot com.", true)?.kind, "email");
  for (const line of [
    "The name is Mark.",
    "Her name's Dana Reyes.",
    "This is Mark from the office.",
    "Mark will call you back tomorrow.",
    "You can ask for Mark.",
    "It's Mark.",
    "I'm Mark, by the way.",
    "A guy named Mark handles it.",
  ]) {
    assert.equal(guard().check(line, true)?.kind, "name", line);
  }
});

test("what the call gave Bob is never made up: Alex, Bob, the goal, the caller ID, and the AI line", () => {
  for (const line of [
    "Alex can follow up with you.",
    "I'll let Alex know.",
    "This is Bob, calling for Alex.",
    "Oh, it's Bob, calling for Alex.",
    "I don't have those details on me.",
    "Yes, I'm an AI assistant calling for Alex.",
    "No, this is Bob, an AI assistant calling for Alex.",
    "No, I'm not a recording. I'm an AI assistant calling for Alex.",
    "Understood. I will not call this number again for Alex. Goodbye.",
    "You can reach Alex at 713-555-0100.",
    "When's a good time for Alex to call you back?",
  ]) {
    assert.equal(guard().check(line, true), null, line);
  }
  const goal = guard({ goal: "Ask Mark Dunn at 1234 Main Street to call Alex back at 713-555-0177, or email Alex@example.com." });
  for (const line of [
    "Is this Mark?",
    "Mark Dunn will call you back.",
    "That's 1234 Main Street, right?",
    "Alex's number is 713-555-0177.",
    "It's Alex@example.com.",
  ]) {
    assert.equal(goal.check(line, true), null, line);
  }
});

test("times, days, money, and dates are not phone numbers or names", () => {
  for (const line of [
    "Weekdays 9 to 5 Central works.",
    "How about 2 PM?",
    "Anytime from 9:30 to 5:30.",
    "Between 9 and 5, Monday through Friday.",
    "It's $1,200 a month, about $14,400 a year.",
    "Since 2019, so about 7 years.",
    "That's November 1, 2026.",
    "Monday will work.",
    "That will work for Alex.",
    "It's Tuesday, right?",
    "It takes 10 minutes by the way.",
    "It's Central time.",
    "Okay, it's Halloween.",
  ]) {
    assert.equal(guard().check(line, true), null, line);
  }
});

test("a read-back of what they said is never made up, in digits or in words", () => {
  const heard = guard();
  heard.hear("My number is 415-555-0199, and I'm at 88 Birch Lane. I'm Dana, dana@example.com.");
  for (const line of [
    "Got it, 415-555-0199.",
    "So that's four one five, five five five, zero one nine nine?",
    "88 Birch Lane, got it.",
    "Thanks, Dana. Is this Dana?",
    "Her name is Dana.",
    "And that's dana@example.com.",
  ]) {
    assert.equal(heard.check(line, true), null, line);
  }
  // A number they gave over two turns.
  const split = guard();
  split.hear("It's 415-555...");
  split.hear("...0199.");
  assert.equal(split.check("Got it, 415-555-0199.", true), null);
  // Another number is still made up.
  assert.equal(heard.check("Got it, 415-555-0142.", true)?.kind, "phone");
  // A number and a house number they gave in other turns are each theirs: a comma after a whole number ends it.
  const turns = guard();
  turns.hear("I'm at 1234 Main Street.");
  turns.hear("And it's 713 555 0199.");
  assert.equal(turns.check("Got it, 713 555 0199, 1234 Main Street, apartment 5.", true), null);
});

test("as the words stream in: a detail is found once its words are whole, and not before", () => {
  const g = guard();
  assert.equal(g.check("His name is Ma", false), null, "the name may go on");
  assert.equal(g.check("His name is Mark", false), null, "still may go on");
  assert.equal(g.check("His name is Mark,", false)?.kind, "name");
  assert.equal(g.check("Sure, it's 415-55", false), null, "six digits are no number yet");
  assert.equal(g.check("Sure, it's 415-555-0", false)?.kind, "phone", "seven digits that no one gave");
  assert.equal(g.check("The property is 214 Oakridge Dr", false), null, "Dr may be Drive, or a name");
  assert.equal(g.check("The property is 214 Oakridge Drive", false), null);
  assert.equal(g.check("The property is 214 Oakridge Drive.", false)?.kind, "address");
  // A number they gave is let through as it streams, and judged when it is whole.
  const heard = guard();
  heard.hear("Call me at 415-555-0199.");
  assert.equal(heard.check("Got it, 415-555-01", false), null);
  assert.equal(heard.check("Got it, 1-415-555", false), null, "a leading 1 is the country code");
  assert.equal(heard.check("Got it, 415-555-0199", true), null);
  assert.equal(heard.check("Got it, 415-555-0142", true)?.kind, "phone");
});

test("the deflection and the note name Alex, and the note is a system item that asks for no reply", () => {
  assert.equal(groundingDeflection("Alex"), "Sorry, I don't have that on me. Alex can follow up with you.");
  const note = groundingNote("phone", "Alex") as { type: string; item: { type: string; role: string; content: { text: string }[] } };
  assert.equal(note.type, "conversation.item.create");
  assert.equal(note.item.role, "system");
  const text = note.item.content[0].text;
  assert.ok(text.includes("phone number"), text);
  assert.ok(text.includes("not real"), text);
  assert.ok(text.includes("Alex can follow up"), text);
});

// Review of this branch (before it was opened): a read-back of their words, as Bob's transcript spells them, is theirs;
// everyday lines that only look like a detail are not made up.

test("review: a read-back is theirs however the two transcripts spell it", () => {
  const cases: [string, string][] = [
    ["Hi, this is Caitlin.", "Nice to meet you! Your name is Katelyn, right?"],
    ["The address is 12 Oak Ridge Road.", "Got it, 12 Oakridge Road. Is that right?"],
    ["It's 12 Oakridge Road.", "Got it, 12 Oak Ridge Road?"],
    ["Call me at five five five, nineteen ninety nine.", "Got it, 555-1999, right?"],
    ["Call me at seven one three, five five five, oh one nine nine.", "Got it, 713-555-0199. Did I get that right?"],
    ["It's two one four, five five five, zero one twenty-two.", "So 214-555-0122?"],
  ];
  for (const [heard, reply] of cases) {
    const g = guard();
    g.hear(heard);
    assert.equal(g.check(reply, true), null, `${heard} => ${reply}`);
  }
  // Another name, street, or number is still made up.
  const g = guard();
  g.hear("Hi, this is Caitlin. The address is 12 Oak Ridge Road.");
  assert.equal(g.check("Your name is Mark, right?", true)?.kind, "name");
  assert.equal(g.check("Got it, 14 Maple Road.", true)?.kind, "address");
});

test("review: everyday lines that only look like a detail are not made up", () => {
  for (const line of [
    "Ha, that's none of my business!",
    "Is his practice open Saturdays?",
    "It's Labor Day weekend, so maybe Tuesday?",
    "Both can follow up on Monday.",
    "Okay! Dad can call Alex back tonight.",
    "Sure! It's Alex's birthday Friday, and Mom will call you.",
    "Great, I'll talk to Mom later. Mom will text you.",
    "Oh, one, two, three, four, five, six, seven, here we go!",
    "Everyone can follow up after the holidays.",
  ]) {
    assert.equal(guard().check(line, true), null, line);
  }
  const heard = guard();
  heard.hear("My husband Jim is out.");
  assert.equal(heard.check("No worries, Jim can call Alex back later.", true), null);
});
