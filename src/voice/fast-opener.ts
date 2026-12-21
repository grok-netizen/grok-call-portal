import type { Logger } from "../logger.js";

// FAST_OPENER_ENABLED: a casual call opens sooner after the callee's hello, and the call's first line can play from
// audio xAI rendered while the phone rang, instead of waiting for the live model to start speaking it. The audio is
// only used when it is ready and was rendered from exactly the words the call is about to say. Anything else, and
// the call opens as it does today.

/** A casual call's first turn waits this long after the callee's hello, not CASUAL_HELLO_WAIT_MS. */
export const FAST_CASUAL_HELLO_WAIT_MS = 600;
export const XAI_TTS_URL = "https://api.x.ai/v1/tts";
/** The render gets this long. A ring usually lasts longer, and a render that is not ready in time is not used. */
export const OPENER_RENDER_TIMEOUT_MS = 8_000;
/** A rendered opener no stream took is dropped after this long. */
export const OPENER_KEEP_MS = 5 * 60_000;
/** The response id rendered audio plays under, so events can tell it from a reply xAI spoke. */
export const RENDERED_RESPONSE_PREFIX = "fast-opener";
/** More than 20 s of 8 kHz mu-law is not an opener. */
const OPENER_MAX_BYTES = 160_000;

export interface OpenerRequest {
  text: string;
  /** The call's voice id, as the live session uses it. */
  voice: string;
  /** BCP-47, such as en or vi. */
  language: string;
}

/** Rendered audio for the words asked about, or why there is none to use. */
export type OpenerTake = { audio: Buffer } | { miss: "none" | "pending" | "failed" | "mismatch" };

/** Renders an opener as 8 kHz mu-law, the format Twilio's stream takes. */
export type SynthesizeOpener = (request: OpenerRequest) => Promise<Buffer>;

/** xAI's text-to-speech, asked for 8 kHz mu-law in the call's voice. */
export function xaiOpenerSynthesizer(apiKey: string, fetchImpl: typeof fetch = fetch, url = XAI_TTS_URL): SynthesizeOpener {
  return async (request) => {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        text: request.text,
        voice_id: request.voice,
        language: request.language,
        output_format: { codec: "mulaw", sample_rate: 8000 },
      }),
      signal: AbortSignal.timeout(OPENER_RENDER_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`xAI TTS ${response.status}`);
    const type = (response.headers.get("content-type") ?? "").toLowerCase();
    // Audio, or base64 audio in JSON. Anything else, such as an error page, is not played.
    if (type && !type.includes("json") && !type.startsWith("audio/") && !type.startsWith("application/octet-stream")) {
      throw new Error(`xAI TTS sent ${type.split(";")[0]}`);
    }
    const body = type.includes("json") ? jsonAudio(await response.json()) : Buffer.from(await response.arrayBuffer());
    const audio = body.subarray(0, 4).toString("latin1") === "RIFF" ? wavMulaw(body) : body;
    if (audio.length === 0) throw new Error("xAI TTS sent no audio");
    if (audio.length > OPENER_MAX_BYTES) throw new Error("xAI TTS sent more audio than an opener");
    return audio;
  };
}

function jsonAudio(value: unknown): Buffer {
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const encoded = typeof record.audio === "string" ? record.audio : typeof record.data === "string" ? record.data : "";
  return Buffer.from(encoded, "base64");
}

/** The samples of a WAV, which must be mono 8 kHz mu-law. */
function wavMulaw(bytes: Buffer): Buffer {
  let format: { code: number; channels: number; rate: number } | null = null;
  for (let at = 12; at + 8 <= bytes.length; ) {
    const id = bytes.subarray(at, at + 4).toString("latin1");
    const size = bytes.readUInt32LE(at + 4);
    const body = bytes.subarray(at + 8, Math.min(bytes.length, at + 8 + size));
    if (id === "fmt " && body.length >= 8) {
      format = { code: body.readUInt16LE(0), channels: body.readUInt16LE(2), rate: body.readUInt32LE(4) };
    } else if (id === "data") {
      if (!format || format.code !== 7 || format.channels !== 1 || format.rate !== 8000) {
        throw new Error("xAI TTS sent a WAV that is not mono 8 kHz mu-law");
      }
      return Buffer.from(body);
    }
    at += 8 + size + (size % 2);
  }
  throw new Error("xAI TTS sent a WAV with no audio");
}

interface Entry {
  request: OpenerRequest;
  audio: Buffer | null;
  failed: boolean;
  timer: NodeJS.Timeout;
}

/** Each placed call's rendered opener, from dial time until its stream takes it. */
export class OpenerCache {
  private entries = new Map<string, Entry>();

  constructor(
    private readonly synthesize: SynthesizeOpener,
    private readonly log?: Logger,
  ) {}

  /** Starts rendering a call's opener. A call is rendered once. */
  prepare(callId: string, request: OpenerRequest): void {
    if (this.entries.has(callId)) return;
    const timer = setTimeout(() => this.forget(callId), OPENER_KEEP_MS);
    timer.unref?.();
    const entry: Entry = { request, audio: null, failed: false, timer };
    this.entries.set(callId, entry);
    this.synthesize(request).then(
      (audio) => {
        entry.audio = audio;
      },
      (error: unknown) => {
        entry.failed = true;
        this.log?.warn("opener render failed", { callId, message: error instanceof Error ? error.message : String(error) });
      },
    );
  }

  /** The audio, once, if it is ready and was rendered from exactly `text`. */
  take(callId: string, text: string): OpenerTake {
    const entry = this.entries.get(callId);
    if (!entry) return { miss: "none" };
    if (entry.request.text !== text) return { miss: "mismatch" };
    if (entry.failed) return { miss: "failed" };
    if (!entry.audio) return { miss: "pending" };
    this.forget(callId);
    return { audio: entry.audio };
  }

  /** BOB_BARGE_FIX_OPENER: the audio for exactly `text` is rendered and waiting, without taking it. */
  ready(callId: string, text: string): boolean {
    const entry = this.entries.get(callId);
    return entry != null && entry.request.text === text && !entry.failed && entry.audio != null;
  }

  forget(callId: string): void {
    const entry = this.entries.get(callId);
    if (entry) clearTimeout(entry.timer);
    this.entries.delete(callId);
  }
}
