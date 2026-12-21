export const CALL_STATUSES = [
  "refused",
  "queued",
  "dialing",
  "ringing",
  "in_progress",
  "completed",
  "busy",
  "no_answer",
  "voicemail",
  "screened",
  "canceled",
  "failed",
] as const;

export type CallStatus = (typeof CALL_STATUSES)[number];

export const CALL_OUTCOMES = [
  "interested",
  "callback_booked",
  "not_interested",
  "opted_out",
  "voicemail",
  "no_answer",
  "busy",
  "failed",
  "refused",
  "unknown",
  "achieved",
  "partially",
  "not_achieved",
  "screened_no_answer",
  "screened_then_answered",
  "screened_voicemail",
] as const;

export type CallOutcome = (typeof CALL_OUTCOMES)[number];

const NEXT: Record<CallStatus, readonly CallStatus[]> = {
  refused: [],
  queued: ["dialing", "failed", "canceled"],
  dialing: ["ringing", "in_progress", "voicemail", "no_answer", "busy", "failed", "canceled", "completed"],
  ringing: ["in_progress", "voicemail", "no_answer", "busy", "failed", "canceled", "completed"],
  in_progress: ["voicemail", "screened", "completed", "failed", "canceled", "no_answer", "busy"],
  voicemail: [],
  screened: [],
  no_answer: [],
  busy: [],
  failed: [],
  canceled: [],
  completed: [],
};

export const TERMINAL_STATUSES = new Set<CallStatus>([
  "refused",
  "voicemail",
  "screened",
  "no_answer",
  "busy",
  "failed",
  "canceled",
  "completed",
]);

export function canTransition(from: CallStatus, to: CallStatus): boolean {
  if (from === to) return true;
  return NEXT[from].includes(to);
}

export interface TransitionResult {
  status: CallStatus;
  changed: boolean;
  ignored: boolean;
}

export function transition(from: CallStatus, to: CallStatus): TransitionResult {
  if (from === to) return { status: from, changed: false, ignored: false };
  if (!NEXT[from].includes(to)) return { status: from, changed: false, ignored: true };
  return { status: to, changed: true, ignored: false };
}

export function mapTwilioCallStatus(twilioStatus: string): CallStatus | null {
  switch (twilioStatus) {
    case "queued":
    case "initiated":
      return "dialing";
    case "ringing":
      return "ringing";
    case "in-progress":
    case "answered":
      return "in_progress";
    case "completed":
      return "completed";
    case "busy":
      return "busy";
    case "no-answer":
      return "no_answer";
    case "canceled":
    case "cancelled":
      return "canceled";
    case "failed":
      return "failed";
    default:
      return null;
  }
}

export function outcomeForTerminalStatus(status: CallStatus): CallOutcome | null {
  switch (status) {
    case "voicemail":
      return "voicemail";
    case "no_answer":
      return "no_answer";
    case "busy":
      return "busy";
    case "failed":
      return "failed";
    case "refused":
      return "refused";
    case "canceled":
    case "completed":
      return "unknown";
    default:
      return null;
  }
}

export function isCallOutcome(value: string): value is CallOutcome {
  return (CALL_OUTCOMES as readonly string[]).includes(value);
}
