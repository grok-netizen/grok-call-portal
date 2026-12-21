import type { Logger } from "../logger.js";
import { FRAME_MS, mulawDecodeSample } from "./beep.js";
import type { HumanRegister } from "./bob-human.js";
import type { SynthesizeOpener } from "./fast-opener.js";

// BOB_HUMAN_ENABLED, the audio side. Rule 1: in the other person's long turn, Bob may drop a short "mm-hm". Rule 3:
// when his reply is slow, a short filler fills the air before it. Both are short clips in the call's own voice, rendered
// once per voice by xAI's text-to-speech (the endpoint FAST_OPENER_ENABLED already uses), kept in memory, and played
// straight into the call. No other voice and no other vendor: a clip that is not ready, or failed, is simply not played.

/** Rule 1: the other person has talked this long in their turn before Bob may drop a backchannel. */
export const BACKCHANNEL_AFTER_MS = 4_000;
/** Rule 1: at most one backchannel this often. */
export const BACKCHANNEL_GAP_MS = 6_000;
/** Rule 1: a breath in their turn, quiet this long after a run of voice, is where one fits. */
export const BACKCHANNEL_DIP_MS = 160;
/** Rule 1: the voice before that breath ran at least this long. */
export const BACKCHANNEL_RUN_MS = 800;
/** Rule 1: what Bob may say. Never the same twice in a row. */
export const BACKCHANNELS = ["Mm-hm.", "Yeah.", "Right.", "Got it."] as const;
/** Talk time counts the gaps between their words up to this long. */
const TALK_GAP_MS = 300;

/**
 * Rule 3: Bob's reply has not started this long after their turn ended, and xAI has not begun one (or the one it began is
 * only a tool call), so a filler goes first. A reply xAI has begun is left to come: a filler then would only sit ahead of it.
 */
export const FILLER_AFTER_MS = 700;
/** Rule 3: past this long after their turn ended with no words of theirs in, no filler. */
export const FILLER_WORDS_WAIT_MS = 1_500;
/** Rule 3: past this long after their turn ended, a filler is too late to sound like thinking. */
export const FILLER_LATEST_MS = 5_000;
/** Rule 3: what Bob may say, each at most once a call. Each is short, so a reply that comes during one waits little. */
export const FILLERS: Record<HumanRegister, readonly string[]> = {
  personal: ["Let me check.", "One sec.", "Okay, so...", "Just a sec.", "Hang on."],
  professional: ["One moment.", "Let me check.", "Just a moment.", "Checking now.", "Bear with me."],
};

/** The clips a call of this register may play. */
export function clipTexts(register: HumanRegister): string[] {
  return register === "personal" ? [...BACKCHANNELS, ...FILLERS.personal] : [...FILLERS.professional];
}

/** A clip longer than this is not what was asked for, so it is not played. */
export const BACKCHANNEL_MAX_MS = 900;
export const FILLER_MAX_MS = 900;
/** A 20 ms frame quieter than this, at a clip's start or end, is trimmed. */
const CLIP_FLOOR = 300;

/**
 * Rule 1, frame by frame. A backchannel fits in a breath of theirs (BACKCHANNEL_DIP_MS of quiet after at least
 * BACKCHANNEL_RUN_MS of voice), once their turn has run BACKCHANNEL_AFTER_MS, at most one every BACKCHANNEL_GAP_MS, never
 * the same as the last one. One try per breath. The caller says when Bob may make a sound at all.
 */
export class BackchannelPlanner {
  private turn: { talkMs: number; runMs: number; lastVoiceAt: number | null; tried: boolean } | null = null;
  private lastAt = Number.NEGATIVE_INFINITY;
  private last: string | null = null;

  turnStarted(): void {
    this.turn = { talkMs: 0, runMs: 0, lastVoiceAt: null, tried: false };
  }

  turnEnded(): void {
    this.turn = null;
  }

  /** The backchannel last played, if any. */
  previous(): string | null {
    return this.last;
  }

  /**
   * One inbound frame of theirs. Returns the backchannel to play now, or null. `pick` chooses one, never `exclude`, among
   * those ready to play. `may` says whether Bob may make a sound now: only asked once everything else fits.
   */
  frame(now: number, voice: boolean, may: () => boolean, pick: (exclude: string | null) => string | null): string | null {
    const turn = this.turn;
    if (!turn) return null;
    const gap = turn.lastVoiceAt === null ? null : now - turn.lastVoiceAt;
    if (voice) {
      turn.talkMs += gap !== null && gap <= TALK_GAP_MS ? gap : FRAME_MS;
      turn.runMs = gap !== null && gap < BACKCHANNEL_DIP_MS ? turn.runMs + gap : FRAME_MS;
      turn.lastVoiceAt = now;
      turn.tried = false;
      return null;
    }
    if (gap === null || gap < BACKCHANNEL_DIP_MS || turn.tried) return null;
    turn.tried = true;
    if (turn.talkMs < BACKCHANNEL_AFTER_MS || turn.runMs < BACKCHANNEL_RUN_MS) return null;
    if (now - this.lastAt < BACKCHANNEL_GAP_MS || !may()) return null;
    const clip = pick(this.last);
    if (!clip || clip === this.last) return null;
    this.lastAt = now;
    this.last = clip;
    return clip;
  }
}

/** One of `options`, never `exclude`, at random. Null when there is none. */
export function pickOne(options: readonly string[], exclude: string | null, random: () => number): string | null {
  const open = options.filter((option) => option !== exclude);
  if (open.length === 0) return null;
  return open[Math.min(open.length - 1, Math.floor(random() * open.length))];
}

/** The frames of a mu-law clip from its first frame of sound to its last, with one frame to spare at each end. */
export function trimClip(audio: Buffer): Buffer {
  const frame = (8000 * FRAME_MS) / 1000;
  const loud: boolean[] = [];
  for (let at = 0; at < audio.length; at += frame) {
    const slice = audio.subarray(at, Math.min(audio.length, at + frame));
    let sum = 0;
    for (const byte of slice) {
      const sample = mulawDecodeSample(byte);
      sum += sample * sample;
    }
    loud.push(slice.length > 0 && Math.sqrt(sum / slice.length) >= CLIP_FLOOR);
  }
  const first = loud.indexOf(true);
  if (first < 0) return Buffer.alloc(0);
  const last = loud.lastIndexOf(true);
  const start = Math.max(0, first - 1) * frame;
  const end = Math.min(audio.length, (last + 2) * frame);
  return Buffer.from(audio.subarray(start, end));
}

interface ClipEntry {
  audio: Buffer | null;
  failed: boolean;
}

/**
 * The clips, rendered by xAI's text-to-speech in each voice and language the calls use, kept for the life of the
 * server: a few short lines per voice. A render is asked for once. One that fails, comes back silent, or runs longer
 * than its kind allows is logged and never played.
 */
export class HumanClipBank {
  private entries = new Map<string, ClipEntry>();

  constructor(
    private readonly synthesize: SynthesizeOpener,
    private readonly log?: Logger,
  ) {}

  private key(voice: string, language: string, text: string): string {
    return `${voice}\u0000${language}\u0000${text}`;
  }

  /** Starts rendering what a call of this register may play, in its voice and language. Each clip is rendered once. */
  prepare(voice: string, language: string, register: HumanRegister): void {
    for (const text of clipTexts(register)) {
      const key = this.key(voice, language, text);
      if (this.entries.has(key)) continue;
      const entry: ClipEntry = { audio: null, failed: false };
      this.entries.set(key, entry);
      const maxMs = (BACKCHANNELS as readonly string[]).includes(text) ? BACKCHANNEL_MAX_MS : FILLER_MAX_MS;
      this.synthesize({ text, voice, language }).then(
        (audio) => {
          const trimmed = trimClip(audio);
          const ms = (trimmed.length / 8000) * 1000;
          if (trimmed.length === 0 || ms > maxMs) {
            entry.failed = true;
            this.log?.warn("human clip not used", { text, voice, ms: Math.round(ms) });
            return;
          }
          entry.audio = trimmed;
        },
        (error: unknown) => {
          entry.failed = true;
          this.log?.warn("human clip render failed", { text, voice, message: error instanceof Error ? error.message : String(error) });
        },
      );
    }
  }

  /** The clip, if it is ready. Rendered clips are kept, so this can be asked again. */
  take(voice: string, language: string, text: string): Buffer | null {
    return this.entries.get(this.key(voice, language, text))?.audio ?? null;
  }
}
