/**
 * What has gone out on the Twilio leg and has probably not played yet. Twilio plays in real
 * time, so the send clock gives an estimate; a mark Twilio echoes back pins it, because the
 * audio before a mark has played when its echo comes. Bookkeeping only: it never sends.
 *
 * The soundboard reads it for three things: how far ahead Twilio is (to pace a clip), whether
 * the opening (the disclosure and recording notice) has finished playing, and, when a clip
 * starts while Twilio still holds the assistant's reply, which of that reply to take back and
 * replay under the clip.
 */

/** "bed" is BOB_AMBIENCE_ENABLED's room tone: it counts for when Twilio runs dry, never as audio to wait on or re-time. */
export type WireKind = "assistant" | "owner" | "mixed" | "dtmf" | "bed";

/** What a stretch of sent audio holds that must not be cut short, covered, or moved. */
export interface WireFlags {
  /** A line that must play in full: the opening, a correction, a goodbye. */
  protected?: boolean;
  /** The opening itself: the disclosure, with the recording notice when there is one. */
  opening?: boolean;
}

/** With no later mark out, protected audio counts as played this long after the send clock says it ended. */
export const PROTECTED_PAD_MS = 400;
/** With a later mark out, its echo is waited for, but no longer than this past the send clock. */
export const PROTECTED_MARK_WAIT_MS = 2_000;
/**
 * A clear this soon after the opening's last byte, by the send clock, may have cut its very end,
 * since Twilio plays a little behind: that counts as cut. A later clear does not. The end of a
 * reply is mostly trailing silence, and a cut locks the soundboard for the rest of the call.
 */
export const OPENING_CUT_MARGIN_MS = 100;
/** Played audio is kept this long, in case a late echo needs it. */
const KEEP_PLAYED_MS = 2_000;
/** A mark Twilio never echoes is forgotten after this long. */
const KEEP_MARK_MS = 60_000;
const BYTES_PER_MS = 8;

interface AudioEntry {
  seq: number;
  kind: WireKind;
  /** Kept only for assistant audio, which a re-time may send again. */
  bytes: Uint8Array | null;
  startAt: number;
  endAt: number;
  protected: boolean;
}

interface MarkEntry {
  seq: number;
  name: string;
  /** When the send clock says the audio before it has played. */
  at: number;
  sentAt: number;
}

export interface WireTail {
  /** The unplayed assistant audio, oldest first. */
  bytes: Uint8Array;
  /** Marks still out after the cut, with how many of those bytes come before each. */
  marks: { name: string; after: number }[];
}

export class WireLedger {
  private audio: AudioEntry[] = [];
  private marks: MarkEntry[] = [];
  private seq = 0;
  private end = 0;
  /** Where the last audio that is not the room tone ends. With no room tone it is `end`. */
  private contentEnd = 0;
  private lastProtected: { seq: number; endAt: number } | null = null;
  private lastOpening: { seq: number; endAt: number } | null = null;
  /** Everything up to this sequence number has played: a mark after it came back. */
  private confirmedSeq = 0;

  constructor(private readonly now: () => number) {}

  /** Audio sent to Twilio. Only assistant audio needs its bytes; for the rest the length will do. */
  sentAudio(kind: WireKind, audio: Uint8Array | number, flags: WireFlags = {}): void {
    const now = this.now();
    const length = typeof audio === "number" ? audio : audio.length;
    const startAt = Math.max(now, this.end);
    const endAt = startAt + length / BYTES_PER_MS;
    this.end = endAt;
    if (kind !== "bed") this.contentEnd = endAt;
    this.seq += 1;
    const bytes = kind === "assistant" && typeof audio !== "number" ? audio : null;
    const isProtected = Boolean(flags.protected || flags.opening);
    this.audio.push({ seq: this.seq, kind, bytes, startAt, endAt, protected: isProtected });
    if (isProtected) this.lastProtected = { seq: this.seq, endAt };
    if (flags.opening) this.lastOpening = { seq: this.seq, endAt };
    this.prune(now);
  }

  sentMark(name: string): void {
    const now = this.now();
    this.seq += 1;
    this.marks.push({ seq: this.seq, name, at: Math.max(now, this.end), sentAt: now });
  }

  /** Twilio echoed a mark: everything sent before it has played. */
  echoed(name: string): void {
    const index = this.marks.findIndex((mark) => mark.name === name);
    if (index < 0) return;
    const [mark] = this.marks.splice(index, 1);
    this.confirmedSeq = Math.max(this.confirmedSeq, mark.seq);
    this.audio = this.audio.filter((entry) => entry.seq > mark.seq);
  }

  /** Twilio was told to drop what it had not played. The marks still out come back on their own. */
  cleared(): void {
    this.end = this.now();
    this.contentEnd = this.end;
    this.audio = [];
    this.lastProtected = null;
    this.lastOpening = null;
  }

  /** When Twilio runs out of what was sent, by the send clock. */
  endsAt(): number {
    return Math.max(this.now(), this.end);
  }

  /** How far ahead of the clock the audio sent runs, the room tone left out: queued tone is no one talking. */
  aheadMs(): number {
    return Math.max(0, this.contentEnd - this.now());
  }

  /**
   * Protected audio (the opening, a correction, a goodbye) may still be playing. A mark sent
   * after it settles that when Twilio echoes it. Without one, the send clock plus a pad does.
   */
  protectedPlaying(): boolean {
    const last = this.lastProtected;
    if (!last || last.seq <= this.confirmedSeq) return false;
    const later = this.marks.some((mark) => mark.seq > last.seq);
    return this.now() < last.endAt + (later ? PROTECTED_MARK_WAIT_MS : PROTECTED_PAD_MS);
  }

  /** A clear now would cut the opening short: part of it has not played by the send clock, and no mark after it came back. */
  wouldCutOpening(): boolean {
    const last = this.lastOpening;
    if (!last || last.seq <= this.confirmedSeq) return false;
    return this.now() < last.endAt + OPENING_CUT_MARGIN_MS;
  }

  /**
   * The assistant audio the send clock says plays after `cut`, and the marks among it, so it
   * can be cleared from Twilio and sent again under a clip. Null when that tail holds anything
   * that must not be replayed or moved: protected audio, the owner's mic, an earlier mix, key presses,
   * or the drain or transfer mark.
   */
  tail(cut: number): WireTail | null {
    // Room tone is dropped with the clear and not sent again: the clip brings its own.
    const audio = this.audio.filter((entry) => entry.endAt > cut && entry.kind !== "bed");
    const marks = this.marks.filter((mark) => mark.at > cut);
    if (audio.some((entry) => entry.kind !== "assistant" || entry.protected || !entry.bytes)) return null;
    if (marks.some((mark) => mark.name === "drain" || mark.name === "transfer")) return null;
    const parts: Uint8Array[] = [];
    const out: WireTail["marks"] = [];
    let total = 0;
    const items = [...audio.map((entry) => ({ seq: entry.seq, entry })), ...marks.map((mark) => ({ seq: mark.seq, mark }))].sort(
      (a, b) => a.seq - b.seq,
    );
    for (const item of items) {
      if ("mark" in item) {
        out.push({ name: item.mark.name, after: total });
        continue;
      }
      const { entry } = item;
      const skip = Math.max(0, Math.floor((cut - entry.startAt) * BYTES_PER_MS));
      const part = entry.bytes!.subarray(Math.min(skip, entry.bytes!.length));
      parts.push(part);
      total += part.length;
    }
    if (total === 0) return null;
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.length;
    }
    return { bytes, marks: out };
  }

  /** Forgets marks the tail took, so their early echoes after the clear change nothing here. */
  forget(names: string[]): void {
    this.marks = this.marks.filter((mark) => !names.includes(mark.name));
  }

  private prune(now: number): void {
    if (this.audio.length > 0 && this.audio[0].endAt < now - KEEP_PLAYED_MS) {
      this.audio = this.audio.filter((entry) => entry.endAt >= now - KEEP_PLAYED_MS);
    }
    if (this.marks.length > 0 && this.marks[0].sentAt < now - KEEP_MARK_MS) {
      this.marks = this.marks.filter((mark) => mark.sentAt >= now - KEEP_MARK_MS);
    }
  }
}
