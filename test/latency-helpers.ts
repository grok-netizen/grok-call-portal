import { mock } from "node:test";
import type { NaturalTurns } from "../src/config.js";
import type { Logger } from "../src/logger.js";
import { encodeMulaw, speechSamples } from "../src/voice/beep.js";
import { VoiceSession, type JsonSocket } from "../src/voice/session.js";
import { testAgent } from "./helpers.js";

// A VoiceSession on fake xAI and Twilio sockets with a fake clock, for the latency switch tests.

export const NATURAL: NaturalTurns = {
  vad: { threshold: 0.85, prefixPaddingMs: 333, silenceDurationMs: null },
  bargeMinMs: 600,
};

export const VOICE_20MS = Buffer.from(encodeMulaw(speechSamples(20))).toString("base64");
export const QUIET_20MS = Buffer.alloc(160, 0xff).toString("base64");
const OWNER_20MS = Buffer.alloc(160, 0x2a).toString("base64");

/** 100 ms of assistant audio. Each reply can get its own byte so a test can tell what played. */
export function chunk(byte = 0xff): string {
  return Buffer.alloc(800, byte).toString("base64");
}

export class FakeSocket implements JsonSocket {
  sent: Record<string, unknown>[] = [];
  private listeners: Record<string, ((...args: unknown[]) => void)[]> = {};

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {}

  on(event: "message" | "close" | "error" | "open", listener: (...args: unknown[]) => void): void {
    (this.listeners[event] ??= []).push(listener);
  }

  emit(event: "message" | "close" | "error" | "open", ...args: unknown[]): void {
    for (const listener of this.listeners[event] ?? []) listener(...args);
  }

  xai(body: Record<string, unknown>): void {
    this.emit("message", JSON.stringify(body));
  }
}

export interface Box {
  session: VoiceSession;
  xai: FakeSocket;
  twilio: Record<string, unknown>[];
  events: { type: string; detail: string }[];
  lines: { speaker: string; itemId: string; text: string }[];
  hangups: string[];
}

export type Options = Partial<ConstructorParameters<typeof VoiceSession>[0]>;

export function sessionBox(extra: Options = {}): Box {
  const xai = new FakeSocket();
  const twilio: Record<string, unknown>[] = [];
  const events: { type: string; detail: string }[] = [];
  const lines: { speaker: string; itemId: string; text: string }[] = [];
  const hangups: string[] = [];
  const log: Logger = { debug() {}, info() {}, warn() {}, error() {} };
  const session = new VoiceSession({
    callId: "call-latency",
    lead: { name: "John", notes: null },
    agent: testAgent(),
    xaiBaseUrl: "wss://api.x.ai/v1/realtime",
    openXai: () => xai,
    maxCallSeconds: 600,
    log,
    onUserLine: (itemId, text) => lines.push({ speaker: "user", itemId, text }),
    onAssistantLine: (itemId, text) => lines.push({ speaker: "assistant", itemId, text }),
    onSystemLine: (text) => lines.push({ speaker: "system", itemId: "", text }),
    onOptOut: () => {},
    onTool: () => {},
    onHangup: (reason) => hangups.push(reason),
    onEvent: (type, detail) => events.push({ type, detail }),
    ...extra,
  });
  session.twilioSend = (payload) => twilio.push(JSON.parse(payload) as Record<string, unknown>);
  return { session, xai, twilio, events, lines, hangups };
}

/** Twilio's start, the session's start, and the xAI socket opening. */
export function start(box: Box): void {
  box.session.onTwilioMessage(JSON.stringify({ event: "start", streamSid: "MZ1", start: { streamSid: "MZ1" } }));
  box.session.start();
  box.xai.emit("open");
}

/** The scripted opening goes out and finishes, with no audio, and the call is live. */
export function goLive(box: Box): void {
  start(box);
  box.xai.xai({ type: "session.updated" });
  box.xai.xai({ type: "response.created", response: { id: "resp_open" } });
  box.xai.xai({ type: "response.done", response: { id: "resp_open" } });
}

/** Twilio inbound audio in 20 ms frames, with the clock moving in step. */
export function inbound(box: Box, payload: string, ms: number): void {
  for (let at = 0; at < ms; at += 20) {
    box.session.onTwilioMessage(JSON.stringify({ event: "media", media: { payload, track: "inbound" } }));
    mock.timers.tick(20);
  }
}

/** xAI starts a reply and streams `chunks` of 100 ms audio for it. */
export function assistantSays(box: Box, responseId: string, chunks: number, payload = chunk()): void {
  box.xai.xai({ type: "response.created", response: { id: responseId } });
  say(box, responseId, chunks, payload);
}

/** More audio for a reply already started. */
export function say(box: Box, responseId: string, chunks: number, payload = chunk()): void {
  for (let i = 0; i < chunks; i += 1) {
    box.xai.xai({
      type: "response.output_audio.delta",
      response_id: responseId,
      item_id: `item_${responseId}`,
      content_index: 0,
      delta: payload,
    });
  }
}

/** One caller turn as xAI reports it, ending in speech_stopped. */
export function callerTurn(box: Box, itemId: string, transcript: string): void {
  inbound(box, VOICE_20MS, 100);
  box.xai.xai({ type: "input_audio_buffer.speech_started", item_id: itemId });
  inbound(box, VOICE_20MS, 400);
  box.xai.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: itemId, transcript });
  inbound(box, QUIET_20MS, 200);
  box.xai.xai({ type: "input_audio_buffer.speech_stopped", item_id: itemId });
}

/** The owner takes the call for `ms`, talking, then hands it back. */
export function takeoverAndBack(box: Box, ms = 1_000): void {
  box.session.beginOwnerTakeover();
  for (let at = 0; at < ms; at += 20) {
    box.session.injectOwnerMulaw(OWNER_20MS);
    mock.timers.tick(20);
  }
  box.session.handBackToAssistant();
}

export function sentOfType(box: Box, type: string): Record<string, unknown>[] {
  return box.xai.sent.filter((event) => event.type === type);
}

export function eventsOf(box: Box, type: string): string[] {
  return box.events.filter((event) => event.type === type).map((event) => event.detail);
}

export function clears(box: Box): number {
  return box.twilio.filter((message) => message.event === "clear").length;
}

export function media(box: Box): string[] {
  return box.twilio
    .filter((message) => message.event === "media")
    .map((message) => (message.media as { payload: string }).payload);
}

/** Runs `body` with a fake clock and stops the sessions after, however it ends. */
export function withClock(body: (boxes: Box[]) => void): void {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const boxes: Box[] = [];
  try {
    body(boxes);
  } finally {
    for (const box of boxes) box.session.stop("test");
    mock.timers.reset();
  }
}

/** One key=value field of an event detail. */
export function field(detail: string | undefined, name: string): string | null {
  const match = (detail ?? "").match(new RegExp(`(?:^|\\s)${name}=(\\S+)`));
  return match ? match[1] : null;
}
