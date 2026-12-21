import fs from "node:fs";
import type { AmbiencePreset } from "../calls/ambience.js";
import type { Logger } from "../logger.js";
import { AmbienceBed, type AmbienceHost, roomToneLoop } from "./ambience.js";
import { loopFromRecording, synthesizeScene, type Scene } from "./ambience-scenes.js";

// BOB_AMBIENCE_PRESETS_ENABLED: which loop a call's bed plays, at what level, and from where in it.
//
// home is BOB_AMBIENCE_ENABLED's room tone (./ambience.ts), always, at BOB_AMBIENCE_LEVEL_DB as it is. A scene plays
// assets/ambience/<scene>.wav when that file is a valid recording (8 kHz, mono, 16-bit PCM, 5 s or more; see
// assets/ambience/README.md), else its procedure in ./ambience-scenes.ts; with neither, the call plays home, and
// streamAmbience() logs the fallback. A scene plays at BOB_AMBIENCE_LEVEL_DB plus its trim, kept to -48..-38 dBFS RMS.
//
// With the presets on, a call's bed starts at a point in its loop drawn from the call's id, the same for that call
// every time, so two calls in a row do not open on the same second of sound; a scene also drifts slowly, ±1.5 dB over
// 20 s and more. With them off, the bed is the room tone from its start, exactly as before.

const RATE = 8000;

/** A scene's level stays within these, in dBFS RMS. */
export const PRESET_LEVEL_MIN_DB = -48;
export const PRESET_LEVEL_MAX_DB = -38;

/**
 * Each scene against home at the same RMS, as heard through a phone (300 to 3400 Hz, A-weighted by octave): car is
 * about 3 dB quieter, being mostly low rumble; office matches; rain, outdoors, and cafe are 0.6 to 1.3 dB louder, and
 * their clinks, drops, and birds catch the ear more than their RMS says.
 */
const TRIM_DB: Record<Scene, number> = { car: 2, office: 0, rain: -1.5, outdoors: -2, cafe: -2 };

/** home at BOB_AMBIENCE_LEVEL_DB as it is; a scene at that plus its trim, within -48..-38 dBFS. */
export function presetLevelDb(levelDb: number, preset: AmbiencePreset): number {
  if (preset === "home") return levelDb;
  return Math.min(PRESET_LEVEL_MAX_DB, Math.max(PRESET_LEVEL_MIN_DB, levelDb + TRIM_DB[preset]));
}

export interface SceneLoop {
  /** The preset that plays: the one asked for, or home on a fallback. */
  preset: AmbiencePreset;
  /** 8 kHz at unit RMS. */
  loop: Float32Array;
  source: "procedural" | "asset" | "fallback";
}

/** Where scenes come from. Missing: assets/ambience/ and ./ambience-scenes.ts, each scene made once and kept. */
export interface SceneSources {
  assets?: URL;
  synthesize?: (scene: Scene) => Float32Array | null;
}

const ASSETS = new URL("../../assets/ambience/", import.meta.url);
/** A recording must be at least this long: 5 s. */
const ASSET_MIN_SAMPLES = 5 * RATE;
/** And at least this loud, RMS with its DC out, against full scale: -70 dBFS. Quieter is silence or a mistake. */
const ASSET_MIN_RMS = 10 ** (-70 / 20);
/** And no bigger than this: 8 MB, over 8 minutes at 8 kHz. A bigger file is not read at all. */
const ASSET_MAX_BYTES = 8 * 1024 * 1024;
/**
 * A loop's peaks, over its RMS, after the soft limit (3.2) and the last rescale: a little over 3.2 for noise, as the
 * room tone's. A loop over this had transients the limit could not hold, against the rule for what a scene may hold.
 */
const LOOP_PEAK_MAX = 3.3;

const kept = new Map<Scene, SceneLoop>();

/** The loop a preset plays. */
export function sceneLoop(preset: AmbiencePreset, sources?: SceneSources): SceneLoop {
  if (preset === "home") return { preset, loop: roomToneLoop(), source: "procedural" };
  if (!sources) {
    const found = kept.get(preset) ?? findScene(preset, ASSETS, synthesizeScene);
    kept.set(preset, found);
    return found;
  }
  return findScene(preset, sources.assets ?? ASSETS, sources.synthesize ?? synthesizeScene);
}

/** A recording if there is a playable one, else the procedure, else home. Nothing here throws onto a call. */
function findScene(scene: Scene, assets: URL, synthesize: (scene: Scene) => Float32Array | null): SceneLoop {
  const recorded = attempt(() => {
    const samples = readRecording(new URL(`${scene}.wav`, assets));
    return samples ? loopFromRecording(samples) : null;
  });
  if (recorded && playable(recorded)) return { preset: scene, loop: recorded, source: "asset" };
  const made = attempt(() => synthesize(scene));
  if (made && playable(made)) return { preset: scene, loop: made, source: "procedural" };
  return { preset: "home", loop: roomToneLoop(), source: "fallback" };
}

function attempt(make: () => Float32Array | null): Float32Array | null {
  try {
    return make();
  } catch {
    return null;
  }
}

/** A loop the bed can play: 5 s or more, every sample finite, at unit RMS, with its peaks within LOOP_PEAK_MAX. */
function playable(loop: Float32Array): boolean {
  if (loop.length < ASSET_MIN_SAMPLES) return false;
  let sum = 0;
  for (const value of loop) {
    if (!Number.isFinite(value) || Math.abs(value) > LOOP_PEAK_MAX) return false;
    sum += value * value;
  }
  return Math.abs(Math.sqrt(sum / loop.length) - 1) < 0.01;
}

function readRecording(file: URL): Float32Array | null {
  let bytes: Buffer;
  try {
    if (fs.statSync(file).size > ASSET_MAX_BYTES) return null;
    bytes = fs.readFileSync(file);
  } catch {
    return null;
  }
  return decodeRecording(bytes);
}

/**
 * A recording in the asset slot: RIFF WAVE with a PCM "fmt " chunk (format 1, one channel, 8000 Hz, 16 bits) and a
 * "data" chunk of at least 5 s, not silent. Samples -1 to 1, or null for anything else.
 */
export function decodeRecording(bytes: Buffer): Float32Array | null {
  if (bytes.length < 12 || bytes.toString("latin1", 0, 4) !== "RIFF" || bytes.toString("latin1", 8, 12) !== "WAVE") return null;
  let format: { code: number; channels: number; rate: number; bits: number } | null = null;
  let data: Buffer | null = null;
  for (let at = 12; at + 8 <= bytes.length; ) {
    const id = bytes.toString("latin1", at, at + 4);
    const size = bytes.readUInt32LE(at + 4);
    const body = bytes.subarray(at + 8, Math.min(bytes.length, at + 8 + size));
    if (id === "fmt " && body.length >= 16) {
      format = { code: body.readUInt16LE(0), channels: body.readUInt16LE(2), rate: body.readUInt32LE(4), bits: body.readUInt16LE(14) };
    } else if (id === "data") {
      data = body;
    }
    at += 8 + size + (size % 2);
  }
  if (!format || !data || format.code !== 1 || format.channels !== 1 || format.rate !== RATE || format.bits !== 16) return null;
  const count = Math.floor(data.length / 2);
  if (count < ASSET_MIN_SAMPLES) return null;
  const samples = new Float32Array(count);
  let mean = 0;
  for (let i = 0; i < count; i += 1) {
    samples[i] = data.readInt16LE(i * 2) / 32768;
    mean += samples[i] / count;
  }
  // Silence with a DC offset is still silence.
  let sum = 0;
  for (const value of samples) sum += (value - mean) ** 2;
  return Math.sqrt(sum / count) >= ASSET_MIN_RMS ? samples : null;
}

/**
 * The slow drift a scene gets: two sines, 0.9 dB over 23 to 31 s and 0.6 dB over 41 to 59 s, at random phases, so it
 * is never more than ±1.5 dB and never quicker than a 20 s swing. A gain for each sample from the bed's start.
 */
export function slowDrift(random: () => number): (sample: number) => number {
  const slow = { period: (23 + 8 * random()) * RATE, phase: 2 * Math.PI * random() };
  const slower = { period: (41 + 18 * random()) * RATE, phase: 2 * Math.PI * random() };
  return (sample) =>
    10 **
    ((0.9 * Math.sin((2 * Math.PI * sample) / slow.period + slow.phase) +
      0.6 * Math.sin((2 * Math.PI * sample) / slower.period + slower.phase)) /
      20);
}

/** 0 to 1, from the call's id: FNV-1a into a xorshift32 generator. */
function callRandom(callId: string): () => number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < callId.length; i += 1) {
    hash ^= callId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  let state = hash || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x1_0000_0000;
  };
}

/**
 * A call's bed. With no preset it is today's room tone bed, as new AmbienceBed(levelDb, host) makes it. With one, it
 * plays that preset's loop at its level, from a point drawn from the call's id, and a scene drifts slowly.
 */
export function ambienceBed(option: { levelDb: number; preset?: AmbiencePreset }, callId: string, host: AmbienceHost): AmbienceBed {
  if (!option.preset) return new AmbienceBed(option.levelDb, host);
  const scene = sceneLoop(option.preset);
  const random = callRandom(callId);
  const startAt = Math.floor(random() * scene.loop.length);
  const options = scene.preset === "home" ? { startAt } : { startAt, drift: slowDrift(random) };
  return new AmbienceBed(presetLevelDb(option.levelDb, scene.preset), host, scene.loop, options);
}

/**
 * The preset a live stream's bed plays, for the session's ambience option. Off: nothing, so the bed is today's. On: the
 * call's stored preset, or home; one that cannot be played is home, and the fallback is logged.
 */
export function streamAmbience(
  call: { id: string; ambience?: AmbiencePreset | null },
  env: { BOB_AMBIENCE_PRESETS_ENABLED: boolean },
  log: Logger,
  sources?: SceneSources,
): { preset?: AmbiencePreset } {
  if (!env.BOB_AMBIENCE_PRESETS_ENABLED) return {};
  const wanted = call.ambience ?? "home";
  const scene = sceneLoop(wanted, sources);
  if (scene.source === "fallback") log.warn("ambience preset", { callId: call.id, preset: "home", wanted, source: "fallback" });
  return { preset: scene.preset };
}
