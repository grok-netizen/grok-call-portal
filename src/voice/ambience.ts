import { mulawDecodeSample, mulawEncodeSample } from "./beep.js";
import { twilioOutboundMedia } from "./protocol.js";

// BOB_AMBIENCE_ENABLED (the owner's choice, 2026-11-01: "quiet home room tone"). On a personal person call, a very low, steady
// room tone sits under Bob's outbound audio and fills the quiet between his turns, so the line sounds like a person in
// a quiet room, not a dead digital line.
//
// The source is procedural, made here at first use: no recording and no third-party asset. A seeded xorshift32
// generator gives white noise; Paul Kellet's three-pole "economy" pink filter tilts it (at 8 kHz, about -3 dB per
// octave up to a few hundred hertz); a 2nd-order high-pass at 150 Hz takes out the rumble a phone cannot play, and two
// 2nd-order low-passes at 1400 Hz (RBJ biquads) take out the hiss. What is left is soft room air: no music, no voices,
// no tones, no transients. Ten seconds of it are cut into a loop whose seam is an equal-power crossfade with the
// noise that came next, so the end runs into the start as the noise itself would. The loop is at unit RMS, with its
// rare peaks softened to at most about 10 dB over it, and plays at BOB_AMBIENCE_LEVEL_DB (dBFS RMS, against a
// full-scale 16-bit sample).
//
// Only the outbound side changes. The bed is mixed in as each frame goes to Twilio, after the echo guard has noted
// Bob's own speech, so the echo guard, barge-in, VAD, xAI, and the transcript never see it, and the portal hears Bob
// as before. Between Bob's turns it sends one 20 ms frame at a time, at most LEAD_MS ahead, and never while his audio
// is still queued, nor between a soundboard clip's own paced frames. A clear drops it with Bob's audio, and it fades
// back in at the next 20 ms tick. It stops while the owner takes over, during a transfer, and when the call ends.

const SAMPLE_RATE = 8000;
const FULL_SCALE = 32768;
/** One Twilio media frame: 20 ms of 8 kHz mu-law. */
export const AMBIENCE_FRAME_MS = 20;
const FRAME_SAMPLES = (SAMPLE_RATE * AMBIENCE_FRAME_MS) / 1000;
/** How far ahead of the clock the bed keeps the line fed between Bob's turns: three frames. */
export const AMBIENCE_LEAD_MS = 60;
/** After a stall, at most this many frames go out on one tick. */
const MAX_FRAMES_PER_TICK = 6;
/** The loop: 10 s. */
const LOOP_SAMPLES = 10 * SAMPLE_RATE;
/** The seam's crossfade: 0.5 s. */
const CROSSFADE_SAMPLES = SAMPLE_RATE / 2;
/** Filter warm-up, thrown away: 1 s. */
const WARMUP_SAMPLES = SAMPLE_RATE;
const SEED = 0x7a5eb0b5;
/** Peaks over this many times the RMS are softened, up to at most PEAK_LIMIT times it. */
const PEAK_KNEE = 2.6;
const PEAK_LIMIT = 3.2;
/** The bed fades in over this long when a call starts, and over one frame after a clear, a pause, or a gap. */
const START_FADE_SAMPLES = (SAMPLE_RATE * 300) / 1000;
const FADE_SAMPLES = FRAME_SAMPLES;
/** Bob's speech with the bed under it is softened above this, so a loud frame never wraps. */
const CLIP_KNEE = 28_000;
const CLIP_LIMIT = 32_635;

function xorshift32(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    // -1 to 1
    return state / 0x8000_0000 - 1;
  };
}

/** An RBJ biquad, high-pass or low-pass, at Q 0.7071. */
function biquad(kind: "low" | "high", hz: number): (x: number) => number {
  const w = (2 * Math.PI * hz) / SAMPLE_RATE;
  const alpha = Math.sin(w) / (2 * Math.SQRT1_2);
  const cos = Math.cos(w);
  const b0 = kind === "low" ? (1 - cos) / 2 : (1 + cos) / 2;
  const b1 = kind === "low" ? 1 - cos : -(1 + cos);
  const b2 = b0;
  const a0 = 1 + alpha;
  const a1 = -2 * cos;
  const a2 = 1 - alpha;
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  return (x) => {
    const y = (b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    return y;
  };
}

function rms(samples: Float32Array): number {
  let sum = 0;
  for (const value of samples) sum += value * value;
  return Math.sqrt(sum / samples.length);
}

function scale(samples: Float32Array, by: number): void {
  for (let i = 0; i < samples.length; i += 1) samples[i] *= by;
}

let cachedLoop: Float32Array | null = null;

/** The room tone: a 10 s loop at 8 kHz, at unit RMS, the same on every call and every run. Made once. */
export function roomToneLoop(): Float32Array {
  if (cachedLoop) return cachedLoop;
  const white = xorshift32(SEED);
  const highPass = biquad("high", 150);
  const lowPass = biquad("low", 1400);
  const lowPassAgain = biquad("low", 1400);
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  const total = WARMUP_SAMPLES + LOOP_SAMPLES + CROSSFADE_SAMPLES;
  const noise = new Float32Array(LOOP_SAMPLES + CROSSFADE_SAMPLES);
  for (let i = 0; i < total; i += 1) {
    const w = white();
    b0 = 0.99765 * b0 + w * 0.099046;
    b1 = 0.963 * b1 + w * 0.2965164;
    b2 = 0.57 * b2 + w * 1.0526913;
    const pink = b0 + b1 + b2 + w * 0.1848;
    const air = lowPassAgain(lowPass(highPass(pink)));
    if (i >= WARMUP_SAMPLES) noise[i - WARMUP_SAMPLES] = air;
  }
  // The seam: the loop's first half second fades from the noise that follows its last sample into its own start, so
  // its last sample runs into its first as the noise ran on.
  const loop = noise.slice(0, LOOP_SAMPLES);
  for (let i = 0; i < CROSSFADE_SAMPLES; i += 1) {
    const t = ((i + 0.5) / CROSSFADE_SAMPLES) * (Math.PI / 2);
    loop[i] = noise[i] * Math.sin(t) + noise[LOOP_SAMPLES + i] * Math.cos(t);
  }
  let mean = 0;
  for (const value of loop) mean += value / loop.length;
  for (let i = 0; i < loop.length; i += 1) loop[i] -= mean;
  scale(loop, 1 / rms(loop));
  for (let i = 0; i < loop.length; i += 1) {
    const magnitude = Math.abs(loop[i]);
    if (magnitude <= PEAK_KNEE) continue;
    const soft = PEAK_KNEE + (PEAK_LIMIT - PEAK_KNEE) * Math.tanh((magnitude - PEAK_KNEE) / (PEAK_LIMIT - PEAK_KNEE));
    loop[i] = Math.sign(loop[i]) * soft;
  }
  scale(loop, 1 / rms(loop));
  cachedLoop = loop;
  return loop;
}

function softClip(value: number): number {
  const magnitude = Math.abs(value);
  if (magnitude <= CLIP_KNEE) return value;
  return Math.sign(value) * (CLIP_KNEE + (CLIP_LIMIT - CLIP_KNEE) * Math.tanh((magnitude - CLIP_KNEE) / (CLIP_LIMIT - CLIP_KNEE)));
}

/** What the bed reads and calls on its session. */
export interface AmbienceHost {
  /** The session's clock, in ms. */
  now(): number;
  /** Sends a message to Twilio as it is: one room-tone frame, `bytes` long. */
  send(message: string, bytes: number): void;
  /** The stream's sid, or empty before Twilio's start. */
  streamSid(): string;
  /** The bed may sound now: the call is up, the owner is not on the line, and no transfer runs. */
  active(): boolean;
  /**
   * The bed may send frames of its own now. A portal soundboard clip paces its own frames to Twilio: the bed is mixed
   * into them, and adds none between them. Missing: always.
   */
  mayFill?(): boolean;
}

/** BOB_AMBIENCE_PRESETS_ENABLED: where a preset's bed starts in its loop, and its slow level drift. */
export interface AmbienceBedOptions {
  /** The loop's sample the bed plays first. Missing: 0, the loop's start. */
  startAt?: number;
  /** A gain for each sample the bed plays, by its count from 0. Missing: none. */
  drift?: (sample: number) => number;
}

/**
 * BOB_AMBIENCE_ENABLED: one call's room tone. outbound() takes every message the session sends Twilio: Bob's frames get
 * the bed mixed in, and the bed counts what is queued. Its own 20 ms tick fills the quiet between.
 */
export class AmbienceBed {
  private readonly gain: number;
  private position: number;
  private readonly drift: ((sample: number) => number) | null;
  private played = 0;
  /** When everything sent to Twilio so far has played, on the host's clock. */
  private queueEnd = 0;
  private fadeLeft = 0;
  private fadeLength = 1;
  private timer: NodeJS.Timeout | null = null;
  private paused = false;
  private stopped = false;

  /** `loop` is 8 kHz at unit RMS: the room tone, unless a preset brings its own (BOB_AMBIENCE_PRESETS_ENABLED). */
  constructor(
    levelDb: number,
    private readonly host: AmbienceHost,
    private readonly loop: Float32Array = roomToneLoop(),
    options: AmbienceBedOptions = {},
  ) {
    this.gain = 10 ** (levelDb / 20) * FULL_SCALE;
    this.position = ((Math.floor(options.startAt ?? 0) % loop.length) + loop.length) % loop.length;
    this.drift = options.drift ?? null;
    this.fade(START_FADE_SAMPLES);
  }

  /** The 20 ms fill begins. */
  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => this.tick(), AMBIENCE_FRAME_MS);
    this.timer.unref?.();
    this.tick();
  }

  /** The call is over: nothing more goes out. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Keeps the line fed: one frame at a time, up to AMBIENCE_LEAD_MS ahead, and none while it may not sound. */
  tick(): void {
    if (this.stopped) return;
    const sid = this.host.streamSid();
    if (!sid || !this.host.active()) {
      this.paused = true;
      return;
    }
    const now = this.host.now();
    this.resume();
    if (this.host.mayFill && !this.host.mayFill()) return;
    if (this.queueEnd < now) {
      // The line ran dry for a moment (a stall): the bed comes back in softly.
      if (this.queueEnd > 0) this.fade(FADE_SAMPLES);
      this.queueEnd = now;
    }
    for (let frames = 0; this.queueEnd - now < AMBIENCE_LEAD_MS && frames < MAX_FRAMES_PER_TICK; frames += 1) {
      const frame = new Uint8Array(FRAME_SAMPLES);
      for (let i = 0; i < FRAME_SAMPLES; i += 1) frame[i] = mulawEncodeSample(Math.round(this.nextTone()));
      this.host.send(twilioOutboundMedia(sid, Buffer.from(frame).toString("base64")), FRAME_SAMPLES);
      this.queueEnd += AMBIENCE_FRAME_MS;
    }
  }

  /** A message on its way to Twilio, with the bed in it when it is Bob's audio. Anything else goes as it is. */
  outbound(message: string): string {
    if (this.stopped) return message;
    let parsed: { event?: unknown; media?: { payload?: unknown } };
    try {
      parsed = JSON.parse(message) as { event?: unknown; media?: { payload?: unknown } };
    } catch {
      return message;
    }
    const now = this.host.now();
    if (parsed.event === "clear") {
      // Twilio drops all it has queued, the bed with it.
      this.queueEnd = now;
      this.fade(FADE_SAMPLES);
      return message;
    }
    const payload = parsed.media?.payload;
    if (parsed.event !== "media" || typeof payload !== "string") return message;
    const bytes = Buffer.from(payload, "base64");
    this.queueEnd = Math.max(this.queueEnd, now) + (bytes.length / SAMPLE_RATE) * 1000;
    // The owner's own audio, or keys after a switch to a phone tree: as they were sent.
    if (!this.host.active()) {
      this.paused = true;
      return message;
    }
    this.resume();
    const mixed = Buffer.alloc(bytes.length);
    for (let i = 0; i < bytes.length; i += 1) {
      mixed[i] = mulawEncodeSample(Math.round(softClip(mulawDecodeSample(bytes[i]) + this.nextTone())));
    }
    return JSON.stringify({ ...parsed, media: { ...parsed.media, payload: mixed.toString("base64") } });
  }

  private resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.fade(FADE_SAMPLES);
  }

  private fade(samples: number): void {
    this.fadeLength = samples;
    this.fadeLeft = samples;
  }

  private nextTone(): number {
    let value = this.loop[this.position] * this.gain;
    if (this.drift) value *= this.drift(this.played++);
    if (this.fadeLeft > 0) {
      value *= 1 - this.fadeLeft / this.fadeLength;
      this.fadeLeft -= 1;
    }
    this.position = (this.position + 1) % this.loop.length;
    return value;
  }
}
