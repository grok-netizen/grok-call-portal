export interface PlayedItem {
  itemId: string;
  contentIndex: number;
  /** How much of this item the callee has heard. */
  playedMs: number;
  sentMs: number;
}

interface TrackedItem {
  itemId: string;
  contentIndex: number;
  startAt: number;
  sentMs: number;
  ackedMs: number;
  ackedAt: number;
}

const KEEP_ITEMS = 8;

/**
 * Assistant audio sent to Twilio and how much of it has played. Twilio plays in real
 * time, so the send clock gives an estimate. A progress mark Twilio echoes back pins it.
 */
export class PlaybackTracker {
  private endsAt = 0;
  private items: TrackedItem[] = [];
  private marks = new Map<string, { itemId: string; contentIndex: number; ms: number }>();
  private unmarkedMs = 0;
  private seq = 0;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly markEveryMs = 200,
  ) {}

  /** Records a chunk sent to Twilio. Returns a mark name to send after it, or null. */
  noteSent(itemId: string | null, contentIndex: number, ms: number): string | null {
    const startAt = Math.max(this.now(), this.endsAt);
    this.endsAt = startAt + ms;
    if (!itemId) return null;
    let item = this.items.at(-1);
    if (!item || item.itemId !== itemId || item.contentIndex !== contentIndex) {
      item = { itemId, contentIndex, startAt, sentMs: 0, ackedMs: -1, ackedAt: 0 };
      this.items.push(item);
      if (this.items.length > KEEP_ITEMS) this.items.shift();
      this.unmarkedMs = 0;
    }
    item.sentMs += ms;
    this.unmarkedMs += ms;
    if (this.unmarkedMs < this.markEveryMs) return null;
    this.unmarkedMs = 0;
    this.seq += 1;
    const name = `pb-${this.seq}`;
    this.marks.set(name, { itemId, contentIndex, ms: item.sentMs });
    return name;
  }

  /**
   * FAST_BARGE_ENABLED: an item a pause cleared is sent again from offsetMs. Its sent and played time, its
   * progress marks, and a later truncate count from the item's start, not from the resend.
   */
  resumeItem(itemId: string, contentIndex: number, offsetMs: number): void {
    const startAt = Math.max(this.now(), this.endsAt);
    this.items.push({ itemId, contentIndex, startAt, sentMs: offsetMs, ackedMs: offsetMs, ackedAt: startAt });
    if (this.items.length > KEEP_ITEMS) this.items.shift();
    this.unmarkedMs = 0;
  }

  /** A progress mark Twilio echoed back. False when it is not one of ours. */
  noteMark(name: string): boolean {
    const mark = this.marks.get(name);
    if (!mark) return false;
    this.marks.delete(name);
    const item = this.items.find((entry) => entry.itemId === mark.itemId && entry.contentIndex === mark.contentIndex);
    if (item && mark.ms > item.ackedMs) {
      item.ackedMs = mark.ms;
      item.ackedAt = this.now();
    }
    return true;
  }

  /** Audio queued at Twilio that has not played yet. */
  aheadMs(): number {
    return Math.max(0, this.endsAt - this.now());
  }

  /** Items the callee has not fully heard, in play order. */
  unheard(): PlayedItem[] {
    const now = this.now();
    const out: PlayedItem[] = [];
    for (const item of this.items) {
      const estimate = item.ackedMs >= 0 ? item.ackedMs + (now - item.ackedAt) : now - item.startAt;
      const playedMs = Math.max(0, Math.min(item.sentMs, Math.round(estimate)));
      if (playedMs < item.sentMs) {
        out.push({ itemId: item.itemId, contentIndex: item.contentIndex, playedMs, sentMs: item.sentMs });
      }
    }
    return out;
  }

  /** After a Twilio clear nothing is queued. */
  clear(): void {
    this.endsAt = Math.min(this.endsAt, this.now());
    this.items = [];
    this.marks.clear();
    this.unmarkedMs = 0;
  }
}
