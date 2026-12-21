import { FRAME_MS, type FrameKind } from "./beep.js";
import { fastHelloLine } from "./hello-line.js";
import { LIVE_HELLO_MAX_MS, LIVE_HELLO_MIN_MS } from "./human-greeting.js";

/**
 * PERSONAL_FAST_OPEN_ENABLED (calls 2a87ad56 and c75d2a73): the far end's quiet after a short hello that takes a
 * listening personal call live before AMD. A mailbox greeting that pauses this long after its hello would be taken too;
 * a machine_end verdict before Bob says a word still sends it to voicemail.
 */
export const FAST_HELLO_QUIET_MS = 500;

/**
 * PERSONAL_FAST_OPEN_ENABLED: while Bob holds the mailbox, a short hello ("Hello?", "Hi", "This is Jordan": fastHelloLine)
 * in one short burst of voice, LIVE_HELLO_MIN_MS to LIVE_HELLO_MAX_MS as the hello gate's, and then FAST_HELLO_QUIET_MS
 * of quiet, with nothing said after it. The words are the latest transcript, partial or final, since xAI's turn
 * detection is off while Bob listens. Once at most: a beep, or the call going on, ends it.
 */
export class FastHelloGate {
  private burstStart: number | null = null;
  private burstEnd: number | null = null;
  private quietSince: number | null = null;
  private line: { text: string; atMs: number } | null = null;
  private done = false;

  constructor(private readonly names: readonly string[]) {}

  /** A 20 ms frame of the far end, on the mailbox's audio clock. A beep is a mailbox's. */
  noteFrame(frame: { atMs: number; kind: FrameKind }, beep: boolean): void {
    if (beep) this.done = true;
    if (frame.kind === "quiet") {
      this.quietSince ??= frame.atMs;
      return;
    }
    // A pause this long ends the burst: what comes after it is a line of its own.
    if (this.burstStart == null || (this.quietSince != null && frame.atMs - this.quietSince >= FAST_HELLO_QUIET_MS)) {
      this.burstStart = frame.atMs;
    }
    this.burstEnd = frame.atMs + FRAME_MS;
    this.quietSince = null;
  }

  /** The far end's latest words, partial or final, and when they came in on the mailbox's audio clock. */
  noteLine(text: string, atMs: number): void {
    this.line = { text, atMs };
  }

  /** The hello that takes the call live now, at `nowMs` on the mailbox's audio clock, or null. */
  take(nowMs: number): string | null {
    if (this.done || this.line == null || this.burstStart == null || this.burstEnd == null || this.quietSince == null) return null;
    const burst = this.burstEnd - this.burstStart;
    if (burst < LIVE_HELLO_MIN_MS || burst > LIVE_HELLO_MAX_MS) return null;
    if (nowMs - this.quietSince < FAST_HELLO_QUIET_MS) return null;
    // Words from before this burst are an earlier line's: this one's have not come in yet.
    if (this.line.atMs < this.burstStart) return null;
    if (!fastHelloLine(this.line.text, this.names)) return null;
    this.done = true;
    return this.line.text;
  }
}
