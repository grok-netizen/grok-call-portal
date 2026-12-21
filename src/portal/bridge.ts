export const MAX_LISTENERS_PER_CALL = 4;
const MAX_BUFFERED_BYTES = 256 * 1024;
const MAX_STAT = 1_000_000_000;

/**
 * 0 is the callee. 1 is the assistant, with a soundboard clip mixed in, and the owner's mic for the others
 * while the owner holds the call. 2 is the clip alone, for the owner's own tab while the owner holds the call.
 */
export type PortalChannel = 0 | 1 | 2;

/** Which of a call's listeners get something: all but one, or only one. Without one, all of them. */
export type ListenerTarget = { except: string } | { only: string };

function picks(target: ListenerTarget | undefined, listenerId: string): boolean {
  if (!target) return true;
  return "only" in target ? listenerId === target.only : listenerId !== target.except;
}

export interface PortalSender {
  sendJson(message: unknown): void;
  sendAudio(frame: Buffer): void;
  bufferedAmount?: number;
}

export interface PortalLine {
  itemId: string | null;
  speaker: string;
  text: string;
  createdAt: string;
}

/** What the page measured while it played a listen. */
export interface ListenStats {
  trimmedMs: number;
  clears: number;
}

export interface PortalHooks {
  onListen: (callId: string, listenerId: string) => void;
  onStop: (callId: string, listenerId: string) => void;
  /** A listen stopped after frames were skipped because the listener's socket was backed up. */
  onAudioDropped?: (callId: string, listenerId: string, frames: number) => void;
  /** A listen stopped after the page sent playback stats for it. */
  onListenStats?: (callId: string, listenerId: string, stats: ListenStats) => void;
}

interface Listener {
  id: string;
  callId: string | null;
  audio: boolean;
  sender: PortalSender;
  dropped: number;
  stats: ListenStats | null;
}

function wholeCount(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.min(MAX_STAT, Math.round(value));
}

/** Stats a page sent, as whole non-negative counts, or null when they are malformed. */
export function readListenStats(value: { trimmedMs?: unknown; clears?: unknown }): ListenStats | null {
  const trimmedMs = wholeCount(value.trimmedMs);
  const clears = wholeCount(value.clears);
  return trimmedMs === null || clears === null ? null : { trimmedMs, clears };
}

export class PortalHub {
  private readonly live = new Map<string, number>();
  private readonly listeners = new Map<string, Listener>();

  constructor(private readonly hooks: PortalHooks) {}

  attach(callId: string): void {
    this.live.set(callId, (this.live.get(callId) ?? 0) + 1);
  }

  detach(callId: string): void {
    const next = (this.live.get(callId) ?? 0) - 1;
    if (next > 0) {
      this.live.set(callId, next);
      return;
    }
    this.live.delete(callId);
    for (const listener of this.listeners.values()) {
      if (listener.callId !== callId || !listener.audio) continue;
      this.endListen(listener);
      this.safeJson(listener, { type: "ended", callId });
    }
  }

  liveIds(): string[] {
    return [...this.live.keys()];
  }

  addListener(id: string, sender: PortalSender): void {
    this.listeners.set(id, { id, callId: null, audio: false, sender, dropped: 0, stats: null });
  }

  removeListener(id: string): void {
    const listener = this.listeners.get(id);
    if (!listener) return;
    this.listeners.delete(id);
    this.endListen(listener);
  }

  listen(id: string, callId: string): { ok: true } | { ok: false; error: string } {
    const listener = this.listeners.get(id);
    if (!listener) return { ok: false, error: "This listen session is closed." };
    if (listener.audio && listener.callId === callId) return { ok: true };
    this.endListen(listener);
    let count = 0;
    for (const other of this.listeners.values()) {
      if (other.audio && other.callId === callId) count += 1;
    }
    if (count >= MAX_LISTENERS_PER_CALL) return { ok: false, error: "Too many listeners on this call." };
    listener.callId = callId;
    listener.audio = true;
    this.hooks.onListen(callId, listener.id);
    return { ok: true };
  }

  isListening(id: string, callId: string): boolean {
    const listener = this.listeners.get(id);
    return Boolean(listener?.audio && listener.callId === callId);
  }

  unlisten(id: string): void {
    const listener = this.listeners.get(id);
    if (listener) this.endListen(listener);
  }

  /** Adds the page's latest playback stats to the listen it reported them for. */
  noteListenStats(id: string, callId: string, stats: ListenStats): void {
    const listener = this.listeners.get(id);
    if (!listener?.audio || listener.callId !== callId) return;
    listener.stats = {
      trimmedMs: Math.min(MAX_STAT, (listener.stats?.trimmedMs ?? 0) + stats.trimmedMs),
      clears: Math.min(MAX_STAT, (listener.stats?.clears ?? 0) + stats.clears),
    };
  }

  pushAudio(callId: string, channel: PortalChannel, base64Payload: string, target?: ListenerTarget): void {
    let needed = false;
    for (const listener of this.listeners.values()) {
      if (listener.audio && listener.callId === callId && picks(target, listener.id)) {
        needed = true;
        break;
      }
    }
    if (!needed) return;
    const raw = Buffer.from(base64Payload, "base64");
    if (raw.length === 0) return;
    const frame = Buffer.allocUnsafe(1 + raw.length);
    frame[0] = channel;
    raw.copy(frame, 1);
    for (const listener of this.listeners.values()) {
      if (!listener.audio || listener.callId !== callId || !picks(target, listener.id)) continue;
      if ((listener.sender.bufferedAmount ?? 0) > MAX_BUFFERED_BYTES) {
        listener.dropped += 1;
        continue;
      }
      try {
        listener.sender.sendAudio(frame);
      } catch {
        // A slow browser does not affect the phone call.
      }
    }
  }

  pushJson(callId: string, message: unknown, target?: ListenerTarget): void {
    for (const listener of this.listeners.values()) {
      if (listener.callId !== callId || !picks(target, listener.id)) continue;
      this.safeJson(listener, message);
    }
  }

  pushLine(callId: string, line: PortalLine): void {
    for (const listener of this.listeners.values()) {
      if (listener.callId !== callId) continue;
      this.safeJson(listener, { type: "line", callId, ...line });
    }
  }

  private endListen(listener: Listener): void {
    const callId = listener.callId;
    if (!listener.audio || !callId) return;
    const { dropped, stats } = listener;
    listener.callId = null;
    listener.audio = false;
    listener.dropped = 0;
    listener.stats = null;
    if (dropped > 0) this.hooks.onAudioDropped?.(callId, listener.id, dropped);
    if (stats) this.hooks.onListenStats?.(callId, listener.id, stats);
    this.hooks.onStop(callId, listener.id);
  }

  private safeJson(listener: Listener, message: unknown): void {
    try {
      listener.sender.sendJson(message);
    } catch {
      // Ignore a listener that has already gone away.
    }
  }
}
