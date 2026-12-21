import { mulawDecodeSample, mulawEncodeSample } from "../voice/beep.js";

/**
 * The soundboard's paced mixer. Pure: no timers, no sockets, and the clock comes in as `now`.
 *
 * While a clip plays, the session hands it the assistant's mu-law chunks, the owner's takeover mic, and
 * the marks that must follow that audio, instead of sending them straight to Twilio. `pull`
 * then returns 20 ms frames, `ai + owner + clip x duck`, through a soft limiter, just fast
 * enough to keep Twilio's buffer about 100 ms (never more than 200 ms) ahead of real time.
 * The lead is worked out from the clock on every pull, not by counting ticks, so a late tick
 * catches up. Each mark goes out right after the frame that carries the last byte queued
 * before it. Once the clip, its 40 ms tail, and the queues are done, the session goes back to
 * sending straight to Twilio.
 */

export const MIX_RATE = 8000;
export const MIX_FRAME_SAMPLES = 160;
export const MIX_FRAME_MS = 20;
const SAMPLES_PER_MS = MIX_RATE / 1000;

/** Twilio's buffer is kept this far ahead of real time while a clip plays. */
export const TARGET_LEAD_MS = 100;
/** ...and never further ahead than this. */
export const MAX_LEAD_MS = 200;
/**
 * A partial assistant frame is waited for while Twilio still has at least this much queued: two
 * frames, so a timer that fires up to 20 ms late still finds audio queued and the clip plays on.
 */
export const WAIT_MIN_LEAD_MS = 40;
/**
 * While the owner's mic is live, the mix goes out as the owner's frames come in, the way the owner's mic goes straight to
 * Twilio without a clip, so the owner's voice is not held back and Twilio's own buffer covers a late frame.
 * It counts as live while its last frame is this recent, and stops at once when the owner hands back.
 */
export const OWNER_LIVE_MS = 100;
/** The most of the owner's mic held here, so a burst after a stall cannot build up delay. The oldest goes. */
export const OWNER_QUEUE_MAX_MS = 200;
/** Paced mode lasts this long after a clip's last sample has played. */
export const CLIP_TAIL_MS = 40;
/** A stop, a replacement, or a blocked state fades the clip out over this long. */
export const CLIP_FADE_MS = 15;
/** The callee's speech ducks the clip by this much... */
export const DUCK_DB = -10;
/** ...over this long... */
export const DUCK_ATTACK_MS = 30;
/** ...until this long after the last frame of their speech... */
export const DUCK_HOLD_MS = 300;
/** ...and then the clip comes back up over this long. */
export const DUCK_RELEASE_MS = 100;
/** The limiter leaves the sum alone up to this level... */
export const LIMIT_KNEE_DBFS = -6;
/** ...and nothing goes past this. */
export const LIMIT_CEILING_DBFS = -1;
export const LIMIT_ATTACK_MS = 5;
export const LIMIT_RELEASE_MS = 50;

const FADE_SAMPLES = CLIP_FADE_MS * SAMPLES_PER_MS;
const OWNER_QUEUE_MAX = OWNER_QUEUE_MAX_MS * SAMPLES_PER_MS;
const DUCK_ATTACK_STEP = -DUCK_DB / (DUCK_ATTACK_MS * SAMPLES_PER_MS);
const DUCK_RELEASE_STEP = -DUCK_DB / (DUCK_RELEASE_MS * SAMPLES_PER_MS);
const FULL_SCALE = 32768;
const KNEE = FULL_SCALE * 10 ** (LIMIT_KNEE_DBFS / 20);
/** One step under -1 dBFS, so a sample rounded to 16 bits cannot land on it. */
const CEILING = Math.floor(FULL_SCALE * 10 ** (LIMIT_CEILING_DBFS / 20)) - 1;
/** A peak the limiter's gain has not caught yet is rounded off from here, still under the ceiling. */
const SAFETY_KNEE = FULL_SCALE * 10 ** (-2 / 20);

const DECODE = new Int16Array(256);
for (let byte = 0; byte < 256; byte += 1) DECODE[byte] = mulawDecodeSample(byte);

export type ClipEndReason = "done" | "stop" | "replaced" | "blocked" | "call_end";

export interface MixClip {
  id: string;
  samples: Int16Array;
}

export interface ClipEnd {
  /** The number `play` returned for this clip. */
  playId: number;
  clipId: string;
  durationMs: number;
  /** How much of the clip went to Twilio. */
  playedMs: number;
  ducked: boolean;
  endedBy: ClipEndReason;
}

export interface MixedFrame {
  /** 20 ms of mu-law for Twilio: the assistant, the owner's mic, and the clip, through the limiter. */
  wire: Uint8Array;
  /** The same 20 ms without the owner's mic, for portal listen, which gets the owner's mic on its own. */
  tap: Uint8Array;
  /**
   * The clip alone, ducked and faded, at the limiter's gain for the wire: what the clip adds to the
   * wire. For the owner's own tab while the owner holds the call, which plays neither the assistant's channel nor the owner's mic.
   */
  clip: Uint8Array;
  /** Marks to send right after this frame. */
  marks: string[];
}

export interface MixPull {
  frames: MixedFrame[];
  /** Plays whose first sample went out in these frames. */
  started: number[];
  ended: ClipEnd[];
}

/** Up to the knee nothing changes. Past it, tanh rounds the level off toward the ceiling. */
function softKnee(level: number, knee: number): number {
  if (level <= knee) return level;
  const room = CEILING - knee;
  return knee + room * Math.tanh((level - knee) / room);
}

/**
 * A soft limiter: an envelope with a 5 ms attack and 50 ms release sets the gain, so the level
 * follows a tanh knee above -6 dBFS toward a -1 dBFS ceiling. The 5 ms attack can let the start
 * of a sudden peak through, so each sample is also rounded off above -2 dBFS. Nothing is ever
 * hard-clipped and nothing reaches -1 dBFS.
 */
export class SoftLimiter {
  private envelope = 0;
  private readonly attack = 1 - Math.exp(-1 / (LIMIT_ATTACK_MS * SAMPLES_PER_MS));
  private readonly release = 1 - Math.exp(-1 / (LIMIT_RELEASE_MS * SAMPLES_PER_MS));

  /** The gain for this sample of the sum. */
  gain(sample: number): number {
    const level = Math.abs(sample);
    this.envelope += (level > this.envelope ? this.attack : this.release) * (level - this.envelope);
    return this.envelope > KNEE ? softKnee(this.envelope, KNEE) / this.envelope : 1;
  }

  /** A sample at the gain, never past the ceiling. */
  static apply(sample: number, gain: number): number {
    const value = sample * gain;
    const size = Math.abs(value);
    if (size <= SAFETY_KNEE) return value;
    const limited = softKnee(size, SAFETY_KNEE);
    return value < 0 ? -limited : limited;
  }
}

class ByteQueue {
  private chunks: Uint8Array[] = [];
  private head = 0;
  size = 0;

  push(bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    this.chunks.push(bytes);
    this.size += bytes.length;
  }

  /** Up to `count` bytes, oldest first. */
  take(count: number): Uint8Array {
    const out = new Uint8Array(Math.min(count, this.size));
    let filled = 0;
    while (filled < out.length) {
      const chunk = this.chunks[0];
      const n = Math.min(chunk.length - this.head, out.length - filled);
      out.set(chunk.subarray(this.head, this.head + n), filled);
      filled += n;
      this.head += n;
      if (this.head >= chunk.length) {
        this.chunks.shift();
        this.head = 0;
      }
    }
    this.size -= out.length;
    return out;
  }

  clear(): void {
    this.chunks = [];
    this.head = 0;
    this.size = 0;
  }
}

interface Voice {
  playId: number;
  clip: MixClip;
  pos: number;
  /** Samples left in its fade-out, or null while it plays on. */
  fading: number | null;
  endedBy: ClipEndReason;
  ducked: boolean;
  started: boolean;
}

export class SoundMixer {
  private voices: Voice[] = [];
  private readonly assistant = new ByteQueue();
  private readonly owner = new ByteQueue();
  /** Assistant bytes queued and mixed since the last reset. A mark waits for its byte to be mixed. */
  private assistantIn = 0;
  private assistantOut = 0;
  private marks: { at: number; name: string }[] = [];
  private ownerAt = Number.NEGATIVE_INFINITY;
  private speechAt = Number.NEGATIVE_INFINITY;
  private duckDb = 0;
  private tailUntil = Number.NEGATIVE_INFINITY;
  private limiter = new SoftLimiter();
  private plays = 0;

  /** Starts a clip and returns its play number. One plays at a time: a clip already playing fades out under the new one. */
  play(clip: MixClip): number {
    this.stopClip("replaced");
    this.plays += 1;
    this.voices.push({ playId: this.plays, clip, pos: 0, fading: null, endedBy: "done", ducked: false, started: false });
    return this.plays;
  }

  /** Fades the playing clip out over 15 ms. */
  stopClip(reason: Exclude<ClipEndReason, "done">): void {
    for (const voice of this.voices) {
      if (voice.fading !== null || voice.pos >= voice.clip.samples.length) continue;
      voice.fading = FADE_SAMPLES;
      voice.endedBy = reason;
    }
  }

  /** The clip playing now, not counting one that is fading out. */
  playing(): string | null {
    const voice = this.voices.find((item) => item.fading === null && item.pos < item.clip.samples.length);
    return voice?.clip.id ?? null;
  }

  pushAssistant(bytes: Uint8Array): void {
    this.assistant.push(bytes);
    this.assistantIn += bytes.length;
  }

  pushOwner(bytes: Uint8Array, now: number): void {
    this.owner.push(bytes);
    this.ownerAt = now;
    if (this.owner.size > OWNER_QUEUE_MAX) this.owner.take(this.owner.size - OWNER_QUEUE_MAX);
  }

  /** The owner's mic was going straight to Twilio until now: wait for its next frame instead of filling the lead without it. */
  ownerSeen(at: number): void {
    this.ownerAt = Math.max(this.ownerAt, at);
  }

  /** The owner handed back: stop waiting for the owner's mic. */
  ownerGone(): void {
    this.ownerAt = Number.NEGATIVE_INFINITY;
  }

  /** Queues a mark after the assistant audio queued so far. False when none is queued: it can go now. */
  pushMark(name: string): boolean {
    if (this.assistant.size === 0) return false;
    this.marks.push({ at: this.assistantIn, name });
    return true;
  }

  /** The callee is speaking: duck the clip. */
  speech(now: number): void {
    this.speechAt = now;
  }

  /** Twilio was told to drop the assistant audio. Returns the marks that were waiting on it, to send after the clear. */
  clearAssistant(): string[] {
    const names = this.marks.map((mark) => mark.name);
    this.marks = [];
    this.assistant.clear();
    this.assistantOut = this.assistantIn;
    return names;
  }

  /** True while a clip, its tail, or queued audio still needs pacing. */
  active(now: number): boolean {
    return this.voices.length > 0 || this.assistant.size > 0 || this.owner.size > 0 || now < this.tailUntil;
  }

  /** The frames due now. `wireEndsAt` is when Twilio runs out of the audio already sent. */
  pull(now: number, wireEndsAt: number): MixPull {
    const out: MixPull = { frames: [], started: [], ended: [] };
    let end = Math.max(now, wireEndsAt);
    for (;;) {
      const lead = end - now;
      if (lead + MIX_FRAME_MS > MAX_LEAD_MS || !this.hasAudio()) break;
      // A burst of the owner's mic is worked off up to the cap, so it does not add delay.
      if (lead >= TARGET_LEAD_MS && this.owner.size <= MIX_FRAME_SAMPLES) break;
      if (now - this.ownerAt < OWNER_LIVE_MS && this.owner.size < MIX_FRAME_SAMPLES) break;
      if (lead >= WAIT_MIN_LEAD_MS && this.assistant.size > 0 && this.assistant.size < MIX_FRAME_SAMPLES) break;
      end += MIX_FRAME_MS;
      out.frames.push(this.mixFrame(now, end, out));
    }
    return out;
  }

  /** Ends every clip at once, with no fade: the call ended, or Twilio's buffer was cleared under it. */
  finish(reason: ClipEndReason): ClipEnd[] {
    const ended = this.voices.map((voice) => this.ending(voice, reason));
    this.voices = [];
    return ended;
  }

  /** Back to an empty mixer, for the next clip. When the callee last spoke is kept, so a clip that starts right after still ducks. */
  reset(): void {
    this.voices = [];
    this.assistant.clear();
    this.owner.clear();
    this.assistantIn = 0;
    this.assistantOut = 0;
    this.marks = [];
    this.ownerAt = Number.NEGATIVE_INFINITY;
    this.duckDb = 0;
    this.tailUntil = Number.NEGATIVE_INFINITY;
    this.limiter = new SoftLimiter();
  }

  private hasAudio(): boolean {
    return this.voices.length > 0 || this.assistant.size > 0 || this.owner.size > 0;
  }

  private mixFrame(now: number, frameEnd: number, out: MixPull): MixedFrame {
    const ai = this.assistant.take(MIX_FRAME_SAMPLES);
    this.assistantOut += ai.length;
    const mic = this.owner.take(MIX_FRAME_SAMPLES);
    const duckTarget = now - this.speechAt < DUCK_HOLD_MS ? DUCK_DB : 0;
    for (const voice of this.voices) {
      if (voice.started) continue;
      voice.started = true;
      out.started.push(voice.playId);
    }
    const wire = new Uint8Array(MIX_FRAME_SAMPLES);
    const tap = new Uint8Array(MIX_FRAME_SAMPLES);
    const clipTap = new Uint8Array(MIX_FRAME_SAMPLES);
    for (let i = 0; i < MIX_FRAME_SAMPLES; i += 1) {
      if (this.duckDb > duckTarget) this.duckDb = Math.max(duckTarget, this.duckDb - DUCK_ATTACK_STEP);
      else if (this.duckDb < duckTarget) this.duckDb = Math.min(duckTarget, this.duckDb + DUCK_RELEASE_STEP);
      const duck = this.duckDb === 0 ? 1 : 10 ** (this.duckDb / 20);
      let clip = 0;
      for (const voice of this.voices) {
        const sample = this.voiceSample(voice);
        if (sample === null) continue;
        if (this.duckDb < -0.5) voice.ducked = true;
        clip += sample * duck;
      }
      const assistant = i < ai.length ? DECODE[ai[i]] : 0;
      const sum = assistant + (i < mic.length ? DECODE[mic[i]] : 0) + clip;
      const gain = this.limiter.gain(sum);
      wire[i] = mulawEncodeSample(Math.round(SoftLimiter.apply(sum, gain)));
      tap[i] = mulawEncodeSample(Math.round(SoftLimiter.apply(assistant + clip, gain)));
      clipTap[i] = mulawEncodeSample(Math.round(SoftLimiter.apply(clip, gain)));
    }
    const left: Voice[] = [];
    for (const voice of this.voices) {
      if (voice.fading === 0 || voice.pos >= voice.clip.samples.length) out.ended.push(this.ending(voice, voice.endedBy));
      else left.push(voice);
    }
    if (left.length === 0 && this.voices.length > 0) this.tailUntil = frameEnd + CLIP_TAIL_MS;
    this.voices = left;
    const marks: string[] = [];
    while (this.marks.length > 0 && this.marks[0].at <= this.assistantOut) marks.push(this.marks.shift()!.name);
    return { wire, tap, clip: clipTap, marks };
  }

  /** The voice's next sample, faded when it is fading, or null once it has ended. */
  private voiceSample(voice: Voice): number | null {
    if (voice.pos >= voice.clip.samples.length || voice.fading === 0) return null;
    let sample = voice.clip.samples[voice.pos];
    voice.pos += 1;
    if (voice.fading !== null) {
      const step = FADE_SAMPLES - voice.fading + 1;
      sample *= 0.5 * (1 + Math.cos((Math.PI * step) / FADE_SAMPLES));
      voice.fading -= 1;
    }
    return sample;
  }

  private ending(voice: Voice, endedBy: ClipEndReason): ClipEnd {
    return {
      playId: voice.playId,
      clipId: voice.clip.id,
      durationMs: Math.round(voice.clip.samples.length / SAMPLES_PER_MS),
      playedMs: Math.round(voice.pos / SAMPLES_PER_MS),
      ducked: voice.ducked,
      endedBy,
    };
  }
}
