import { stripRecordingNotice } from "../calls/recording.js";
import { foldVi, stripRecordingNoticeVi } from "../compliance/phrases-vi.js";
import {
  casualScreenerLine,
  echoesSpokenLine,
  matchScreenerPhrase,
  matchScreenerUnavailable,
  matchVoicemailGreeting,
  matchVoicemailWord,
  sameSpokenLine,
  screenerIdentityLine,
  screenerMessageIsIntroduction,
} from "./screener.js";

// Vietnamese mode only (VIETNAMESE_MODE_ENABLED and a Vietnamese call). Bob's line to a call screener
// is Vietnamese, and a screener or a voicemail greeting that speaks Vietnamese is read the way
// screener.ts reads an English one: Bob never leaves a voicemail for the screener itself, and a real
// voicemail greeting gets the call's normal voicemail. Text is folded first, so accents do not matter.

/** As SCREENER_PHRASES: "Xin cho biết tên và lý do cuộc gọi" is a screening prompt. */
const SCREENER_PHRASES = ["cho biet ten", "ghi am ten", "ly do cuoc goi", "ly do goi", "ai dang goi", "sang loc cuoc goi", "tro ly google"];

/** As VOICEMAIL_GREETING_PHRASES: any one means the call reached the real voicemail. */
const GREETING_PHRASES = [
  "sau tieng bip",
  "sau tieng beep",
  "khi nghe tieng bip",
  "sau tin hieu",
  "day la hop thu thoai",
  "hop thu da day",
  "hop thu thoai da day",
  "thue bao quy khach vua goi",
];

/** As "not available" and "leave a message": either alone may be the screener's own line. Both in one line are a greeting. */
const AWAY = ["khong the nghe may", "khong nghe may duoc", "khong co mat", "vang mat", "khong lien lac duoc"];
const LEAVE_MESSAGE = ["de lai loi nhan", "de lai tin nhan"];

/** As VOICEMAIL_WORDS: the screener can say these too, as in "em có thể nhận tin nhắn thoại cho anh ấy". */
const VOICEMAIL_WORDS = ["hop thu thoai", "tin nhan thoai", "thu thoai", "hop thu"];

/** Folded words, space-separated and padded, so a phrase matches only whole words. */
function words(text: string): string {
  return ` ${foldVi(text).replace(/[^a-z0-9]+/g, " ").trim()} `;
}

/** The listed phrase that comes first in the text, as matchListedPhrase does. */
function firstPhrase(text: string, phrases: readonly string[]): string | null {
  const hay = words(text);
  let found: { phrase: string; at: number } | null = null;
  for (const phrase of phrases) {
    const at = hay.indexOf(` ${phrase} `);
    if (at >= 0 && (found == null || at < found.at)) found = { phrase, at };
  }
  return found?.phrase ?? null;
}

function vietnameseGreeting(text: string): string | null {
  const phrase = firstPhrase(text, GREETING_PHRASES);
  if (phrase) return phrase;
  const away = firstPhrase(text, AWAY);
  const message = firstPhrase(text, LEAVE_MESSAGE);
  return away && message ? `${away}, ${message}` : null;
}

export interface ScreenerReading {
  phrase(text: string): string | null;
  greeting(text: string): string | null;
  unavailable(text: string): string | null;
  word(text: string): string | null;
  /** The heard line is Bob's own screener line coming back. */
  echoes(heard: string, spoken: string): boolean;
  /** The same words, as in xAI's transcript of a line it was told to say. */
  same(a: string, b: string): boolean;
}

/** How screener.ts reads a call screener, unchanged. */
export const ENGLISH_SCREENER: ScreenerReading = {
  phrase: matchScreenerPhrase,
  greeting: matchVoicemailGreeting,
  unavailable: matchScreenerUnavailable,
  word: matchVoicemailWord,
  echoes: echoesSpokenLine,
  same: sameSpokenLine,
};

/** Vietnamese mode: the English words first, then the Vietnamese ones. An echo may come back without its accents. */
export const VIETNAMESE_SCREENER: ScreenerReading = {
  phrase: (text) => matchScreenerPhrase(text) ?? firstPhrase(text, SCREENER_PHRASES),
  greeting: (text) => matchVoicemailGreeting(text) ?? vietnameseGreeting(text),
  unavailable: (text) => matchScreenerUnavailable(text) ?? firstPhrase(text, [...AWAY, ...LEAVE_MESSAGE]),
  word: (text) => matchVoicemailWord(text) ?? firstPhrase(text, VOICEMAIL_WORDS),
  echoes: (heard, spoken) => echoesSpokenLine(heard, spoken) || echoesSpokenLine(foldVi(heard), foldVi(spoken)),
  same: (a, b) => sameSpokenLine(a, b) || sameSpokenLine(foldVi(a), foldVi(b)),
};

/**
 * As screenerMessageIsIntroduction, with Vietnamese words as well: a message that starts with a greeting,
 * "đây là", or "em là", or says "trợ lý" (assistant), is spoken as-is.
 */
export function vietnameseScreenerMessageIsIntroduction(message: string, name?: string | null): boolean {
  if (screenerMessageIsIntroduction(message, name)) return true;
  const text = words(message).trim();
  return /^(?:da )?(?:xin )?(?:chao|alo|day la|em la)\b/.test(text) || / tro ly /.test(` ${text} `);
}

type ScreenerLineInput = Parameters<typeof screenerIdentityLine>[0];

/**
 * screenerIdentityLine in Vietnamese, for a call in Vietnamese mode. It names the same assistant, always
 * as an AI assistant (trợ lý AI): Bob on a personal call, the caller's on a client-service call. The
 * goal is never spoken. A short screener_message follows "về" (about). One that already reads as an
 * introduction is spoken as-is, with one ending period.
 */
export function vietnameseScreenerLine(input: ScreenerLineInput): string {
  // The session passes "you" when a call names no one. In Vietnamese that is "anh chị".
  const named = input.recipient.trim();
  const recipient = named && named.toLowerCase() !== "you" ? named : "anh chị";
  const explicit = stripRecordingNoticeVi(stripRecordingNotice(input.screenerMessage?.replace(/\s+/g, " ").trim() ?? ""));
  const name = input.persona ?? (input.isOwnerClone || input.neutralVoice ? null : "Alex");
  if (explicit && vietnameseScreenerMessageIsIntroduction(explicit, name)) {
    const sentence = explicit.replace(/[\s.,;:]+$/, "");
    return /[?!]$/.test(sentence) ? sentence : `${sentence}.`;
  }
  const reason = explicit.replace(/[\s.,;:!?]+$/, "");
  const about = reason ? ` về ${reason}` : "";
  const behalf = input.onBehalfOf.trim() || "The owner";
  const who = input.persona
    ? `${input.persona}, trợ lý AI của ${behalf}`
    : input.isOwnerClone
      ? "trợ lý AI của the owner"
      : input.neutralVoice
        ? `trợ lý AI của ${input.clientService ? "the caller" : "The owner"}`
        : `Alex, trợ lý AI của ${behalf}`;
  return `Dạ chào anh chị, em là ${who}, gọi cho ${recipient}${about}.`;
}

/**
 * casualScreenerLine for a call in Vietnamese mode: no wrapper, and a Vietnamese recording sentence is dropped
 * as well. Null without a screener_message: Bob says his own short line.
 */
export function vietnameseCasualScreenerLine(message: string | null | undefined): string | null {
  return casualScreenerLine(stripRecordingNoticeVi(stripRecordingNotice(message?.replace(/\s+/g, " ").trim() ?? "")));
}
