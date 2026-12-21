import type { Logger } from "../logger.js";
import { twilioClear, twilioMark, twilioOutboundMedia } from "../voice/protocol.js";
import { SoundNotes } from "./ai-note.js";
import type { SoundboardClip } from "./clips.js";
import { SoundboardGate, type GateFacts, type SoundboardBlock } from "./gate.js";
import { MIX_FRAME_MS, SoundMixer, type ClipEnd, type MixedFrame } from "./mixer.js";
import { WireLedger, type WireFlags } from "./wire.js";

/** How often the page is told when the soundboard opens or closes. */
export const STATE_POLL_MS = 250;
/** A clip that starts while Twilio still holds more than this of the assistant's reply re-times that reply under it. */
export const CATCH_UP_MIN_MS = 250;
/** The re-time starts this far behind the send clock, so a few ms may play twice rather than be skipped. */
export const CATCH_UP_REWIND_MS = 40;
/** The early echo of a mark sent again after a re-time is expected within this long. */
const SWALLOW_MS = 1_500;

export type SoundboardReason = SoundboardBlock | "cap";

export interface SoundboardState {
  allowed: boolean;
  reason: SoundboardReason | null;
  /** The clip playing now, or null. */
  playing: string | null;
}

/** What the soundboard reads and calls on its voice session. */
export interface SoundboardHost {
  /** VoiceSession.soundboardBlock(): the session's one answer to "may a clip play now?". */
  block(): SoundboardBlock | null;
  /** One message on the Twilio leg. Dropped once the stream is gone. */
  send(payload: string): void;
  streamSid(): string;
  /** The echo guard hears what really went out, the clip included. */
  noteOutbound(bytes: Uint8Array): void;
  /** The echo guard: Twilio dropped what it had queued. */
  noteCleared(): void;
  /** Portal listen, the assistant's channel. */
  tap(payload: string): void;
  /** Portal listen: drop the assistant audio the page has queued. */
  tapCleared(): void;
  /** Portal listen while the owner holds the call: the clip alone, for the owner's own tab, which plays neither the assistant's channel nor the owner's mic. */
  clipTap(payload: string): void;
  /** Portal listen: the owner's own tab drops the clip audio it has queued. */
  clipCleared(): void;
  xai(body: Record<string, unknown>): void;
  /** The xAI socket is open and configured. */
  xaiReady(): boolean;
  /** The assistant has a response going. */
  assistantBusy(): boolean;
  ownerTalking(): boolean;
  event(type: string, detail: string): void;
}

/** The gate's facts, plus what the session knows about a transfer that the soundboard combines with its own. */
export interface SessionFacts extends GateFacts {
  /** The transfer itself began (it may have failed since). */
  transferArmed: boolean;
}

export interface CallSoundboardDeps {
  callId: string;
  log: Logger;
  /** A monotonic clock in ms. */
  clock: () => number;
  every: (fn: () => void, ms: number) => { cancel(): void };
  notify: (state: SoundboardState) => void;
  capped: () => boolean;
  onClose: () => void;
}

interface PlayInfo {
  clipId: string;
  label: string;
  whileAi: boolean;
  whileTakeover: boolean;
}

/**
 * One call's soundboard. Idle, it only keeps the wire ledger, and the session's audio goes to
 * Twilio exactly as it always has. While a clip plays (and for its 40 ms tail), the session
 * hands it the assistant's chunks, the owner's mic, and its marks, and a 20 ms clock paces the mix to
 * Twilio. Everything it sends goes through the echo guard, so the clip's own echo is never
 * taken for the callee.
 */
export class CallSoundboard {
  private readonly mixer = new SoundMixer();
  private readonly wire: WireLedger;
  private readonly gate = new SoundboardGate();
  private readonly notes: SoundNotes;
  private host: SoundboardHost | null = null;
  private paced = false;
  private closed = false;
  private pacer: { cancel(): void } | null = null;
  private poll: { cancel(): void } | null = null;
  /** Marks sent again after a re-time, until their early echo from the clear comes back. */
  private swallow = new Map<string, number>();
  private transferMarked = false;
  private plays = new Map<number, PlayInfo>();
  private lastState = "";
  /** When the owner's mic last went straight to Twilio. */
  private ownerAt = Number.NEGATIVE_INFINITY;
  /** What the mix carries that must not be cut or covered, until it drains. */
  private mixFlags: WireFlags = {};
  /** The last assistant chunk was part of the opening. */
  private inOpening = false;

  constructor(private readonly deps: CallSoundboardDeps) {
    this.wire = new WireLedger(deps.clock);
    this.notes = new SoundNotes(deps.clock);
  }

  /** The session hands itself over once it is built. */
  attach(host: SoundboardHost): this {
    this.host = host;
    this.poll = this.deps.every(() => this.safely(() => this.pollState()), STATE_POLL_MS);
    return this;
  }

  /** The session's facts, through the gate. Null when a clip may play. */
  gateFor(facts: SessionFacts): SoundboardBlock | null {
    if (this.closed) return "ending";
    const { transferArmed, ...gate } = facts;
    const result = this.gate.check({
      ...gate,
      // From the transfer mark until the transfer starts, neither flag on the session is set.
      transfer: gate.transfer || (this.transferMarked && !transferArmed),
      openingPlaying: gate.openingPlaying || this.wire.protectedPlaying(),
    });
    return result.ok ? null : result.reason;
  }

  block(): SoundboardBlock | null {
    if (this.closed || !this.host) return "not_answered";
    return this.host.block();
  }

  /** The session's gate facts just changed, such as a phone tree reaching a person: the page hears now, not at the next poll. */
  refresh(): void {
    this.safely(() => this.pollState());
  }

  state(): SoundboardState {
    const blocked = this.block();
    const capped = this.deps.capped();
    return {
      allowed: blocked === null && !capped,
      reason: blocked ?? (capped ? "cap" : null),
      playing: this.paced ? this.mixer.playing() : null,
    };
  }

  /** Starts a clip; the board has already checked the gate and claimed the limits. A playing clip is replaced. */
  play(clip: SoundboardClip): void {
    const host = this.host;
    if (!host || this.closed) return;
    const info: PlayInfo = {
      clipId: clip.id,
      label: clip.label,
      whileAi: host.assistantBusy() || this.wire.aheadMs() > 0,
      whileTakeover: host.ownerTalking(),
    };
    if (!this.paced) this.enterPaced();
    this.plays.set(this.mixer.play({ id: clip.id, samples: clip.samples }), info);
    this.tick();
  }

  /** The owner's Stop: the clip fades out over 15 ms. While the owner holds the call, the owner's own tab drops what it has queued of it. */
  stop(): boolean {
    if (!this.paced || !this.mixer.playing()) return false;
    this.mixer.stopClip("stop");
    this.tick();
    return true;
  }

  /**
   * An assistant chunk. True when it went into the mix; false means the session sends it as usual.
   * `opening` is the disclosure (with the recording notice), which nothing may cover or cut.
   */
  assistant(payload: string, isProtected: boolean, opening = false): boolean {
    if (this.closed) return false;
    // The first chunk of a new opening. Its later chunks, even after a clear, are the same one.
    if (opening && !this.inOpening) this.gate.opening();
    this.inOpening = opening;
    const bytes = Buffer.from(payload, "base64");
    if (!this.paced) {
      this.wire.sentAudio("assistant", bytes, { protected: isProtected, opening });
      return false;
    }
    // Mixed in, the line marks every frame until the mix is idle, so the ledger still knows it is out there.
    if (isProtected || opening) this.mixFlags = { protected: true, opening: opening || this.mixFlags.opening };
    this.mixer.pushAssistant(bytes);
    return true;
  }

  /** A frame of the owner's takeover mic. True when it went into the mix. */
  owner(payload: string): boolean {
    if (this.closed) return false;
    const bytes = Buffer.from(payload, "base64");
    if (!this.paced) {
      this.wire.sentAudio("owner", bytes.length);
      this.ownerAt = this.deps.clock();
      return false;
    }
    this.mixer.pushOwner(bytes, this.deps.clock());
    return true;
  }

  /** BOB_AMBIENCE_ENABLED: a room-tone frame the session sent Twilio itself, between Bob's turns. */
  bed(bytes: number): void {
    if (this.closed) return;
    this.wire.sentAudio("bed", bytes);
  }

  /** A mark. True when the mix will send it after the audio queued before it. */
  mark(name: string): boolean {
    if (this.closed) return false;
    if (name === "transfer") this.transferMarked = true;
    if (this.paced && this.mixer.pushMark(name)) return true;
    this.wire.sentMark(name);
    return false;
  }

  /**
   * The session sent Twilio a clear. The assistant audio queued for the mix goes with it, and
   * the marks that waited on it go right after the clear, as Twilio would return them. The clip
   * keeps playing from the next frame: only the lead Twilio had queued is lost.
   */
  cleared(): void {
    if (this.closed) return;
    this.wireCleared();
    if (!this.paced) return;
    for (const name of this.mixer.clearAssistant()) this.sendMark(name);
  }

  /** Key presses go out next. A clip must not play over them, and Twilio was just cleared, so it ends with no fade. */
  halt(dtmfBytes: number): void {
    if (this.closed) return;
    if (this.paced) {
      this.endPaced("blocked");
      this.pushState(this.host?.block() ?? null);
    }
    this.wire.sentAudio("dtmf", dtmfBytes);
  }

  /** Twilio echoed a mark. True for the early echo of a mark sent again after a re-time: the session ignores it. */
  markEcho(name: string): boolean {
    if (this.closed) return false;
    const until = this.swallow.get(name);
    if (until !== undefined) {
      this.swallow.delete(name);
      if (this.deps.clock() <= until) return true;
    }
    this.wire.echoed(name);
    return false;
  }

  /** The echo guard heard the callee's voice. A clip ducks under it, and one that starts just after still does. */
  calleeSpeech(): void {
    if (!this.closed) this.mixer.speech(this.deps.clock());
  }

  xaiSent(body: Record<string, unknown>): void {
    this.notes.xaiSent(body);
  }

  xaiEvent(type: string): void {
    this.notes.xaiEvent(type);
  }

  /** The call is over. A clip that is still playing ends with it. */
  close(): void {
    if (this.closed) return;
    if (this.paced) this.endPaced("call_end");
    this.closed = true;
    this.poll?.cancel();
    this.poll = null;
    this.deps.notify({ allowed: false, reason: "ending", playing: null });
    this.deps.onClose();
  }

  private enterPaced(): void {
    this.paced = true;
    this.mixer.reset();
    this.mixer.ownerSeen(this.ownerAt);
    if (this.wire.aheadMs() > CATCH_UP_MIN_MS) this.catchUp(this.deps.clock());
    this.pacer = this.deps.every(() => this.safely(() => this.tick()), MIX_FRAME_MS);
  }

  /** Twilio drops what it has not played. When that holds part of the opening, the callee never heard all of it. */
  private wireCleared(): void {
    if (this.wire.wouldCutOpening()) this.gate.cut();
    this.wire.cleared();
  }

  /** A timer's work. A failure is logged; it must never take the call, or the server, down. */
  private safely(work: () => void): void {
    try {
      work();
    } catch (error) {
      this.deps.log.warn("soundboard timer failed", {
        callId: this.deps.callId,
        message: error instanceof Error ? error.message : "unknown",
      });
    }
  }

  /**
   * Twilio still holds a stretch of the assistant's reply, which xAI sends faster than real time.
   * Left there, the clip would only start after it. So that stretch is cleared from Twilio and
   * queued here again, with its marks, to play under the clip. The ledger refuses when the
   * stretch holds anything that must not move (the opening or another protected line, the owner's mic,
   * key presses, the drain or transfer mark); the clip then waits its turn.
   */
  private catchUp(now: number): void {
    const host = this.host!;
    const tail = this.wire.tail(now - CATCH_UP_REWIND_MS);
    if (!tail) return;
    host.send(twilioClear(host.streamSid()));
    host.noteCleared();
    host.tapCleared();
    const names = tail.marks.map((mark) => mark.name);
    this.wire.forget(names);
    this.wireCleared();
    for (const name of names) this.swallow.set(name, now + SWALLOW_MS);
    let offset = 0;
    for (const mark of tail.marks) {
      if (mark.after > offset) this.mixer.pushAssistant(tail.bytes.subarray(offset, mark.after));
      offset = Math.max(offset, mark.after);
      if (!this.mixer.pushMark(mark.name)) this.sendMark(mark.name);
    }
    if (offset < tail.bytes.length) this.mixer.pushAssistant(tail.bytes.subarray(offset));
    this.deps.log.info("soundboard re-timed queued assistant audio", {
      callId: this.deps.callId,
      ms: Math.round(tail.bytes.length / 8),
      marks: names.length,
    });
  }

  private tick(): void {
    const host = this.host;
    if (!host || this.closed || !this.paced) return;
    const now = this.deps.clock();
    const blocked = host.block();
    if (blocked) this.mixer.stopClip("blocked");
    if (!host.ownerTalking()) this.mixer.ownerGone();
    const out = this.mixer.pull(now, this.wire.endsAt());
    for (const frame of out.frames) this.emitFrame(host, frame);
    for (const playId of out.started) {
      const info = this.plays.get(playId);
      if (info) this.notes.queue(info.label);
    }
    for (const end of out.ended) {
      this.ended(end);
      // The frame that faded it out has gone, so the owner's tab has all of the stopped clip to drop.
      if (end.endedBy === "stop" && host.ownerTalking()) host.clipCleared();
    }
    this.sendNotes(blocked);
    if (!this.mixer.active(now)) this.exitPaced();
    this.pushState(blocked);
  }

  private emitFrame(host: SoundboardHost, frame: MixedFrame): void {
    host.send(twilioOutboundMedia(host.streamSid(), Buffer.from(frame.wire).toString("base64")));
    this.wire.sentAudio("mixed", frame.wire.length, this.mixFlags);
    host.noteOutbound(frame.wire);
    host.tap(Buffer.from(frame.tap).toString("base64"));
    // The owner's own tab drops the assistant's channel while the owner holds the call, so the clip goes to it on its own.
    if (host.ownerTalking()) host.clipTap(Buffer.from(frame.clip).toString("base64"));
    for (const name of frame.marks) this.sendMark(name);
  }

  private sendMark(name: string): void {
    const host = this.host;
    if (!host) return;
    host.send(twilioMark(host.streamSid(), name));
    this.wire.sentMark(name);
  }

  private exitPaced(): void {
    this.paced = false;
    this.pacer?.cancel();
    this.pacer = null;
    this.mixFlags = {};
    this.mixer.reset();
  }

  private endPaced(reason: "blocked" | "call_end"): void {
    const ended = this.mixer.finish(reason);
    this.exitPaced();
    for (const end of ended) this.ended(end);
  }

  /** The soundboard_play event: what played and how it ended. No number, name, or words from the call. */
  private ended(end: ClipEnd): void {
    const info = this.plays.get(end.playId);
    this.plays.delete(end.playId);
    const detail = {
      clipId: end.clipId,
      durationMs: end.durationMs,
      playedMs: end.playedMs,
      ducked: end.ducked,
      endedBy: end.endedBy,
      whileAi: info?.whileAi ?? false,
      whileTakeover: info?.whileTakeover ?? false,
    };
    this.host?.event("soundboard_play", JSON.stringify(detail));
    this.deps.log.info("soundboard play", { callId: this.deps.callId, ...detail });
  }

  private sendNotes(blocked: SoundboardBlock | null): void {
    const host = this.host;
    if (!host || !this.notes.hasPending()) return;
    for (const note of this.notes.take({ ending: blocked === "ending" || this.closed, ready: host.xaiReady() })) host.xai(note);
  }

  private pollState(): void {
    if (this.closed || !this.host) return;
    const blocked = this.host.block();
    this.sendNotes(blocked);
    this.pushState(blocked);
    const now = this.deps.clock();
    for (const [name, until] of this.swallow) if (now > until) this.swallow.delete(name);
  }

  private pushState(blocked: SoundboardBlock | null): void {
    if (this.closed) return;
    const capped = this.deps.capped();
    const state: SoundboardState = {
      allowed: blocked === null && !capped,
      reason: blocked ?? (capped ? "cap" : null),
      playing: this.paced ? this.mixer.playing() : null,
    };
    const key = JSON.stringify(state);
    if (key === this.lastState) return;
    this.lastState = key;
    this.deps.notify(state);
  }
}
