import assert from "node:assert/strict";
import fs from "node:fs";
import test, { mock } from "node:test";
import { fallbackPersonalSummary, hangupParty } from "../src/calls/personal.js";
import { phoneTreePrefixGrowthLine } from "../src/config.js";
import { encodeMulaw, toneSamples } from "../src/voice/beep.js";
import {
  DEAD_HOLD_QUIET_MS,
  DEAD_RECORDING_NO_PROMPT_MS,
  DEAD_RECORDING_QUIET_MS,
  DeadRecordingWatch,
  deadRecordingLine,
  isPrefixGrowth,
  LINE_SOUND_RMS,
  sameRecording,
  waitsOnTheLine,
} from "../src/voice/dead-recording.js";
import { harness, testEnv } from "./helpers.js";
import { sessionBox } from "./session-box.js";
import { openStream } from "./stream-capture.js";

// BOB_CALL_FIXES_ENABLED, fix 3 (call 0099d255): a phone_tree call reached a recorded message and Bob sat silent ~10
// minutes (593 s) until the owner hung up by hand.
//
// Why: before a person is reached, a phone tree's turns are manual, so the model speaks only when the server asks it to:
// for a menu, a person, or a voicemail. Anything else is listened to in silence, to the call's cap (3600 s). And a
// one-way recording usually opens "Thank you for calling ...", which classifyPhoneTreeLine reads as a hold (its
// RECORDING words), so the call sat "on hold" with no menu, no hold music, and no person, for good. CLOSED_OFFICE only
// lets end_call through, and nothing asks the model for one. A voicemail-like greeting ("out of the office") waits for a
// beep with no time limit at all.
//
// With the switch on, a watch runs while the phone tree has not reached a person. Its clock starts over on progress:
// a menu that asks for a choice (not the same menu again, unanswered), or Bob pressing keys or answering a menu. It
// hangs up, with its reason as an event, a log line, and a system line on the transcript, when:
// - recording_then_quiet: a recording spoke, and then the line was quiet (no voice, music, or ringing) for 10 s;
// - recording_repeats: 45 s without progress, while a recording, or a menu nobody answers, plays the same words again;
// - dead_air: 45 s without progress and nothing on the line at all.
// Once the line says to wait (hold, queue, transfer, or "one moment" words), plays hold music, or a person has picked up,
// it is a hold: only DEAD_HOLD_QUIET_MS (5 minutes) with nothing at all on the line ends it (quiet_on_hold). Music,
// soft music, ringing, queue messages, and promos never do.

const ACME = "Thank you for calling Acme Dental. Our office is currently closed. Please call back during regular business hours.";
const PROMO = "Did you know you can manage your appointments online at acme dental dot com?";
/** A long one-way announcement, every line new. */
const ANNOUNCEMENT = [
  "Thank you for calling Acme Dental in Cypress.",
  "We are proud to serve families across northwest Houston.",
  "Our hygienists are available Monday through Friday.",
  "New patients receive a complimentary whitening consultation.",
  "We accept most major insurance plans and offer financing.",
  "Ask us about our same day crown technology.",
  "Parking is available behind the building on Main Street.",
  "Visit our website to read reviews from our patients.",
  "Our emergency line is available for current patients.",
  "We are closed on major holidays throughout the year.",
  "Remember to brush twice daily and floss every night.",
  "Thank you for choosing our practice for your smile.",
  "Our team speaks English, Spanish, and Vietnamese.",
  "Please arrive fifteen minutes early for your first visit.",
];

/**
 * Call 1d88e528, the eight lead lines in order, exactly as transcribed. Each is the one before it and then more:
 * one court greeting, still playing, not eight plays of a recording. The hangup was at 18:38:56.062Z with
 * sincePromptMs 45009, so the watch's zero is 18:38:11.053Z.
 */
const COURT = [
  "Thank you for calling the court of Judge Bob Wolf, Precinct 5, Place 2, Justice of the Peace.",
  "Thank you for calling the court of Judge Bob Wolf, Precinct 5, Place 2, Justice of the Peace. Para escuchar este mensaje en español, presione uno.",
  "Thank you for calling the court of Judge Bob Wolf, Precinct 5, Place 2, Justice of the Peace. Para escuchar este mensaje en español, presione uno. Please visit our website at W W W dot J P dot H C",
  "Thank you for calling the court of Judge Bob Wolf, Precinct 5, Place 2, Justice of the Peace. Para escuchar este mensaje en español, presione uno. Please visit our website at W W W dot J P dot H C the owner X dot net for our location, operating hours, and case information.",
  "Thank you for calling the court of Judge Bob Wolf, Precinct 5, Place 2, Justice of the Peace. Para escuchar este mensaje en español, presione uno. Please visit our website at W W W dot J P dot H C the owner X dot net for our location, operating hours, and case information. Many of the answers you are seeking are on the site. Again, the web address is W W W dot J P dot H C the owner X dot net.",
  "Thank you for calling the court of Judge Bob Wolf, Precinct 5, Place 2, Justice of the Peace. Para escuchar este mensaje en español, presione uno. Please visit our website at W W W dot J P dot H C the owner X dot net for our location, operating hours, and case information. Many of the answers you are seeking are on the site. Again, the web address is W W W dot J P dot H C the owner X dot net. If you need information about vehicle registration, handicap placards, marriage licenses, or DBAs, call 555-0103.",
  "Thank you for calling the court of Judge Bob Wolf, Precinct 5, Place 2, Justice of the Peace. Para escuchar este mensaje en español, presione uno. Please visit our website at W W W dot J P dot H C the owner X dot net for our location, operating hours, and case information. Many of the answers you are seeking are on the site. Again, the web address is W W W dot J P dot H C the owner X dot net. If you need information about vehicle registration, handicap placards, marriage licenses, or DBAs, call 555-0103. Please listen carefully as our menu options have changed.",
  "Thank you for calling the court of Judge Bob Wolf, Precinct 5, Place 2, Justice of the Peace. Para escuchar este mensaje en español, presione uno. Please visit our website at W W W dot J P dot H C the owner X dot net for our location, operating hours, and case information. Many of the answers you are seeking are on the site. Again, the web address is W W W dot J P dot H C the owner X dot net. If you need information about vehicle registration, handicap placards, marriage licenses, or DBAs, call 555-0103. Please listen carefully as our menu options have changed. For civil suit",
];
const COURT_AT = [6_132, 9_663, 16_191, 20_932, 31_346, 40_574, 43_446, 44_719];
/** 18:38:56.062Z, 45009 ms after the watch began. The line was last loud 14 ms before that. */
const COURT_NOW = 45_009;
const COURT_SOUND = COURT_NOW - 14;

function courtLines(watch: DeadRecordingWatch): void {
  for (const [index, text] of COURT.entries()) watch.line(text, COURT_AT[index]);
}

/** 20 ms of sound on the line, loud enough to count as voice: a recording's voice, music, or ringing. */
const LOUD_20MS = Buffer.alloc(160, 0x10).toString("base64");
/** 20 ms of soft hold music: RMS about 354, under the 450 that counts as voice, over LINE_SOUND_RMS. */
const SOFT_20MS = Buffer.from(encodeMulaw(toneSamples(440, 20, 500))).toString("base64");

// The watch, alone, on a clock in ms.

test("3: the watch's limits: 45 s without progress, 10 s of quiet after a recording, and 5 minutes of silence on a hold", () => {
  assert.equal(DEAD_RECORDING_NO_PROMPT_MS, 45_000);
  assert.equal(DEAD_RECORDING_QUIET_MS, 10_000);
  assert.equal(DEAD_HOLD_QUIET_MS, 300_000);
  assert.ok(LINE_SOUND_RMS < 354 && LINE_SOUND_RMS > 107, "soft hold music counts as sound, a quiet line's hiss does not");
});

test("3: a recording, then 10 s of quiet, is dead; a moment less is not", () => {
  const watch = new DeadRecordingWatch(0);
  watch.line(ACME, 6_000);
  // The recording's voice ran to 5.9 s and its words came in at 6 s.
  assert.equal(watch.verdict(15_999, 5_900), null);
  const verdict = watch.verdict(16_000, 5_900);
  assert.equal(verdict?.reason, "recording_then_quiet");
  assert.equal(verdict?.quietMs, 10_000);
  assert.equal(verdict?.lines, 1);
  assert.equal(verdict?.line, ACME);
});

test("3: sound on the line keeps a recording's call alive: music or ringing after it is never quiet", () => {
  const watch = new DeadRecordingWatch(0);
  watch.line("Thank you for calling Acme Dental.", 2_000);
  for (let at = 3_000; at <= 600_000; at += 1_000) assert.equal(watch.verdict(at, at - 20), null, `${at}`);
});

test("3: with nothing on the line at all, 45 s is dead air", () => {
  const watch = new DeadRecordingWatch(0);
  assert.equal(watch.verdict(44_999, null), null);
  assert.equal(watch.verdict(DEAD_RECORDING_NO_PROMPT_MS, null)?.reason, "dead_air");
});

test("3: a recording that plays the same words again without progress is dead at 45 s, a new one at a time is not", () => {
  const looping = new DeadRecordingWatch(0);
  for (const at of [2_000, 14_000, 26_000, 38_000]) looping.line(ACME, at);
  assert.equal(looping.verdict(44_999, 44_900), null);
  const verdict = looping.verdict(45_000, 44_900);
  assert.equal(verdict?.reason, "recording_repeats");
  assert.equal(verdict?.lines, 4);
  // A long announcement, every line new, is heard out: the quiet after it ends it.
  const talking = new DeadRecordingWatch(0);
  for (const [n, part] of ANNOUNCEMENT.entries()) talking.line(part, 2_000 + n * 6_000);
  assert.equal(talking.verdict(81_000, 80_900), null);
  assert.equal(talking.verdict(92_000, 81_900)?.reason, "recording_then_quiet");
});

test("3: the same recording is the same words, give or take a word the transcriber heard differently", () => {
  assert.ok(sameRecording(ACME, ACME));
  assert.ok(sameRecording("Thank you for calling Acme Dental, our office is closed.", "Thank you for calling Acme Dental. Our office is now closed."));
  assert.ok(sameRecording("Goodbye.", "goodbye"));
  assert.ok(!sameRecording("Thank you for calling Acme Dental.", "For billing questions, please hold for the next representative."));
  assert.ok(!sameRecording("Goodbye.", "Good morning."));
  // A word changed inside the line is not one utterance still growing.
  assert.ok(!isPrefixGrowth("Thank you for calling Acme Dental, our office is closed.", "Thank you for calling Acme Dental. Our office is now closed."));
});

test("call 1d88e528: the eight court lines are one greeting growing, and the last two share enough words to count as one recording", () => {
  assert.equal(COURT.length, 8);
  for (let index = 0; index < COURT.length - 1; index += 1) {
    assert.ok(COURT[index + 1].startsWith(COURT[index]), `line ${index + 2} continues line ${index + 1}`);
    assert.ok(isPrefixGrowth(COURT[index], COURT[index + 1]), `line ${index + 2} is a prefix growth of line ${index + 1}`);
  }
  assert.ok(sameRecording(COURT[6], COURT[7]));
  assert.ok(!isPrefixGrowth(COURT[7], COURT[7]));
});

test("call 1d88e528, switch off: the eight growing lines are recording_repeats at 45 s while the line is still loud", () => {
  const watch = new DeadRecordingWatch(0);
  courtLines(watch);
  // 45 s is the rule. A millisecond under it, with the line still loud, is not dead yet.
  assert.equal(watch.verdict(DEAD_RECORDING_NO_PROMPT_MS - 1, DEAD_RECORDING_NO_PROMPT_MS - 1 - 14), null);
  const verdict = watch.verdict(COURT_NOW, COURT_SOUND);
  assert.equal(verdict?.reason, "recording_repeats");
  assert.equal(verdict?.sincePromptMs, COURT_NOW);
  assert.equal(verdict?.quietMs, 14);
  assert.equal(verdict?.lines, COURT.length);
  assert.equal(verdict?.line, COURT[7]);
});

test("call 1d88e528, switch on: the eight growing lines are one utterance, so 45 s with quietMs 14 is not a repeat, and 10 s of quiet after it is", () => {
  const watch = new DeadRecordingWatch(0, { prefixGrowth: true });
  courtLines(watch);
  const loud = watch.verdict(COURT_NOW, COURT_SOUND);
  assert.equal(loud, null);
  const lastAt = COURT_AT[7];
  assert.equal(watch.verdict(lastAt + DEAD_RECORDING_QUIET_MS - 1, lastAt), null);
  const quiet = watch.verdict(lastAt + DEAD_RECORDING_QUIET_MS, lastAt);
  assert.equal(quiet?.reason, "recording_then_quiet");
  assert.equal(quiet?.quietMs, DEAD_RECORDING_QUIET_MS);
  assert.equal(quiet?.lines, 1);
  assert.equal(quiet?.line, COURT[7]);
});

test("call 1d88e528, switch on: a finished line heard again, a word heard differently, and a long announcement of new lines are unchanged", () => {
  const again = new DeadRecordingWatch(0, { prefixGrowth: true });
  courtLines(again);
  again.line(COURT[7], 50_000);
  assert.equal(again.verdict(50_000, 49_900)?.reason, "recording_repeats");

  const looping = new DeadRecordingWatch(0, { prefixGrowth: true });
  for (const at of [2_000, 14_000, 26_000, 38_000]) looping.line(ACME, at);
  assert.equal(looping.verdict(44_999, 44_900), null);
  assert.equal(looping.verdict(45_000, 44_900)?.reason, "recording_repeats");

  const near = new DeadRecordingWatch(0, { prefixGrowth: true });
  near.line("Thank you for calling Acme Dental, our office is closed.", 2_000);
  near.line("Thank you for calling Acme Dental. Our office is now closed.", 14_000);
  assert.equal(near.verdict(45_000, 44_900)?.reason, "recording_repeats");

  const talking = new DeadRecordingWatch(0, { prefixGrowth: true });
  for (const [n, part] of ANNOUNCEMENT.entries()) talking.line(part, 2_000 + n * 6_000);
  assert.equal(talking.verdict(81_000, 80_900), null);
  assert.equal(talking.verdict(92_000, 81_900)?.reason, "recording_then_quiet");

  // A continuation of an earlier line, after some other sentence, is still that utterance. The other sentence heard
  // again is a repeat.
  const earlier = "Thank you for calling the court of Judge Bob Wolf, Precinct 5.";
  const later = "Thank you for calling the court of Judge Bob Wolf, Precinct 5, Place 2.";
  const other = "Parking is available behind the building on Main Street.";
  assert.ok(sameRecording(earlier, later));
  assert.ok(isPrefixGrowth(earlier, later));
  const mixed = new DeadRecordingWatch(0, { prefixGrowth: true });
  mixed.line(earlier, 1_000);
  mixed.line(other, 2_000);
  mixed.line(later, 3_000);
  assert.equal(mixed.verdict(45_000, 44_900), null);
  mixed.line(other, 46_000);
  assert.equal(mixed.verdict(46_000, 45_900)?.reason, "recording_repeats");
});

test("3: a new menu, or Bob's keys or answer, start the clock over; the same menu again, unanswered, does not", () => {
  const watch = new DeadRecordingWatch(0);
  watch.line(ACME, 2_000);
  watch.menu("For appointments, press 1. For billing, press 2.", 5_000);
  // The recording's line is behind the menu: no 10 s rule now, only 45 s with nothing.
  assert.equal(watch.verdict(20_000, 5_000), null);
  assert.equal(watch.verdict(49_999, 5_000), null);
  assert.equal(watch.verdict(50_000, 5_000)?.reason, "dead_air");
  // The same menu again, with nothing pressed or said, is a loop: it counts as the recording's words, not progress.
  const loop = new DeadRecordingWatch(0);
  for (const at of [1_000, 13_000, 25_000, 37_000]) loop.menu("Our office is closed. If this is an emergency, hang up and dial 911.", at);
  assert.equal(loop.verdict(45_999, 45_900), null);
  assert.equal(loop.verdict(46_000, 45_900)?.reason, "recording_repeats");
  // Answered each time, the same menu is progress every time.
  const answered = new DeadRecordingWatch(0);
  for (const at of [1_000, 13_000, 25_000, 37_000, 49_000, 61_000]) {
    answered.menu("For appointments, press 1. For billing, press 2.", at);
    answered.acted(at + 2_000);
  }
  assert.equal(answered.verdict(70_000, 69_900), null);
});

test("3: words that say to wait make it a hold, where only 5 minutes with nothing on the line is dead", () => {
  for (const line of [
    "Please hold, your call is important to us.",
    "Thank you for holding, a representative will be with you shortly.",
    "Your call is being transferred.",
    "Transferring you now.",
    "Connecting you to the front desk.",
    "One moment please.",
    "Doctor Smith's office, can you hold please?",
    "Please wait while we connect you.",
    "All of our representatives are currently assisting other callers.",
  ]) {
    assert.ok(waitsOnTheLine(line), line);
  }
  for (const line of [ACME, PROMO, "For appointments, press 1.", "We are closed for the holidays.", "Thank you for calling Acme Dental."]) {
    assert.ok(!waitsOnTheLine(line), line);
  }
  const watch = new DeadRecordingWatch(0);
  watch.hold(3_000);
  // A promo that repeats over the music, or a quiet stretch, is a hold, not a dead recording.
  for (let at = 28_000; at <= 600_000; at += 25_000) watch.line(PROMO, at);
  assert.equal(watch.verdict(610_000, 609_980), null);
  assert.equal(watch.verdict(600_000 + DEAD_HOLD_QUIET_MS - 1, 600_000), null);
  assert.equal(watch.verdict(600_000 + DEAD_HOLD_QUIET_MS, 600_000)?.reason, "quiet_on_hold");
});

test("3: each reason has a plain line for the transcript", () => {
  assert.equal(deadRecordingLine("recording_then_quiet"), "Hung up: the recording ended and the line stayed quiet for 10 s, with no menu, hold, or person.");
  assert.equal(deadRecordingLine("recording_repeats"), "Hung up: the recording kept repeating for 45 s, with no menu answered, hold, or person.");
  assert.equal(deadRecordingLine("dead_air"), "Hung up: nothing on the line for 45 s, no recording, menu, hold, or person.");
  assert.equal(deadRecordingLine("quiet_on_hold"), "Hung up: on hold with nothing on the line for 5 minutes.");
});

// The session, on a phone tree, on a clock the test moves.

interface TreeBox {
  hangups: string[];
  system: string[];
  events: () => { type: string; detail: string }[];
  /** `ms` of sound on the line, 20 ms at a time. */
  loud: (ms: number, frame?: string) => void;
  /** `ms` of nothing. */
  quiet: (ms: number) => void;
  say: (text: string) => void;
  /** The model presses `digits`, as send_digits. */
  press: (digits: string) => void;
}

function withTree(extra: Record<string, unknown>, body: (box: TreeBox) => void): void {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const hangups: string[] = [];
  const system: string[] = [];
  let calls = 0;
  const box = sessionBox("dead-tree", {
    phoneTree: true,
    onBehalfOf: "Alex",
    maxCallSeconds: 3600,
    phoneTreeGoal: "Ask whether they have an appointment Saturday morning.",
    onHangup: (reason: string) => hangups.push(reason),
    onSystemLine: (text: string) => system.push(text),
    ...extra,
  });
  try {
    box.start();
    body({
      hangups,
      system,
      events: () => box.events,
      loud: (ms, frame = LOUD_20MS) => {
        for (let at = 0; at < ms; at += 20) {
          box.session.onTwilioMessage(JSON.stringify({ event: "media", media: { payload: frame, track: "inbound" } }));
          mock.timers.tick(20);
        }
      },
      quiet: (ms) => mock.timers.tick(ms),
      say: box.final,
      press: (digits) => {
        calls += 1;
        box.xai({ type: "response.function_call_arguments.done", name: "send_digits", call_id: `keys-${calls}`, arguments: JSON.stringify({ digits }) });
      },
    });
  } finally {
    box.stop();
    mock.timers.reset();
  }
}

function deadEvents(box: TreeBox): string[] {
  return box.events().filter((event) => event.type === "dead_recording").map((event) => event.detail);
}

/** Each second for `seconds`: `every` second runs `each`, then 20 ms of `frame` (sound, unless null) and the rest quiet. */
function seconds(box: TreeBox, count: number, each: (second: number) => void, frame: string | null = LOUD_20MS): void {
  for (let second = 0; second < count && box.hangups.length === 0; second += 1) {
    each(second);
    if (frame) box.loud(20, frame);
    box.quiet(frame ? 980 : 1_000);
  }
}

test("3: call 0099d255, on: a closed-office recording, then silence, hangs up 10 s after it ends, and says why", () => {
  withTree({ callFixes: true }, (box) => {
    box.quiet(1_000);
    box.loud(6_000);
    box.say(ACME);
    box.quiet(DEAD_RECORDING_QUIET_MS - 1_000);
    assert.deepEqual(box.hangups, [], "not before 10 s of quiet");
    box.quiet(2_000);
    assert.deepEqual(box.hangups, ["dead_recording"]);
    const [detail] = deadEvents(box);
    assert.match(detail, /^reason=recording_then_quiet sincePromptMs=\d+ quietMs=1\d{4} lines=1 line="Thank you for calling Acme Dental\./);
    assert.deepEqual(box.system, [deadRecordingLine("recording_then_quiet")]);
  });
});

test("3: call 0099d255, off: the same recording leaves Bob silent on the line for 10 minutes and more", () => {
  withTree({}, (box) => {
    box.quiet(1_000);
    box.loud(6_000);
    box.say(ACME);
    box.quiet(600_000);
    assert.deepEqual(box.hangups, []);
    assert.deepEqual(deadEvents(box), []);
  });
});

test("3: on, an 'out of the office' greeting with no beep after it is a dead recording too, not a voicemail waited on forever", () => {
  withTree({ callFixes: true }, (box) => {
    box.loud(4_000);
    box.say("Thank you for calling Acme Dental. We are out of the office for the holiday and will reopen on Monday.");
    box.quiet(9_000);
    assert.deepEqual(box.hangups, []);
    box.quiet(3_000);
    assert.deepEqual(box.hangups, ["dead_recording"]);
    assert.match(deadEvents(box)[0], /^reason=recording_then_quiet /);
  });
});

test("3: on, a recording that loops with nothing to act on hangs up at 45 s", () => {
  withTree({ callFixes: true }, (box) => {
    seconds(box, 60, (second) => {
      if (second % 12 === 2) box.say("Thank you for calling Acme Dental. Our office is currently closed.");
    });
    assert.deepEqual(box.hangups, ["dead_recording"]);
    assert.match(deadEvents(box)[0], /^reason=recording_repeats sincePromptMs=4[5-6]\d{3} /);
  });
});

/** The court's eight lines, one every 6 s, while the line stays loud. Stops early if the watch hangs up. */
function sayCourt(box: TreeBox, count: number): void {
  seconds(box, count, (second) => {
    const index = Math.floor(second / 6);
    if (second % 6 === 1 && index < COURT.length) box.say(COURT[index]);
  });
}

test("call 1d88e528, on the session: growing court lines stay up past 45 s with the switch on, and hang up as a repeat with it off", () => {
  withTree({ callFixes: true, prefixGrowth: true }, (box) => {
    sayCourt(box, 50);
    assert.deepEqual(box.hangups, []);
    assert.deepEqual(deadEvents(box), []);
    box.quiet(DEAD_RECORDING_QUIET_MS + 2_000);
    assert.deepEqual(box.hangups, ["dead_recording"]);
    assert.match(deadEvents(box)[0], /^reason=recording_then_quiet /);
  });
  withTree({ callFixes: true }, (box) => {
    sayCourt(box, 50);
    assert.deepEqual(box.hangups, ["dead_recording"]);
    assert.match(deadEvents(box)[0], /^reason=recording_repeats sincePromptMs=4[5-6]\d{3} /);
  });
});

test("3: on, a closed-office loop that says 'dial 911' hangs up too: the same menu again, unanswered, is no progress", () => {
  withTree({ callFixes: true }, (box) => {
    seconds(box, 120, (second) => {
      if (second % 12 === 1) box.say("Our office is closed. If this is an emergency, hang up and dial 911.");
    });
    assert.deepEqual(box.hangups, ["dead_recording"]);
    assert.match(deadEvents(box)[0], /^reason=recording_repeats /);
  });
});

test("3: on, a tree Bob answers menu by menu keeps the call up, however long it takes", () => {
  const menus = [
    "For appointments, press 1. For billing, press 2.",
    "For new patients, press 1. For existing patients, press 2.",
    "For the Cypress office, press 1. For the Katy office, press 2.",
    "To speak with the front desk, press 0.",
    "For morning appointments, press 1. For afternoon appointments, press 2.",
    "To confirm, press 1. To start over, press star.",
  ];
  withTree({ callFixes: true }, (box) => {
    seconds(box, 120, (second) => {
      const step = Math.floor(second / 20);
      if (second % 20 === 1) box.say(menus[step]);
      if (second % 20 === 3) box.press(menus[step].includes("press 0") ? "0" : "1");
    });
    assert.deepEqual(deadEvents(box), []);
    assert.ok(!box.hangups.includes("dead_recording"));
  });
});

test("3: on, a menu answered by a key, then a silent transfer, is waited on, not hung up at 10 s", () => {
  withTree({ callFixes: true }, (box) => {
    box.loud(3_000);
    box.say("For appointments, select one. For billing, select two.");
    box.quiet(500);
    box.press("1");
    box.quiet(12_000);
    assert.deepEqual(box.hangups, [], "the key is progress");
    box.loud(30_000);
    assert.deepEqual(deadEvents(box), []);
  });
});

test("3: on, transfer, 'one moment', and 'can you hold' words then 11 s of quiet before ringing are a hold, not a dead recording", () => {
  for (const line of ["Your call is being transferred.", "Transferring you now.", "Connecting you to the front desk.", "One moment please.", "Doctor Smith's office, can you hold please?"]) {
    withTree({ callFixes: true }, (box) => {
      box.loud(2_000);
      box.say(line);
      box.quiet(11_000);
      box.loud(20_000);
      assert.deepEqual(deadEvents(box), [], line);
    });
  }
});

test("3: on, hold music with a promo every 25 s and a hold message every 90 s never hangs up, for 20 minutes", () => {
  withTree({ callFixes: true }, (box) => {
    box.loud(3_000);
    box.say("Please hold, your call is important to us.");
    seconds(box, 1_200, (second) => {
      if (second % 25 === 24) box.say(PROMO);
      if (second % 90 === 89) box.say("Your call is important to us. Please continue to hold.");
    });
    assert.deepEqual(box.hangups, []);
    assert.deepEqual(deadEvents(box), []);
  });
});

test("3: on, soft hold music under the voice level, and a silent queue's messages every minute, never hang up", () => {
  withTree({ callFixes: true }, (box) => {
    box.loud(2_000);
    box.say("Please hold.");
    seconds(box, 600, () => {}, SOFT_20MS);
    assert.deepEqual(box.hangups, []);
  });
  withTree({ callFixes: true }, (box) => {
    box.loud(2_000);
    box.say("Thank you for holding, a representative will be with you shortly.");
    seconds(box, 600, (second) => {
      if (second % 60 === 59) box.say("Thank you for holding, a representative will be with you shortly.");
    }, null);
    assert.deepEqual(box.hangups, []);
  });
});

test("3: on, a hold that goes silent for 5 minutes, with nothing at all on the line, hangs up as quiet_on_hold", () => {
  withTree({ callFixes: true }, (box) => {
    box.loud(2_000);
    box.say("Doctor Smith's office, please hold.");
    box.quiet(DEAD_HOLD_QUIET_MS - 2_000);
    assert.deepEqual(box.hangups, []);
    box.quiet(4_000);
    assert.deepEqual(box.hangups, ["dead_recording"]);
    assert.match(deadEvents(box)[0], /^reason=quiet_on_hold /);
    assert.deepEqual(box.system, [deadRecordingLine("quiet_on_hold")]);
  });
});

test("3: on, music with no words at all never hangs up", () => {
  withTree({ callFixes: true }, (box) => {
    seconds(box, 600, () => {});
    assert.deepEqual(box.hangups, []);
  });
});

test("3: on, a line with nothing on it at all hangs up at 45 s as dead air", () => {
  withTree({ callFixes: true }, (box) => {
    box.quiet(DEAD_RECORDING_NO_PROMPT_MS - 1_000);
    assert.deepEqual(box.hangups, []);
    box.quiet(2_000);
    assert.deepEqual(box.hangups, ["dead_recording"]);
    assert.match(deadEvents(box)[0], /^reason=dead_air /);
  });
});

test("3: on, once a person picks up, the watch rests; a queue they put Bob in after is a hold, promos and all", () => {
  withTree({ callFixes: true }, (box) => {
    box.loud(2_000);
    box.say("Hi, this is Dana, how can I help you?");
    box.quiet(120_000);
    assert.deepEqual(deadEvents(box), []);
    assert.ok(!box.hangups.includes("dead_recording"), box.hangups.join());
  });
  withTree({ callFixes: true }, (box) => {
    box.loud(2_000);
    box.say("Hi, this is Dana, how can I help you?");
    box.quiet(3_000);
    box.say("All of our representatives are currently assisting other callers. Your call will be answered in the order it was received.");
    seconds(box, 600, (second) => {
      if (second % 25 === 24) box.say(PROMO);
    });
    assert.deepEqual(deadEvents(box), []);
  });
});

test("3: on, a call that is not a phone tree, or a phone tree's transfer fallback, has no watch", () => {
  withTree({ callFixes: true, phoneTree: false }, (box) => {
    box.quiet(120_000);
    assert.deepEqual(deadEvents(box), []);
    assert.ok(!box.hangups.includes("dead_recording"));
  });
  // A transfer that failed comes back to a person on the line.
  withTree({ callFixes: true, mode: "transfer_fallback" }, (box) => {
    box.loud(2_000);
    box.say("Oh okay, no worries.");
    box.quiet(60_000);
    assert.deepEqual(deadEvents(box), []);
  });
});

// The service: whose hangup it is, and what the call's result says.

test("3: a dead recording's hangup is the assistant's, and its result says what happened, not that they said something", () => {
  assert.equal(hangupParty("dead_recording"), "assistant");
  const summary = fallbackPersonalSummary({
    goal: "Ask whether they have an appointment Saturday morning.",
    lines: [{ speaker: "lead", text: ACME }],
    hangupReason: "dead_recording",
  });
  assert.equal(summary.result, "not_achieved");
  assert.equal(summary.summary, `Reached a recording: "${ACME}" No menu, hold, or person came, so the assistant hung up.`);
  assert.equal(summary.nextSteps, "Check the number, or try again during business hours.");
  const silent = fallbackPersonalSummary({ goal: null, lines: [], hangupReason: "dead_recording" });
  assert.equal(silent.summary, "Reached a line with no recording, menu, hold, or person, so the assistant hung up.");
});

test("3: through the media stream, BOB_CALL_FIXES_ENABLED hangs a phone tree up on a dead recording and records why; off, it does not", async () => {
  for (const on of [false, true]) {
    const box = harness({ env: testEnv(on ? { BOB_CALL_FIXES_ENABLED: "true" } : {}) });
    try {
      const placed = await box.calls.placePersonal({
        to: "+18005550299",
        recipient: "Acme Dental",
        on_behalf_of: "Sam",
        goal: "Ask whether they have an appointment Saturday morning.",
        call_mode: "phone_tree",
        voicemail_behavior: "end",
      });
      assert.equal(placed.httpStatus, 201);
      const id = placed.body.id as string;
      mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
      const stream = openStream(box, id);
      try {
        mock.timers.tick(1_000);
        for (let at = 0; at < 6_000; at += 20) {
          stream.twilio({ event: "media", media: { payload: LOUD_20MS, track: "inbound" } });
          mock.timers.tick(20);
        }
        stream.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: "rec-1", transcript: ACME });
        mock.timers.tick(30_000);
      } finally {
        stream.close();
        mock.timers.reset();
      }
      const events = box.store.listEvents(id).map((event) => `${event.type} ${event.detail ?? ""}`);
      const call = box.store.getCall(id);
      if (on) {
        assert.ok(events.some((event) => /^dead_recording reason=recording_then_quiet /.test(event)), events.join("\n"));
        assert.ok(events.includes("hangup dead_recording"), events.join("\n"));
        assert.equal(call?.hangupReason, "assistant");
        assert.equal(call?.outcome, "not_achieved");
        assert.ok(box.store.listTranscript(id).some((line) => line.speaker === "system" && line.text === deadRecordingLine("recording_then_quiet")));
      } else {
        assert.ok(!events.some((event) => event.startsWith("dead_recording")), events.join("\n"));
        assert.ok(!events.includes("hangup dead_recording"));
      }
    } finally {
      box.store.close();
    }
  }
});

test("PHONE_TREE_PREFIX_GROWTH_ENABLED is on only for the exact string true, .env.example ships it off, and startup says which", () => {
  const name = "PHONE_TREE_PREFIX_GROWTH_ENABLED";
  assert.equal(testEnv()[name], false);
  assert.equal(testEnv({ [name]: "true" })[name], true);
  for (const value of ["", "TRUE", "True", "1", "yes", "on", " true", "true ", "false"]) {
    assert.equal(testEnv({ [name]: value })[name], false, JSON.stringify(value));
  }
  // .env.example stays minimal; PHONE_TREE_PREFIX_GROWTH_ENABLED defaults to false when unset.
  assert.equal(phoneTreePrefixGrowthLine(testEnv()), "phone tree prefix growth off");
  assert.equal(phoneTreePrefixGrowthLine(testEnv({ [name]: "true" })), "phone tree prefix growth on: its watch needs BOB_CALL_FIXES_ENABLED=true");
  assert.equal(
    phoneTreePrefixGrowthLine(testEnv({ [name]: "true", BOB_CALL_FIXES_ENABLED: "true" })),
    "phone tree prefix growth on",
  );
});
