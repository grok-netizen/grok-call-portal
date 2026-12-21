import { systemNote } from "./bob-human.js";
import { transcriptWords } from "./natural.js";

// Bob never says a line of his again.
//
// REPLY_DEDUP_ENABLED (call 0a48344e, Jordan, personal, phone_tree mode): she said "Hi Bob" twice, and Bob's reply to the
// second partly repeated his pitch ("married to an insurance guy, you're overdue...") instead of reacting to her. The
// reply dedup from #37 does not cover it: it keeps a transcript that re-fires an item's words from cutting Bob's reply,
// but a second turn with the same words is a new item, and nothing stopped xAI's reply to it from saying his earlier line
// again. So a reply that repeats part of a line Bob said in the last REPEAT_WINDOW_MS is stopped as it streams, and Bob
// is asked once to answer the new turn in new words ("Hey Jordan!"), or says nothing.
//
// BOB_ATTITUDE_ENABLED (call 71f526b0, the owner): a roast missed ("I'm a chat thing, don't replace me"), the owner said "say that
// again", and Bob said it word for word. A reply that starts saying one of his last REPEAT_LINES lines again, word for
// word, is stopped the same way, and he says it another way or explains it.
//
// Either way, a line with a number, address, name, or confirmation code that they asked to hear again is said again
// exactly: that is what they asked for. And a line that says what Bob is (an AI, an assistant), or any reply right after
// they ask what he is, is never stopped: that answer is owed every time they ask, on every call type.

/** REPLY_DEDUP_ENABLED: a line of Bob's this recent is not said again, in whole or in part. */
export const REPEAT_WINDOW_MS = 20_000;
/** BOB_ATTITUDE_ENABLED: none of his last this many lines is said again word for word. */
export const REPEAT_LINES = 10;
/** A reply that starts with this many of a line's first words is that line again. */
export const REPEAT_START_WORDS = 4;
/** REPLY_DEDUP_ENABLED: a reply with this many words in a row from a recent line repeats it in part. */
export const REPEAT_RUN_WORDS = 5;
/** A turn of theirs this short, said again in the same words within REPEAT_WINDOW_MS, is a duplicate. */
export const DUPLICATE_TURN_WORDS = 5;

export interface SaidLine {
  text: string;
  at: number;
  words: string[];
}

export function saidLine(text: string, at: number): SaidLine {
  return { text, at, words: transcriptWords(text) };
}

function startsLike(now: string[], before: string[]): boolean {
  if (now.length < REPEAT_START_WORDS || before.length < REPEAT_START_WORDS) return false;
  for (let index = 0; index < REPEAT_START_WORDS; index += 1) if (now[index] !== before[index]) return false;
  return true;
}

function sharesRun(now: string[], before: string[], run: number): boolean {
  if (now.length < run || before.length < run) return false;
  const runs = new Set<string>();
  for (let index = 0; index + run <= before.length; index += 1) runs.add(before.slice(index, index + run).join(" "));
  for (let index = 0; index + run <= now.length; index += 1) if (runs.has(now.slice(index, index + run).join(" "))) return true;
  return false;
}

export type RepeatPolicy = "dedup" | "attitude";

/**
 * The line of Bob's that `sofar`, the reply as it streams, says again, and under which switch. Null when it says none.
 * dedup: part of a line from the last REPEAT_WINDOW_MS (its start, or REPEAT_RUN_WORDS words in a row). attitude: one of
 * his last REPEAT_LINES lines of at least REPEAT_START_WORDS words, from its start, word for word as far as it has got.
 */
export function repeatedLine(
  sofar: string,
  lines: readonly SaidLine[],
  now: number,
  policies: { dedup: boolean; attitude: boolean },
): { line: SaidLine; policy: RepeatPolicy } | null {
  const words = transcriptWords(sofar);
  if (words.length < REPEAT_START_WORDS) return null;
  if (policies.dedup) {
    for (const line of lines) {
      if (now - line.at > REPEAT_WINDOW_MS) continue;
      if (startsLike(words, line.words) || sharesRun(words, line.words, REPEAT_RUN_WORDS)) return { line, policy: "dedup" };
    }
  }
  if (policies.attitude) {
    for (const line of lines.slice(-REPEAT_LINES)) {
      if (line.words.length < REPEAT_START_WORDS) continue;
      const prefix = words.length <= line.words.length && words.every((word, index) => word === line.words[index]);
      if (prefix) return { line, policy: "attitude" };
    }
  }
  return null;
}

const NUMBER_WORDS =
  /\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)\b/gi;
const ADDRESS_WORDS = /\b(?:street|st|avenue|ave|road|rd|boulevard|blvd|drive|dr|lane|ln|suite|apt|apartment|highway|parkway|court)\b/i;

/** The line holds something said to be written down: a number, an address, a code, an email, or a name. */
export function holdsDetail(text: string): boolean {
  if (/\d/.test(text) || /@/.test(text) || ADDRESS_WORDS.test(text)) return true;
  if ((text.match(NUMBER_WORDS) ?? []).length >= 2) return true;
  if (/\b(?:confirmation|reference|booking|order|claim|ticket|code|number|name is|spelled)\b/i.test(text)) return true;
  // A capitalized word inside a sentence is a name or a place.
  return /(?<![.!?]\s|^)\b(?!I\b|I'm\b|I'll\b|I'd\b|I've\b)[A-Z][a-z]+/.test(text.trim().replace(/^\W+/, ""));
}

/** A line that says what Bob is: an AI, an assistant, not a person or a recording. */
export function identityLine(text: string): boolean {
  return /\b(?:ai|a\.i\.|artificial intelligence|assistant|robot|bot|automated|not a (?:real |live )?(?:person|human|recording))\b/i.test(text);
}

/** They asked what Bob is, or who is calling. */
export function asksIdentity(text: string): boolean {
  return /\b(?:are you|is this|am i (?:talking|speaking) (?:to|with)|you(?:'re| are)) (?:an? |the )?(?:real |live |actual )?(?:ai|a\.i\.|bot|robot|computer|machine|person|human|recording|automated|real)\b|\bwho(?:'s| is) (?:this|calling)\b|\bwho are you\b|\bwhat are you\b/i.test(
    text,
  );
}

/** They asked to hear Bob's line again. */
export function asksToRepeat(text: string): boolean {
  return /\b(?:say (?:that|it|this) again|repeat (?:that|it|this|the|your)|come again|what was (?:that|it|the)|one more time|(?:didn'?t|did not|couldn'?t) (?:catch|get|hear) (?:that|it|you)|(?:what|huh|sorry|pardon)\s*\?\s*$)/i.test(
    text.trim(),
  );
}

/** They asked what Bob meant. */
export function asksToExplain(text: string): boolean {
  return /\b(?:what (?:do|did) you mean|what does that mean|i don'?t get (?:it|that)|explain|meaning)\b/i.test(text);
}

/**
 * REPLY_DEDUP_ENABLED: the same short words again, as a new turn: "Hi Bob." after "Hi Bob." Re-fires of one item are the
 * reply dedup's own. Within REPEAT_WINDOW_MS only.
 */
export function duplicateTurn(now: { text: string; at: number; itemId: string }, before: { text: string; at: number; itemId: string } | null): boolean {
  if (!before || before.itemId === now.itemId || now.at - before.at > REPEAT_WINDOW_MS) return false;
  const words = transcriptWords(now.text);
  return words.length > 0 && words.length <= DUPLICATE_TURN_WORDS && words.join(" ") === transcriptWords(before.text).join(" ");
}

/** The first name to greet them by, from whom Bob calls: "Jordan" from "Jordan", none from "the host stand". */
export function greetingName(name: string | null | undefined): string | null {
  const first = (name ?? "").trim().split(/\s+/)[0] ?? "";
  return /^\p{Lu}[\p{L}'’-]+$/u.test(first) && !/^(?:The|A|An)$/.test(first) ? first : null;
}

/**
 * How a duplicate turn is answered: on a personal call, a few new words such as "Hey Jordan!", or nothing; on a lead or
 * client-service call, new words that check they can hear him, never nothing, since they may not have heard him.
 */
function answerNew(name: string | null, personal: boolean): string {
  if (personal) return `Answer it in a few new words, such as ${name ? `"Hey ${name}!"` : '"Hey!"'}, or say nothing`;
  return `Answer it in a few new words, such as ${name ? `"Hi ${name}, can you hear me okay?"` : '"Hi, can you hear me okay?"'}`;
}

/** REPLY_DEDUP_ENABLED: a note, as a duplicate turn comes in, so the reply to it answers it. */
export function duplicateTurnNote(words: string, name: string | null, personal = true): Record<string, unknown> {
  return systemNote(
    `They said ${JSON.stringify(words)} again: they may not have heard you, or are greeting you. ${answerNew(name, personal)}. Never say your last line again, in whole or in part.`,
  );
}

/** BOB_ATTITUDE_ENABLED: a note when they ask to hear a line again, or what it meant. */
export function sayItAnotherWayNote(): Record<string, unknown> {
  return systemNote(
    "They asked you to say that again, or what you meant. Say it another way, or explain it in a few words: never your same line word for word. A number, an address, a name, or a confirmation code you say again exactly.",
  );
}

/** What Bob is asked for once his repeating reply is stopped. `personal`: a personal call (see answerNew). */
export function repeatRedo(
  kind: "duplicate" | "explain" | "repeat" | "tail",
  words: string,
  name: string | null,
  personal = true,
): Record<string, unknown> {
  const said = JSON.stringify(words.replace(/\s+/g, " ").trim().slice(0, 120));
  const instructions =
    kind === "duplicate"
      ? `They said ${said} again. ${answerNew(name, personal)}${personal ? " at all" : ""}. Do not say again anything you have said.`
      : kind === "explain"
        ? `They said ${said}. Do not say your last line again word for word: say it another way, or explain it in a few words.`
        : kind === "tail"
          ? `They said ${said}. They cut you off, and you started to say the cut line again or ask if it came through. Answer what they said in a few new words. Do not say the cut line again, and do not ask whether they heard you.`
          : `They said ${said}. You started to say again something you said a moment ago. Answer what they said in new words, briefly, or say nothing.`;
  return { type: "response.create", response: { instructions } };
}
