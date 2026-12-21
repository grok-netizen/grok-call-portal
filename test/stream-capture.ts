import { EventEmitter } from "node:events";
import type { WebSocket } from "ws";
import type { OpenerCache } from "../src/voice/fast-opener.js";
import { resetMailboxes } from "../src/voice/mailbox.js";
import { agentForLiveStream, attachTwilioStream } from "../src/voice/media-stream.js";
import type { JsonSocket } from "../src/voice/session.js";
import { harness, quietLog } from "./helpers.js";

// Drives a placed call through the real media stream with fake Twilio and xAI sockets,
// and reads back what the callee hears and what the model is told.

export const SCREENING_PROMPT = "Hi, if you record your name and reason for calling, I'll see if this person is available.";

type Box = ReturnType<typeof harness>;

interface Stream {
  sent: Record<string, unknown>[];
  xai: (event: Record<string, unknown>) => void;
  /** A Twilio media-stream message, such as inbound audio. */
  twilio: (message: Record<string, unknown>) => void;
  /** The xAI socket opens. A voicemail stream opens its socket only once the recording has started. */
  open: () => void;
  close: () => void;
}

export function openStream(box: Box, callId: string, resume?: string, extra: { openers?: OpenerCache } = {}): Stream {
  const call = box.store.getCall(callId);
  if (!call?.streamToken) throw new Error(`call ${callId} has no stream token`);
  const sent: Record<string, unknown>[] = [];
  let onMessage: ((data: unknown) => void) | undefined;
  let onOpen: (() => void) | undefined;
  const xai: JsonSocket = {
    send(data: string) {
      sent.push(JSON.parse(data) as Record<string, unknown>);
    },
    close() {},
    on(event, listener) {
      if (event === "message") onMessage = listener as (data: unknown) => void;
      if (event === "open") onOpen = listener as () => void;
    },
  };
  const twilio = Object.assign(new EventEmitter(), { readyState: 1, OPEN: 1, send() {}, close() {} });
  attachTwilioStream(twilio as unknown as WebSocket, {
    store: box.store,
    service: box.calls,
    agent: box.agent,
    env: box.env,
    log: box.log ?? quietLog(),
    openXai: () => xai,
    openers: extra.openers,
  });
  const customParameters: Record<string, string> = { callId: call.id, token: call.streamToken };
  if (resume) customParameters.resume = resume;
  twilio.emit("message", JSON.stringify({ event: "start", start: { streamSid: "MZ1", customParameters } }));
  onOpen?.();
  onMessage?.(JSON.stringify({ type: "session.updated" }));
  return {
    sent,
    xai: (event) => onMessage?.(JSON.stringify(event)),
    twilio: (message) => twilio.emit("message", JSON.stringify(message)),
    open: () => onOpen?.(),
    close: () => {
      twilio.emit("close", 1000, Buffer.from("done"));
      resetMailboxes();
    },
  };
}

/** Lines spoken verbatim with force_message, in order. */
export function forcedLines(sent: Record<string, unknown>[]): string[] {
  return sent.flatMap((event) => {
    const item = event.item as { type?: string; content?: { text?: string }[] } | undefined;
    return event.type === "conversation.item.create" && item?.type === "force_message" ? [item.content?.[0]?.text ?? ""] : [];
  });
}

export function sessionInstructions(sent: Record<string, unknown>[]): string | null {
  const updates = sent.filter((event) => {
    const session = event.session as { instructions?: unknown } | undefined;
    return event.type === "session.update" && typeof session?.instructions === "string";
  });
  const last = updates.at(-1)?.session as { instructions: string } | undefined;
  return last?.instructions ?? null;
}

/** The live opener, the prompt, and what the server says after the model claims to be human. */
export function liveHeard(box: Box, callId: string): { instructions: string | null; opener: string | null; humanCorrection: string | null } {
  const stream = openStream(box, callId);
  try {
    const opened = forcedLines(stream.sent);
    stream.xai({ type: "response.done" });
    stream.xai({ type: "response.output_audio_transcript.done", item_id: "claim", transcript: "I am a real person." });
    return {
      instructions: sessionInstructions(stream.sent),
      opener: opened[0] ?? null,
      humanCorrection: forcedLines(stream.sent)[opened.length] ?? null,
    };
  } finally {
    stream.close();
  }
}

/** The one line spoken to a call screener on a listen-mode call. */
export function screenerHeard(box: Box, callId: string): string | null {
  const stream = openStream(box, callId, "listen");
  try {
    const before = forcedLines(stream.sent).length;
    stream.xai({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "screen-1",
      transcript: SCREENING_PROMPT,
    });
    return forcedLines(stream.sent)[before] ?? null;
  } finally {
    stream.close();
  }
}

/** The transfer-whisper stream: the scripted line and the prompt. */
export function whisperHeard(box: Box, callId: string): { instructions: string | null; script: string | null } {
  const stream = openStream(box, callId, "whisper");
  try {
    return { instructions: sessionInstructions(stream.sent), script: forcedLines(stream.sent)[0] ?? null };
  } finally {
    stream.close();
  }
}

/** A voicemail stream waits for the beep before it speaks, so read its agent directly. */
export function voicemailHeard(box: Box, callId: string): { script: string; instructions: string } {
  const call = box.store.getCall(callId);
  if (!call) throw new Error(`call ${callId} is missing`);
  const agent = agentForLiveStream({ call, agent: box.agent, env: box.env, resume: "voicemail" });
  return { script: agent.disclosure, instructions: agent.instructions };
}
