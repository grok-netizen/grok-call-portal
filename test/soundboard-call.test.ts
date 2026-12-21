import assert from "node:assert/strict";
import test from "node:test";
import { CallSoundboard, CATCH_UP_MIN_MS, type SessionFacts, type SoundboardHost, type SoundboardState } from "../src/soundboard/call.js";
import type { SoundboardClip } from "../src/soundboard/clips.js";
import type { SoundboardBlock } from "../src/soundboard/gate.js";
import { OPENING_CUT_MARGIN_MS } from "../src/soundboard/wire.js";
import { mulawDecodeSample, mulawEncodeSample } from "../src/voice/beep.js";
import { quietLog } from "./helpers.js";

/** A host with a hand-turned clock and timers, recording everything the soundboard sends. */
function rig() {
  const sent: { event: string; name?: string; bytes?: number }[] = [];
  const timers: { fn: () => void; ms: number; next: number; cancelled: boolean }[] = [];
  const xai: Record<string, unknown>[] = [];
  const events: { type: string; detail: string }[] = [];
  const states: SoundboardState[] = [];
  let now = 0;
  let block: SoundboardBlock | null = null;
  let ownerTalking = false;
  const echo = { noted: 0, cleared: 0 };
  /** `held` is what went to the owner's own tab, in order: the clip frames and the clears. */
  const portal = { taps: 0, cleared: 0, held: [] as ({ kind: "clip"; bytes: Buffer } | { kind: "clip_clear" })[] };
  const host: SoundboardHost = {
    block: () => block,
    send: (payload) => {
      const message = JSON.parse(payload) as { event: string; mark?: { name: string }; media?: { payload: string } };
      sent.push({
        event: message.event,
        name: message.mark?.name,
        bytes: message.media ? Buffer.from(message.media.payload, "base64").length : undefined,
      });
    },
    streamSid: () => "MZ1",
    noteOutbound: () => {
      echo.noted += 1;
    },
    noteCleared: () => {
      echo.cleared += 1;
    },
    tap: () => {
      portal.taps += 1;
    },
    tapCleared: () => {
      portal.cleared += 1;
    },
    clipTap: (payload) => {
      portal.held.push({ kind: "clip", bytes: Buffer.from(payload, "base64") });
    },
    clipCleared: () => {
      portal.held.push({ kind: "clip_clear" });
    },
    xai: (body) => xai.push(body),
    xaiReady: () => true,
    assistantBusy: () => false,
    ownerTalking: () => ownerTalking,
    event: (type, detail) => events.push({ type, detail }),
  };
  const board = new CallSoundboard({
    callId: "c1",
    log: quietLog(),
    clock: () => now,
    every: (fn, ms) => {
      const timer = { fn, ms, next: now + ms, cancelled: false };
      timers.push(timer);
      return {
        cancel: () => {
          timer.cancelled = true;
        },
      };
    },
    notify: (state) => states.push(state),
    capped: () => false,
    onClose: () => {},
  }).attach(host);
  return {
    board,
    sent,
    xai,
    events,
    states,
    echo,
    portal,
    get now() {
      return now;
    },
    setBlock(value: SoundboardBlock | null) {
      block = value;
    },
    setOwnerTalking(value: boolean) {
      ownerTalking = value;
    },
    /** Moves the clock in 1 ms steps, firing the timers that come due. */
    advance(ms: number) {
      for (let i = 0; i < ms; i += 1) {
        now += 1;
        for (const timer of [...timers]) {
          if (timer.cancelled || timer.next > now) continue;
          timer.next += timer.ms;
          timer.fn();
        }
      }
    },
  };
}

function clip(ms: number, value = 4000): SoundboardClip {
  return { id: "fah", label: "FAH", emoji: "😱", durationMs: ms, samples: new Int16Array(ms * 8).fill(value) };
}

const chunk = (ms: number) => Buffer.alloc(ms * 8, 0x55).toString("base64");

test("idle, every chunk, mic frame, and mark goes straight to Twilio as the session sends it", () => {
  const r = rig();
  assert.equal(r.board.assistant(chunk(100), false), false);
  assert.equal(r.board.owner(chunk(20)), false);
  assert.equal(r.board.mark("pb-1"), false);
  r.board.cleared();
  r.advance(1_000);
  assert.deepEqual(r.sent, [], "the session sends those itself; the soundboard sends nothing");
  assert.equal(r.echo.noted, 0);
});

test("while a clip plays, assistant marks go out right after the frame with their audio's last byte, in order", () => {
  const r = rig();
  const start = r.sent.length;
  r.board.play(clip(2_000));
  // 250 ms of assistant audio with a progress mark every 100 ms and the turn mark at its end.
  for (let i = 1; i <= 5; i += 1) {
    assert.equal(r.board.assistant(chunk(50), false), true);
    if (i % 2 === 0) assert.equal(r.board.mark(`pb-${i / 2}`), true);
  }
  assert.equal(r.board.mark("turn-1"), true);
  r.advance(600);
  const out = r.sent.slice(start);
  const order = out.map((item) => (item.event === "mark" ? item.name : "f"));
  // The mix already had 100 ms (5 frames) out before the assistant audio arrived.
  const framesBefore = (name: string) => order.slice(0, order.indexOf(name)).filter((item) => item === "f").length;
  assert.equal(framesBefore("pb-1"), 5 + 5, "100 ms of assistant audio is 5 frames, after the 5 already out");
  assert.equal(framesBefore("pb-2"), 5 + 10);
  assert.equal(framesBefore("turn-1"), 5 + 13, "250 ms ends inside the 13th frame");
  assert.ok(out.every((item) => item.event !== "media" || item.bytes === 160));
});

test("a mark with no assistant audio ahead of it is not held back, even mid-clip", () => {
  const r = rig();
  r.board.play(clip(1_000));
  assert.equal(r.board.mark("turn-3"), false, "the session sends it now");
});

test("a clip that starts while Twilio holds the assistant's reply clears it and replays it under the clip", () => {
  const r = rig();
  for (let i = 0; i < 20; i += 1) r.board.assistant(chunk(100), false);
  r.board.mark("pb-1");
  r.board.assistant(chunk(100), false);
  r.board.mark("turn-1");
  r.advance(500);
  r.board.play(clip(600));
  assert.equal(r.sent[0]?.event, "clear");
  assert.equal(r.echo.cleared, 1);
  assert.equal(r.portal.cleared, 1);
  // The early echoes the clear brings back are the session's to ignore, once each.
  assert.equal(r.board.markEcho("pb-1"), true);
  assert.equal(r.board.markEcho("turn-1"), true);
  r.advance(3_000);
  const names = r.sent.filter((item) => item.event === "mark").map((item) => item.name);
  assert.deepEqual(names, ["pb-1", "turn-1"], "sent again after their audio");
  const frames = r.sent.filter((item) => item.event === "media").length;
  // 2.1 s were sent, 0.5 s had played, and 40 ms play again.
  assert.equal(frames * 20, 2_100 - 500 + 40);
  // The real echoes, after the audio, count.
  assert.equal(r.board.markEcho("pb-1"), false);
  assert.equal(r.board.markEcho("turn-1"), false);
});

test("an early echo that never comes does not eat the real one later", () => {
  const r = rig();
  for (let i = 0; i < 10; i += 1) r.board.assistant(chunk(100), false);
  r.board.mark("pb-7");
  r.board.assistant(chunk(100), false);
  r.board.play(clip(300));
  r.advance(2_000);
  assert.equal(r.board.markEcho("pb-7"), false);
});

test("the reply is left where it is when moving it would replay a protected line, the owner's mic, or the drain or transfer mark", () => {
  const cases: [string, (r: ReturnType<typeof rig>) => void][] = [
    ["protected", (r) => r.board.assistant(chunk(1_000), true)],
    [
      "drain",
      (r) => {
        r.board.assistant(chunk(1_000), false);
        r.board.mark("drain");
      },
    ],
    [
      "transfer",
      (r) => {
        r.board.assistant(chunk(1_000), false);
        r.board.mark("transfer");
      },
    ],
    [
      "mic",
      (r) => {
        r.board.assistant(chunk(1_000), false);
        r.board.owner(chunk(20));
      },
    ],
  ];
  for (const [name, setup] of cases) {
    const r = rig();
    setup(r);
    r.board.play(clip(300));
    assert.equal(r.sent.some((item) => item.event === "clear"), false, name);
    // The clip waits its turn behind the queued audio instead.
    assert.equal(r.sent.length, 0, name);
    r.advance(1_000);
    assert.ok(r.sent.some((item) => item.event === "media"), `${name}: then it plays`);
  }
});

test(`under ${CATCH_UP_MIN_MS} ms queued, the clip just goes after it`, () => {
  const r = rig();
  r.board.assistant(chunk(200), false);
  r.board.play(clip(300));
  assert.equal(r.sent.some((item) => item.event === "clear"), false);
  assert.equal(r.sent.filter((item) => item.event === "media").length, 0, "Twilio already holds 200 ms: the lead is full");
});

test("a blocked state fades the clip out on the next frame, and it reports blocked", () => {
  const r = rig();
  r.board.play(clip(1_000));
  r.advance(200);
  r.setBlock("ending");
  r.advance(300);
  const detail = JSON.parse(r.events.find((event) => event.type === "soundboard_play")?.detail ?? "{}") as { endedBy?: string; playedMs?: number };
  assert.equal(detail.endedBy, "blocked");
  assert.ok((detail.playedMs ?? 0) >= 200 && (detail.playedMs ?? 0) < 400);
  assert.deepEqual(r.states.at(-1), { allowed: false, reason: "ending", playing: null });
});

test("every mixed frame goes through the echo guard and to portal listen", () => {
  const r = rig();
  r.board.play(clip(400));
  r.advance(1_000);
  const frames = r.sent.filter((item) => item.event === "media").length;
  assert.equal(frames, 20);
  assert.equal(r.echo.noted, frames);
  assert.equal(r.portal.taps, frames);
});

test("while the owner holds the call, the owner's own tab also gets each mixed frame's clip, alone, and before or after the hold it does not", () => {
  const r = rig();
  const clips = () => r.portal.held.flatMap((item) => (item.kind === "clip" ? [item.bytes] : []));
  r.board.play(clip(400));
  r.advance(1_000);
  assert.equal(r.portal.taps, 20);
  assert.equal(clips().length, 0, "no one holds the call");
  r.setOwnerTalking(true);
  r.board.play(clip(1_000));
  // Assistant audio in the mix goes to the assistant's channel, never into the clip's.
  r.board.assistant(chunk(100), false);
  r.advance(500);
  const held = clips().length;
  assert.equal(held, 30);
  assert.equal(r.portal.taps, 20 + held, "one clip frame for each mixed frame");
  for (const frame of clips()) {
    assert.equal(frame.length, 160);
    assert.ok(frame.every((byte) => byte === mulawEncodeSample(4000)), "the clip alone");
  }
  r.setOwnerTalking(false);
  r.advance(1_000);
  assert.equal(clips().length, held, "handed back: the rest of the clip goes only to the assistant's channel");
  assert.equal(r.portal.taps, 70);
  assert.equal(r.portal.held.some((item) => item.kind === "clip_clear"), false);
});

test("a Stop while the owner holds the call tells the owner's tab to drop the clip, right after the frame that fades it out", () => {
  const r = rig();
  r.setOwnerTalking(true);
  r.board.play(clip(1_000));
  r.advance(200);
  assert.equal(r.board.stop(), true);
  r.advance(200);
  const clears = r.portal.held.filter((item) => item.kind === "clip_clear").length;
  assert.equal(clears, 1);
  const at = r.portal.held.findIndex((item) => item.kind === "clip_clear");
  const fade = r.portal.held[at - 1];
  assert.ok(fade?.kind === "clip");
  // 4000 is 4092 in mu-law. Half way through the 15 ms raised cosine it is about 1950, 1980 in mu-law.
  const samples = [...fade.bytes].map((byte) => mulawDecodeSample(byte));
  assert.equal(samples[0], 4092, "the fade starts at the clip's level");
  assert.equal(samples[60], 1980, "half way down at 7.5 ms");
  assert.ok(samples.every((value, i) => i === 0 || value <= samples[i - 1]), "only ever going down");
  assert.deepEqual(samples.slice(120), new Array(40).fill(0), "15 ms of fade, then nothing");
  // Nothing of the clip comes after the clear, so the owner's tab has all of it to drop.
  assert.ok(r.portal.held.slice(at + 1).every((item) => item.kind === "clip" && item.bytes.every((byte) => byte === 0xff)));
});

test("The owner's tab is not told to drop a clip that ends on its own, is replaced, or is stopped while no one holds the call", () => {
  const r = rig();
  r.setOwnerTalking(true);
  r.board.play(clip(300));
  r.advance(600);
  r.board.play(clip(1_000));
  r.advance(100);
  r.board.play(clip(300));
  r.advance(600);
  r.setOwnerTalking(false);
  r.board.play(clip(1_000));
  r.advance(100);
  assert.equal(r.board.stop(), true);
  r.advance(200);
  const endings = r.events.map((event) => (JSON.parse(event.detail) as { endedBy: string }).endedBy);
  assert.deepEqual(endings, ["done", "replaced", "done", "stop"]);
  assert.equal(r.portal.held.some((item) => item.kind === "clip_clear"), false);
});

test("handing back stops waiting for the owner's mic at once", () => {
  const r = rig();
  r.setOwnerTalking(true);
  r.board.owner(chunk(20));
  r.board.play(clip(1_000));
  assert.equal(r.sent.length, 0, "The owner is live: the mix waits for the owner's next frame");
  r.setOwnerTalking(false);
  r.advance(20);
  assert.ok(r.sent.filter((item) => item.event === "media").length >= 4, "the clip fills the lead again");
});

test("closing mid-clip ends it as call_end and tells the page", () => {
  const r = rig();
  r.board.play(clip(1_000));
  r.advance(100);
  r.board.close();
  const detail = JSON.parse(r.events[0]?.detail ?? "{}") as { endedBy?: string };
  assert.equal(detail.endedBy, "call_end");
  assert.deepEqual(r.states.at(-1), { allowed: false, reason: "ending", playing: null });
  assert.equal(r.board.assistant(chunk(100), false), false, "after the call, nothing is taken");
});

/** A live call whose disclosure was sent: only the ledger decides whether it has been heard. */
const LIVE: SessionFacts = {
  answered: true,
  mode: "live",
  amdPending: false,
  machinePending: false,
  screening: false,
  phoneTree: false,
  transfer: false,
  transferArmed: false,
  ending: false,
  disclosureSent: true,
  openingPlaying: false,
};

test("a clear that cuts the opening short keeps the soundboard shut until a new opening plays in full", () => {
  const r = rig();
  r.board.assistant(chunk(1_000), true, true);
  assert.equal(r.board.gateFor(LIVE), "disclosure");
  r.advance(400);
  r.board.cleared();
  assert.equal(r.board.gateFor(LIVE), "disclosure_cut");
  // A late chunk of the same opening, after the clear, is not a new one.
  r.board.assistant(chunk(100), true, true);
  r.advance(3_000);
  assert.equal(r.board.gateFor(LIVE), "disclosure_cut");
  // The reply after it, then a new opening, played to its end.
  r.board.assistant(chunk(100), false);
  r.board.assistant(chunk(1_000), true, true);
  assert.equal(r.board.gateFor(LIVE), "disclosure");
  r.advance(1_600);
  assert.equal(r.board.gateFor(LIVE), null);
  // Heard in full: a clear afterwards changes nothing.
  r.board.assistant(chunk(500), true);
  r.board.cleared();
  assert.equal(r.board.gateFor(LIVE), null);
});

test(`a clear more than ${OPENING_CUT_MARGIN_MS} ms after the opening's last byte does not count as cutting it`, () => {
  const r = rig();
  r.board.assistant(chunk(1_000), true, true);
  r.board.mark("turn-1");
  r.advance(1_000 + OPENING_CUT_MARGIN_MS + 1);
  assert.equal(r.board.gateFor(LIVE), "disclosure", "the mark after it is still out");
  r.board.cleared();
  assert.equal(r.board.gateFor(LIVE), null);

  const early = rig();
  early.board.assistant(chunk(1_000), true, true);
  early.advance(1_000 + OPENING_CUT_MARGIN_MS - 1);
  early.board.cleared();
  assert.equal(early.board.gateFor(LIVE), "disclosure_cut");
});

test("callee speech heard while idle still ducks a clip tapped right after it, and not one tapped later", () => {
  const ducked = (gapMs: number) => {
    const r = rig();
    r.board.calleeSpeech();
    r.advance(gapMs);
    r.board.play(clip(300));
    r.advance(600);
    const detail = JSON.parse(r.events.find((event) => event.type === "soundboard_play")?.detail ?? "{}") as { ducked?: boolean };
    return detail.ducked;
  };
  assert.equal(ducked(100), true);
  assert.equal(ducked(1_000), false);
});
