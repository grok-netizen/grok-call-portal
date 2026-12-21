import type { AudioFrame } from "./beep.js";
import { SPEECH_PEAK_MEAN_MIN } from "./echo-guard.js";
import { isExplicitHoldLine, isMenuActionLine, isNonSpeechTranscript, isQueueRecordingLine } from "./phone-tree.js";
import { matchScreenerPhrase, matchScreenerUnavailable, matchVoicemailGreeting, matchVoicemailWord } from "./screener.js";

/**
 * Live words count once the far end has been quiet this long with nothing said after them. A greeting
 * that only sounds live for a moment ("Hello? ... Hello? ... just kidding, leave a message") goes on
 * talking first, and its next words decide instead. Steady line noise is quiet here: only voiced speech
 * or a tone is more talking.
 */
export const LIVE_WORDS_QUIET_MS = 1_200;
/** A partial transcript that holds still this long, on the call's audio clock, is judged like a final line. */
export const LIVE_WORDS_PARTIAL_STILL_MS = 1_000;
/** A person answering a call says little. A longer line is left to the beep and silence rules. */
const LIVE_WORDS_MAX_WORDS = 15;

const HELLO_WORDS = new Set(["hello", "hi", "hallo", "hullo"]);
const REPLY_WORDS = new Set(["hey", "yeah", "yes", "yep", "yup", "yah", "ya", "yo", "sup", "wassup", "whassup"]);
/** Fillers, and words a person addresses someone with. They can sit around the cues and add nothing. */
const FILLER_WORDS = new Set([
  "um",
  "umm",
  "uh",
  "uhh",
  "oh",
  "ah",
  "hm",
  "hmm",
  "mm",
  "er",
  "man",
  "dude",
  "bro",
  "buddy",
  "there",
  "please",
]);

/** Questions a person asks whoever called them. */
const CALLER_QUESTIONS = [
  /\bwhat(?:'s| is|s)? up\b/g,
  /\bwho(?:'s| is) (?:this|that|it|there|calling|speaking)\b/g,
  /\bwho are you\b/g,
  /\bwho am i (?:speaking|talking) (?:to|with)\b/g,
  /\b(?:can|could|do) you hear me\b/g,
  /\bare you (?:still )?there\b/g,
  /\b(?:is )?(?:any|some)(?:one|body) (?:there|on the line)\b/g,
  /\bis (?:that|this) you\b/g,
];

/** A host says it too: on its own it does not make a line a mailbox's. */
const THANKS_FOR_CALLING = /\bthank(?:s| you) for (?:calling|your call)\b/;

/** Mailbox wording beyond the screener's lists: a greeting asks for a message or a callback, or says goodbye. */
const MAILBOX_WORDING = [
  /\bleave (?:me |us |him |her )?(?:a |your |the )?(?:message|msg|voicemail|name|number|note)\b/,
  /\b(?:can't|cannot|can not|unable to|not able to) (?:come to|get to|answer|take|pick up)\b/,
  /\bmissed your call\b/,
  /\b(?:get|call|ring|hit|text) (?:you|me|us) (?:right )?back\b/,
  /\bget back to you\b/,
  /\breturn your call\b/,
  /\bnot (?:here|in|around|home)\b/,
  /\baway from (?:the|my) (?:phone|desk)\b/,
  /\bout of (?:the )?office\b/,
  /\bthe other line\b/,
  /\byou know what to do\b/,
  THANKS_FOR_CALLING,
  /\bnumber you (?:have )?(?:dialed|called|reached)\b/,
  /\btalk (?:to you )?(?:soon|later)\b/,
  /\b(?:tone|beep|record|recording|press|message|messages|goodbye|bye)\b/,
];

export type LiveWordsCue = "live" | "hello" | "mailbox" | "other";

/** A line lowercased, with curly apostrophes made straight and spaces collapsed. */
export function normalize(text: string): string {
  return text.toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim();
}

/** The words of a normalized line, contractions kept whole. */
export function wordsOf(line: string): string[] {
  return line.match(/[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu) ?? [];
}

/** The words with every run of the name's words taken out. */
function withoutName(words: readonly string[], name: readonly string[]): string[] {
  if (name.length === 0) return [...words];
  const kept: string[] = [];
  for (let at = 0; at < words.length; ) {
    if (name.every((word, offset) => words[at + offset] === word)) at += name.length;
    else kept.push(words[at++]);
  }
  return kept;
}

/**
 * How a far-end line reads while Bob waits on a mailbox, or null for a line with no words.
 * "live" only addresses the caller, with nothing else in it but fillers: two hellos, a reply such as
 * "Yeah?" or "Hey", a question such as "What's up?" or "Who is this?", or the caller's name, as in
 * "What's up, Grok? Hello? Hello?". One hello is only "hello", since a greeting can start with one.
 * "mailbox" is a voicemail greeting, mailbox or screener wording, or a goodbye. A line with any other
 * word is "other": "Hey, what's up, Mike here." and "Who is this? Just kidding." are greetings too.
 */
export function liveWordsCue(text: string, names: readonly string[] = []): LiveWordsCue | null {
  if (isNonSpeechTranscript(text)) return null;
  const line = normalize(text);
  if (
    matchVoicemailGreeting(line) ||
    matchScreenerUnavailable(line) ||
    matchVoicemailWord(line) ||
    matchScreenerPhrase(line) ||
    MAILBOX_WORDING.some((pattern) => pattern.test(line))
  ) {
    return "mailbox";
  }
  const words = wordsOf(line);
  if (words.length === 0) return null;
  if (words.length > LIVE_WORDS_MAX_WORDS) return "other";
  const unasked = CALLER_QUESTIONS.reduce((rest, question) => rest.replace(question, " "), line);
  const asked = unasked !== line;
  let said = wordsOf(unasked);
  const unnamed = names.reduce((rest, name) => withoutName(rest, wordsOf(normalize(name))), said);
  const named = unnamed.length < said.length;
  said = unnamed;
  if (said.some((word) => !HELLO_WORDS.has(word) && !REPLY_WORDS.has(word) && !FILLER_WORDS.has(word))) return "other";
  const hellos = said.filter((word) => HELLO_WORDS.has(word)).length;
  if (asked || named || hellos >= 2 || said.some((word) => REPLY_WORDS.has(word))) return "live";
  return hellos === 1 ? "hello" : "other";
}

/** A person answering a line asks whoever called, in the first person, how they can help. A recording says "we". */
const LIVE_ANSWER_QUESTION = /\b(?:how (?:can|may) i (?:help|assist)|what can i (?:do for you|help you with))\b/;
/** A host's greeting is short. A longer line is left to the other rules. */
const LIVE_ANSWER_MAX_WORDS = 25;

/**
 * FIRST_TURN_FIX_ENABLED (call 45ba5af1): a line that answers the phone as a person at a business does, such as "Thank
 * you for calling Aji Izakaya, this is Sarah, how can I help you?". It asks the caller how they can help, in the first
 * person, and has none of a voicemail's, a mailbox's, a call screener's, a menu's, or a hold queue's words, apart from
 * the thanks for calling a host says too. Such a greeting is too long for the hello gate, and its thanks read as a
 * mailbox's in liveWordsCue.
 */
export function answersLikeAPerson(text: string): boolean {
  if (isNonSpeechTranscript(text)) return false;
  const line = normalize(text);
  if (!LIVE_ANSWER_QUESTION.test(line) || wordsOf(line).length > LIVE_ANSWER_MAX_WORDS) return false;
  return !soundsRecorded(line);
}

/**
 * FIRST_TURN_FIX_ENABLED: a line with a voicemail's, a mailbox's, a call screener's, a menu's, or a hold queue's words,
 * apart from a thanks for calling. After a person's answer, such a line means it was a recording after all.
 */
export function soundsRecorded(text: string): boolean {
  const line = normalize(text);
  if (matchVoicemailGreeting(line) || matchScreenerUnavailable(line) || matchVoicemailWord(line) || matchScreenerPhrase(line)) {
    return true;
  }
  if (MAILBOX_WORDING.some((pattern) => pattern !== THANKS_FOR_CALLING && pattern.test(line))) return true;
  return isMenuActionLine(line) || isExplicitHoldLine(line) || isQueueRecordingLine(line);
}

/** The heard words all come, together and in order, from a line the assistant spoke: its own voice heard back. */
export function inSpokenLine(heard: string, spoken: string): boolean {
  const words = wordsOf(normalize(heard));
  return words.length > 0 && ` ${wordsOf(normalize(spoken)).join(" ")} `.includes(` ${words.join(" ")} `);
}

export interface LiveLine {
  itemId: string;
  text: string;
}

/**
 * The far end's words while Bob holds the mailbox, or speaks a voicemail that no beep started. A person
 * addressing the caller is live, whatever AMD said. One live line counts, and so do two hello lines in a
 * row, or a hello after a live line. A partial counts once it holds still, but mailbox words in a partial
 * count at once. A voicemail greeting, mailbox or screener wording, or a beep closes this path for the
 * rest of the call, so a greeting is never taken for a person.
 */
export class LiveWordsGate {
  /** What closed this path: the mailbox line, "beep", or "machine_end_beep". */
  closedBy: string | null = null;
  private run = new Map<string, "live" | "hello">();
  private held: LiveLine | null = null;
  private partial: (LiveLine & { atMs: number }) | null = null;
  private quietSinceMs: number | null = null;

  constructor(private readonly names: readonly string[]) {}

  noteFrame(frame: Pick<AudioFrame, "atMs" | "kind" | "peakMean">, beep: boolean): void {
    if (beep) this.close("beep");
    const talking = frame.kind === "tone" || (frame.kind === "speech" && frame.peakMean >= SPEECH_PEAK_MEAN_MIN);
    if (!talking) {
      if (this.quietSinceMs == null) this.quietSinceMs = frame.atMs;
      return;
    }
    // The far end said more after the held line. The words for that decide.
    this.quietSinceMs = null;
    this.held = null;
  }

  noteLine(itemId: string, text: string, final: boolean, atMs: number): void {
    if (this.closedBy) return;
    if (!final) {
      if (liveWordsCue(text, this.names) === "mailbox") this.close(text);
      else if (this.partial?.itemId !== itemId || this.partial.text !== text) this.partial = { itemId, text, atMs };
      return;
    }
    if (this.partial?.itemId === itemId) this.partial = null;
    this.judge(itemId, text);
  }

  /** The line was Bob's own voice heard back. Whatever was kept for it is dropped. */
  forget(itemId: string): void {
    this.run.delete(itemId);
    if (this.held?.itemId === itemId) this.held = null;
    if (this.partial?.itemId === itemId) this.partial = null;
  }

  /** The line that makes the call live now, once the far end has been quiet for quietMs. 0 takes it at once. */
  take(nowMs: number, quietMs: number): LiveLine | null {
    if (this.closedBy) return null;
    const partial = this.partial;
    if (partial && nowMs - partial.atMs >= LIVE_WORDS_PARTIAL_STILL_MS) {
      this.partial = null;
      this.judge(partial.itemId, partial.text);
    }
    const held = this.held;
    if (!held) return null;
    if (quietMs > 0 && (this.quietSinceMs == null || nowMs - this.quietSinceMs < quietMs)) return null;
    this.held = null;
    return held;
  }

  private judge(itemId: string, text: string): void {
    const cue = liveWordsCue(text, this.names);
    if (cue == null) return;
    if (cue === "mailbox") {
      this.close(text);
      return;
    }
    if (cue === "other") {
      this.run.clear();
      this.held = null;
      return;
    }
    this.run.set(itemId, cue);
    const cues = [...this.run.values()];
    this.held = cues.includes("live") || cues.length >= 2 ? { itemId, text } : null;
  }

  close(reason: string): void {
    this.closedBy = reason;
    this.held = null;
    this.partial = null;
    this.run.clear();
  }
}
