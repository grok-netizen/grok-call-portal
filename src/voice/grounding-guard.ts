import { soundsLike } from "./names.js";

// BOB_GROUNDING_GUARD_ENABLED, with BOB_HUMAN_ENABLED (Bob fixes, part 3, bug 1). On the owner's LQ test calls of 2026-11-01,
// with BOB_HUMAN_ENABLED on, Bob made up what he was pressed for: "His name is Mark, and the property is 214 Oakridge
// Drive" and "415-555-0142" (call 98e3eba5), and "business insurance for a small company... we run a small consulting
// firm, a handful of employees" (call 21890b17). None of it was in the goal. With BOB_HUMAN_ENABLED off, on the same goal,
// he said "I don't have those details on me" (call 6e994854).
//
// The prompt's grounding rule is the first line of defense. This is the second, and it is deterministic: it reads Bob's
// reply as its words stream in from xAI, and finds a phone number, a street address, an email, a name, or a business
// claim that nothing on the call gave him: the goal, the authority, the notes, whom the call is to and for, Bob's own
// name, the call's caller ID, or what the other person said. The session then stops the reply, says a short deflection
// in its place, and tells the model the detail was not real. It only reads text it already has, so a reply with nothing
// made up in it goes out exactly as it would have, with no wait.

export type InventedKind = "phone" | "address" | "email" | "name" | "business";

export interface InventedDetail {
  kind: InventedKind;
  /** The made-up detail, as Bob's reply has it. */
  text: string;
  /** Where it starts in the reply: the words before it are all Bob may have said. */
  index: number;
}

/** What a call gives Bob to say. */
export interface GroundingSource {
  /** Whom Bob calls for. */
  principal: string;
  /** Bob's own name. */
  persona: string;
  /** Whom the call is to. */
  recipient?: string | null;
  goal?: string | null;
  authority?: string | null;
  notes?: string | null;
  /** The numbers the call shows as its caller ID. They are the person Bob calls for's own, so Bob may give them. */
  callerIds?: readonly (string | null | undefined)[];
}

/** Words a call never needs to give, to say them: days, months, times of day, time zones, titles, and everyday words. */
const ALWAYS_OK = new Set(
  [
    "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "weekday", "weekdays", "weekend", "weekends",
    "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december",
    "today", "tomorrow", "tonight", "yesterday", "morning", "afternoon", "evening", "night", "noon", "midnight", "am", "pm",
    "central", "eastern", "pacific", "mountain", "standard", "daylight", "time", "ct", "et", "pt", "mt", "cst", "est", "pst",
    "halloween", "christmas", "thanksgiving", "easter", "new", "year", "years",
    "mr", "mrs", "ms", "miss", "dr", "sir", "madam", "ma'am", "maam",
    "ai", "a.i", "bot", "robot", "assistant", "grok", "xai", "god", "lord",
    "i", "i'm", "i'll", "i'd", "i've", "it", "it's", "this", "that", "these", "those", "there", "here", "the", "a", "an",
    "he", "she", "they", "we", "you", "someone", "somebody", "anyone", "anybody", "everyone", "everybody", "nobody", "no one",
    "what", "which", "who", "when", "where", "why", "how", "then", "now", "so", "and", "but", "or", "if", "well", "oh",
    "okay", "ok", "yes", "yeah", "no", "sure", "great", "perfect", "sorry", "thanks", "thank", "hi", "hello", "hey",
    "fine", "good", "alright", "right", "cool", "anyway", "actually", "just", "also",
    // Who someone is to them, not a name (a review of this branch: "Dad can call Alex back tonight").
    "mom", "mommy", "mama", "dad", "daddy", "papa", "mother", "father", "grandma", "grandpa", "grandmother", "grandfather",
    "uncle", "aunt", "auntie", "sis", "bro", "brother", "sister", "son", "daughter", "cousin", "honey", "babe", "baby",
    "sweetie", "boss", "doc", "doctor", "coach", "teacher", "nurse", "officer",
    // Words that start a sentence and name no one ("Both can follow up").
    "both", "either", "neither", "all", "each", "every", "one", "none", "any", "some", "many", "most", "people", "folks",
    "us", "them", "him", "her", "his", "their", "our", "your", "my", "its", "here's", "there's", "that's", "let's",
  ],
);

const DIGIT_WORDS: Record<string, string> = {
  zero: "0",
  oh: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
};
/** Two-digit number words, as a number is said in pairs: "nineteen ninety-nine" is 1999 (a review of this branch). */
const TEENS: Record<string, string> = {
  ten: "10",
  eleven: "11",
  twelve: "12",
  thirteen: "13",
  fourteen: "14",
  fifteen: "15",
  sixteen: "16",
  seventeen: "17",
  eighteen: "18",
  nineteen: "19",
};
const TENS: Record<string, string> = {
  twenty: "2",
  thirty: "3",
  forty: "4",
  fifty: "5",
  sixty: "6",
  seventy: "7",
  eighty: "8",
  ninety: "9",
};
/** "Five hundred" is 500, "two thousand" 2000. */
const SCALES: Record<string, string> = { hundred: "00", thousand: "000" };
const REPEATS: Record<string, number> = { double: 2, triple: 3 };

/** Lowercase, accents folded, apostrophes straight. */
function fold(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[’‘]/g, "'");
}

/** A text's words, folded, each also without a possessive "'s". */
function wordsOf(text: string): string[] {
  const out: string[] = [];
  for (const word of fold(text).split(/[^\p{L}\p{N}'.]+/u)) {
    const bare = word.replace(/^[.']+|[.']+$/g, "");
    if (!bare) continue;
    out.push(bare);
    const owner = bare.replace(/'s$/, "");
    if (owner !== bare) out.push(owner);
    // "mark.dunn" is "mark" and "dunn" too.
    if (bare.includes(".")) out.push(...bare.split(".").filter(Boolean));
  }
  return out;
}

interface DigitRun {
  digits: string;
  start: number;
  end: number;
}

const RUN_TOKEN = /\d+|[\p{L}'’]+|\S/gu;
const RUN_SEPARATORS = new Set(["-", ".", "(", ")", "+", "‐", "‑", "–", "—"]);

/**
 * Digit runs, as a phone number is said or written: digits and digit words ("four one five", "oh", "double five"),
 * joined by spaces, dashes, dots, parentheses, or a comma and a space ("415, 555, 0142"). "1,200" and "9 to 5" are not
 * one run.
 */
function digitRuns(text: string): DigitRun[] {
  const runs: DigitRun[] = [];
  let run: DigitRun | null = null;
  let repeat = 1;
  // A tens word that a unit word may finish: "ninety" then "nine" is 99, not 909.
  let tensOpen = false;
  const end = () => {
    if (run) runs.push(run);
    run = null;
    repeat = 1;
    tensOpen = false;
  };
  for (const match of text.matchAll(RUN_TOKEN)) {
    const token = match[0];
    const at = match.index ?? 0;
    const word = fold(token);
    let digits: string | null = null;
    let tens = false;
    if (/^\d+$/.test(token)) digits = token;
    else if (DIGIT_WORDS[word] !== undefined) {
      if (run && tensOpen && word !== "zero" && word !== "oh") {
        run.digits = `${run.digits.slice(0, -1)}${DIGIT_WORDS[word]}`;
        run.end = at + token.length;
        tensOpen = false;
        repeat = 1;
        continue;
      }
      digits = DIGIT_WORDS[word].repeat(repeat);
    } else if (TEENS[word] !== undefined) digits = TEENS[word];
    else if (TENS[word] !== undefined) {
      digits = `${TENS[word]}0`;
      tens = true;
    } else if (SCALES[word] !== undefined && run) digits = SCALES[word];
    if (digits !== null) {
      repeat = 1;
      tensOpen = tens;
      if (run) {
        run.digits += digits;
        run.end = at + token.length;
      } else {
        run = { digits, start: at, end: at + token.length };
      }
      continue;
    }
    if (REPEATS[word] !== undefined) {
      repeat = REPEATS[word];
      tensOpen = false;
      continue;
    }
    // "ninety-nine": a dash keeps the tens word open. Any other mark closes it.
    if (run && RUN_SEPARATORS.has(token)) {
      if (token !== "-") tensOpen = false;
      continue;
    }
    // A comma joins only digit groups said with a pause: "415, 555", not "1,200". A run that already holds a whole
    // number ends at one: "713 555 0199, 1234 Main Street" is a number and a house number.
    if (run && token === "," && /^\s/.test(text.slice(at + 1)) && phoneCore(run.digits).length < 10) {
      tensOpen = false;
      continue;
    }
    end();
  }
  end();
  return runs;
}

/** Counting, not a number: "one, two, three, four, five, six, seven" (a review of this branch). */
function counting(digits: string): boolean {
  if (digits.length < 5) return false;
  const steps = [...digits].slice(1).map((digit, index) => Number(digit) - Number(digits[index]));
  return steps.every((step) => step === 1) || steps.every((step) => step === -1);
}

/** How a name sounds, roughly, for a read-back spelled another way: "Caitlin" and "Katelyn" are both "ktln". */
function phoneticKey(word: string): string {
  const letters = fold(word)
    .replace(/'s$/, "")
    .replace(/[^a-z]/g, "")
    .replace(/ph/g, "f")
    .replace(/ck/g, "k")
    .replace(/c(?=[eiy])/g, "s")
    .replace(/[cq]/g, "k")
    .replace(/x/g, "ks")
    .replace(/z/g, "s");
  if (!letters) return "";
  return `${letters[0]}${letters.slice(1).replace(/[aeiouyhw]/g, "")}`.replace(/(.)\1+/g, "$1");
}

/** A phone number's own digits: a leading 1 of an 11-digit number is the country code. */
function phoneCore(digits: string): string {
  return digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
}

const SUFFIXES = new Set([
  "street", "st", "avenue", "ave", "road", "rd", "drive", "dr", "lane", "ln", "boulevard", "blvd", "way", "court", "ct",
  "place", "pl", "parkway", "pkwy", "highway", "hwy", "circle", "cir", "terrace", "ter", "trail", "trl", "loop",
  "freeway", "fwy", "square", "sq",
]);
const DIRECTIONS = new Set(["n", "s", "e", "w", "ne", "nw", "se", "sw", "north", "south", "east", "west"]);
const WORD_TOKEN = /[\p{L}\p{N}][\p{L}\p{N}'’.-]*|[^\s\p{L}\p{N}]/gu;

interface Token {
  text: string;
  start: number;
  end: number;
}

function tokensOf(text: string): Token[] {
  return [...text.matchAll(WORD_TOKEN)].map((match) => {
    // A sentence's period is not part of its last word: "Drive." is "Drive".
    const word = match[0].replace(/[.'’-]+$/, "");
    const start = match.index ?? 0;
    return { text: word || match[0], start, end: start + (word || match[0]).length };
  });
}

/** Street addresses: a house number, a street name in capitals (or "5th"), and a street word: "214 Oakridge Drive". */
function addresses(text: string): { house: string; names: string[]; start: number; end: number }[] {
  const tokens = tokensOf(text);
  const out: { house: string; names: string[]; start: number; end: number }[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (!/^\d{1,6}[A-Za-z]?$/.test(tokens[i].text)) continue;
    if (i > 0 && tokens[i - 1].text === "$") continue;
    const names: string[] = [];
    for (let j = i + 1; j < Math.min(tokens.length, i + 6); j += 1) {
      const word = tokens[j].text;
      const bare = fold(word).replace(/\.$/, "");
      if (names.length > 0 && SUFFIXES.has(bare)) {
        out.push({ house: tokens[i].text.replace(/[A-Za-z]$/, ""), names, start: tokens[i].start, end: tokens[j].end });
        break;
      }
      if (DIRECTIONS.has(bare) || /^\p{Lu}/u.test(word) || /^\d+(?:st|nd|rd|th)$/i.test(word)) {
        if (!DIRECTIONS.has(bare)) names.push(bare);
        continue;
      }
      break;
    }
  }
  return out;
}

const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
const SPOKEN_EMAIL = /(?<![\p{L}\p{N}])([\p{L}\p{N}][\p{L}\p{N}._-]*)\s+at\s+([\p{L}\p{N}-]+)\s+dot\s+(com|net|org|edu|gov|io|us|co)(?![\p{L}\p{N}])/giu;

/** One or two capitalized words: a name, as a transcript writes it. */
const NAME = String.raw`(?<![\p{L}\p{N}'’])(\p{Lu}[\p{L}'’-]*(?:\s+\p{Lu}[\p{L}'’-]*)?)`;
/**
 * After "this is", "it's", or "I'm", a name introduces someone only when the line ends or moves on there, or goes on
 * the way an introduction does: "It's Mark.", "This is Mark from the office". "It's Labor Day weekend" and "It's
 * Alex's birthday" name no one (a review of this branch).
 */
const INTRO_END = String.raw`(?=\s*(?:$|[.,!?;:…]|[-–—]|(?:here|calling|speaking|from|with|on\s+the\s+line)(?![\p{L}])))`;
/** The places a made-up person shows up: "his name is Mark", "this is Mark", "Mark will call you". */
const NAME_PATTERNS = [
  String.raw`(?<![\p{L}])(?:[Hh]is|[Hh]er|[Tt]heir|[Tt]he|[Mm]y|[Yy]our|[Oo]ur)\s+(?:first\s+|last\s+|full\s+)?name(?:['’]s|\s+is)\s+${NAME}`,
  String.raw`(?<![\p{L}])[Nn]ame(?:['’]s|\s+is)\s+${NAME}`,
  String.raw`(?<![\p{L}])(?:[Tt]his|[Ii]t)(?:\s+is|['’]s)\s+${NAME}${INTRO_END}`,
  String.raw`(?<![\p{L}])(?:I['’]m|I\s+am)\s+${NAME}${INTRO_END}`,
  String.raw`(?<![\p{L}])(?:named|called)\s+${NAME}`,
  String.raw`(?<![\p{L}])(?:[Aa]sk\s+for|[Ss]peak\s+(?:to|with)|[Tt]alk\s+(?:to|with)|[Rr]each\s+out\s+to|[Cc]ontact)\s+${NAME}`,
  String.raw`${NAME}\s+(?:will|['’]ll|is\s+going\s+to|can|could|should|would)\s+(?:call|text|email|e-mail|reach|follow|get\s+back|contact|be\s+in\s+touch|ring|phone|reply|respond|send|handle)(?![\p{L}])`,
].map((source) => new RegExp(source, "gu"));

const BUSINESS_NOUN = "firm|company|business|practice|agency|startup|llc|shop|store|restaurant|clinic";
const NUMBER_WORD =
  "\\d+|a\\s+handful|a\\s+couple|a\\s+few|a\\s+dozen|handful|couple|few|dozen|several|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred";
/** Words that say what kind of business, not whose: "a small consulting firm" is a consulting firm. */
const GENERIC = new Set(["a", "an", "the", "our", "my", "his", "her", "their", "small", "little", "big", "large", "tiny", "local", "new", "own", "family", "of"]);
/**
 * A business claim: running or owning one ("we run a small consulting firm", "Alex owns a shop"), one that is ours
 * ("our company", "my business", "his firm"), its staff ("a handful of employees"), or its insurance ("business
 * insurance"). Group 1 is what kind, and group 2 the noun, where they say so.
 */
const BUSINESS_PATTERNS = [
  String.raw`(?<![\p{L}])(?:[Ww]e|I|[Hh]e|[Ss]he|[Tt]hey|\p{Lu}[\p{L}'’-]*)\s+(?:run|runs|own|owns|operate|operates|manage|manages|started|founded)\s+(?:a|an|the|our|my|his|her|their)\s+((?:[\p{L}'’-]+\s+){0,3}?)(${BUSINESS_NOUN})(?![\p{L}])`,
  String.raw`(?<![\p{L}])(?:[Oo]ur|[Mm]y|[Hh]is)\s+((?:[\p{L}'’-]+\s+){0,2}?)(firm|company|employees|staff|startup|llc)(?![\p{L}])(?!\s+(?:hours|day|days|card|line|number|address|name|trip|meeting|email|phone))`,
  String.raw`(?<![\p{L}])(?:[Aa]bout\s+|[Ll]ike\s+|[Jj]ust\s+)?(?:${NUMBER_WORD})\s+(?:of\s+)?()(employees|staff\s+members|workers)(?![\p{L}])`,
  String.raw`(?<![\p{L}])([Bb]usiness|[Cc]ommercial)\s+()(insurance|coverage|policy|policies|liability)(?![\p{L}])`,
].map((source) => new RegExp(source, "gu"));

/** Bob's line about a fact the other person needs: a confirmation it is not made up, never a stop. */
export function groundingDeflection(name: string): string {
  return `Sorry, I don't have that on me. ${name} can follow up with you.`;
}

const KIND_WORDS: Record<InventedKind, string> = {
  phone: "phone number",
  address: "address",
  email: "email",
  name: "name",
  business: "business detail",
};

/** The words for a kind of detail, as the transcript's system line says it. */
export function inventedKindWords(kind: InventedKind): string {
  return KIND_WORDS[kind];
}

/**
 * A note in the conversation, not a reply, after the guard stopped a made-up detail: it was not real, never say it
 * again, and what to say when they ask for it. It asks for nothing, so it adds no wait.
 */
export function groundingNote(kind: InventedKind, name: string): Record<string, unknown> {
  const text = `The ${KIND_WORDS[kind]} you just started to give was not real: it is not in the goal, the notes, or anything they said on this call, so it was cut off. Never make it up or say it again, and never guess or make up a name, an address, a phone number, an email, or a business. If they ask for it, say you don't have that on you and ${name} can follow up with them, then go on with the goal.`;
  return {
    type: "conversation.item.create",
    item: { type: "message", role: "system", content: [{ type: "input_text", text }] },
  };
}

/**
 * One call's guard: what the call gave Bob, plus what the other person says as the call goes on, and a check of Bob's
 * reply against it.
 */
export class GroundingGuard {
  private readonly words = new Set<string>();
  private readonly digits: string[] = [];
  private readonly emails = new Set<string>();
  /** Names the call gave (capitalized in what they said, the goal, or whom it is to and for), and how each sounds. */
  private readonly names = new Set<string>();
  private readonly nameKeys = new Set<string>();
  /** Each text the call gave, letters and digits only: "Oak Ridge Road" holds "oakridge" (a review of this branch). */
  private readonly squashed: string[] = [];
  /** Every digit they have said, in order, across their turns: a number said over two turns is still theirs. */
  private heardDigits = "";

  constructor(source: GroundingSource) {
    for (const text of [source.principal, source.persona, source.recipient, source.goal, source.authority, source.notes]) {
      if (text) this.allow(text);
    }
    for (const id of source.callerIds ?? []) {
      const digits = (id ?? "").replace(/\D/g, "");
      if (digits) this.digits.push(digits, phoneCore(digits));
    }
    for (const own of ["bob", "eve", "Owner", "t"]) this.words.add(own);
    for (const text of [source.principal, source.persona, source.recipient]) {
      for (const word of (text ?? "").split(/\s+/)) if (word) this.allowName(word);
    }
  }

  /** Words the other person said on this call, partial or final. What they said, Bob may say back. */
  hear(text: string): void {
    if (!text.trim()) return;
    this.allow(text);
    const said = digitRuns(text).map((run) => run.digits).join("");
    if (said) {
      this.heardDigits += said;
      this.digits.push(this.heardDigits);
    }
  }

  private allow(text: string): void {
    this.squashed.push(fold(text).replace(/[^\p{L}\p{N}]+/gu, ""));
    for (const match of text.matchAll(/\p{Lu}[\p{L}'’-]*/gu)) this.allowName(match[0]);
    for (const word of wordsOf(text)) this.words.add(word);
    const runs = digitRuns(text);
    for (const run of runs) this.digits.push(run.digits, phoneCore(run.digits));
    const all = runs.map((run) => run.digits).join("");
    if (all) this.digits.push(all);
    for (const match of text.matchAll(EMAIL)) this.emails.add(fold(match[0]));
    for (const match of text.matchAll(SPOKEN_EMAIL)) this.emails.add(fold(`${match[1]}@${match[2]}.${match[3]}`));
  }

  private allowName(word: string): void {
    const bare = fold(word).replace(/'s$/, "").replace(/^[.'-]+|[.'-]+$/g, "");
    if (bare.length < 2) return;
    this.names.add(bare);
    const key = phoneticKey(bare);
    if (key.length >= 2) this.nameKeys.add(key);
  }

  /**
   * A name the call gave, as Bob's transcript spells it: the same word, one a few letters off ("Mari" for "Jordan"), or
   * one that sounds the same ("Katelyn" for "Caitlin"), as the two transcribers may write a read-back.
   */
  private knowsName(word: string): boolean {
    if (this.knows(word)) return true;
    const key = phoneticKey(word);
    if (key.length >= 2 && this.nameKeys.has(key)) return true;
    for (const name of this.names) if (soundsLike(word, name)) return true;
    return false;
  }

  private knows(word: string): boolean {
    const bare = fold(word).replace(/'s$/, "").replace(/^[.']+|[.']+$/g, "");
    return !bare || this.words.has(bare) || ALWAYS_OK.has(bare);
  }

  private knowsDigits(digits: string): boolean {
    return this.digits.some((known) => known.includes(digits));
  }

  /**
   * The first detail in Bob's reply so far that nothing on the call gave him, or null. `done`: the reply's words are all
   * in. Until then a detail is judged only once its words are whole, so "His name is Ma" waits for the rest, and a
   * number waits for its seventh digit.
   */
  check(reply: string, done = false): InventedDetail | null {
    const hits = [this.phone(reply, done), this.address(reply, done), this.email(reply, done), this.name(reply, done), this.business(reply, done)];
    const found = hits.filter((hit): hit is InventedDetail => hit !== null);
    if (found.length === 0) return null;
    return found.reduce((first, hit) => (hit.index < first.index ? hit : first));
  }

  /** The words run on past the end of what is in: they may not be whole yet. */
  private open(reply: string, end: number, done: boolean): boolean {
    return !done && /^[\s\-.(),+‐‑–—]*$/u.test(reply.slice(end));
  }

  private phone(reply: string, done: boolean): InventedDetail | null {
    for (const run of digitRuns(reply)) {
      const open = this.open(reply, run.end, done);
      // While a run may go on, a leading 1 may be the country code of an 11-digit number.
      const core = open && run.digits.startsWith("1") ? run.digits.slice(1) : phoneCore(run.digits);
      if (core.length < 7 || counting(run.digits)) continue;
      if (this.knowsDigits(core) || this.knowsDigits(run.digits)) continue;
      return { kind: "phone", text: reply.slice(run.start, run.end), index: run.start };
    }
    return null;
  }

  private address(reply: string, done: boolean): InventedDetail | null {
    for (const found of addresses(reply)) {
      if (!done && found.end >= reply.length) continue;
      // A street said with its words run together or apart ("Oakridge", "Oak Ridge") is the same street.
      const joined = found.names.join("");
      const street =
        found.names.every((name) => this.knows(name)) ||
        (joined.length >= 4 && this.squashed.some((text) => text.includes(joined))) ||
        found.names.every((name) => this.knowsName(name));
      const known = this.knowsDigits(found.house) && street;
      if (!known) return { kind: "address", text: reply.slice(found.start, found.end), index: found.start };
    }
    return null;
  }

  private email(reply: string, done: boolean): InventedDetail | null {
    const found: { email: string; start: number; end: number }[] = [];
    for (const match of reply.matchAll(EMAIL)) {
      const start = match.index ?? 0;
      found.push({ email: fold(match[0].replace(/\.$/, "")), start, end: start + match[0].replace(/\.$/, "").length });
    }
    for (const match of reply.matchAll(SPOKEN_EMAIL)) {
      const start = match.index ?? 0;
      found.push({ email: fold(`${match[1]}@${match[2]}.${match[3]}`), start, end: start + match[0].length });
    }
    found.sort((a, b) => a.start - b.start);
    for (const { email, start, end } of found) {
      if (!done && end >= reply.length) continue;
      const [local, domain] = email.split("@");
      const known = this.emails.has(email) || (wordsOf(local).every((word) => this.knows(word)) && this.knows(domain.split(".")[0]));
      if (!known) return { kind: "email", text: reply.slice(start, end), index: start };
    }
    return null;
  }

  private name(reply: string, done: boolean): InventedDetail | null {
    let first: InventedDetail | null = null;
    for (const pattern of NAME_PATTERNS) {
      pattern.lastIndex = 0;
      for (const match of reply.matchAll(pattern)) {
        const name = match[1];
        const start = (match.index ?? 0) + match[0].indexOf(name);
        const end = start + name.length;
        // A name at the very end of what is in may go on: "Ma" may be "Mark", and "Mark" may be "Mark Dunn".
        if (!done && end >= reply.length) continue;
        if (name.split(/\s+/).every((word) => this.knowsName(word))) continue;
        if (!first || start < first.index) first = { kind: "name", text: name, index: start };
        break;
      }
    }
    return first;
  }

  private business(reply: string, done: boolean): InventedDetail | null {
    let first: InventedDetail | null = null;
    for (const pattern of BUSINESS_PATTERNS) {
      pattern.lastIndex = 0;
      for (const match of reply.matchAll(pattern)) {
        const start = match.index ?? 0;
        const end = start + match[0].length;
        if (!done && end >= reply.length) continue;
        const kinds = [...wordsOf(match[1] ?? ""), ...wordsOf(match[2] ?? "")].filter((word) => !GENERIC.has(word));
        if (kinds.every((word) => this.knows(word))) continue;
        if (!first || start < first.index) first = { kind: "business", text: match[0], index: start };
        break;
      }
    }
    return first;
  }
}
