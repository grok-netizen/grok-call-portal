const SAMPLE_RATE = 8000;
const FRAME_SAMPLES = 160;
export const FRAME_MS = 20;
const QUIET_RMS = 450;
const TONE_RATIO = 40;
const NEAR_HZ = 90;
const STEADY_HZ = 50;
const MIN_BEEP_MS = 100;

const TONE_BINS: number[] = [];
for (let hz = 300; hz <= 2500; hz += 20) TONE_BINS.push(hz);

export interface BeepHit {
  startMs: number;
  hz: number;
  durationMs: number;
}

export type FrameKind = "quiet" | "speech" | "tone";

/**
 * A frame quieter than the beep detector can still be a note of the screener's hold melody. iOS Live
 * Screening's loop (calls d1494282 and 746087b2) sits around rms 200 to 2000, under QUIET_RMS, so the
 * beep rule never calls it a tone. Pitch is measured from here up.
 */
export const PITCH_RMS = 150;

export interface AudioFrame {
  atMs: number;
  kind: FrameKind;
  hz: number | null;
  beep: BeepHit | null;
  rms: number;
  /** Peak Goertzel bin over the mean bin. Vowels sit well above steady noise. */
  peakMean: number;
  /** Dominant bin when the frame is loud enough to have a pitch, including speech and a quiet melody. */
  pitchHz: number | null;
  /** Peak bin over the strongest bin more than 90 Hz away. 0 when there is no pitch. */
  pitchRatio: number;
}

export function mulawDecodeSample(byte: number): number {
  const value = (~byte) & 0xff;
  const sign = value & 0x80;
  const exponent = (value >> 4) & 0x07;
  const mantissa = value & 0x0f;
  let sample = ((mantissa << 3) + 0x84) << exponent;
  sample -= 0x84;
  return sign ? -sample : sample;
}

export function mulawEncodeSample(sample: number): number {
  const MULAW_CLIP = 32635;
  const sign = sample < 0 ? 0x80 : 0;
  let magnitude = sample < 0 ? -sample : sample;
  if (magnitude > MULAW_CLIP) magnitude = MULAW_CLIP;
  magnitude += 0x84;
  let exponent = 7;
  for (let mask = 0x4000; (magnitude & mask) === 0 && exponent > 0; exponent -= 1, mask >>= 1) {
    // Walk down to the highest set bit.
  }
  const mantissa = (magnitude >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}

export function encodeMulaw(samples: ArrayLike<number>): Uint8Array {
  const bytes = new Uint8Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) bytes[i] = mulawEncodeSample(samples[i]);
  return bytes;
}

function goertzelPower(samples: Int16Array, offset: number, freq: number): number {
  const omega = (2 * Math.PI * freq) / SAMPLE_RATE;
  const coeff = 2 * Math.cos(omega);
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < FRAME_SAMPLES; i += 1) {
    s0 = samples[offset + i] + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  return s1 * s1 + s2 * s2 - coeff * s1 * s2;
}

function classify(samples: Int16Array, offset: number): {
  kind: FrameKind;
  hz: number | null;
  rms: number;
  peakMean: number;
  pitchHz: number | null;
  pitchRatio: number;
} {
  let sum = 0;
  for (let i = 0; i < FRAME_SAMPLES; i += 1) {
    const sample = samples[offset + i];
    sum += sample * sample;
  }
  const rms = Math.sqrt(sum / FRAME_SAMPLES);
  if (rms < PITCH_RMS) return { kind: "quiet", hz: null, rms, peakMean: 0, pitchHz: null, pitchRatio: 0 };
  let peakHz = TONE_BINS[0];
  let peak = 0;
  let powerSum = 0;
  const powers: number[] = [];
  for (const hz of TONE_BINS) {
    const power = goertzelPower(samples, offset, hz);
    powers.push(power);
    powerSum += power;
    if (power > peak) {
      peak = power;
      peakHz = hz;
    }
  }
  const peakMean = powerSum > 0 ? peak / (powerSum / powers.length) : 0;
  let far = 0;
  for (let i = 0; i < TONE_BINS.length; i += 1) {
    if (Math.abs(TONE_BINS[i] - peakHz) <= NEAR_HZ) continue;
    if (powers[i] > far) far = powers[i];
  }
  const pitchRatio = far > 0 ? peak / far : 0;
  const pitch = { pitchHz: peakHz, pitchRatio };
  // A beep is still a loud, pure tone. The hold melody is quieter and less pure, and stays "quiet" here.
  if (rms < QUIET_RMS) return { kind: "quiet", hz: null, rms, peakMean: 0, ...pitch };
  if (far > 0 && pitchRatio >= TONE_RATIO) return { kind: "tone", hz: peakHz, rms, peakMean, ...pitch };
  return { kind: "speech", hz: null, rms, peakMean, ...pitch };
}

export class InboundBeepDetector {
  private pending = new Int16Array(0);
  private samplesSeen = 0;
  private runHz: number | null = null;
  private runStartSample = 0;
  private runFrames = 0;
  private runHzSum = 0;

  elapsedMs(): number {
    return Math.round((this.samplesSeen / SAMPLE_RATE) * 1000);
  }

  pushMulaw(bytes: Uint8Array): AudioFrame[] {
    const decoded = new Int16Array(bytes.length);
    for (let i = 0; i < bytes.length; i += 1) decoded[i] = mulawDecodeSample(bytes[i]);
    const merged = new Int16Array(this.pending.length + decoded.length);
    merged.set(this.pending, 0);
    merged.set(decoded, this.pending.length);
    const frames: AudioFrame[] = [];
    let offset = 0;
    while (merged.length - offset >= FRAME_SAMPLES) {
      frames.push(this.consume(merged, offset));
      offset += FRAME_SAMPLES;
    }
    this.pending = merged.slice(offset);
    return frames;
  }

  private consume(samples: Int16Array, offset: number): AudioFrame {
    const atMs = Math.round((this.samplesSeen / SAMPLE_RATE) * 1000);
    this.samplesSeen += FRAME_SAMPLES;
    const { kind, hz, rms, peakMean, pitchHz, pitchRatio } = classify(samples, offset);
    let beep: BeepHit | null = null;
    if (kind === "tone" && hz != null && this.runHz != null && Math.abs(hz - this.runHz) <= STEADY_HZ) {
      this.runFrames += 1;
      this.runHzSum += hz;
      this.runHz = this.runHzSum / this.runFrames;
    } else {
      beep = this.finishRun();
      if (kind === "tone" && hz != null) {
        this.runHz = hz;
        this.runStartSample = this.samplesSeen - FRAME_SAMPLES;
        this.runFrames = 1;
        this.runHzSum = hz;
      }
    }
    return { atMs, kind, hz: kind === "tone" ? hz : null, beep, rms, peakMean, pitchHz, pitchRatio };
  }

  private finishRun(): BeepHit | null {
    if (this.runHz == null || this.runFrames === 0) {
      this.runHz = null;
      this.runFrames = 0;
      this.runHzSum = 0;
      return null;
    }
    const durationMs = this.runFrames * FRAME_MS;
    const startMs = Math.round((this.runStartSample / SAMPLE_RATE) * 1000);
    const hz = Math.round(this.runHzSum / this.runFrames);
    this.runHz = null;
    this.runFrames = 0;
    this.runHzSum = 0;
    if (durationMs < MIN_BEEP_MS) return null;
    return { startMs, hz, durationMs };
  }
}

/** A real voicemail beep after a call screener (REX, call 746087b2): 300 to 1100 Hz, steady within 25 Hz. */
export const VM_BEEP_MIN_HZ = 300;
export const VM_BEEP_MAX_HZ = 1100;
const VM_BEEP_STEADY_HZ = 25;
export const VM_BEEP_MIN_MS = 250;
export const VM_BEEP_MAX_MS = 1200;
export const VM_BEEP_QUIET_BEFORE_MS = 250;
/** No other tone this close on either side. Hold-melody notes and repeated chimes have one. */
export const VM_BEEP_LONE_MS = 2_000;

/**
 * One steady tone with quiet before it and no other tone within 2 s, which covers the 700 ms after it.
 * The frame where the tone starts is partly quiet and reads as speech, so one such frame is allowed
 * between the quiet and the tone. frames must run through the 2 s after the beep. Tones before
 * ignoreTonesBeforeMs, from a screener hold that has ended, do not count.
 */
export function isIsolatedVmBeep(
  frames: readonly AudioFrame[],
  beep: BeepHit,
  ignoreTonesBeforeMs = Number.NEGATIVE_INFINITY,
): boolean {
  if (beep.hz < VM_BEEP_MIN_HZ || beep.hz > VM_BEEP_MAX_HZ) return false;
  if (beep.durationMs < VM_BEEP_MIN_MS || beep.durationMs > VM_BEEP_MAX_MS) return false;
  const startMs = beep.startMs;
  const endMs = beep.startMs + beep.durationMs;
  const run = frames.filter((frame) => frame.atMs >= startMs && frame.atMs < endMs);
  const steady = run.every((frame) => frame.kind === "tone" && frame.hz != null && Math.abs(frame.hz - beep.hz) <= VM_BEEP_STEADY_HZ);
  if (run.length === 0 || !steady) return false;
  const before = frames.filter((frame) => frame.atMs < startMs);
  let index = before.length - 1;
  if (before[index]?.kind === "speech") index -= 1;
  let quietMs = 0;
  for (; index >= 0 && quietMs < VM_BEEP_QUIET_BEFORE_MS && before[index].kind === "quiet"; index -= 1) quietMs += FRAME_MS;
  if (quietMs < VM_BEEP_QUIET_BEFORE_MS) return false;
  const after = frames.filter((frame) => frame.atMs >= endMs && frame.atMs < endMs + VM_BEEP_LONE_MS);
  if (after.length * FRAME_MS < VM_BEEP_LONE_MS) return false;
  return !frames.some(
    (frame) =>
      frame.kind === "tone" &&
      frame.atMs >= ignoreTonesBeforeMs &&
      ((frame.atMs >= startMs - VM_BEEP_LONE_MS && frame.atMs < startMs) || (frame.atMs >= endMs && frame.atMs < endMs + VM_BEEP_LONE_MS)),
  );
}

export function toneSamples(hz: number, durationMs: number, amplitude = 12000): Int16Array {
  const count = Math.round((SAMPLE_RATE * durationMs) / 1000);
  const samples = new Int16Array(count);
  for (let i = 0; i < count; i += 1) {
    samples[i] = Math.round(Math.sin((2 * Math.PI * hz * i) / SAMPLE_RATE) * amplitude);
  }
  return samples;
}

function unitNoise(index: number): number {
  const value = Math.sin(index * 12.9898) * 43758.5453;
  return value - Math.floor(value);
}

export function speechSamples(durationMs: number, fundamentalHz = 180): Int16Array {
  const count = Math.round((SAMPLE_RATE * durationMs) / 1000);
  const samples = new Int16Array(count);
  const harmonics: number[] = [];
  for (let n = 1; n <= 7; n += 1) {
    const hz = fundamentalHz * n;
    if (hz < SAMPLE_RATE / 2) harmonics.push(hz);
  }
  for (let i = 0; i < count; i += 1) {
    let value = 0;
    for (let h = 0; h < harmonics.length; h += 1) {
      const weight = 1 / (h + 1);
      value += Math.sin((2 * Math.PI * harmonics[h] * i) / SAMPLE_RATE) * weight;
    }
    value += (unitNoise(i) - 0.5) * 0.15;
    samples[i] = Math.round((value / 2.4) * 9000);
  }
  return samples;
}

export function noiseSamples(durationMs: number, amplitude = 6000): Int16Array {
  const count = Math.round((SAMPLE_RATE * durationMs) / 1000);
  const samples = new Int16Array(count);
  for (let i = 0; i < count; i += 1) samples[i] = Math.round((unitNoise(i + 17) * 2 - 1) * amplitude);
  return samples;
}
