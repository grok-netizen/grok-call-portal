#!/usr/bin/env node
// Dev-only. Rebuilds the portal soundboard's phone-line clips from the preview MP3s:
//   public/portal/soundboard/<id>.mp3  ->  assets/soundboard/<id>.pcm + assets/soundboard/manifest.json
// Each clip is decoded and resampled to 8 kHz mono by ffmpeg (soxr, which low-passes before it
// resamples), then given one gain: about -20 LUFS integrated, or less where that would put the
// true peak over -6 dBFS (never a boost into a limiter: there is no limiter). A clip shorter than
// BS.1770's 400 ms block has no integrated loudness, so its true peak alone sets that gain.
// Leading and trailing silence stay as they are in the source. A clip is cut at 8 s, and gets a
// 15 ms raised-cosine fade in and out. The output is signed 16-bit little-endian PCM.
//
//   node scripts/soundboard/build-clips.mjs           write the files
//   node scripts/soundboard/build-clips.mjs --check   rebuild in memory and compare with the committed files
//
// It needs ffmpeg (with libsoxr) on the PATH. The server never runs it and never decodes MP3.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SOURCE_DIR = path.join(ROOT, "public", "portal", "soundboard");
const OUT_DIR = path.join(ROOT, "assets", "soundboard");

// Automatically discovers lowercase slug .mp3 / .wav files placed in public/portal/soundboard/.
const CLIPS = existsSync(SOURCE_DIR)
  ? readdirSync(SOURCE_DIR)
      .filter((name) => /^[a-z0-9][a-z0-9-]{0,39}\.(mp3|wav)$/i.test(name))
      .sort()
      .map((name) => {
        const id = name.replace(/\.(mp3|wav)$/i, "").toLowerCase();
        const label = id.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
        return { id, label, emoji: "🔊" };
      })
  : [];

const RATE = 8000;
const TARGET_LUFS = -20;
const PEAK_CEILING_DBFS = -6;
/** Aim this far under the ceiling, so rounding to 16 bits cannot put a peak over it. */
const PEAK_MARGIN_DB = 0.1;
const MAX_SAMPLES = 8 * RATE;
const FADE_SAMPLES = (15 * RATE) / 1000;
const MAX_BYTES = 128 * 1024;
/** The loudest 16-bit sample at -6 dBFS. */
const PEAK_CEILING_SAMPLE = Math.floor(32768 * 10 ** (PEAK_CEILING_DBFS / 20));

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function ffmpeg(args, input) {
  const result = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-nostdin", ...args], {
    input,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`ffmpeg ${args.join(" ")} failed:\n${result.stderr.toString()}`);
  return result;
}

function requireFfmpeg() {
  const probe = spawnSync("ffmpeg", ["-hide_banner", "-buildconf"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) {
    console.error("ffmpeg is not installed. This dev-only script needs ffmpeg with libsoxr on the PATH.");
    process.exit(2);
  }
  if (!probe.stdout.includes("--enable-libsoxr")) {
    console.error("This ffmpeg was built without libsoxr, so aresample=8000:resampler=soxr is not available.");
    process.exit(2);
  }
}

/** The MP3 as 8 kHz mono float samples, full scale 1.0. ffmpeg's fixed-point MP3 decoder gives the same samples everywhere. */
function decode(file) {
  const out = ffmpeg(["-v", "error", "-c:a", "mp3", "-i", file, "-af", "aresample=8000:resampler=soxr", "-ac", "1", "-f", "f32le", "-"]);
  const bytes = out.stdout;
  const samples = new Float32Array(bytes.length / 4);
  for (let i = 0; i < samples.length; i += 1) samples[i] = bytes.readFloatLE(i * 4);
  return samples;
}

/** A loudnorm reading, where "-inf" is -Infinity: a clip under BS.1770's 400 ms block has no integrated loudness. */
function reading(value) {
  return value === "-inf" ? -Infinity : Number(value);
}

/** Integrated loudness (LUFS) and true peak (dBTP), from ffmpeg's EBU R128 measurement. */
function measure(raw, format) {
  const out = ffmpeg(["-f", format, "-ar", String(RATE), "-ac", "1", "-i", "-", "-af", "loudnorm=print_format=json", "-f", "null", "-"], raw);
  const text = out.stderr.toString();
  const json = JSON.parse(text.slice(text.lastIndexOf("{"), text.lastIndexOf("}") + 1));
  return { lufs: reading(json.input_i), truePeak: reading(json.input_tp) };
}

function floatBytes(samples) {
  const bytes = Buffer.alloc(samples.length * 4);
  for (let i = 0; i < samples.length; i += 1) bytes.writeFloatLE(samples[i], i * 4);
  return bytes;
}

/** One gain, the 8 s cap, and a raised-cosine fade at each end, as 16-bit PCM. */
function shape(samples, gainDb) {
  const length = Math.min(samples.length, MAX_SAMPLES);
  const gain = 10 ** (gainDb / 20);
  const fade = Math.min(FADE_SAMPLES, Math.floor(length / 2));
  const pcm = Buffer.alloc(length * 2);
  for (let i = 0; i < length; i += 1) {
    let weight = 1;
    if (i < fade) weight = 0.5 - 0.5 * Math.cos((Math.PI * i) / fade);
    const fromEnd = length - 1 - i;
    if (fromEnd < fade) weight = Math.min(weight, 0.5 - 0.5 * Math.cos((Math.PI * fromEnd) / fade));
    const value = Math.round(samples[i] * gain * weight * 32768);
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, value)), i * 2);
  }
  return pcm;
}

function samplePeak(pcm) {
  let peak = 0;
  for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
  return peak;
}

function build(clip) {
  const sourceFile = path.join(SOURCE_DIR, `${clip.id}.mp3`);
  const source = readFileSync(sourceFile);
  const samples = decode(sourceFile);
  const input = measure(floatBytes(samples), "f32le");
  let gainDb = Math.min(TARGET_LUFS - input.lufs, PEAK_CEILING_DBFS - PEAK_MARGIN_DB - input.truePeak);
  gainDb = Math.round(gainDb * 100) / 100;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const pcm = shape(samples, gainDb);
    const output = measure(pcm, "s16le");
    const peak = samplePeak(pcm);
    if (output.truePeak <= PEAK_CEILING_DBFS && peak <= PEAK_CEILING_SAMPLE) {
      if (pcm.length > MAX_BYTES) throw new Error(`${clip.id}: ${pcm.length} bytes is over ${MAX_BYTES}`);
      return {
        pcm,
        entry: {
          id: clip.id,
          label: clip.label,
          emoji: clip.emoji,
          durationMs: Math.round((pcm.length / 2 / RATE) * 1000),
          sha256: sha256(pcm),
          sourceSha256: sha256(source),
        },
        report: { input, gainDb, output, peakDbfs: 20 * Math.log10(peak / 32768) },
      };
    }
    gainDb = Math.round((gainDb - Math.max(0.05, output.truePeak - PEAK_CEILING_DBFS + PEAK_MARGIN_DB)) * 100) / 100;
  }
  throw new Error(`${clip.id}: could not bring the true peak under ${PEAK_CEILING_DBFS} dBFS`);
}

function main() {
  const check = process.argv.includes("--check");
  requireFfmpeg();
  const built = CLIPS.map((clip) => ({ clip, ...build(clip) }));
  const manifest = `${JSON.stringify(built.map((item) => item.entry), null, 2)}\n`;
  for (const item of built) {
    const { input, gainDb, output, peakDbfs } = item.report;
    console.log(
      `${item.clip.id.padEnd(15)} in ${input.lufs.toFixed(2)} LUFS ${input.truePeak.toFixed(2)} dBTP  gain ${gainDb.toFixed(2)} dB  ` +
        `out ${output.lufs.toFixed(2)} LUFS ${output.truePeak.toFixed(2)} dBTP (sample peak ${peakDbfs.toFixed(2)} dBFS)  ` +
        `${item.entry.durationMs} ms  ${item.pcm.length} bytes`,
    );
  }
  if (check) {
    const problems = [];
    const manifestFile = path.join(OUT_DIR, "manifest.json");
    if (!existsSync(manifestFile) || readFileSync(manifestFile, "utf8") !== manifest) problems.push("manifest.json");
    for (const item of built) {
      const file = path.join(OUT_DIR, `${item.clip.id}.pcm`);
      if (!existsSync(file) || sha256(readFileSync(file)) !== item.entry.sha256) problems.push(`${item.clip.id}.pcm`);
    }
    if (problems.length > 0) {
      console.error(`Differs from a fresh build: ${problems.join(", ")}`);
      process.exit(1);
    }
    console.log("The committed clips match a fresh build.");
    return;
  }
  mkdirSync(OUT_DIR, { recursive: true });
  for (const item of built) writeFileSync(path.join(OUT_DIR, `${item.clip.id}.pcm`), item.pcm);
  writeFileSync(path.join(OUT_DIR, "manifest.json"), manifest);
  console.log(`Wrote ${built.length} clips and manifest.json to ${path.relative(ROOT, OUT_DIR)}.`);
}

main();
