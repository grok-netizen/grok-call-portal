import { stripRecordingNotice } from "../calls/recording.js";

export const SCREENER_PHRASES = [
  "record your name",
  "reason for calling",
  "see if this person is available",
  "screening service",
  "call assist",
  "who is calling",
  "state your name",
  "please stay on the line",
  "google assistant",
  "bixby",
] as const;

export const SCREENER_UNAVAILABLE_PHRASES = [
  "not available",
  "isn't available",
  "is unavailable",
  "unavailable",
  "leave a message",
  "leave your message",
] as const;

/**
 * The carrier's or the callee's own voicemail greeting, which can follow a call screener. Unlike the
 * screener's "not available", it means the call reached the real voicemail. Any one phrase is enough.
 */
export const VOICEMAIL_GREETING_PHRASES = [
  "at the tone",
  "after the tone",
  "after the beep",
  "record your message",
  "please leave your message",
  "the person you are calling",
  "the person you're calling",
  "is not available to take your call",
  "you've reached",
  "you have reached",
  "voice messaging",
  "mailbox is full",
] as const;

/**
 * Words the screener can say too, as in "I can take a voicemail for him". Alone they are not the
 * greeting. With a greeting phrase in the same line, the phrase counts.
 */
export const VOICEMAIL_WORDS = ["voicemail", "voice mail", "voice message", "mailbox"] as const;

/**
 * How long to wait for a person after the screener identity line. Only a safety cap: screening normally
 * ends when a person picks up, the real voicemail greeting plays, or the far end hangs up.
 */
export const SCREENER_WAIT_MS = 180_000;
/** Reply within about a second of the screening prompt ending. */
export const SCREENER_REPLY_DELAY_MS = 1_000;
/** A partial transcript that holds still this long, on the call's audio clock, is checked for a greeting. */
export const SCREENER_PARTIAL_STILL_MS = 1_500;

export type ScreenerResult = "screened_no_answer" | "screened_then_answered" | "screened_voicemail";

export function matchListedPhrase(text: string, phrases: readonly string[]): string | null {
  const hay = text.toLowerCase();
  let found: { phrase: string; at: number } | null = null;
  for (const phrase of phrases) {
    const at = hay.indexOf(phrase.toLowerCase());
    if (at >= 0 && (found == null || at < found.at)) found = { phrase, at };
  }
  return found?.phrase ?? null;
}

export function matchScreenerPhrase(text: string): string | null {
  return matchListedPhrase(text, SCREENER_PHRASES);
}

export function matchScreenerUnavailable(text: string): string | null {
  return matchListedPhrase(text, SCREENER_UNAVAILABLE_PHRASES);
}

/**
 * A voicemail greeting phrase, or "not available" and "leave a message" in one line, as in "Asif is not
 * available, please leave a message." Either half alone may be the screener's own line, and so may a
 * voicemail word with no greeting phrase.
 */
export function matchVoicemailGreeting(text: string): string | null {
  const phrase = matchListedPhrase(text, VOICEMAIL_GREETING_PHRASES);
  if (phrase) return phrase;
  const away = matchListedPhrase(text, ["not available", "isn't available", "unavailable"]);
  const message = matchListedPhrase(text, ["leave a message", "leave your message"]);
  return away && message ? `${away}, ${message}` : null;
}

export function matchVoicemailWord(text: string): string | null {
  return matchListedPhrase(text, VOICEMAIL_WORDS);
}

function spokenWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/** The same words, ignoring case, punctuation, and spacing, as in xAI's transcript of a line it was told to say. */
export function sameSpokenLine(a: string, b: string): boolean {
  return spokenWords(a).join(" ") === spokenWords(b).join(" ");
}

/**
 * The heard line is the assistant's own screener reply coming back, or a long piece of it. Four words or
 * more, so "Hello?" and a short answer are not an echo.
 */
export function echoesSpokenLine(heard: string, spoken: string): boolean {
  const a = spokenWords(heard);
  const b = spokenWords(spoken);
  if (a.length < 4 || b.length < 4) return false;
  const heardLine = ` ${a.join(" ")} `;
  const spokenLine = ` ${b.join(" ")} `;
  return spokenLine.includes(heardLine) || heardLine.includes(spokenLine);
}

/**
 * A screener_message that already reads as the assistant's introduction: it starts with "Hi", "Hello", or
 * "This is", or it has the assistant's own name, "assistant", or "calling for". Caller Bot sent "Bob,
 * Alex's assistant, calling for Asif." on call 746087b2. Anything else is a short reason.
 */
export function screenerMessageIsIntroduction(message: string, name?: string | null): boolean {
  const text = message.trim().toLowerCase();
  if (/^(?:hi|hello|this is)\b/.test(text) || /\bassistant\b/.test(text) || /\bcalling for\b/.test(text)) return true;
  const own = name?.trim().toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return Boolean(own) && new RegExp(`(?<![\\p{L}\\p{N}])${own}(?![\\p{L}\\p{N}])`, "u").test(text);
}

/**
 * A screener hears a reason only from an explicit screener_message. The goal is never spoken to it. A
 * message that already reads as an introduction is spoken as-is, with one ending period. A short reason
 * follows "about", with no period of its own.
 */
export function screenerIdentityLine(input: {
  onBehalfOf: string;
  recipient: string;
  screenerMessage?: string | null;
  isOwnerClone?: boolean;
  neutralVoice?: boolean;
  clientService?: boolean;
  /** Personal calls: the assistant's name. The voice does not change the line. */
  persona?: string;
}): string {
  const recipient = input.recipient.trim() || "you";
  const explicit = stripRecordingNotice(input.screenerMessage?.replace(/\s+/g, " ").trim() ?? "");
  const name = input.persona ?? (input.isOwnerClone || input.neutralVoice ? null : "Alex");
  if (explicit && screenerMessageIsIntroduction(explicit, name)) {
    const sentence = explicit.replace(/[\s.,;:]+$/, "");
    return /[?!]$/.test(sentence) ? sentence : `${sentence}.`;
  }
  const reason = explicit.replace(/[\s.,;:!?]+$/, "");
  const about = reason ? ` about ${reason}` : "";
  const behalf = input.onBehalfOf.trim() || "The owner";
  if (input.persona) {
    return stripRecordingNotice(`Hi, this is ${input.persona}, ${behalf}'s assistant, calling for ${recipient}${about}.`);
  }
  const line = input.isOwnerClone
    ? `Hi, this is the owner's AI assistant, calling for ${recipient}${about}.`
    : input.neutralVoice
      ? `Hi, this is the owner's AI assistant, calling for ${recipient}${about}.`
      : `Hi, this is ${behalf}'s assistant, calling for ${recipient}${about}.`;
  return stripRecordingNotice(line);
}

/**
 * PERSONAL_CASUAL_ENABLED on a personal call: no wrapper. A screener_message is spoken as-is, with one ending
 * period, after the same identity checks as a voicemail message. Null without one: Bob says his own short line.
 */
export function casualScreenerLine(message: string | null | undefined): string | null {
  const sentence = stripRecordingNotice(message?.replace(/\s+/g, " ").trim() ?? "").replace(/[\s.,;:]+$/, "");
  if (!sentence) return null;
  return /[?!]$/.test(sentence) ? sentence : `${sentence}.`;
}

/** A casual personal call with no screener_message: Bob's own short line to the screener. Never the goal. */
export function casualScreenerTurn(input: { onBehalfOf: string; persona: string }): Record<string, unknown> {
  const name = input.onBehalfOf.normalize("NFC").trim() || "The owner";
  return {
    type: "response.create",
    response: {
      instructions: `A call screener picked up and asked who is calling. Answer it with one short, casual line in the language of the call, such as "Hey, it's ${input.persona} for ${name}." Say only what gets you through: your name and who you are calling for. Never say you are ${name}. Never give the goal or any details of the call. Do not ask anything. Then stop and wait quietly. Do not call any tools.`,
    },
  };
}
