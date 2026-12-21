import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { casualOpener } from "../src/calls/personal.js";
import { NOT_ASKED_NOTE } from "../src/voice/call-fixes.js";
import { neutralCasualOpener, type CasualTurnContext } from "../src/voice/greeted-by-name.js";
import { CASUAL_HELLO_WAIT_MS, NEUTRAL_HELLO_WAIT_MS, type CasualCall, type VoiceSession } from "../src/voice/session.js";
import { FAST_CASUAL_HELLO_WAIT_MS, type OpenerTake } from "../src/voice/fast-opener.js";
import { harness, testAgent, testEnv } from "./helpers.js";
import { sessionBox } from "./session-box.js";
import { openStream } from "./stream-capture.js";

// BOB_CALL_FIXES_ENABLED, fix 2: every personal call opened with "Hey, what's up!" before the other side said anything.
//
// The source: casualOpener (src/calls/personal.ts) is "Sup <first name>!" when the recipient is a plain first name, and
// otherwise "Hey, what's up!". The media stream gives it to the session as casual.opener (src/voice/media-stream.ts), and
// FAST_OPENER_ENABLED renders it while the phone rings (openerForCall). Once xAI is configured the session owes Bob's
// first casual turn (casualOwed), and armCasualWait sends it after only CASUAL_HELLO_WAIT_MS (1.5 s) of quiet from
// pickup, whether or not anyone spoke: sendCasualTurn asks for casualFirstTurn, "Start with a quick, casual hello, such
// as "Hey, what's up!"", or plays the rendered hello at once. With answering-machine detection the callee's own hello is
// heard by Twilio before the stream starts, so on the call's transcript Bob speaks first.
//
// With the switch on, the first turn waits for the callee's first words, or their voice on the line, as before. With
// nothing of theirs heard for NEUTRAL_HELLO_WAIT_MS (3 s), Bob opens with a brief, neutral "Hi," and the reason, with
// no intro, and the hello rendered while it rang is not played into the silence.

const CTX: CasualTurnContext = { onBehalfOf: "Alex", persona: "Bob", opener: "Hey, what's up!", selfId: false };
const CASUAL: CasualCall = { ...CTX, greeting: false, screenerLine: null, voicemailScript: false };
const QUIET_TURN = 'They picked up, and you did not catch any words. Open casually, like a friend would. Start with a quick, casual hello, such as "Hey, what\'s up!".';
const NEUTRAL_TURN = 'They picked up but have not said anything yet. Start with a brief, neutral "Hi," and then the reason.';
/** The callee's voice, loud enough to be speech, 20 ms of it. */
const LOUD_20MS = Buffer.alloc(160, 0x10).toString("base64");

function instructionsOf(event: Record<string, unknown>): string {
  const response = event.response as { instructions?: unknown } | undefined;
  return typeof response?.instructions === "string" ? response.instructions : "";
}

function askedTurns(sent: Record<string, unknown>[]): string[] {
  return sent.filter((event) => event.type === "response.create").map(instructionsOf);
}

interface OpenerBox {
  session: VoiceSession;
  sent: () => Record<string, unknown>[];
  events: { type: string; detail: string }[];
  mediaOut: () => number;
  xai: (event: Record<string, unknown>) => void;
  final: (text: string) => void;
  loud: (ms: number) => void;
}

/** A casual call on a clock the test moves, from pickup. */
function withOpener(extra: Record<string, unknown>, body: (box: OpenerBox) => void): void {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const box = sessionBox("opener", { agent: { ...testAgent(), disclosure: "" }, onBehalfOf: "Alex", casual: CASUAL, languageHint: "en", ...extra });
  const twilio: Record<string, unknown>[] = [];
  box.session.twilioSend = (payload) => twilio.push(JSON.parse(payload) as Record<string, unknown>);
  try {
    box.start();
    body({
      session: box.session,
      sent: box.sent,
      events: box.events,
      mediaOut: () => twilio.filter((message) => message.event === "media").length,
      xai: box.xai,
      final: box.final,
      loud: (ms) => {
        for (let at = 0; at < ms; at += 20) {
          box.session.onTwilioMessage(JSON.stringify({ event: "media", media: { payload: LOUD_20MS, track: "inbound" } }));
          mock.timers.tick(20);
        }
      },
    });
  } finally {
    box.stop();
    mock.timers.reset();
  }
}

/** The callee says `text`: VAD hears them for `ms`, then their words come in. */
function callerSays(box: OpenerBox, text: string, ms = 600): void {
  box.xai({ type: "input_audio_buffer.speech_started", item_id: "u1" });
  mock.timers.tick(ms);
  box.xai({ type: "input_audio_buffer.speech_stopped", item_id: "u1" });
  box.final(text);
}

function firstTurnEvents(box: OpenerBox): string[] {
  return box.events.filter((event) => event.type === "casual_first_turn").map((event) => event.detail);
}

test("2: the opener's source is casualOpener: \"Hey, what's up!\" for a recipient that is not a plain first name", () => {
  for (const recipient of ["the Acme office", "GEICO", "the host stand", null]) {
    assert.equal(casualOpener({ recipient, persona: "Bob", onBehalfOf: "Alex", selfId: false }), "Hey, what's up!", String(recipient));
  }
  assert.equal(casualOpener({ recipient: "John Smith", persona: "Bob", onBehalfOf: "Alex", selfId: false }), "Sup John!");
  assert.equal(NEUTRAL_HELLO_WAIT_MS, 3_000);
  assert.equal(neutralCasualOpener(CTX), "Hi,");
  assert.equal(neutralCasualOpener({ ...CTX, selfId: true }), "Hi, it's Bob, Alex's AI —");
});

test("2: off, the bug as traced: with nothing on the line, Bob's casual hello goes out 1.5 s after pickup, before the callee says a word", () => {
  withOpener({}, (box) => {
    mock.timers.tick(CASUAL_HELLO_WAIT_MS - 20);
    assert.deepEqual(askedTurns(box.sent()), []);
    mock.timers.tick(20);
    const turns = askedTurns(box.sent());
    assert.equal(turns.length, 1);
    assert.ok(turns[0].startsWith(QUIET_TURN), turns[0]);
    assert.deepEqual(firstTurnEvents(box), ["quiet"]);
  });
});

test("2: on, with nothing on the line, Bob waits 3 s, then opens with a brief, neutral \"Hi,\", never \"Hey, what's up!\", and no intro", () => {
  withOpener({ callFixes: true }, (box) => {
    mock.timers.tick(CASUAL_HELLO_WAIT_MS);
    assert.deepEqual(askedTurns(box.sent()), [], "not at 1.5 s");
    mock.timers.tick(NEUTRAL_HELLO_WAIT_MS - CASUAL_HELLO_WAIT_MS - 20);
    assert.deepEqual(askedTurns(box.sent()), [], "not before 3 s");
    mock.timers.tick(20);
    const turns = askedTurns(box.sent());
    assert.equal(turns.length, 1);
    assert.ok(turns[0].startsWith(NEUTRAL_TURN), turns[0]);
    assert.ok(!turns[0].includes("what's up"), turns[0]);
    assert.match(turns[0], /No assistant intro, no disclaimers/);
    assert.deepEqual(firstTurnEvents(box), ["neutral_hi"]);
    mock.timers.tick(20_000);
    assert.equal(askedTurns(box.sent()).length, 1, "once");
  });
});

test("2: on, a callee who speaks first is waited for and answered, word for word as before; the 3 s is only for silence", () => {
  const answer = (extra: Record<string, unknown>) => {
    let turns: string[] = [];
    let events: string[] = [];
    withOpener(extra, (box) => {
      mock.timers.tick(800);
      callerSays(box, "Hello?");
      assert.deepEqual(askedTurns(box.sent()), [], "not while they talk");
      mock.timers.tick(CASUAL_HELLO_WAIT_MS);
      turns = askedTurns(box.sent());
      events = firstTurnEvents(box);
    });
    return { turns, events };
  };
  const off = answer({});
  const on = answer({ callFixes: true });
  assert.equal(on.turns.length, 1);
  assert.ok(on.turns[0].startsWith('They picked up and said: "Hello?".'), on.turns[0]);
  assert.deepEqual(on, off);
  // They speak at 2 s: off, Bob had already opened at 1.5 s, over the silence. On, he waited, and answers them.
  withOpener({ callFixes: true }, (box) => {
    mock.timers.tick(2_000);
    assert.deepEqual(askedTurns(box.sent()), []);
    callerSays(box, "Thanks for calling the Acme office, are you looking for");
    mock.timers.tick(CASUAL_HELLO_WAIT_MS);
    const turns = askedTurns(box.sent());
    assert.equal(turns.length, 1);
    assert.ok(turns[0].startsWith('They picked up and said: "Thanks for calling the Acme office, are you looking for".'), turns[0]);
    assert.ok(!turns[0].includes(NEUTRAL_TURN));
  });
});

test("2: on, their voice on the line with no words yet is their hello too: the wait and the turn are as before", () => {
  const voiced = (extra: Record<string, unknown>) => {
    let turns: string[] = [];
    withOpener(extra, (box) => {
      mock.timers.tick(500);
      box.loud(300);
      mock.timers.tick(CASUAL_HELLO_WAIT_MS);
      turns = askedTurns(box.sent());
    });
    return turns;
  };
  const on = voiced({ callFixes: true });
  assert.equal(on.length, 1);
  assert.deepEqual(on, voiced({}));
});

test("2: on, a click as they pick up is not their hello: Bob still waits, and opens with the neutral hi", () => {
  withOpener({ callFixes: true }, (box) => {
    mock.timers.tick(200);
    box.loud(20);
    mock.timers.tick(CASUAL_HELLO_WAIT_MS);
    assert.deepEqual(askedTurns(box.sent()), [], "not at 1.7 s, as before the fix");
    mock.timers.tick(NEUTRAL_HELLO_WAIT_MS);
    const turns = askedTurns(box.sent());
    assert.equal(turns.length, 1);
    assert.ok(turns[0].startsWith(NEUTRAL_TURN), turns[0]);
    assert.deepEqual(firstTurnEvents(box), ["neutral_hi"]);
  });
  // With FIRST_TURN_FIX_ENABLED, whose wait each loud frame re-times, the same.
  withOpener({ callFixes: true, firstTurnFix: { vadThreshold: 0.6 } }, (box) => {
    mock.timers.tick(200);
    box.loud(20);
    mock.timers.tick(CASUAL_HELLO_WAIT_MS);
    assert.deepEqual(askedTurns(box.sent()), []);
    mock.timers.tick(NEUTRAL_HELLO_WAIT_MS);
    const turns = askedTurns(box.sent());
    assert.equal(turns.length, 1);
    assert.ok(turns[0].startsWith(NEUTRAL_TURN), turns[0]);
  });
});

test("2: on with FAST_OPENER_ENABLED, the hello rendered while it rang is not played into silence; after their hello it plays as before", () => {
  const rendered = Buffer.alloc(2_400, 0xfd);
  const fastOpener = { prerendered: (text: string): OpenerTake => (text === "Hey, what's up!" ? { audio: rendered } : { miss: "mismatch" }) };
  withOpener({ fastOpener }, (box) => {
    mock.timers.tick(CASUAL_HELLO_WAIT_MS);
    assert.ok(box.mediaOut() > 0, "off: the rendered hello plays into the silence at 1.5 s");
  });
  withOpener({ fastOpener, callFixes: true }, (box) => {
    mock.timers.tick(NEUTRAL_HELLO_WAIT_MS);
    assert.equal(box.mediaOut(), 0, "on: nothing is played into the silence");
    assert.equal(box.events.filter((event) => event.type === "fast_opener").length, 0);
    const turns = askedTurns(box.sent());
    assert.equal(turns.length, 1);
    assert.ok(turns[0].startsWith(NEUTRAL_TURN), turns[0]);
  });
  // After their hello, the rendered hello answers it, on and off alike.
  for (const callFixes of [false, true]) {
    withOpener({ fastOpener, ...(callFixes ? { callFixes } : {}) }, (box) => {
      mock.timers.tick(800);
      callerSays(box, "Hello?");
      mock.timers.tick(FAST_CASUAL_HELLO_WAIT_MS);
      assert.ok(box.mediaOut() > 0, `callFixes=${callFixes}`);
      assert.deepEqual(box.events.filter((event) => event.type === "fast_opener").map((event) => event.detail.split(" ")[0]), ["played"]);
    });
  }
});

test("2: on, the neutral hello keeps PERSONAL_OPENER_SELF_ID's self-ID, and on a no-intro call adds no note and no intro", () => {
  withOpener({ callFixes: true, casual: { ...CASUAL, selfId: true, opener: "Hey, what's up! It's Bob, Alex's AI —" } }, (box) => {
    mock.timers.tick(NEUTRAL_HELLO_WAIT_MS);
    const turns = askedTurns(box.sent());
    assert.equal(turns.length, 1);
    assert.ok(turns[0].startsWith('They picked up but have not said anything yet. Start with exactly "Hi, it\'s Bob, Alex\'s AI —" and then the reason.'), turns[0]);
  });
  withOpener({ callFixes: true, noSelfIntro: true }, (box) => {
    mock.timers.tick(NEUTRAL_HELLO_WAIT_MS);
    const turns = askedTurns(box.sent());
    assert.equal(turns.length, 1);
    // Nothing was said, so there is nothing to tell them about: the turn and the no-intro prompt say no intro.
    assert.ok(turns[0].startsWith(`${NEUTRAL_TURN} If they called you`), turns[0]);
    assert.ok(!turns[0].includes(NOT_ASKED_NOTE));
    assert.match(turns[0], /No assistant intro/);
  });
});

test("2: through the media stream, BOB_CALL_FIXES_ENABLED alone moves a casual personal call's silent opener from 1.5 s to a neutral hi at 3 s", async () => {
  for (const [value, opensAt, expected] of [
    [undefined, CASUAL_HELLO_WAIT_MS, QUIET_TURN],
    ["false", CASUAL_HELLO_WAIT_MS, QUIET_TURN],
    ["true", NEUTRAL_HELLO_WAIT_MS, NEUTRAL_TURN],
  ] as const) {
    const env = testEnv({ PERSONAL_CASUAL_ENABLED: "true", NO_SELF_INTRO_ENABLED: "true", ...(value ? { BOB_CALL_FIXES_ENABLED: value } : {}) });
    const box = harness({ env });
    try {
      const placed = await box.calls.placePersonal({ to: "+17135558801", recipient: "the Acme office", on_behalf_of: "Sam", goal: "Ask if they're open Saturday." });
      assert.equal(placed.httpStatus, 201);
      mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
      const stream = openStream(box, placed.body.id as string);
      try {
        mock.timers.tick(opensAt - 20);
        assert.deepEqual(askedTurns(stream.sent), [], `${value}: not before ${opensAt} ms`);
        mock.timers.tick(20);
        const turns = askedTurns(stream.sent);
        assert.equal(turns.length, 1, String(value));
        assert.ok(turns[0].startsWith(expected), `${value}: ${turns[0]}`);
      } finally {
        stream.close();
        mock.timers.reset();
      }
    } finally {
      box.store.close();
    }
  }
});
