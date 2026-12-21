import { encodeMulaw } from "../src/voice/beep.js";
import { resetMailboxes } from "../src/voice/mailbox.js";
import { VoiceSession, type JsonSocket } from "../src/voice/session.js";
import { quietLog, testAgent } from "./helpers.js";

// A VoiceSession driven directly, with fake xAI and Twilio sockets: what it sent xAI, and its events.

export const quiet = (ms: number) => new Int16Array(Math.round((8000 * ms) / 1000));

export function sessionBox(callId: string, extra: Partial<ConstructorParameters<typeof VoiceSession>[0]>) {
  const sent: Record<string, unknown>[] = [];
  const events: { type: string; detail: string }[] = [];
  const lines: { speaker: string; itemId: string; text: string }[] = [];
  let onMessage: ((data: unknown) => void) | undefined;
  let onOpen: (() => void) | undefined;
  let item = 0;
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
  const voice = new VoiceSession({
    callId,
    lead: { name: "Thien", notes: null },
    agent: testAgent(),
    xaiBaseUrl: "wss://api.x.ai/v1/realtime",
    openXai: () => xai,
    maxCallSeconds: 300,
    onBehalfOf: "The owner",
    instructionMode: "personal",
    log: quietLog(),
    onUserLine: (itemId, text) => lines.push({ speaker: "lead", itemId, text }),
    onAssistantLine: (itemId, text) => lines.push({ speaker: "assistant", itemId, text }),
    onSystemLine: () => {},
    onOptOut: () => {},
    onTool: () => {},
    onHangup: () => {},
    onEvent: (type, detail) => events.push({ type, detail }),
    ...extra,
  });
  voice.twilioSend = () => {};
  const xaiEvent = (event: Record<string, unknown>) => onMessage?.(JSON.stringify(event));
  return {
    session: voice,
    events,
    lines,
    sent: () => sent,
    xai: xaiEvent,
    /** The stream starts and xAI's socket opens. `ready` is xAI taking the configuration at once. */
    start(ready = true) {
      voice.onTwilioMessage(JSON.stringify({ event: "start", start: { streamSid: "MZ" }, streamSid: "MZ" }));
      voice.start();
      onOpen?.();
      if (ready) xaiEvent({ type: "session.updated" });
    },
    updated: () => xaiEvent({ type: "session.updated" }),
    /** A final transcript of the far end. */
    final(text: string) {
      item += 1;
      xaiEvent({ type: "conversation.item.input_audio_transcription.completed", item_id: `u-${item}`, transcript: text });
    },
    /** One reply of Bob's, from xAI: made, spoken, and done. */
    bobSays(text: string) {
      item += 1;
      const id = `r-${item}`;
      xaiEvent({ type: "response.created", response: { id } });
      xaiEvent({ type: "response.output_audio_transcript.done", response_id: id, item_id: `a-${item}`, transcript: text });
      xaiEvent({ type: "response.done", response: { id } });
    },
    feed(samples: Int16Array) {
      for (let at = 0; at < samples.length; at += 160) {
        const payload = Buffer.from(encodeMulaw(samples.subarray(at, at + 160))).toString("base64");
        voice.onTwilioMessage(JSON.stringify({ event: "media", media: { track: "inbound", payload } }));
      }
    },
    stop() {
      voice.stop("test");
      resetMailboxes();
    },
  };
}
