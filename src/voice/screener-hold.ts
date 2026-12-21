import { FRAME_MS, PITCH_RMS, type AudioFrame } from "./beep.js";

/**
 * iOS Live Screening's hold melody (calls d1494282 and 746087b2): after the screener prompt it loops
 * G4, B4, D5, and F5 about every 6.2 s until the callee acts. On the real recording those notes are not
 * the beep detector's tones. Most of them sit under its quiet floor, and the rest are not pure enough
 * (peak/far of 40). A pure sine passes the beep rule and the melody does not, so the hold has its own.
 */
export const HOLD_WINDOW_MS = 4_000;
export const HOLD_MIN_PITCHES = 3;
/** Pitches more than this far apart are distinct notes. */
export const HOLD_PITCH_APART_HZ = 60;
/** A pitch counts once this many melody frames sit on it, so a stray frame at a note change does not. */
const HOLD_PITCH_MIN_FRAMES = 3;
/**
 * Share of the 4 s window that has to be melody. The real loop is about 40 to 50 percent, with the B4
 * notes weaker than the others. Speech on those calls stays under this.
 */
export const HOLD_TONE_SHARE = 0.4;
/** rms and peak/far of a melody frame. Matched to the two Asif recordings, not to a pure tone. */
export const HOLD_RMS = PITCH_RMS;
export const HOLD_PITCH_RATIO = 6;
/**
 * A hole longer than this is not the looping melody. The real loop's longest quiet break is about 860 ms.
 */
export const HOLD_MAX_QUIET_GAP_MS = 800;
/**
 * The hold is over once this long passes with no melody frame. The loop's own breaks are about 860 ms, so
 * this stays up through the music. Real speech on these calls has a longer break (about 1.3 s), and a
 * 1.5 s cap never elapsed while someone was talking, so the hold would have stayed up over a person.
 */
export const HOLD_END_NO_TONE_MS = 1_100;

export type ScreenerHoldChange = { kind: "started"; pitches: number[] } | { kind: "ended" };

/**
 * A hold starts when the last 4 s are at least 40% melody frames on 3 or more pitches, with no quiet gap
 * over 800 ms. It ends after 1.1 s with no melody frame.
 */
export class ScreenerHold {
  active = false;
  /** When the last hold ended. Its notes do not count against a later beep. */
  endedAtMs = Number.NEGATIVE_INFINITY;
  private window: AudioFrame[] = [];
  private lastToneEndMs: number | null = null;

  push(frame: AudioFrame): ScreenerHoldChange | null {
    const endMs = frame.atMs + FRAME_MS;
    if (this.melodyHz(frame) != null) this.lastToneEndMs = endMs;
    if (this.active) {
      if (this.lastToneEndMs == null || endMs - this.lastToneEndMs < HOLD_END_NO_TONE_MS) return null;
      this.active = false;
      this.endedAtMs = endMs;
      this.window = [];
      return { kind: "ended" };
    }
    this.window.push(frame);
    while (this.window.length > 0 && this.window[0].atMs < endMs - HOLD_WINDOW_MS) this.window.shift();
    const pitches = this.holdPitches(endMs);
    if (!pitches) return null;
    this.active = true;
    this.window = [];
    return { kind: "started", pitches };
  }

  private melodyHz(frame: AudioFrame): number | null {
    if (frame.pitchHz == null || frame.rms < HOLD_RMS || frame.pitchRatio < HOLD_PITCH_RATIO) return null;
    return frame.pitchHz;
  }

  private holdPitches(endMs: number): number[] | null {
    if (this.window.length === 0 || this.window[0].atMs > endMs - HOLD_WINDOW_MS) return null;
    const notes: { hz: number; frames: number }[] = [];
    let tones = 0;
    let quietMs = 0;
    for (const frame of this.window) {
      const hz = this.melodyHz(frame);
      if (frame.rms < HOLD_RMS) {
        quietMs += FRAME_MS;
        if (quietMs > HOLD_MAX_QUIET_GAP_MS) return null;
        continue;
      }
      quietMs = 0;
      if (hz == null) continue;
      tones += 1;
      const note = notes.find((candidate) => Math.abs(candidate.hz - hz) <= HOLD_PITCH_APART_HZ);
      if (note) note.frames += 1;
      else notes.push({ hz, frames: 1 });
    }
    if (tones < HOLD_TONE_SHARE * this.window.length) return null;
    const pitches = notes.filter((note) => note.frames >= HOLD_PITCH_MIN_FRAMES).map((note) => note.hz);
    return pitches.length >= HOLD_MIN_PITCHES ? pitches.sort((a, b) => a - b) : null;
  }
}
