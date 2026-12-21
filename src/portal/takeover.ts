export const TAKEOVER_GRACE_MS = 5000;

export type TakeoverBlock = "whisper" | "transfer" | "voicemail" | "screening" | null;

export interface CallControl {
  beginTakeover(): void;
  injectOwnerMulaw(payload: string): void;
  handBack(): void;
  takeoverBlock(): TakeoverBlock;
}

export interface TakeoverHooks {
  onStart: (callId: string, listenerId: string) => void;
  onHandback: (
    callId: string,
    listenerId: string,
    reason: "owner" | "reconnect" | "transfer" | "ended",
    startedAt: number,
  ) => void;
  onOwnerAudio: (callId: string, payload: string, exceptListenerId: string) => void;
  transferActive: (callId: string) => boolean;
  notify: (callId: string, message: unknown) => void;
}

interface Hold {
  callId: string;
  sessionId: string;
  listenerId: string | null;
  ownerListenerId: string;
  startedAt: number;
  timer: { cancel(): void } | null;
}

export interface Timer {
  cancel(): void;
}

function defaultSchedule(fn: () => void, ms: number): Timer {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return { cancel: () => clearTimeout(timer) };
}

export class TakeoverBoard {
  private readonly controls = new Map<string, CallControl>();
  private readonly holds = new Map<string, Hold>();

  constructor(
    private readonly hooks: TakeoverHooks,
    private readonly schedule: (fn: () => void, ms: number) => Timer = defaultSchedule,
    private readonly graceMs = TAKEOVER_GRACE_MS,
  ) {}

  register(callId: string, control: CallControl): void {
    this.controls.set(callId, control);
  }

  unregister(callId: string, control?: CallControl): void {
    if (control && this.controls.get(callId) !== control) return;
    this.controls.delete(callId);
    this.forceEnd(callId, "ended");
  }

  /** End a hold because the call is hanging up. Do not hand the assistant back. */
  dropHold(callId: string): void {
    this.forceEnd(callId, "ended");
  }

  forceEnd(callId: string, reason: "transfer" | "ended"): void {
    const hold = this.holds.get(callId);
    if (!hold) return;
    hold.timer?.cancel();
    this.holds.delete(callId);
    if (reason === "transfer") {
      try {
        this.controls.get(callId)?.handBack();
      } catch {
        // The assistant hand-back must not throw out of the socket.
      }
    }
    this.hooks.onHandback(callId, hold.ownerListenerId, reason, hold.startedAt);
    this.hooks.notify(callId, { type: "handback", ok: true, callId, reason });
  }

  takeover(input: {
    callId: string;
    listenerId: string;
    sessionId: string;
  }): { ok: true; resumed: boolean } | { ok: false; error: string } {
    if (this.hooks.transferActive(input.callId)) {
      return { ok: false, error: "Takeover is not available during a transfer." };
    }
    const control = this.controls.get(input.callId);
    if (!control) return { ok: false, error: "That call is not connected yet." };
    const block = control.takeoverBlock();
    if (block === "whisper") return { ok: false, error: "Takeover is not available while a transfer whisper is playing." };
    if (block === "transfer") return { ok: false, error: "Takeover is not available during a transfer." };
    if (block === "voicemail") return { ok: false, error: "Takeover is not available while a voicemail is playing." };
    if (block === "screening") return { ok: false, error: "Takeover is not available while a screener is on the line." };
    const existing = this.holds.get(input.callId);
    if (existing) {
      if (existing.sessionId !== input.sessionId) {
        return { ok: false, error: "Someone already has this call." };
      }
      if (existing.listenerId && existing.listenerId !== input.listenerId) {
        return { ok: false, error: "You already have this call in another window." };
      }
      existing.timer?.cancel();
      existing.timer = null;
      existing.listenerId = input.listenerId;
      existing.ownerListenerId = input.listenerId;
      return { ok: true, resumed: true };
    }
    const other = [...this.holds.values()].find((hold) => hold.sessionId === input.sessionId);
    if (other) return { ok: false, error: "Hand back the other call first." };
    try {
      control.beginTakeover();
    } catch {
      return { ok: false, error: "Takeover could not start." };
    }
    this.holds.set(input.callId, {
      callId: input.callId,
      sessionId: input.sessionId,
      listenerId: input.listenerId,
      ownerListenerId: input.listenerId,
      startedAt: Date.now(),
      timer: null,
    });
    this.hooks.onStart(input.callId, input.listenerId);
    return { ok: true, resumed: false };
  }

  handback(input: {
    callId: string;
    listenerId: string;
    sessionId: string;
  }): { ok: true } | { ok: false; error: string } {
    const hold = this.holds.get(input.callId);
    if (!hold || hold.sessionId !== input.sessionId) return { ok: false, error: "You do not have this call." };
    if (hold.listenerId && hold.listenerId !== input.listenerId) {
      return { ok: false, error: "You do not have this call." };
    }
    this.finish(hold, input.listenerId, "owner");
    return { ok: true };
  }

  /** The listener holding the call, or null: no one holds it, or the holder's page is reconnecting. */
  holder(callId: string): string | null {
    return this.holds.get(callId)?.listenerId ?? null;
  }

  ownerAudio(listenerId: string, payload: string): void {
    if (!payload) return;
    const hold = [...this.holds.values()].find((item) => item.listenerId === listenerId);
    if (!hold) return;
    const control = this.controls.get(hold.callId);
    if (!control) return;
    try {
      control.injectOwnerMulaw(payload);
      this.hooks.onOwnerAudio(hold.callId, payload, listenerId);
    } catch {
      // A bad mic frame does not change the phone call.
    }
  }

  listenerGone(listenerId: string): void {
    const hold = [...this.holds.values()].find((item) => item.listenerId === listenerId);
    if (!hold || hold.timer) return;
    hold.listenerId = null;
    hold.timer = this.schedule(() => {
      if (!this.holds.has(hold.callId) || hold.listenerId) return;
      this.finish(hold, listenerId, "reconnect");
    }, this.graceMs);
  }

  private finish(hold: Hold, listenerId: string, reason: "owner" | "reconnect"): void {
    hold.timer?.cancel();
    this.holds.delete(hold.callId);
    const control = this.controls.get(hold.callId);
    try {
      control?.handBack();
    } catch {
      // The assistant hand-back must not throw out of the socket.
    }
    this.hooks.onHandback(hold.callId, listenerId, reason, hold.startedAt);
    this.hooks.notify(hold.callId, { type: "handback", ok: true, callId: hold.callId, reason });
  }
}
