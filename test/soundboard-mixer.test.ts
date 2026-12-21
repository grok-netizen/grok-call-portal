import assert from "node:assert/strict";
import test from "node:test";
import { mulawDecodeSample, mulawEncodeSample } from "../src/voice/beep.js";
import {
  CLIP_FADE_MS,
  CLIP_TAIL_MS,
  DUCK_ATTACK_MS,
  DUCK_HOLD_MS,
  DUCK_RELEASE_MS,
  MAX_LEAD_MS,
  MIX_FRAME_MS,
  SoftLimiter,
  SoundMixer,
  TARGET_LEAD_MS,
  type ClipEnd,
  type MixedFrame,
  type MixPull,
} from "../src/soundboard/mixer.js";

const CEILING = 32768 * 10 ** (-1 / 20);
const KNEE = 32768 * 10 ** (-6 / 20);

function sine(amplitude: number, hz: number, ms: number): Int16Array {
  const out = new Int16Array((ms * 8000) / 1000);
  for (let i = 0; i < out.length; i += 1) out[i] = Math.round(amplitude * Math.sin((2 * Math.PI * hz * i) / 8000));
  return out;
}

function level(value: number, ms: number): Int16Array {
  return new Int16Array((ms * 8000) / 1000).fill(value);
}

function mulaw(samples: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) out[i] = mulawEncodeSample(samples[i]);
  return out;
}

function decoded(frames: MixedFrame[], which: "wire" | "tap" | "clip" = "wire"): number[] {
  return frames.flatMap((frame) => [...frame[which]].map((byte) => mulawDecodeSample(byte)));
}

function rms(samples: number[]): number {
  return Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / Math.max(1, samples.length));
}

/** Twilio's side, by the send clock: when it runs out of what was sent. */
class FakeWire {
  end = 0;
  frames: MixedFrame[] = [];
  marks: string[] = [];
  /** The lead right after each pull. */
  leads: number[] = [];

  pull(mixer: SoundMixer, now: number): MixPull {
    const out = mixer.pull(now, Math.max(now, this.end));
    for (const frame of out.frames) {
      this.end = Math.max(now, this.end) + MIX_FRAME_MS;
      this.frames.push(frame);
      this.marks.push(...frame.marks);
    }
    this.leads.push(Math.max(0, this.end - now));
    return out;
  }
}

/** Pulls every `step` ms from `from` up to `to`, and returns everything that came out. */
function run(mixer: SoundMixer, wire: FakeWire, from: number, to: number, step = MIX_FRAME_MS, each?: (now: number) => void): MixPull {
  const all: MixPull = { frames: [], started: [], ended: [] };
  for (let now = from; now <= to; now += step) {
    each?.(now);
    const out = wire.pull(mixer, now);
    all.frames.push(...out.frames);
    all.started.push(...out.started);
    all.ended.push(...out.ended);
  }
  return all;
}

test("the limiter leaves a sum under -6 dBFS alone, rounds louder ones off smoothly, and never reaches -1 dBFS", () => {
  const limiter = new SoftLimiter();
  for (const sample of [0, 1000, -8000, 16000]) assert.equal(SoftLimiter.apply(sample, limiter.gain(sample)), sample);
  let previous = -1;
  for (let input = 0; input <= 4 * 32768; input += 64) {
    const out = SoftLimiter.apply(input, 1);
    assert.ok(out < CEILING, `${input} -> ${out}`);
    // Up to twice full scale it keeps rising: no flat top, so no hard clip. Past that, tanh is within a
    // float's precision of its ceiling, far under one 16-bit step.
    if (input <= 2 * 32768) assert.ok(out > previous, `strictly rising at ${input}`);
    else assert.ok(out >= previous && CEILING - out < 3, `never falls, and sits a step under -1 dBFS, at ${input}`);
    previous = out;
  }
  // A long loud stretch settles under the knee's curve, with the gain smoothing it.
  const loud = new SoftLimiter();
  let last = 0;
  for (let i = 0; i < 4000; i += 1) {
    const sample = 60000 * Math.sin((2 * Math.PI * 300 * i) / 8000);
    last = Math.max(last, Math.abs(SoftLimiter.apply(sample, loud.gain(sample))));
  }
  assert.ok(last < CEILING);
});

test("the mix never goes past the int16 range or the -1 dBFS ceiling, even with all three sources at full scale", () => {
  const mixer = new SoundMixer();
  const wire = new FakeWire();
  mixer.play({ id: "loud", samples: level(16000, 2000) });
  mixer.pushAssistant(mulaw(sine(32000, 440, 2000)));
  for (let at = 0; at < 2000; at += 20) mixer.pushOwner(mulaw(sine(32000, 700, 20)), 0);
  const out = run(mixer, wire, 0, 3000, 20, (now) => mixer.pushOwner(mulaw(sine(32000, 700, 20)), now));
  const samples = [...decoded(out.frames), ...decoded(out.frames, "tap"), ...decoded(out.frames, "clip")];
  assert.ok(samples.length > 8000);
  for (const sample of samples) {
    assert.ok(sample >= -32768 && sample <= 32767);
    // mu-law rounds toward zero, so a decoded sample is never above what the limiter let out.
    assert.ok(Math.abs(sample) < CEILING, String(sample));
  }
});

test("assistant audio under the knee goes through the mix byte for byte", () => {
  const mixer = new SoundMixer();
  const wire = new FakeWire();
  const speech = mulaw(sine(9000, 220, 400));
  mixer.play({ id: "quiet", samples: new Int16Array(8000) });
  mixer.pushAssistant(speech);
  const out = run(mixer, wire, 0, 1000);
  const sent = Buffer.concat(out.frames.map((frame) => Buffer.from(frame.wire))).subarray(0, speech.length);
  assert.deepEqual([...sent], [...speech]);
});

test("pacing: about 100 ms of lead, one 20 ms frame a tick, a late tick catches up, and never more than 200 ms ahead", () => {
  const mixer = new SoundMixer();
  const wire = new FakeWire();
  mixer.play({ id: "long", samples: sine(8000, 300, 4000) });
  const first = wire.pull(mixer, 0);
  assert.equal(first.frames.length, TARGET_LEAD_MS / MIX_FRAME_MS);
  const counts: number[] = [];
  for (let now = 20; now <= 400; now += 20) counts.push(wire.pull(mixer, now).frames.length);
  assert.deepEqual(new Set(counts), new Set([1]));
  // The timer fired 70 ms late: the lead is rebuilt from the clock, not from a tick count.
  const late = wire.pull(mixer, 470);
  assert.equal(late.frames.length, 4);
  assert.ok(wire.end - 470 >= TARGET_LEAD_MS);
  // A server stall longer than the lead: Twilio ran dry, and the mix starts over at the target.
  const stalled = wire.pull(mixer, 1200);
  assert.equal(stalled.frames.length, TARGET_LEAD_MS / MIX_FRAME_MS);
  // A burst of the owner's mic is worked off, but only up to the 200 ms cap.
  for (let i = 0; i < 10; i += 1) mixer.pushOwner(mulaw(sine(4000, 500, 20)), 1220);
  wire.pull(mixer, 1220);
  assert.ok(Math.max(...wire.leads) <= MAX_LEAD_MS, `lead ${Math.max(...wire.leads)}`);
  assert.equal(wire.end - 1220, MAX_LEAD_MS);
});

test("a mark goes out right after the frame that carries its chunk's last sample", () => {
  const mixer = new SoundMixer();
  const wire = new FakeWire();
  mixer.play({ id: "bed", samples: new Int16Array(8000) });
  mixer.pushAssistant(new Uint8Array(250).fill(0x55));
  assert.equal(mixer.pushMark("pb-1"), true);
  mixer.pushAssistant(new Uint8Array(100).fill(0x56));
  assert.equal(mixer.pushMark("turn-1"), true);
  const out = run(mixer, wire, 0, 200);
  // 250 bytes end inside the second frame; the 100 after them end inside the third.
  assert.deepEqual(out.frames.slice(0, 5).map((frame) => frame.marks), [[], ["pb-1"], ["turn-1"], [], []]);
  assert.equal(out.frames[2].wire[29], 0x56);
  assert.equal(out.frames[2].wire[30], 0xff);
  // The last 30 bytes waited for more assistant audio while Twilio had a frame to spare, then went out padded.
  assert.equal(wire.leads[0], 40);
});

test("a reply that ends on a partial frame mid-clip leaves no gap, even when the timer fires a little late", () => {
  for (const late of [3, 9, 15]) {
    for (const phase of [0, 1]) {
      const mixer = new SoundMixer();
      const wire = new FakeWire();
      mixer.play({ id: "bed", samples: level(3000, 2000) });
      // 230 ms: eleven frames and a half.
      mixer.pushAssistant(new Uint8Array(8 * 230).fill(0x40));
      let gap = 0;
      for (let tick = 0; tick < 75; tick += 1) {
        const now = tick * MIX_FRAME_MS + (tick % 2 === phase ? late : 0);
        if (tick > 0) gap = Math.max(gap, now - wire.end);
        wire.pull(mixer, now);
      }
      assert.ok(gap <= 0, `ticks ${late} ms late: Twilio ran dry for ${gap} ms`);
    }
  }
});

test("a mark with nothing queued ahead of it is not held", () => {
  const mixer = new SoundMixer();
  mixer.play({ id: "bed", samples: new Int16Array(800) });
  assert.equal(mixer.pushMark("turn-2"), false);
});

test("Stop, a replacement, or a blocked state fades the clip out in 15 ms, with no click", () => {
  for (const reason of ["stop", "blocked"] as const) {
    const mixer = new SoundMixer();
    const wire = new FakeWire();
    mixer.play({ id: "tone", samples: level(12000, 2000) });
    run(mixer, wire, 0, 200);
    mixer.stopClip(reason);
    const out = run(mixer, wire, 220, 600);
    assert.deepEqual(out.ended.map((end) => end.endedBy), [reason]);
    const samples = decoded(wire.frames);
    let jump = 0;
    for (let i = 1; i < samples.length; i += 1) jump = Math.max(jump, Math.abs(samples[i] - samples[i - 1]));
    // A cut from 12000 to silence would be a 12000 step. The raised cosine is about 160 a sample, plus mu-law's step.
    assert.ok(jump < 1200, `largest step ${jump}`);
    const fadeStart = samples.findIndex((value, i) => i > 0 && value < 11000);
    const silent = samples.findIndex((value, i) => i > fadeStart && value === 0);
    assert.ok(silent - fadeStart <= (CLIP_FADE_MS * 8000) / 1000 + 1, `faded over ${silent - fadeStart} samples`);
    assert.ok(out.ended[0].playedMs >= 200 && out.ended[0].playedMs < 400);
  }
});

test("a new clip replaces the playing one, which fades out under it", () => {
  const mixer = new SoundMixer();
  const wire = new FakeWire();
  const first = mixer.play({ id: "first", samples: level(9000, 2000) });
  run(mixer, wire, 0, 100);
  const second = mixer.play({ id: "second", samples: level(-9000, 300) });
  assert.equal(mixer.playing(), "second");
  const out = run(mixer, wire, 120, 1000);
  assert.deepEqual(
    out.ended.map((end) => [end.playId, end.clipId, end.endedBy]),
    [
      [first, "first", "replaced"],
      [second, "second", "done"],
    ],
  );
  const samples = decoded(wire.frames);
  let jump = 0;
  for (let i = 1; i < samples.length; i += 1) jump = Math.max(jump, Math.abs(samples[i] - samples[i - 1]));
  // The new clip has no baked fade here, so its own first sample is the only step.
  assert.ok(jump <= 9300, `largest step ${jump}`);
  assert.equal(out.ended[1].playedMs, 300);
});

test("the callee's speech ducks the clip by 10 dB over 30 ms, and it comes back 300 ms after they stop", () => {
  const mixer = new SoundMixer();
  const wire = new FakeWire();
  mixer.play({ id: "tone", samples: sine(8000, 400, 4000) });
  run(mixer, wire, 0, 400);
  const before = rms(decoded(wire.frames.slice(-5), "tap"));
  const at = wire.frames.length;
  run(mixer, wire, 420, 1000, 20, (now) => mixer.speech(now));
  const during = wire.frames.slice(at);
  // Skip the 30 ms attack, then measure.
  const settled = rms(decoded(during.slice(Math.ceil(DUCK_ATTACK_MS / 20) + 1), "tap"));
  const depth = 20 * Math.log10(settled / before);
  assert.ok(Math.abs(depth + 10) <= 0.5, `ducked ${depth.toFixed(2)} dB`);
  const released = wire.frames.length;
  run(mixer, wire, 1020, 1020 + DUCK_HOLD_MS + DUCK_RELEASE_MS + 200);
  const back = rms(decoded(wire.frames.slice(-5), "tap"));
  assert.ok(Math.abs(20 * Math.log10(back / before)) <= 0.5, "full level again");
  const held = rms(decoded(wire.frames.slice(released, released + Math.floor(DUCK_HOLD_MS / 20) - 6), "tap"));
  assert.ok(Math.abs(20 * Math.log10(held / before) + 10) <= 0.5, "still ducked through the hold");
  mixer.stopClip("stop");
  const out = run(mixer, wire, 1700, 1900);
  assert.equal(out.ended[0].ducked, true);
});

test("a duck from speech near the end of one clip does not carry into the next, but speech just before a clip still ducks it", () => {
  const mixer = new SoundMixer();
  const wire = new FakeWire();
  mixer.play({ id: "first", samples: level(6000, 200) });
  run(mixer, wire, 0, 140, 20, (now) => mixer.speech(now));
  run(mixer, wire, 160, 600);
  // Idle between clips, as the call's soundboard is, then a clip a minute later.
  mixer.reset();
  const later = 60_000;
  mixer.play({ id: "second", samples: level(6000, 400) });
  const out = run(mixer, wire, later, later + 600);
  const peak = Math.max(...decoded(out.frames.slice(0, 1)).map(Math.abs));
  assert.ok(peak > 5_500, `full level from the first frame: ${peak}`);
  assert.equal(out.ended[0].ducked, false);

  mixer.reset();
  const soon = 120_000;
  mixer.speech(soon);
  mixer.play({ id: "third", samples: level(6000, 400) });
  const ducked = run(mixer, wire, soon + 100, soon + 700);
  const third = Math.max(...decoded(ducked.frames.slice(2, 4)).map(Math.abs));
  assert.ok(Math.abs(20 * Math.log10(third / 6000) + 10) <= 0.6, `ducked ${third}`);
  assert.equal(ducked.ended[0].ducked, true);
});

test("the clip tap is the clip as the wire carries it, ducked and faded, and silence once the clip is gone", () => {
  // The same clip in two mixes pulled at the same moments: on its own, and with the assistant's speech under it.
  const alone = new SoundMixer();
  const under = new SoundMixer();
  const aloneWire = new FakeWire();
  const underWire = new FakeWire();
  const tone = sine(8000, 400, 1200);
  alone.play({ id: "tone", samples: tone });
  under.play({ id: "tone", samples: tone });
  // Whole frames, longer than the clip, and quiet enough that the limiter leaves the sum alone.
  under.pushAssistant(mulaw(sine(6000, 220, 2000)));
  const ended: ClipEnd[] = [];
  for (let now = 0; now <= 3000; now += MIX_FRAME_MS) {
    if (now >= 200 && now < 400) {
      alone.speech(now);
      under.speech(now);
    }
    if (now === 900) {
      alone.stopClip("stop");
      under.stopClip("stop");
    }
    aloneWire.pull(alone, now);
    ended.push(...underWire.pull(under, now).ended);
  }
  assert.deepEqual(
    ended.map((end) => [end.endedBy, end.ducked]),
    [["stop", true]],
  );
  // With nothing else in the mix, the wire is the clip's part of it.
  const clipFrames = aloneWire.frames.length;
  assert.equal(clipFrames, 50, "the clip ran until the frame that faded it out");
  assert.deepEqual(
    underWire.frames.slice(0, clipFrames).map((frame) => [...frame.clip]),
    aloneWire.frames.map((frame) => [...frame.wire]),
  );
  assert.deepEqual([...underWire.frames[0].clip], [...mulaw(tone.subarray(0, 160))], "before the duck, the clip's own samples");
  // The assistant drains after the clip, and the clip tap is mu-law silence through it.
  const after = underWire.frames.slice(clipFrames);
  assert.equal(after.length, 50);
  assert.ok(after.every((frame) => frame.clip.every((byte) => byte === 0xff)));
  assert.ok(after.every((frame) => rms(decoded([frame])) > 3000), "the wire still carries the assistant");
});

test("the clip tap leaves the owner's mic out, and goes down with the wire when the limiter turns the sum down", () => {
  const mixer = new SoundMixer();
  const wire = new FakeWire();
  const tone = sine(6000, 400, 600);
  mixer.play({ id: "tone", samples: tone });
  const voice = mulaw(sine(5000, 300, 20));
  run(mixer, wire, 0, 1000, 20, (now) => {
    if (now < 600) mixer.pushOwner(voice, now);
  });
  assert.equal(wire.frames.length, 30);
  const taps = Buffer.concat(wire.frames.map((frame) => Buffer.from(frame.clip)));
  assert.deepEqual([...taps], [...mulaw(tone)], "the clip's own samples, and nothing of the owner");
  // The owner is on the wire: what is left once the clip is taken out is the owner's voice, about 3536 rms.
  const onWire = decoded(wire.frames);
  const clipOnly = decoded(wire.frames, "clip");
  const residue = rms(onWire.map((value, i) => value - clipOnly[i]));
  assert.ok(residue > 3000 && residue < 4100, `The owner's voice on the wire at ${residue.toFixed(0)} rms`);

  // A loud assistant makes the limiter turn the sum down, and the clip with it, on the wire and in the tap alike.
  const loud = new SoundMixer();
  const loudWire = new FakeWire();
  loud.play({ id: "tone", samples: tone });
  loud.pushAssistant(mulaw(level(30000, 600)));
  run(loud, loudWire, 0, 1000);
  const turnedDown = rms(decoded(loudWire.frames.slice(5, 25), "clip")) / rms([...tone.subarray(800, 4000)]);
  assert.ok(turnedDown > 0.6 && turnedDown < 0.9, `the clip tap at ${turnedDown.toFixed(2)} of the clip`);
});

test("clearing the assistant drops its queue and hands back its marks, and the clip keeps playing", () => {
  const mixer = new SoundMixer();
  const wire = new FakeWire();
  mixer.play({ id: "tone", samples: sine(8000, 400, 2000) });
  mixer.pushAssistant(new Uint8Array(4000).fill(0x40));
  mixer.pushMark("pb-3");
  mixer.pushMark("turn-4");
  run(mixer, wire, 0, 100);
  assert.deepEqual(mixer.clearAssistant(), ["pb-3", "turn-4"]);
  assert.equal(mixer.playing(), "tone");
  wire.end = 120;
  const out = run(mixer, wire, 120, 400);
  assert.ok(out.frames.length > 0);
  assert.deepEqual(out.frames.flatMap((frame) => frame.marks), []);
  assert.equal(out.ended.length, 0);
  // Only the clip is left: the assistant bytes are gone.
  assert.ok(decoded(out.frames).every((value) => Math.abs(value) <= 8200));
});

test("after the clip, queued assistant audio drains in pace, then the mixer goes idle past the 40 ms tail", () => {
  const mixer = new SoundMixer();
  const wire = new FakeWire();
  mixer.play({ id: "short", samples: sine(6000, 400, 100) });
  mixer.pushAssistant(new Uint8Array(8 * 600).fill(0x20));
  const out = run(mixer, wire, 0, 300);
  assert.equal(out.ended.length, 1);
  assert.equal(mixer.active(300), true, "600 ms of assistant audio is still queued");
  run(mixer, wire, 320, 1000);
  const allBytes = wire.frames.reduce((sum, frame) => sum + frame.wire.length, 0);
  assert.equal(allBytes, 8 * 600, "nothing lost and nothing padded");
  assert.equal(mixer.active(wire.end + CLIP_TAIL_MS + 1), false);
  // Each pull sent a frame for each 20 ms that passed: real time, not a burst.
  assert.ok(Math.max(...wire.leads) <= TARGET_LEAD_MS + MIX_FRAME_MS);
});

test("The owner's mic waits for its next frame while Twilio has lead to spare, so jitter leaves no gap", () => {
  const mixer = new SoundMixer();
  const wire = new FakeWire();
  mixer.play({ id: "bed", samples: new Int16Array(8000 * 2) });
  const voice = mulaw(sine(6000, 300, 20));
  let sent = 0;
  // Frames arrive every 20 ms on average, but in pairs, 40 ms apart.
  run(mixer, wire, 0, 1000, 20, (now) => {
    if (now % 40 === 0) {
      mixer.pushOwner(voice, now);
      mixer.pushOwner(voice, now);
      sent += 2;
    }
  });
  const silentFrames = wire.frames.slice(1, -2).filter((frame) => rms(decoded([frame])) < 100).length;
  assert.equal(silentFrames, 0, "no 20 ms of silence inside the owner's speech");
  assert.ok(wire.frames.length >= sent - 3);
});

test("The owner's mic frames that land up to 19 ms after each tick still play with no gap", () => {
  const mixer = new SoundMixer();
  const wire = new FakeWire();
  mixer.play({ id: "bed", samples: new Int16Array(8000 * 2) });
  const voice = mulaw(sine(6000, 300, 20));
  const jitter = [0, 7, 19, 3, 15, 11, 18, 1];
  const arrivals = Array.from({ length: 60 }, (_, k) => 20 * k + jitter[k % jitter.length]);
  for (let now = 0; now <= 1300; now += 1) {
    while (arrivals.length > 0 && arrivals[0] <= now) {
      mixer.pushOwner(voice, arrivals.shift()!);
    }
    if (now % 20 === 0) wire.pull(mixer, now);
  }
  const speech = wire.frames.slice(1, 55);
  assert.equal(speech.filter((frame) => rms(decoded([frame])) < 100).length, 0, "no gap");
  assert.ok(Math.max(...wire.leads.slice(2, 60)) <= 60, "The owner's voice is not held back behind a full lead");
});

test("a clip that starts while the owner's mic is already live waits for the owner's next frame instead of filling the lead without it", () => {
  const mixer = new SoundMixer();
  const wire = new FakeWire();
  // The owner's last frame went straight to Twilio 5 ms ago, so Twilio holds 15 ms of it.
  mixer.ownerSeen(-5);
  wire.end = 15;
  mixer.play({ id: "bed", samples: sine(3000, 600, 2000) });
  const first = wire.pull(mixer, 0);
  assert.equal(first.frames.length, 0, "nothing without the owner yet");
  mixer.pushOwner(mulaw(sine(6000, 300, 20)), 15);
  const next = wire.pull(mixer, 20);
  assert.equal(next.frames.length, 1);
  assert.ok(rms(decoded(next.frames)) > 3000, "The owner's voice is in the first mixed frame");
});

test("finish ends every clip at once with no tail of its own", () => {
  const mixer = new SoundMixer();
  const wire = new FakeWire();
  mixer.play({ id: "a", samples: level(5000, 1000) });
  run(mixer, wire, 0, 100);
  const ended = mixer.finish("call_end");
  assert.deepEqual(
    ended.map((end) => [end.clipId, end.endedBy]),
    [["a", "call_end"]],
  );
  assert.ok(ended[0].playedMs > 0 && ended[0].playedMs < 1000);
  assert.equal(mixer.playing(), null);
});
