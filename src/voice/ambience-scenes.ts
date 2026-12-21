// BOB_AMBIENCE_PRESETS_ENABLED: the five background scenes besides home, made here at first use, like the room tone in
// ./ambience.ts: no recording, no download, no third-party asset. Each is a seeded procedure, so it is the same on every
// call and every run, and none has voices, speech, babble, music, or a tone in the beep detector's band in it (the
// birds and the cafe's clinks are short sines above it): those would trip VAD, barge-in, ASR, and answering-machine
// detection. A recording in assets/ambience/ can stand in for a scene (./ambience-presets.ts).
//
// Every scene is mono 8 kHz. Its bed is noise run through RBJ biquads, rendered past the loop's end and cut into a loop
// whose seam is an equal-power crossfade, as the room tone's is; slow changes in it (road surface, gusts, a little sway)
// are sums of sines with whole cycles per loop, so they line up at the seam too. Its events (drops, clinks, clatter,
// steam, birds) sit at least SEAM_GUARD from the seam, one per stretch of the loop at a random point in it, so a loop
// has no clumps and no long gaps. Then, as the room tone: DC out, unit RMS, peaks softened at 2.6 times the RMS to at
// most 3.2 (about 10 dB), unit RMS again. Transients stay well under +10 dB over the level in any 10 ms.
//
// - office, 12 s: air conditioning. Pink noise, 150 Hz high-pass, a broad +5 dB hump at 230 Hz for the air handler,
//   low-passed at 2.2 and 3.4 kHz, with a 0.6 dB sway. No fluorescent buzz: a mains hum is a tone, and one quiet enough
//   to be harmless would not be heard.
// - car, 20 s: a hands-free cabin at speed. Road rumble (pink noise, 110 Hz to 620 Hz, +4 dB at 300 Hz), tyre texture
//   (650 Hz to 1.7 kHz, its brightness moving ±3 dB), and a little wind hiss (1.4 to 3.2 kHz); the road surface moves the
//   whole ±1.3 dB over seconds. No engine: an engine is a tone.
// - rain, 20 s: light rain on a window. A soft, dark wash (250 Hz to 1.3 kHz) with a slow ±1 dB swell, and drops on the
//   pane: about 11 a second at random, each a two-sample tap through two 1.3 to 3.3 kHz band-passes, most of them small.
// - outdoors, 30 s: light wind. Band-passed noise whose center (260 to 680 Hz) and level follow slow gusts, calm air
//   under it, and leaves rustling (1.7 to 3.3 kHz) as it gusts; and three distant birds, one in each 10 s, each a call of
//   one to three short falling whistles between 2.6 and 3.45 kHz, above the beep detector's 300 to 2500 Hz.
// - cafe, 30 s: a room with no one talking in it. A steady room bed (150 Hz to 2.4 kHz, +3 dB at 450 Hz) with nothing in
//   it moving faster than seconds, so no murmur; ten cups, one in each 3 s, a clink of two or three 2.6 to 3.4 kHz
//   partials or a spoon stirring; three bursts of cutlery clatter (1.4 to 3.3 kHz); and one soft 2.6 s hiss of the
//   espresso machine's steam wand (2.1 to 3.7 kHz).

const RATE = 8000;
/** The seam's crossfade: 0.5 s, as the room tone's. */
const CROSSFADE = RATE / 2;
/** Filter warm-up, thrown away: 1 s. */
const WARMUP = RATE;
/** No event starts or ends closer to the seam than this: 250 ms. */
const SEAM_GUARD = RATE / 4;
/** As the room tone: peaks over this many times the RMS are softened, up to at most PEAK_LIMIT times it. */
const PEAK_KNEE = 2.6;
const PEAK_LIMIT = 3.2;

export const SCENES = ["car", "outdoors", "cafe", "office", "rain"] as const;
export type Scene = (typeof SCENES)[number];

/** A scene's loop at unit RMS, made fresh. ./ambience-presets.ts keeps the one it plays. */
export function synthesizeScene(scene: Scene): Float32Array {
  switch (scene) {
    case "office":
      return office();
    case "car":
      return car();
    case "rain":
      return rain();
    case "outdoors":
      return outdoors();
    case "cafe":
      return cafe();
  }
}

/**
 * A recording of 5 s or more made into a loop: its DC taken out first (an offset would swell where the seam's two
 * gains add up), then its last half second crossfaded into its start, then finished as a scene is.
 */
export function loopFromRecording(samples: Float32Array): Float32Array {
  let mean = 0;
  for (const value of samples) mean += value / samples.length;
  const centered = Float32Array.from(samples, (value) => value - mean);
  return finish(crossfadeSeam(centered, centered.length - CROSSFADE));
}

// ---- The scenes ----

function office(): Float32Array {
  const length = 12 * RATE;
  const white = noise(0x0ff1ce01);
  const pink = pinkFilter();
  const highPass = new Biquad("high", 150);
  const airHandler = new Biquad("peak", 230, 0.9, 5);
  const lowPass = new Biquad("low", 2200);
  const lowPassTop = new Biquad("low", 3400);
  const sway = periodicCurve(noise(0x0ff1ce02), length, [1, 2, 3]);
  const bed = render(length, (at) => lowPassTop.run(lowPass.run(airHandler.run(highPass.run(pink(white()))))) * dbGain(0.6 * sway(at)));
  return finish(bed);
}

function car(): Float32Array {
  const length = 20 * RATE;
  const white = noise(0x0ca7f00d);
  const whiteHigh = noise(0x0ca7f00e);
  const pinkLow = pinkFilter();
  const pinkHigh = pinkFilter();
  const rumbleHighPass = new Biquad("high", 110);
  const rumbleLowPass = new Biquad("low", 620);
  const rumbleBody = new Biquad("peak", 300, 0.8, 4);
  const rumbleTop = new Biquad("low", 900);
  const tyreHighPass = new Biquad("high", 650);
  const tyreLowPass = new Biquad("low", 1700);
  const windHighPass = new Biquad("high", 1400);
  const windLowPass = new Biquad("low", 3200);
  const surface = periodicCurve(noise(0x0ca7f00f), length, [1, 2, 3, 5]);
  const grit = periodicCurve(noise(0x0ca7f010), length, [2, 3, 4, 7]);
  const bed = render(length, (at) => {
    const rumble = rumbleTop.run(rumbleBody.run(rumbleLowPass.run(rumbleHighPass.run(pinkLow(white())))));
    const high = pinkHigh(whiteHigh());
    const tyres = tyreLowPass.run(tyreHighPass.run(high)) * 0.32 * dbGain(3 * grit(at));
    const wind = windLowPass.run(windHighPass.run(high)) * 0.12;
    return (rumble + tyres + wind) * dbGain(1.3 * surface(at));
  });
  return finish(bed);
}

function rain(): Float32Array {
  const length = 20 * RATE;
  const white = noise(0x0a1a0001);
  const pink = pinkFilter();
  const highPass = new Biquad("high", 250);
  const lowPass = new Biquad("low", 1300);
  const lowPassTop = new Biquad("low", 1900);
  const swell = periodicCurve(noise(0x0a1a0002), length, [1, 2, 3, 4]);
  const loop = unitRms(render(length, (at) => lowPassTop.run(lowPass.run(highPass.run(pink(white())))) * dbGain(swell(at))));
  // Drops on the pane: about 11 a second at random times, most of them small (from 0 to -24 dB, skewed low).
  const drops = noise(0x0a1a0003);
  const DROP_SAMPLES = 200;
  for (let at = SEAM_GUARD; ; ) {
    at += Math.round((-Math.log(1 - unit(drops)) / 11) * RATE);
    if (at + DROP_SAMPLES > length - SEAM_GUARD) break;
    const hz = 1300 + 2000 * unit(drops);
    const q = 3 + 6 * unit(drops);
    const size = dbGain(-24 * Math.sqrt(unit(drops)));
    place(loop, at, drop(drops, hz, q, DROP_SAMPLES), 56 * size);
  }
  return finish(loop);
}

function outdoors(): Float32Array {
  const length = 30 * RATE;
  const white = noise(0x0b1d0001);
  const whiteLeaves = noise(0x0b1d0002);
  const pink = pinkFilter();
  const pinkLeaves = pinkFilter();
  const gusts = periodicCurve(noise(0x0b1d0003), length, [1, 2, 3, 4, 6, 9], 0.6);
  const wind = new Biquad("band", 400, 0.8);
  const airHighPass = new Biquad("high", 150);
  const airLowPass = new Biquad("low", 1100);
  const leavesHighPass = new Biquad("high", 1700);
  const leavesLowPass = new Biquad("low", 3300);
  let strength = 0;
  const loop = unitRms(
    render(length, (at) => {
      if (at % 32 === 0) {
        // The gust, 0 to 1, eased at both ends; the wind's band moves up as it blows.
        const g = (gusts(at) + 1) / 2;
        strength = g * g * (3 - 2 * g);
        wind.set("band", 260 + 420 * strength, 0.8);
      }
      const air = pink(white());
      const gust = wind.run(air) * dbGain(-7 + 10 * strength);
      const calm = airLowPass.run(airHighPass.run(air)) * 0.35;
      const leaves = leavesLowPass.run(leavesHighPass.run(pinkLeaves(whiteLeaves()))) * 0.45 * strength ** 1.5;
      return gust + calm + leaves;
    }),
  );
  // Three distant birds, one in each 10 s.
  const birds = noise(0x0b1d0004);
  for (let third = 0; third < 3; third += 1) {
    const kind = unit(birds);
    const notes = kind < 0.4 ? 2 : kind < 0.75 ? 3 : 1;
    const top = 3000 + 450 * unit(birds);
    const parts: Part[] = [];
    let offset = 0;
    for (let n = 0; n < notes; n += 1) {
      const from = Math.min(3450, top - 120 * n * unit(birds));
      const to = Math.max(2600, from - 300 - 350 * unit(birds));
      const ms = notes === 1 ? 110 + 40 * unit(birds) : 50 + 30 * unit(birds);
      const sound = whistle(from, to, ms, 0.8 * birds());
      parts.push({ at: offset, sound, gain: 1.7 * (0.75 + 0.25 * unit(birds)) * 0.85 ** n });
      offset += sound.length + Math.round(((45 + 40 * unit(birds)) / 1000) * RATE);
    }
    placeGroup(loop, parts, third, 3, birds);
  }
  return finish(loop);
}

function cafe(): Float32Array {
  const length = 30 * RATE;
  const white = noise(0x0cafe001);
  const pink = pinkFilter();
  const highPass = new Biquad("high", 150);
  const room = new Biquad("peak", 450, 0.7, 3);
  const lowPass = new Biquad("low", 2000);
  const lowPassTop = new Biquad("low", 2400);
  const sway = periodicCurve(noise(0x0cafe002), length, [1, 2, 3]);
  const loop = unitRms(render(length, (at) => lowPassTop.run(lowPass.run(room.run(highPass.run(pink(white()))))) * dbGain(0.5 * sway(at))));
  const events = noise(0x0cafe003);
  // Cups: ten, one in each 3 s. A third or so are a spoon stirring: three to five taps, each lighter.
  for (let stretch = 0; stretch < 10; stretch += 1) {
    const stir = unit(events) < 0.3;
    const taps = stir ? 3 + Math.floor(3 * unit(events)) : 1;
    const size = dbGain(-12 * unit(events));
    const parts: Part[] = [];
    let offset = 0;
    for (let tap = 0; tap < taps; tap += 1) {
      parts.push({ at: offset, sound: clink(events), gain: 1.5 * size * (stir ? 0.75 ** tap : 1) });
      offset += Math.round((0.11 + 0.06 * unit(events)) * RATE);
    }
    placeGroup(loop, parts, stretch, 10, events);
  }
  // Cutlery and plates: three bursts of clatter, one in each 10 s.
  for (let stretch = 0; stretch < 3; stretch += 1) {
    placeGroup(loop, [{ at: 0, sound: clatter(events), gain: 14 * dbGain(-6 * unit(events)) }], stretch, 3, events);
  }
  // The espresso machine: one soft hiss of its steam wand, 2.6 s, somewhere from 9 to 19 s.
  const steamAt = Math.round((9 + 7.4 * unit(events)) * RATE);
  place(loop, steamAt, steam(events, Math.round(2.6 * RATE)), 0.55);
  return finish(loop);
}

// ---- Events ----

/** A drop on the pane: a two-sample tap rung through two band-passes at `hz`. */
function drop(random: () => number, hz: number, q: number, length: number): Float32Array {
  const first = new Biquad("band", hz, q);
  const second = new Biquad("band", hz, q);
  const sound = new Float32Array(length);
  for (let j = 0; j < length; j += 1) sound[j] = second.run(first.run(j < 2 ? 2 * random() : 0));
  return sound;
}

/** A bird's whistle: one pure tone falling from `from` to `to` Hz, curved by `bend`, faded in and out. */
function whistle(from: number, to: number, ms: number, bend: number): Float32Array {
  const length = Math.round((ms / 1000) * RATE);
  const sound = new Float32Array(length);
  let phase = 0;
  for (let j = 0; j < length; j += 1) {
    const u = j / (length - 1);
    const glide = Math.min(1, Math.max(0, u + bend * u * (1 - u)));
    phase += (2 * Math.PI * (from + (to - from) * glide)) / RATE;
    sound[j] = Math.sin(phase) * Math.sin(Math.PI * u) ** 1.5;
  }
  return sound;
}

/** A cup's clink: two or three 2.6 to 3.4 kHz partials, each dying away in 12 to 47 ms, struck with a short tick. */
function clink(random: () => number): Float32Array {
  const length = Math.round(0.2 * RATE);
  const sound = new Float32Array(length);
  const partials = 2 + Math.floor(2 * unit(random));
  for (let k = 0; k < partials; k += 1) {
    const hz = 2600 + 800 * unit(random);
    const decay = (0.012 + 0.035 * unit(random)) * RATE;
    const level = k === 0 ? 1 : 0.3 + 0.5 * unit(random);
    const phase = unit(random) * 2 * Math.PI;
    for (let j = 0; j < length; j += 1) {
      sound[j] += level * Math.sin(phase + (2 * Math.PI * hz * j) / RATE) * Math.exp(-j / decay) * Math.min(1, j / 4);
    }
  }
  const tick = new Biquad("band", 2900, 1.2);
  for (let j = 0; j < 10; j += 1) sound[j] += tick.run(random()) * 0.8 * (1 - j / 10);
  return sound;
}

/** Cutlery and plates: two to five quick hits of noise, 1.4 to 3.3 kHz, each dying in 8 to 15 ms, mostly lighter. */
function clatter(random: () => number): Float32Array {
  const length = Math.round(0.5 * RATE);
  const sound = new Float32Array(length);
  const hits = 2 + Math.floor(4 * unit(random));
  const HIT_SAMPLES = 320;
  let at = 0;
  let level = 1;
  for (let hit = 0; hit < hits; hit += 1) {
    const body = new Biquad("band", 1400 + 1800 * unit(random), 2 + 2 * unit(random));
    const ring = new Biquad("band", 2700 + 600 * unit(random), 4);
    const burst = Math.round((0.0015 + 0.0025 * unit(random)) * RATE);
    const decay = (0.008 + 0.007 * unit(random)) * RATE;
    for (let j = 0; j < HIT_SAMPLES && at + j < length; j += 1) {
      const x = j < burst ? random() : 0;
      sound[at + j] += (body.run(x) + 0.7 * ring.run(x)) * level * Math.exp(-j / decay);
    }
    at += Math.round((0.035 + 0.08 * unit(random)) * RATE);
    level *= 0.6 + 0.35 * unit(random);
    if (at >= length - HIT_SAMPLES) break;
  }
  return sound;
}

/** The steam wand: noise from 2.1 to 3.7 kHz, in over 350 ms and out over 600 ms, wavering ±1.5 dB. */
function steam(random: () => number, length: number): Float32Array {
  const sound = new Float32Array(length);
  const highPass = new Biquad("high", 2100);
  const highPassAgain = new Biquad("high", 2100);
  const lowPass = new Biquad("low", 3700);
  const waver = periodicCurve(random, length, [1, 2, 3]);
  for (let j = 0; j < length; j += 1) {
    const rise = Math.sin((Math.PI / 2) * Math.min(1, j / (0.35 * RATE)));
    const fall = Math.sin((Math.PI / 2) * Math.min(1, (length - j) / (0.6 * RATE)));
    sound[j] = lowPass.run(highPassAgain.run(highPass.run(random()))) * rise * fall * dbGain(1.5 * waver(j));
  }
  return sound;
}

// ---- Placing events ----

interface Part {
  /** Samples after the group's start. */
  at: number;
  sound: Float32Array;
  gain: number;
}

function place(loop: Float32Array, at: number, sound: Float32Array, gain: number): void {
  for (let j = 0; j < sound.length; j += 1) loop[at + j] += sound[j] * gain;
}

/**
 * A group of sounds at a random point in the `index`th of `count` equal stretches of the loop, kept SEAM_GUARD clear of
 * the seam at both ends.
 */
function placeGroup(loop: Float32Array, parts: Part[], index: number, count: number, random: () => number): void {
  const span = parts.reduce((end, part) => Math.max(end, part.at + part.sound.length), 0);
  const room = loop.length - 2 * SEAM_GUARD - span;
  const start = SEAM_GUARD + Math.floor(((index + unit(random)) / count) * room);
  for (const part of parts) place(loop, start + part.at, part.sound, part.gain);
}

// ---- The bed and its loop ----

/** `sample(at)` for every sample from the warm-up through the crossfade, `at` its place in the loop; then the seam. */
function render(length: number, sample: (at: number) => number): Float32Array {
  const stream = new Float32Array(length + CROSSFADE);
  for (let i = -WARMUP; i < length + CROSSFADE; i += 1) {
    const value = sample(((i % length) + length) % length);
    if (i >= 0) stream[i] = value;
  }
  return crossfadeSeam(stream, length);
}

/** The loop's first half second fades from what followed its last sample into its own start, as the room tone's does. */
function crossfadeSeam(stream: Float32Array, length: number): Float32Array {
  const loop = stream.slice(0, length);
  for (let i = 0; i < CROSSFADE; i += 1) {
    const t = ((i + 0.5) / CROSSFADE) * (Math.PI / 2);
    loop[i] = stream[i] * Math.sin(t) + stream[length + i] * Math.cos(t);
  }
  return loop;
}

/** As the room tone: DC out, unit RMS, the rare peaks softened, unit RMS again. */
function finish(loop: Float32Array): Float32Array {
  let mean = 0;
  for (const value of loop) mean += value / loop.length;
  for (let i = 0; i < loop.length; i += 1) loop[i] -= mean;
  unitRms(loop);
  for (let i = 0; i < loop.length; i += 1) {
    const magnitude = Math.abs(loop[i]);
    if (magnitude <= PEAK_KNEE) continue;
    const soft = PEAK_KNEE + (PEAK_LIMIT - PEAK_KNEE) * Math.tanh((magnitude - PEAK_KNEE) / (PEAK_LIMIT - PEAK_KNEE));
    loop[i] = Math.sign(loop[i]) * soft;
  }
  return unitRms(loop);
}

function unitRms(samples: Float32Array): Float32Array {
  let sum = 0;
  for (const value of samples) sum += value * value;
  const by = 1 / Math.sqrt(sum / samples.length);
  for (let i = 0; i < samples.length; i += 1) samples[i] *= by;
  return samples;
}

// ---- Signal parts ----

/** A seeded xorshift32 generator: -1 to 1. */
function noise(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x8000_0000 - 1;
  };
}

/** 0 to 1, from a -1 to 1 generator. */
function unit(random: () => number): number {
  return (random() + 1) / 2;
}

function dbGain(db: number): number {
  return 10 ** (db / 20);
}

/** Paul Kellet's three-pole "economy" pink filter, as the room tone's. */
function pinkFilter(): (white: number) => number {
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  return (white) => {
    b0 = 0.99765 * b0 + white * 0.099046;
    b1 = 0.963 * b1 + white * 0.2965164;
    b2 = 0.57 * b2 + white * 1.0526913;
    return b0 + b1 + b2 + white * 0.1848;
  };
}

/**
 * A smooth random curve from -1 to 1 that repeats every `length` samples: sines of whole cycles per loop at random
 * phases, the slower ones larger. Held for 8 samples at a time, since it takes seconds to move.
 */
function periodicCurve(random: () => number, length: number, cycles: number[], tilt = 0.5): (at: number) => number {
  const parts = cycles.map((count) => ({
    count,
    size: (0.6 + 0.4 * unit(random)) / count ** tilt,
    phase: unit(random) * 2 * Math.PI,
  }));
  const value = (at: number) => parts.reduce((sum, part) => sum + part.size * Math.sin((2 * Math.PI * part.count * at) / length + part.phase), 0);
  let peak = 0;
  for (let at = 0; at < length; at += 50) peak = Math.max(peak, Math.abs(value(at)));
  let heldAt = -1;
  let held = 0;
  return (at) => {
    const step = at - (at % 8);
    if (step !== heldAt) {
      heldAt = step;
      held = value(step) / peak;
    }
    return held;
  };
}

type BiquadKind = "low" | "high" | "band" | "peak";

/** An RBJ biquad: low-pass, high-pass, band-pass (0 dB at its center), or peaking EQ; set() retunes it in place. */
class Biquad {
  private b0 = 0;
  private b1 = 0;
  private b2 = 0;
  private a1 = 0;
  private a2 = 0;
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;

  constructor(kind: BiquadKind, hz: number, q = Math.SQRT1_2, gainDb = 0) {
    this.set(kind, hz, q, gainDb);
  }

  set(kind: BiquadKind, hz: number, q = Math.SQRT1_2, gainDb = 0): void {
    const w = (2 * Math.PI * hz) / RATE;
    const alpha = Math.sin(w) / (2 * q);
    const cos = Math.cos(w);
    let b0: number;
    let b1: number;
    let b2: number;
    let a0 = 1 + alpha;
    const a1 = -2 * cos;
    let a2 = 1 - alpha;
    if (kind === "low") {
      b0 = (1 - cos) / 2;
      b1 = 1 - cos;
      b2 = b0;
    } else if (kind === "high") {
      b0 = (1 + cos) / 2;
      b1 = -(1 + cos);
      b2 = b0;
    } else if (kind === "band") {
      b0 = alpha;
      b1 = 0;
      b2 = -alpha;
    } else {
      const amp = 10 ** (gainDb / 40);
      b0 = 1 + alpha * amp;
      b1 = -2 * cos;
      b2 = 1 - alpha * amp;
      a0 = 1 + alpha / amp;
      a2 = 1 - alpha / amp;
    }
    this.b0 = b0 / a0;
    this.b1 = b1 / a0;
    this.b2 = b2 / a0;
    this.a1 = a1 / a0;
    this.a2 = a2 / a0;
  }

  run(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }
}
