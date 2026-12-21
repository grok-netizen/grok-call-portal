/** One play every 3 s per portal session, as the Desk soundboard allows a staff member (SOUND_STAFF_COOLDOWN_MS). */
export const SOUND_OWNER_COOLDOWN_MS = 3_000;
/** At most this many plays on one call. */
export const SOUND_CALL_CAP = 20;
/** A call's count is forgotten this long after its last play. */
const CALL_KEEP_MS = 12 * 60 * 60 * 1000;

export type SoundClaim = { ok: true } | { ok: false; reason: "cooldown"; retryAfterMs: number } | { ok: false; reason: "cap" };

/**
 * The cooldown and the per-call cap, checked and claimed together in one synchronous step (no
 * await between the look and the claim), so two plays at once cannot both get in: the second
 * sees the first one's claim.
 */
export class SoundLimits {
  private byOwner = new Map<string, number>();
  private byCall = new Map<string, { plays: number; at: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  claim(owner: string, callId: string): SoundClaim {
    const t = this.now();
    const call = this.byCall.get(callId);
    if ((call?.plays ?? 0) >= SOUND_CALL_CAP) return { ok: false, reason: "cap" };
    const wait = (this.byOwner.get(owner) ?? Number.NEGATIVE_INFINITY) + SOUND_OWNER_COOLDOWN_MS - t;
    if (wait > 0) return { ok: false, reason: "cooldown", retryAfterMs: Math.ceil(wait) };
    this.byOwner.set(owner, t);
    this.byCall.set(callId, { plays: (call?.plays ?? 0) + 1, at: t });
    if (this.byOwner.size + this.byCall.size > 1_000) this.sweep(t);
    return { ok: true };
  }

  capped(callId: string): boolean {
    return (this.byCall.get(callId)?.plays ?? 0) >= SOUND_CALL_CAP;
  }

  plays(callId: string): number {
    return this.byCall.get(callId)?.plays ?? 0;
  }

  private sweep(t: number): void {
    for (const [owner, at] of this.byOwner) if (t - at > SOUND_OWNER_COOLDOWN_MS) this.byOwner.delete(owner);
    for (const [callId, call] of this.byCall) if (t - call.at > CALL_KEEP_MS) this.byCall.delete(callId);
  }
}
