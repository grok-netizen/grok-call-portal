import { FRAME_MS, mulawDecodeSample, type FrameKind } from "./beep.js";

const SAMPLE_RATE = 8000;
const FRAME_SAMPLES = (SAMPLE_RATE * FRAME_MS) / 1000;

/** Keep guarding briefly after the last outbound chunk so the echo tail is ignored. */
export const ECHO_TAIL_MS = 250;
/** Recent outbound level is the RMS of about the last 200 ms we sent. */
export const ECHO_WINDOW_MS = 200;
/** Inbound under this, during playback, is echo on a weak line, not a person. */
export const ECHO_RMS_FLOOR = 900;
export const ECHO_OUTBOUND_RATIO = 0.5;
/**
 * Peak bin over the mean bin, on the same Goertzel bins the beep detector uses.
 * A pure tone is already classified as a tone (peak/far >= 40). Steady noise
 * stays under about 10. Voiced speech stays above about 14.
 */
export const SPEECH_PEAK_MEAN_MIN = 12;

export interface BargeFrame {
  kind: FrameKind;
  rms: number;
  peakMean: number;
}

export class EchoGuard {
  private recent: number[] = [];
  private playUntil = 0;

  constructor(private readonly now: () => number = Date.now) {}

  noteOutboundMulaw(bytes: Uint8Array): void {
    const now = this.now();
    const durationMs = (bytes.length / SAMPLE_RATE) * 1000;
    this.playUntil = Math.max(now, this.playUntil) + durationMs;
    let offset = 0;
    while (offset + FRAME_SAMPLES <= bytes.length) {
      let sum = 0;
      for (let i = 0; i < FRAME_SAMPLES; i += 1) {
        const sample = mulawDecodeSample(bytes[offset + i]);
        sum += sample * sample;
      }
      this.recent.push(Math.sqrt(sum / FRAME_SAMPLES));
      offset += FRAME_SAMPLES;
    }
    const keep = Math.round(ECHO_WINDOW_MS / FRAME_MS);
    if (this.recent.length > keep) this.recent.splice(0, this.recent.length - keep);
  }

  noteCleared(): void {
    this.playUntil = Math.min(this.playUntil, this.now());
  }

  /** True while outbound audio, plus a short tail, can still be echoing back. */
  coversPlayback(): boolean {
    return this.guarding();
  }

  /** When the echo tail of the audio sent so far ends, or 0 before any was sent. */
  guardedUntil(): number {
    return this.recent.length === 0 ? 0 : this.playUntil + ECHO_TAIL_MS;
  }

  /**
   * Speech-like, and louder than the assistant's echo while that audio is still in the air.
   * `holdPlayback` keeps the level check on until Twilio has played the audio back,
   * which can be later than the local send clock.
   */
  accepts(frame: BargeFrame, holdPlayback = false): boolean {
    if (frame.kind !== "speech") return false;
    if (!(frame.peakMean >= SPEECH_PEAK_MEAN_MIN)) return false;
    if (!this.guarding() && !holdPlayback) return true;
    if (this.recent.length === 0) return true;
    return frame.rms >= Math.max(ECHO_RMS_FLOOR, ECHO_OUTBOUND_RATIO * this.recentRms());
  }

  private guarding(): boolean {
    if (this.recent.length === 0) return false;
    return this.now() <= this.playUntil + ECHO_TAIL_MS;
  }

  private recentRms(): number {
    let sum = 0;
    for (const rms of this.recent) sum += rms * rms;
    return Math.sqrt(sum / this.recent.length);
  }
}
