import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { AMBIENCE_PRESETS } from "../src/calls/ambience.js";
import { AmbienceBed, roomToneLoop, type AmbienceHost } from "../src/voice/ambience.js";
import {
  ambienceBed,
  PRESET_LEVEL_MAX_DB,
  PRESET_LEVEL_MIN_DB,
  presetLevelDb,
  sceneLoop,
  slowDrift,
  streamAmbience,
} from "../src/voice/ambience-presets.js";
import { SCENES, synthesizeScene, type Scene } from "../src/voice/ambience-scenes.js";
import { encodeMulaw, InboundBeepDetector, mulawDecodeSample } from "../src/voice/beep.js";
import { EchoGuard } from "../src/voice/echo-guard.js";
import type { Logger } from "../src/logger.js";

// BOB_AMBIENCE_PRESETS_ENABLED: the background scenes behind BOB_AMBIENCE_ENABLED's room tone. These are the audio
// engine's own checks: each scene's loop, the bed that plays it, the asset slot, and the levels.

const RATE = 8000;
const FULL = 32768;
const dbfs = (rms: number) => 20 * Math.log10(rms / FULL);
const rmsOf = (samples: ArrayLike<number>, from = 0, to = samples.length) => {
  let sum = 0;
  for (let i = from; i < to; i += 1) sum += samples[i] * samples[i];
  return Math.sqrt(sum / (to - from));
};
const peakOf = (samples: ArrayLike<number>) => {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) peak = Math.max(peak, Math.abs(samples[i]));
  return peak;
};
const payloadOf = (message: string) => (JSON.parse(message) as { media?: { payload?: string } }).media?.payload ?? "";

/** A bed's host on a hand-turned clock: every frame it sends, decoded. */
function bedHost() {
  let now = 0;
  const sent: string[] = [];
  const host: AmbienceHost = { now: () => now, send: (message) => sent.push(message), streamSid: () => "MZ1", active: () => true };
  return {
    host,
    sent,
    run(bed: AmbienceBed, ms: number) {
      for (let at = 0; at < ms; at += 20) {
        now += 20;
        bed.tick();
      }
    },
    samples(): Int16Array {
      return Int16Array.from(sent.flatMap((message) => [...Buffer.from(payloadOf(message), "base64")].map((byte) => mulawDecodeSample(byte))));
    },
  };
}

/** The start fade, 300 ms, is skipped where a check reads the bed's samples one by one. */
const AFTER_FADE = 2_400;

// ---- The bed plays the loop it is given ----

test("AmbienceBed: a loop it is given plays from startAt, under its drift, at its level", () => {
  // A unit-RMS test loop: five cycles of a sine in 100 ms.
  const loop = Float32Array.from({ length: 800 }, (_, i) => Math.SQRT2 * Math.sin((2 * Math.PI * 5 * i) / 800));
  const gain = 10 ** (-20 / 20) * FULL;
  const expectNear = (got: Int16Array, want: (k: number) => number, label: string) => {
    for (let k = AFTER_FADE; k < got.length; k += 1) {
      const expected = want(k);
      assert.ok(Math.abs(got[k] - expected) <= 0.04 * Math.abs(expected) + 40, `${label}: sample ${k} is ${got[k]}, not about ${expected}`);
    }
  };
  for (const startAt of [0, 123]) {
    const box = bedHost();
    const bed = new AmbienceBed(-20, box.host, loop, { startAt });
    box.run(bed, 1_000);
    expectNear(box.samples(), (k) => loop[(startAt + k) % loop.length] * gain, `startAt ${startAt}`);
  }
  const box = bedHost();
  const halfLater = (sample: number) => (sample < 4_000 ? 1 : 0.5);
  box.run(new AmbienceBed(-20, box.host, loop, { drift: halfLater }), 1_000);
  expectNear(box.samples(), (k) => loop[k % loop.length] * gain * halfLater(k), "drift");
});

// ---- Every scene's loop ----

const LONG_SCENES: readonly Scene[] = ["rain", "cafe", "outdoors"];

test("every scene is made the same every time: at least 10 s (rain, cafe, outdoors at least 20 s), unit RMS, finite, no DC, peaks under the soft limit", () => {
  assert.deepEqual([...SCENES].sort(), ["cafe", "car", "office", "outdoors", "rain"]);
  for (const scene of SCENES) {
    const loop = synthesizeScene(scene);
    const again = synthesizeScene(scene);
    assert.ok(Buffer.from(loop.buffer).equals(Buffer.from(again.buffer)), `${scene}: deterministic`);
    assert.ok(loop.length >= 10 * RATE, `${scene}: ${loop.length} samples`);
    if (LONG_SCENES.includes(scene)) assert.ok(loop.length >= 20 * RATE, `${scene}: ${loop.length} samples`);
    assert.ok(loop.every((value) => Number.isFinite(value)), `${scene}: finite`);
    assert.ok(Math.abs(rmsOf(loop) - 1) < 0.005, `${scene}: rms ${rmsOf(loop)}`);
    const mean = loop.reduce((sum, value) => sum + value, 0) / loop.length;
    assert.ok(Math.abs(mean) < 0.005, `${scene}: mean ${mean}`);
    // The room tone's soft limit: 3.2 times the RMS, so about 10 dB.
    assert.ok(peakOf(loop) <= 3.2 * 1.01, `${scene}: peak ${peakOf(loop)}`);
  }
});

test("every scene loops without a click: the seam's step and its second difference are within the loop's 99th percentile", () => {
  for (const scene of SCENES) {
    const loop = synthesizeScene(scene);
    const n = loop.length;
    const p99 = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length * 0.99)];
    const steps = p99(Array.from({ length: n - 1 }, (_, i) => Math.abs(loop[i + 1] - loop[i])));
    const bends = p99(Array.from({ length: n - 2 }, (_, i) => Math.abs(loop[i + 2] - 2 * loop[i + 1] + loop[i])));
    const step = Math.abs(loop[0] - loop[n - 1]);
    const bend = Math.abs(loop[1] - 2 * loop[0] + loop[n - 1]);
    assert.ok(step <= steps, `${scene}: seam step ${step} > p99 ${steps}`);
    assert.ok(bend <= bends, `${scene}: seam bend ${bend} > p99 ${bends}`);
  }
});

test("no scene has a tone or a beep in it, even played loud", () => {
  for (const scene of SCENES) {
    const loud = Int16Array.from(synthesizeScene(scene), (value) => Math.round(value * 3000));
    const frames = new InboundBeepDetector().pushMulaw(encodeMulaw(loud));
    assert.ok(frames.length > 400);
    assert.equal(frames.filter((frame) => frame.kind === "tone" || frame.beep).length, 0, scene);
  }
});

/** An in-place radix-2 FFT. */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const angle = (-2 * Math.PI) / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < size / 2; k += 1) {
        const a = start + k;
        const b = a + size / 2;
        const wr = Math.cos(angle * k);
        const wi = Math.sin(angle * k);
        const vr = re[b] * wr - im[b] * wi;
        const vi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - vr;
        im[b] = im[a] - vi;
        re[a] += vr;
        im[a] += vi;
      }
    }
  }
}

/**
 * How far a steady tone stands out, in dB: each 8 Hz bin's 30th percentile over the loop's 1024-sample frames, against
 * the median of the bins within 100 Hz of it, from 125 Hz to 3.9 kHz. A tone is in every frame; a clink or a bird is in
 * few, so it does not count.
 */
function steadyPeak(samples: ArrayLike<number>): number {
  const size = 1024;
  const frames: Float64Array[] = [];
  for (let at = 0; at + size <= samples.length; at += size / 2) {
    const re = new Float64Array(size);
    const im = new Float64Array(size);
    for (let i = 0; i < size; i += 1) re[i] = samples[at + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size));
    fft(re, im);
    frames.push(Float64Array.from({ length: size / 2 }, (_, k) => re[k] ** 2 + im[k] ** 2));
  }
  const steady = Float64Array.from({ length: size / 2 }, (_, k) => frames.map((frame) => frame[k]).sort((a, b) => a - b)[Math.floor(frames.length * 0.3)]);
  let most = -Infinity;
  for (let k = 16; k <= 496; k += 1) {
    const around = Array.from(steady.subarray(k - 12, k + 13)).sort((a, b) => a - b);
    most = Math.max(most, 10 * Math.log10(steady[k] / around[12]));
  }
  return most;
}

test("no scene hums: no steady tone stands 3 dB out of its spectrum, where a 1 kHz tone 20 dB under office does", () => {
  const hum = Float32Array.from(synthesizeScene("office"), (value, i) => value + Math.SQRT2 * 0.1 * Math.sin((2 * Math.PI * 1000 * i) / RATE));
  assert.ok(steadyPeak(hum) > 3, `control ${steadyPeak(hum)}`);
  for (const scene of SCENES) {
    const peak = steadyPeak(synthesizeScene(scene));
    assert.ok(peak < 3, `${scene}: a steady peak ${peak.toFixed(2)} dB over its neighbors`);
  }
});

/** The 10 ms envelope's swing at syllable rates, 2 to 8 Hz, over its mean. Speech sits far above steady noise. */
function syllableSwing(samples: ArrayLike<number>): number {
  const envelope: number[] = [];
  for (let at = 0; at + 80 <= samples.length; at += 80) envelope.push(rmsOf(samples, at, at + 80));
  const mean = envelope.reduce((sum, value) => sum + value, 0) / envelope.length;
  // RBJ biquads at the envelope's 100 Hz: two 2 Hz high-passes, then two 8 Hz low-passes.
  const pass = (kind: "low" | "high", hz: number, input: number[]) => {
    const w = (2 * Math.PI * hz) / 100;
    const alpha = Math.sin(w) / Math.SQRT2;
    const cos = Math.cos(w);
    const b0 = kind === "low" ? (1 - cos) / 2 : (1 + cos) / 2;
    const b1 = kind === "low" ? 1 - cos : -(1 + cos);
    let x1 = 0;
    let x2 = 0;
    let y1 = 0;
    let y2 = 0;
    return input.map((x) => {
      const y = (b0 * x + b1 * x1 + b0 * x2 + 2 * cos * y1 - (1 - alpha) * y2) / (1 + alpha);
      x2 = x1;
      x1 = x;
      y2 = y1;
      y1 = y;
      return y;
    });
  };
  const band = pass("low", 8, pass("low", 8, pass("high", 2, pass("high", 2, envelope.map((value) => value - mean))))).slice(50);
  return rmsOf(band) / mean;
}

/** The strongest normalized autocorrelation at a voice's pitch lags (80 to 400 Hz), over 40 ms windows. */
function voicedness(samples: ArrayLike<number>): number {
  let most = 0;
  for (let at = 0; at + 420 <= samples.length; at += 160) {
    let own = 0;
    for (let i = 0; i < 320; i += 1) own += samples[at + i] * samples[at + i];
    for (let lag = 20; lag <= 100; lag += 1) {
      let cross = 0;
      let other = 0;
      for (let i = 0; i < 320; i += 1) {
        cross += samples[at + i] * samples[at + i + lag];
        other += samples[at + i + lag] * samples[at + i + lag];
      }
      most = Math.max(most, cross / Math.sqrt(own * other + 1e-12));
    }
  }
  return most;
}

test("no scene carries voices or babble: no syllable-rate swing and no voiced pitch, where speech-like controls have both", () => {
  // Controls, so the measures are known to catch speech: the room tone swung 80% at 4 Hz, and a 120 Hz glottal pulse
  // train through two formants.
  const home = roomToneLoop();
  const swung = Float32Array.from(home, (value, i) => value * (1 + 0.8 * Math.sin((2 * Math.PI * 4 * i) / RATE)));
  assert.ok(syllableSwing(swung) > 0.3, `control swing ${syllableSwing(swung)}`);
  const voiced = new Float32Array(2 * RATE);
  let phase = 0;
  const formant = (hz: number, q: number) => {
    const w = (2 * Math.PI * hz) / RATE;
    const alpha = Math.sin(w) / (2 * q);
    let x1 = 0;
    let x2 = 0;
    let y1 = 0;
    let y2 = 0;
    return (x: number) => {
      const y = (alpha * x - alpha * x2 + 2 * Math.cos(w) * y1 - (1 - alpha) * y2) / (1 + alpha);
      x2 = x1;
      x1 = x;
      y2 = y1;
      y1 = y;
      return y;
    };
  };
  const f1 = formant(700, 5);
  const f2 = formant(1200, 6);
  for (let i = 0; i < voiced.length; i += 1) {
    phase += 120 / RATE;
    const pulse = phase >= 1 ? 1 : 0;
    if (phase >= 1) phase -= 1;
    voiced[i] = f1(pulse) + 0.6 * f2(pulse);
  }
  assert.ok(voicedness(voiced) > 0.9, `control voicedness ${voicedness(voiced)}`);
  for (const scene of SCENES) {
    const loop = synthesizeScene(scene);
    assert.ok(syllableSwing(loop) < 0.15, `${scene}: syllable-rate swing ${syllableSwing(loop)}`);
    // Two seconds of each scene is plenty for a pitch check, and keeps it quick.
    for (const at of [0, Math.floor(loop.length / 2)]) {
      const part = loop.subarray(at, at + 2 * RATE);
      assert.ok(voicedness(part) < 0.7, `${scene} at ${at}: voicedness ${voicedness(part)}`);
    }
  }
});

test("every scene's transients stay under +10 dB over its level: no 10 ms window is louder", () => {
  for (const scene of SCENES) {
    const loop = synthesizeScene(scene);
    let loudest = -Infinity;
    for (let at = 0; at + 80 <= loop.length; at += 80) loudest = Math.max(loudest, 20 * Math.log10(rmsOf(loop, at, at + 80)));
    assert.ok(loudest < 10, `${scene}: a 10 ms window at +${loudest.toFixed(1)} dB`);
  }
});

test("the steady scenes stay steady: office within 2 dB and car within 3 dB of their level every 100 ms", () => {
  for (const [scene, spread] of [
    ["office", 2],
    ["car", 3],
  ] as const) {
    const loop = synthesizeScene(scene);
    for (let at = 0; at + 800 <= loop.length; at += 800) {
      const window = 20 * Math.log10(rmsOf(loop, at, at + 800));
      assert.ok(Math.abs(window) <= spread, `${scene}: window at ${at} is ${window.toFixed(1)} dB`);
    }
  }
});

test("every scene, looped straight back at its level, is quiet to barge-in and the echo guard, and so is the loudest level after 20 dB of echo loss", () => {
  for (const scene of SCENES) {
    for (const levelDb of [presetLevelDb(-45, scene), PRESET_LEVEL_MAX_DB - 20]) {
      const gain = 10 ** (levelDb / 20) * FULL;
      const back = Int16Array.from(synthesizeScene(scene), (value) => Math.round(value * gain));
      const frames = new InboundBeepDetector().pushMulaw(encodeMulaw(back));
      assert.equal(frames.filter((frame) => frame.kind !== "quiet").length, 0, `${scene} at ${levelDb} dBFS`);
      const guard = new EchoGuard(() => 0);
      assert.equal(frames.filter((frame) => guard.accepts(frame)).length, 0, `${scene} at ${levelDb} dBFS`);
    }
  }
});

// ---- Levels ----

test("presetLevelDb: home is BOB_AMBIENCE_LEVEL_DB as it is; a scene is trimmed by at most 3 dB and kept within -48..-38 dBFS", () => {
  assert.equal(PRESET_LEVEL_MIN_DB, -48);
  assert.equal(PRESET_LEVEL_MAX_DB, -38);
  for (const level of [-60, -50, -45, -38, -30]) assert.equal(presetLevelDb(level, "home"), level);
  for (const scene of SCENES) {
    const atDefault = presetLevelDb(-45, scene);
    assert.ok(atDefault >= -48 && atDefault <= -38, `${scene}: ${atDefault}`);
    assert.ok(Math.abs(atDefault - -45) <= 3, `${scene}: trim ${atDefault - -45}`);
    assert.equal(presetLevelDb(-30, scene), -38, scene);
    assert.equal(presetLevelDb(-60, scene), -48, scene);
  }
});

test("every preset's bed, at the default level, sends frames within -48..-38 dBFS, at its own level", () => {
  for (const preset of AMBIENCE_PRESETS) {
    const box = bedHost();
    const bed = ambienceBed({ levelDb: -45, preset }, "call-level", box.host);
    box.run(bed, 60_000);
    const level = dbfs(rmsOf(box.samples().subarray(AFTER_FADE)));
    assert.ok(level >= -48 && level <= -38, `${preset}: ${level.toFixed(2)} dBFS`);
    assert.ok(Math.abs(level - presetLevelDb(-45, preset)) <= 1, `${preset}: ${level.toFixed(2)} dBFS, not ${presetLevelDb(-45, preset)}`);
  }
});

test("slowDrift: within ±1.5 dB, and never faster than a 20 s swing of that size", () => {
  for (const seed of [0.01, 0.37, 0.5, 0.93]) {
    let draws = seed;
    const drift = slowDrift(() => {
      draws = (draws * 9301 + 0.49297) % 1;
      return draws;
    });
    const step = RATE / 10;
    let last = 20 * Math.log10(drift(0));
    for (let sample = step; sample <= 600 * RATE; sample += step) {
      const db = 20 * Math.log10(drift(sample));
      assert.ok(Math.abs(db) <= 1.5 + 1e-9, `${db} dB at ${sample}`);
      // A ±1.5 dB sine with a 20 s period moves at most 2π × 1.5 / 20 dB a second.
      assert.ok(Math.abs(db - last) <= ((2 * Math.PI * 1.5) / 20) * 0.1 + 1e-9, `${db - last} dB in 100 ms at ${sample}`);
      last = db;
    }
  }
});

// ---- The bed a call gets ----

test("ambienceBed: with no preset it is today's room tone bed, frame for frame", () => {
  const today = bedHost();
  const made = bedHost();
  today.run(new AmbienceBed(-45, today.host), 3_000);
  made.run(ambienceBed({ levelDb: -45 }, "call-1", made.host), 3_000);
  assert.ok(today.sent.length >= 150);
  assert.deepEqual(made.sent, today.sent);
});

test("ambienceBed: a preset starts at a point in its loop of the call's own, the same for that call every time", () => {
  const frames = (callId: string) => {
    const box = bedHost();
    box.run(ambienceBed({ levelDb: -45, preset: "rain" }, callId, box.host), 1_000);
    return box.sent;
  };
  assert.deepEqual(frames("call-a"), frames("call-a"));
  assert.notDeepEqual(frames("call-a"), frames("call-b"));
});

test("ambienceBed: home with the presets on is the room tone from a point of the call's own, with no drift", () => {
  const loop = roomToneLoop();
  const gain = 10 ** (-45 / 20) * FULL;
  for (const callId of ["call-1", "call-2"]) {
    const box = bedHost();
    box.run(ambienceBed({ levelDb: -45, preset: "home" }, callId, box.host), 4_000);
    const got = box.samples();
    // Find where in the loop it started from the first 20 ms after the fade, then check every sample after it.
    let best = 0;
    let bestScore = -Infinity;
    for (let offset = 0; offset < loop.length; offset += 1) {
      let score = 0;
      for (let k = 0; k < 160; k += 1) score += got[AFTER_FADE + k] * loop[(offset + AFTER_FADE + k) % loop.length];
      if (score > bestScore) {
        bestScore = score;
        best = offset;
      }
    }
    if (callId === "call-1") assert.notEqual(best, 0, "a point of its own, not the loop's start");
    for (let k = AFTER_FADE; k < got.length; k += 1) {
      const expected = loop[(best + k) % loop.length] * gain;
      assert.ok(Math.abs(got[k] - expected) <= 0.07 * Math.abs(expected) + 8, `${callId}: sample ${k} is ${got[k]}, not about ${expected}`);
    }
  }
});

// ---- The asset slot ----

function wav(samples: Int16Array, options: { rate?: number; channels?: number; bits?: number; format?: number } = {}): Buffer {
  const rate = options.rate ?? 8000;
  const channels = options.channels ?? 1;
  const bits = options.bits ?? 16;
  const data = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "latin1");
  header.write("fmt ", 12, "latin1");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(options.format ?? 1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE((rate * channels * bits) / 8, 28);
  header.writeUInt16LE((channels * bits) / 8, 32);
  header.writeUInt16LE(bits, 34);
  header.write("data", 36, "latin1");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/** Seeded noise, as a recording might be. */
function recording(seconds: number): Int16Array {
  let state = 0x1234567;
  return Int16Array.from({ length: seconds * RATE }, () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return Math.round((state / 0x1_0000_0000 - 0.5) * 6000);
  });
}

function slot(files: Record<string, Buffer>): URL {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ambience-slot-"));
  for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), bytes);
  return pathToFileURL(`${dir}${path.sep}`);
}

test("sceneLoop: a valid 8 kHz mono 16-bit wav of 5 s or more in the asset slot plays in place of the procedural scene, looped and leveled", () => {
  const source = recording(6);
  const found = sceneLoop("cafe", { assets: slot({ "cafe.wav": wav(source) }) });
  assert.equal(found.preset, "cafe");
  assert.equal(found.source, "asset");
  // Its last half second crossfades into its start: 6 s less 0.5 s.
  assert.equal(found.loop.length, 6 * RATE - RATE / 2);
  assert.ok(Math.abs(rmsOf(found.loop) - 1) < 0.005);
  assert.ok(peakOf(found.loop) <= 3.2 * 1.01);
  // Past the crossfade it is the recording itself, at another scale.
  let cross = 0;
  let own = 0;
  for (let i = RATE / 2; i < found.loop.length; i += 1) {
    cross += found.loop[i] * source[i];
    own += source[i] * source[i];
  }
  const scale = cross / own;
  for (let i = RATE / 2; i < found.loop.length; i += 997) {
    assert.ok(Math.abs(found.loop[i] - source[i] * scale) < 0.02, `sample ${i}`);
  }
  // The seam: its last sample runs into its first as the recording ran on.
  assert.ok(Math.abs(found.loop[0] - source[found.loop.length] * scale) < 0.05);
});

test("sceneLoop: a missing, short, stereo, wrong-rate, 8-bit, float, silent, or broken wav leaves the procedural scene", () => {
  const ok = recording(6);
  const cases: Record<string, Buffer | null> = {
    missing: null,
    short: wav(recording(4)),
    stereo: wav(recording(6), { channels: 2 }),
    "16 kHz": wav(recording(6), { rate: 16_000 }),
    "8-bit": wav(Int16Array.from(ok.subarray(0, ok.length / 2)), { bits: 8 }),
    float: wav(ok, { format: 3 }),
    silent: wav(new Int16Array(6 * RATE)),
    "not riff": Buffer.concat([Buffer.from("RIFX"), wav(ok).subarray(4)]),
    truncated: wav(ok).subarray(0, 40),
  };
  const procedural = synthesizeScene("rain");
  for (const [label, bytes] of Object.entries(cases)) {
    const found = sceneLoop("rain", { assets: slot(bytes ? { "rain.wav": bytes } : {}) });
    assert.equal(found.source, "procedural", label);
    assert.equal(found.preset, "rain", label);
    assert.ok(Buffer.from(found.loop.buffer).equals(Buffer.from(procedural.buffer)), label);
  }
});

test("sceneLoop: a recording's DC offset is taken out before its seam is crossfaded, so the loop does not swell there", () => {
  // Quiet noise (about -60 dBFS) on a large DC offset (about -46 dBFS), as a cheap recorder might give.
  const noise = recording(6);
  const offset = Int16Array.from(noise, (value) => Math.round(value / 50) + 164);
  const found = sceneLoop("rain", { assets: slot({ "rain.wav": wav(offset) }) });
  assert.equal(found.source, "asset");
  for (let at = 0; at + 400 <= found.loop.length; at += 400) {
    let mean = 0;
    for (let i = at; i < at + 400; i += 1) mean += found.loop[i] / 400;
    assert.ok(Math.abs(mean) < 0.2, `50 ms at ${at}: mean ${mean.toFixed(3)}`);
  }
});

test("sceneLoop: a recording that is only DC, DC and dither, peakier than the soft limit can hold, or over 8 MB leaves the procedural scene", () => {
  const constant = new Int16Array(6 * RATE).fill(200);
  // Silence on a DC offset, with a 1 LSB dither: loud enough with its DC in, -90 dBFS without.
  let dither = 7;
  const dithered = Int16Array.from({ length: 6 * RATE }, () => {
    dither = (dither * 1_103_515_245 + 12_345) & 0x7fffffff;
    return 200 + (dither % 3) - 1;
  });
  // Quiet noise with a loud bang: the limit would have to crush it, so the loop would not stay within 3.2 times its RMS.
  const bang = Int16Array.from(recording(6), (value, i) => (i >= 2 * RATE && i < 2.2 * RATE ? value * 10 : value / 10));
  // Nine minutes of plain noise: playable, but over the 8 MB a recording may be.
  const huge = wav(recording(Math.ceil((9 * 1024 * 1024) / (2 * RATE))));
  const procedural = synthesizeScene("cafe");
  for (const [label, bytes] of [
    ["only DC", wav(constant)],
    ["DC and dither", wav(dithered)],
    ["a bang", wav(bang)],
    ["9 MB", huge],
  ] as const) {
    const found = sceneLoop("cafe", { assets: slot({ "cafe.wav": bytes }) });
    assert.equal(found.source, "procedural", label);
    assert.ok(Buffer.from(found.loop.buffer).equals(Buffer.from(procedural.buffer)), label);
  }
});

test("sceneLoop: with neither a valid asset nor a procedural version, the call plays home, as a fallback", () => {
  const found = sceneLoop("outdoors", { assets: slot({ "outdoors.wav": Buffer.from("not audio") }), synthesize: () => null });
  assert.equal(found.preset, "home");
  assert.equal(found.source, "fallback");
  assert.equal(found.loop, roomToneLoop());
  // home is always the room tone: the asset slot has no home.
  const home = sceneLoop("home", { assets: slot({ "home.wav": wav(recording(6)) }) });
  assert.equal(home.loop, roomToneLoop());
  assert.equal(home.source, "procedural");
});

test("sceneLoop: each scene is made once and kept", () => {
  assert.equal(sceneLoop("office").loop, sceneLoop("office").loop);
  assert.equal(sceneLoop("home").loop, roomToneLoop());
});

// ---- The stream's choice ----

function recordingLog() {
  const lines: { level: string; message: string; extra?: Record<string, unknown> }[] = [];
  const at = (level: string) => (message: string, extra?: Record<string, unknown>) => lines.push({ level, message, extra });
  const log: Logger = { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
  return { log, lines };
}

test("streamAmbience: off adds nothing; on plays the call's stored preset, or home; a fallback is logged", () => {
  const { log, lines } = recordingLog();
  const off = { BOB_AMBIENCE_PRESETS_ENABLED: false };
  const on = { BOB_AMBIENCE_PRESETS_ENABLED: true };
  assert.deepEqual(streamAmbience({ id: "c1", ambience: "car" }, off, log), {});
  assert.deepEqual(streamAmbience({ id: "c1", ambience: "car" }, on, log), { preset: "car" });
  assert.deepEqual(streamAmbience({ id: "c2", ambience: null }, on, log), { preset: "home" });
  assert.deepEqual(lines, []);
  const fallback = streamAmbience({ id: "c3", ambience: "cafe" }, on, log, { synthesize: () => null, assets: slot({}) });
  assert.deepEqual(fallback, { preset: "home" });
  assert.deepEqual(lines, [
    { level: "warn", message: "ambience preset", extra: { callId: "c3", preset: "home", wanted: "cafe", source: "fallback" } },
  ]);
});
