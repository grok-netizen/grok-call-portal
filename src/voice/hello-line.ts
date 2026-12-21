import { liveWordsCue, normalize, soundsRecorded, wordsOf } from "./live-words.js";
import { isNonSpeechTranscript } from "./phone-tree.js";

// Bob fixes, part 4: how short a first line is. PERSONAL_PHONE_TREE_FIX_ENABLED (call 6519f37a) caps Bob's wait after a
// bare hello, and PERSONAL_FAST_OPEN_ENABLED (calls 2a87ad56 and c75d2a73) answers a short hello before AMD has spoken.

/** Words a bare hello is made of. "there" counts only after one of them, as in "Hi there". */
const HELLO_WORDS = new Set(["hello", "hi", "hey", "hiya", "hallo", "hullo", "yeah", "yes", "yep", "yup", "yo", "yah", "ya"]);
const BARE_HELLO_MAX_WORDS = 3;
/** A short hello the fast open answers: "Hello?", "Hi", "This is Jordan", "Jordan speaking", "Who is this?". */
export const FAST_HELLO_MAX_WORDS = 4;
/** Words before a name that are not one, so "This is the voicemail" or "This is your mailbox" is not someone's hello. */
const NOT_A_NAME = new Set([
  "the",
  "a",
  "an",
  "your",
  "my",
  "our",
  "his",
  "her",
  "their",
  "this",
  "that",
  "not",
  "no",
  "is",
  "it",
  "voicemail",
  "mailbox",
  "message",
  "phone",
  "line",
  "number",
  "office",
]);
const FILLERS = new Set(["um", "umm", "uh", "uhh", "oh", "ah", "er"]);

/** "Hello?", "Hi", "Hey there", "Yeah?", "Hello? Hello?": a hello or a yeah, three words at most, and nothing else. */
export function bareHello(text: string): boolean {
  if (isNonSpeechTranscript(text)) return false;
  const words = wordsOf(normalize(text));
  if (words.length === 0 || words.length > BARE_HELLO_MAX_WORDS) return false;
  return words.every((word, at) => HELLO_WORDS.has(word) || (word === "there" && at > 0 && HELLO_WORDS.has(words[at - 1])));
}

/** A name of one or two words, none of them a word that is not a name. */
function isName(words: readonly string[]): boolean {
  return words.length >= 1 && words.length <= 2 && words.every((word) => /^\p{L}+$/u.test(word) && !NOT_A_NAME.has(word));
}

/** "This is Jordan", "It's Jordan", "Jordan speaking", "Jordan here", after any hello or filler. */
function introducesThemself(words: readonly string[]): boolean {
  let at = 0;
  while (at < words.length && (HELLO_WORDS.has(words[at]) || FILLERS.has(words[at]))) at += 1;
  const rest = words.slice(at);
  if (rest[0] === "this" && rest[1] === "is") return isName(rest.slice(2));
  if (rest[0] === "it's" || rest[0] === "its") return isName(rest.slice(1));
  const last = rest.at(-1);
  if (last === "speaking" || last === "here") return isName(rest.slice(0, -1));
  return false;
}

/**
 * PERSONAL_FAST_OPEN_ENABLED: a first line a person says when they pick up, short enough to answer at once: a hello, a
 * yeah, a question for the caller, the caller's own name (`names`), or their own name, in FAST_HELLO_MAX_WORDS words
 * at most, with none of a mailbox's, a call screener's, a menu's, or a recording's words.
 */
export function fastHelloLine(text: string, names: readonly string[] = []): boolean {
  if (isNonSpeechTranscript(text)) return false;
  const words = wordsOf(normalize(text));
  if (words.length === 0 || words.length > FAST_HELLO_MAX_WORDS) return false;
  const cue = liveWordsCue(text, names);
  if (cue === "mailbox" || cue == null || soundsRecorded(text)) return false;
  return cue === "live" || cue === "hello" || introducesThemself(words);
}
