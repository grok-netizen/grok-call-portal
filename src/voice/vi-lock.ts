import { foldVi } from "../compliance/phrases-vi.js";

// VI_LANGUAGE_LOCK_ENABLED, on a call in Vietnamese mode: replies stay in Vietnamese. The language hint and the
// dialect block only ask the model to; a reply that comes out mostly English anyway is stopped and asked for again
// in Vietnamese, until the caller has clearly switched to English.

/** A reply is judged once it has this many English and Vietnamese words between them. */
export const VI_LOCK_MIN_WORDS = 4;
/** The share of those words that are English for the reply to count as English. */
export const VI_LOCK_ENGLISH_SHARE = 0.7;
/** English caller turns in a row that unlock English replies. */
export const VI_LOCK_UNLOCK_TURNS = 2;
/** The most replies corrected on one call. Past that the model may just not manage, and the call goes on as it is. */
export const VI_LOCK_MAX_FIRES = 3;
/** A caller line needs this many counted words to count as an English or a Vietnamese turn. */
const CALLER_TURN_MIN_WORDS = 3;
/** The redo waits for the stopped reply's response.done, but no longer than this. */
export const VI_REDO_WAIT_MS = 1_500;

/** Added to the live prompt of a Vietnamese call, after the dialect block. */
export const OUTPUT_LANGUAGE_BLOCK = `# Output language
Output language: Vietnamese. Every reply is in Southern Vietnamese, even a short one, unless they ask for English or keep speaking English to you.`;

/** Words that are English letters but neither language's tell: insurance words, brands, places, and short forms. */
const NEUTRAL_WORDS = new Set([
  "ai", "bot", "robot", "ok", "okay", "agent", "assistant", "policy", "premium", "deductible",
  "renewal", "renew", "claim", "claims", "auto", "home", "quote", "coverage", "vin", "routing", "email", "text", "zalo",
  "facebook", "app", "online", "mr", "mrs", "ms", "dr", "medicare", "medicaid", "progressive", "allstate", "geico",
  "travelers", "farmers", "nationwide", "usaa", "safeco", "liberty", "mutual", "state", "farm", "houston", "texas", "zip",
]);

/** Everyday Vietnamese words written with no accent marks, which would otherwise look English. */
const VIETNAMESE_UNMARKED = new Set([
  "anh", "em", "cho", "con", "nha", "hen", "xin", "khi", "tin", "sang", "nhanh", "thanh", "trong", "chung", "ba",
  "hay", "sau", "tan", "minh", "ninh", "hai", "mai", "nay", "hong", "nam", "sao",
]);

/** Words that turn "English" into "not English": "I don't speak English", "không biết nói tiếng Anh", "no English". */
const NEGATIONS = new Set([
  "no", "not", "don't", "dont", "can't", "cant", "cannot", "doesn't", "doesnt", "won't", "wont", "never",
  "khong", "hong", "ko", "chang", "chua",
]);

/** English and Vietnamese words in a line. Names, neutral words, and numbers are neither. */
export function languageWords(text: string, names: readonly string[]): { english: number; vietnamese: number } {
  const neutral = new Set(NEUTRAL_WORDS);
  for (const name of names) for (const part of name.normalize("NFC").toLowerCase().split(/[^\p{L}\p{M}']+/u)) if (part) neutral.add(part);
  const words = text.normalize("NFC").toLowerCase().match(/[\p{L}\p{M}']+/gu) ?? [];
  let english = 0;
  let vietnamese = 0;
  for (const raw of words) {
    const word = raw.replace(/^'+|'+$/g, "");
    if (!word || neutral.has(word)) continue;
    if (/[^a-z']/.test(word) || VIETNAMESE_UNMARKED.has(word)) vietnamese += 1;
    else english += 1;
  }
  return { english, vietnamese };
}

function englishShare(counts: { english: number; vietnamese: number }): number {
  const total = counts.english + counts.vietnamese;
  return total === 0 ? 0 : counts.english / total;
}

/** A line with enough words to tell, most of them English. */
export function mostlyEnglish(text: string, names: readonly string[]): boolean {
  const counts = languageWords(text, names);
  return counts.english + counts.vietnamese >= VI_LOCK_MIN_WORDS && englishShare(counts) >= VI_LOCK_ENGLISH_SHARE;
}

/**
 * "Can you speak English?", "nói tiếng Anh đi", "No, English please": the caller asks for English. Not when the
 * clause says they do not speak it, as in "Em không biết nói tiếng Anh" or "I don't speak English".
 */
export function asksForEnglish(text: string): boolean {
  for (const clause of foldVi(text).split(/[,.!?;:]+/)) {
    const words = clause.split(" ").map((word) => word.replace(/^[^a-z']+|[^a-z']+$/g, "")).filter(Boolean);
    for (let i = 0; i < words.length; i += 1) {
      if (words[i] !== "english" && !(words[i] === "tieng" && words[i + 1] === "anh")) continue;
      if (!words.slice(Math.max(0, i - 4), i).some((word) => NEGATIONS.has(word))) return true;
    }
  }
  return false;
}

/** One call's lock. */
export class ViLanguageLock {
  private englishTurns = 0;
  private unlocked = false;
  private corrected = new Set<string>();
  private fires = 0;

  constructor(private readonly names: readonly string[]) {}

  /** A final caller line. Two English turns in a row, or asking for English, unlock English replies for the call. */
  noteCallerLine(text: string): void {
    if (asksForEnglish(text)) this.unlocked = true;
    const counts = languageWords(text, this.names);
    if (counts.english + counts.vietnamese < CALLER_TURN_MIN_WORDS) return;
    const share = englishShare(counts);
    if (share >= VI_LOCK_ENGLISH_SHARE) this.englishTurns += 1;
    else if (share <= 1 - VI_LOCK_ENGLISH_SHARE) this.englishTurns = 0;
    if (this.englishTurns >= VI_LOCK_UNLOCK_TURNS) this.unlocked = true;
  }

  /** The reply so far is English and should be stopped and asked for again. True once per reply. */
  shouldCorrect(replyId: string, text: string): boolean {
    if (this.unlocked || this.fires >= VI_LOCK_MAX_FIRES || this.corrected.has(replyId)) return false;
    if (!mostlyEnglish(text, this.names)) return false;
    this.corrected.add(replyId);
    this.fires += 1;
    return true;
  }

  fired(): number {
    return this.fires;
  }

  /** The word counts the correction was judged on, for its event. */
  counts(text: string): { english: number; vietnamese: number } {
    return languageWords(text, this.names);
  }
}

/** The redo after an English reply is stopped. */
export function answerAgainInVietnamese(): Record<string, unknown> {
  return {
    type: "response.create",
    response: {
      instructions:
        "Your last reply came out in English, but this call is in Vietnamese and they have not switched to English. Answer again in Vietnamese: say the same thing in short, natural Southern Vietnamese. Do not mention the switch or apologize for it. Then stop and wait for their answer.",
    },
  };
}
