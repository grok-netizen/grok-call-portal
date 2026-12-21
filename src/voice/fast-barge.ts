import type { PlayedItem } from "./playback.js";

// FAST_BARGE_ENABLED, with natural turns: the assistant pauses as soon as the caller's voice is confirmed over it.
// A Twilio clear cannot be undone, so the session keeps what it sent: when the speech turns out to be a
// backchannel, the unplayed part goes out again and the assistant picks up where it paused, as the soundboard
// already does when it re-times a reply under a clip.

/** Continuous caller voice, confirmed by the echo guard, that pauses the assistant. */
export const FAST_BARGE_VOICE_MS = 160;
/** A pause that turns out to be a backchannel resumes this far before where it stopped, so nothing is skipped. */
export const FAST_BARGE_REWIND_MS = 40;

const BYTES_PER_MS = 8;
/** Audio goes out again in 100 ms chunks, as xAI sends it, so progress marks keep their spacing. */
const RESEND_CHUNK_BYTES = 800;
const KEEP_ITEMS = 8;

/** The unplayed part of one item, from offsetMs into it, ready to send again. */
export interface ResumeItem {
  itemId: string;
  contentIndex: number;
  responseId: string | null;
  offsetMs: number;
  /** base64 μ-law, in order. */
  chunks: string[];
}

interface SentItem {
  itemId: string;
  contentIndex: number;
  responseId: string | null;
  /** Where in the item the first kept byte is, as the playback tracker counts it. */
  startMs: number;
  parts: Buffer[];
}

/**
 * The assistant audio sent to Twilio for each item since the last clear. Its items start and restart as the
 * playback tracker's do, so the tracker's played time finds the same byte. Bookkeeping only: it never sends.
 */
export class OutboundLedger {
  private items: SentItem[] = [];
  private seeded: { itemId: string; contentIndex: number; offsetMs: number } | null = null;

  sent(responseId: string | null, itemId: string, contentIndex: number, payload: string): void {
    let item = this.items.at(-1);
    if (!item || item.itemId !== itemId || item.contentIndex !== contentIndex) {
      const seed = this.seeded;
      const startMs = seed && seed.itemId === itemId && seed.contentIndex === contentIndex ? seed.offsetMs : 0;
      item = { itemId, contentIndex, responseId, startMs, parts: [] };
      this.items.push(item);
      if (this.items.length > KEEP_ITEMS) this.items.shift();
    }
    this.seeded = null;
    item.parts.push(Buffer.from(payload, "base64"));
  }

  /** The next audio for this item is sent again from offsetMs, as PlaybackTracker.resumeItem counts it. */
  seed(itemId: string, contentIndex: number, offsetMs: number): void {
    this.seeded = { itemId, contentIndex, offsetMs };
  }

  /** What the callee has not heard of each item, from `rewindMs` before where they stopped hearing it. */
  tail(unheard: PlayedItem[], rewindMs: number): ResumeItem[] {
    const out: ResumeItem[] = [];
    for (const played of unheard) {
      const item = this.latest(played.itemId, played.contentIndex);
      if (!item) continue;
      const offsetMs = Math.max(item.startMs, played.playedMs - rewindMs);
      const bytes = Buffer.concat(item.parts).subarray(Math.floor((offsetMs - item.startMs) * BYTES_PER_MS));
      if (bytes.length === 0) continue;
      const chunks: string[] = [];
      for (let at = 0; at < bytes.length; at += RESEND_CHUNK_BYTES) {
        chunks.push(bytes.subarray(at, at + RESEND_CHUNK_BYTES).toString("base64"));
      }
      out.push({ itemId: item.itemId, contentIndex: item.contentIndex, responseId: item.responseId, offsetMs, chunks });
    }
    return out;
  }

  /** Twilio dropped everything it had not played. */
  clear(): void {
    this.items = [];
    this.seeded = null;
  }

  private latest(itemId: string, contentIndex: number): SentItem | null {
    for (let i = this.items.length - 1; i >= 0; i -= 1) {
      if (this.items[i].itemId === itemId && this.items[i].contentIndex === contentIndex) return this.items[i];
    }
    return null;
  }
}
