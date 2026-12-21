import { EventEmitter } from "node:events";
import { mock } from "node:test";
import type { WebSocket } from "ws";
import { encodeMulaw, speechSamples } from "../src/voice/beep.js";
import { endLiveSession } from "../src/voice/live-sessions.js";
import { resetMailboxes } from "../src/voice/mailbox.js";
import { attachTwilioStream } from "../src/voice/media-stream.js";
import type { CallControl, TakeoverBoard } from "../src/portal/takeover.js";
import type { OpenerCache } from "../src/voice/fast-opener.js";
import type { JsonSocket } from "../src/voice/session.js";
import { quietLog, type harness } from "./helpers.js";

// A placed call driven through the real media stream on a clock, for replays of prod call timelines. The caller turns on
// mocked timers first (onMockedClock in bob-fixes-2-baseline.ts). As in call-sim.ts, the fake xAI answers what the
// session asks for: each session.update with session.updated, and each response.create or forced line with a reply's
// audio, and it can reply on its own, as xAI's server VAD does. A response.cancel stops the reply under way: its audio
// not yet sent never comes, and its response.done says cancelled. The fake Twilio plays what it is sent in real time and
// echoes each mark once the audio queued before it has played, or at once after a clear.

type Box = ReturnType<typeof harness>;

/** 20 ms of a caller's voice, of quiet, and of soft room noise (under the 450 rms a frame needs to be more than quiet). */
export const VOICE = Buffer.from(encodeMulaw(speechSamples(20))).toString("base64");
export const QUIET = Buffer.alloc(160, 0xff).toString("base64");
export const ROOM_NOISE = Buffer.from(
  encodeMulaw(Int16Array.from({ length: 160 }, (_, i) => Math.round(260 * Math.sin(i * 0.9) + 90 * Math.sin(i * 2.3)))),
).toString("base64");
/** 100 ms of Bob's audio, as xAI sends it: one Twilio media message of 800 bytes. A room-tone frame is 160. */
const CHUNK = Buffer.from(encodeMulaw(speechSamples(100))).toString("base64");
const CHUNK_BYTES = 800;
const CHUNK_MS = 100;
const STEP_MS = 10;

export interface SimReply {
  text: string;
  /** How long its audio is. Default: about 60 ms a character, at least 500 ms. */
  audioMs?: number;
  /** Tool calls after its words, by name, with their JSON arguments. */
  tools?: { name: string; args?: string }[];
  /**
   * Its words, tools, and end come this long after its audio, as xAI's do on a long reply: until then the session has
   * no tool call for it. Default 0, all at once. A response.cancel before then stops them.
   */
  toolsAfterMs?: number;
  /** Its tool calls come before its transcript is done, as xAI can send them. Default false: words, then tools. */
  toolsFirst?: boolean;
  /** Its tool calls come before any of its audio, and the rest `toolsBeforeAudioMs` later. Default false. */
  toolsBeforeAudio?: boolean;
  toolsBeforeAudioMs?: number;
  /** Its words as more than one output item, each with a transcript of its own, in order. Default: one item, `text`. */
  items?: string[];
  /**
   * It is cut after this much of its audio: only that much is sent, its transcript is `cutText` (or none), its tools
   * still come, and it ends cancelled. Default: not cut.
   */
  cutAfterMs?: number;
  cutText?: string;
}

export interface StreamSimOptions {
  /** A stream resume, such as listen. */
  resume?: string;
  /** xAI's session.updated, after a session.update. Default 150 ms. */
  configMs?: number;
  /** xAI's first audio, after it is asked for a reply or a line. Default 450 ms. */
  replyMs?: number;
  /** What Bob says when the session asks for a reply, in order. A forced line says its own words. */
  replies?: (SimReply | ((ask: Record<string, unknown>) => SimReply))[];
  /** What Bob says once `replies` has run out. Default: no reply. */
  thenReply?: SimReply;
  /** Twilio echoes a mark this long after the audio before it has played. Default 0. */
  markLagMs?: number;
  /** Openers rendered while the phone rang (FAST_OPENER_ENABLED, BOB_BARGE_FIX_OPENER). Default: none. */
  openers?: OpenerCache;
  /** The owner can take the call over, as from the portal (takeOver, handBack). Default: no takeover board. */
  takeover?: boolean;
}

/** A line the session asked xAI for: a response.create's instructions, or a forced line's words. */
export interface Ask {
  at: number;
  kind: "forced" | "reply";
  text: string;
}

interface Pending {
  at: number;
  seq: number;
  run: () => void;
}

interface ActiveReply {
  id: string;
  cancelled: boolean;
  done: boolean;
}

export class StreamSim {
  readonly xaiSent: { at: number; event: Record<string, unknown> }[] = [];
  readonly twilioSent: { at: number; event: Record<string, unknown> }[] = [];
  private readonly startAt = Date.now();
  private pending: Pending[] = [];
  private seq = 0;
  private listeners: Record<string, ((...args: unknown[]) => void)[]> = {};
  private replyCount = 0;
  private responseSeq = 0;
  private replies: ActiveReply[] = [];
  private playoutAt = 0;
  private marks: { name: string; at: number }[] = [];
  private readonly twilio: EventEmitter & { readyState: number; OPEN: number; send: (data: unknown) => void; close: () => void };
  private closed = false;
  /** What the portal's takeover board would hold for the call, with the `takeover` option. */
  private control: CallControl | null = null;

  constructor(
    private readonly box: Box,
    readonly callId: string,
    private readonly options: StreamSimOptions = {},
  ) {
    const call = box.store.getCall(callId);
    if (!call?.streamToken) throw new Error(`call ${callId} has no stream token`);
    const xai: JsonSocket = {
      send: (data: string) => this.fromSession(JSON.parse(data) as Record<string, unknown>),
      close: () => {},
      on: (event, listener) => {
        (this.listeners[event] ??= []).push(listener as (...args: unknown[]) => void);
      },
    };
    this.twilio = Object.assign(new EventEmitter(), {
      readyState: 1,
      OPEN: 1,
      send: (data: unknown) => this.fromSessionToTwilio(JSON.parse(String(data)) as Record<string, unknown>),
      close() {},
    });
    attachTwilioStream(this.twilio as unknown as WebSocket, {
      store: box.store,
      service: box.calls,
      agent: box.agent,
      env: box.env,
      log: quietLog(),
      ...(options.openers ? { openers: options.openers } : {}),
      ...(options.takeover
        ? {
            takeover: {
              register: (_callId: string, control: CallControl) => {
                this.control = control;
              },
              unregister: () => {},
              holder: () => null,
              forceEnd: () => {},
            } as unknown as TakeoverBoard,
          }
        : {}),
      openXai: () => {
        // A new socket: its listeners are its own. It opens on the next step, as a real one does.
        this.listeners = {};
        this.at(this.now(), () => this.emit("open"));
        return xai;
      },
    });
    const customParameters: Record<string, string> = { callId: call.id, token: call.streamToken };
    if (options.resume) customParameters.resume = options.resume;
    this.twilio.emit("message", JSON.stringify({ event: "start", start: { streamSid: "MZ1", customParameters } }));
  }

  /** Milliseconds since the stream started. */
  now(): number {
    return Date.now() - this.startAt;
  }

  at(at: number, run: () => void): void {
    this.pending.push({ at, seq: (this.seq += 1), run });
  }

  /** Far-end audio frames from `at` for `ms`. */
  frames(at: number, ms: number, payload = VOICE): void {
    for (let t = 0; t < ms; t += 20) {
      this.at(at + t, () => this.twilio.emit("message", JSON.stringify({ event: "media", media: { payload, track: "inbound" } })));
    }
  }

  /** Far-end audio from `at`: these samples, in 20 ms frames, such as a voicemail's beep. */
  samples(at: number, samples: Int16Array): void {
    const bytes = encodeMulaw(samples);
    for (let offset = 0, t = 0; offset < bytes.length; offset += 160, t += 20) {
      const payload = Buffer.from(bytes.subarray(offset, offset + 160)).toString("base64");
      this.at(at + t, () => this.twilio.emit("message", JSON.stringify({ event: "media", media: { payload, track: "inbound" } })));
    }
  }

  /**
   * The far end says `text` from `at` for `ms`: its voice, then its final transcript `finalAfterMs` after it ends. With
   * `vad`, xAI's server VAD hears it too: speech_started and speech_stopped around the voice. `partial` sends the words
   * as a partial transcript that long after the voice starts.
   */
  say(
    at: number,
    text: string,
    ms: number,
    opts: { itemId?: string; vad?: boolean; finalAfterMs?: number | null; partialAfterMs?: number; partialText?: string } = {},
  ): void {
    const itemId = opts.itemId ?? `far-${at}`;
    if (opts.vad) this.at(at, () => this.xai({ type: "input_audio_buffer.speech_started", item_id: itemId }));
    this.frames(at, ms, VOICE);
    if (opts.vad) this.at(at + ms, () => this.xai({ type: "input_audio_buffer.speech_stopped", item_id: itemId }));
    if (opts.partialAfterMs != null) this.partial(at + opts.partialAfterMs, opts.partialText ?? text, itemId);
    const finalAfter = opts.finalAfterMs === undefined ? 300 : opts.finalAfterMs;
    if (finalAfter != null) this.hear(at + ms + finalAfter, text, itemId);
  }

  /** A final transcript at `at`. */
  hear(at: number, text: string, itemId = `far-${at}`): void {
    this.at(at, () => this.xai({ type: "conversation.item.input_audio_transcription.completed", item_id: itemId, transcript: text }));
  }

  /** A partial transcript at `at`. */
  partial(at: number, text: string, itemId: string): void {
    this.at(at, () => this.xai({ type: "conversation.item.input_audio_transcription.updated", item_id: itemId, transcript: text }));
  }

  /** xAI's server VAD hears speech start at `at`, and stop `ms` later, or never with null. */
  vad(at: number, ms: number | null, itemId: string): void {
    this.at(at, () => this.xai({ type: "input_audio_buffer.speech_started", item_id: itemId }));
    if (ms != null) this.at(at + ms, () => this.xai({ type: "input_audio_buffer.speech_stopped", item_id: itemId }));
  }

  /** xAI replies on its own at `at`, as its server VAD does: response.created, and its audio `leadMs` later. */
  respond(at: number, reply: SimReply, leadMs = 0): void {
    this.at(at, () => this.reply(reply, leadMs));
  }

  /** xAI calls a tool on its own at `at`: a response with only that call. */
  tool(at: number, name: string, args = "{}"): void {
    this.at(at, () => this.reply({ text: "", audioMs: 0, tools: [{ name, args }] }, 0));
  }

  /** The owner takes the call over at `at`, as from the portal. Needs the `takeover` option. */
  takeOver(at: number): void {
    this.at(at, () => this.control?.beginTakeover());
  }

  /** The owner hands the call back to Bob at `at`. */
  handBack(at: number): void {
    this.at(at, () => this.control?.handBack());
  }

  /** xAI's socket drops at `at`, and any reply it was making is gone with it. The session opens another. */
  dropXai(at: number): void {
    this.at(at, () => {
      for (const reply of this.replies) reply.cancelled = true;
      this.emit("close", 1006, Buffer.from("gone"));
    });
  }

  /** Twilio's asynchronous AMD result arrives at `at`. */
  amd(at: number, answeredBy: string): void {
    this.at(at, () => {
      const sid = this.box.store.getCall(this.callId)?.twilioCallSid ?? "";
      this.box.calls.amdStatus({ callSid: sid, answeredBy });
    });
  }

  /** The far end hangs up at `at`. */
  hangUp(at: number): void {
    this.at(at, () => this.twilio.emit("message", JSON.stringify({ event: "stop", streamSid: "MZ1", stop: {} })));
  }

  /** Runs everything due up to `at`, the clock moving STEP_MS at most at a time so the session's own timers fire on time. */
  until(at: number): void {
    for (;;) {
      this.pending.sort((a, b) => a.at - b.at || a.seq - b.seq);
      while (this.pending.length > 0 && this.pending[0].at <= this.now()) {
        const due = this.pending.shift()!;
        if (!this.closed) due.run();
        this.pending.sort((a, b) => a.at - b.at || a.seq - b.seq);
      }
      if (this.now() >= at) return;
      const next = Math.min(at, this.pending[0]?.at ?? at, this.now() + STEP_MS);
      mock.timers.tick(Math.max(1, next - this.now()));
    }
  }

  /** The stream closes, as when Twilio ends the call. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.twilio.emit("close", 1000, Buffer.from("done"));
    resetMailboxes();
    endLiveSession(this.callId, "sim");
  }

  /** The call's stored events, with when they happened. */
  events(): { at: number; type: string; detail: string }[] {
    return this.box.store
      .listEvents(this.callId)
      .map((event) => ({ at: Date.parse(event.createdAt) - this.startAt, type: event.type, detail: event.detail ?? "" }));
  }

  of(type: string): { at: number; detail: string }[] {
    return this.events()
      .filter((event) => event.type === type)
      .map(({ at, detail }) => ({ at, detail }));
  }

  /** What the session asked xAI for: forced lines and response.create instructions, with when. */
  asks(): Ask[] {
    return this.xaiSent.flatMap(({ at, event }): Ask[] => {
      if (event.type === "response.create") {
        const response = event.response as { instructions?: string } | undefined;
        return [{ at, kind: "reply", text: response?.instructions ?? "" }];
      }
      const item = event.item as { type?: string; content?: { text?: string }[] } | undefined;
      if (event.type === "conversation.item.create" && item?.type === "force_message") {
        return [{ at, kind: "forced", text: item.content?.[0]?.text ?? "" }];
      }
      return [];
    });
  }

  /** Every session.update sent, with when. */
  updates(): { at: number; session: Record<string, unknown> }[] {
    return this.xaiSent
      .filter(({ event }) => event.type === "session.update")
      .map(({ at, event }) => ({ at, session: event.session as Record<string, unknown> }));
  }

  /** When Bob's audio went to Twilio: media messages of a reply's 100 ms chunk, not the room tone's 20 ms frames. */
  bobAudioAt(): number[] {
    return this.twilioSent.filter(({ event }) => event.event === "media" && mediaBytes(event) === CHUNK_BYTES).map(({ at }) => at);
  }

  /** When room-tone frames went to Twilio on their own: 20 ms media messages. */
  bedAt(): number[] {
    return this.twilioSent.filter(({ event }) => event.event === "media" && mediaBytes(event) === 160).map(({ at }) => at);
  }

  /** Everything the call sent and stored, with when, for a switch-off record. */
  record(): Record<string, unknown> {
    const row = this.box.store.getCall(this.callId);
    return {
      xai: this.xaiSent.map(({ at, event }) => [at, event]),
      twilio: this.twilioSent.map(({ at, event }) => [at, event]),
      events: this.events().map(({ at, type, detail }) => `${at} ${type} ${detail}`),
      row: row
        ? { status: row.status, outcome: row.outcome, answeredBy: row.answeredBy, hangupReason: row.hangupReason, error: row.error }
        : null,
      hangups: this.box.telephony.hangups,
    };
  }

  private emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners[event] ?? []) listener(...args);
  }

  /** An event from xAI, now. */
  xai(event: Record<string, unknown>): void {
    if (this.closed) return;
    this.emit("message", JSON.stringify(event));
  }

  private fromSession(event: Record<string, unknown>): void {
    this.xaiSent.push({ at: this.now(), event });
    if (event.type === "session.update") {
      this.at(this.now() + (this.options.configMs ?? 150), () => this.xai({ type: "session.updated" }));
      return;
    }
    if (event.type === "response.cancel") {
      const active = this.replies.filter((reply) => !reply.done && !reply.cancelled).at(-1);
      if (!active) return;
      active.cancelled = true;
      this.at(this.now(), () => this.finish(active, "cancelled"));
      return;
    }
    const replyMs = this.options.replyMs ?? 450;
    if (event.type === "response.create") {
      const next = this.options.replies?.[this.replyCount] ?? this.options.thenReply;
      if (!next) return;
      if (this.options.replies?.[this.replyCount]) this.replyCount += 1;
      const reply = typeof next === "function" ? next(event) : next;
      // xAI makes the reply at once, and its audio comes replyMs later.
      this.at(this.now() + 30, () => this.reply(reply, Math.max(0, replyMs - 30)));
      return;
    }
    const item = event.item as { type?: string; content?: { text?: string }[] } | undefined;
    if (event.type === "conversation.item.create" && item?.type === "force_message") {
      const text = item.content?.[0]?.text ?? "";
      this.at(this.now() + 30, () => this.reply({ text }, Math.max(0, replyMs - 30)));
    }
  }

  /** A reply: response.created now, then `leadMs` later its audio, words, tools, and end, unless it was cancelled first. */
  private reply(reply: SimReply, leadMs: number): void {
    const active: ActiveReply = { id: `r${(this.responseSeq += 1)}`, cancelled: false, done: false };
    this.replies.push(active);
    this.xai({ type: "response.created", response: { id: active.id } });
    // Its tools first, then its audio and the rest of it a moment later, unless it was cancelled in between.
    if (reply.toolsBeforeAudio) {
      const early = reply.tools ?? [];
      this.at(this.now() + leadMs, () => {
        if (active.cancelled || active.done) return;
        early.forEach((tool, index) => {
          this.xai({
            type: "response.function_call_arguments.done",
            response_id: active.id,
            name: tool.name,
            call_id: `${active.id}-${index}`,
            arguments: tool.args ?? "{}",
          });
        });
      });
      leadMs += reply.toolsBeforeAudioMs ?? 200;
      reply = { ...reply, tools: [], toolsBeforeAudio: false };
    }
    this.at(this.now() + leadMs, () => {
      if (active.cancelled || active.done) return;
      const full = reply.audioMs ?? Math.max(500, reply.text.length * 60);
      const ms = reply.cutAfterMs != null ? Math.min(full, reply.cutAfterMs) : full;
      // A long reply's words stream ahead of its audio, as xAI's transcript deltas do.
      if (reply.toolsAfterMs && reply.text) {
        this.xai({ type: "response.output_audio_transcript.delta", response_id: active.id, item_id: `it-${active.id}`, delta: reply.text });
      }
      for (let sent = 0; sent < ms; sent += CHUNK_MS) {
        this.xai({ type: "response.output_audio.delta", response_id: active.id, item_id: `it-${active.id}`, content_index: 0, delta: CHUNK });
      }
      const end = () => {
        if (active.cancelled || active.done) return;
        const words = () => {
          const cut = reply.cutAfterMs != null;
          const items = cut ? (reply.cutText ? [reply.cutText] : []) : (reply.items ?? (reply.text ? [reply.text] : []));
          items.forEach((transcript, index) => {
            const itemId = index === 0 ? `it-${active.id}` : `it-${active.id}-${index}`;
            this.xai({ type: "response.output_audio_transcript.done", response_id: active.id, item_id: itemId, transcript });
          });
        };
        const tools = () =>
          reply.tools?.forEach((tool, index) => {
            this.xai({
              type: "response.function_call_arguments.done",
              response_id: active.id,
              name: tool.name,
              call_id: `${active.id}-${index}`,
              arguments: tool.args ?? "{}",
            });
          });
        if (reply.toolsFirst) {
          tools();
          words();
        } else {
          words();
          tools();
        }
        this.finish(active, reply.cutAfterMs != null ? "cancelled" : "completed");
      };
      if (reply.toolsAfterMs) this.at(this.now() + reply.toolsAfterMs, end);
      else end();
    });
  }

  private finish(active: ActiveReply, status: "completed" | "cancelled"): void {
    if (active.done) return;
    active.done = true;
    this.xai({ type: "response.done", response: { id: active.id, status } });
  }

  private fromSessionToTwilio(event: Record<string, unknown>): void {
    const now = this.now();
    this.twilioSent.push({ at: now, event });
    if (event.event === "media") {
      const ms = (mediaBytes(event) / 8000) * 1000;
      this.playoutAt = Math.max(this.playoutAt, now) + ms;
      return;
    }
    if (event.event === "clear") {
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
    this.twilio.emit("message", JSON.stringify({ event: "mark", streamSid: "MZ1", mark: { name } }));
  }
}

function mediaBytes(event: Record<string, unknown>): number {
  const payload = (event.media as { payload?: unknown } | undefined)?.payload;
  return typeof payload === "string" ? Buffer.from(payload, "base64").length : 0;
}
