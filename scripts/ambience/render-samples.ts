// Dev-only. Renders a preview of every BOB_AMBIENCE_PRESETS_ENABLED background as a call sends it, to listen to:
// the bed a call gets (src/voice/ambience-presets.ts) at the default BOB_AMBIENCE_LEVEL_DB, -45 dBFS, with each
// preset's trim, from a call's own start point, in 20 ms mu-law frames for Twilio, decoded back to 16-bit PCM.
//
//   npm run ambience:samples
//   npx tsx scripts/ambience/render-samples.ts --seconds 60 --level -40 --call-id preview-2
//
// It writes out/ambience/<preset>.wav (8 kHz, mono, 16-bit) at the level a call sends, and <preset>+20dB.wav, the same
// 20 dB louder, since -45 dBFS is hard to hear on a laptop. out/ is gitignored. The server never runs this, and it
// needs no network: every preset is made in code, or read from assets/ambience/.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AMBIENCE_PRESETS } from "../../src/calls/ambience.js";
import { mulawDecodeSample } from "../../src/voice/beep.js";
import { ambienceBed, presetLevelDb, sceneLoop } from "../../src/voice/ambience-presets.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const OUT_DIR = path.join(ROOT, "out", "ambience");
const RATE = 8000;

function option(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
}

const seconds = Number(option("seconds", "30"));
const levelDb = Number(option("level", "-45"));
const callId = option("call-id", "preview");
if (!Number.isFinite(seconds) || seconds <= 0 || !Number.isFinite(levelDb)) {
  console.error("usage: render-samples.ts [--seconds 30] [--level -45] [--call-id preview]");
  process.exit(1);
}

/** What a call's bed sends Twilio over `seconds`, decoded: the 20 ms tick on a clock turned by hand. */
function render(preset: (typeof AMBIENCE_PRESETS)[number]): Int16Array {
  let now = 0;
  const frames: Buffer[] = [];
  const bed = ambienceBed({ levelDb, preset }, callId, {
    now: () => now,
    send: (message) => frames.push(Buffer.from((JSON.parse(message) as { media: { payload: string } }).media.payload, "base64")),
    streamSid: () => "MZpreview",
    active: () => true,
  });
  for (let ms = 0; ms < seconds * 1000; ms += 20) {
    now += 20;
    bed.tick();
  }
  const bytes = Buffer.concat(frames).subarray(0, seconds * RATE);
  return Int16Array.from(bytes, (byte) => mulawDecodeSample(byte));
}

function wav(samples: Int16Array): Buffer {
  const data = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "latin1");
  header.write("fmt ", 12, "latin1");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "latin1");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
console.log(`ambience previews: ${seconds} s at BOB_AMBIENCE_LEVEL_DB ${levelDb}, call id "${callId}", to ${path.relative(ROOT, OUT_DIR)}/`);
for (const preset of AMBIENCE_PRESETS) {
  const samples = render(preset);
  let sum = 0;
  for (const value of samples) sum += value * value;
  const measured = 20 * Math.log10(Math.sqrt(sum / samples.length) / 32768);
  const scene = sceneLoop(preset);
  const louder = Int16Array.from(samples, (value) => Math.max(-32768, Math.min(32767, value * 10)));
  fs.writeFileSync(path.join(OUT_DIR, `${preset}.wav`), wav(samples));
  fs.writeFileSync(path.join(OUT_DIR, `${preset}+20dB.wav`), wav(louder));
  console.log(
    `  ${preset.padEnd(9)} ${scene.source.padEnd(10)} loop ${(scene.loop.length / RATE).toFixed(1).padStart(4)} s  level ${presetLevelDb(levelDb, preset).toFixed(1)} dBFS, measured ${measured.toFixed(1)} dBFS`,
  );
}
