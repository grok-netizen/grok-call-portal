import assert from "node:assert/strict";
import test from "node:test";
import { FastHelloGate } from "../src/voice/fast-open.js";
import { bareHello, fastHelloLine } from "../src/voice/hello-line.js";

// Bob fixes, part 4: which first lines are a bare hello (PERSONAL_PHONE_TREE_FIX_ENABLED caps the wait after one) and
// which are a short hello the fast open may answer before AMD (PERSONAL_FAST_OPEN_ENABLED).

test("bareHello: a hello or a yeah, and nothing else", () => {
  const cases: [string, boolean][] = [
    ["Hello?", true],
    ["Hello.", true],
    ["hi", true],
    ["Hey!", true],
    ["Yeah?", true],
    ["Yes?", true],
    ["Hello? Hello?", true],
    ["Hi there.", true],
    ["Hello, hello, hello?", true],
    ["Hello? Hello? Hello? Hello?", false],
    ["There?", false],
    ["Hello, this is Jordan.", false],
    ["Hi, how can I help you?", false],
    ["Thank you for calling.", false],
    ["Hello, you've reached Jordan.", false],
    ["Yeah, what's up?", false],
    ["[noise]", false],
    ["", false],
  ];
  for (const [text, want] of cases) assert.equal(bareHello(text), want, JSON.stringify(text));
});

test("fastHelloLine: a short hello, a yeah, a question for the caller, or a name, in four words at most, with no mailbox words", () => {
  const cases: [string, boolean][] = [
    ["Hello?", true],
    ["Hi", true],
    ["Hey.", true],
    ["Yeah?", true],
    ["Hello? Hello?", true],
    ["This is Jordan.", true],
    ["Hi, this is Jordan.", true],
    ["This is Jordan Test.", true],
    ["Jordan speaking.", true],
    ["Hello, Jordan here.", true],
    ["Who is this?", true],
    ["Hello, who's this?", true],
    ["What's up?", true],
    // Five words or more is a longer line: left to the hello gate, AMD, and the live words.
    ["Hello, this is Jordan Test.", false],
    ["Hi, this is Jordan, hello?", false],
    // A mailbox's, a screener's, or a recording's words, however short.
    ["Hi, you've reached Jordan.", false],
    ["You've reached Jordan Test.", false],
    ["Please leave a message.", false],
    ["Hi, leave a message.", false],
    ["Hello, I'm not available.", false],
    ["Thank you for calling.", false],
    ["Please state your name.", false],
    ["This is the voicemail.", false],
    ["This is your mailbox.", false],
    ["It's Jordan, bye!", false],
    ["Press 1.", false],
    ["Please hold.", false],
    // Not a hello at all.
    ["Okay.", false],
    ["Jordan.", false],
    ["This is.", false],
    ["[inaudible]", false],
    ["", false],
  ];
  for (const [text, want] of cases) assert.equal(fastHelloLine(text), want, JSON.stringify(text));
});

test("fastHelloLine: the caller's own names make a short line a hello, as they do for the live words", () => {
  assert.equal(fastHelloLine("Hey Bob!", ["Bob", "Alex Test"]), true);
  assert.equal(fastHelloLine("Hey Bob!"), false);
});

test("FastHelloGate: the words must come with or after the burst they are judged with, not from a hello before it", () => {
  const gate = new FastHelloGate([]);
  const frames = (from: number, to: number, kind: "quiet" | "speech") => {
    for (let at = from; at < to; at += 20) gate.noteFrame({ atMs: at, kind }, false);
  };
  frames(0, 600, "speech");
  gate.noteLine("Hello?", 700);
  // Then a second short burst, whose own words have not come in yet: the old hello is not its words.
  frames(600, 1_300, "quiet");
  frames(1_300, 2_500, "speech");
  frames(2_500, 3_100, "quiet");
  assert.equal(gate.take(3_100), null);
  // Its words come, and they are a hello: now it is taken.
  gate.noteLine("Hi?", 3_100);
  assert.equal(gate.take(3_120), "Hi?");
});
