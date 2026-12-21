import { performance } from "node:perf_hooks";
import type { Logger } from "../logger.js";
import { CallSoundboard, type SoundboardHost, type SoundboardReason, type SoundboardState } from "./call.js";
import type { ClipLibrary } from "./clips.js";
import { SoundLimits } from "./limits.js";

export type SoundboardDenial = SoundboardReason | "cooldown" | "unknown_clip" | "not_listening";

export type SoundboardReply =
  | { type: "soundboard_ack"; callId: string; clipId: string; durationMs: number }
  | { type: "soundboard_denied"; callId: string; reason: SoundboardDenial; retryAfterMs?: number };

export interface SoundboardStateMessage extends SoundboardState {
  type: "soundboard_state";
  callId: string;
}

export interface SoundboardBoardDeps {
  library: ClipLibrary;
  log: Logger;
  /** Sends a message to everyone listening to the call in the portal. */
  notify: (callId: string, message: SoundboardStateMessage) => void;
  /** The store says a transfer is dialing or answered. */
  transferActive?: (callId: string) => boolean;
  /** Wall clock for the cooldowns. */
  now?: () => number;
  /** Monotonic clock for pacing. */
  clock?: () => number;
  every?: (fn: () => void, ms: number) => { cancel(): void };
}

function every(fn: () => void, ms: number): { cancel(): void } {
  const timer = setInterval(fn, ms);
  timer.unref?.();
  return { cancel: () => clearInterval(timer) };
}

export function soundboardStateMessage(callId: string, state: SoundboardState): SoundboardStateMessage {
  return { type: "soundboard_state", callId, ...state };
}

function denied(callId: string, reason: SoundboardDenial): SoundboardReply {
  return { type: "soundboard_denied", callId, reason };
}

/**
 * Every live call's soundboard, and the limits they share: a per-session cooldown and a
 * per-call cap. Only built when PORTAL_SOUNDBOARD_ENABLED is on. The whisper leg never attaches.
 */
export class SoundboardBoard {
  readonly library: ClipLibrary;
  private readonly calls = new Map<string, CallSoundboard>();
  private readonly limits: SoundLimits;

  constructor(private readonly deps: SoundboardBoardDeps) {
    this.library = deps.library;
    this.limits = new SoundLimits(deps.now ?? Date.now);
  }

  /** The voice session's soundboard for this call. A newer stream for the same call takes over from an older one. */
  attach(callId: string): (host: SoundboardHost) => CallSoundboard {
    return (host) => {
      const link: CallSoundboard = new CallSoundboard({
        callId,
        log: this.deps.log,
        clock: this.deps.clock ?? (() => performance.now()),
        every: this.deps.every ?? every,
        notify: (state) => this.deps.notify(callId, soundboardStateMessage(callId, state)),
        capped: () => this.limits.capped(callId),
        onClose: () => {
          if (this.calls.get(callId) === link) this.calls.delete(callId);
        },
      });
      const older = this.calls.get(callId);
      this.calls.set(callId, link);
      older?.close();
      return link.attach(host);
    };
  }

  /**
   * A play from the portal. The clip must be one of the library's, the call must have a
   * soundboard, and its gate must be open. Then the cap and the cooldown are claimed in one
   * synchronous step, and the clip starts, replacing one that is playing.
   */
  play(input: { callId: string; owner: string; clipId: unknown }): SoundboardReply {
    const clip = this.library.get(input.clipId);
    if (!clip) return denied(input.callId, "unknown_clip");
    const link = this.calls.get(input.callId);
    if (!link) return denied(input.callId, "not_answered");
    if (this.deps.transferActive?.(input.callId)) return denied(input.callId, "transfer");
    const blocked = link.block();
    if (blocked) return denied(input.callId, blocked);
    const claim = this.limits.claim(input.owner, input.callId);
    if (!claim.ok) {
      if (claim.reason === "cap") return denied(input.callId, "cap");
      return { type: "soundboard_denied", callId: input.callId, reason: "cooldown", retryAfterMs: claim.retryAfterMs };
    }
    link.play(clip);
    return { type: "soundboard_ack", callId: input.callId, clipId: clip.id, durationMs: clip.durationMs };
  }

  /** The owner's Stop. True when a clip was playing. */
  stop(callId: string): boolean {
    return this.calls.get(callId)?.stop() ?? false;
  }

  stateMessage(callId: string): SoundboardStateMessage {
    const link = this.calls.get(callId);
    return soundboardStateMessage(callId, link ? link.state() : { allowed: false, reason: "not_answered", playing: null });
  }
}
