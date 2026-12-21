export interface AmdPolicy {
  leaveVoicemail: boolean;
  unknownPolicy: "hangup" | "connect";
  /**
   * AMD_PERSONAL_FIX_ENABLED on a personal person call (personalAmdFix): only a real end signal, machine_end_beep,
   * machine_end_silence, or machine_end_other, goes to the voicemail behavior, and a fax hangs up. Everything else,
   * machine_start and unknown included, connects. Missing keeps today's decisions.
   */
  personalFix?: boolean;
}

export type AmdAction = "connect" | "hangup" | "voicemail_message";

export type MachineDetectionMode = "Enable" | "DetectMessageEnd";

const MACHINE_END = new Set(["machine_end_beep", "machine_end_silence", "machine_end_other"]);

export function machineDetectionMode(leaveVoicemail: boolean): MachineDetectionMode {
  return leaveVoicemail ? "DetectMessageEnd" : "Enable";
}

export const AMD_DETECTION_TIMEOUT_SECONDS = 8;
export const AMD_SPEECH_THRESHOLD_MS = 2400;
export const AMD_SPEECH_END_THRESHOLD_MS = 1200;
export const AMD_SILENCE_TIMEOUT_MS = 5000;

export function decideAmd(answeredBy: string | undefined, policy: AmdPolicy): AmdAction {
  const value = (answeredBy ?? "").trim().toLowerCase();
  if (policy.personalFix) return decidePersonalFix(value, policy);
  if (value === "human") return "connect";
  if (value.startsWith("machine")) {
    if (!policy.leaveVoicemail) return "hangup";
    return MACHINE_END.has(value) ? "voicemail_message" : "hangup";
  }
  if (value === "fax") return "hangup";
  if (value === "unknown" || value === "") {
    return policy.unknownPolicy === "connect" ? "connect" : "hangup";
  }
  return "hangup";
}

/**
 * Async AMD runs after the media stream is already up. A live person must not
 * be hung up because Twilio returned unknown, a merge, or any other non-machine
 * result. Fax still hangs up. Machine results keep the synchronous decision.
 */
export function decideAsyncAmd(answeredBy: string | undefined, policy: AmdPolicy): AmdAction {
  const value = (answeredBy ?? "").trim().toLowerCase();
  if (policy.personalFix) return decidePersonalFix(value, policy);
  if (value === "fax") return "hangup";
  if (value.startsWith("machine")) return decideAmd(value, policy);
  return "connect";
}

/**
 * AMD_PERSONAL_FIX_ENABLED (call 851c67b2): Twilio answered machine_start on the owner's live "hello", and the call hung up
 * before Bob spoke. machine_start only says a greeting may be a machine's; a person's hello can sound like one. On a
 * personal person call, synchronous or asynchronous, only the end of a machine's greeting is a voicemail.
 */
function decidePersonalFix(value: string, policy: AmdPolicy): AmdAction {
  if (value === "fax") return "hangup";
  if (MACHINE_END.has(value)) return policy.leaveVoicemail ? "voicemail_message" : "hangup";
  return "connect";
}

/**
 * AMD_PERSONAL_FIX_ENABLED: a personal call in person mode to the person it names. Lead, client-service, and
 * phone-tree calls never get the fix.
 */
export function personalAmdFix(
  call: { callType: string; callMode: string | null; recipient?: string | null },
  env: { AMD_PERSONAL_FIX_ENABLED: boolean },
): boolean {
  return env.AMD_PERSONAL_FIX_ENABLED && call.callType === "personal" && call.callMode !== "phone_tree" && Boolean(call.recipient?.trim());
}

/** AMD_PERSONAL_FIX_ENABLED: why the fix's decision is what it is, for the call's amd event. */
export function personalAmdFixReason(answeredBy: string | undefined): string {
  const value = (answeredBy ?? "").trim().toLowerCase();
  const why =
    value === "human"
      ? "a person answered"
      : value === "fax"
        ? "a fax tone"
        : MACHINE_END.has(value)
          ? `${value} is a real end signal, so the call's voicemail behavior applies`
          : value === "machine_start"
            ? "machine_start is not a voicemail on a personal call, so Bob listens; only machine_end_* is"
            : "AMD could not tell, so the call stays live";
  return `AMD_PERSONAL_FIX: ${why}`;
}

/** AMD_PERSONAL_FIX_ENABLED: the amd_listen event when a personal person call's stream starts at answer. */
export const PERSONAL_AMD_FIX_LISTEN =
  "Media stream started at answer, before AMD. (AMD_PERSONAL_FIX: Bob listens; only machine_end_* is a voicemail.)";

export function amdTerminal(answeredBy: string | undefined, action: AmdAction): {
  status: "voicemail" | "failed" | "canceled" | null;
  outcome: "voicemail" | "failed" | "unknown" | null;
  error: string | null;
} {
  if (action === "connect") return { status: null, outcome: null, error: null };
  const value = (answeredBy ?? "").trim().toLowerCase();
  if (value.startsWith("machine")) {
    return { status: "voicemail", outcome: "voicemail", error: null };
  }
  if (value === "fax") {
    return { status: "failed", outcome: "failed", error: "Fax tone detected. Hung up." };
  }
  return {
    status: "canceled",
    outcome: "unknown",
    error: value
      ? `AMD result "${value}" did not connect the assistant.`
      : "AMD did not return a result. Hung up.",
  };
}
