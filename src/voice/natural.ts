import { DateTime } from "luxon";
import { NO_INVENTED_REASON } from "./greeted-by-name.js";
import { foldVi } from "../compliance/phrases-vi.js";
import { isNonSpeechTranscript } from "./phone-tree.js";

export type PartOfDay = "morning" | "afternoon" | "evening" | "night";

export interface LocalClock {
  /** Like "10:52 PM". */
  time: string;
  partOfDay: PartOfDay;
}

/** The callee's wall clock. Null when the timezone is missing or unknown. */
export function localClock(timezone: string | null | undefined, now: Date): LocalClock | null {
  if (!timezone) return null;
  const local = DateTime.fromJSDate(now, { zone: timezone }).setLocale("en-US");
  if (!local.isValid) return null;
  const hour = local.hour;
  const partOfDay: PartOfDay = hour < 5 ? "night" : hour < 12 ? "morning" : hour < 17 ? "afternoon" : "evening";
  return { time: local.toFormat("h:mm a"), partOfDay };
}

const TIME_GREETING = /\b(good) (morning|afternoon|evening)\b/gi;

/**
 * A scripted greeting that names a part of day gets the callee's one.
 * Late at night, or with no known timezone, it becomes a plain "Hi".
 */
export function fitGreetingToClock(text: string, clock: LocalClock | null): string {
  return text.replace(TIME_GREETING, (_match, good: string) => {
    const capital = good[0] === "G";
    if (!clock || clock.partOfDay === "night") return capital ? "Hi" : "hi";
    return `${capital ? "Good" : "good"} ${clock.partOfDay}`;
  });
}

/** A casual personal call greets in its own words, so it is told only which time-of-day greetings are wrong. */
function greetingLine(clock: LocalClock | null, casual: boolean): string {
  if (!clock) {
    return `- Do not use a time-of-day greeting such as good morning or good evening.${casual ? "" : ' Say "Hi" instead.'}`;
  }
  if (clock.partOfDay === "night") {
    return `- Their local time is about ${clock.time}, late at night for them.${casual ? "" : ' If you greet anyone, say "Hi".'} Never say good morning, good afternoon, or good evening.`;
  }
  const others = (["morning", "afternoon", "evening"] as const).filter((part) => part !== clock.partOfDay);
  const say = casual ? "" : ` If you greet anyone, say "Hi" or "Good ${clock.partOfDay}".`;
  return `- Their local time is about ${clock.time}, which is ${clock.partOfDay} for them.${say} Never say good ${others[0]} or good ${others[1]}.`;
}

/**
 * Appended to every voice's instructions when NATURAL_TURNS_ENABLED is on. `casualOpening` is a casual personal
 * call with no scripted opening (PERSONAL_CASUAL_ENABLED): Bob's own first line is the opening. `noInventedReason`
 * is FIRST_TURN_FIX_ENABLED: that line's reason comes only from the goal.
 */
export function naturalTurnsInstructions(clock: LocalClock | null, casualOpening = false, noInventedReason = false): string {
  const opening = casualOpening
    ? `- The call has one opening: your own first line, which answers their hello and says why you are calling. After it, do not greet again or say hello a second time.${
        noInventedReason ? `\n- ${NO_INVENTED_REASON}` : ""
      }`
    : "- The call has one opening, and it was already spoken. Do not greet again or say hello a second time. After they reply to it, say why you are calling, taken from the goal or purpose above, in one short sentence.";
  return `# Natural conversation
- Keep each turn to one or two short sentences.
- It is fine to start with a brief acknowledgement, such as "got it" or "mm-hm", before you answer.
- If the other person keeps talking, stop and listen. Do not talk over them.
- If they interrupt you, do not restart your sentence from the top. Answer what they said, or finish your point in a few words.
- A short "mm-hm", "yeah", "okay", or "right" while you are talking is not a question. Do not answer it. Keep going.
${opening}
${greetingLine(clock, casualOpening)}
- An answer that trails off, or ends on a number, "and", or "um", may not be finished. Wait for the rest before you reply.
- Before you close, read the key facts back once in a few words, such as "$159 tonight, got it." Then say goodbye.`;
}

const BACKCHANNEL_WORDS = new Set([
  "yeah", "yes", "yep", "yup", "ya", "yah", "mhm", "mmhm", "mmhmm", "uhhuh", "hm", "hmm", "mm",
  "okay", "ok", "k", "right", "sure", "alright", "cool", "great", "nice", "perfect", "oh", "ah",
  "uh", "um", "true", "exactly", "gotcha",
]);
const BACKCHANNEL_PAIRS = new Set([
  "uh huh", "mm hm", "mm hmm", "got it", "i see", "all right", "sounds good", "that's right", "makes sense",
  "of course", "fair enough",
]);

/** A short acknowledgement such as "mm-hm", "yeah", "okay", or "got it". Nothing that asks or adds. */
export function isBackchannel(text: string): boolean {
  if (isNonSpeechTranscript(text)) return false;
  if (/[?]/.test(text)) return false;
  const words = text
    .toLowerCase()
    .replace(/[-\u2010-\u2014]/g, " ")
    .replace(/[^a-z' ]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0 || words.length > 5) return false;
  for (let i = 0; i < words.length; ) {
    if (i + 1 < words.length && BACKCHANNEL_PAIRS.has(`${words[i]} ${words[i + 1]}`)) {
      i += 2;
    } else if (BACKCHANNEL_WORDS.has(words[i])) {
      i += 1;
    } else {
      return false;
    }
  }
  return true;
}

const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
/** When a "see you" or a "talk to you" is for, with no day in it: "See you later." */
const WHEN = ["", "later", "soon", "then", "there", "around", "next time", "in a bit", "in a while"];
/**
 * A day a "see you" or a "talk to you" is for: "See you Friday." It is a goodbye only when Bob's goodbye named that day
 * too. Another day corrects him.
 */
const DATED = [
  "tomorrow", "tonight", "next week", "this weekend", "on the weekend", ...DAYS,
  ...DAYS.flatMap((day) => [`on ${day}`, `next ${day}`, `this ${day}`]),
];
const WISHES = ["good", "nice", "great", "wonderful", "lovely", "blessed", "safe", "fun", "fantastic", "beautiful", "happy"];
const WISHED = [
  "one", "day", "night", "evening", "weekend", "afternoon", "morning", "week", "trip", "flight", "time", "holiday",
  "rest of your day", "rest of the day", "rest of your night", "rest of your evening", "rest of your weekend",
];
const both = (heads: string[], tails: string[]) => heads.flatMap((head) => tails.map((tail) => `${head} ${tail}`.trim()));

/**
 * A farewell, said as a whole phrase: "Bye!", "Take care.", "See you Friday.", "Have a good night.", "Thanks for
 * calling." A line needs one of these to be a goodbye.
 */
const FAREWELLS = [
  "bye", "bye bye", "byebye", "buh bye", "bye now", "bye for now", "goodbye", "good bye", "ciao", "adios", "later",
  "laters", "farewell", "so long", "until next time", "till next time", "take care", "take care of yourself",
  "take it easy", "be safe", "stay safe", "drive safe", "be well", "stay well", "good night", "goodnight", "night",
  "night night", "nighty night", "sweet dreams", "god bless", "god bless you", "peace", "peace out", "cheers",
  "you too", "you as well", "and you", "same to you", "love you", "love you too", "love ya", "thanks for calling",
  "thank you for calling", "thanks for the call", "thank you for the call", "thanks for checking in",
  "thank you for checking in", "thanks for reaching out", "thank you for reaching out", "happy holidays",
  "merry christmas", "happy new year", "happy thanksgiving",
  ...both(["see you", "see ya", "see y'all", "i'll see you", "we'll see you"], WHEN),
  ...both(["talk to you", "talk to ya", "i'll talk to you", "i'll talk to ya", "we'll talk to you"], WHEN),
  ...both(["speak to you", "catch you", "catch ya"], WHEN.filter(Boolean)),
  ...both(
    ["see you", "see ya", "see y'all", "i'll see you", "we'll see you", "talk to you", "talk to ya", "i'll talk to you"],
    DATED,
  ),
  "talk soon", "talk later", "speak soon", "chat later", "ttyl",
  ...both(["have a", "you have a", "have yourself a", "you have yourself a", "y'all have a"], both(WISHES, WISHED)),
  ...both(["enjoy your", "enjoy the rest of your"], ["day", "evening", "night", "weekend", "afternoon", "trip"]),
];

/**
 * What may come with a farewell: an okay, a thank-you, a "you're welcome", or a "sir". None of these is a goodbye on
 * its own, so a line of only these gets an answer.
 */
const CLOSING_EXTRAS = [
  "ok", "okay", "okey", "okie", "k", "kk", "mkay", "mmkay", "kay", "alright", "all right", "alrighty", "sure",
  "sure thing", "yes", "yeah", "yep", "yup", "ya", "yah", "mhm", "mm hm", "mm hmm", "mmhmm", "uh huh", "uhhuh", "right",
  "cool", "great", "perfect", "awesome", "lovely", "fantastic", "sweet", "wonderful", "excellent", "nice", "fine",
  "good", "very good", "true", "exactly", "deal", "sounds good", "sounds great", "sounds perfect", "that sounds good",
  "that sounds great", "got it", "gotcha", "you got it", "will do", "no problem", "no worries",
  "not a problem", "of course", "for sure", "absolutely", "definitely", "all good", "it's all good", "that's fine",
  "that works", "that's great", "that's perfect", "okay then", "alright then", "oh", "ah", "um", "uh", "hmm", "mm",
  "well", "so", "and", "then", "thanks", "thank you", "thanks so much", "thank you so much", "thanks very much",
  "thank you very much", "thanks a lot", "thanks a bunch", "thanks a million", "thanks again", "thank you again",
  "thank you too", "many thanks", "much appreciated", "appreciate it", "i appreciate it", "appreciate you",
  "i appreciate you", "really appreciate it", "i really appreciate it", "thanks for everything",
  "thank you for everything", "thanks for your help", "thank you for your help", "thanks for the help",
  "thank you for the help", "no thanks", "no thank you", "thx", "you're welcome", "you are welcome", "youre welcome",
  "welcome", "my pleasure", "anytime", "sir", "ma'am", "maam", "madam", "miss", "man", "dude", "bro", "buddy", "pal",
  "friend", "honey", "hon", "babe", "baby", "sweetie", "sweetheart", "dear", "darling", "love", "guys", "y'all",
  "yall", "everyone", "everybody", "girl", "boss", "mate",
];

const VI_PRONOUNS = ["anh", "chi", "em", "co", "chu", "bac", "ong", "ba", "con", "cau", "ban", "minh", "di", "ca nha", "moi nguoi"];
/** A Vietnamese farewell, as foldVi writes it: "Chào anh.", "Tạm biệt.", "Hẹn gặp lại.", "Chúc anh ngủ ngon." */
const FAREWELLS_VI = [
  "chao", "chao nhe", "chao nha", "tam biet", "hen gap lai", "hen gap lai sau", "gap lai sau", "bai", "bai bai",
  "pai pai", "ngu ngon",
  ...both(["chao", "tam biet", "hen gap lai", "ngu ngon"], VI_PRONOUNS),
  ...both(["chuc", ...both(["chuc"], VI_PRONOUNS)], [
    "ngu ngon", "mot ngay tot lanh", "ngay tot lanh", "mot ngay vui ve", "ngay vui ve", "cuoi tuan vui ve",
    "buoi toi vui ve", "nhieu suc khoe",
  ]),
];
/** What may come with a Vietnamese farewell: "dạ", "vâng", "cảm ơn", "nhé", "ạ", and the words people are called by. */
const CLOSING_EXTRAS_VI = [
  "da", "vang", "da vang", "u", "uh", "um", "o", "ok", "oke", "okay", "duoc", "duoc roi", "roi", "ok roi", "vay nhe",
  "vay nha", "the nhe", "the nha", "thoi", "thoi nhe", "nhe", "nha", "nhen", "nghen", "nghe", "a", "cam on",
  "cam on nhieu", "cam on rat nhieu", "nhieu", "rat nhieu", "nhieu lam", "khong co gi", ...VI_PRONOUNS,
];

/** "Do you have it", "What time": a line that starts like this asks something, with a question mark or not. */
const QUESTION_OPENERS = new Set([
  "do", "does", "did", "can", "could", "would", "will", "should", "shall", "may", "might", "must", "is", "are", "was",
  "were", "am", "isn't", "aren't", "don't", "doesn't", "didn't", "can't", "won't", "wouldn't", "couldn't",
  "shouldn't", "what", "what's", "when", "where", "where's", "why", "who", "who's", "whom", "whose", "which", "how",
  "how's",
]);

/** Words that leave a line open when it ends on them: "Bye, and", "Okay, bye, so". */
const TRAILING = new Set(["and", "so", "well", "oh", "ah", "um", "uh", "hmm", "mm"]);
/** Day words a farewell must share with Bob's goodbye: "friday" in "See you on Friday". */
const DAY_WORDS = new Set(DATED.flatMap((when) => when.split(" ")).filter((word) => word !== "on" && word !== "the"));

/** Phrases by their first word: each phrase's words, and the day words in it. */
type PhraseBook = Map<string, { words: string[]; days: string[] }[]>;

function phraseBook(phrases: readonly string[]): PhraseBook {
  const book: PhraseBook = new Map();
  for (const phrase of new Set(phrases)) {
    const words = phrase.split(" ");
    const list = book.get(words[0]) ?? [];
    list.push({ words, days: words.filter((word) => DAY_WORDS.has(word)) });
    book.set(words[0], list);
  }
  return book;
}

const ENGLISH_CLOSING = { farewells: phraseBook(FAREWELLS), extras: phraseBook(CLOSING_EXTRAS) };
const VIETNAMESE_CLOSING = {
  farewells: phraseBook([...FAREWELLS, ...FAREWELLS_VI]),
  extras: phraseBook([...CLOSING_EXTRAS, ...CLOSING_EXTRAS_VI]),
};

/** Lowercase words, marks folded away on a Vietnamese call, apostrophes straight, and dashes as spaces. */
function closingWords(text: string, vietnamese: boolean): string[] {
  return (vietnamese ? foldVi(text) : text.toLowerCase())
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[-\u2010-\u2014]/g, " ")
    .replace(/[^a-z' ]+/g, " ")
    .split(/\s+/)
    .map((word) => word.replace(/^'+|'+$/g, ""))
    .filter(Boolean);
}

/**
 * A goodbye that needs no answer: the whole line is whole phrases, at least one of them a farewell, the rest an okay,
 * a thank-you, or a name, as in "Bye!", "Okay, thanks, bye.", "Thanks, you too!", or "Have a good night." Anything
 * else is the callee still talking or asking, and gets an answer: a question, with a question mark or not ("do you
 * have it"), a line that starts like one, a thank-you or an okay with no farewell, a bare "no", a line that ends open
 * ("Bye, and"), or any other word. `names` are names the callee may address the caller by. `vietnamese`: a Vietnamese
 * call, where Vietnamese farewells count too. `said`: Bob's goodbye. A farewell with a day in it, such as "See you
 * Friday", is a goodbye only when his goodbye named that day.
 */
export function isClosingLine(text: string, names: readonly string[] = [], vietnamese = false, said = ""): boolean {
  if (isNonSpeechTranscript(text) || /[?\uff1f]/.test(text)) return false;
  // "Chào anh chứ", "Chào anh à": Vietnamese question particles, read before their marks are folded away.
  if (vietnamese && /(^|[^\p{L}])(chứ|hả|hở)([^\p{L}]|$)|(^|[^\p{L}])à[^\p{L}]*$/u.test(text.toLowerCase().normalize("NFC"))) {
    return false;
  }
  const named = new Set(names.flatMap((name) => closingWords(name, vietnamese)));
  const words = closingWords(text, vietnamese).filter((word) => !named.has(word));
  if (words.length === 0 || QUESTION_OPENERS.has(words[0]) || TRAILING.has(words[words.length - 1])) return false;
  const book = vietnamese ? VIETNAMESE_CLOSING : ENGLISH_CLOSING;
  const saidWords = new Set(closingWords(said, vietnamese));
  const at = (start: number, phrase: { words: string[]; days: string[] }) =>
    phrase.words.every((word, index) => words[start + index] === word) && phrase.days.every((day) => saidWords.has(day));
  // reached[i]: 0 when the first i words are not whole phrases, 1 when they are, 2 when they are and hold a farewell.
  const reached = new Array<number>(words.length + 1).fill(0);
  reached[0] = 1;
  for (let start = 0; start < words.length; start += 1) {
    if (!reached[start]) continue;
    for (const phrase of book.extras.get(words[start]) ?? []) {
      const end = start + phrase.words.length;
      if (at(start, phrase)) reached[end] = Math.max(reached[end], reached[start]);
    }
    for (const phrase of book.farewells.get(words[start]) ?? []) {
      if (at(start, phrase)) reached[start + phrase.words.length] = 2;
    }
  }
  return reached[words.length] === 2;
}

/** A thank-you, as a whole phrase of CLOSING_EXTRAS. */
const THANKS = new Set([
  "thanks", "thank you", "thanks so much", "thank you so much", "thanks very much", "thank you very much", "thanks a lot",
  "thanks a bunch", "thanks a million", "thanks again", "thank you again", "thank you too", "many thanks",
  "much appreciated", "appreciate it", "i appreciate it", "appreciate you", "i appreciate you", "really appreciate it",
  "i really appreciate it", "thanks for everything", "thank you for everything", "thanks for your help",
  "thank you for your help", "thanks for the help", "thank you for the help", "no thanks", "no thank you", "thx",
]);
const THANKS_VI = new Set([...THANKS, "cam on", "cam on nhieu", "cam on rat nhieu"]);

/**
 * GOODBYE_GUARD_V2_ENABLED (call 5bfe689f): a thank-you and nothing else, maybe with an okay, a yeah, or a name, as in
 * "Thank you.", "Okay, thanks so much!", or "Dạ, cảm ơn anh." on a Vietnamese call. It is never a goodbye: a line with a
 * farewell in it ("Thanks, bye!"), a question, or any other word is not one of these.
 */
export function isBareThanks(text: string, names: readonly string[] = [], vietnamese = false): boolean {
  if (isNonSpeechTranscript(text) || /[?\uff1f]/.test(text)) return false;
  const named = new Set(names.flatMap((name) => closingWords(name, vietnamese)));
  const words = closingWords(text, vietnamese).filter((word) => !named.has(word));
  if (words.length === 0 || TRAILING.has(words[words.length - 1])) return false;
  const extras = (vietnamese ? VIETNAMESE_CLOSING : ENGLISH_CLOSING).extras;
  const thanks = vietnamese ? THANKS_VI : THANKS;
  // reached[i]: 0 when the first i words are not whole phrases, 1 when they are, 2 when they are and hold a thank-you.
  const reached = new Array<number>(words.length + 1).fill(0);
  reached[0] = 1;
  for (let start = 0; start < words.length; start += 1) {
    if (!reached[start]) continue;
    for (const phrase of extras.get(words[start]) ?? []) {
      if (!phrase.words.every((word, index) => words[start + index] === word)) continue;
      const end = start + phrase.words.length;
      reached[end] = Math.max(reached[end], thanks.has(phrase.words.join(" ")) ? 2 : reached[start]);
    }
  }
  return reached[words.length] === 2;
}

/**
 * GOODBYE_GUARD_V2_ENABLED: a farewell anywhere in the line, as a whole phrase: "You're welcome, bye!", "Have a great
 * night." For Bob's own lines, which say more around it than a callee's goodbye does.
 */
export function hasFarewell(text: string, vietnamese = false): boolean {
  const words = closingWords(text, vietnamese);
  const farewells = (vietnamese ? VIETNAMESE_CLOSING : ENGLISH_CLOSING).farewells;
  return words.some((first, start) =>
    (farewells.get(first) ?? []).some((phrase) => phrase.words.every((word, index) => words[start + index] === word)),
  );
}

/** Number words as the digits a line may have been written with: "seven" for "7". */
const UNITS = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen",
  "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen",
];
const TENS = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const NUMBER_DIGITS = new Map<string, string>([
  ...UNITS.map((word, value): [string, string] => [word, String(value)]),
  ...TENS.map((word, index): [string, string] => [word, String((index + 2) * 10)]),
]);

/** A line's words for comparing what was said with what was heard: contractions spelled out, numbers as digits. */
function spokenWords(text: string, vietnamese: boolean): string[] {
  return (vietnamese ? foldVi(text) : text.toLowerCase())
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\bwon't\b/g, "will not")
    .replace(/\bcan't\b/g, "can not")
    .replace(/n't\b/g, " not")
    .replace(/'ll\b/g, " will")
    .replace(/'re\b/g, " are")
    .replace(/'ve\b/g, " have")
    .replace(/'m\b/g, " am")
    .replace(/'d\b/g, " would")
    .replace(/'s\b/g, " is")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => NUMBER_DIGITS.get(word) ?? word);
}

/**
 * Every word heard is a word of the line, as the line coming back as echo: "see you at seven" of "Perfect, see you at
 * 7. Bye!", or "I will text you" of "I'll text you". A question mark is the callee's own unless the line had one.
 */
export function echoesLine(heard: string, line: string, vietnamese = false): boolean {
  if (/[?\uff1f]/.test(heard) && !/[?\uff1f]/.test(line)) return false;
  const said = new Set(spokenWords(line, vietnamese));
  const back = spokenWords(heard, vietnamese);
  return back.length > 0 && back.every((word) => said.has(word));
}

/** Caller audio counts as still talking while voice frames are this close together. */
export const VOICE_GAP_MS = 300;
/** After speech_stopped with no transcript yet, how long past the window to wait for one. */
export const BARGE_TRANSCRIPT_WAIT_MS = 700;
/** Past the window, the longest a barge-in stays undecided. */
export const BARGE_DECIDE_MAX_MS = 1_200;

export interface BargeInput {
  /** Since the caller's speech_started. */
  elapsedMs: number;
  /** BARGE_MIN_MS. */
  minMs: number;
  /** The caller's words since speech_started, partial or final. */
  text: string;
  /** xAI sent speech_stopped. */
  stopped: boolean;
  /** Since the last caller frame the echo guard accepted. Null when none around this speech. */
  voiceGapMs: number | null;
  /** Assistant audio is still in the air, so the line can carry its echo. */
  echoRisk: boolean;
  /**
   * BOB_BARGE_FIX_HELLO: the words are only a presence check ("Hello?", "You there?") and are not Bob's own coming back.
   * They always barge. Missing keeps today's.
   */
  presenceCheck?: boolean;
}

export type BargeDecision = "wait" | "barge" | "keep";

/**
 * "barge" stops the assistant. "keep" lets it talk on. Echo never barges: while our
 * audio is in the air, nothing counts unless the echo guard heard the caller's voice.
 */
export function decideBarge(input: BargeInput): BargeDecision {
  if (input.presenceCheck === true) return "barge";
  if (input.echoRisk && input.voiceGapMs == null) {
    return input.stopped || input.elapsedMs >= input.minMs ? "keep" : "wait";
  }
  const heard = isNonSpeechTranscript(input.text) ? "" : input.text.trim();
  if (heard && !isBackchannel(heard)) return "barge";
  if (input.stopped) {
    if (heard) return "keep";
    return input.elapsedMs >= input.minMs + BARGE_TRANSCRIPT_WAIT_MS ? "keep" : "wait";
  }
  if (input.elapsedMs < input.minMs) return "wait";
  if (input.voiceGapMs != null && input.voiceGapMs <= VOICE_GAP_MS) return "barge";
  if (input.elapsedMs >= input.minMs + BARGE_DECIDE_MAX_MS) return heard ? "keep" : "barge";
  return "wait";
}

const NUMBER_WORDS = new Set([
  "zero", "oh", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven",
  "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty",
  "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety", "hundred", "thousand", "million", "point",
]);
const HANGING_WORDS = new Set([
  "um", "umm", "uh", "uhh", "er", "erm", "hmm", "like", "and", "or", "but", "because", "the", "a", "an", "to",
  "of", "for", "with", "at", "in", "on", "is", "are", "was", "it's", "its", "that's", "about", "around", "be",
  "than", "from", "per", "my", "your", "our", "their",
]);

/**
 * The caller may not be done: the turn trails off, or ends on a number, "um", or a word that
 * needs more after it. A question is done. A unit after the number ("dollars") is done.
 */
export function soundsUnfinished(text: string, options?: { openEndings?: boolean }): boolean {
  const trimmed = text.trim();
  if (!trimmed || isNonSpeechTranscript(trimmed) || isBackchannel(trimmed)) return false;
  if (trimmed.endsWith("?")) return false;
  if (/(?:\.\.\.|…|[-–—])$/.test(trimmed)) return true;
  const last = trimmed.toLowerCase().replace(/[.,!;:"]+$/, "").split(/\s+/).at(-1) ?? "";
  if (/\d$/.test(last)) return true;
  if (NUMBER_WORDS.has(last.split("-").at(-1) ?? last) || HANGING_WORDS.has(last)) return true;
  // BOB_SMOOTH_ENABLED: a turn that ends on a question word, an auxiliary, or a subject with no verb is not done either.
  return options?.openEndings === true && openEnding(turnWords(trimmed));
}

/**
 * BOB_SMOOTH_ENABLED (the Nov 3, 4:50 PM CT personal call: "What's", answered as a whole turn). Words a turn cannot end
 * on: contractions and subjects that need a verb or a predicate, and the words that lead into the rest of a sentence.
 */
const OPEN_ENDINGS = new Set([
  "what's", "where's", "who's", "how's", "when's", "why's", "there's", "here's", "let's", "that'd", "that'll",
  "what're", "where're", "who're", "how're",
  "i'm", "i've", "i'll", "i'd", "we're", "we've", "we'll", "we'd", "you're", "you've", "you'll", "you'd",
  "they're", "they've", "they'll", "they'd", "he's", "she's", "it'll", "it'd",
  "i", "we", "they", "he", "she", "who", "which", "whoever", "whatever", "whichever",
  "so", "if", "whether", "unless", "while", "until", "till", "since", "after", "before", "during", "into", "onto",
  "through", "between", "without", "within", "under", "via", "versus", "except", "besides", "toward", "towards", "upon",
  "gonna", "wanna", "gotta", "tryna", "been", "being",
]);
/** An auxiliary a turn ends on leaves it open ("What did", "So can"), unless a subject comes before it ("Yes I did"). */
const OPEN_AUXILIARIES = new Set([
  "can", "could", "would", "will", "should", "shall", "may", "might", "must", "do", "does", "did", "have", "has", "had", "am", "were",
]);
const SUBJECTS = new Set([
  "i", "you", "we", "they", "he", "she", "it", "that", "this", "there", "one", "those", "these", "people", "everyone",
  "everybody", "nobody", "somebody", "someone",
]);
/** A "you" a turn ends on is open after these ("Can you", "If you", "So you"). "Thank you" and "How are you" are whole. */
const BEFORE_OPEN_YOU = new Set([
  "can", "could", "would", "will", "do", "does", "did", "should", "shall", "have", "had", "may", "might", "must", "were",
  "if", "when", "whenever", "where", "what", "which", "that", "than", "so", "because", "unless", "until", "before", "after",
  "while", "whether",
]);
/** A question word on its own is the start of a question: "What", "How". Inside a line it can end one ("I don't know why"). */
const QUESTION_WORDS = new Set(["what", "where", "when", "why", "who", "whom", "whose", "how", "which"]);

/** A turn's words: lowercase, apostrophes straight, punctuation left out. */
function turnWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^\p{L}\p{N}'-]+/gu, " ")
    .split(/\s+/)
    .map((word) => word.replace(/^['-]+|['-]+$/g, ""))
    .filter(Boolean);
}

function openEnding(words: string[]): boolean {
  const last = words.at(-1);
  if (last === undefined) return false;
  const prev = words.at(-2);
  if (OPEN_ENDINGS.has(last)) return true;
  if (OPEN_AUXILIARIES.has(last)) return prev === undefined || !SUBJECTS.has(prev);
  if (last === "you") return (prev !== undefined && BEFORE_OPEN_YOU.has(prev)) || (words.length === 2 && prev === "are");
  if (QUESTION_WORDS.has(last)) return words.length === 1;
  return false;
}

/**
 * BOB_SMOOTH_ENABLED: a turn of one or two hanging words with no number in it, such as "What's", "Can you", or "I was":
 * nobody stops there, so the reply to it waits longer than one that ends on a number does.
 */
export function openFragment(text: string): boolean {
  const trimmed = text.trim();
  if (!soundsUnfinished(trimmed, { openEndings: true })) return false;
  const words = turnWords(trimmed);
  if (words.length === 0 || words.length > 2) return false;
  const last = words[words.length - 1];
  return !/\d/.test(last) && !NUMBER_WORDS.has(last.split("-").at(-1) ?? last);
}

/** A transcript's words for comparing, in lowercase, with punctuation and apostrophes left out. */
export function transcriptWords(text: string): string[] {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replace(/['’‘]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/**
 * REPLY_DEDUP_ENABLED: `text` is only `before` come in again: its words are the same, or the first of them ("About
 * twenty" after "About twenty minutes."), whatever the case and punctuation. Other words, however few, are new speech,
 * and so are more words, and a word cut short ("Eat your" after "Eat yourself.") is another word.
 */
export function refiresWords(text: string, before: string): boolean {
  const now = transcriptWords(text);
  const was = transcriptWords(before);
  return now.length <= was.length && now.every((word, index) => word === was[index]);
}

/**
 * BOB_BARGE_FIX_ENABLED (call 72b451f0): the phrases that check the line is still up. Each one is a whole clause, in
 * lowercase words with no punctuation. A bare "hey" is one only when it is asked ("Hey?"), since "Hey" is a greeting.
 */
const PRESENCE_PHRASES = [
  /^(?:hello|helo|hullo|hallo|hellooo?)$/,
  /^(?:are )?(?:you|ya|u) (?:still )?(?:there|here|around)$/,
  /^(?:still there|anyone there|anybody there|is anyone there|is anybody there|is someone there|somebody there)$/,
  /^(?:can|could|do) (?:you|ya|u) hear me(?: now| okay| ok| at all)?$/,
  /^(?:did i lose you|did we get cut off|we got cut off|you cut out)$/,
  // Vietnamese: "Alô", "A lô", "có nghe không", "nghe được không", "còn đó không", "có ai không".
  /^(?:alô|a lô|alo|a lo|allo)$/,
  /^(?:(?:anh|chị|em|bạn|ông|bà|cô|chú) )?(?:có )?nghe (?:được |rõ )?(?:không|hông|ko)$/,
  /^(?:(?:anh|chị|em|bạn|ông|bà|cô|chú) )?còn (?:đó|ở đó) (?:không|hông|ko)$/,
  /^có ai (?:đó )?(?:không|hông|ko)$/,
];
/** Words that may come with a presence check and change nothing: "Uh, hello?", "Hello? Hello?", "Hey, you there?". */
const PRESENCE_FILLERS = /^(?:uh|um|umm|er|hm|hmm|oh|so|yo|hey|hi|wait|sorry|excuse me|ơi|dạ|ạ)$/;

/**
 * BOB_BARGE_FIX_ENABLED (call 72b451f0, the second "Hello?" got silence): the caller is only checking the line is up:
 * "Hello?", "You there?", "Are you still there?", "Can you hear me?", "Alô?", in any repeat, with a filler or two. It is
 * never a backchannel and never a duplicate turn: it needs an answer at once. Anything else they say with it ("Hello, who
 * is this?") is not only a presence check.
 */
export function isPresenceCheck(text: string): boolean {
  if (isNonSpeechTranscript(text)) return false;
  const raw = text.normalize("NFC").toLowerCase().trim();
  if (!raw || raw.length > 80) return false;
  const asked = raw.includes("?");
  const clauses = raw
    .split(/[,.?!;…]+|\s+-\s+|—/)
    .map((clause) => clause.replace(/['’‘]/g, "").replace(/[^\p{L}\p{N} ]+/gu, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (clauses.length === 0 || clauses.length > 4) return false;
  let found = false;
  for (const clause of clauses) {
    // "Hello hello", or "um hello": a filler or a repeat in front of the phrase.
    const words = clause.split(" ");
    let start = 0;
    while (start < words.length - 1 && PRESENCE_FILLERS.test(words[start])) start += 1;
    const rest = words.slice(start).join(" ");
    const repeats = rest.split(/\s+(?=(?:hello|alô|alo)(?:\s|$))/u);
    if (repeats.every((part) => PRESENCE_PHRASES.some((phrase) => phrase.test(part)))) {
      found = true;
      continue;
    }
    if (rest === "hey" && asked) {
      found = true;
      continue;
    }
    if (PRESENCE_FILLERS.test(rest)) continue;
    return false;
  }
  return found;
}
