// LATENCY_TRACE_ENABLED: timing events that say where a call's dead air comes from. They only report on the call.

/**
 * Why a reply to a caller turn went out when it did: xAI started it on its own (auto), the server asked for it
 * (forced), the server asked for it after a handback because xAI had not answered (forced_handback), it waited
 * out a turn that sounded unfinished (unfinished_hold), it waited while speech over the assistant was
 * judged (held_by_barge), or it played from audio rendered while the phone rang (prerendered, FAST_OPENER_ENABLED).
 */
export type ReplyReason = "auto" | "forced" | "forced_handback" | "unfinished_hold" | "held_by_barge" | "prerendered";

export interface TurnTiming {
  /** The session's start, when Twilio's stream began. */
  startedAt: number;
  /** The caller's speech_stopped. */
  stoppedAt: number;
  /** response.created for the reply. Missing when the reply was created before the turn ended. */
  createdAt?: number;
  /** The reply's first audio from xAI. */
  audioAt: number;
  /** The reply's first audio sent to Twilio. */
  wireAt: number;
  heldMs?: number;
  reason?: ReplyReason;
  /** silence_duration_ms as sent to xAI, "server" when natural turns leave it to xAI, "off" without natural turns. */
  silence: number | "server" | "off";
}

/**
 * The turn_trace event detail. stoppedAt is the clock time of speech_stopped and atMs is how far into the stream it
 * came, to line a turn up with the recording. Every other time is ms after speech_stopped. The VAD silence before
 * speech_stopped is not in them, so the dead air the caller heard is wireMs plus silenceMs.
 */
export function turnTraceDetail(timing: TurnTiming): string {
  const after = (at: number) => Math.max(0, Math.round(at - timing.stoppedAt));
  return [
    `stoppedAt=${new Date(timing.stoppedAt).toISOString()}`,
    `atMs=${Math.max(0, Math.round(timing.stoppedAt - timing.startedAt))}`,
    `createdMs=${timing.createdAt == null ? "none" : after(timing.createdAt)}`,
    `audioMs=${after(timing.audioAt)}`,
    `wireMs=${after(timing.wireAt)}`,
    `heldMs=${Math.max(0, Math.round(timing.heldMs ?? 0))}`,
    `reason=${timing.reason ?? "unknown"}`,
    `silenceMs=${timing.silence}`,
  ].join(" ");
}

/**
 * Where the call's first assistant audio came from: audio rendered while the phone rang (FAST_OPENER_ENABLED), the
 * scripted opening or another forced line, or the model's own words. OWNER_VOICE_OPENER_ENABLED: "template" is the owner's
 * scripted line in his own voice, rendered, forced, or said word for word by the model.
 */
export type OpenerSource = "prerendered" | "scripted" | "model" | "template";

/** The opener_trace event detail: the stream's start to the first assistant audio sent to Twilio. */
export function openerTraceDetail(startedAt: number, wireAt: number, source: OpenerSource): string {
  return `openerMs=${Math.max(0, Math.round(wireAt - startedAt))} source=${source}`;
}
