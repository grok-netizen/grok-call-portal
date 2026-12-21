/**
 * Whether a soundboard clip may play on this call right now. The server decides; the portal
 * only shows the answer. Pure, apart from remembering whether the opening was heard in full.
 */

export type SoundboardBlock =
  | "not_answered"
  | "amd_pending"
  | "machine"
  | "disclosure"
  | "disclosure_cut"
  | "phone_tree"
  | "screening"
  | "transfer"
  | "whisper"
  | "ending"
  | "disabled";

export type GateResult = { ok: true } | { ok: false; reason: SoundboardBlock };

/** A call this close to its time limit is ending. */
export const ENDING_REMAINING_MS = 10_000;

/** What the voice session knows. It fills these in one place: VoiceSession.soundboardBlock(). */
export interface GateFacts {
  /** The Twilio stream has started and the call is not over. */
  answered: boolean;
  mode: "live" | "transfer_fallback" | "voicemail" | "whisper" | "listen";
  /** The stream is held while AMD decides who answered. */
  amdPending: boolean;
  /** AMD said a machine answered and the session is waiting for the beep. */
  machinePending: boolean;
  screening: boolean;
  /** A phone-tree call still in a menu or on hold. */
  phoneTree: boolean;
  /** A transfer was accepted, is waiting for its announcement to play, or is dialing. */
  transfer: boolean;
  /** An opt-out, an end_call, a goodbye, or the time limit is near. */
  ending: boolean;
  /** The AI disclosure (with the recording notice, when there is one) was sent, or this call does not need one. */
  disclosureSent: boolean;
  /** The opening, or another line that must not be talked over, is queued, playing, or still on its way to the phone. */
  openingPlaying: boolean;
}

/** Every reason but the disclosure, in order. Null when none applies. A voicemail also hangs up after it plays, so machine comes before ending. */
function blockedBy(facts: GateFacts): SoundboardBlock | null {
  if (!facts.answered) return "not_answered";
  if (facts.mode === "whisper") return "whisper";
  if (facts.transfer) return "transfer";
  if (facts.mode === "voicemail" || facts.machinePending) return "machine";
  if (facts.screening) return "screening";
  if (facts.amdPending) return "amd_pending";
  if (facts.ending) return "ending";
  if (facts.phoneTree) return "phone_tree";
  return null;
}

export class SoundboardGate {
  private openingHeard = false;
  private openingCut = false;

  /** A new opening is on its way to the phone. It has to play in full before anything does. */
  opening(): void {
    this.openingHeard = false;
    this.openingCut = false;
  }

  /**
   * Twilio dropped the opening before all of it had played: a barge-in, Take over, a hold, or
   * key presses cleared it. The callee never heard the whole disclosure, so nothing plays until
   * a new opening plays in full.
   */
  cut(): void {
    if (!this.openingHeard) this.openingCut = true;
  }

  /**
   * Nothing plays until the disclosure has been sent and its audio has finished playing. That
   * is remembered once it happens, so a later correction does not lock the soundboard again,
   * and forgotten when the call needs a new opening. It is only learned while nothing else
   * blocks, so audio played to a voicemail or a phone menu never counts as the opening.
   */
  check(facts: GateFacts): GateResult {
    if (!facts.disclosureSent) this.opening();
    const reason = blockedBy(facts);
    if (reason) return { ok: false, reason };
    if (this.openingCut) return { ok: false, reason: "disclosure_cut" };
    if (!this.openingHeard && facts.disclosureSent && !facts.openingPlaying) this.openingHeard = true;
    return this.openingHeard ? { ok: true } : { ok: false, reason: "disclosure" };
  }
}
