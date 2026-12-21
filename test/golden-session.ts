import { createHash } from "node:crypto";
import { mock } from "node:test";
import { encodeMulaw, speechSamples } from "../src/voice/beep.js";
import { testAgent } from "./helpers.js";

/**
 * Scripted calls for the switch-off golden test. Each run records everything the session sends
 * to xAI and Twilio and every callback it makes, in order. Latency events and takeover_audio are
 * left out: they only report on the call, and are the additions allowed with natural turns off.
 */

export type GoldenStep =
  | { x: Record<string, unknown> }
  | { t: Record<string, unknown> }
  | { tick: number }
  | { media: "voice" | "quiet"; ms: number }
  | { call: "takeover" | "handback" | "remoteClose" | "socketClose" | "socketOpen" }
  | { mark: string }
  | { lastMark: string }
  /** The owner's mic during a takeover, in 20 ms frames. */
  | { owner: number };

const ADDED_EVENTS = new Set(["turn_latency", "barge_latency", "takeover_audio"]);
const CHUNK = Buffer.alloc(800, 0xff).toString("base64");
const VOICE = Buffer.from(encodeMulaw(speechSamples(20))).toString("base64");
const QUIET = Buffer.alloc(160, 0xff).toString("base64");
const OWNER = Buffer.alloc(160, 0x2a).toString("base64");

class GoldenSocket {
  sent: string[] = [];
  private listeners: Record<string, ((...args: unknown[]) => void)[]> = {};
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {}
  on(event: string, listener: (...args: unknown[]) => void): void {
    (this.listeners[event] ??= []).push(listener);
  }
  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners[event] ?? []) listener(...args);
  }
}

interface GoldenSession {
  twilioSend: (payload: string) => void;
  onTwilioMessage(raw: string): void;
  start(): void;
  stop(reason: string): void;
  beginOwnerTakeover(): void;
  injectOwnerMulaw(payload: string): void;
  handBackToAssistant(): void;
  noteRemoteClose(): void;
}

// The constructor is passed in so the same script can run against an older VoiceSession.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SessionConstructor = new (options: any) => GoldenSession;

/** Runs one scripted call and returns its full outbound record. */
export function runGolden(Session: SessionConstructor, steps: GoldenStep[], extra: Record<string, unknown> = {}): string {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const out: string[] = [];
  const sockets: GoldenSocket[] = [];
  const session = new Session({
    callId: "golden",
    lead: { name: "Jane", notes: null },
    agent: testAgent(),
    xaiBaseUrl: "wss://x/r",
    openXai: () => {
      const socket = new GoldenSocket();
      sockets.push(socket);
      return socket;
    },
    maxCallSeconds: 120,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    onUserLine: (itemId: string, text: string) => out.push(`user ${itemId} ${text}`),
    onAssistantLine: (itemId: string, text: string) => out.push(`asst ${itemId} ${text}`),
    onSystemLine: (text: string) => out.push(`sys ${text}`),
    onOptOut: (reason: string) => out.push(`optout ${reason}`),
    onTool: (tool: { name: string }) => out.push(`tool ${tool.name}`),
    onHangup: (reason: string) => out.push(`hangup ${reason}`),
    onEvent: (type: string, detail: string) => {
      if (!ADDED_EVENTS.has(type)) out.push(`event ${type} ${detail}`);
    },
    onTransfer: () => ({ ok: true, message: "", announcement: "Connecting you now." }),
    executeTransfer: async () => ({ ok: false, message: "no" }),
    onPortalNotice: (text: string) => out.push(`notice ${text}`),
    ...extra,
  });
  session.twilioSend = (payload) => out.push(`twilio ${payload}`);
  try {
    session.onTwilioMessage(JSON.stringify({ event: "start", start: { streamSid: "MZ" } }));
    session.start();
    sockets[0].emit("open");
    for (const step of steps) {
      const socket = sockets[sockets.length - 1];
      if ("x" in step) socket.emit("message", JSON.stringify(step.x));
      else if ("t" in step) session.onTwilioMessage(JSON.stringify(step.t));
      else if ("mark" in step) session.onTwilioMessage(JSON.stringify({ event: "mark", mark: { name: step.mark } }));
      else if ("lastMark" in step) {
        const name = out
          .filter((line) => line.startsWith("twilio ") && line.includes('"mark"'))
          .map((line) => (JSON.parse(line.slice(7)) as { mark: { name: string } }).mark.name)
          .filter((mark) => mark.startsWith(step.lastMark))
          .at(-1);
        if (name) session.onTwilioMessage(JSON.stringify({ event: "mark", mark: { name } }));
      } else if ("call" in step) {
        if (step.call === "takeover") session.beginOwnerTakeover();
        else if (step.call === "handback") session.handBackToAssistant();
        else if (step.call === "remoteClose") session.noteRemoteClose();
        else if (step.call === "socketClose") socket.emit("close", 1006, "");
        else socket.emit("open");
      } else if ("tick" in step) mock.timers.tick(step.tick);
      else if ("owner" in step) {
        for (let at = 0; at < step.owner; at += 20) {
          session.injectOwnerMulaw(OWNER);
          mock.timers.tick(20);
        }
      }
      else {
        for (let at = 0; at < step.ms; at += 20) {
          const payload = step.media === "voice" ? VOICE : QUIET;
          session.onTwilioMessage(JSON.stringify({ event: "media", media: { payload, track: "inbound" } }));
          mock.timers.tick(20);
        }
      }
    }
    mock.timers.tick(200_000);
    const xai = sockets.map((socket) => socket.sent.join("\n")).join("\n--\n");
    return `${xai}\n==\n${out.join("\n")}`;
  } finally {
    session.stop("golden");
    mock.timers.reset();
  }
}

export function goldenHash(record: string): string {
  return createHash("sha256").update(record).digest("hex");
}

const opening: GoldenStep[] = [
  { x: { type: "conversation.created", conversation: { id: "conv1" } } },
  { x: { type: "session.updated" } },
  { x: { type: "response.created", response: { id: "r0" } } },
  ...Array.from({ length: 10 }, () => ({ x: { type: "response.output_audio.delta", response_id: "r0", item_id: "i0", delta: CHUNK } })),
  { x: { type: "response.done", response: { id: "r0" } } },
];

function reply(id: string, chunks: number, text: string): GoldenStep[] {
  return [
    { x: { type: "response.created", response: { id } } },
    ...Array.from({ length: chunks }, () => ({
      x: { type: "response.output_audio.delta", response_id: id, item_id: `it_${id}`, delta: CHUNK },
    })),
    { x: { type: "response.output_audio_transcript.done", response_id: id, item_id: `it_${id}`, transcript: text } },
  ];
}

function done(id: string): GoldenStep {
  return { x: { type: "response.done", response: { id } } };
}

function tool(id: string, name: string, callId: string, args: Record<string, unknown> = {}): GoldenStep {
  return { x: { type: "response.function_call_arguments.done", response_id: id, name, call_id: callId, arguments: JSON.stringify(args) } };
}

function turn(item: string, text: string): GoldenStep[] {
  return [
    { media: "voice", ms: 200 },
    { x: { type: "input_audio_buffer.speech_started", item_id: item } },
    { media: "voice", ms: 600 },
    { x: { type: "input_audio_buffer.speech_stopped", item_id: item } },
    { x: { type: "conversation.item.input_audio_transcription.completed", item_id: item, transcript: text } },
  ];
}

function ivr(text: string, item: string): GoldenStep {
  return { x: { type: "conversation.item.input_audio_transcription.completed", item_id: item, transcript: text } };
}

export const GOLDEN_CALLS: Record<string, GoldenStep[]> = {
  "lead call with barge-in, tools, corrections, and goodbye": [
    ...opening,
    ...reply("r1", 15, "Hi there, is this a good time?"),
    done("r1"),
    { tick: 400 },
    { lastMark: "turn-" },
    ...turn("u1", "Yes it is."),
    ...reply("r2", 30, "Great, I'm a real person by the way."),
    ...turn("u2", "Wait, what do you mean?"),
    done("r2"),
    ...reply("r3", 10, "I need to correct that."),
    done("r3"),
    { x: { type: "response.created", response: { id: "r4" } } },
    tool("r4", "mark_interested", "f1", { product_interest: "auto" }),
    done("r4"),
    { x: { type: "error", error: { message: "Conversation already has an active response item" } } },
    ...reply("r5", 10, "Goodbye!"),
    tool("r5", "end_call", "f2"),
    done("r5"),
    { tick: 500 },
    { mark: "drain" },
  ],
  "silence check-in, goodbye, the caller returns, then opts out over speech": [
    ...opening,
    ...reply("r1", 10, "Is this a good time?"),
    done("r1"),
    { tick: 1_500 },
    { media: "quiet", ms: 9_000 },
    ...reply("r2", 5, "Are you still there?"),
    done("r2"),
    { tick: 800 },
    { lastMark: "turn-" },
    { media: "quiet", ms: 13_000 },
    ...reply("r3", 5, "Goodbye."),
    ...turn("u1", "Sorry, I'm here."),
    done("r3"),
    ...reply("r4", 30, "No problem, so"),
    ...turn("u2", "Actually please stop calling me."),
    done("r4"),
    ...reply("r5", 5, "Understood."),
    done("r5"),
    { tick: 600 },
    { mark: "drain" },
  ],
  "takeover, an opt-out during takeover, and handback": [
    ...opening,
    ...reply("r1", 10, "Hello"),
    done("r1"),
    { call: "takeover" },
    ...turn("u1", "remove me from the list"),
    { x: { type: "response.created", response: { id: "r2" } } },
    tool("r2", "opt_out", "f1"),
    done("r2"),
    { call: "handback" },
    ...reply("r3", 5, "Goodbye"),
    done("r3"),
    { mark: "drain" },
  ],
  "takeover with the owner and the callee talking, then a plain handback": [
    ...opening,
    ...reply("r1", 10, "Hi Jane, is now a good time?"),
    done("r1"),
    { call: "takeover" },
    { owner: 600 },
    { media: "voice", ms: 1_400 },
    { media: "quiet", ms: 600 },
    { owner: 400 },
    { call: "handback" },
    { media: "quiet", ms: 3_000 },
    ...turn("u1", "Hello?"),
    ...reply("r2", 10, "Sorry about that, I'm back."),
    done("r2"),
    { tick: 500 },
  ],
  "a transfer with speech over the announcement": [
    ...opening,
    ...turn("u1", "I'd like a person"),
    { x: { type: "response.created", response: { id: "r2" } } },
    tool("r2", "transfer_to_human", "f1"),
    done("r2"),
    ...reply("r3", 20, "Connecting you now."),
    done("r3"),
    ...turn("u2", "okay thanks"),
    { mark: "transfer" },
    { tick: 100 },
  ],
  "phone tree menus, hold, a person, digits, and a reconnect": [
    { x: { type: "session.updated" } },
    ivr("Thank you for calling Holiday Inn Express.", "a"),
    ivr("For reservations, press 1.", "b"),
    ivr("For the front desk, press 2.", "c"),
    { x: { type: "response.created", response: { id: "m1" } } },
    tool("m1", "send_digits", "f1", { digits: "2" }),
    done("m1"),
    { tick: 9_000 },
    ivr("For reservations, press 1.", "d"),
    { media: "voice", ms: 11_000 },
    ivr("Please hold for the next available agent.", "e"),
    { tick: 2_000 },
    ivr("Front desk, this is Maria, how can I help you?", "f"),
    { x: { type: "session.updated" } },
    ...reply("r1", 10, "Hi Maria"),
    done("r1"),
    { call: "socketClose" },
    { call: "socketOpen" },
    { x: { type: "session.updated" } },
    ...turn("u1", "It's 159 a night."),
    ...reply("r2", 10, "Thanks"),
    done("r2"),
  ],
};

/** Session options per call. The phone-tree call runs as a personal phone-tree call with a goal. */
export const GOLDEN_OPTIONS: Record<string, Record<string, unknown>> = {
  "phone tree menus, hold, a person, digits, and a reconnect": {
    phoneTree: true,
    phoneTreeGoal: "Ask the front desk the rate for one king room tonight.",
    instructionMode: "personal",
  },
};
