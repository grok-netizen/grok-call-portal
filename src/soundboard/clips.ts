import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Logger } from "../logger.js";

/** Valid clip id pattern: lowercase slug, 1-40 chars. */
export const CLIP_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

export type SoundboardClipId = string;

export const CLIP_SAMPLE_RATE = 8000;
/** A clip longer than this is dropped. */
export const CLIP_MAX_MS = 8000;
/** A clip with a sample over -6 dBFS is dropped. This is the loudest 16-bit sample at -6 dBFS. */
export const CLIP_PEAK_MAX = Math.floor(32768 * 10 ** (-6 / 20));
/** Maximum number of clips loaded from manifest.json. */
export const CLIP_MAX_COUNT = 24;

export interface SoundboardClip {
  id: SoundboardClipId;
  label: string;
  emoji: string;
  durationMs: number;
  /** 8 kHz mono 16-bit samples, as they go on the phone line. */
  samples: Int16Array;
}

export interface ClipLibrary {
  /** The clips that loaded, in manifest order. */
  clips: SoundboardClip[];
  /** A loaded clip by id, or null. */
  get(id: unknown): SoundboardClip | null;
  /** The preview MP3 for a loaded clip, when its bytes match the manifest. */
  preview(id: unknown): Buffer | null;
}

export interface ClipDirs {
  /** assets/soundboard/: manifest.json and <id>.pcm. */
  assets: URL;
  /** public/portal/soundboard/: <id>.mp3, for the browser's preview only. */
  previews: URL;
}

const DEFAULT_DIRS: ClipDirs = {
  assets: new URL("../../assets/soundboard/", import.meta.url),
  previews: new URL("../../public/portal/soundboard/", import.meta.url),
};

export function isClipId(value: unknown): value is SoundboardClipId {
  return typeof value === "string" && CLIP_ID_PATTERN.test(value);
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function shortText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/[\u0000-\u001f\u007f"\\<>]/g, "").trim();
  return text && text.length <= max ? text : null;
}

/** Why a clip is refused, or its samples. */
function readClip(bytes: Buffer, entry: Record<string, unknown>): { samples: Int16Array } | { reason: string } {
  if (typeof entry.sha256 !== "string" || sha256(bytes) !== entry.sha256) return { reason: "sha256_mismatch" };
  if (bytes.length === 0 || bytes.length % 2 !== 0) return { reason: "bad_length" };
  const samples = new Int16Array(bytes.length / 2);
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const sample = bytes.readInt16LE(i * 2);
    samples[i] = sample;
    peak = Math.max(peak, Math.abs(sample));
  }
  if ((samples.length / CLIP_SAMPLE_RATE) * 1000 > CLIP_MAX_MS) return { reason: "too_long" };
  if (peak > CLIP_PEAK_MAX) return { reason: "too_loud" };
  return { samples };
}

/**
 * Loads and checks the clips declared in assets/soundboard/manifest.json once at startup when the
 * soundboard is enabled. A clip whose bytes do not match the manifest's sha256, that runs past 8 s,
 * or that peaks over -6 dBFS is dropped with a warning, and the call goes on without it. Nothing here throws.
 */
export function loadClipLibrary(log: Logger, dirs: ClipDirs = DEFAULT_DIRS): ClipLibrary {
  const clips: SoundboardClip[] = [];
  const previews = new Map<string, Buffer>();
  const seen = new Set<string>();
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(new URL("manifest.json", dirs.assets), "utf8"));
  } catch {
    log.warn("soundboard manifest missing", {});
    manifest = [];
  }
  const entries = Array.isArray(manifest) ? (manifest as Record<string, unknown>[]) : [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (!isClipId(entry.id)) {
      log.warn("soundboard clip not allowed", { clipId: String(entry.id).slice(0, 40) });
      continue;
    }
    const id = entry.id;
    if (seen.has(id) || clips.length >= CLIP_MAX_COUNT) continue;
    seen.add(id);
    const label = shortText(entry.label, 40);
    const emoji = shortText(entry.emoji, 16);
    if (!label || !emoji) {
      log.warn("soundboard clip dropped", { clipId: id, reason: "bad_label" });
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(new URL(`${id}.pcm`, dirs.assets));
    } catch {
      log.warn("soundboard clip dropped", { clipId: id, reason: "missing" });
      continue;
    }
    const read = readClip(bytes, entry);
    if ("reason" in read) {
      log.warn("soundboard clip dropped", { clipId: id, reason: read.reason });
      continue;
    }
    clips.push({ id, label, emoji, durationMs: Math.round((read.samples.length / CLIP_SAMPLE_RATE) * 1000), samples: read.samples });
    try {
      const mp3 = readFileSync(new URL(`${id}.mp3`, dirs.previews));
      if (typeof entry.sourceSha256 === "string" && sha256(mp3) === entry.sourceSha256) previews.set(id, mp3);
      else log.warn("soundboard preview dropped", { clipId: id, reason: "sha256_mismatch" });
    } catch {
      log.warn("soundboard preview dropped", { clipId: id, reason: "missing" });
    }
  }
  const byId = new Map(clips.map((clip) => [clip.id, clip]));
  return {
    clips,
    get: (id) => (typeof id === "string" ? (byId.get(id) ?? null) : null),
    preview: (id) => (typeof id === "string" && byId.has(id) ? (previews.get(id) ?? null) : null),
  };
}
