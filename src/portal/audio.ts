import { mulawDecodeSample, mulawEncodeSample } from "../voice/beep.js";

export { mulawDecodeSample, mulawEncodeSample };

/** 8 kHz mu-law bytes to floats in the range the browser player expects. */
export function muLawToFloat(bytes: Uint8Array): Float32Array {
  const out = new Float32Array(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) out[i] = mulawDecodeSample(bytes[i] ?? 0) / 32768;
  return out;
}

export function resampleLinear(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (input.length === 0) return new Float32Array();
  if (fromRate === toRate) return new Float32Array(input);
  const outLen = Math.max(1, Math.round((input.length * toRate) / fromRate));
  const out = new Float32Array(outLen);
  const step = fromRate / toRate;
  const last = input.length - 1;
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * step;
    const left = Math.min(last, Math.floor(pos));
    const right = Math.min(last, left + 1);
    const mix = pos - left;
    out[i] = (input[left] ?? 0) * (1 - mix) + (input[right] ?? 0) * mix;
  }
  return out;
}

export interface DecimateState {
  pos: number;
  buf: number[];
  previous: number;
}

export function createDecimateState(): DecimateState {
  return { pos: 0, buf: [], previous: 0 };
}

/**
 * Downsample to 8 kHz. A moving average of ceil(fromRate/8000) samples runs
 * before each pick. The read position, the recent window, and the previous
 * sample stay on `state` so 128-sample blocks match one continuous pass.
 */
export function decimateTo8k(state: DecimateState, input: ArrayLike<number>, fromRate: number): Float32Array {
  const step = fromRate / 8000;
  const win = Math.max(1, Math.ceil(fromRate / 8000));
  for (let i = 0; i < input.length; i += 1) {
    const sample = input[i] ?? 0;
    state.buf.push(sample);
    state.previous = sample;
  }
  const out: number[] = [];
  while (state.pos < state.buf.length) {
    const index = state.pos;
    const i0 = Math.floor(index);
    const frac = index - i0;
    if (frac > 0 && i0 + 1 >= state.buf.length) break;
    const averageAt = (at: number): number => {
      if (state.buf.length === 0) return state.previous;
      const clamped = at < 0 ? 0 : at >= state.buf.length ? state.buf.length - 1 : at;
      const from = Math.max(0, clamped - win + 1);
      let sum = 0;
      let count = 0;
      for (let j = from; j <= clamped; j += 1) {
        sum += state.buf[j] ?? 0;
        count += 1;
      }
      return count === 0 ? state.previous : sum / count;
    };
    const left = averageAt(i0);
    const right = frac === 0 ? left : averageAt(i0 + 1);
    out.push(left * (1 - frac) + right * frac);
    state.pos += step;
  }
  const keepFrom = Math.max(0, Math.floor(state.pos) - win);
  if (keepFrom > 0) {
    state.buf.splice(0, keepFrom);
    state.pos -= keepFrom;
  }
  return Float32Array.from(out);
}

export interface ResampleState {
  pos: number;
  buf: number[];
}

export function createResampleState(): ResampleState {
  return { pos: 0, buf: [] };
}

/**
 * Linear resample that continues across calls. Samples that need the next
 * frame stay on `state`, so a 20 ms chunk does not clamp its tail.
 */
export function resampleStream(
  state: ResampleState,
  input: ArrayLike<number>,
  fromRate: number,
  toRate: number,
): Float32Array {
  if (input.length === 0) return new Float32Array();
  if (fromRate === toRate) {
    const same = new Float32Array(input.length);
    for (let i = 0; i < input.length; i += 1) same[i] = input[i] ?? 0;
    return same;
  }
  for (let i = 0; i < input.length; i += 1) state.buf.push(input[i] ?? 0);
  const step = fromRate / toRate;
  const out: number[] = [];
  while (state.pos < state.buf.length) {
    const pos = state.pos;
    const i0 = Math.floor(pos);
    const frac = pos - i0;
    if (i0 >= state.buf.length) break;
    if (frac > 0 && i0 + 1 >= state.buf.length) break;
    const left = state.buf[i0] ?? 0;
    const right = frac === 0 ? left : (state.buf[i0 + 1] ?? left);
    out.push(left * (1 - frac) + right * frac);
    state.pos += step;
  }
  const keepFrom = Math.max(0, Math.floor(state.pos));
  if (keepFrom > 0 && keepFrom <= state.buf.length) {
    state.buf.splice(0, keepFrom);
    state.pos -= keepFrom;
  }
  return Float32Array.from(out);
}

/** Average every channel. A mic that arrives on channel 1 is not dropped. */
export function downmixChannels(channels: ArrayLike<ArrayLike<number>>): Float32Array {
  let length = 0;
  let count = 0;
  for (let c = 0; c < channels.length; c += 1) {
    const channel = channels[c];
    if (!channel || channel.length === 0) continue;
    count += 1;
    if (channel.length > length) length = channel.length;
  }
  const mixed = new Float32Array(length);
  if (count === 0) return mixed;
  for (let c = 0; c < channels.length; c += 1) {
    const channel = channels[c];
    if (!channel) continue;
    for (let i = 0; i < channel.length; i += 1) mixed[i] += channel[i] ?? 0;
  }
  if (count > 1) {
    for (let i = 0; i < mixed.length; i += 1) mixed[i] /= count;
  }
  return mixed;
}

/** RMS of one mu-law frame, 0 for digital silence. */
export function mulawFrameLevel(bytes: ArrayLike<number>): number {
  if (bytes.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i] ?? 0;
    const value = (~byte) & 0xff;
    const sign = value & 0x80;
    const exponent = (value >> 4) & 0x07;
    const mantissa = value & 0x0f;
    let sample = ((mantissa << 3) + 0x84) << exponent;
    sample -= 0x84;
    if (sign) sample = -sample;
    const unit = sample / 32768;
    sum += unit * unit;
  }
  return Math.sqrt(sum / bytes.length);
}

/** A sent frame under this RMS is a dead mic. The mic goes out at MIC_HEADROOM, so this is 0.002 on the raw mic. */
export const MIC_SILENCE_RMS = 0.001;
export const MIC_SILENCE_MS = 3000;

/** The owner's mic is sent at half level, about -6 dB, so a loud voice lands near the assistant's level instead of at the clamp. */
export const MIC_HEADROOM = 0.5;
/** After the headroom, samples above this, about -8 dBFS, go through a soft knee. */
export const MIC_LIMIT_KNEE = 0.4;
/** Nothing the mic sends goes past this, about -5.2 dBFS, well under the mu-law clamp. */
export const MIC_LIMIT_CEILING = 0.55;
/** A burst after digital silence fades in, and fades out before the next silence, over 40 samples: 5 ms at 8 kHz. */
export const MIC_FADE_SAMPLES = 40;
/** This many 8 kHz samples of digital silence in a row, 2 ms, end a burst. */
export const MIC_GATE_SAMPLES = 16;
/** A mic sample under this counts as digital silence. */
export const MIC_SILENT_LEVEL = 0.0001;

/** Headroom, then a soft limit: unchanged up to the knee, and never past the ceiling. */
export function limitMicSample(sample: number): number {
  const scaled = sample * MIC_HEADROOM;
  const size = Math.abs(scaled);
  if (size <= MIC_LIMIT_KNEE) return scaled;
  const room = MIC_LIMIT_CEILING - MIC_LIMIT_KNEE;
  const limited = MIC_LIMIT_KNEE + room * Math.tanh((size - MIC_LIMIT_KNEE) / room);
  return scaled < 0 ? -limited : limited;
}

export interface MicShapeState {
  /** Shaped samples not sent yet. The delay lets a burst's last 5 ms fade out once the silence after it shows. */
  pending: number[];
  /** Digital silence samples in a row. It starts as silence, so the first burst fades in. */
  quiet: number;
  /** How far the current burst is into its fade-in. */
  rampIn: number;
}

export function createMicShapeState(): MicShapeState {
  return { pending: [], quiet: MIC_GATE_SAMPLES, rampIn: MIC_FADE_SAMPLES };
}

/**
 * The 8 kHz mic signal as it goes to the call: headroom and the soft limit, and a short fade at
 * each edge of a burst that a gated mic cuts out of digital silence, so the edges do not click.
 * Output runs MIC_FADE_SAMPLES + MIC_GATE_SAMPLES behind the input, 7 ms.
 */
export function shapeMic(state: MicShapeState, input: ArrayLike<number>): Float32Array {
  const out: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    let sample = limitMicSample(input[i] ?? 0);
    if (Math.abs(sample) < MIC_SILENT_LEVEL) {
      state.quiet += 1;
    } else {
      if (state.quiet >= MIC_GATE_SAMPLES) state.rampIn = 0;
      state.quiet = 0;
      if (state.rampIn < MIC_FADE_SAMPLES) {
        state.rampIn += 1;
        sample *= state.rampIn / (MIC_FADE_SAMPLES + 1);
      }
    }
    state.pending.push(sample);
    if (state.quiet === MIC_GATE_SAMPLES) {
      // The burst ended just before this run of silence. Its last samples are still pending.
      const end = state.pending.length - 1 - MIC_GATE_SAMPLES;
      for (let k = 0; k < MIC_FADE_SAMPLES && end - k >= 0; k += 1) {
        state.pending[end - k] = (state.pending[end - k] ?? 0) * ((k + 1) / (MIC_FADE_SAMPLES + 1));
      }
    }
    if (state.pending.length > MIC_FADE_SAMPLES + MIC_GATE_SAMPLES) out.push(state.pending.shift() ?? 0);
  }
  return Float32Array.from(out);
}

export function mulawFrameSilent(bytes: ArrayLike<number>): boolean {
  return mulawFrameLevel(bytes) < MIC_SILENCE_RMS;
}

/**
 * During a takeover the callee still plays, and the mic keeps echo cancellation
 * on. Assistant audio and sidetone stay off so the mic is not played back: a
 * soundboard clip the owner plays comes alone on channel 2 instead, only to the page
 * holding the call. Any other page hears the clip in channel 1.
 */
export function portalHearsFrame(holding: boolean, channel: number): boolean {
  return channel === 0 || channel === (holding ? 2 : 1);
}

/**
 * Callee samples to drop before the next render quantum. Lag past `ceiling`
 * starts a trim that drops at most `maxDrop` a quantum until `keep` is left,
 * so frames that land in a clump after a stall play late instead of being cut.
 */
export function calleeTrimDrop(backlog: number, trimming: boolean, ceiling: number, keep: number, maxDrop: number): number {
  if (!trimming && backlog <= ceiling) return 0;
  return Math.max(0, Math.min(maxDrop, backlog - keep));
}

/**
 * Browser AudioWorklet. The mu-law steps match src/voice/beep.ts. The mic goes out through
 * shapeMic: about 6 dB of headroom, a soft limit under the clamp, and 5 ms fades at burst edges.
 * Callee is channel 0 and assistant is channel 1. Playback waits for about
 * 120 ms. Twilio paces callee frames at 20 ms. Up to about 1.2 s of callee lag
 * plays late. Past that it trims back to about 0.4 s, at most 20 ms per
 * 128-sample quantum, from a ring of about 2 s. Assistant audio arrives in bursts
 * faster than real time, so it plays straight through from a ring of about
 * 30 s. It is dropped past that, or when the page posts { clear: 1 }: on Stop,
 * on Take over, and when the server says Twilio dropped it. The callee's own
 * audio never clears it, because line noise and echo cannot be told from a
 * barge-in here. Channel 2 is a soundboard clip on its own, which only the page
 * holding the call gets. It comes paced like the callee and plays from a ring of
 * about 2 s in the same output, which the mic's echo canceller hears. { clear: 1 }
 * drops it too, since Twilio dropped the clip with the assistant's audio, and
 * { clearClip: 1 } drops it alone when the owner stops the clip. { handback: 1 } puts what
 * is left of it ahead of the assistant's ring, where the rest of the clip now comes.
 * { clearCallee: 1 } drops the callee backlog that piled up while the browser had
 * the audio stopped, and the clip's with it, and { reset: 1 } drops every
 * channel when a listen stops. Every 5 s it posts { trimmedMs }: the callee
 * audio it trimmed or dropped since the last post.
 */
export const PORTAL_WORKLET_JS = `
const decimateTo8k = ${decimateTo8k.toString()};
const downmixChannels = ${downmixChannels.toString()};
const createResampleState = ${createResampleState.toString()};
const resampleStream = ${resampleStream.toString()};
const calleeTrimDrop = ${calleeTrimDrop.toString()};
const MIC_HEADROOM = ${MIC_HEADROOM};
const MIC_LIMIT_KNEE = ${MIC_LIMIT_KNEE};
const MIC_LIMIT_CEILING = ${MIC_LIMIT_CEILING};
const MIC_FADE_SAMPLES = ${MIC_FADE_SAMPLES};
const MIC_GATE_SAMPLES = ${MIC_GATE_SAMPLES};
const MIC_SILENT_LEVEL = ${MIC_SILENT_LEVEL};
const limitMicSample = ${limitMicSample.toString()};
const createMicShapeState = ${createMicShapeState.toString()};
const shapeMic = ${shapeMic.toString()};
class Ring {
  constructor(capacity) {
    this.buf = new Float32Array(capacity);
    this.read = 0;
    this.write = 0;
    this.size = 0;
    this.capacity = capacity;
  }
  push(samples) {
    const overflow = Math.max(0, this.size + samples.length - this.capacity);
    if (overflow > 0) this.drop(overflow);
    for (let i = 0; i < samples.length; i += 1) {
      this.buf[this.write] = samples[i];
      this.write = (this.write + 1) % this.capacity;
    }
    this.size = Math.min(this.capacity, this.size + samples.length);
    return overflow;
  }
  drop(count) {
    const n = Math.min(count, this.size);
    this.read = (this.read + n) % this.capacity;
    this.size -= n;
  }
  pull() {
    if (this.size === 0) return 0;
    const sample = this.buf[this.read];
    this.read = (this.read + 1) % this.capacity;
    this.size -= 1;
    return sample;
  }
}

function muLawDecode(byte) {
  const value = (~byte) & 0xff;
  const sign = value & 0x80;
  const exponent = (value >> 4) & 0x07;
  const mantissa = value & 0x0f;
  let sample = ((mantissa << 3) + 0x84) << exponent;
  sample -= 0x84;
  return (sign ? -sample : sample) / 32768;
}

class MixPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.rings = [new Ring(Math.ceil(sampleRate * 2)), new Ring(Math.ceil(sampleRate * 30)), new Ring(Math.ceil(sampleRate * 2))];
    this.resample = [createResampleState(), createResampleState(), createResampleState()];
    this.prime = Math.ceil(sampleRate * 0.12);
    this.ceiling = Math.ceil(sampleRate * 1.2);
    this.keep = Math.ceil(sampleRate * 0.4);
    this.maxDrop = Math.ceil(sampleRate * 0.02);
    this.trimming = false;
    this.trimmed = 0;
    this.statsEvery = Math.round(sampleRate * 5);
    this.statsClock = 0;
    this.started = false;
    this.port.onmessage = (event) => {
      if (event.data.clear === 1) {
        this.clearAssistant();
        this.clearClip();
        return;
      }
      if (event.data.clearClip === 1) {
        this.clearClip();
        return;
      }
      if (event.data.handback === 1) {
        this.handBack();
        return;
      }
      if (event.data.clearCallee === 1) {
        this.clearCallee();
        return;
      }
      if (event.data.reset === 1) {
        this.reset();
        return;
      }
      const mulaw = event.data.mulaw;
      const floats = new Float32Array(mulaw.length);
      for (let i = 0; i < mulaw.length; i += 1) floats[i] = muLawDecode(mulaw[i]);
      const channel = event.data.ch === 1 || event.data.ch === 2 ? event.data.ch : 0;
      const pcm = resampleStream(this.resample[channel], floats, 8000, sampleRate);
      if (!pcm.length) return;
      const lost = this.rings[channel].push(pcm);
      if (channel === 0) this.trimmed += lost;
    };
  }
  clearAssistant() {
    this.rings[1].drop(this.rings[1].size);
    this.resample[1] = createResampleState();
  }
  clearClip() {
    this.rings[2].drop(this.rings[2].size);
    this.resample[2] = createResampleState();
  }
  handBack() {
    // The rest of the clip comes on channel 1 now, right after what this ring holds of it.
    const held = new Float32Array(this.rings[2].size);
    for (let i = 0; i < held.length; i += 1) held[i] = this.rings[2].pull();
    this.rings[1].push(held);
    this.resample[1] = this.resample[2];
    this.resample[2] = createResampleState();
  }
  clearCallee() {
    this.trimmed += this.rings[0].size;
    this.rings[0].drop(this.rings[0].size);
    this.resample[0] = createResampleState();
    this.trimming = false;
    this.clearClip();
  }
  reset() {
    this.clearAssistant();
    this.clearCallee();
    this.trimmed = 0;
  }
  writeSilence(channels, length) {
    for (let c = 0; c < channels.length; c += 1) channels[c].fill(0, 0, length);
  }
  process(_inputs, outputs) {
    const channels = outputs[0];
    const first = channels && channels[0];
    if (!first) return true;
    this.statsClock += first.length;
    if (this.statsClock >= this.statsEvery) {
      this.statsClock -= this.statsEvery;
      this.port.postMessage({ trimmedMs: (this.trimmed * 1000) / sampleRate });
      this.trimmed = 0;
    }
    const ready = this.rings.some((ring) => ring.size >= this.prime);
    if (!this.started) {
      if (!ready) {
        this.writeSilence(channels, first.length);
        return true;
      }
      this.started = true;
    } else if (!this.rings.some((ring) => ring.size > 0)) {
      this.started = false;
      this.writeSilence(channels, first.length);
      return true;
    }
    const callee = this.rings[0];
    const assistant = this.rings[1];
    const clip = this.rings[2];
    const drop = calleeTrimDrop(callee.size, this.trimming, this.ceiling, this.keep, this.maxDrop);
    if (drop > 0) {
      callee.drop(drop);
      this.trimmed += drop;
    }
    this.trimming = drop > 0 && callee.size > this.keep;
    for (let i = 0; i < first.length; i += 1) {
      let mixed = callee.pull() + assistant.pull() + clip.pull();
      if (mixed > 1) mixed = 1;
      else if (mixed < -1) mixed = -1;
      for (let c = 0; c < channels.length; c += 1) channels[c][i] = mixed;
    }
    return true;
  }
}

function muLawEncode(sample) {
  let value = sample < -1 ? -1 : sample > 1 ? 1 : sample;
  let pcm = Math.round(value * 32767);
  const sign = pcm < 0 ? 0x80 : 0;
  let magnitude = pcm < 0 ? -pcm : pcm;
  if (magnitude > 32635) magnitude = 32635;
  magnitude += 0x84;
  let exponent = 7;
  for (let mask = 0x4000; (magnitude & mask) === 0 && exponent > 0; exponent -= 1, mask >>= 1) {}
  const mantissa = (magnitude >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}

class MicCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.decimator = { pos: 0, buf: [], previous: 0 };
    this.shape = createMicShapeState();
    this.buf = new Uint8Array(160);
    this.fill = 0;
  }
  process(inputs) {
    const mixed = downmixChannels(inputs[0] || []);
    if (mixed.length === 0) return true;
    const samples = shapeMic(this.shape, decimateTo8k(this.decimator, mixed, sampleRate));
    for (let i = 0; i < samples.length; i += 1) {
      this.buf[this.fill] = muLawEncode(samples[i]);
      this.fill += 1;
      if (this.fill === 160) {
        const copy = this.buf.slice(0);
        this.port.postMessage(copy.buffer, [copy.buffer]);
        this.buf = new Uint8Array(160);
        this.fill = 0;
      }
    }
    return true;
  }
}

registerProcessor("mix-player", MixPlayer);
registerProcessor("mic-capture", MicCapture);
`;
