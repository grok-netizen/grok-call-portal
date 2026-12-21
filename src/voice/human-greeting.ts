import type { FrameKind } from "./beep.js";

export const LIVE_HELLO_MIN_MS = 200;
export const LIVE_HELLO_MAX_MS = 1500;
export const LIVE_HELLO_QUIET_MS = 1500;
/** Quiet this long between two parts of a burst lets the last part be judged as a hello of its own. */
export const LIVE_HELLO_PAUSE_MS = 500;
const LONG_BURST_GAP_MS = 400;

/**
 * A short caller utterance followed by a pause is a person, not a mailbox.
 * Call-screening prompts and mailbox greetings run longer than 1.5s, so they
 * do not count, and a later short "hello" still can. A beep anywhere since
 * answer disables this path so the voicemail beep gate stays in charge.
 * Quiet of about 1.5s is under the 2s silence cap after the first hello.
 * "Hello? ... Hello?" runs past 1.5s as one burst, so when a burst runs long, a
 * short last part after a pause of 0.5s or more can be judged on its own, with
 * the same 1.5s of quiet after it (call 624af39a). The caller allows that per
 * frame, and it is read when the burst is judged.
 */
export class HumanGreetingGate {
  beepSeen = false;
  patternSeen = false;
  private fired = false;
  private burstStart: number | null = null;
  /** Where the burst's last part began, after a pause of LIVE_HELLO_PAUSE_MS or more. */
  private partStart: number | null = null;
  private lastActivityEnd: number | null = null;
  private quietSince: number | null = null;

  holdingForHello(): boolean {
    if (this.beepSeen || this.fired || this.burstStart == null || this.quietSince == null || this.lastActivityEnd == null) {
      return false;
    }
    const burst = this.lastActivityEnd - this.burstStart;
    return burst >= LIVE_HELLO_MIN_MS && burst <= LIVE_HELLO_MAX_MS;
  }

  /** lastHello lets a long burst's short last part be judged on its own, right now. Without it the whole burst is. */
  push(atMs: number, kind: FrameKind, beep: boolean, lastHello = false): "live_hello" | null {
    if (beep) this.beepSeen = true;
    const frameEnd = atMs + 20;
    if (kind !== "quiet") {
      if (this.burstStart == null) this.burstStart = this.partStart = atMs;
      else if (this.quietSince != null && atMs - this.quietSince >= LIVE_HELLO_PAUSE_MS) this.partStart = atMs;
      this.lastActivityEnd = frameEnd;
      this.quietSince = null;
      return null;
    }
    if (this.burstStart == null || this.lastActivityEnd == null) return null;
    if (this.quietSince == null) this.quietSince = atMs;
    const quietFor = frameEnd - this.quietSince;
    const burst = this.lastActivityEnd - (lastHello ? this.lastHelloStart(this.burstStart, this.lastActivityEnd) : this.burstStart);
    if (burst > LIVE_HELLO_MAX_MS && quietFor >= LONG_BURST_GAP_MS) {
      this.burstStart = null;
      this.partStart = null;
      this.lastActivityEnd = null;
      this.quietSince = null;
      return null;
    }
    if (quietFor < LIVE_HELLO_QUIET_MS) return null;
    const short = burst >= LIVE_HELLO_MIN_MS && burst <= LIVE_HELLO_MAX_MS;
    this.burstStart = null;
    this.partStart = null;
    this.lastActivityEnd = null;
    this.quietSince = null;
    if (!short || this.beepSeen) return null;
    this.patternSeen = true;
    if (this.fired) return null;
    this.fired = true;
    return "live_hello";
  }

  /** A burst that ran long, ending in a short part after a pause, is judged from where that part began. */
  private lastHelloStart(burstStart: number, end: number): number {
    const part = this.partStart;
    if (part == null || part === burstStart || end - burstStart <= LIVE_HELLO_MAX_MS) return burstStart;
    return end - part >= LIVE_HELLO_MIN_MS && end - part <= LIVE_HELLO_MAX_MS ? part : burstStart;
  }
}
