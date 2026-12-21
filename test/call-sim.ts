import { mock } from "node:test";
import { encodeMulaw, speechSamples } from "../src/voice/beep.js";
import { VoiceSession, type JsonSocket } from "../src/voice/session.js";
import { testAgent } from "./helpers.js";

// A call driven on a clock, for the timelines of live calls. The fake xAI answers what the session asks for: the live
// session.update with session.updated, and each forced line or response.create with that line's audio. It can also
// answer a caller turn on its own, as xAI's server VAD does. The fake Twilio plays what it is sent in real time and
// echoes each mark once the audio queued before it has played, or at once after a clear, as Twilio does.

/** One 20 ms frame of a caller's voice, and one of quiet. */
export const VOICE = Buffer.from(encodeMulaw(speechSamples(20))).toString("base64");
export const QUIET = Buffer.alloc(160, 0xff).toString("base64");
/** 100 ms of Bob's audio. */
const CHUNK = Buffer.alloc(800, 0x55).toString("base64");
const CHUNK_MS = 100;
const START = 1_000_000;
/** How far the clock moves at most between steps. */
const STEP_MS = 10;

export type SessionOptions = Partial<ConstructorParameters<typeof VoiceSession>[0]>;

export interface SimReply {
  text: string;
  /** How long the reply's audio is. Default: about 60 ms a character, at least 500 ms. */
  audioMs?: number;
  /** Tool calls in the reply, after its words. */
  tools?: string[];
  /** xAI makes the reply this long before its audio starts, as it does: response.created comes first. */
  leadMs?: number;
  /**
   * The reply's words as xAI streams them: each piece's transcript delta, then its audio (about 60 ms a character, at
   * least 100 ms), pieceMs apart. xAI makes audio faster than it plays, so Twilio queues it. Each piece's audio has bytes
   * of its own, so heardPieces() can tell what the callee heard. A response.cancel stops the pieces still to come.
   */
  pieces?: string[];
  /** How far apart the pieces come. Default 50 ms. */
  pieceMs?: number;
}

export interface SimOptions {
  /** Session options, laid over a phone-tree call's. */
  session?: SessionOptions;
  /** xAI's session.updated, after a session.update. */
  configMs?: number;
  /** xAI's first audio, after it is asked for a reply or a line. */
  replyMs?: number;
  /** What Bob says when the session asks for a reply, in order. A forced line says its own words. */
  replies?: (SimReply | ((ask: Record<string, unknown>) => SimReply))[];
  /**
   * xAI answers these caller turns on its own (server VAD), by item id, after replyMs or the reply's own afterMs, timed
   * from the turn's final transcript, or from its speech_stopped with onStop, as xAI's server VAD does.
   */
  ownReplies?: Record<string, SimReply & { afterMs?: number; onStop?: boolean }>;
  /** Twilio echoes a mark this long after the audio sent before it has played: the round trip. Default 0. */
  markLagMs?: number;
  /** After a response.cancel, xAI's response.done for the cancelled reply comes this much later. Default 40 ms. */
  cancelMs?: number;
}

interface Pending {
  at: number;
  run: () => void;
}

export class CallSim {
  readonly session: VoiceSession;
  readonly events: { at: number; type: string; detail: string }[] = [];
  readonly xaiSent: { at: number; event: Record<string, unknown> }[] = [];
  readonly twilioSent: { at: number; event: Record<string, unknown> }[] = [];
  readonly hangups: { at: number; reason: string }[] = [];
  readonly lines: { at: number; who: "user" | "asst"; itemId: string; text: string }[] = [];
  /** Everything that happened on the call, in order, with when: for a switch-off record. */
  private readonly log: string[] = [];
  private listeners: Record<string, ((...args: unknown[]) => void)[]> = {};
  private pending: Pending[] = [];
  private replyCount = 0;
  private responseSeq = 0;
  /** When Twilio will have played everything sent so far, on the call's clock. */
  private playoutAt = 0;
  private marks: { name: string; at: number }[] = [];
  private stopped = false;
  /** Streamed replies still sending pieces, by id, with the pieces sent so far. */
  private streaming = new Map<string, { sent: string[]; reply: SimReply }>();
  /** Each streamed piece's audio bytes, and whose piece they are. */
  private tags = new Map<string, { responseId: string; piece: number; text: string }>();
  /** Bob's audio frames on Twilio's clock: when each starts and ends playing, and whether a clear dropped it first. */
  readonly bobFrames: { start: number; end: number; payload: string; dropped: boolean }[] = [];

  constructor(private readonly options: SimOptions = {}) {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: START });
    const xai: JsonSocket = {
      send: (data: string) => this.fromSession(JSON.parse(data) as Record<string, unknown>),
      close: () => {},
      on: (event, listener) => {
        (this.listeners[event] ??= []).push(listener as (...args: unknown[]) => void);
      },
    };
    this.session = new VoiceSession({
      callId: "sim",
      lead: { name: "the front desk", notes: null },
      agent: testAgent(),
      xaiBaseUrl: "wss://api.x.ai/v1/realtime",
      openXai: () => xai,
      maxCallSeconds: 3600,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      onUserLine: (itemId, text) => {
        this.lines.push({ at: this.now(), who: "user", itemId, text });
        this.note(`user ${itemId} ${text}`);
      },
      onAssistantLine: (itemId, text) => {
        this.lines.push({ at: this.now(), who: "asst", itemId, text });
        this.note(`asst ${itemId} ${text}`);
      },
      onSystemLine: (text) => this.note(`sys ${text}`),
      onOptOut: (reason) => this.note(`optout ${reason}`),
      onTool: (tool) => this.note(`tool ${tool.name}`),
      onHangup: (reason) => {
        this.hangups.push({ at: this.now(), reason });
        this.note(`hangup ${reason}`);
      },
      onEvent: (type, detail) => {
        this.events.push({ at: this.now(), type, detail });
        this.note(`event ${type} ${detail}`);
      },
      phoneTree: true,
      phoneTreeGoal: "Ask how long the wait is for a table for two.",
      instructionMode: "personal",
      onBehalfOf: "The owner",
      ...options.session,
    } as ConstructorParameters<typeof VoiceSession>[0]);
    this.session.twilioSend = (payload) => this.fromSessionToTwilio(JSON.parse(payload) as Record<string, unknown>);
    this.session.onTwilioMessage(JSON.stringify({ event: "start", streamSid: "MZ1", start: { streamSid: "MZ1" } }));
    this.session.start();
    this.emit("open");
    this.xai({ type: "session.updated" });
  }

  /** Milliseconds since the call started. */
  now(): number {
    return Date.now() - START;
  }

  /** Everything sent to xAI and Twilio and every callback, in order, with when. */
  record(): string {
    return this.log.join("\n");
  }

  private note(line: string): void {
    this.log.push(`${this.now()} ${line}`);
  }

  /** The far end talks for `ms` from `at`: speech_started, its voice, speech_stopped, then its final transcript. */
  say(at: number, text: string, ms = 1_200, itemId = `far-${at}`): void {
    this.at(at, () => this.xai({ type: "input_audio_buffer.speech_started", item_id: itemId }));
    this.frames(at, ms, VOICE);
    this.at(at + ms, () => {
      this.xai({ type: "input_audio_buffer.speech_stopped", item_id: itemId });
      if (this.options.ownReplies?.[itemId]?.onStop) this.ownReply(itemId);
    });
    this.at(at + ms + 300, () => this.final(text, itemId));
  }

  /** A final transcript at `at`, with no VAD events: a phone tree's manual turns, or a line committed on hold. */
  hear(at: number, text: string, itemId = `far-${at}`): void {
    this.at(at, () => this.final(text, itemId));
  }

  /** A partial transcript at `at`. */
  partial(at: number, text: string, itemId: string): void {
    this.at(at, () => this.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: itemId, transcript: text }));
  }

  /** xAI's server VAD hears a turn start at `at`, and stop at `at + ms`, with no transcript of its own. */
  vad(at: number, ms: number, itemId: string): void {
    this.at(at, () => this.xai({ type: "input_audio_buffer.speech_started", item_id: itemId }));
    this.at(at + ms, () => this.xai({ type: "input_audio_buffer.speech_stopped", item_id: itemId }));
  }

  /** xAI makes a reply of its own at `at`, as its server VAD does: response.created, then the reply. */
  respond(at: number, reply: SimReply): void {
    this.at(at, () => this.reply(reply));
  }

  /** Far-end audio frames from `at` for `ms`: a voice, music, or noise (VOICE), or quiet. */
  frames(at: number, ms: number, payload = VOICE): void {
    for (let t = 0; t < ms; t += 20) {
      this.at(at + t, () => this.session.onTwilioMessage(JSON.stringify({ event: "media", media: { payload, track: "inbound" } })));
    }
  }

  /** The far end hangs up at `at`. */
  hangUp(at: number): void {
    this.at(at, () => this.session.onTwilioMessage(JSON.stringify({ event: "stop", streamSid: "MZ1", stop: {} })));
  }

  /**
   * Runs everything due up to `at` ms after the call started. The clock moves at most STEP_MS at a time, so the
   * session's own timers fire within STEP_MS of when they were due, and each scripted step runs on its own time.
   */
  until(at: number): void {
    for (;;) {
      this.pending.sort((a, b) => a.at - b.at);
      while (this.pending.length > 0 && this.pending[0].at <= this.now()) {
        const due = this.pending.shift()!;
        if (!this.stopped) due.run();
        this.pending.sort((a, b) => a.at - b.at);
      }
      if (this.now() >= at) return;
      const next = Math.min(at, this.pending[0]?.at ?? at, this.now() + STEP_MS);
      mock.timers.tick(next - this.now());
    }
  }

  stop(): void {
    this.stopped = true;
    this.session.stop("test");
    mock.timers.reset();
  }

  /** Events of this type, with when they happened. */
  of(type: string): { at: number; detail: string }[] {
    return this.events.filter((event) => event.type === type).map(({ at, detail }) => ({ at, detail }));
  }

  /**
   * The streamed pieces the callee heard any of: their audio started playing before a clear dropped it, or before the
   * call's end. In play order, once each.
   */
  heardPieces(): string[] {
    const heard: string[] = [];
    for (const frame of this.bobFrames) {
      const tag = this.tags.get(frame.payload);
      if (!tag || frame.dropped || frame.start >= this.now()) continue;
      const label = `${tag.responseId}:${tag.text}`;
      if (!heard.includes(label)) heard.push(label);
    }
    return heard.map((label) => label.slice(label.indexOf(":") + 1));
  }

  /** Bob's audio that reached Twilio, by when. */
  audioAt(): number[] {
    return this.twilioSent.filter((sent) => sent.event.event === "media").map((sent) => sent.at);
  }

  /** What the session asked xAI for: forced lines and response.create instructions, with when. */
  asks(): { at: number; kind: "forced" | "reply"; text: string }[] {
    return this.xaiSent.flatMap(({ at, event }): { at: number; kind: "forced" | "reply"; text: string }[] => {
      if (event.type === "response.create") {
        const response = event.response as { instructions?: string } | undefined;
        return [{ at, kind: "reply" as const, text: response?.instructions ?? "" }];
      }
      const item = event.item as { type?: string; content?: { text?: string }[] } | undefined;
      if (event.type === "conversation.item.create" && item?.type === "force_message") {
        return [{ at, kind: "forced" as const, text: item.content?.[0]?.text ?? "" }];
      }
      return [];
    });
  }

  /** Live session.updates: the ones with turn detection on, which a phone tree sends once a person is reached. */
  liveUpdates(): number[] {
    return this.xaiSent
      .filter(({ event }) => event.type === "session.update" && (event.session as { turn_detection?: unknown })?.turn_detection != null)
      .map(({ at }) => at);
  }

  private at(at: number, run: () => void): void {
    this.pending.push({ at, run });
  }

  private emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners[event] ?? []) listener(...args);
  }

  /** An event from xAI, now. */
  xai(event: Record<string, unknown>): void {
    this.emit("message", JSON.stringify(event));
  }

  private final(text: string, itemId: string): void {
    this.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: itemId, transcript: text });
    if (!this.options.ownReplies?.[itemId]?.onStop) this.ownReply(itemId);
  }

  private ownReply(itemId: string): void {
    const own = this.options.ownReplies?.[itemId];
    if (!own) return;
    const audioAt = this.now() + (own.afterMs ?? this.options.replyMs ?? 400);
    const id = this.nextResponseId();
    this.at(Math.max(this.now(), audioAt - (own.leadMs ?? 0)), () => this.xai({ type: "response.created", response: { id } }));
    this.at(audioAt, () => this.reply(own, id));
  }

  private fromSession(event: Record<string, unknown>): void {
    this.xaiSent.push({ at: this.now(), event });
    this.note(`xai ${JSON.stringify(event)}`);
    if (event.type === "session.update") {
      this.at(this.now() + (this.options.configMs ?? 150), () => this.xai({ type: "session.updated" }));
      return;
    }
    if (event.type === "response.cancel") {
      // xAI stops the reply it is making: no more of its pieces, and its done comes a moment later.
      const [id, live] = [...this.streaming].at(-1) ?? [];
      if (!id || !live) return;
      this.streaming.delete(id);
      this.at(this.now() + (this.options.cancelMs ?? 40), () => {
        this.xai({ type: "response.output_audio_transcript.done", response_id: id, item_id: `it-${id}`, transcript: live.sent.join("") });
        this.xai({ type: "response.done", response: { id, status: "cancelled" } });
      });
      return;
    }
    if (event.type === "response.create") {
      const next = this.options.replies?.[this.replyCount];
      if (!next) return;
      this.replyCount += 1;
      const reply = typeof next === "function" ? next(event) : next;
      this.at(this.now() + (this.options.replyMs ?? 400), () => this.reply(reply));
      return;
    }
    const item = event.item as { type?: string; content?: { text?: string }[] } | undefined;
    if (event.type === "conversation.item.create" && item?.type === "force_message") {
      const text = item.content?.[0]?.text ?? "";
      this.at(this.now() + (this.options.replyMs ?? 400), () => this.reply({ text }));
    }
  }

  private nextResponseId(): string {
    return `r${(this.responseSeq += 1)}`;
  }

  /** The reply's audio, words, tools, and end. With `created`, its response.created already went out. */
  private reply(reply: SimReply, created?: string): void {
    const id = created ?? this.nextResponseId();
    const ms = reply.audioMs ?? Math.max(500, reply.text.length * 60);
    if (!created) this.xai({ type: "response.created", response: { id } });
    if (reply.pieces) {
      this.streamPieces(reply, id);
      return;
    }
    for (let sent = 0; sent < ms; sent += CHUNK_MS) {
      this.xai({ type: "response.output_audio.delta", response_id: id, item_id: `it-${id}`, content_index: 0, delta: CHUNK });
    }
    // A reply with no words, such as a bare end_call, has no transcript.
    if (reply.text) {
      this.xai({ type: "response.output_audio_transcript.done", response_id: id, item_id: `it-${id}`, transcript: reply.text });
    }
    reply.tools?.forEach((name, index) => {
      this.xai({ type: "response.function_call_arguments.done", response_id: id, name, call_id: `${id}-${index}`, arguments: "{}" });
    });
    this.xai({ type: "response.done", response: { id } });
  }

  /** A streamed reply: each piece's words, then its audio, pieceMs apart, and its done after the last. */
  private streamPieces(reply: SimReply, id: string): void {
    const pieces = reply.pieces ?? [];
    const step = reply.pieceMs ?? 50;
    const start = this.now();
    const live = { sent: [] as string[], reply };
    this.streaming.set(id, live);
    pieces.forEach((piece, index) => {
      this.at(start + index * step, () => {
        if (this.streaming.get(id) !== live) return;
        live.sent.push(piece);
        this.xai({ type: "response.output_audio_transcript.delta", response_id: id, item_id: `it-${id}`, content_index: 0, delta: piece });
        const payload = this.pieceAudio(id, index, piece);
        for (let sent = 0; sent < Math.max(100, piece.length * 60); sent += CHUNK_MS) {
          this.xai({ type: "response.output_audio.delta", response_id: id, item_id: `it-${id}`, content_index: 0, delta: payload });
        }
      });
    });
    this.at(start + pieces.length * step, () => {
      if (this.streaming.get(id) !== live) return;
      this.streaming.delete(id);
      this.xai({ type: "response.output_audio_transcript.done", response_id: id, item_id: `it-${id}`, transcript: pieces.join("") });
      reply.tools?.forEach((name, index) => {
        this.xai({ type: "response.function_call_arguments.done", response_id: id, name, call_id: `${id}-${index}`, arguments: "{}" });
      });
      this.xai({ type: "response.done", response: { id } });
    });
  }

  /** 100 ms of audio with bytes of its own for this reply's piece, so the frames on Twilio say whose they are. */
  private pieceAudio(id: string, index: number, text: string): string {
    const bytes = Buffer.alloc(800, 0x55);
    bytes[0] = 0x20 + (Number(id.replace(/\D/g, "")) % 64);
    bytes[1] = 0x20 + (index % 64);
    const payload = bytes.toString("base64");
    this.tags.set(payload, { responseId: id, piece: index, text });
    return payload;
  }

  private fromSessionToTwilio(event: Record<string, unknown>): void {
    const now = this.now();
    this.twilioSent.push({ at: now, event });
    this.note(`twilio ${JSON.stringify(event)}`);
    if (event.event === "media") {
      const payload = (event.media as { payload: string }).payload;
      const ms = (Buffer.from(payload, "base64").length / 8000) * 1000;
      const start = Math.max(this.playoutAt, now);
      this.bobFrames.push({ start, end: start + ms, payload, dropped: false });
      this.playoutAt = start + ms;
      return;
    }
    if (event.event === "clear") {
      for (const frame of this.bobFrames) if (frame.start >= now) frame.dropped = true;
      this.playoutAt = now;
      const marks = this.marks;
      this.marks = [];
      for (const mark of marks) this.at(now, () => this.echoMark(mark.name));
      return;
    }
    if (event.event === "mark") {
      const name = (event.mark as { name: string }).name;
      const mark = { name, at: Math.max(this.playoutAt, now) + (this.options.markLagMs ?? 0) };
      this.marks.push(mark);
      this.at(mark.at, () => {
        if (!this.marks.includes(mark)) return;
        this.marks = this.marks.filter((known) => known !== mark);
        this.echoMark(name);
      });
    }
  }

  private echoMark(name: string): void {
    this.session.onTwilioMessage(JSON.stringify({ event: "mark", streamSid: "MZ1", mark: { name } }));
  }
}
