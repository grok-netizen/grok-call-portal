import type { BeepHit, FrameKind } from "./beep.js";

export const MAILBOX_BEEP_QUIET_MS = 600;
export const MAILBOX_NO_BEEP_QUIET_MS = 2_800;
export const BARGE_IN_SPEECH_MS = 300;
export const MAILBOX_MAX_WAIT_MS = 12_000;

export type VmStartReason = "after_beep_silence" | "silence_no_beep" | "max_wait";

export class VoicemailStartGate {
  private amdAtMs: number | null = null;
  private beepCount = 0;
  private quietSinceMs: number | null = null;
  private started = false;

  noteAmd(atMs: number): VmStartReason | null {
    if (this.started) return null;
    if (this.amdAtMs == null) this.amdAtMs = atMs;
    this.quietSinceMs = this.quietSinceMs == null ? null : Math.max(this.quietSinceMs, atMs);
    return this.maybeStart(atMs, false);
  }

  push(atMs: number, kind: FrameKind, beep: BeepHit | null, holdSilence = false): VmStartReason | null {
    if (beep) this.beepCount += 1;
    if (kind === "quiet") {
      if (this.quietSinceMs == null) this.quietSinceMs = atMs;
    } else {
      this.quietSinceMs = null;
    }
    return this.maybeStart(atMs + (kind === "quiet" ? 20 : 0), holdSilence);
  }

  private maybeStart(nowMs: number, holdSilence: boolean): VmStartReason | null {
    if (this.started || this.amdAtMs == null) return null;
    if (nowMs - this.amdAtMs >= MAILBOX_MAX_WAIT_MS) {
      this.started = true;
      return "max_wait";
    }
    const quietFor = this.quietSinceMs == null ? 0 : nowMs - this.quietSinceMs;
    const need = this.beepCount > 0 ? MAILBOX_BEEP_QUIET_MS : MAILBOX_NO_BEEP_QUIET_MS;
    if (quietFor < need) return null;
    if (this.beepCount === 0 && holdSilence) return null;
    this.started = true;
    return this.beepCount > 0 ? "after_beep_silence" : "silence_no_beep";
  }
}
